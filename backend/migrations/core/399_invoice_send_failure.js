'use strict';
/**
 * Migration 399: Scheduled invoice send failure marker (#2446).
 *
 * When a scheduled invoice fails to send on a scheduler tick, the scheduler
 * records the reason (`last_send_error`) and timestamp (`last_send_failed_at`)
 * on the invoice row so:
 *   1. The bills list and detail views show the admin why the invoice did not
 *      go out instead of failing silently in logs.
 *   2. The scheduler can prioritise never-failed due invoices and rotate
 *      least-recently-failed ones so 20 persistently failing rows never hold
 *      back the rest of the queue.
 *
 * Both columns clear automatically once the invoice is sent, edited, released
 * for delivery, or cancelled. Additive and idempotent.
 */

exports.up = async function up(knex) {
  if (!(await knex.schema.hasTable('invoices'))) return;
  const hasError = await knex.schema.hasColumn('invoices', 'last_send_error');
  const hasFailedAt = await knex.schema.hasColumn('invoices', 'last_send_failed_at');
  if (hasError && hasFailedAt) return;
  await knex.schema.alterTable('invoices', (t) => {
    if (!hasError) t.text('last_send_error').nullable();
    if (!hasFailedAt) t.timestamp('last_send_failed_at').nullable();
  });
};

exports.down = async function down(knex) {
  if (!(await knex.schema.hasTable('invoices'))) return;
  const hasError = await knex.schema.hasColumn('invoices', 'last_send_error');
  const hasFailedAt = await knex.schema.hasColumn('invoices', 'last_send_failed_at');
  if (!hasError && !hasFailedAt) return;
  await knex.schema.alterTable('invoices', (t) => {
    if (hasError) t.dropColumn('last_send_error');
    if (hasFailedAt) t.dropColumn('last_send_failed_at');
  });
};
