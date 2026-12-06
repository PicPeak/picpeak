/**
 * Issue 2698: the generation of an event's prebuilt download-all ZIP, shared
 * by every backend replica (events.download_zip_generation).
 *
 * downloadZipService kept that counter in process memory only, so a build on
 * one replica survived an invalidation on another and published an archive
 * of the photo set it read before the change. Every invalidation now
 * increments this column, and a build publishes only while the generation
 * it read when it started is still the current one.
 *
 * Additive only; down() drops the column.
 */
exports.up = async function up(knex) {
  if (await knex.schema.hasTable('events') && !(await knex.schema.hasColumn('events', 'download_zip_generation'))) {
    await knex.schema.alterTable('events', (t) => t.integer('download_zip_generation').notNullable().defaultTo(0));
  }
};

exports.down = async function down(knex) {
  if (await knex.schema.hasTable('events') && await knex.schema.hasColumn('events', 'download_zip_generation')) {
    await knex.schema.alterTable('events', (t) => t.dropColumn('download_zip_generation'));
  }
};
