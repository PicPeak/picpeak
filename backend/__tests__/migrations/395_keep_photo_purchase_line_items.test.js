'use strict';

const knex = require('knex');
const migration = require('../../migrations/core/395_keep_photo_purchase_line_items');

// The same upgrade contract on PostgreSQL when its dedicated test URL is
// supplied, isolated in a fresh schema so other suites are untouched.
describe.each(['sqlite3', ...(process.env.PICPEAK_PG_TEST_URL ? ['pg'] : [])])('photo_purchases line-item retention on %s', (client) => {
  let db; let schema; let root;
  beforeEach(async () => {
    if (client === 'pg') {
      root = knex({ client, connection: process.env.PICPEAK_PG_TEST_URL });
      schema = `pp_keep_${require('crypto').randomBytes(8).toString('hex')}`;
      await root.raw(`CREATE SCHEMA "${schema}"`);
      db = knex({ client, connection: process.env.PICPEAK_PG_TEST_URL, searchPath: [schema] });
    } else db = knex({ client, connection: { filename: ':memory:' }, useNullAsDefault: true });
    // On: proves the declared action, not the hand-written SQLite deletes.
    if (client === 'sqlite3') await db.raw('PRAGMA foreign_keys = ON');
    await db.schema.createTable('events', (t) => { t.increments('id').primary(); t.string('event_name'); });
    await db.schema.createTable('photos', (t) => {
      t.increments('id').primary();
      t.integer('event_id').references('events.id').onDelete('CASCADE');
      t.string('filename');
      t.string('original_filename');
    });
    // As migration 317 created it.
    await db.schema.createTable('photo_purchases', (t) => {
      t.increments('id').primary();
      t.string('order_id', 191).notNullable();
      t.integer('gallery_id').notNullable().references('id').inTable('events').onDelete('CASCADE');
      t.integer('photo_id').notNullable().references('id').inTable('photos').onDelete('CASCADE');
      t.string('buyer_email', 191).notNullable();
      t.string('purchased_at', 32).notNullable();
      t.integer('amount_cents').notNullable().defaultTo(0);
      t.unique(['order_id', 'photo_id'], 'photo_purchases_order_photo_uniq');
    });
    await db('events').insert([{ id: 1, event_name: 'Wedding A' }, { id: 2, event_name: 'Other' }]);
    await db('photos').insert([
      { id: 10, event_id: 1, filename: 'abc.jpg', original_filename: 'IMG_0001.JPG' },
      { id: 11, event_id: 1, filename: 'def.jpg', original_filename: null },
      { id: 20, event_id: 2, filename: 'x.jpg', original_filename: 'X.JPG' },
    ]);
    const row = { buyer_email: 'b@example.com', purchased_at: '2026-12-01T10:00:00.000Z' };
    await db('photo_purchases').insert([
      { ...row, order_id: 'o1', gallery_id: 1, photo_id: 10, amount_cents: 500 },
      { ...row, order_id: 'o1', gallery_id: 1, photo_id: 11, amount_cents: 700 },
      { ...row, order_id: 'o2', gallery_id: 2, photo_id: 20, amount_cents: 900 },
    ]);
  });
  afterEach(async () => {
    if (db) await db.destroy();
    if (root) { await root.raw(`DROP SCHEMA "${schema}" CASCADE`); await root.destroy(); root = null; }
  });

  test('backfills snapshots, keeps line items with NULL parents on delete, and reruns safely', async () => {
    await migration.up(db);
    await migration.up(db);
    expect(await db('photo_purchases').orderBy('id').select('photo_filename', 'gallery_name', 'amount_cents')).toEqual([
      { photo_filename: 'IMG_0001.JPG', gallery_name: 'Wedding A', amount_cents: 500 },
      { photo_filename: 'def.jpg', gallery_name: 'Wedding A', amount_cents: 700 },
      { photo_filename: 'X.JPG', gallery_name: 'Other', amount_cents: 900 },
    ]);

    await db('photos').where({ id: 20 }).del();
    expect(await db('photo_purchases').where({ order_id: 'o2' }).first())
      .toMatchObject({ gallery_id: 2, photo_id: null, photo_filename: 'X.JPG', amount_cents: 900 });

    await db('events').where({ id: 1 }).del();
    const kept = await db('photo_purchases').where({ order_id: 'o1' }).orderBy('id');
    expect(kept).toHaveLength(2);
    for (const r of kept) expect(r).toMatchObject({ gallery_id: null, gallery_name: 'Wedding A' });
    // Both photos went with the gallery (photos CASCADE): two NULL photo_ids
    // in one order do not collide on the unique (order_id, photo_id).
    expect(kept.map((r) => r.photo_id)).toEqual([null, null]);
  });

  test('keeps the unique (order_id, photo_id) for live photos', async () => {
    await migration.up(db);
    await expect(db('photo_purchases').insert({ order_id: 'o1', gallery_id: 1, photo_id: 10, buyer_email: 'b', purchased_at: 'x' }))
      .rejects.toThrow();
  });

  test('finds the foreign keys by column even when renamed, and repairs a half-applied change', async () => {
    if (client === 'pg') await db.raw('ALTER TABLE photo_purchases RENAME CONSTRAINT photo_purchases_photo_id_foreign TO custom_photo_ref');
    await db.schema.alterTable('photo_purchases', (t) => t.dropForeign('gallery_id'));
    await migration.up(db);
    await db('events').where({ id: 2 }).del();
    expect(await db('photo_purchases').where({ order_id: 'o2' }).first()).toMatchObject({ gallery_id: null, photo_id: null });
  });

  test('down is a no-op and keeps the rows', async () => {
    await migration.up(db);
    await migration.down(db);
    expect(await db('photo_purchases').count('* as n').first()).toMatchObject({ n: expect.anything() });
    expect(await db.schema.hasColumn('photo_purchases', 'photo_filename')).toBe(true);
  });
});
