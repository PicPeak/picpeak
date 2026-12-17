'use strict';
/**
 * Migration 400: booking_calendar_connections, booking_external_calendars,
 * and external sync columns on booking_requests — idempotent up() & down().
 */
const knex = require('knex');
const migration = require('../../migrations/core/400_booking_calendar_sync');

describe('migration 400 on SQLite', () => {
  let db;

  beforeEach(async () => {
    db = knex({ client: 'sqlite3', connection: { filename: ':memory:' }, useNullAsDefault: true });
    await db.schema.createTable('booking_requests', (t) => {
      t.increments('id').primary();
      t.string('status');
    });
    await db('booking_requests').insert({ status: 'pending' });
  });

  afterEach(async () => { await db.destroy(); });

  it('creates calendar sync tables and booking_requests columns idempotently', async () => {
    await migration.up(db);
    await migration.up(db);

    expect(await db.schema.hasTable('booking_calendar_connections')).toBe(true);
    expect(await db.schema.hasTable('booking_external_calendars')).toBe(true);
    for (const col of ['external_calendar_id', 'external_event_uid', 'external_event_href', 'external_event_etag', 'external_sync_error']) {
      expect(await db.schema.hasColumn('booking_requests', col)).toBe(true);
    }
    expect(await db('booking_requests').first()).toMatchObject({ id: 1, external_event_uid: null });
  });

  it('down() removes tables and columns cleanly, twice', async () => {
    await migration.up(db);
    await migration.down(db);
    await migration.down(db);

    expect(await db.schema.hasTable('booking_calendar_connections')).toBe(false);
    expect(await db.schema.hasTable('booking_external_calendars')).toBe(false);
    expect(await db.schema.hasColumn('booking_requests', 'external_event_uid')).toBe(false);
    expect(await db('booking_requests').count('* as n').first()).toEqual({ n: 1 });
  });
});
