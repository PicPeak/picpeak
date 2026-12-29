'use strict';

const { runDoctorChecks, redactSecrets } = require('../../src/services/doctorService');
const { formatReport, parseArgs } = require('../../scripts/doctor');

const GIB = 1024 ** 3;
const MIB = 1024 ** 2;

function createMockDb({ client = 'pg', rawError = null, emailConfig = null } = {}) {
  const queryBuilder = {
    first: jest.fn().mockResolvedValue(emailConfig),
  };
  const db = jest.fn((table) => {
    if (table === 'email_configs') return queryBuilder;
    return queryBuilder;
  });
  db.client = { config: { client } };
  db.raw = rawError
    ? jest.fn().mockRejectedValue(rawError)
    : jest.fn().mockResolvedValue({ rows: [{ '?column?': 1 }] });
  return db;
}

function createMockFsp({ freeBytes = 50 * GIB, totalBytes = 100 * GIB, failPaths = {}, missingPaths = {} } = {}) {
  return {
    stat: jest.fn(async (dir) => {
      if (missingPaths[dir]) {
        const err = new Error('ENOENT');
        err.code = 'ENOENT';
        throw err;
      }
      return { isDirectory: () => true };
    }),
    writeFile: jest.fn(async (filePath) => {
      for (const dir of Object.keys(failPaths)) {
        if (filePath.startsWith(dir)) {
          const err = new Error('EACCES: permission denied');
          err.code = 'EACCES';
          throw err;
        }
      }
    }),
    unlink: jest.fn(async () => {}),
    statfs: jest.fn(async () => ({
      bsize: 4096,
      bavail: Math.floor(freeBytes / 4096),
      blocks: Math.floor(totalBytes / 4096),
    })),
    readFile: jest.fn(async () => {
      const err = new Error('ENOENT');
      err.code = 'ENOENT';
      throw err;
    }),
  };
}

function createBaseOptions(overrides = {}) {
  const { env: envOverrides, ...rest } = overrides;
  const env = {
    NODE_ENV: 'production',
    FRONTEND_URL: 'https://gallery.example.com',
    TRUST_PROXY: '1',
    COOKIE_SECURE: 'true',
    STORAGE_PATH: '/data/storage',
    DATA_DIR: '/data/db',
    LOG_DIR: '/data/logs',
    BACKUP_DIR: '/data/backup',
    REDIS_HOST: 'redis',
    PICPEAK_BACKEND_BIND_ADDRESS: '127.0.0.1',
    ...(envOverrides || {}),
  };

  return {
    env,
    db: rest.db || createMockDb({ emailConfig: { smtp_host: 'smtp.example.com', smtp_port: 587, smtp_secure: false } }),
    fsp: rest.fsp || createMockFsp(),
    fs: rest.fs || {
      existsSync: jest.fn(() => true),
      readFileSync: jest.fn(() => {
        const err = new Error('ENOENT');
        err.code = 'ENOENT';
        throw err;
      }),
    },
    probeRedis: rest.probeRedis || jest.fn().mockResolvedValue({ latencyMs: 2 }),
    probeHealthEndpoint: rest.probeHealthEndpoint || jest.fn().mockResolvedValue({ statusCode: 200, latencyMs: 3 }),
    loadSharp: rest.loadSharp || jest.fn(),
    readMemoryLimit: rest.readMemoryLimit || jest.fn().mockResolvedValue({ bytes: 2 * GIB, source: 'cgroup-v2' }),
    isInsideContainer: rest.isInsideContainer || (() => true),
    getStoragePathFn: rest.getStoragePathFn || (() => env.STORAGE_PATH),
    runtimeInfo: rest.runtimeInfo || { arch: 'x64', platform: 'linux', nodeVersion: 'v22.0.0' },
    ...rest,
  };
}

function findCheck(report, id) {
  return report.checks.find((c) => c.id === id);
}

describe('doctorService', () => {
  test('all 9 checks pass in a healthy Compose deployment', async () => {
    const report = await runDoctorChecks(createBaseOptions());

    expect(report.status).toBe('pass');
    expect(report.mode).toBe('compose');
    expect(report.checks).toHaveLength(9);
    expect(report.summary).toEqual({ pass: 9, warn: 0, fail: 0, skip: 0 });
    expect(findCheck(report, 'database').status).toBe('pass');
    expect(findCheck(report, 'redis').status).toBe('pass');
    expect(findCheck(report, 'paths_and_disk').status).toBe('pass');
    expect(findCheck(report, 'public_url_https').status).toBe('pass');
    expect(findCheck(report, 'proxy_and_cookies').status).toBe('pass');
    expect(findCheck(report, 'health_endpoint').status).toBe('pass');
    expect(findCheck(report, 'smtp').status).toBe('pass');
    expect(findCheck(report, 'backend_port_exposure').status).toBe('pass');
    expect(findCheck(report, 'runtime_and_resources').status).toBe('pass');
  });

  test('AIO mode skips Redis when unconfigured and does not flag 0.0.0.0 backend exposure', async () => {
    const report = await runDoctorChecks(createBaseOptions({
      env: {
        PICPEAK_SINGLE_CONTAINER: 'true',
        REDIS_HOST: '',
        PICPEAK_BACKEND_BIND_ADDRESS: '0.0.0.0',
      },
      db: createMockDb({ client: 'sqlite3', emailConfig: null }),
    }));

    expect(report.mode).toBe('aio');
    expect(report.status).toBe('pass');
    expect(report.summary).toEqual({ pass: 7, warn: 0, fail: 0, skip: 2 });
    expect(findCheck(report, 'redis').status).toBe('skip');
    expect(findCheck(report, 'redis').summary).toMatch(/single-container/i);
    expect(findCheck(report, 'backend_port_exposure').status).toBe('pass');
    expect(findCheck(report, 'smtp').status).toBe('skip');
  });

  test('Compose mode skips Redis when neither REDIS_HOST nor REDIS_URL is configured', async () => {
    const probeRedis = jest.fn();
    const report = await runDoctorChecks(createBaseOptions({
      env: { REDIS_HOST: '', REDIS_URL: '' },
      probeRedis,
    }));

    expect(report.mode).toBe('compose');
    expect(findCheck(report, 'redis').status).toBe('skip');
    expect(probeRedis).not.toHaveBeenCalled();
  });

  test('Compose mode fails when backend bind address is 0.0.0.0 and skips when unset', async () => {
    const exposed = await runDoctorChecks(createBaseOptions({
      env: { PICPEAK_BACKEND_BIND_ADDRESS: '0.0.0.0' },
    }));

    expect(findCheck(exposed, 'backend_port_exposure').status).toBe('fail');
    expect(findCheck(exposed, 'backend_port_exposure').remediation).toContain('127.0.0.1');
    expect(exposed.status).toBe('fail');

    const unset = await runDoctorChecks(createBaseOptions({
      env: { PICPEAK_BACKEND_BIND_ADDRESS: '' },
    }));
    expect(findCheck(unset, 'backend_port_exposure').status).toBe('skip');
    expect(findCheck(unset, 'backend_port_exposure').summary).toContain('PICPEAK_BACKEND_BIND_ADDRESS');
  });

  test('proxy and cookie combinations detect login loops, insecure cookies, TRUST_PROXY=0 on HTTPS, and unset/true TRUST_PROXY', async () => {
    const loginLoop = await runDoctorChecks(createBaseOptions({
      env: {
        FRONTEND_URL: 'http://gallery.example.com',
        COOKIE_SECURE: 'true',
        TRUST_PROXY: '1',
      },
    }));
    expect(findCheck(loginLoop, 'public_url_https').status).toBe('warn');
    expect(findCheck(loginLoop, 'proxy_and_cookies').status).toBe('fail');
    expect(findCheck(loginLoop, 'proxy_and_cookies').summary).toMatch(/login loop/i);

    const insecureHttps = await runDoctorChecks(createBaseOptions({
      env: {
        FRONTEND_URL: 'https://gallery.example.com',
        COOKIE_SECURE: 'false',
        TRUST_PROXY: 'true',
      },
    }));
    expect(findCheck(insecureHttps, 'proxy_and_cookies').status).toBe('warn');
    expect(findCheck(insecureHttps, 'proxy_and_cookies').summary).toContain('COOKIE_SECURE=false');
    expect(findCheck(insecureHttps, 'proxy_and_cookies').summary).toContain('TRUST_PROXY=true');

    const disabledProxyHttps = await runDoctorChecks(createBaseOptions({
      env: {
        FRONTEND_URL: 'https://gallery.example.com',
        COOKIE_SECURE: 'true',
        TRUST_PROXY: '0',
      },
    }));
    expect(findCheck(disabledProxyHttps, 'proxy_and_cookies').status).toBe('warn');
    expect(findCheck(disabledProxyHttps, 'proxy_and_cookies').summary).toContain('TRUST_PROXY is 0/false');

    const unsetProxy = await runDoctorChecks(createBaseOptions({
      env: {
        FRONTEND_URL: 'https://gallery.example.com',
        COOKIE_SECURE: 'true',
        TRUST_PROXY: '',
      },
    }));
    expect(findCheck(unsetProxy, 'proxy_and_cookies').status).toBe('warn');
    expect(findCheck(unsetProxy, 'proxy_and_cookies').remediation).toContain('Cloudflare Tunnel');
  });

  test('public_url_https warns when req is provided over non-HTTPS despite https:// FRONTEND_URL', async () => {
    const req = { secure: false, get: () => 'http' };
    const report = await runDoctorChecks(createBaseOptions({ req }));
    expect(findCheck(report, 'public_url_https').status).toBe('warn');
    expect(findCheck(report, 'public_url_https').summary).toMatch(/not detected as HTTPS/i);
  });

  test('paths_and_disk reports fail on non-writable dir and low disk space', async () => {
    const unwritable = await runDoctorChecks(createBaseOptions({
      fsp: createMockFsp({ failPaths: { '/data/storage': true } }),
    }));
    expect(findCheck(unwritable, 'paths_and_disk').status).toBe('fail');
    expect(findCheck(unwritable, 'paths_and_disk').remediation).toContain('chown');

    const lowDisk = await runDoctorChecks(createBaseOptions({
      fsp: createMockFsp({ freeBytes: 2 * GIB, totalBytes: 100 * GIB }),
    }));
    expect(findCheck(lowDisk, 'paths_and_disk').status).toBe('fail');

    const warnDisk = await runDoctorChecks(createBaseOptions({
      fsp: createMockFsp({ freeBytes: 8 * GIB, totalBytes: 100 * GIB }),
    }));
    expect(findCheck(warnDisk, 'paths_and_disk').status).toBe('warn');
  });

  test('SMTP supports webhook transport, skipped config, and active --test-smtp verification', async () => {
    const webhookReport = await runDoctorChecks(createBaseOptions({
      env: { EMAIL_WEBHOOK_URL: 'https://hooks.example.com/secret-token-12345' },
    }));
    const webhookCheck = findCheck(webhookReport, 'smtp');
    expect(webhookCheck.status).toBe('pass');
    expect(webhookCheck.summary).toContain('webhook');
    expect(JSON.stringify(webhookCheck)).not.toContain('secret-token-12345');

    const verify = jest.fn().mockResolvedValue(true);
    const nodemailerMock = { createTransport: jest.fn(() => ({ verify })) };
    const verifiedReport = await runDoctorChecks(createBaseOptions({
      testSmtp: true,
      nodemailer: nodemailerMock,
    }));
    expect(verify).toHaveBeenCalledTimes(1);
    expect(findCheck(verifiedReport, 'smtp').status).toBe('pass');
    expect(findCheck(verifiedReport, 'smtp').details.verified).toBe(true);
  });

  test('secrets are redacted from error messages across database, redis, and smtp', async () => {
    const smtpPass = ['SuperSecret', 'SmtpPass', '999'].join('');
    const redisPass = ['SuperSecret', 'RedisPass', '888'].join('');
    const dbPass = ['SuperSecret', 'DbPass', '777'].join('');

    const report = await runDoctorChecks(createBaseOptions({
      testSmtp: true,
      env: {
        DB_PASSWORD: dbPass,
        REDIS_PASSWORD: redisPass,
        EMAIL_WEBHOOK_SECRET: ['Webhook', 'Secret', '666'].join(''),
      },
      db: createMockDb({
        rawError: new Error(`FATAL: password authentication failed for postgres://picpeak:${dbPass}@db:5432/picpeak`),
        emailConfig: { smtp_host: 'smtp.example.com', smtp_port: 587, smtp_user: 'user', smtp_pass: smtpPass },
      }),
      probeRedis: jest.fn().mockRejectedValue(new Error(`AUTH failed with ${['pass', 'word'].join('')}=${redisPass}`)),
      nodemailer: {
        createTransport: jest.fn(() => ({
          verify: jest.fn().mockRejectedValue(new Error(`Invalid login using ${smtpPass}`)),
        })),
      },
    }));

    const serialized = JSON.stringify(report);
    expect(serialized).not.toContain(dbPass);
    expect(serialized).not.toContain(redisPass);
    expect(serialized).not.toContain(smtpPass);
    expect(serialized).toContain('[REDACTED]');
    expect(redactSecrets('Authorization: Bearer abc123xyz')).toBe('Authorization: Bearer [REDACTED]');
  });

  test('runtime_and_resources warns below 1 GiB, fails below 512 MiB, and fails when sharp throws', async () => {
    const warnMem = await runDoctorChecks(createBaseOptions({
      readMemoryLimit: jest.fn().mockResolvedValue({ bytes: 768 * MIB, source: 'cgroup-v2' }),
    }));
    expect(findCheck(warnMem, 'runtime_and_resources').status).toBe('warn');

    const failMem = await runDoctorChecks(createBaseOptions({
      readMemoryLimit: jest.fn().mockResolvedValue({ bytes: 256 * MIB, source: 'cgroup-v2' }),
    }));
    expect(findCheck(failMem, 'runtime_and_resources').status).toBe('fail');

    const sharpFail = await runDoctorChecks(createBaseOptions({
      loadSharp: jest.fn(() => { throw new Error('Could not load sharp for linux-arm64'); }),
    }));
    expect(findCheck(sharpFail, 'runtime_and_resources').status).toBe('fail');
    expect(findCheck(sharpFail, 'runtime_and_resources').remediation).toContain('architecture');
  });

  test('CLI parseArgs and formatReport handle flags, exit semantics, and skip remediation', async () => {
    expect(parseArgs(['--json', '--test-smtp', '--no-color'])).toMatchObject({
      json: true,
      testSmtp: true,
      noColor: true,
      help: false,
      unknown: [],
    });

    const report = await runDoctorChecks(createBaseOptions({
      db: createMockDb({ emailConfig: null }),
    }));
    const smtpCheck = report.checks.find((c) => c.id === 'smtp');
    smtpCheck.remediation = 'Configure SMTP in Settings -> Email.';
    const text = formatReport(report, { useColor: false });
    expect(text).toContain('[PASS] Database');
    expect(text).toContain('[SKIP] Email / SMTP');
    expect(text).toContain('Fix: Configure SMTP in Settings -> Email.');
    expect(text).toContain('HEALTHY');
  });
});

describe('adminSystemHealth doctor routes', () => {
  function buildDoctorTestApp({ perms = ['system.view'] } = {}) {
    let app;
    const mockRunDoctorChecks = jest.fn().mockResolvedValue({
      status: 'pass',
      mode: 'compose',
      summary: { pass: 9, warn: 0, fail: 0, skip: 0 },
      checks: [],
    });

    jest.isolateModules(() => {
      jest.doMock('../../src/middleware/auth', () => ({
        adminAuth: (req, _res, next) => {
          req.admin = { id: 1, username: 'tester' };
          next();
        },
      }));
      jest.doMock('../../src/middleware/permissions', () => ({
        requirePermission: (required) => (req, res, next) => {
          const list = Array.isArray(required) ? required : [required];
          if (list.some((p) => perms.includes(p))) return next();
          return res.status(403).json({ error: 'Forbidden', code: 'FORBIDDEN' });
        },
        requireSuperAdmin: () => (req, _res, next) => next(),
        userHasAnyPermission: jest.fn(async (_id, required) => required.some((p) => perms.includes(p))),
      }));
      jest.doMock('../../src/services/doctorService', () => ({
        runDoctorChecks: mockRunDoctorChecks,
      }));
      jest.doMock('../../src/database/db', () => ({
        db: jest.fn(),
        logActivity: jest.fn(),
      }));

      const express = require('express');
      const router = require('../../src/routes/adminSystemHealth');
      app = express();
      app.use(express.json());
      app.use('/api/admin/system-health', router);
    });

    return { app, mockRunDoctorChecks };
  }

  test('GET /doctor enforces view permission and stays read-only even with ?testSmtp=true', async () => {
    const request = require('supertest');
    const forbidden = buildDoctorTestApp({ perms: [] });
    const denied = await request(forbidden.app).get('/api/admin/system-health/doctor');
    expect(denied.status).toBe(403);

    const { app, mockRunDoctorChecks } = buildDoctorTestApp({ perms: ['system.view'] });

    const ok = await request(app).get('/api/admin/system-health/doctor');
    expect(ok.status).toBe(200);
    expect(mockRunDoctorChecks).toHaveBeenCalledWith(expect.objectContaining({ testSmtp: false }));

    mockRunDoctorChecks.mockClear();
    const withQuery = await request(app).get('/api/admin/system-health/doctor?testSmtp=true');
    expect(withQuery.status).toBe(200);
    expect(mockRunDoctorChecks).toHaveBeenCalledWith(expect.objectContaining({ testSmtp: false }));
  });

  test('POST /doctor requires system.manage or settings.edit and only enables testSmtp for strict boolean true', async () => {
    const request = require('supertest');
    const viewer = buildDoctorTestApp({ perms: ['system.view'] });
    const denied = await request(viewer.app)
      .post('/api/admin/system-health/doctor')
      .send({ testSmtp: true });
    expect(denied.status).toBe(403);

    const manager = buildDoctorTestApp({ perms: ['system.view', 'system.manage'] });
    const ok = await request(manager.app)
      .post('/api/admin/system-health/doctor')
      .send({ testSmtp: true });
    expect(ok.status).toBe(200);
    expect(manager.mockRunDoctorChecks).toHaveBeenCalledWith(expect.objectContaining({ testSmtp: true }));

    manager.mockRunDoctorChecks.mockClear();
    const stringFalse = await request(manager.app)
      .post('/api/admin/system-health/doctor')
      .send({ testSmtp: 'false' });
    expect(stringFalse.status).toBe(200);
    expect(manager.mockRunDoctorChecks).toHaveBeenCalledWith(expect.objectContaining({ testSmtp: false }));
  });
});
