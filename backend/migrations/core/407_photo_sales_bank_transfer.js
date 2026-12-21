'use strict';

/**
 * Photo sales: pay by bank transfer against a native CRM invoice.
 *
 * An assigned gallery customer orders photos "on invoice"; the order waits
 * for the photographer, whose confirmation creates the invoice, and the
 * photos are released once that invoice is paid.
 *
 * - customer_account_id: the ordering customer. SET NULL keeps the financial
 *   record when a customer row is ever deleted; erasure scrubs it first.
 * - invoice_id: the invoice the confirmation created, one order per invoice.
 *   RESTRICT, as for print orders: an issued invoice is never deleted.
 *
 * Additive and idempotent.
 */

const { addColumnIfNotExists } = require('../helpers');

exports.up = async function up(knex) {
  await addColumnIfNotExists(knex, 'photo_purchase_orders', 'customer_account_id', (t) => {
    t.integer('customer_account_id').nullable().references('id').inTable('customer_accounts').onDelete('SET NULL');
  });
  await addColumnIfNotExists(knex, 'photo_purchase_orders', 'invoice_id', (t) => {
    t.integer('invoice_id').nullable().references('id').inTable('invoices').onDelete('RESTRICT');
  });
  await knex.raw('CREATE INDEX IF NOT EXISTS ?? ON ?? (??)',
    ['photo_orders_customer_account', 'photo_purchase_orders', 'customer_account_id']);
  await knex.raw('CREATE UNIQUE INDEX IF NOT EXISTS ?? ON ?? (??)',
    ['photo_orders_invoice_unique', 'photo_purchase_orders', 'invoice_id']);
};

exports.down = async function down(knex) {
  if (await knex('photo_purchase_orders').where({ payment_provider: 'invoice' }).first('id')) {
    throw new Error('Cannot remove bank-transfer storage while bank-transfer photo orders exist');
  }
  await knex.raw('DROP INDEX IF EXISTS ??', ['photo_orders_invoice_unique']);
  await knex.raw('DROP INDEX IF EXISTS ??', ['photo_orders_customer_account']);
  for (const column of ['invoice_id', 'customer_account_id']) {
    if (await knex.schema.hasColumn('photo_purchase_orders', column)) {
      await knex.schema.alterTable('photo_purchase_orders', (t) => t.dropColumn(column));
    }
  }
};
