'use strict';

const fs = require('fs').promises;
const path = require('path');

describe('backup manifest DB type and schedule error text (#2677)', () => {
  const prevClient = process.env.DATABASE_CLIENT;
  const prevDbType = process.env.DB_TYPE;

  afterEach(() => {
    if (prevClient === undefined) delete process.env.DATABASE_CLIENT;
    else process.env.DATABASE_CLIENT = prevClient;
    if (prevDbType === undefined) delete process.env.DB_TYPE;
    else process.env.DB_TYPE = prevDbType;
    jest.resetModules();
  });

  test('backupManifest.getDatabaseType() detects postgresql from DATABASE_CLIENT=pg without DB_TYPE', () => {
    delete process.env.DB_TYPE;
    process.env.DATABASE_CLIENT = 'pg';
    const backupManifest = require('../../src/services/backupManifest');
    expect(backupManifest.getDatabaseType()).toBe('postgresql');
  });

  test('backupManifest.getDatabaseType() returns sqlite when DATABASE_CLIENT is sqlite', () => {
    delete process.env.DB_TYPE;
    process.env.DATABASE_CLIENT = 'sqlite';
    const backupManifest = require('../../src/services/backupManifest');
    expect(backupManifest.getDatabaseType()).toBe('sqlite');
  });

  test('backupService.getDatabaseBackupInfo() falls back to postgresql from DATABASE_CLIENT=pg without DB_TYPE', async () => {
    delete process.env.DB_TYPE;
    process.env.DATABASE_CLIENT = 'pg';
    jest.doMock('../../src/database/db', () => ({
      db: jest.fn(() => ({
        where: function () { return this; },
        orderBy: function () { return this; },
        first: async () => null,
      })),
    }));
    const backupService = require('../../src/services/backupService');
    const info = await backupService.getDatabaseBackupInfo();
    expect(info.type).toBe('postgresql');
    expect(info.backupFile).toBeNull();
  });

  test('backupService error messages name database_backup_schedule (not backup_database_schedule)', async () => {
    const src = await fs.readFile(path.join(__dirname, '../../src/services/backupService.js'), 'utf8');
    expect(src).not.toContain('backup_database_schedule');
    expect(src).toContain('database_backup_schedule');
  });
});
