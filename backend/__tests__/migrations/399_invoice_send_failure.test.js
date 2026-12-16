/**
 * Migration 399: invoices.last_send_error and invoices.last_send_failed_at,
 * added idempotently by up() and dropped cleanly by down().
 */
const knex = require('knex');
const migration = require('../../migrations/core/399_invoice_send_failure');

describe('migration 399 on SQLite', () => {
  let db;

  beforeEach(async () => {
    db = knex({ client: 'sqlite3', connection: { filename: ':memory:' }, useNullAsDefault: true });
    await db.schema.createTable('invoices', (t) => {
      t.increments('id').primary();
      t.string('status');
    });
    await db('invoices').insert({ status: 'scheduled' });
  });

  afterEach(async () => { await db.destroy(); });

  it('adds nullable last_send_error and last_send_failed_at, and a second run changes nothing', async () => {
    await migration.up(db);
    await migration.up(db);
    expect(await db.schema.hasColumn('invoices', 'last_send_error')).toBe(true);
    expect(await db.schema.hasColumn('invoices', 'last_send_failed_at')).toBe(true);
    expect(await db('invoices').select('id', 'last_send_error', 'last_send_failed_at')).toEqual([
      { id: 1, last_send_error: null, last_send_failed_at: null },
    ]);
  });

  it('down() drops both columns, twice, and both directions skip a database without invoices', async () => {
    await migration.up(db);
    await migration.down(db);
    await migration.down(db);
    expect(await db.schema.hasColumn('invoices', 'last_send_error')).toBe(false);
    expect(await db.schema.hasColumn('invoices', 'last_send_failed_at')).toBe(false);
    expect(await db('invoices').count('* as n').first()).toEqual({ n: 1 });
    await db.schema.dropTable('invoices');
    await expect(migration.up(db)).resolves.toBeUndefined();
    await expect(migration.down(db)).resolves.toBeUndefined();
  });
});
