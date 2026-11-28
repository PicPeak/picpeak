/**
 * Migration 385: the photo editor's filters and "save as duplicate" (issue
 * 2619). The LUT and filter tables appear; existing photos are no copy and
 * are shown to guests (edit_reveal false); a second run changes nothing;
 * down() removes all of it; both directions skip a database without photos.
 */
const knex = require('knex');
const migration = require('../../migrations/core/385_photo_editor_filters_duplicates');

describe('migration 385 on SQLite', () => {
  let db;

  beforeEach(async () => {
    db = knex({ client: 'sqlite3', connection: { filename: ':memory:' }, useNullAsDefault: true });
    await db.schema.createTable('photos', (t) => {
      t.increments('id').primary();
      t.string('filename');
    });
    await db('photos').insert({ filename: 'old.jpg' });
  });

  afterEach(async () => { await db.destroy(); });

  it('adds the tables, and existing photos are no copy and not held back', async () => {
    await migration.up(db);
    expect(await db('photos').first()).toMatchObject({ filename: 'old.jpg', duplicate_of_photo_id: null, edit_reveal: 0 });
    expect(await db.schema.hasTable('photo_edit_luts')).toBe(true);
    expect(await db.schema.hasTable('photo_edit_filters')).toBe(true);
  });

  it('is idempotent: a second run keeps the rows', async () => {
    await migration.up(db);
    await db('photo_edit_luts').insert({ hash: 'a'.repeat(64), size: 2, data: 'AAAA' });
    await db('photo_edit_filters').insert({ name: 'Warm', lut_hash: 'a'.repeat(64) });
    await migration.up(db);
    expect(await db('photo_edit_filters').first()).toMatchObject({ name: 'Warm', default_amount: 100, source: 'cube' });
    expect(await db('photo_edit_luts').count('hash as n').first()).toMatchObject({ n: 1 });
  });

  it('down() removes everything, and both directions skip a database without photos', async () => {
    await migration.up(db);
    await migration.down(db);
    expect(await db.schema.hasColumn('photos', 'duplicate_of_photo_id')).toBe(false);
    expect(await db.schema.hasColumn('photos', 'edit_reveal')).toBe(false);
    expect(await db.schema.hasTable('photo_edit_luts')).toBe(false);
    expect(await db.schema.hasTable('photo_edit_filters')).toBe(false);
    await expect(migration.down(db)).resolves.toBeUndefined();
    await db.schema.dropTable('photos');
    await expect(migration.up(db)).resolves.toBeUndefined();
    await expect(migration.down(db)).resolves.toBeUndefined();
  });
});
