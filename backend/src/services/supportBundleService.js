'use strict';

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const archiver = require('archiver');
const StreamZip = require('node-stream-zip');

const { db, logActivity } = require('../database/db');
const { getStoragePath } = require('../config/storage');
const logger = require('../utils/logger');
const { livePhotos } = require('../utils/photoVisibility');
const dependencyHealth = require('./dependencyHealth');
const { getQueueProcessorStatus } = require('./emailProcessor');
const environmentService = require('./environmentService');
const { getCurrentChannel } = require('./updateCheckService');
const { isSingleContainerImage } = require('./faceSettings');
const { REDACTION_RULES, isSensitiveKey, createRedactor } = require('./supportBundleRedactor');

const SCHEMA_VERSION = '1.0';
const DEFAULT_TTL_HOURS = 24;
const STALE_PENDING_MINUTES = 15;
const BUILD_TIMEOUT_MS = 10 * 60 * 1000;
const LOG_YIELD_INTERVAL = 200;
const MAX_RETAINED_BUNDLES = 10;
const ALLOWED_TIME_WINDOWS_HOURS = [1, 6, 24, 72, 168];
const ALL_COMPONENTS = ['runtime', 'config', 'health', 'migrations', 'logs'];
const MAX_LOG_READ_BYTES = 2 * 1024 * 1024;
const MAX_LOG_LINES_PER_FILE = 5000;
const MAX_PREVIEW_BYTES = 65536;
const BUNDLE_ID_RE = /^sb_[a-f0-9]{16,32}$/;

const LOG_FILES = ['error.log', 'combined.log', 'security.log'];

const ALLOWLISTED_APP_SETTINGS = [
  'general_enable_analytics',
  'security_enable_recaptcha',
  'security_session_timeout_minutes',
  'security_max_login_attempts',
  'backup_enabled',
  'backup_retention_days',
  'backup_schedule',
  'maintenance_mode',
];

let cleanupTimer = null;
let buildInFlight = false;

function collectEnvSecretValues() {
  const secrets = [];
  for (const [k, v] of Object.entries(process.env)) {
    if (!v || typeof v !== 'string') continue;
    if (isSensitiveKey(k) && v.trim().length >= 8) {
      secrets.push(v.trim());
    }
  }
  return secrets;
}

function getBundlesDir() {
  return path.join(getStoragePath(), '.support-bundles');
}

function getLogDir() {
  return process.env.LOG_DIR || path.join(__dirname, '../../logs');
}

function ensureBundlesDir() {
  const dir = getBundlesDir();
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  try {
    fs.chmodSync(dir, 0o700);
  } catch (_) {
    // Best-effort on filesystems that ignore POSIX modes
  }
  return dir;
}

function makeHttpError(status, message, code) {
  const err = new Error(message);
  err.status = status;
  if (code) err.code = code;
  return err;
}

function safeParseJson(raw, fallback = null) {
  if (!raw) return fallback;
  if (typeof raw === 'object') return raw;
  try {
    return JSON.parse(raw);
  } catch (_) {
    return fallback;
  }
}

function normalizeOptions({ timeWindowHours, components } = {}) {
  const windowHours = timeWindowHours === undefined ? 24 : Number(timeWindowHours);
  if (!ALLOWED_TIME_WINDOWS_HOURS.includes(windowHours)) {
    throw makeHttpError(
      400,
      `timeWindowHours must be one of: ${ALLOWED_TIME_WINDOWS_HOURS.join(', ')}`,
      'INVALID_TIME_WINDOW',
    );
  }

  let selected = components === undefined ? [...ALL_COMPONENTS] : components;
  if (!Array.isArray(selected) || selected.length === 0) {
    throw makeHttpError(400, 'At least one component must be selected', 'INVALID_COMPONENTS');
  }
  const unique = [];
  for (const c of selected) {
    if (typeof c !== 'string' || !ALL_COMPONENTS.includes(c)) {
      throw makeHttpError(400, `Unknown component: ${String(c)}`, 'INVALID_COMPONENTS');
    }
    if (!unique.includes(c)) unique.push(c);
  }
  selected = unique;
  return { timeWindowHours: windowHours, components: selected };
}

function serializeBundleRow(row) {
  if (!row) return null;
  const options = safeParseJson(row.options_json, {});
  const manifest = safeParseJson(row.manifest_json, null);
  return {
    id: row.id,
    status: row.status,
    options,
    sizeBytes: row.size_bytes ?? null,
    redactionCount: row.redaction_count ?? 0,
    errorMessage: row.error_message ?? null,
    createdAt: row.created_at,
    expiresAt: row.expires_at,
    downloadedAt: row.downloaded_at ?? null,
    deletedAt: row.deleted_at ?? null,
    manifestSummary: manifest ? {
      schemaVersion: manifest.schemaVersion,
      fileCount: Array.isArray(manifest.files) ? manifest.files.length : 0,
      redactionsByRule: manifest.redaction?.byRule || {},
    } : null,
  };
}

function getDatabaseClientType() {
  const client = db?.client?.config?.client || '';
  if (String(client).includes('pg') || String(client).includes('postgres')) {
    return 'postgresql';
  }
  return 'sqlite';
}

function getPackageVersion() {
  try {
    const pkgPath = path.join(__dirname, '../../package.json');
    const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
    return pkg.version || '0.0.0';
  } catch (_) {
    return '0.0.0';
  }
}

function describeTrustProxyShape(raw) {
  if (raw === undefined || raw === null || raw === '') return 'unset';
  const trimmed = String(raw).trim().toLowerCase();
  if (trimmed === 'true' || trimmed === 'false') return trimmed;
  if (/^\d+$/.test(trimmed)) return `hops:${trimmed}`;
  if (trimmed === 'loopback' || trimmed === 'linklocal' || trimmed === 'uniquelocal') return trimmed;
  return 'configured';
}

async function safeQuery(fn, fallback) {
  try {
    return await fn();
  } catch (_) {
    return fallback;
  }
}

async function collectDynamicSensitiveTerms() {
  const terms = [];

  try {
    const host = os.hostname();
    if (host) terms.push(host);
  } catch (_) {
    // ignore
  }

  // Site URL host and company name from app_settings
  const settingRows = await safeQuery(
    () => db('app_settings')
      .whereIn('setting_key', ['general_site_url', 'branding_company_name'])
      .select('setting_key', 'setting_value'),
    [],
  );
  for (const row of settingRows) {
    const raw = row.setting_value;
    if (!raw) continue;
    const val = safeParseJson(raw, raw);
    if (typeof val !== 'string' || !val.trim()) continue;
    if (row.setting_key === 'general_site_url') {
      try {
        const parsed = new URL(val);
        if (parsed.hostname) terms.push(parsed.hostname);
      } catch (_) {
        terms.push(val.trim());
      }
    } else {
      terms.push(val.trim());
    }
  }

  // All events (no 200-row cap) so older slugs, customer/host names, and external folders are redacted
  const eventRows = await safeQuery(
    () => db('events')
      .orderBy('id', 'desc')
      .select('event_name', 'slug', 'customer_name', 'host_name', 'external_path'),
    [],
  );
  for (const row of eventRows) {
    if (row.event_name) terms.push(row.event_name);
    if (row.slug) terms.push(row.slug);
    if (row.customer_name) terms.push(row.customer_name);
    if (row.host_name) terms.push(row.host_name);
    if (row.external_path && typeof row.external_path === 'string') {
      const cleaned = row.external_path.trim();
      if (cleaned) {
        terms.push(cleaned);
        for (const seg of cleaned.split(/[\\/]+/)) {
          if (seg && seg.length >= 3) terms.push(seg);
        }
      }
    }
  }

  // Up to 50 admin users
  const adminRows = await safeQuery(
    () => db('admin_users')
      .limit(50)
      .select('username', 'email'),
    [],
  );
  for (const row of adminRows) {
    if (row.username) terms.push(row.username);
    if (row.email) terms.push(row.email);
  }

  // Customer accounts (including first/last names)
  const customerRows = await safeQuery(
    () => db('customer_accounts')
      .orderBy('id', 'desc')
      .limit(2000)
      .select('email', 'company_name', 'display_name', 'first_name', 'last_name'),
    [],
  );
  for (const row of customerRows) {
    if (row.email) terms.push(row.email);
    if (row.company_name) terms.push(row.company_name);
    if (row.display_name) terms.push(row.display_name);
    if (row.first_name) terms.push(row.first_name);
    if (row.last_name) terms.push(row.last_name);
  }

  // Customer contacts
  const contactRows = await safeQuery(
    () => db('customer_contacts')
      .orderBy('id', 'desc')
      .limit(2000)
      .select('email', 'display_name', 'first_name', 'last_name'),
    [],
  );
  for (const row of contactRows) {
    if (row.email) terms.push(row.email);
    if (row.display_name) terms.push(row.display_name);
    if (row.first_name) terms.push(row.first_name);
    if (row.last_name) terms.push(row.last_name);
  }

  return terms;
}

async function collectRuntime(redactor) {
  const version = getPackageVersion();
  const envInfo = await safeQuery(() => environmentService.detectEnvironment(), {
    type: 'unknown',
    isDocker: false,
    isProductionCompose: false,
  });

  const payload = {
    app: {
      version,
      channel: getCurrentChannel(version),
    },
    node: {
      version: process.version,
      platform: process.platform,
      arch: process.arch,
      uptimeSeconds: Math.floor(process.uptime()),
      memoryUsage: process.memoryUsage(),
    },
    os: {
      release: os.release(),
      cpuCount: Array.isArray(os.cpus()) ? os.cpus().length : 0,
      totalMemBytes: os.totalmem(),
      freeMemBytes: os.freemem(),
    },
    deployment: {
      type: envInfo.type,
      isDocker: Boolean(envInfo.isDocker),
      isProductionCompose: Boolean(envInfo.isProductionCompose),
      isSingleContainer: Boolean(isSingleContainerImage()),
      databaseClient: getDatabaseClientType(),
    },
  };

  return redactor.redactValue(payload);
}

function isTruthyDbFlag(value) {
  return value === true || value === 1 || value === '1' || value === 'true' || value === 't';
}

async function collectConfig(redactor) {
  const flagRows = await safeQuery(
    () => db('feature_flags').select('key', 'value'),
    [],
  );
  const featureFlags = {};
  for (const row of flagRows) {
    if (row.key) {
      featureFlags[row.key] = isTruthyDbFlag(row.value);
    }
  }

  const envConfig = {
    NODE_ENV: process.env.NODE_ENV || 'development',
    STORAGE_BACKEND: process.env.STORAGE_BACKEND || 'local',
    LOG_LEVEL: process.env.LOG_LEVEL || 'info',
    TRUST_PROXY_SHAPE: describeTrustProxyShape(process.env.TRUST_PROXY),
    COOKIE_SECURE: process.env.COOKIE_SECURE ?? 'unset',
    UPDATE_CHECK_ENABLED: process.env.UPDATE_CHECK_ENABLED ?? 'unset',
    UPLOAD_MAX_FILE_SIZE: process.env.UPLOAD_MAX_FILE_SIZE ?? 'unset',
    PHOTO_PROCESSING_CONCURRENCY: process.env.PHOTO_PROCESSING_CONCURRENCY ?? 'unset',
    REDIS_CONFIGURED: Boolean(process.env.REDIS_URL || process.env.REDIS_HOST),
    SMTP_ENV_CONFIGURED: Boolean(process.env.SMTP_HOST),
    S3_CONFIGURED: Boolean(process.env.S3_BUCKET || process.env.AWS_S3_BUCKET),
  };

  const settingRows = await safeQuery(
    () => db('app_settings')
      .whereIn('setting_key', ALLOWLISTED_APP_SETTINGS)
      .select('setting_key', 'setting_value'),
    [],
  );
  const appSettings = {};
  for (const row of settingRows) {
    appSettings[row.setting_key] = safeParseJson(row.setting_value, row.setting_value);
  }

  return redactor.redactValue({
    featureFlags,
    environment: envConfig,
    appSettings,
  });
}

async function countTable(queryBuilderFactory) {
  const row = await safeQuery(async () => {
    const res = await queryBuilderFactory().count('* as count').first();
    return res;
  }, null);
  if (!row) return null;
  const val = Number(row.count ?? row['count(*)'] ?? Object.values(row)[0]);
  return Number.isFinite(val) ? val : null;
}

async function collectHealth(redactor) {
  const depSnapshot = await safeQuery(() => dependencyHealth.snapshot(), null);
  const emailProcessor = await safeQuery(() => getQueueProcessorStatus(), null);

  const pendingEmails = await countTable(() => db('email_queue').whereIn('status', ['pending', 'pending_protected']));
  const failedEmails = await countTable(() => db('email_queue').where('status', 'failed'));

  const counts = {
    events: await countTable(() => db('events')),
    livePhotos: await countTable(() => livePhotos(db)),
    categories: await countTable(() => db('photo_categories')),
    adminUsers: await countTable(() => db('admin_users')),
  };

  return redactor.redactValue({
    dependencies: depSnapshot,
    emailQueue: {
      processor: emailProcessor,
      pendingCount: pendingEmails,
      failedCount: failedEmails,
    },
    counts,
  });
}

async function collectMigrations(redactor) {
  const rows = await safeQuery(
    () => db('migrations')
      .orderBy('id', 'asc')
      .select('filename', 'applied_at'),
    [],
  );
  return redactor.redactValue({
    count: rows.length,
    migrations: rows,
  });
}

function readTailUtf8(filePath, maxBytes) {
  const lstat = fs.lstatSync(filePath);
  if (!lstat.isFile()) return { text: '', truncatedBytes: 0, sourceSizeBytes: 0 };
  const size = lstat.size;
  if (size === 0) return { text: '', truncatedBytes: 0, sourceSizeBytes: 0 };
  const start = Math.max(0, size - maxBytes);
  const length = size - start;
  const fd = fs.openSync(filePath, 'r');
  try {
    const buf = Buffer.alloc(length);
    const bytesRead = fs.readSync(fd, buf, 0, length, start);
    let text = buf.subarray(0, bytesRead).toString('utf8');
    if (start > 0) {
      // Drop partial first line when reading from middle of file
      const nlIdx = text.indexOf('\n');
      if (nlIdx !== -1) text = text.slice(nlIdx + 1);
    }
    return { text, truncatedBytes: start, sourceSizeBytes: size };
  } finally {
    fs.closeSync(fd);
  }
}

function parseLogLineTimestamp(line, parsedObj) {
  const rawTs = parsedObj?.timestamp || parsedObj?.time || parsedObj?.date;
  if (rawTs) {
    const normalized = typeof rawTs === 'string' && /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}/.test(rawTs)
      ? rawTs.replace(' ', 'T')
      : rawTs;
    const ms = Date.parse(normalized);
    if (Number.isFinite(ms)) return ms;
  }
  const prefixMatch = line.match(/\b(\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?)\b/);
  if (prefixMatch) {
    const ms = Date.parse(prefixMatch[1].replace(' ', 'T'));
    if (Number.isFinite(ms)) return ms;
  }
  return null;
}

function yieldEventLoop() {
  return new Promise((resolve) => setImmediate(resolve));
}

async function collectLogs(redactor, timeWindowHours, { deadlineMs = null } = {}) {
  const logDir = getLogDir();
  const cutoffMs = Date.now() - timeWindowHours * 60 * 60 * 1000;
  const entries = {};
  const logMetadata = [];

  for (const filename of LOG_FILES) {
    const fullPath = path.join(logDir, filename);
    if (!fs.existsSync(fullPath)) continue;

    let tail;
    try {
      tail = readTailUtf8(fullPath, MAX_LOG_READ_BYTES);
    } catch (_) {
      continue;
    }

    const rawLines = tail.text.split(/\r?\n/);
    const kept = [];
    let lastIncluded = false;

    for (let i = 0; i < rawLines.length; i += 1) {
      if (i > 0 && i % LOG_YIELD_INTERVAL === 0) {
        // eslint-disable-next-line no-await-in-loop
        await yieldEventLoop();
        if (deadlineMs && Date.now() > deadlineMs) {
          throw makeHttpError(504, 'Support bundle generation timed out', 'BUILD_TIMEOUT');
        }
      }

      const rawLine = rawLines[i];
      if (!rawLine.trim()) continue;
      let parsed = null;
      if (rawLine.trimStart().startsWith('{')) {
        try {
          parsed = JSON.parse(rawLine);
        } catch (_) {
          parsed = null;
        }
      }
      const ts = parseLogLineTimestamp(rawLine, parsed);
      if (ts !== null) {
        if (ts < cutoffMs) {
          lastIncluded = false;
          continue;
        }
        lastIncluded = true;
      } else if (!lastIncluded) {
        // Untimestamped orphan line outside window
        continue;
      }

      if (parsed && typeof parsed === 'object') {
        kept.push(JSON.stringify(redactor.redactValue(parsed)));
      } else {
        kept.push(redactor.redactString(rawLine));
      }
    }

    const truncatedLines = kept.length > MAX_LOG_LINES_PER_FILE
      ? kept.length - MAX_LOG_LINES_PER_FILE
      : 0;
    const capped = truncatedLines > 0
      ? kept.slice(kept.length - MAX_LOG_LINES_PER_FILE)
      : kept;

    entries[`logs/${filename}`] = `${capped.join('\n')}${capped.length > 0 ? '\n' : ''}`;
    logMetadata.push({
      file: `logs/${filename}`,
      sourceSizeBytes: tail.sourceSizeBytes,
      maxReadBytes: MAX_LOG_READ_BYTES,
      truncatedBytes: tail.truncatedBytes,
      truncatedLines,
      includedLines: capped.length,
    });
  }

  return { entries, logMetadata };
}

function writeZipArchive(tmpPath, filesMap, { signal = null } = {}) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const output = fs.createWriteStream(tmpPath, { mode: 0o600 });
    const archive = archiver('zip', { zlib: { level: 9 } });

    const cleanupAbort = () => {
      if (signal && onAbort) {
        signal.removeEventListener('abort', onAbort);
      }
    };

    const fail = (err) => {
      if (settled) return;
      settled = true;
      cleanupAbort();
      try { archive.abort(); } catch (_) { /* ignore */ }
      try { output.destroy(); } catch (_) { /* ignore */ }
      reject(err);
    };

    const onAbort = () => {
      fail(makeHttpError(504, 'Support bundle generation timed out', 'BUILD_TIMEOUT'));
    };

    if (signal) {
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener('abort', onAbort, { once: true });
    }

    output.on('close', () => {
      if (settled) return;
      settled = true;
      cleanupAbort();
      resolve(archive.pointer());
    });
    output.on('error', fail);
    archive.on('warning', (err) => {
      if (err.code !== 'ENOENT') fail(err);
    });
    archive.on('error', fail);

    archive.pipe(output);
    const names = Object.keys(filesMap).sort();
    for (const name of names) {
      archive.append(Buffer.from(filesMap[name], 'utf8'), { name });
    }
    archive.finalize();
  });
}

function safeUnlink(filePath) {
  if (!filePath) return;
  try {
    if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
  } catch (_) {
    // ignore
  }
}

function safeUnlinkInsideBundlesDir(filePath) {
  if (!filePath) return;
  try {
    const dir = path.resolve(getBundlesDir());
    const resolved = path.resolve(filePath);
    if (!resolved.startsWith(`${dir}${path.sep}`)) return;
    safeUnlink(resolved);
  } catch (_) {
    // ignore
  }
}

function assertPathInsideBundlesDir(filePath) {
  const dir = fs.realpathSync(ensureBundlesDir());
  const resolved = fs.realpathSync(filePath);
  if (!resolved.startsWith(`${dir}${path.sep}`)) {
    throw makeHttpError(403, 'Invalid bundle path', 'INVALID_BUNDLE_PATH');
  }
  return resolved;
}

async function estimateBundleSize({ timeWindowHours = 24, components = ALL_COMPONENTS } = {}) {
  const opts = normalizeOptions({ timeWindowHours, components });
  const breakdown = {};
  let rawBytes = 0;

  if (opts.components.includes('runtime')) {
    breakdown.runtime = 2048;
    rawBytes += 2048;
  }
  if (opts.components.includes('config')) {
    breakdown.config = 4096;
    rawBytes += 4096;
  }
  if (opts.components.includes('health')) {
    breakdown.health = 4096;
    rawBytes += 4096;
  }
  if (opts.components.includes('migrations')) {
    breakdown.migrations = 16384;
    rawBytes += 16384;
  }
  if (opts.components.includes('logs')) {
    const logDir = getLogDir();
    let logBytes = 0;
    for (const filename of LOG_FILES) {
      const fullPath = path.join(logDir, filename);
      try {
        const st = fs.statSync(fullPath);
        logBytes += Math.min(st.size, MAX_LOG_READ_BYTES);
      } catch (_) {
        // file not present
      }
    }
    breakdown.logs = logBytes;
    rawBytes += logBytes;
  }

  // Compressed ZIP of text/JSON is typically ~25-35% of raw size, floor at 2 KB.
  const estimatedZipBytes = Math.max(2048, Math.round(rawBytes * 0.3));
  return {
    timeWindowHours: opts.timeWindowHours,
    components: opts.components,
    estimatedRawBytes: rawBytes,
    estimatedZipBytes,
    breakdown,
  };
}

async function buildBundleFiles(id, options, { redactorHook, deadlineMs = null } = {}) {
  const extraTerms = await collectDynamicSensitiveTerms();
  const extraSecretValues = collectEnvSecretValues();
  const redactor = createRedactor({ extraSensitiveTerms: extraTerms, extraSecretValues });
  const files = {};
  let logMetadata = [];

  if (options.components.includes('runtime')) {
    const data = await collectRuntime(redactor);
    files['runtime.json'] = `${JSON.stringify(data, null, 2)}\n`;
  }
  if (options.components.includes('config')) {
    const data = await collectConfig(redactor);
    files['config.json'] = `${JSON.stringify(data, null, 2)}\n`;
  }
  if (options.components.includes('health')) {
    const data = await collectHealth(redactor);
    files['health.json'] = `${JSON.stringify(data, null, 2)}\n`;
  }
  if (options.components.includes('migrations')) {
    const data = await collectMigrations(redactor);
    files['migrations.json'] = `${JSON.stringify(data, null, 2)}\n`;
  }
  if (options.components.includes('logs')) {
    const collected = await collectLogs(redactor, options.timeWindowHours, { deadlineMs });
    Object.assign(files, collected.entries);
    logMetadata = collected.logMetadata;
  }

  if (typeof redactorHook === 'function') {
    await redactorHook(files, redactor);
  }

  // Fail-closed residual secret scan on every file before writing anything to disk
  const fileInventory = [];
  for (const [name, content] of Object.entries(files).sort(([a], [b]) => a.localeCompare(b))) {
    const violations = redactor.scanForResidualSecrets(content);
    if (violations.length > 0) {
      throw makeHttpError(
        500,
        `Residual secret detected in ${name} (${violations.join(', ')})`,
        'RESIDUAL_SECRET_DETECTED',
      );
    }
    const buf = Buffer.from(content, 'utf8');
    fileInventory.push({
      name,
      sizeBytes: buf.length,
      sha256: crypto.createHash('sha256').update(buf).digest('hex'),
    });
  }

  const stats = redactor.getStats();
  const manifest = {
    schemaVersion: SCHEMA_VERSION,
    correlationId: id,
    generatedAt: new Date().toISOString(),
    options,
    files: fileInventory,
    ...(logMetadata.length > 0 ? { logs: logMetadata } : {}),
    redaction: {
      totalRedactions: stats.totalRedactions,
      byRule: stats.byRule,
      rulesApplied: REDACTION_RULES,
    },
    privacyNotice: 'All detected secrets, credentials, emails, IP addresses, domains, filesystem paths, media filenames, and instance-specific identifiers have been redacted or pseudonymized with a single-use ephemeral key. Always inspect the bundle contents before sharing externally.',
  };

  const manifestText = `${JSON.stringify(manifest, null, 2)}\n`;
  const manifestViolations = redactor.scanForResidualSecrets(manifestText, { allowManifestSha256: true });
  if (manifestViolations.length > 0) {
    throw makeHttpError(
      500,
      `Residual secret detected in manifest.json (${manifestViolations.join(', ')})`,
      'RESIDUAL_SECRET_DETECTED',
    );
  }
  files['manifest.json'] = manifestText;

  return { files, manifest, stats };
}

function isUniqueConstraintError(err) {
  if (!err) return false;
  if (err.code === '23505' || err.code === 'SQLITE_CONSTRAINT' || err.code === 'SQLITE_CONSTRAINT_UNIQUE') {
    return true;
  }
  return /unique constraint|duplicate key/i.test(String(err.message || ''));
}

async function runBundleBuild(id, options, admin, hooks = {}) {
  const dir = ensureBundlesDir();
  const tmpPath = path.join(dir, `${id}.zip.tmp`);
  const finalPath = path.join(dir, `${id}.zip`);
  const actor = admin ? { type: 'admin', id: admin.id, name: admin.username } : null;
  const timeoutMs = Number.isFinite(hooks.timeoutMs) && hooks.timeoutMs > 0 ? hooks.timeoutMs : BUILD_TIMEOUT_MS;
  const deadlineMs = Date.now() + timeoutMs;
  const controller = new AbortController();
  let timeoutHandle = null;

  try {
    const buildWork = async () => {
      const { files, manifest, stats } = await buildBundleFiles(id, options, { ...hooks, deadlineMs });
      if (controller.signal.aborted) {
        throw makeHttpError(504, 'Support bundle generation timed out', 'BUILD_TIMEOUT');
      }
      await writeZipArchive(tmpPath, files, { signal: controller.signal });
      if (controller.signal.aborted) {
        safeUnlinkInsideBundlesDir(tmpPath);
        throw makeHttpError(504, 'Support bundle generation timed out', 'BUILD_TIMEOUT');
      }
      return { manifest, stats };
    };
    const buildWorkPromise = buildWork();
    // Prevent unhandledRejection and remove any late tmp file if timeout wins Promise.race.
    buildWorkPromise.catch(() => {
      if (controller.signal.aborted) safeUnlinkInsideBundlesDir(tmpPath);
    });
    const timeoutPromise = new Promise((_, reject) => {
      timeoutHandle = setTimeout(() => {
        controller.abort();
        reject(makeHttpError(504, 'Support bundle generation timed out', 'BUILD_TIMEOUT'));
      }, timeoutMs);
      if (typeof timeoutHandle.unref === 'function') timeoutHandle.unref();
    });

    const { manifest, stats } = await Promise.race([buildWorkPromise, timeoutPromise]);
    fs.renameSync(tmpPath, finalPath);
    const stat = fs.statSync(finalPath);

    await db('support_bundles')
      .where({ id })
      .update({
        status: 'ready',
        manifest_json: JSON.stringify(manifest),
        file_path: finalPath,
        size_bytes: stat.size,
        redaction_count: stats.totalRedactions,
        error_message: null,
      });

    await logActivity('support_bundle_created', {
      bundleId: id,
      components: options.components,
      timeWindowHours: options.timeWindowHours,
      sizeBytes: stat.size,
      redactionCount: stats.totalRedactions,
    }, null, actor);
  } catch (err) {
    safeUnlinkInsideBundlesDir(tmpPath);
    safeUnlinkInsideBundlesDir(finalPath);

    const safeMessage = err.code === 'RESIDUAL_SECRET_DETECTED'
      ? 'Bundle aborted: automated safety check detected unredacted sensitive data.'
      : err.code === 'BUILD_TIMEOUT'
        ? 'Support bundle generation timed out.'
        : 'Support bundle generation failed. Check server logs for details.';

    logger.error('Support bundle generation failed', {
      bundleId: id,
      code: err.code || 'BUILD_ERROR',
      error: err.message,
    });

    await safeQuery(
      () => db('support_bundles')
        .where({ id })
        .update({
          status: 'failed',
          file_path: null,
          size_bytes: null,
          error_message: safeMessage,
        }),
      null,
    );

    await logActivity('support_bundle_failed', {
      bundleId: id,
      code: err.code || 'BUILD_ERROR',
    }, null, actor);
  } finally {
    if (timeoutHandle) clearTimeout(timeoutHandle);
    buildInFlight = false;
  }
}

async function recoverOrphanedBundles() {
  // Only fail pending rows past the stale lease window so a booting replica
  // never kills another replica's live in-flight build or deletes its .tmp file.
  const staleCutoffIso = new Date(Date.now() - STALE_PENDING_MINUTES * 60 * 1000).toISOString();
  const staleRows = await safeQuery(
    () => db('support_bundles')
      .where({ status: 'pending' })
      .where('created_at', '<=', staleCutoffIso)
      .select('id', 'file_path'),
    [],
  );
  for (const row of staleRows) {
    safeUnlinkInsideBundlesDir(row.file_path);
    safeUnlinkInsideBundlesDir(path.join(getBundlesDir(), `${row.id}.zip.tmp`));
    // eslint-disable-next-line no-await-in-loop
    await safeQuery(
      () => db('support_bundles')
        .where({ id: row.id })
        .update({
          status: 'failed',
          file_path: null,
          size_bytes: null,
          error_message: 'Support bundle generation was interrupted by a server restart.',
        }),
      null,
    );
  }
  return staleRows.length;
}

async function cleanupExpiredBundles() {
  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();

  // Fail any stuck pending rows older than STALE_PENDING_MINUTES so crashes never permanently wedge generation.
  const staleCutoffIso = new Date(nowMs - STALE_PENDING_MINUTES * 60 * 1000).toISOString();
  const stalePending = await safeQuery(
    () => db('support_bundles')
      .where({ status: 'pending' })
      .where('created_at', '<=', staleCutoffIso)
      .select('id', 'file_path'),
    [],
  );
  for (const row of stalePending) {
    safeUnlinkInsideBundlesDir(row.file_path);
    safeUnlinkInsideBundlesDir(path.join(getBundlesDir(), `${row.id}.zip.tmp`));
    // eslint-disable-next-line no-await-in-loop
    await safeQuery(
      () => db('support_bundles')
        .where({ id: row.id })
        .update({
          status: 'failed',
          file_path: null,
          size_bytes: null,
          error_message: 'Support bundle generation timed out.',
        }),
      null,
    );
  }

  const expired = await safeQuery(
    () => db('support_bundles')
      .whereIn('status', ['ready', 'failed'])
      .where('expires_at', '<=', nowIso)
      .select('id', 'file_path'),
    [],
  );

  for (const row of expired) {
    safeUnlinkInsideBundlesDir(row.file_path);
    // eslint-disable-next-line no-await-in-loop
    await safeQuery(
      () => db('support_bundles')
        .where({ id: row.id })
        .update({
          status: 'deleted',
          file_path: null,
          deleted_at: nowIso,
        }),
      null,
    );
  }

  // Sweep any orphaned .zip or .tmp files in .support-bundles not referenced by an active row
  const dir = getBundlesDir();
  if (fs.existsSync(dir)) {
    const activeRows = await safeQuery(
      () => db('support_bundles')
        .whereIn('status', ['pending', 'ready'])
        .select('id'),
      [],
    );
    const activeIds = new Set(activeRows.map((r) => r.id));
    let entries = [];
    try {
      entries = fs.readdirSync(dir);
    } catch (_) {
      entries = [];
    }
    for (const entry of entries) {
      const m = entry.match(/^(sb_[a-f0-9]{16,32})\.zip(?:\.tmp)?$/);
      if (!m) continue;
      if (!activeIds.has(m[1])) {
        safeUnlinkInsideBundlesDir(path.join(dir, entry));
      }
    }
  }

  return expired.length;
}

async function enforceRetentionLimit() {
  const active = await safeQuery(
    () => db('support_bundles')
      .whereIn('status', ['ready', 'failed'])
      .orderBy('created_at', 'desc')
      .select('id', 'file_path'),
    [],
  );

  if (active.length < MAX_RETAINED_BUNDLES) return;
  const toPrune = active.slice(MAX_RETAINED_BUNDLES - 1);
  const nowIso = new Date().toISOString();
  for (const row of toPrune) {
    safeUnlinkInsideBundlesDir(row.file_path);
    // eslint-disable-next-line no-await-in-loop
    await safeQuery(
      () => db('support_bundles')
        .where({ id: row.id })
        .update({
          status: 'deleted',
          file_path: null,
          deleted_at: nowIso,
        }),
      null,
    );
  }
}

async function createSupportBundle({ admin = null, timeWindowHours = 24, components = ALL_COMPONENTS, _hooks = {} } = {}) {
  const options = normalizeOptions({ timeWindowHours, components });

  if (buildInFlight) {
    throw makeHttpError(
      409,
      'A support bundle is already being generated. Please wait for it to finish.',
      'SUPPORT_BUNDLE_IN_PROGRESS',
    );
  }
  buildInFlight = true;

  try {
    await cleanupExpiredBundles();

    const existingPending = await db('support_bundles')
      .where({ status: 'pending' })
      .first('id');
    if (existingPending) {
      buildInFlight = false;
      throw makeHttpError(
        409,
        'A support bundle is already being generated. Please wait for it to finish.',
        'SUPPORT_BUNDLE_IN_PROGRESS',
      );
    }

    await enforceRetentionLimit();

    const id = `sb_${crypto.randomBytes(8).toString('hex')}`;
    const now = new Date();
    const expiresAt = new Date(now.getTime() + DEFAULT_TTL_HOURS * 60 * 60 * 1000);

    const row = {
      id,
      created_by_admin_id: admin?.id ?? null,
      status: 'pending',
      options_json: JSON.stringify(options),
      manifest_json: null,
      file_path: null,
      size_bytes: null,
      redaction_count: 0,
      error_message: null,
      created_at: now.toISOString(),
      expires_at: expiresAt.toISOString(),
      downloaded_at: null,
      deleted_at: null,
    };

    try {
      await db('support_bundles').insert(row);
    } catch (insertErr) {
      if (isUniqueConstraintError(insertErr)) {
        throw makeHttpError(
          409,
          'A support bundle is already being generated. Please wait for it to finish.',
          'SUPPORT_BUNDLE_IN_PROGRESS',
        );
      }
      throw insertErr;
    }

    const buildPromise = runBundleBuild(id, options, admin, _hooks);
    return {
      bundle: serializeBundleRow(row),
      buildPromise,
    };
  } catch (err) {
    buildInFlight = false;
    throw err;
  }
}

async function listSupportBundles() {
  await cleanupExpiredBundles();
  const rows = await db('support_bundles')
    .whereNot('status', 'deleted')
    .orderBy('created_at', 'desc')
    .limit(MAX_RETAINED_BUNDLES)
    .select('*');
  return rows.map(serializeBundleRow);
}

async function readBoundedZipEntry(zip, name, maxBytes) {
  const stream = await zip.stream(name);
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let truncated = false;
    let settled = false;

    const finish = () => {
      if (settled) return;
      settled = true;
      const buf = Buffer.concat(chunks);
      resolve({
        content: (buf.length > maxBytes ? buf.subarray(0, maxBytes) : buf).toString('utf8'),
        truncated,
      });
    };

    stream.on('data', (chunk) => {
      if (settled) return;
      const bufChunk = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      if (total + bufChunk.length > maxBytes) {
        const remaining = Math.max(0, maxBytes - total);
        if (remaining > 0) chunks.push(bufChunk.subarray(0, remaining));
        total = maxBytes + 1;
        truncated = true;
        stream.destroy();
        finish();
        return;
      }
      chunks.push(bufChunk);
      total += bufChunk.length;
    });

    stream.on('end', finish);
    stream.on('close', finish);
    stream.on('error', (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    });
  });
}

async function getSupportBundlePreview(id) {
  if (!BUNDLE_ID_RE.test(String(id || ''))) {
    throw makeHttpError(400, 'Invalid support bundle ID', 'INVALID_BUNDLE_ID');
  }
  await cleanupExpiredBundles();
  const row = await db('support_bundles').where({ id }).first('*');
  if (!row || row.status === 'deleted') {
    throw makeHttpError(404, 'Support bundle not found', 'BUNDLE_NOT_FOUND');
  }
  if (row.status !== 'ready' || !row.file_path || !fs.existsSync(row.file_path)) {
    throw makeHttpError(409, 'Support bundle is not ready for preview', 'BUNDLE_NOT_READY');
  }

  const safeFile = assertPathInsideBundlesDir(row.file_path);
  const zip = new StreamZip.async({ file: safeFile, storeEntries: true });
  const files = [];
  let manifest = safeParseJson(row.manifest_json, null);

  try {
    const entries = await zip.entries();
    const names = Object.keys(entries).sort();
    for (const name of names) {
      const entry = entries[name];
      if (entry.isDirectory) continue;
      // eslint-disable-next-line no-await-in-loop
      const { content, truncated } = await readBoundedZipEntry(zip, name, MAX_PREVIEW_BYTES);
      const sizeBytes = Number.isFinite(entry.size) ? entry.size : Buffer.byteLength(content, 'utf8');
      if (name === 'manifest.json' && !manifest) {
        manifest = safeParseJson(content, null);
      }
      files.push({
        name,
        sizeBytes,
        truncated: truncated || sizeBytes > MAX_PREVIEW_BYTES,
        content,
      });
    }
  } finally {
    await zip.close().catch(() => {});
  }

  return {
    bundle: serializeBundleRow(row),
    manifest,
    files,
  };
}

async function getSupportBundleForDownload(id, admin = null) {
  if (!BUNDLE_ID_RE.test(String(id || ''))) {
    throw makeHttpError(400, 'Invalid support bundle ID', 'INVALID_BUNDLE_ID');
  }
  await cleanupExpiredBundles();
  const row = await db('support_bundles').where({ id }).first('*');
  if (!row || row.status === 'deleted') {
    throw makeHttpError(404, 'Support bundle not found', 'BUNDLE_NOT_FOUND');
  }
  if (row.status !== 'ready' || !row.file_path || !fs.existsSync(row.file_path)) {
    throw makeHttpError(409, 'Support bundle is not ready for download', 'BUNDLE_NOT_READY');
  }
  if (new Date(row.expires_at).getTime() <= Date.now()) {
    throw makeHttpError(410, 'Support bundle has expired', 'BUNDLE_EXPIRED');
  }

  const safeFile = assertPathInsideBundlesDir(row.file_path);
  const nowIso = new Date().toISOString();
  await db('support_bundles').where({ id }).update({ downloaded_at: nowIso });

  const actor = admin ? { type: 'admin', id: admin.id, name: admin.username } : null;
  await logActivity('support_bundle_downloaded', {
    bundleId: id,
    sizeBytes: row.size_bytes,
  }, null, actor);

  return {
    bundle: serializeBundleRow({ ...row, downloaded_at: nowIso }),
    filePath: safeFile,
    filename: `picpeak-support-bundle-${id}.zip`,
  };
}

async function deleteSupportBundle(id, admin = null) {
  if (!BUNDLE_ID_RE.test(String(id || ''))) {
    throw makeHttpError(400, 'Invalid support bundle ID', 'INVALID_BUNDLE_ID');
  }
  const row = await db('support_bundles').where({ id }).first('*');
  if (!row || row.status === 'deleted') {
    throw makeHttpError(404, 'Support bundle not found', 'BUNDLE_NOT_FOUND');
  }
  if (row.status === 'pending') {
    throw makeHttpError(409, 'Cannot delete a support bundle while it is being generated', 'BUNDLE_IN_PROGRESS');
  }

  safeUnlinkInsideBundlesDir(row.file_path);
  const nowIso = new Date().toISOString();
  await db('support_bundles').where({ id }).update({
    status: 'deleted',
    file_path: null,
    deleted_at: nowIso,
  });

  const actor = admin ? { type: 'admin', id: admin.id, name: admin.username } : null;
  await logActivity('support_bundle_deleted', {
    bundleId: id,
  }, null, actor);

  return { deleted: true, id };
}

function startCleanupScheduler() {
  if (process.env.NODE_ENV === 'test') return;
  if (cleanupTimer) return;

  recoverOrphanedBundles()
    .then(() => cleanupExpiredBundles())
    .catch((err) => {
      logger.warn('Initial support bundle cleanup failed', { error: err.message });
    });

  cleanupTimer = setInterval(() => {
    cleanupExpiredBundles().catch((err) => {
      logger.warn('Scheduled support bundle cleanup failed', { error: err.message });
    });
  }, 60 * 60 * 1000);

  if (typeof cleanupTimer.unref === 'function') {
    cleanupTimer.unref();
  }
}

function stopCleanupScheduler() {
  if (cleanupTimer) {
    clearInterval(cleanupTimer);
    cleanupTimer = null;
  }
}

module.exports = {
  SCHEMA_VERSION,
  DEFAULT_TTL_HOURS,
  STALE_PENDING_MINUTES,
  MAX_RETAINED_BUNDLES,
  ALLOWED_TIME_WINDOWS_HOURS,
  ALL_COMPONENTS,
  MAX_LOG_READ_BYTES,
  MAX_LOG_LINES_PER_FILE,
  MAX_PREVIEW_BYTES,
  BUNDLE_ID_RE,
  estimateBundleSize,
  createSupportBundle,
  listSupportBundles,
  getSupportBundlePreview,
  getSupportBundleForDownload,
  deleteSupportBundle,
  recoverOrphanedBundles,
  cleanupExpiredBundles,
  startCleanupScheduler,
  stopCleanupScheduler,
};
