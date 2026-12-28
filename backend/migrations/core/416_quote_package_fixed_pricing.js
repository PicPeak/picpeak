/**
 * Migration 412: fixed-price-per-package mode on quote_packages (#1451).
 *
 *   pricing_mode       'sum' (default) | 'fixed'
 *   fixed_price_minor  nullable integer minor units used when pricing_mode = 'fixed'
 *
 * Additive and idempotent: guarded with hasTable / hasColumn. Existing rows
 * default to pricing_mode = 'sum' and fixed_price_minor = null.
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
  await addColumn(knex, 'quote_packages', 'pricing_mode', (t) => t.string('pricing_mode', 16).notNullable().defaultTo('sum'));
  await addColumn(knex, 'quote_packages', 'fixed_price_minor', (t) => t.bigInteger('fixed_price_minor'));
};

exports.down = async function (knex) {
  await dropColumn(knex, 'quote_packages', 'fixed_price_minor');
  await dropColumn(knex, 'quote_packages', 'pricing_mode');
};
