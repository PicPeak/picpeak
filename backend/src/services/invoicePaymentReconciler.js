'use strict';

const { db } = require('../database/db');
const { isPostgreSQL, whereTimestamp, sqliteTimestampMs } = require('../utils/dbCompat');
const { withTrustedCrmAccess } = require('../database/crmAccess');
const { scheduledTask } = require('./scheduledTask');
const lease = require('./maintenanceJobState');
const { toMillis } = require('../utils/queueTimestamps');
const { stripeClient, stripeConfiguration } = require('../modules/photoSales/stripeClient');
const {
  OPEN_STATUSES,
  reconcileSession,
  recoverCreatingAttempt,
} = require('./invoice/stripePayments');
const logger = require('../utils/logger');

const JOB = 'invoice_stripe_recovery';
const LIVE_REQUEST_GRACE_MS = 120000;

async function recordFailure(attempt, error) {
  if (error?.retryAt) {
    await db('invoice_stripe_payments')
      .where({ id: attempt.id })
      .update({ recovery_next_at: error.retryAt });
    return;
  }
  const attempts = Number(attempt.recovery_attempts || 0) + 1;
  const code = String(error?.code || 'PROVIDER_UNCONFIRMED').slice(0, 64);
  await db('invoice_stripe_payments')
    .where({ id: attempt.id })
    .update({
      recovery_attempts: attempts,
      recovery_error: code,
      recovery_needs_attention: attempts >= 6,
      recovery_next_at: new Date(Date.now() + Math.min(86400, 60 * 2 ** Math.min(attempts, 11)) * 1000).toISOString(),
      updated_at: new Date().toISOString(),
    });
  logger.warn('Invoice Stripe payment recovery will retry', {
    attemptId: attempt.id,
    invoiceId: attempt.invoice_id,
    type: error?.type || error?.name,
  });
}

async function reconcileInvoiceStripePayments() {
  await lease.ensure(JOB);
  const token = await lease.claim(JOB);
  if (!token) return;
  const keeper = lease.startLeaseKeeper(JOB, token);
  try {
    await withTrustedCrmAccess('invoice stripe recovery reconciler', async () => {
      const config = await stripeConfiguration();
      const now = new Date();
      const attemptsQuery = db('invoice_stripe_payments')
        .whereIn('status', OPEN_STATUSES)
        .where((q) => q.whereNull('recovery_next_at').orWhere((sub) => whereTimestamp(sub, 'recovery_next_at', '<=', now)));
      if (isPostgreSQL()) {
        attemptsQuery.orderByRaw('COALESCE(recovery_next_at, created_at)');
      } else {
        const nextMs = sqliteTimestampMs('recovery_next_at');
        const createdMs = sqliteTimestampMs('created_at');
        attemptsQuery.orderByRaw(`COALESCE(${nextMs.sql}, ${createdMs.sql})`, [...nextMs.bindings, ...createdMs.bindings]);
      }
      const attempts = await attemptsQuery
        .orderBy('id')
        .limit(20);

      let client;
      for (const attempt of attempts) {
        if (keeper.lost() || !(await lease.heartbeat(JOB, token))) break;
        const createdMs = toMillis(attempt.created_at) ?? 0;
        if (createdMs && (Date.now() - createdMs) < LIVE_REQUEST_GRACE_MS) continue;
        try {
          if (!config.checkout_configured || !config.webhook_configured || Boolean(attempt.test_mode) !== Boolean(config.test_mode)) {
            throw Object.assign(new Error('Payment credentials unavailable'), { code: 'PAYMENT_CONFIGURATION' });
          }
          client ||= await stripeClient();
          if (!attempt.checkout_session_id) {
            await recoverCreatingAttempt(attempt, client);
          } else {
            const session = await client.checkout.sessions.retrieve(attempt.checkout_session_id, {
              expand: ['payment_intent.latest_charge'],
            });
            await reconcileSession(attempt, session, { client });
          }
          const fresh = await db('invoice_stripe_payments').where({ id: attempt.id }).first('status', 'review_reason');
          if (fresh && OPEN_STATUSES.includes(fresh.status)) {
            await db('invoice_stripe_payments')
              .where({ id: attempt.id })
              .update({
                recovery_attempts: 0,
                recovery_error: null,
                ...(fresh.review_reason ? {} : { recovery_needs_attention: false }),
                recovery_next_at: new Date(Date.now() + 60000).toISOString(),
              });
          }
        } catch (error) {
          await recordFailure(attempt, error);
        }
      }
    });
  } finally {
    keeper.stop();
    await lease.release(JOB, token);
  }
}

const task = scheduledTask(reconcileInvoiceStripePayments, { interval: 60000, initialDelay: 20000 });
module.exports = { reconcileInvoiceStripePayments, start: task.start, stop: task.stop };
