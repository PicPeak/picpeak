/**
 * Migration 386 (issue 2619, review of PR 2697): photo_edit_luts.used_at,
 * NULL on existing rows; a second run changes nothing; down() removes it;
 * a database without the table is left alone.
 */
const knex = require('knex');
const migration = require('../../migrations/core/386_photo_edit_lut_use');

describe('migration 386 on SQLite', () => {
  let db;
  beforeEach(async () => {
    db = knex({ client: 'sqlite3', connection: { filename: ':memory:' }, useNullAsDefault: true });
    await db.schema.createTable('photo_edit_luts', (t) => {
      t.string('hash', 64).primary();
      t.integer('size');
      t.text('data');
      t.timestamp('created_at');
    });
    await db('photo_edit_luts').insert({ hash: 'a'.repeat(64), size: 2, data: 'x', created_at: '2026-01-01T00:00:00.000Z' });
  });
  afterEach(async () => { await db.destroy(); });

  it('adds used_at, empty on the rows there, and runs twice', async () => {
    await migration.up(db);
    await migration.up(db);
    expect(await db('photo_edit_luts').first()).toMatchObject({ hash: 'a'.repeat(64), used_at: null });
    await migration.down(db);
    expect(await db.schema.hasColumn('photo_edit_luts', 'used_at')).toBe(false);
    await migration.down(db);
  });

  it('leaves a database without the table alone', async () => {
    await db.schema.dropTable('photo_edit_luts');
    await migration.up(db);
    await migration.down(db);
    expect(await db.schema.hasTable('photo_edit_luts')).toBe(false);
  });
});
