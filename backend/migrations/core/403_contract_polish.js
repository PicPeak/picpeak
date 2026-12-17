/**
 * Migration: Polish (pl) contract text.
 *
 * Library blocks keep one column per language (migration 107) and a
 * contract's inclusions freeze them in per-language snapshot columns
 * (migration 222). This adds the Polish pair. Template texts, overrides and
 * free-text sections are JSON locale maps and need no column.
 *
 * Additive and hasColumn-guarded; a block without Polish text reads exactly
 * as before, so no stored hash changes.
 */

const COLUMNS = [
  ['contract_blocks', 'body_text_pl'],
  ['contract_block_inclusions', 'body_text_pl_snapshot'],
];

exports.up = async function up(knex) {
  for (const [table, column] of COLUMNS) {
    if (!(await knex.schema.hasTable(table))) continue;
    if (await knex.schema.hasColumn(table, column)) continue;
    await knex.schema.alterTable(table, (t) => { t.text(column); });
  }
};

exports.down = async function down(knex) {
  for (const [table, column] of COLUMNS) {
    if (!(await knex.schema.hasTable(table))) continue;
    if (!(await knex.schema.hasColumn(table, column))) continue;
    await knex.schema.alterTable(table, (t) => { t.dropColumn(column); });
  }
};
