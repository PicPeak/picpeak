/**
 * Migration 395: folders and filter categories are managed apart (issue 2742,
 * step 1).
 *
 * feature_flags.separateFolders, on by default. While on, the gallery's
 * Categories tab lists filter categories only, and a category can no longer
 * be turned into a folder or a folder back into a category: folders are
 * created and edited in the Photos tab's folder bar. Nothing is moved:
 * existing folders stay folders, existing categories stay categories. Off
 * brings back the old "Show as folder" switch.
 *
 * Only the flag row: the data was split by migration 265 already
 * (photos.folder_id beside photos.category_id).
 */
const { formatBoolean } = require('../../src/utils/dbCompat');

exports.up = async function up(knex) {
  if (await knex.schema.hasTable('feature_flags')) {
    const flag = await knex('feature_flags').where({ key: 'separateFolders' }).first();
    if (!flag) await knex('feature_flags').insert({ key: 'separateFolders', value: formatBoolean(true) });
  }
};

exports.down = async function down(knex) {
  if (await knex.schema.hasTable('feature_flags')) {
    await knex('feature_flags').where({ key: 'separateFolders' }).del();
  }
};
