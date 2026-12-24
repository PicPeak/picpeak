'use strict';

/**
 * Migration 407: durable Stripe Checkout payment attempts for native CRM invoices (#2252).
 *
 * `open_invoice_lock` equals `invoice_id` only while an attempt is in
 * `creating`, `open`, or `processing`, and is cleared (`NULL`) once terminal.
 * A plain UNIQUE constraint enforces at most one open Stripe attempt per
 * invoice identically on SQLite and PostgreSQL.
 */

const TABLE = 'invoice_stripe_payments';
const PROTECTED_STATUSES = ['settled', 'needs_review', 'partially_refunded', 'refunded', 'disputed'];

exports.up = async function up(knex) {
  if (await knex.schema.hasTable(TABLE)) return;

  await knex.schema.createTable(TABLE, (table) => {
    table.increments('id').primary();
    table.integer('invoice_id').unsigned().notNullable()
      .references('id').inTable('invoices').onDelete('CASCADE');
    table.integer('customer_account_id').unsigned().nullable()
      .references('id').inTable('customer_accounts').onDelete('SET NULL');

    table.string('attempt_key', 64).notNullable().unique();
    table.string('idempotency_key', 128).notNullable().unique();
    table.string('invoice_number_snapshot', 64).notNullable();
    table.string('invoice_balance_revision', 64).notNullable();

    table.bigInteger('amount_minor').notNullable();
    table.bigInteger('received_amount_minor').nullable();
    table.bigInteger('refunded_amount_minor').notNullable().defaultTo(0);
    table.string('currency', 8).notNullable();

    table.boolean('test_mode').notNullable();
    table.string('stripe_account_id', 64).nullable();

    table.string('status', 32).notNullable();
    table.string('review_reason', 64).nullable();

    // Equals invoice_id while status IN ('creating', 'open', 'processing'); NULL once terminal.
    table.integer('open_invoice_lock').unsigned().nullable().unique();

    table.string('checkout_session_id', 191).nullable().unique();
    table.string('payment_intent_id', 191).nullable().unique();
    table.string('charge_id', 191).nullable();

    table.integer('payment_log_id').unsigned().nullable().unique()
      .references('id').inTable('invoice_payment_log').onDelete('SET NULL');

    table.string('initiated_by_type', 24).notNullable();
    table.integer('initiated_by_id').unsigned().nullable();
    table.string('payer_email', 255).nullable();

    table.timestamp('session_expires_at').nullable();
    table.timestamp('paid_at').nullable();
    table.timestamp('settled_at').nullable();
    table.timestamp('last_stripe_event_at').nullable();

    table.string('dispute_id', 191).nullable();
    table.string('dispute_status', 64).nullable();

    table.timestamp('acknowledged_at').nullable();
    table.integer('acknowledged_by_admin_id').unsigned().nullable()
      .references('id').inTable('admin_users').onDelete('SET NULL');

    table.integer('recovery_attempts').notNullable().defaultTo(0);
    table.timestamp('recovery_next_at').nullable();
    table.string('recovery_error', 64).nullable();
    table.boolean('recovery_needs_attention').notNullable().defaultTo(false);
    table.string('checkout_scan_cursor', 191).nullable();
    table.timestamp('checkout_scan_started_at').nullable();

    table.timestamp('created_at').notNullable().defaultTo(knex.fn.now());
    table.timestamp('updated_at').notNullable().defaultTo(knex.fn.now());

    table.index(['invoice_id', 'created_at'], 'idx_isp_invoice_created');
    table.index(['customer_account_id', 'invoice_id'], 'idx_isp_customer_invoice');
    table.index(['status', 'recovery_next_at'], 'idx_isp_status_recovery_next');
    table.index(['recovery_needs_attention', 'id'], 'idx_isp_attention_id');
  });
};

exports.down = async function down(knex) {
  if (!(await knex.schema.hasTable(TABLE))) return;
  const protectedRow = await knex(TABLE)
    .where((q) => q.whereIn('status', PROTECTED_STATUSES).orWhereNotNull('payment_log_id'))
    .first('id');
  if (protectedRow) {
    throw new Error('Cannot remove invoice Stripe payment storage while settled, reviewed, refunded, or disputed rows exist');
  }
  await knex.schema.dropTableIfExists(TABLE);
};
