/**
 * Migration 397: which extra categories the automatic face categories added
 * (issue 2742).
 *
 * photo_extra_categories.auto_assigned is set by services/faceAutoCategories
 * when a rule adds its category to a photo a person categorised, so the undo
 * removes exactly those rows; a manual add of the same category clears it.
 * Its own migration rather than a change to 396, so a database that already
 * ran 396 gets the column too.
 */
exports.up = async function up(knex) {
  if (await knex.schema.hasTable('photo_extra_categories')
      && !(await knex.schema.hasColumn('photo_extra_categories', 'auto_assigned'))) {
    await knex.schema.alterTable('photo_extra_categories', (table) => {
      table.boolean('auto_assigned').notNullable().defaultTo(false);
    });
  }
};

exports.down = async function down(knex) {
  if (await knex.schema.hasTable('photo_extra_categories')
      && await knex.schema.hasColumn('photo_extra_categories', 'auto_assigned')) {
    await knex.schema.alterTable('photo_extra_categories', (table) => table.dropColumn('auto_assigned'));
  }
};
