'use strict';

/**
 * Migration 412: optional customer-account attribution on photo purchase orders (#2348).
 *
 * Links a photo purchase order to the authenticated `customer_accounts.id`
 * that initiated checkout (server-side from the signed customer JWT, never
 * from buyer_email). Existing guest orders remain NULL; no email backfill.
 */

const TABLE = 'photo_purchase_orders';
const COLUMN = 'customer_account_id';
const INDEX = 'idx_photo_purchase_orders_customer_account';

exports.up = async function up(knex) {
  if (!(await knex.schema.hasTable(TABLE))) return;
  if (!(await knex.schema.hasColumn(TABLE, COLUMN))) {
    await knex.schema.alterTable(TABLE, (table) => {
      table.integer(COLUMN).unsigned().nullable()
        .references('id').inTable('customer_accounts').onDelete('SET NULL');
    });
  }
  await knex.raw(`CREATE INDEX IF NOT EXISTS ${INDEX} ON ${TABLE} (${COLUMN})`);
};

exports.down = async function down(knex) {
  if (!(await knex.schema.hasTable(TABLE))) return;
  await knex.raw(`DROP INDEX IF EXISTS ${INDEX}`);
  if (await knex.schema.hasColumn(TABLE, COLUMN)) {
    await knex.schema.alterTable(TABLE, (table) => {
      table.dropColumn(COLUMN);
    });
  }
};
