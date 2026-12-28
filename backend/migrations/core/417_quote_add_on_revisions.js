/**
 * Migration 413: revision metadata on quotes for add-on revisions & reissues (#1451).
 *
 *   revision_number  integer, default 1 (incremented on add-on revision or reissue)
 *   revision_reason  nullable string(32): 'add_ons' | 'reissue' | null
 *
 * Additive and idempotent: guarded with hasTable / hasColumn. Existing quotes
 * default to revision_number = 1 and revision_reason = null.
 */

async function addColumn(knex, table, column, build) {
  if (!(await knex.schema.hasTable(table))) return;
  if (await knex.schema.hasColumn(table, column)) return;
  await knex.schema.alterTable(table, (t) => build(t));
}

async function dropColumn(knex, table, column) {
  if (!(await knex.schema.hasTable(table))) return;
  if (!(await knex.schema.hasColumn(table, column))) return;
  await knex.schema.alterTable(table, (t) => t.dropColumn(column));
}

exports.up = async function (knex) {
  await addColumn(knex, 'quotes', 'revision_number', (t) => t.integer('revision_number').notNullable().defaultTo(1));
  await addColumn(knex, 'quotes', 'revision_reason', (t) => t.string('revision_reason', 32));
};

exports.down = async function (knex) {
  await dropColumn(knex, 'quotes', 'revision_reason');
  await dropColumn(knex, 'quotes', 'revision_number');
};
