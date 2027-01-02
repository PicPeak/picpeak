'use strict';

/**
 * Migration 425: keep sold photo line items when their gallery or photo goes.
 *
 * photo_purchases (migration 317) declared gallery_id and photo_id NOT NULL
 * with ON DELETE CASCADE, so deleting a gallery or purging a photo took the
 * record of what was sold, for how much and when with it. Bookkeeping has to
 * keep that. The orders (photo_purchase_orders) already survive since
 * migration 334; this does the same for their line items: both columns
 * become nullable with ON DELETE SET NULL.
 *
 * A kept line item then names nothing, so two snapshot columns carry what it
 * pointed at: photo_filename (the original filename) and gallery_name. They
 * are backfilled here from the rows that still exist and written at purchase
 * time from now on (modules/photoSales/fulfilment.js).
 *
 * The unique (order_id, photo_id) index stays. Several NULL photo_ids in one
 * order are distinct on both engines, so an order that lost two photos keeps
 * both rows.
 *
 * Foreign keys are found by column, as in 334, so a renamed constraint is
 * still replaced. Idempotent: the columns are added when missing, the
 * backfill only fills NULLs and the keys are rebuilt only while they are not
 * yet nullable SET NULL.
 */

const { addColumnIfNotExists } = require('../helpers');

const KEYS = [['gallery_id', 'events'], ['photo_id', 'photos']];

async function foreignKeys(knex, column) {
  if (knex.client.config.client === 'sqlite3') {
    return Array.from(await knex.raw('PRAGMA foreign_key_list(photo_purchases)'))
      .filter((fk) => fk.from === column);
  }
  return (await knex.raw(`SELECT c.conname AS constraint_name,
    CASE c.confdeltype WHEN 'n' THEN 'SET NULL' WHEN 'c' THEN 'CASCADE' ELSE 'OTHER' END AS on_delete
    FROM pg_constraint c
    JOIN pg_class r ON r.oid = c.conrelid
    JOIN pg_namespace n ON n.oid = r.relnamespace
    JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = ANY(c.conkey)
    WHERE c.contype = 'f' AND n.nspname = current_schema()
      AND r.relname = 'photo_purchases' AND a.attname = ?`, [column])).rows;
}

exports.up = async function up(knex) {
  if (!(await knex.schema.hasTable('photo_purchases'))) return;

  await addColumnIfNotExists(knex, 'photo_purchases', 'photo_filename', (t) => t.text('photo_filename').nullable());
  await addColumnIfNotExists(knex, 'photo_purchases', 'gallery_name', (t) => t.text('gallery_name').nullable());

  await knex.raw(`UPDATE photo_purchases SET photo_filename = (
      SELECT COALESCE(p.original_filename, p.filename) FROM photos p WHERE p.id = photo_purchases.photo_id)
    WHERE photo_filename IS NULL AND photo_id IS NOT NULL`);
  await knex.raw(`UPDATE photo_purchases SET gallery_name = (
      SELECT e.event_name FROM events e WHERE e.id = photo_purchases.gallery_id)
    WHERE gallery_name IS NULL AND gallery_id IS NOT NULL`);

  const sqlite = knex.client.config.client === 'sqlite3';
  for (const [column, parent] of KEYS) {
    const fks = await foreignKeys(knex, column);
    const info = await knex('photo_purchases').columnInfo(column);
    if (fks.length === 1 && fks[0].on_delete === 'SET NULL' && info.nullable) continue;
    await knex.schema.alterTable('photo_purchases', (t) => {
      if (sqlite && fks.length) t.dropForeign(column);
      if (!sqlite) for (const fk of fks) t.dropForeign(column, fk.constraint_name);
      t.integer(column).nullable().alter();
      t.foreign(column).references(`${parent}.id`).onDelete('SET NULL');
    });
  }
};

// Deliberately irreversible: restoring NOT NULL + CASCADE would fail on the
// line items whose gallery or photo is gone, or destroy them, and those are
// the financial records this keeps. The snapshot columns stay with them.
exports.down = async function down() {};
