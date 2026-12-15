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

  test('backupService uses database_backup_schedule in error messages and does not read DB_TYPE', async () => {
    const src = await fs.readFile(path.join(__dirname, '../../src/services/backupService.js'), 'utf8');
    expect(src).not.toContain('backup_database_schedule');
    expect(src).toContain('database_backup_schedule');
    expect(src).not.toContain('process.env.DB_TYPE');
  });
});
