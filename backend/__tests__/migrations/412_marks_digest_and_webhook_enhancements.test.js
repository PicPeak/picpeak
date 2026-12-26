'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const knexFactory = require('knex');
const migration = require('../../migrations/core/412_marks_digest_and_webhook_enhancements');

describe('migration 412_marks_digest_and_webhook_enhancements', () => {
  let db;
  let dbPath;

  beforeEach(async () => {
    dbPath = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'picpeak-m412-')), 'test.sqlite');
    db = knexFactory({
      client: 'sqlite3',
      connection: { filename: dbPath },
      useNullAsDefault: true,
    });
    await db.schema.createTable('events', (t) => { t.increments('id').primary(); });
    await db.schema.createTable('gallery_guests', (t) => { t.increments('id').primary(); });
    await db.schema.createTable('event_feedback_settings', (t) => {
      t.increments('id').primary();
      t.integer('event_id').unsigned().notNullable();
    });
    await db.schema.createTable('webhooks', (t) => {
      t.increments('id').primary();
      t.string('name').notNullable();
    });
  });

  afterEach(async () => {
    await db.destroy();
    fs.rmSync(path.dirname(dbPath), { recursive: true, force: true });
  });

  test('up creates tables/columns idempotently and down rolls them back', async () => {
    await migration.up(db);
    await migration.up(db);

    expect(await db.schema.hasTable('guest_mark_snapshots')).toBe(true);
    expect(await db.schema.hasTable('upload_batch_notifications')).toBe(true);
    expect(await db.schema.hasColumn('event_feedback_settings', 'notify_marks_changed')).toBe(true);
    expect(await db.schema.hasColumn('event_feedback_settings', 'notify_marks_delay_seconds')).toBe(true);
    expect(await db.schema.hasColumn('webhooks', 'exclude_pii')).toBe(true);
    expect(await db.schema.hasColumn('webhooks', 'preset')).toBe(true);

    await migration.down(db);

    expect(await db.schema.hasTable('guest_mark_snapshots')).toBe(false);
    expect(await db.schema.hasTable('upload_batch_notifications')).toBe(false);
    expect(await db.schema.hasColumn('event_feedback_settings', 'notify_marks_changed')).toBe(false);
    expect(await db.schema.hasColumn('event_feedback_settings', 'notify_marks_delay_seconds')).toBe(false);
    expect(await db.schema.hasColumn('webhooks', 'exclude_pii')).toBe(false);
    expect(await db.schema.hasColumn('webhooks', 'preset')).toBe(false);
  });
});
