/**
 * Migration 396: several filter categories per photo (issue 2742, step 2).
 *
 * photos.category_id stays the photo's primary category: every existing
 * writer (upload, guest upload, automatic face categories, the v1 API, event
 * archives) keeps setting it, and highlights group by it. Download
 * permission, the pinned slideshow and chapter times read the extras too.
 * photo_extra_categories holds the categories a photo
 * carries on top of that one, so its effective categories are
 * {category_id} ∪ its extra rows. Filters match any of them.
 *
 * Nothing to backfill: every photo starts with no extras.
 *
 * feature_flags.multiCategory, on by default. Off, every reader ignores the
 * extra rows (the photo is in its primary category only) and the admin
 * offers one category per photo again; the rows stay stored.
 *
 * The CASCADE foreign keys are inert on SQLite (no PRAGMA foreign_keys), so
 * services/photoExtraCategories.js removes rows explicitly wherever a photo,
 * category or event is deleted. event_id is denormalised from the photo,
 * like photo_tags, for the event delete.
 */
const { formatBoolean } = require('../../src/utils/dbCompat');

exports.up = async function up(knex) {
  if (!(await knex.schema.hasTable('photo_extra_categories'))) {
    await knex.schema.createTable('photo_extra_categories', (table) => {
      table.increments('id').primary();
      table.integer('photo_id').unsigned().notNullable()
        .references('id').inTable('photos').onDelete('CASCADE');
      table.integer('category_id').unsigned().notNullable()
        .references('id').inTable('photo_categories').onDelete('CASCADE');
      table.integer('event_id').unsigned().notNullable()
        .references('id').inTable('events').onDelete('CASCADE');
      // Set by the automatic face categories (services/faceAutoCategories),
      // so their undo removes exactly the rows it added.
      table.boolean('auto_assigned').notNullable().defaultTo(false);
      table.timestamp('created_at').defaultTo(knex.fn.now());
      table.unique(['photo_id', 'category_id'], { indexName: 'photo_extra_categories_photo_category_unique' });
      table.index(['category_id'], 'photo_extra_categories_category_idx');
      table.index(['event_id'], 'photo_extra_categories_event_idx');
    });
  } else if (!(await knex.schema.hasColumn('photo_extra_categories', 'auto_assigned'))) {
    // A database that ran this migration before the column was added.
    await knex.schema.alterTable('photo_extra_categories', (table) => {
      table.boolean('auto_assigned').notNullable().defaultTo(false);
    });
  }
  if (await knex.schema.hasTable('feature_flags')) {
    const flag = await knex('feature_flags').where({ key: 'multiCategory' }).first();
    if (!flag) await knex('feature_flags').insert({ key: 'multiCategory', value: formatBoolean(true) });
  }
};

exports.down = async function down(knex) {
  if (await knex.schema.hasTable('feature_flags')) {
    await knex('feature_flags').where({ key: 'multiCategory' }).del();
  }
  await knex.schema.dropTableIfExists('photo_extra_categories');
};
