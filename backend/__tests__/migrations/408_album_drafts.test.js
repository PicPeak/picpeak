'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const knexFactory = require('knex');
const migration = require('../../migrations/core/408_album_drafts');

const TABLES = [
  'album_drafts',
  'album_draft_revisions',
  'album_draft_jobs',
  'album_draft_approvals',
  'album_draft_comments',
];

describe('migration 408_album_drafts', () => {
  let db;
  let dbPath;

  beforeEach(async () => {
    dbPath = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'picpeak-m408-')), 'test.sqlite');
    db = knexFactory({
      client: 'sqlite3',
      connection: { filename: dbPath },
      useNullAsDefault: true,
    });
    await db.schema.createTable('events', (t) => { t.increments('id').primary(); });
    await db.schema.createTable('admin_users', (t) => { t.increments('id').primary(); });
    await db.schema.createTable('customer_accounts', (t) => { t.increments('id').primary(); });
    await db.schema.createTable('event_album_products', (t) => { t.string('id', 36).primary(); });
    await db.schema.createTable('feature_flags', (t) => {
      t.string('key', 64).primary();
      t.boolean('value').notNullable().defaultTo(false);
    });
  });

  afterEach(async () => {
    await db.destroy();
    fs.rmSync(path.dirname(dbPath), { recursive: true, force: true });
  });

  test('up creates all 5 tables and seeds albumDrafts=false idempotently', async () => {
    await migration.up(db);
    await migration.up(db);

    for (const table of TABLES) {
      expect(await db.schema.hasTable(table)).toBe(true);
    }
    const flag = await db('feature_flags').where({ key: 'albumDrafts' }).first();
    expect(flag).toBeTruthy();
    expect(Boolean(flag.value)).toBe(false);

    // Enforce unique active_dedup_key on jobs.
    await db('events').insert({ id: 1 });
    await db('album_drafts').insert({ id: 'd-1', event_id: 1, title: 'Test' });
    await db('album_draft_jobs').insert({
      id: 'j-1', draft_id: 'd-1', event_id: 1, status: 'queued',
      dedup_key: 'k1', active_dedup_key: 'k1', params_json: '{}',
    });
    await expect(db('album_draft_jobs').insert({
      id: 'j-2', draft_id: 'd-1', event_id: 1, status: 'queued',
      dedup_key: 'k1', active_dedup_key: 'k1', params_json: '{}',
    })).rejects.toThrow(/UNIQUE/i);

    // Multiple completed rows (active_dedup_key NULL) are allowed.
    await db('album_draft_jobs').insert({
      id: 'j-3', draft_id: 'd-1', event_id: 1, status: 'completed',
      dedup_key: 'k1', active_dedup_key: null, params_json: '{}',
    });
  });

  test('down drops all 5 tables and removes albumDrafts flag cleanly', async () => {
    await migration.up(db);
    await migration.down(db);
    for (const table of TABLES) {
      expect(await db.schema.hasTable(table)).toBe(false);
    }
    expect(await db('feature_flags').where({ key: 'albumDrafts' }).first()).toBeUndefined();
  });
});
