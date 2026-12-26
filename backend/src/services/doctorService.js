'use strict';

const fs = require('fs');
const fsp = require('fs/promises');
const http = require('http');
const net = require('net');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { isTrustProxyUnset, parseTrustProxy } = require('../config/network');
const { getStoragePath } = require('../config/storage');
const { smtpOptionsFromConfig } = require('../utils/mailConnection');
const { parseCookieSecureMode } = require('../utils/tokenUtils');

const MIB = 1024 ** 2;
const GIB = 1024 ** 3;
const DEFAULT_PROBE_TIMEOUT_MS = 3000;
const SMTP_VERIFY_TIMEOUT_MS = 5000;

// Matches backend/src/utils/frontendUrl.js LOOPBACK_BASE_RE
const LOOPBACK_BASE_RE = /^https?:\/\/(localhost(?=[:/?#]|$)|127\.|0\.0\.0\.0(?=[:/?#]|$)|\[::1\])/i;
const isLoopbackBase = (url) => Boolean(url) && LOOPBACK_BASE_RE.test(url);

// Matches backend/src/services/dependencyHealth.js diskState()
function diskState(freeBytes, totalBytes) {
  if (freeBytes < Math.min(totalBytes * 0.03, 5 * GIB)) return 'down';
  if (freeBytes < Math.min(totalBytes * 0.1, 20 * GIB)) return 'degraded';
  return 'healthy';
}

// Cgroup v1 reports an unconstrained limit as a huge sentinel (~2^63). Anything
// larger than 1 PiB is treated as "unlimited" so we fall back to os.totalmem().
const UNLIMITED_CGROUP_THRESHOLD = 1024 ** 5;

function withTimeout(promise, ms, label = 'check') {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      const err = new Error(`${label} timed out after ${ms}ms`);
      err.code = 'DOCTOR_TIMEOUT';
      reject(err);
    }, ms);
    if (typeof timer.unref === 'function') timer.unref();
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

function collectKnownSecrets(env = {}, extraSecrets = []) {
  const candidates = [];
  const secretKeys = [
    'DB_PASSWORD',
    'DATABASE_URL',
    'REDIS_PASSWORD',
    'REDIS_URL',
    'JWT_SECRET',
    'SESSION_SECRET',
    'ENCRYPTION_KEY',
    'EMAIL_WEBHOOK_URL',
    'EMAIL_WEBHOOK_SECRET',
    'EMAIL_WEBHOOK_TOKEN',
    'SMTP_PASS',
    'SMTP_PASSWORD',
    'CLOUDFLARE_TUNNEL_TOKEN',
    'S3_SECRET_ACCESS_KEY',
  ];
  for (const key of secretKeys) {
    const val = env[key];
    if (typeof val === 'string' && val.trim().length >= 4) {
      candidates.push(val.trim());
    }
  }
  for (const extra of extraSecrets) {
    if (typeof extra === 'string' && extra.trim().length >= 4) {
      candidates.push(extra.trim());
    }
  }
  return candidates;
}

/**
 * Scrub credentials from error messages and diagnostics so secrets never leak
 * into CLI output or API responses.
 */
function redactSecrets(input, env = {}, extraSecrets = []) {
  if (input === null || input === undefined) return '';
  let text = String(input);

  // Strip user:pass@ from any URI (postgres://, redis://, https://, etc.)
  text = text.replace(/([a-z][a-z0-9+.-]*:\/\/)([^/\s@]+)@/gi, '$1[REDACTED]@');

  // Redact common auth/token key=value or Bearer/Basic headers
  text = text.replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/-]+=*/gi, '$1 [REDACTED]');
  text = text.replace(
    /\b(password|passwd|pwd|secret|token|api[_-]?key|auth)\s*[:=]\s*([^\s,;'"`]+)/gi,
    '$1=[REDACTED]',
  );

  // Replace exact occurrences of known secret values
  for (const secret of collectKnownSecrets(env, extraSecrets)) {
    if (text.includes(secret)) {
      text = text.split(secret).join('[REDACTED]');
    }
  }

  return text;
}

function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes < 0) return 'unknown';
  if (bytes >= GIB) return `${(bytes / GIB).toFixed(1)} GiB`;
  if (bytes >= MIB) return `${Math.round(bytes / MIB)} MiB`;
  return `${Math.round(bytes / 1024)} KiB`;
}

function parseRedisTarget(env) {
  if (env.REDIS_URL && typeof env.REDIS_URL === 'string' && env.REDIS_URL.trim()) {
    try {
      const parsed = new URL(env.REDIS_URL.trim());
      return {
        host: parsed.hostname || 'redis',
        port: parsed.port ? Number(parsed.port) : 6379,
        password: parsed.password ? decodeURIComponent(parsed.password) : null,
        explicit: true,
      };
    } catch {
      return {
        host: env.REDIS_HOST || 'redis',
        port: Number(env.REDIS_PORT) || 6379,
        password: null,
        explicit: true,
      };
    }
  }
  return {
    host: (env.REDIS_HOST && env.REDIS_HOST.trim()) || 'redis',
    port: Number(env.REDIS_PORT) || 6379,
    password: null,
    explicit: Boolean(env.REDIS_HOST && env.REDIS_HOST.trim()),
  };
}

function readRedisPassword(env, parsedPassword, readFileSyncFn = fs.readFileSync) {
  if (parsedPassword) return parsedPassword;
  const secretPath = env.REDIS_PASSWORD_FILE || '/run/secrets/redis_password';
  try {
    const content = readFileSyncFn(secretPath, 'utf8').trim();
    if (content) return content;
  } catch {
    // Secret file not present (common outside Docker)
  }
  if (typeof env.REDIS_PASSWORD === 'string' && env.REDIS_PASSWORD.length > 0) {
    return env.REDIS_PASSWORD;
  }
  return null;
}

function encodeRespCommand(parts) {
  let out = `*${parts.length}\r\n`;
  for (const part of parts) {
    const str = String(part);
    out += `$${Buffer.byteLength(str, 'utf8')}\r\n${str}\r\n`;
  }
  return out;
}

/**
 * Minimal TCP + RESP probe for Redis (AUTH if needed, then PING).
 * Zero external dependencies so it works in both backend and AIO images.
 */
function defaultProbeRedis({ host, port, password, timeoutMs = DEFAULT_PROBE_TIMEOUT_MS }) {
  return new Promise((resolve, reject) => {
    const startedAt = Date.now();
    const socket = net.createConnection({ host, port });
    let buffer = '';
    let settled = false;
    let stage = password ? 'auth' : 'ping';

    const finish = (err, result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      if (err) reject(err);
      else resolve(result);
    };

    const timer = setTimeout(() => {
      finish(new Error(`Redis probe timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    if (typeof timer.unref === 'function') timer.unref();

    socket.on('error', (err) => finish(err));

    socket.on('connect', () => {
      if (stage === 'auth') {
        socket.write(encodeRespCommand(['AUTH', password]));
      } else {
        socket.write(encodeRespCommand(['PING']));
      }
    });

    socket.on('data', (chunk) => {
      buffer += chunk.toString('utf8');
      const lineEnd = buffer.indexOf('\r\n');
      if (lineEnd === -1) return;
      const line = buffer.slice(0, lineEnd);
      buffer = buffer.slice(lineEnd + 2);

      if (line.startsWith('-')) {
        finish(new Error(`Redis error: ${line.slice(1)}`));
        return;
      }

      if (stage === 'auth') {
        if (line.startsWith('+OK')) {
          stage = 'ping';
          socket.write(encodeRespCommand(['PING']));
          return;
        }
        finish(new Error('Unexpected Redis AUTH response'));
        return;
      }

      if (line === '+PONG') {
        finish(null, { latencyMs: Date.now() - startedAt });
      } else {
        finish(new Error('Unexpected Redis PING response'));
      }
    });
  });
}

function defaultProbeHealthEndpoint(port, timeoutMs = DEFAULT_PROBE_TIMEOUT_MS) {
  return new Promise((resolve, reject) => {
    const startedAt = Date.now();
    const req = http.get(
      {
        hostname: '127.0.0.1',
        port,
        path: '/api/health',
        timeout: timeoutMs,
      },
      (res) => {
        res.resume();
        res.on('end', () => {
          resolve({
            statusCode: res.statusCode,
            latencyMs: Date.now() - startedAt,
          });
        });
      },
    );
    req.on('timeout', () => {
      req.destroy(new Error(`Health endpoint probe timed out after ${timeoutMs}ms`));
    });
    req.on('error', (err) => reject(err));
  });
}

async function readMemoryLimitBytes(readFileFn = fsp.readFile, totalmemFn = os.totalmem) {
  // cgroup v2
  try {
    const raw = (await readFileFn('/sys/fs/cgroup/memory.max', 'utf8')).trim();
    if (raw && raw !== 'max') {
      const parsed = Number(raw);
      if (Number.isFinite(parsed) && parsed > 0 && parsed < UNLIMITED_CGROUP_THRESHOLD) {
        return { bytes: parsed, source: 'cgroup-v2' };
      }
    }
  } catch {
    // Not cgroup v2 or inaccessible
  }

  // cgroup v1
  try {
    const raw = (await readFileFn('/sys/fs/cgroup/memory/memory.limit_in_bytes', 'utf8')).trim();
    const parsed = Number(raw);
    if (Number.isFinite(parsed) && parsed > 0 && parsed < UNLIMITED_CGROUP_THRESHOLD) {
      return { bytes: parsed, source: 'cgroup-v1' };
    }
  } catch {
    // Not cgroup v1 or inaccessible
  }

  return { bytes: totalmemFn(), source: 'host' };
}

function resolveDataDir(env, dbInstance) {
  if (env.DATA_DIR && env.DATA_DIR.trim()) return env.DATA_DIR.trim();
  if (env.DATABASE_PATH && env.DATABASE_PATH.trim()) return path.dirname(env.DATABASE_PATH.trim());
  const conn = dbInstance?.client?.config?.connection;
  if (conn && typeof conn === 'object' && typeof conn.filename === 'string' && conn.filename !== ':memory:') {
    return path.dirname(conn.filename);
  }
  return path.join(__dirname, '../../data');
}

async function checkSingleDirectory(dirPath, { fspImpl, optionalIfMissing = false }) {
  try {
    const st = await fspImpl.stat(dirPath);
    if (!st.isDirectory()) {
      return { path: dirPath, status: 'fail', reason: 'not a directory' };
    }
  } catch (err) {
    if (err && err.code === 'ENOENT' && optionalIfMissing) {
      return { path: dirPath, status: 'warn', reason: 'directory does not exist' };
    }
    return { path: dirPath, status: 'fail', reason: err?.code || err?.message || 'missing' };
  }

  // Probe write + unlink
  const probeFile = path.join(dirPath, `.picpeak-doctor-probe-${process.pid}-${crypto.randomBytes(4).toString('hex')}`);
  try {
    await fspImpl.writeFile(probeFile, 'ok');
    await fspImpl.unlink(probeFile);
  } catch (err) {
    try { await fspImpl.unlink(probeFile); } catch { /* ignore */ }
    return { path: dirPath, status: 'fail', reason: `not writable (${err?.code || 'EACCES'})` };
  }

  // Disk space
  let freeBytes = null;
  let totalBytes = null;
  let spaceStatus = 'pass';
  if (typeof fspImpl.statfs === 'function') {
    try {
      const stats = await fspImpl.statfs(dirPath);
      freeBytes = stats.bavail * stats.bsize;
      totalBytes = stats.blocks * stats.bsize;
      const state = diskState(freeBytes, totalBytes);
      if (state === 'down') spaceStatus = 'fail';
      else if (state === 'degraded') spaceStatus = 'warn';
    } catch {
      // statfs not supported on this filesystem
    }
  }

  return {
    path: dirPath,
    status: spaceStatus,
    writable: true,
    freeBytes,
    totalBytes,
  };
}

function summarizeStatus(checks) {
  const summary = { pass: 0, warn: 0, fail: 0, skip: 0 };
  for (const check of checks) {
    if (Object.prototype.hasOwnProperty.call(summary, check.status)) {
      summary[check.status] += 1;
    }
  }
  const status = summary.fail > 0 ? 'fail' : (summary.warn > 0 ? 'warn' : 'pass');
  return { status, summary };
}

/**
 * Run all deployment diagnostic checks.
 *
 * Options allow injecting dependencies for deterministic unit tests without
 * touching real sockets, databases, or filesystems.
 */
async function runDoctorChecks(options = {}) {
  const {
    testSmtp = false,
    req = null,
    env = process.env,
    db: injectedDb,
    fsp: fspImpl = fsp,
    fs: fsImpl = fs,
    probeRedis = defaultProbeRedis,
    probeHealthEndpoint = defaultProbeHealthEndpoint,
    resolveFrontendUrl,
    nodemailer: injectedNodemailer,
    loadSharp,
    readMemoryLimit,
    isInsideContainer,
    getStoragePathFn,
    runtimeInfo,
  } = options;

  const dbInstance = injectedDb || require('../database/db').db;
  const isAio = String(env.PICPEAK_SINGLE_CONTAINER || '').toLowerCase() === 'true';
  const mode = isAio ? 'aio' : 'compose';
  const inContainer = typeof isInsideContainer === 'function'
    ? isInsideContainer()
    : (isAio || fsImpl.existsSync('/.dockerenv'));

  const runtime = runtimeInfo || {
    arch: process.arch,
    platform: process.platform,
    nodeVersion: process.version,
  };

  // Resolve public URL once so both public_url_https and proxy_and_cookies agree.
  const resolvePublicUrl = async () => {
    if (typeof resolveFrontendUrl === 'function') {
      return resolveFrontendUrl(req, env);
    }
    const envUrl = typeof env.FRONTEND_URL === 'string' ? env.FRONTEND_URL.trim().replace(/\/+$/, '') : '';
    if (envUrl && !isLoopbackBase(envUrl)) return envUrl;
    // If custom env was injected in tests with explicit FRONTEND_URL, respect it
    if (env !== process.env) {
      return envUrl || '';
    }
    try {
      // eslint-disable-next-line global-require
      const { getFrontendBaseUrl } = require('../utils/frontendUrl');
      return await withTimeout(getFrontendBaseUrl(req), DEFAULT_PROBE_TIMEOUT_MS, 'public URL resolution');
    } catch {
      return envUrl || '';
    }
  };

  const publicUrl = await resolvePublicUrl();

  // 1. Database
  const checkDatabase = async () => {
    const engine = dbInstance?.client?.config?.client || env.DATABASE_CLIENT || 'unknown';
    const startedAt = Date.now();
    try {
      await withTimeout(dbInstance.raw('SELECT 1'), DEFAULT_PROBE_TIMEOUT_MS, 'database');
      const latencyMs = Date.now() - startedAt;
      return {
        id: 'database',
        label: 'Database',
        status: 'pass',
        summary: `Connected (${engine}, ${latencyMs}ms)`,
        details: { engine, latencyMs },
      };
    } catch (err) {
      return {
        id: 'database',
        label: 'Database',
        status: 'fail',
        summary: `Database unreachable (${engine}): ${redactSecrets(err?.message || 'connection failed', env)}`,
        remediation: engine === 'pg'
          ? 'Verify the PostgreSQL container is running and DB_HOST, DB_PORT, DB_NAME, DB_USER, and DB_PASSWORD match.'
          : 'Verify the SQLite database directory exists and is writable by the PicPeak process (UID 1001 in Docker).',
        details: { engine },
      };
    }
  };

  // 2. Redis
  const checkRedis = async () => {
    const hasRedisEnv = Boolean((env.REDIS_HOST && env.REDIS_HOST.trim()) || (env.REDIS_URL && env.REDIS_URL.trim()));
    if (!hasRedisEnv) {
      return {
        id: 'redis',
        label: 'Redis',
        status: 'skip',
        summary: isAio
          ? 'Not used in single-container mode'
          : 'Redis is not configured (set REDIS_HOST or REDIS_URL if using Redis)',
      };
    }

    const target = parseRedisTarget(env);
    const password = readRedisPassword(env, target.password, fsImpl.readFileSync);

    try {
      const result = await withTimeout(
        probeRedis({ host: target.host, port: target.port, password, timeoutMs: DEFAULT_PROBE_TIMEOUT_MS }),
        DEFAULT_PROBE_TIMEOUT_MS + 500,
        'redis',
      );
      const latencyMs = result?.latencyMs ?? null;
      return {
        id: 'redis',
        label: 'Redis',
        status: 'pass',
        summary: latencyMs !== null
          ? `Connected to ${target.host}:${target.port} (${latencyMs}ms)`
          : `Connected to ${target.host}:${target.port}`,
        details: { host: target.host, port: target.port, authenticated: Boolean(password), latencyMs },
      };
    } catch (err) {
      const safeErr = redactSecrets(err?.message || 'connection failed', env, password ? [password] : []);
      return {
        id: 'redis',
        label: 'Redis',
        status: 'fail',
        summary: `Redis unreachable at ${target.host}:${target.port}: ${safeErr}`,
        remediation: 'Check that the redis service is healthy and REDIS_HOST, REDIS_PORT, and redis_password secret match.',
        details: { host: target.host, port: target.port, authenticated: Boolean(password) },
      };
    }
  };

  // 3. Paths & Disk
  const checkPathsAndDisk = async () => {
    const storagePath = typeof getStoragePathFn === 'function'
      ? getStoragePathFn()
      : (env.STORAGE_PATH || getStoragePath());
    const dataDir = resolveDataDir(env, dbInstance);
    const logDir = env.LOG_DIR || path.join(__dirname, '../../logs');
    const backupDir = env.BACKUP_DIR || '/backup';

    const targets = [
      { key: 'storage', dir: storagePath, optionalIfMissing: false },
      { key: 'data', dir: dataDir, optionalIfMissing: false },
      { key: 'logs', dir: logDir, optionalIfMissing: false },
      { key: 'backup', dir: backupDir, optionalIfMissing: !inContainer && !env.BACKUP_DIR },
    ];

    const results = {};
    let overall = 'pass';
    const failures = [];
    const warnings = [];

    for (const target of targets) {
      let r;
      try {
        // eslint-disable-next-line no-await-in-loop
        r = await withTimeout(
          checkSingleDirectory(target.dir, { fspImpl, optionalIfMissing: target.optionalIfMissing }),
          DEFAULT_PROBE_TIMEOUT_MS,
          `path check (${target.key})`,
        );
      } catch (err) {
        r = {
          path: target.dir,
          writable: false,
          freeBytes: null,
          totalBytes: null,
          status: 'fail',
          reason: err?.code === 'DOCTOR_TIMEOUT'
            ? 'timed out (possible hung mount)'
            : redactSecrets(err?.message || 'probe failed', env),
        };
      }
      results[target.key] = r;
      if (r.status === 'fail') {
        overall = 'fail';
        failures.push(
          r.writable
            ? `${target.key} (${target.dir}): critically low disk space (${formatBytes(r.freeBytes)} free)`
            : `${target.key} (${target.dir}): ${r.reason}`,
        );
      } else if (r.status === 'warn') {
        if (overall === 'pass') overall = 'warn';
        warnings.push(
          r.writable
            ? `${target.key} (${target.dir}): low disk space (${formatBytes(r.freeBytes)} free)`
            : `${target.key} (${target.dir}): ${r.reason}`,
        );
      }
    }

    if (overall === 'fail') {
      const hasWriteFailure = Object.values(results).some((r) => r.status === 'fail' && !r.writable);
      const hasDiskFailure = Object.values(results).some((r) => r.status === 'fail' && r.writable);
      const remediations = [];
      if (hasWriteFailure) {
        remediations.push('Ensure volume mounts exist, are responsive, and are writable by UID 1001 (e.g. `chown -R 1001:1001 <dir>` on the host).');
      }
      if (hasDiskFailure) {
        remediations.push('Free up disk space on the affected volume before uploading new media or running backups.');
      }
      return {
        id: 'paths_and_disk',
        label: 'Paths & Disk Space',
        status: 'fail',
        summary: failures.join('; '),
        remediation: remediations.join(' '),
        details: { paths: results },
      };
    }

    if (overall === 'warn') {
      return {
        id: 'paths_and_disk',
        label: 'Paths & Disk Space',
        status: 'warn',
        summary: warnings.join('; '),
        remediation: 'Free up disk space or mount a dedicated backup directory (BACKUP_DIR) if backups are enabled.',
        details: { paths: results },
      };
    }

    const storageFree = results.storage?.freeBytes != null ? `, ${formatBytes(results.storage.freeBytes)} free on storage` : '';
    return {
      id: 'paths_and_disk',
      label: 'Paths & Disk Space',
      status: 'pass',
      summary: `All required paths are writable${storageFree}`,
      details: { paths: results },
    };
  };

  // 4. Public URL & HTTPS
  const checkPublicUrlHttps = async () => {
    if (!publicUrl || isLoopbackBase(publicUrl)) {
      return {
        id: 'public_url_https',
        label: 'Public URL & HTTPS',
        status: 'warn',
        summary: publicUrl
          ? `Public URL is set to a loopback address (${publicUrl})`
          : 'Public URL (FRONTEND_URL / Site URL) is not configured',
        remediation: 'Set FRONTEND_URL=https://gallery.example.com (or configure Site URL in Settings) so gallery links, emails, and QR codes point to your public address.',
        details: { publicUrl: publicUrl || null },
      };
    }

    const lower = publicUrl.toLowerCase();
    if (lower.startsWith('http://')) {
      return {
        id: 'public_url_https',
        label: 'Public URL & HTTPS',
        status: 'warn',
        summary: `Public URL is not using HTTPS (${publicUrl})`,
        remediation: 'Serve PicPeak over HTTPS via a reverse proxy (Nginx, Caddy, Traefik) or Cloudflare Tunnel and update FRONTEND_URL to https://.',
        details: { publicUrl },
      };
    }

    if (lower.startsWith('https://')) {
      if (req) {
        const forwardedProto = typeof req.get === 'function' ? req.get('x-forwarded-proto') : req.headers?.['x-forwarded-proto'];
        const proto = typeof forwardedProto === 'string' ? forwardedProto.split(',')[0].trim().toLowerCase() : '';
        if (!req.secure) {
          if (proto === 'https') {
            return {
              id: 'public_url_https',
              label: 'Public URL & HTTPS',
              status: 'warn',
              summary: `HTTPS is configured (${publicUrl}) and X-Forwarded-Proto: https arrived, but Express did not mark the request secure`,
              remediation: isAio
                ? 'TRUST_PROXY is likely 0 or too low. Set TRUST_PROXY=1 when running AIO behind a reverse proxy or Cloudflare Tunnel so Express trusts X-Forwarded-Proto.'
                : 'TRUST_PROXY is likely too low for your proxy chain. Set TRUST_PROXY=1 for bundled Nginx alone, or TRUST_PROXY=2 behind an external reverse proxy or Cloudflare Tunnel.',
              details: { publicUrl, requestSecure: false, forwardedProto: proto },
            };
          }
          return {
            id: 'public_url_https',
            label: 'Public URL & HTTPS',
            status: 'warn',
            summary: `HTTPS is configured (${publicUrl}), but the current request was not detected as HTTPS`,
            remediation: 'Ensure your reverse proxy sends X-Forwarded-Proto: https and TRUST_PROXY matches the number of proxy hops.',
            details: { publicUrl, requestSecure: false },
          };
        }
      }
      return {
        id: 'public_url_https',
        label: 'Public URL & HTTPS',
        status: 'pass',
        summary: `Configured for HTTPS (${publicUrl})`,
        details: { publicUrl },
      };
    }

    return {
      id: 'public_url_https',
      label: 'Public URL & HTTPS',
      status: 'warn',
      summary: `Public URL has an unexpected scheme (${publicUrl})`,
      remediation: 'Set FRONTEND_URL to a valid https:// URL.',
      details: { publicUrl },
    };
  };

  // 5. Proxy & Cookies
  const checkProxyAndCookies = async () => {
    const trustProxyUnset = isTrustProxyUnset(env.TRUST_PROXY);
    const trustProxy = parseTrustProxy(env.TRUST_PROXY);
    const cookieSecure = parseCookieSecureMode(env);
    const isHttpsPublic = typeof publicUrl === 'string' && publicUrl.toLowerCase().startsWith('https://');
    const isHttpPublic = typeof publicUrl === 'string' && publicUrl.toLowerCase().startsWith('http://');

    const issues = [];
    let status = 'pass';

    if (cookieSecure === true && isHttpPublic) {
      status = 'fail';
      issues.push('COOKIE_SECURE=true with an http:// public URL will cause browser login loops');
    } else if (cookieSecure === false && isHttpsPublic) {
      status = 'warn';
      issues.push('COOKIE_SECURE=false while public URL uses HTTPS (session cookies lack the Secure flag)');
    }

    if (trustProxyUnset || trustProxy === true) {
      if (status === 'pass') status = 'warn';
      issues.push(
        trustProxyUnset
          ? 'TRUST_PROXY is unset (using wide legacy private-range trust)'
          : 'TRUST_PROXY=true trusts every X-Forwarded-For hop',
      );
    } else if (isHttpsPublic && (trustProxy === false || trustProxy === 0)) {
      if (status === 'pass') status = 'warn';
      issues.push(
        'TRUST_PROXY is 0/false while public URL uses HTTPS (reverse-proxy headers like X-Forwarded-Proto and X-Forwarded-For will be ignored, cookies may lose Secure, and clients may share one rate-limit IP)',
      );
    }

    const hopGuidance = 'Set TRUST_PROXY to the exact proxy hop count: 1 for Compose nginx, 2 for Compose + reverse proxy / Cloudflare Tunnel, 0 for direct AIO, or 1 for AIO + reverse proxy / Cloudflare Tunnel.';

    if (status === 'fail') {
      return {
        id: 'proxy_and_cookies',
        label: 'Proxy & Cookies',
        status: 'fail',
        summary: issues.join('; '),
        remediation: `Use HTTPS with COOKIE_SECURE=true, or set COOKIE_SECURE=auto for HTTP/mixed access. ${hopGuidance}`,
        details: { trustProxy: trustProxyUnset ? 'unset' : trustProxy, cookieSecure },
      };
    }

    if (status === 'warn') {
      return {
        id: 'proxy_and_cookies',
        label: 'Proxy & Cookies',
        status: 'warn',
        summary: issues.join('; '),
        remediation: cookieSecure === false && isHttpsPublic
          ? `Set COOKIE_SECURE=true (or auto) for HTTPS deployments. ${hopGuidance}`
          : hopGuidance,
        details: { trustProxy: trustProxyUnset ? 'unset' : trustProxy, cookieSecure },
      };
    }

    return {
      id: 'proxy_and_cookies',
      label: 'Proxy & Cookies',
      status: 'pass',
      summary: `TRUST_PROXY=${String(trustProxy)}, COOKIE_SECURE=${String(cookieSecure)}`,
      details: { trustProxy, cookieSecure },
    };
  };

  // 6. Health Endpoint
  const checkHealthEndpoint = async () => {
    const port = Number(env.PORT) || 3000;
    try {
      const result = await withTimeout(
        probeHealthEndpoint(port, DEFAULT_PROBE_TIMEOUT_MS),
        DEFAULT_PROBE_TIMEOUT_MS + 500,
        'health endpoint',
      );
      if (result.statusCode === 200) {
        return {
          id: 'health_endpoint',
          label: 'Health Endpoint',
          status: 'pass',
          summary: `GET http://127.0.0.1:${port}/api/health returned HTTP 200 (${result.latencyMs}ms)`,
          details: { port, statusCode: result.statusCode, latencyMs: result.latencyMs },
        };
      }
      return {
        id: 'health_endpoint',
        label: 'Health Endpoint',
        status: 'fail',
        summary: `GET http://127.0.0.1:${port}/api/health returned HTTP ${result.statusCode}`,
        remediation: 'Check backend container logs for startup or middleware errors.',
        details: { port, statusCode: result.statusCode, latencyMs: result.latencyMs },
      };
    } catch (err) {
      return {
        id: 'health_endpoint',
        label: 'Health Endpoint',
        status: 'fail',
        summary: `Health endpoint unreachable on 127.0.0.1:${port}: ${redactSecrets(err?.message || 'request failed', env)}`,
        remediation: 'Ensure the PicPeak backend process is running and listening on PORT (default 3000).',
        details: { port },
      };
    }
  };

  // 7. SMTP / Email
  const checkSmtp = async () => {
    if (env.EMAIL_WEBHOOK_URL && env.EMAIL_WEBHOOK_URL.trim()) {
      return {
        id: 'smtp',
        label: 'Email / SMTP',
        status: 'pass',
        summary: 'Using webhook email transport',
        details: { transport: 'webhook' },
      };
    }

    let config;
    try {
      config = await withTimeout(dbInstance('email_configs').first(), DEFAULT_PROBE_TIMEOUT_MS, 'email config');
    } catch (err) {
      return {
        id: 'smtp',
        label: 'Email / SMTP',
        status: 'warn',
        summary: `Could not read email configuration: ${redactSecrets(err?.message || 'query failed', env)}`,
        remediation: 'Check database connectivity and migrations.',
      };
    }

    if (!config || !config.smtp_host || !String(config.smtp_host).trim()) {
      return {
        id: 'smtp',
        label: 'Email / SMTP',
        status: 'skip',
        summary: 'SMTP not configured — gallery notifications and password resets will not send; configure in Settings → Email',
      };
    }

    const host = String(config.smtp_host).trim();
    const port = parseInt(config.smtp_port, 10) || 587;
    const secure = config.smtp_secure === true || config.smtp_secure === 1 || config.smtp_secure === '1' || config.smtp_secure === 'true';

    if (!testSmtp) {
      return {
        id: 'smtp',
        label: 'Email / SMTP',
        status: 'pass',
        summary: `SMTP configured (${host}:${port}, TLS=${secure ? 'direct' : 'STARTTLS/plain'}). Run with --test-smtp or use the UI test button to verify login.`,
        details: { transport: 'smtp', host, port, secure, verified: false },
      };
    }

    try {
      const nodemailerLib = injectedNodemailer || require('nodemailer');
      const transportOpts = smtpOptionsFromConfig(config, {
        defaultPort: 587,
        connectionTimeout: SMTP_VERIFY_TIMEOUT_MS,
        greetingTimeout: SMTP_VERIFY_TIMEOUT_MS,
        socketTimeout: SMTP_VERIFY_TIMEOUT_MS,
      });
      const transporter = nodemailerLib.createTransport(transportOpts);
      await withTimeout(transporter.verify(), SMTP_VERIFY_TIMEOUT_MS, 'SMTP verify');
      return {
        id: 'smtp',
        label: 'Email / SMTP',
        status: 'pass',
        summary: `SMTP connection verified (${host}:${port})`,
        details: { transport: 'smtp', host, port, secure, verified: true },
      };
    } catch (err) {
      const safeErr = redactSecrets(err?.message || 'SMTP verification failed', env, config.smtp_pass ? [config.smtp_pass] : []);
      return {
        id: 'smtp',
        label: 'Email / SMTP',
        status: 'fail',
        summary: `SMTP verification failed (${host}:${port}): ${safeErr}`,
        remediation: 'Verify SMTP host, port, TLS setting, and credentials in Settings → Email.',
        details: { transport: 'smtp', host, port, secure, verified: false },
      };
    }
  };

  // 8. Backend Port Exposure
  const checkBackendPortExposure = async () => {
    if (isAio) {
      return {
        id: 'backend_port_exposure',
        label: 'Backend Port Exposure',
        status: 'pass',
        summary: 'Single-container mode serves frontend and API on one port',
        details: { mode: 'aio' },
      };
    }

    const bind = typeof env.PICPEAK_BACKEND_BIND_ADDRESS === 'string'
      ? env.PICPEAK_BACKEND_BIND_ADDRESS.trim()
      : '';
    if (bind === '0.0.0.0' || bind === '::' || bind === '*') {
      return {
        id: 'backend_port_exposure',
        label: 'Backend Port Exposure',
        status: 'fail',
        summary: `Backend port is bound to all interfaces (PICPEAK_BACKEND_BIND_ADDRESS=${bind})`,
        remediation: 'Set PICPEAK_BACKEND_BIND_ADDRESS=127.0.0.1 so the backend API is not directly exposed outside the host.',
        details: { bindAddress: bind },
      };
    }

    if (!bind) {
      return {
        id: 'backend_port_exposure',
        label: 'Backend Port Exposure',
        status: 'skip',
        summary: 'PICPEAK_BACKEND_BIND_ADDRESS is not set in this container environment (only inspectable when passed via .env in production Compose)',
        details: { bindAddress: null },
      };
    }

    return {
      id: 'backend_port_exposure',
      label: 'Backend Port Exposure',
      status: 'pass',
      summary: `Backend bind address restricted (${bind})`,
      details: { bindAddress: bind },
    };
  };

  // 9. Runtime & Resources
  const checkRuntimeAndResources = async () => {
    const mem = typeof readMemoryLimit === 'function'
      ? await readMemoryLimit()
      : await readMemoryLimitBytes(fspImpl.readFile, os.totalmem);

    let sharpOk = true;
    let sharpError = null;
    try {
      if (typeof loadSharp === 'function') {
        loadSharp();
      } else {
        require('sharp');
      }
    } catch (err) {
      sharpOk = false;
      sharpError = redactSecrets(err?.message || 'failed to load sharp', env);
    }

    const details = {
      arch: runtime.arch,
      platform: runtime.platform,
      nodeVersion: runtime.nodeVersion,
      memoryLimitBytes: mem.bytes,
      memorySource: mem.source,
      sharpLoaded: sharpOk,
    };

    if (!sharpOk) {
      return {
        id: 'runtime_and_resources',
        label: 'Runtime & Resources',
        status: 'fail',
        summary: `Sharp native module failed to load on ${runtime.platform}/${runtime.arch}: ${sharpError}`,
        remediation: 'Pull the container image matching your CPU architecture (linux/amd64 or linux/arm64) or reinstall native dependencies.',
        details,
      };
    }

    if (mem.bytes < 512 * MIB) {
      return {
        id: 'runtime_and_resources',
        label: 'Runtime & Resources',
        status: 'fail',
        summary: `Critically low memory limit (${formatBytes(mem.bytes)} via ${mem.source}) on ${runtime.platform}/${runtime.arch} (${runtime.nodeVersion})`,
        remediation: 'Allocate at least 1 GiB of RAM (512 MiB minimum) to avoid Sharp image-processing out-of-memory crashes.',
        details,
      };
    }

    if (mem.bytes < 1 * GIB) {
      return {
        id: 'runtime_and_resources',
        label: 'Runtime & Resources',
        status: 'warn',
        summary: `Low memory limit (${formatBytes(mem.bytes)} via ${mem.source}) on ${runtime.platform}/${runtime.arch} (${runtime.nodeVersion})`,
        remediation: '1 GiB+ RAM is recommended for reliable thumbnail generation and ZIP downloads on NAS devices.',
        details,
      };
    }

    return {
      id: 'runtime_and_resources',
      label: 'Runtime & Resources',
      status: 'pass',
      summary: `${runtime.platform}/${runtime.arch}, Node ${runtime.nodeVersion}, ${formatBytes(mem.bytes)} memory (${mem.source}), Sharp OK`,
      details,
    };
  };

  const checks = await Promise.all([
    checkDatabase(),
    checkRedis(),
    checkPathsAndDisk(),
    checkPublicUrlHttps(),
    checkProxyAndCookies(),
    checkHealthEndpoint(),
    checkSmtp(),
    checkBackendPortExposure(),
    checkRuntimeAndResources(),
  ]);

  const { status, summary } = summarizeStatus(checks);

  return {
    status,
    timestamp: new Date().toISOString(),
    mode,
    runtime,
    summary,
    checks,
  };
}

module.exports = {
  runDoctorChecks,
  redactSecrets,
  parseCookieSecureMode,
  parseRedisTarget,
};
