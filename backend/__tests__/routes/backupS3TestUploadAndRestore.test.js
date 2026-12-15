'use strict';

const express = require('express');
const fs = require('fs').promises;
const os = require('os');
const path = require('path');
const request = require('supertest');

const mockUpload = jest.fn();
const mockDownload = jest.fn();
const mockDelete = jest.fn();
const mockCapabilityEvidence = jest.fn();
const mockLoggerInfo = jest.fn();
const mockLoggerError = jest.fn();
const mockLoggerWarn = jest.fn();

let mockAppSettings = [];
let mockBackupRuns = [];

jest.mock('../../src/database/db', () => {
  const makeQuery = (table) => {
    const state = { where: {}, whereNull: [] };
    const chain = {
      where(a, b) {
        if (typeof a === 'object') Object.assign(state.where, a);
        else state.where[a] = b;
        return chain;
      },
      whereNotNull() { return chain; },
      orderBy() { return chain; },
      limit() { return chain; },
      select() { return chain; },
      update: jest.fn(async () => 1),
      then(resolve, reject) {
        if (table === 'app_settings') {
          let rows = mockAppSettings;
          if (state.where.setting_type) {
            rows = rows.filter((r) => r.setting_type === state.where.setting_type);
          }
          if (state.where.setting_key) {
            rows = rows.filter((r) => r.setting_key === state.where.setting_key);
          }
          return Promise.resolve(rows).then(resolve, reject);
        }
        if (table === 'backup_runs') {
          return Promise.resolve(mockBackupRuns).then(resolve, reject);
        }
        return Promise.resolve([]).then(resolve, reject);
      },
    };
    return chain;
  };
  const db = jest.fn((table) => makeQuery(table));
  db.fn = { now: () => new Date().toISOString() };
  return { db };
});

jest.mock('../../src/middleware/auth', () => ({
  adminAuth: (req, _res, next) => {
    req.admin = { id: 7, email: 'admin@secret.test', role: 'super_admin' };
    req.user = { id: 7, email: 'admin@secret.test', role: 'super_admin' };
    next();
  },
}));

jest.mock('../../src/middleware/permissions', () => ({
  requirePermission: () => (_req, _res, next) => next(),
  requireSuperAdmin: () => (_req, _res, next) => next(),
  isSuperAdminUser: () => true,
}));

jest.mock('../../src/services/storage/s3Storage', () => {
  return jest.fn().mockImplementation(() => ({
    upload: mockUpload,
    download: mockDownload,
    delete: mockDelete,
  }));
});

jest.mock('../../src/usage/capabilityEvidence', () => ({
  capabilityEvidence: (...args) => mockCapabilityEvidence(...args),
}));

jest.mock('../../src/utils/logger', () => ({
  info: (...args) => mockLoggerInfo(...args),
  error: (...args) => mockLoggerError(...args),
  warn: (...args) => mockLoggerWarn(...args),
}));

const adminBackupRouter = require('../../src/routes/adminBackup');
const adminRestoreRouter = require('../../src/routes/adminRestore');

const app = express();
app.use(express.json());
app.use('/api/admin/backup', adminBackupRouter);
app.use('/api/admin/restore', adminRestoreRouter);

beforeEach(() => {
  mockUpload.mockReset();
  mockDownload.mockReset();
  mockDelete.mockReset();
  mockCapabilityEvidence.mockReset();
  mockLoggerInfo.mockReset();
  mockLoggerError.mockReset();
  mockLoggerWarn.mockReset();
  mockAppSettings = [];
  mockBackupRuns = [];
});

describe('POST /api/admin/backup/s3/test-upload (#2677)', () => {
  test('passes local file paths to S3StorageAdapter.upload/download and records s3_backups evidence', async () => {
    mockAppSettings = [
      { setting_type: 'backup', setting_key: 'backup_destination_type', setting_value: JSON.stringify('s3') },
      { setting_type: 'backup', setting_key: 'backup_s3_bucket', setting_value: JSON.stringify('test-bucket') },
      { setting_type: 'backup', setting_key: 'backup_s3_region', setting_value: JSON.stringify('eu-west-1') },
      { setting_type: 'backup', setting_key: 'backup_s3_access_key', setting_value: JSON.stringify('ak') },
      { setting_type: 'backup', setting_key: 'backup_s3_secret_key', setting_value: JSON.stringify('sk') },
    ];

    let uploadedContent = null;
    let uploadedLocalPath = null;
    let downloadedLocalPath = null;

    mockUpload.mockImplementation(async (localPath, s3Key) => {
      if (typeof localPath !== 'string') {
        throw new TypeError('localPath must be a string path');
      }
      uploadedLocalPath = localPath;
      uploadedContent = await fs.readFile(localPath, 'utf8');
      expect(s3Key).toMatch(/^test\/backup-test-\d+\.txt$/);
    });

    mockDownload.mockImplementation(async (s3Key, destPath) => {
      if (typeof destPath !== 'string') {
        throw new TypeError('destPath must be a string path');
      }
      downloadedLocalPath = destPath;
      expect(s3Key).toMatch(/^test\/backup-test-\d+\.txt$/);
      await fs.writeFile(destPath, uploadedContent, 'utf8');
    });

    mockDelete.mockResolvedValue(undefined);

    const res = await request(app).post('/api/admin/backup/s3/test-upload');

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.contentMatch).toBe(true);
    expect(mockCapabilityEvidence).toHaveBeenCalledWith(expect.anything(), 's3_storage', 's3_backups');
    // Temp files should be cleaned up
    await expect(fs.access(uploadedLocalPath)).rejects.toThrow();
    await expect(fs.access(downloadedLocalPath)).rejects.toThrow();
  });

  test('cleans up uploaded S3 test object and temp files if download fails', async () => {
    mockAppSettings = [
      { setting_type: 'backup', setting_key: 'backup_destination_type', setting_value: JSON.stringify('s3') },
      { setting_type: 'backup', setting_key: 'backup_s3_bucket', setting_value: JSON.stringify('test-bucket') },
      { setting_type: 'backup', setting_key: 'backup_s3_region', setting_value: JSON.stringify('eu-west-1') },
      { setting_type: 'backup', setting_key: 'backup_s3_access_key', setting_value: JSON.stringify('ak') },
      { setting_type: 'backup', setting_key: 'backup_s3_secret_key', setting_value: JSON.stringify('sk') },
    ];

    let uploadedLocalPath = null;
    let uploadedKey = null;
    mockUpload.mockImplementation(async (localPath, s3Key) => {
      uploadedLocalPath = localPath;
      uploadedKey = s3Key;
    });
    mockDownload.mockRejectedValue(new Error('network blip'));
    mockDelete.mockResolvedValue(undefined);

    const res = await request(app).post('/api/admin/backup/s3/test-upload');

    expect(res.status).toBe(500);
    expect(mockDelete).toHaveBeenCalledWith(uploadedKey);
    expect(mockCapabilityEvidence).not.toHaveBeenCalled();
    await expect(fs.access(uploadedLocalPath)).rejects.toThrow();
  });
});

describe('PUT /api/admin/restore/settings (#2677)', () => {
  test('logs userId instead of req.user.email when updating restore settings', async () => {
    const res = await request(app)
      .put('/api/admin/restore/settings')
      .send({ restore_validate_checksums: true });

    expect(res.status).toBe(200);
    expect(mockLoggerInfo).toHaveBeenCalledWith('Restore settings updated', expect.objectContaining({ userId: 7 }));
    const serialized = JSON.stringify(mockLoggerInfo.mock.calls);
    expect(serialized).not.toContain('admin@secret.test');
  });
});

describe('POST /api/admin/restore/list-backups (#2677)', () => {
  test('reads files.count for disk-only 2.0/3.0 manifests and preserves array manifests', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'picpeak-restore-manifest-'));
    try {
      await fs.writeFile(path.join(tmpDir, 'backup-manifest-bkp-v3.json'), JSON.stringify({
        version: '3.0',
        backup: { id: 'bkp-v3', timestamp: '2026-12-15T10:00:00Z' },
        files: { count: 42, total_size: 102400 },
        database: { backup_file: 'db.sql.gz', size: 4096 },
      }), 'utf8');
      await fs.writeFile(path.join(tmpDir, 'backup-manifest-bkp-v1.json'), JSON.stringify({
        version: '1.0',
        backup: { id: 'bkp-v1', timestamp: '2026-12-14T10:00:00Z' },
        files: ['a.jpg', 'b.jpg'],
      }), 'utf8');

      mockAppSettings = [
        { setting_type: 'backup', setting_key: 'backup_destination_type', setting_value: JSON.stringify('local') },
        { setting_type: 'backup', setting_key: 'backup_destination_path', setting_value: JSON.stringify(tmpDir) },
      ];

      const res = await request(app).post('/api/admin/restore/list-backups').send({ source: 'local' });
      expect(res.status).toBe(200);
      expect(res.body.success).toBe(true);
      const v3 = res.body.data.find((b) => b.manifestId === 'bkp-v3');
      const v1 = res.body.data.find((b) => b.manifestId === 'bkp-v1');
      expect(v3.filesCount).toBe(42);
      expect(v3.files_backed_up).toBe(42);
      expect(v1.filesCount).toBe(2);
      expect(v1.files_backed_up).toBe(2);
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });
});
