'use strict';
/**
 * Migration 406: the photographer's own photo order.
 *
 * `photos.sort_order` is the position the photographer gave a photo in its
 * gallery: 1, 2, 3 … across the whole event, so "All photos" and every
 * category show the same order (Admin > Photos > Arrange photos writes it).
 * The gallery sort "Photographer's order" (`?sort=custom`, event default
 * `custom_asc`) shows photos by it; rows without one (new uploads, photos
 * never arranged) follow, oldest upload first.
 *
 * NULL everywhere until a gallery is arranged, so nothing changes for
 * existing galleries. Idempotent: the column is added only when missing and
 * the index IF NOT EXISTS, so a database that already carries the column
 * (a fork shipped it under another number) is left as it is.
 */
const INDEX = 'idx_photos_event_sort_order';

exports.up = async function up(knex) {
  if (!(await knex.schema.hasTable('photos'))) return;
  if (!(await knex.schema.hasColumn('photos', 'sort_order'))) {
    await knex.schema.alterTable('photos', (table) => {
      table.integer('sort_order').nullable();
    });
  }
  await knex.raw(`CREATE INDEX IF NOT EXISTS ${INDEX} ON photos (event_id, sort_order)`);
};

exports.down = async function down(knex) {
  if (!(await knex.schema.hasTable('photos'))) return;
  await knex.raw(`DROP INDEX IF EXISTS ${INDEX}`);
  if (await knex.schema.hasColumn('photos', 'sort_order')) {
    await knex.schema.alterTable('photos', (table) => {
      table.dropColumn('sort_order');
    });
  }
};
