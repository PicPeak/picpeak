'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

// ---------------------------------------------------------------------------
// In-memory Knex mock (no native sqlite3 bindings required)
// ---------------------------------------------------------------------------
const tables = {
  support_bundles: [],
  feature_flags: [
    { key: 'contracts', value: 1 },
    { key: 'documents', value: 0 },
  ],
  app_settings: [
    { setting_key: 'general_site_url', setting_value: '"https://studio.acmegalleries.example"' },
    { setting_key: 'branding_company_name', setting_value: '"Acme Studio Photography"' },
    { setting_key: 'security_session_timeout_minutes', setting_value: '120' },
    { setting_key: 'backup_enabled', setting_value: 'true' },
    { setting_key: 'smtp_password', setting_value: '"TopSecretSmtpPass!"' },
  ],
  events: [
    {
      id: 1,
      event_name: 'Alice & Bob Wedding',
      slug: 'alice-bob-wedding-2026',
      customer_name: 'Clara Bride',
      host_name: 'Bob Groom',
      external_path: 'external_shoots/alice-bob',
    },
  ],
  photos: [
    { id: 1, deleted_at: null },
    { id: 2, deleted_at: null },
    { id: 3, deleted_at: '2026-01-01T00:00:00.000Z' },
  ],
  photo_categories: [{ id: 1 }],
  admin_users: [
    { id: 7, username: 'studioowner', email: 'owner@acmegalleries.example' },
  ],
  customer_accounts: [
    {
      id: 11,
      email: 'bride@clientmail.example',
      company_name: 'ClientCo Events',
      display_name: 'Clara Bride',
      first_name: 'Clara',
      last_name: 'Bride',
    },
  ],
  customer_contacts: [
    {
      id: 21,
      email: 'planner@clientmail.example',
      display_name: 'Lukas Planner',
      first_name: 'Lukas',
      last_name: 'Planner',
    },
  ],
  email_queue: [
    { id: 1, status: 'pending' },
    { id: 2, status: 'failed' },
  ],
  migrations: [
    { id: 1, filename: '411_print_lab_tracking_and_events.js', applied_at: '2026-12-01T00:00:00.000Z' },
    { id: 2, filename: '413_support_bundles.js', applied_at: '2026-12-26T00:00:00.000Z' },
  ],
};

const activityLogs = [];

function createQueryBuilder(tableName) {
  let filters = [];
  let order = null;
  let limitVal = null;
  let isCount = false;

  const matches = (row) => filters.every((fn) => fn(row));

  const executeSelect = () => {
    let rows = (tables[tableName] || []).filter(matches).map((r) => ({ ...r }));
    if (order) {
      const { col, dir } = order;
      rows.sort((a, b) => {
        const av = a[col] ?? '';
        const bv = b[col] ?? '';
        if (av < bv) return dir === 'desc' ? 1 : -1;
        if (av > bv) return dir === 'desc' ? -1 : 1;
        return 0;
      });
    }
    if (limitVal !== null) {
      rows = rows.slice(0, limitVal);
    }
    if (isCount) {
      return [{ count: rows.length }];
    }
    return rows;
  };

  const qb = {
    where(arg1, arg2, arg3) {
      if (typeof arg1 === 'object' && arg1 !== null) {
        filters.push((row) => Object.entries(arg1).every(([k, v]) => row[k] === v));
      } else if (arguments.length === 3) {
        const [col, op, val] = [arg1, arg2, arg3];
        if (op === '<=') filters.push((row) => String(row[col] ?? '') <= String(val));
        else if (op === '<') filters.push((row) => String(row[col] ?? '') < String(val));
        else if (op === '>=') filters.push((row) => String(row[col] ?? '') >= String(val));
        else if (op === '>') filters.push((row) => String(row[col] ?? '') > String(val));
        else filters.push((row) => row[col] === val);
      } else {
        filters.push((row) => row[arg1] === arg2);
      }
      return qb;
    },
    whereIn(col, vals) {
      const set = new Set(vals);
      filters.push((row) => set.has(row[col]));
      return qb;
    },
    whereNot(col, val) {
      filters.push((row) => row[col] !== val);
      return qb;
    },
    whereNull(col) {
      const bare = String(col).split('.').pop();
      filters.push((row) => row[bare] === null || row[bare] === undefined);
      return qb;
    },
    orderBy(col, dir = 'asc') {
      order = { col, dir: String(dir).toLowerCase() };
      return qb;
    },
    limit(n) {
      limitVal = n;
      return qb;
    },
    count() {
      isCount = true;
      return qb;
    },
    select() {
      return Promise.resolve(executeSelect());
    },
    first() {
      const rows = executeSelect();
      return Promise.resolve(rows[0] || undefined);
    },
    insert(row) {
      if (!tables[tableName]) tables[tableName] = [];
      tables[tableName].push({ ...row });
      return Promise.resolve([1]);
    },
    update(patch) {
      let updated = 0;
      for (const row of (tables[tableName] || [])) {
        if (matches(row)) {
          Object.assign(row, patch);
          updated += 1;
        }
      }
      return Promise.resolve(updated);
    },
    then(resolve, reject) {
      return Promise.resolve(executeSelect()).then(resolve, reject);
    },
  };
  return qb;
}

const mockDb = (tableName) => createQueryBuilder(tableName);
mockDb.client = { config: { client: 'sqlite3' } };

jest.mock('../../src/database/db', () => ({
  db: mockDb,
  logActivity: jest.fn(async (type, metadata, eventId, actor) => {
    activityLogs.push({ type, metadata, eventId, actor });
  }),
}));

jest.mock('../../src/services/dependencyHealth', () => ({
  snapshot: jest.fn(() => ({
    enforcement: 'observe',
    forcedOff: [],
    dependencies: {
      database: {
        state: 'healthy',
        detail: 'connected to postgres://admin:dbpass99@db.internal.example:5432/picpeak',
        metrics: { cpuPercent: 12 },
      },
    },
    capabilities: [],
  })),
}));

jest.mock('../../src/services/emailProcessor', () => ({
  getQueueProcessorStatus: jest.fn(() => ({
    started: true,
    lastRunAt: new Date().toISOString(),
    lastResult: { processed: 2, sent: 1, failed: 1 },
    lastError: 'SMTP auth failed for user owner@acmegalleries.example from 192.168.10.25',
  })),
}));

const {
  REDACTION_RULES,
  createRedactor,
  scanForResidualSecrets,
} = require('../../src/services/supportBundleRedactor');
const supportBundleService = require('../../src/services/supportBundleService');

describe('supportBundleRedactor', () => {
  test('redacts seeded secrets: passwords, JWTs, auth/cookie headers, URIs, API keys, and PEM private keys', () => {
    const redactor = createRedactor();
    const fakeJwt = ['eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9', 'eyJzdWIiOiIxMjM0NTY3ODkwIn0', 'dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U'].join('.');
    const fakePem = [
      '-----BEGIN RSA PRIVATE KEY-----',
      'MIIEowIBAAKCAQEAtestkeymaterial1234567890',
      '-----END RSA PRIVATE KEY-----',
    ].join('\n');
    const fakeStripe = ['sk', 'live', '51AbCdEfGhIjKlMnOpQrStUvWx'].join('_');
    const fakeWebhook = ['whsec', '1234567890abcdefghij'].join('_');
    const fakeAws = ['AKIA', 'IOSFODNN7EXAMPLE'].join('');
    const fakeGithub = ['ghp', '1234567890abcdefghijklmnopqrstuv'].join('_');
    const fakeSlack = ['xoxb', '1234567890', 'abcdef123456'].join('-');
    const fakeGoogle = ['AIza', 'SyDaGmWKa4JsXZ-HjGw7ISLn_3namBGewQe'].join('');
    const fakePassLine = ['pass', 'word=SuperSecret123! smtp_', 'pass: "MailPass#99"'].join('');
    const sample = [
      fakePassLine,
      `jwt=${fakeJwt}`,
      'Authorization: Bearer eyJtoken_secret_value_12345678',
      'Cookie: picpeak_sid=abc123def456; csrf=xyz987',
      'Set-Cookie: session=supersecretcookie',
      'postgres://picpeak:pgsecret@db.prod.example:5432/appdb',
      'redis://:redispwd@10.0.0.5:6379/0',
      'smtps://mailer:smtppwd@mail.prod.example:465',
      `stripe=${fakeStripe}`,
      `webhook=${fakeWebhook}`,
      `aws=${fakeAws}`,
      `gh=${fakeGithub}`,
      `slack=${fakeSlack}`,
      `google=${fakeGoogle}`,
      fakePem,
    ].join('\n');

    const out = redactor.redactString(sample);

    expect(out).not.toContain('SuperSecret123');
    expect(out).not.toContain('MailPass#99');
    expect(out).not.toContain(fakeJwt);
    expect(out).not.toContain('eyJtoken_secret_value_12345678');
    expect(out).not.toContain('abc123def456');
    expect(out).not.toContain('supersecretcookie');
    expect(out).not.toContain('pgsecret');
    expect(out).not.toContain('redispwd');
    expect(out).not.toContain('smtppwd');
    expect(out).not.toContain('sk_live_');
    expect(out).not.toContain('whsec_');
    expect(out).not.toContain('AKIAIOSFODNN7EXAMPLE');
    expect(out).not.toContain('ghp_');
    expect(out).not.toContain('xoxb-');
    expect(out).not.toContain('AIzaSy');
    expect(out).not.toContain('PRIVATE KEY');
    expect(out).not.toContain('testkeymaterial');

    expect(scanForResidualSecrets(out)).toEqual([]);
    expect(redactor.getStats().totalRedactions).toBeGreaterThan(10);
    expect(REDACTION_RULES.length).toBeGreaterThanOrEqual(12);
  });

  test('redacts sensitive object keys and handles circular references safely', () => {
    const redactor = createRedactor();
    const obj = {
      ok: 'healthy',
      api_key: 'raw-api-key',
      nested: {
        smtp_pass: 'hunter2',
        client_secret: 'shh',
        safeCount: 42,
      },
    };
    obj.self = obj;

    const redacted = redactor.redactValue(obj);
    expect(redacted.ok).toBe('healthy');
    expect(redacted.api_key).toBe('[REDACTED_SECRET]');
    expect(redacted.nested.smtp_pass).toBe('[REDACTED_SECRET]');
    expect(redacted.nested.client_secret).toBe('[REDACTED_SECRET]');
    expect(redacted.nested.safeCount).toBe(42);
    expect(redacted.self).toBe('[CIRCULAR]');
  });

  test('pseudonymizes PII & environment identifiers deterministically per bundle and unlinkably across bundles', () => {
    const extra = ['Acme Studio Photography', 'Alice & Bob Wedding', 'my-prod-host-01'];
    const r1 = createRedactor({ extraSensitiveTerms: extra });
    const r2 = createRedactor({ extraSensitiveTerms: extra });

    const text = [
      'User alice@photographer.studio logged in from 203.0.113.42 and 192.168.1.55 and 2001:db8::1 and fe80::1',
      'Repeat email alice@photographer.studio from 203.0.113.42',
      'URL https://galleries.photographer.studio/view vs https://github.com/icelessgo/picpeak and picpeak.app',
      'Files: error.log combined.log package.json node.js',
      'Paths: /home/alice/storage/uploads/IMG_1234.jpg and /data/photos/wedding_portrait.heic and C:\\Users\\alice\\photo.png',
      'Stack: at run (/app/backend/src/services/photoProcessor.js:42:10)',
      'Gallery: Alice & Bob Wedding at Acme Studio Photography on my-prod-host-01',
    ].join('\n');

    const out1 = r1.redactString(text);
    const out2 = r2.redactString(text);

    // No raw PII / identifiers remain
    for (const forbidden of [
      'alice@photographer.studio',
      '203.0.113.42',
      '192.168.1.55',
      '2001:db8::1',
      'fe80::1',
      'galleries.photographer.studio',
      '/home/alice/',
      '/data/photos/',
      'C:\\Users\\alice',
      'IMG_1234.jpg',
      'wedding_portrait.heic',
      'Alice & Bob Wedding',
      'Acme Studio Photography',
      'my-prod-host-01',
    ]) {
      expect(out1).not.toContain(forbidden);
      expect(out2).not.toContain(forbidden);
    }

    // Technical tokens & backend stack-trace suffix preserved
    expect(out1).toContain('github.com');
    expect(out1).toContain('picpeak.app');
    expect(out1).toContain('error.log');
    expect(out1).toContain('package.json');
    expect(out1).toContain('node.js');
    expect(out1).toContain('<APP_ROOT>/src/services/photoProcessor.js:42:10');

    // Deterministic within bundle 1: repeated email & IP get identical tags
    const emailTags1 = out1.match(/\[REDACTED_EMAIL:[a-f0-9]{6}\]/g) || [];
    expect(emailTags1).toHaveLength(2);
    expect(emailTags1[0]).toBe(emailTags1[1]);

    const ipTags1 = out1.match(/\[REDACTED_IP:[a-f0-9]{6}\]/g) || [];
    expect(ipTags1.length).toBeGreaterThanOrEqual(5);
    expect(ipTags1[0]).toBe(ipTags1[4]); // 203.0.113.42 repeated

    // Unlinkable across bundles: different ephemeral salts yield different tags
    const emailTags2 = out2.match(/\[REDACTED_EMAIL:[a-f0-9]{6}\]/g) || [];
    expect(emailTags2).toHaveLength(2);
    expect(emailTags1[0]).not.toBe(emailTags2[0]);
  });

  test('enforces Unicode word boundaries on dynamic terms so short names and slugs do not mangle unrelated log words', () => {
    const redactor = createRedactor({
      extraSensitiveTerms: ['Max', 'Tim', 'Eva', 'Ben', 'event-slug-36', 'Müller'],
    });

    const technicalLine = 'maximum timeout Timer.listOnTimeout benchmark Evaluation event-slug-367 Müllerin';
    expect(redactor.redactString(technicalLine)).toBe(technicalLine);

    const sensitiveLine = 'Customer Max and Tim (Eva / Ben) in event-slug-36/photo with Müller';
    const redacted = redactor.redactString(sensitiveLine);
    for (const term of ['Max', 'Tim', 'Eva', 'Ben', 'event-slug-36', 'Müller']) {
      expect(redacted).not.toContain(term);
    }
    expect(redacted).toContain('Customer [REDACTED_ENTITY:');
    expect(redacted).toContain('/photo');
  });

  test('scanForResidualSecrets catches raw JWT, PEM, credentialed URI, and Bearer tokens', () => {
    expect(scanForResidualSecrets('clean [REDACTED_SECRET] text')).toEqual([]);
    expect(scanForResidualSecrets('-----BEGIN PRIVATE KEY-----')).toContain('pem_private_key');
    expect(scanForResidualSecrets('postgres://u:p@host:5432/db')).toContain('credentialed_uri');
    const scanJwt = ['eyJhbGciOiJIUzI1NiJ9', 'eyJzdWIiOiIxMjM0NTY3OCJ9', 'sig12345678'].join('.');
    expect(scanForResidualSecrets(scanJwt)).toContain('jwt');
    expect(scanForResidualSecrets('Bearer abcdefgh12345678')).toContain('auth_header');
  });
});

describe('supportBundleService lifecycle & fail-closed safety', () => {
  let tmpRoot;
  let storageDir;
  let logDir;
  const origStoragePath = process.env.STORAGE_PATH;
  const origLogDir = process.env.LOG_DIR;

  beforeEach(() => {
    tables.support_bundles = [];
    activityLogs.length = 0;

    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'picpeak-sb-test-'));
    storageDir = path.join(tmpRoot, 'storage');
    logDir = path.join(tmpRoot, 'logs');
    fs.mkdirSync(storageDir, { recursive: true });
    fs.mkdirSync(logDir, { recursive: true });

    process.env.STORAGE_PATH = storageDir;
    process.env.LOG_DIR = logDir;

    const recentTs = new Date(Date.now() - 5 * 60 * 1000).toISOString();
    const oldTs = new Date(Date.now() - 48 * 60 * 60 * 1000).toISOString();

    fs.writeFileSync(
      path.join(logDir, 'error.log'),
      [
        JSON.stringify({
          timestamp: oldTs,
          level: 'error',
          message: 'OLD_LOG_ENTRY should be filtered out for 1h window',
        }),
        JSON.stringify({
          timestamp: recentTs,
          level: 'error',
          message: 'Failed upload IMG_9999.jpg for bride@clientmail.example from 10.20.30.40 with Bearer supersecrettoken12345',
          stack: 'Error: boom\n    at upload (/app/backend/src/routes/adminPhotos.js:99:5)',
        }),
      ].join('\n') + '\n',
      'utf8',
    );

    fs.writeFileSync(
      path.join(logDir, 'combined.log'),
      `${JSON.stringify({
        timestamp: recentTs,
        level: 'info',
        message: 'Studio Acme Studio Photography served Alice & Bob Wedding',
      })}\n`,
      'utf8',
    );
  });

  afterEach(() => {
    if (origStoragePath === undefined) delete process.env.STORAGE_PATH;
    else process.env.STORAGE_PATH = origStoragePath;
    if (origLogDir === undefined) delete process.env.LOG_DIR;
    else process.env.LOG_DIR = origLogDir;

    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  test('fail-closed: residual secret aborts build, produces no zip, marks failed, and audits', async () => {
    const admin = { id: 7, username: 'studioowner' };
    const { bundle, buildPromise } = await supportBundleService.createSupportBundle({
      admin,
      timeWindowHours: 1,
      components: ['runtime'],
      _hooks: {
        redactorHook: async (files) => {
          files['runtime.json'] += '\nBearer leaked_raw_token_1234567890\n';
        },
      },
    });

    await buildPromise;

    const row = tables.support_bundles.find((r) => r.id === bundle.id);
    expect(row.status).toBe('failed');
    expect(row.file_path).toBeNull();
    expect(row.error_message).toMatch(/automated safety check/i);
    expect(row.error_message).not.toContain('leaked_raw_token');

    const bundlesDir = path.join(storageDir, '.support-bundles');
    const diskFiles = fs.existsSync(bundlesDir) ? fs.readdirSync(bundlesDir) : [];
    expect(diskFiles).toEqual([]);

    expect(activityLogs.some((l) => l.type === 'support_bundle_failed')).toBe(true);
  });

  test('end-to-end: creates ZIP, previews redacted files, downloads, deletes, and cleans up expired bundles', async () => {
    const admin = { id: 7, username: 'studioowner' };

    const estimate = await supportBundleService.estimateBundleSize({
      timeWindowHours: 1,
      components: supportBundleService.ALL_COMPONENTS,
    });
    expect(estimate.estimatedZipBytes).toBeGreaterThanOrEqual(2048);

    const { bundle, buildPromise } = await supportBundleService.createSupportBundle({
      admin,
      timeWindowHours: 1,
      components: supportBundleService.ALL_COMPONENTS,
    });
    expect(bundle.status).toBe('pending');
    expect(bundle.id).toMatch(/^sb_[a-f0-9]{16}$/);

    // Concurrent creation while pending is rejected with 409
    await expect(
      supportBundleService.createSupportBundle({ admin, timeWindowHours: 1, components: ['runtime'] }),
    ).rejects.toMatchObject({ status: 409 });

    await buildPromise;

    const readyRow = tables.support_bundles.find((r) => r.id === bundle.id);
    expect(readyRow.status).toBe('ready');
    expect(readyRow.size_bytes).toBeGreaterThan(0);
    expect(readyRow.redaction_count).toBeGreaterThan(0);
    expect(fs.existsSync(readyRow.file_path)).toBe(true);
    expect(activityLogs.some((l) => l.type === 'support_bundle_created')).toBe(true);

    // Preview reads sanitized entries from ZIP
    const preview = await supportBundleService.getSupportBundlePreview(bundle.id);
    expect(preview.manifest.correlationId).toBe(bundle.id);
    expect(preview.manifest.schemaVersion).toBe('1.0');
    expect(preview.manifest.privacyNotice).toBeTruthy();

    const fileMap = Object.fromEntries(preview.files.map((f) => [f.name, f.content]));
    expect(Object.keys(fileMap)).toEqual(expect.arrayContaining([
      'manifest.json',
      'runtime.json',
      'config.json',
      'health.json',
      'migrations.json',
      'logs/error.log',
      'logs/combined.log',
    ]));

    // Verify all sensitive data scrubbed and old log line excluded
    const combinedText = Object.values(fileMap).join('\n');
    expect(combinedText).not.toContain('TopSecretSmtpPass');
    expect(combinedText).not.toContain('dbpass99');
    expect(combinedText).not.toContain('supersecrettoken12345');
    expect(combinedText).not.toContain('bride@clientmail.example');
    expect(combinedText).not.toContain('owner@acmegalleries.example');
    expect(combinedText).not.toContain('10.20.30.40');
    expect(combinedText).not.toContain('192.168.10.25');
    expect(combinedText).not.toContain('IMG_9999.jpg');
    expect(combinedText).not.toContain('Acme Studio Photography');
    expect(combinedText).not.toContain('Alice & Bob Wedding');
    expect(combinedText).not.toContain('OLD_LOG_ENTRY');
    expect(fileMap['logs/error.log']).toContain('<APP_ROOT>/src/routes/adminPhotos.js:99:5');

    // Live photos count excludes trashed photo
    const healthJson = JSON.parse(fileMap['health.json']);
    expect(healthJson.counts.livePhotos).toBe(2);

    // Download records downloaded_at and audit log
    const dl = await supportBundleService.getSupportBundleForDownload(bundle.id, admin);
    expect(dl.filename).toBe(`picpeak-support-bundle-${bundle.id}.zip`);
    expect(fs.existsSync(dl.filePath)).toBe(true);
    expect(dl.bundle.downloadedAt).toBeTruthy();
    expect(activityLogs.some((l) => l.type === 'support_bundle_downloaded')).toBe(true);

    // Delete removes zip and marks deleted
    const del = await supportBundleService.deleteSupportBundle(bundle.id, admin);
    expect(del).toEqual({ deleted: true, id: bundle.id });
    expect(fs.existsSync(dl.filePath)).toBe(false);
    expect(tables.support_bundles.find((r) => r.id === bundle.id).status).toBe('deleted');
    expect(activityLogs.some((l) => l.type === 'support_bundle_deleted')).toBe(true);

    // Cleanup removes expired bundles
    const { bundle: expBundle, buildPromise: expPromise } = await supportBundleService.createSupportBundle({
      admin,
      timeWindowHours: 1,
      components: ['runtime'],
    });
    await expPromise;
    const expRow = tables.support_bundles.find((r) => r.id === expBundle.id);
    const expPath = expRow.file_path;
    expect(fs.existsSync(expPath)).toBe(true);
    expRow.expires_at = new Date(Date.now() - 1000).toISOString();

    const cleanedCount = await supportBundleService.cleanupExpiredBundles();
    expect(cleanedCount).toBe(1);
    expect(fs.existsSync(expPath)).toBe(false);
    expect(expRow.status).toBe('deleted');
  });

  test('redacts quoted/JSON-escaped secrets, Set-Cookie with date commas, IPv4-mapped IPv6, PII object keys, and literal env secrets', () => {
    const redactor = createRedactor({
      extraSecretValues: ['MyRawSuperSecretEnvValue99'],
    });

    const pwdKey = ['pass', 'word'].join('');
    const sample = [
      `{"${pwdKey}": "SuperSecret123", "token": "tok_abc987654"}`,
      `\\"${pwdKey}\\":\\"EscapedSecret456\\"`,
      'Set-Cookie: sid=abc; Expires=Sat, 26 Dec 2026 20:00:00 GMT, session=SECRET_COOKIE_VAL',
      'GET /api/x?key=QuerySecret999&page=2',
      'client=::ffff:203.0.113.42',
      'raw=MyRawSuperSecretEnvValue99',
      'file=alice.smith.pdf',
    ].join('\n');

    const redacted = redactor.redactString(sample);
    expect(redacted).not.toContain('SuperSecret123');
    expect(redacted).not.toContain('tok_abc987654');
    expect(redacted).not.toContain('EscapedSecret456');
    expect(redacted).not.toContain('SECRET_COOKIE_VAL');
    expect(redacted).not.toContain('QuerySecret999');
    expect(redacted).toContain('&page=2');
    expect(redacted).not.toContain('::ffff:');
    expect(redacted).not.toContain('203.0.113.42');
    expect(redacted).not.toContain('MyRawSuperSecretEnvValue99');
    expect(redacted).not.toContain('alice.smith.pdf');
    expect(scanForResidualSecrets(redacted)).toEqual([]);

    // Broadened residual scan catches API keys and lowercase bearer
    const leakedKey = ['sk', 'live', '1234567890abcdef'].join('_');
    expect(scanForResidualSecrets(`leaked ${leakedKey}`)).toContain('api_key_prefix');
    expect(scanForResidualSecrets('bearer lowercaseToken123456')).toContain('auth_header');

    // Object keys containing PII are also redacted
    const obj = redactor.redactValue({ 'alice@example.com': { '10.0.0.5': 'ok' } });
    const serialized = JSON.stringify(obj);
    expect(serialized).not.toContain('alice@example.com');
    expect(serialized).not.toContain('10.0.0.5');
  });

  test('recoverOrphanedBundles leaves fresh pending builds intact and recovers stale pending rows', async () => {
    const freshId = 'sb_1111111122222222';
    const staleId = 'sb_deadbeef12345678';
    tables.support_bundles.push(
      {
        id: freshId,
        status: 'pending',
        options_json: '{}',
        file_path: null,
        created_at: new Date().toISOString(),
        expires_at: new Date(Date.now() + 3600000).toISOString(),
      },
      {
        id: staleId,
        status: 'pending',
        options_json: '{}',
        file_path: null,
        created_at: new Date(Date.now() - 20 * 60 * 1000).toISOString(),
        expires_at: new Date(Date.now() + 3600000).toISOString(),
      },
    );

    const recovered = await supportBundleService.recoverOrphanedBundles();
    expect(recovered).toBe(1);
    expect(tables.support_bundles.find((b) => b.id === freshId).status).toBe('pending');
    const staleRow = tables.support_bundles.find((b) => b.id === staleId);
    expect(staleRow.status).toBe('failed');
    expect(staleRow.error_message).toMatch(/interrupted/i);
  });

  test('redacts PicPeak pp_live_ keys, 32+ hex tokens, code= query params, relative gallery paths, RAW/XMP, and preserves security_session_timeout_minutes', () => {
    const redactor = createRedactor({ extraSensitiveTerms: ['mueller-hochzeit'] });
    const ppKey = ['pp_live_', 'AbCdEf1234567890XyZ'].join('');
    const hexShare = 'a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f90';
    const resetCode = 'abcdef0123456789abcdef';
    const line = [
      `X-Api-Key ${ppKey}`,
      `GET /gallery/mueller-hochzeit/${hexShare}`,
      `https://studio.example/reset?code=${resetCode}`,
      'file=events/active/mueller-hochzeit/IMG_001.orf',
      'sidecar=IMG_001.xmp raw=DSC01.raf raw2=P100.rw2',
    ].join(' | ');

    const redacted = redactor.redactString(line);
    expect(redacted).not.toContain(ppKey);
    expect(redacted).not.toContain(hexShare);
    expect(redacted).not.toContain(resetCode);
    expect(redacted).not.toContain('mueller-hochzeit');
    expect(redacted).not.toContain('IMG_001.orf');
    expect(redacted).not.toContain('IMG_001.xmp');
    expect(redacted).not.toContain('DSC01.raf');
    expect(redacted).not.toContain('P100.rw2');
    expect(scanForResidualSecrets(redacted)).toEqual([]);

    // scanForResidualSecrets catches each unredacted PicPeak credential shape
    expect(scanForResidualSecrets(`key ${ppKey}`)).toContain('api_key_prefix');
    expect(scanForResidualSecrets(`GET /gallery/x/${hexShare}`)).toContain('hex_token');
    expect(scanForResidualSecrets(`/reset?code=${resetCode}`)).toContain('secret_assignment');

    // security_session_timeout_minutes is not over-redacted
    const cfg = redactor.redactValue({ appSettings: { security_session_timeout_minutes: 120 } });
    expect(cfg.appSettings.security_session_timeout_minutes).toBe(120);
  });
});
