/**
 * Issue 2619, after the review of PR 2697: when a filter's LUT was last
 * named by a save (photo_edit_luts.used_at).
 *
 * LUT rows nothing refers to any more are collected (photoEditFilters
 * collectLuts), but only once they have gone unused for a grace period: a
 * save marks its LUT as used before it writes the edit, so a row another
 * replica has just accepted for a save is never taken in between. NULL
 * reads as the row's created_at.
 *
 * Additive only; down() drops the column.
 */
exports.up = async function up(knex) {
  if (await knex.schema.hasTable('photo_edit_luts') && !(await knex.schema.hasColumn('photo_edit_luts', 'used_at'))) {
    await knex.schema.alterTable('photo_edit_luts', (t) => t.timestamp('used_at').nullable());
  }
};

exports.down = async function down(knex) {
  if (await knex.schema.hasTable('photo_edit_luts') && await knex.schema.hasColumn('photo_edit_luts', 'used_at')) {
    await knex.schema.alterTable('photo_edit_luts', (t) => t.dropColumn('used_at'));
  }
};
