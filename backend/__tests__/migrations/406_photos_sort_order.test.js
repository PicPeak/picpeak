/**
 * Migration 406: photos.sort_order (the photographer's own order). Adds the
 * column empty with its index; a second run is a no-op that keeps the
 * values; a database that already has the column (a fork shipped it under
 * another number) only gains the index; down() removes both.
 */
const knex = require('knex');
const migration = require('../../migrations/core/406_photos_sort_order');

const indexNames = async (db) => (await db.raw("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'photos'"))
  .map((r) => r.name);

describe('migration 406 on SQLite', () => {
  let db;

  beforeEach(async () => {
    db = knex({ client: 'sqlite3', connection: { filename: ':memory:' }, useNullAsDefault: true });
    await db.schema.createTable('photos', (t) => { t.increments('id').primary(); t.integer('event_id'); });
    await db('photos').insert([{ event_id: 1 }, { event_id: 1 }]);
  });

  afterEach(async () => { await db.destroy(); });

  it('adds the column empty, with its index', async () => {
    await migration.up(db);
    expect((await db('photos').select('sort_order')).map((r) => r.sort_order)).toEqual([null, null]);
    expect(await indexNames(db)).toContain('idx_photos_event_sort_order');
  });

  it('keeps the values on a second run', async () => {
    await migration.up(db);
    await db('photos').where({ id: 2 }).update({ sort_order: 1 });
    await migration.up(db);
    expect((await db('photos').where({ id: 2 }).first()).sort_order).toBe(1);
  });

  it('leaves a column that already exists alone and adds the index', async () => {
    await db.schema.alterTable('photos', (t) => { t.integer('sort_order').nullable(); });
    await db('photos').where({ id: 1 }).update({ sort_order: 7 });
    await migration.up(db);
    expect((await db('photos').where({ id: 1 }).first()).sort_order).toBe(7);
    expect(await indexNames(db)).toContain('idx_photos_event_sort_order');
  });

  it('down() removes the column and the index', async () => {
    await migration.up(db);
    await migration.down(db);
    expect(await db.schema.hasColumn('photos', 'sort_order')).toBe(false);
    expect(await indexNames(db)).not.toContain('idx_photos_event_sort_order');
  });
});
