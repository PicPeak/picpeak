'use strict';

/**
 * Optional Stripe Checkout card payments for native CRM invoices (#2252).
 *
 * Customers signed into the Customer Portal can pay eligible open invoices in
 * full by card via hosted Stripe Checkout. All settlement writes go through
 * `invoice/payments.js` (`recordPaymentInTrx` / `runPostPaymentSideEffects`)
 * so payment logs, accounting history, token revocation, notifications,
 * workflow events, and booking gallery unlocks stay authoritative in one place.
 *
 * Stripe-initiated refunds and disputes are reconciled honestly on
 * `invoice_stripe_payments` and surfaced to operators without silently
 * mutating `invoice_payment_log`.
 */

const crypto = require('crypto');
const { db, logActivity } = require('../../database/db');
const { withTrustedCrmAccess } = require('../../database/crmAccess');
const logger = require('../../utils/logger');
const { AppError } = require('../../utils/errors');
const { ensureInt } = require('../../utils/numericHelpers');
const { toMillis } = require('../../utils/queueTimestamps');
const { getFrontendBaseUrl, isLoopbackBase } = require('../../utils/frontendUrl');
const { stripeClient } = require('../../modules/photoSales/stripeClient');
const paymentSettings = require('../../modules/photoSales/paymentSettings');
const providers = require('../../modules/photoSales/providers');
const {
  toStripeAmount,
  fromStripeAmount,
  validateStripeChargeAmount,
} = require('../../utils/stripeMoney');
const { recordPaymentInTrx, runPostPaymentSideEffects } = require('./payments');

const OPEN_STATUSES = ['creating', 'open', 'processing'];
const SETTLED_STATUSES = ['settled', 'partially_refunded', 'refunded', 'disputed'];
const ATTENTION_STATUSES = ['needs_review', 'disputed', 'partially_refunded'];
const PAYABLE_INVOICE_STATUSES = ['sent', 'overdue'];
const CHECKOUT_MINUTES = 30;
const REUSE_MIN_REMAINING_MS = 5 * 60 * 1000;
const CREATING_LIVE_GRACE_MS = 30 * 1000;
const CREATING_ABANDON_MS = 35 * 60 * 1000;
const MAX_SCAN_PAGES = 10;

const idOf = (value) => (typeof value === 'string' ? value : value?.id || null);

const isUniqueViolation = (err) => (
  ['23505', 'SQLITE_CONSTRAINT', 'SQLITE_CONSTRAINT_UNIQUE'].includes(err?.code)
  || /UNIQUE constraint failed|duplicate key value/i.test(err?.message || '')
);

function originOf(url) {
  try {
    return new URL(url).origin;
  } catch {
    return null;
  }
}

function isCheckoutBaseAllowed(base) {
  if (!base) return false;
  if (process.env.NODE_ENV === 'production') {
    try {
      const url = new URL(base);
      return url.protocol === 'https:'
        && !url.username && !url.password && !url.search && !url.hash
        && !isLoopbackBase(base) && !url.hostname.endsWith('.localhost');
    } catch {
      return false;
    }
  }
  return Boolean(originOf(base));
}

function computeBalanceRevision(invoice, paymentCount = 0) {
  return crypto.createHash('sha256').update(JSON.stringify({
    id: Number(invoice.id),
    status: invoice.status,
    currency: String(invoice.currency || '').toUpperCase(),
    total: ensureInt(invoice.total_amount_minor),
    paid: ensureInt(invoice.paid_amount_minor || 0),
    storno: invoice.cancellation_storno_id || null,
    paymentCount: Number(paymentCount || 0),
  })).digest('hex');
}

function evaluateInvoiceEligibility(invoice, { stripeEnabled } = {}) {
  if (!stripeEnabled) {
    return { eligible: false, reason: 'STRIPE_INVOICES_DISABLED' };
  }
  if (!invoice) {
    return { eligible: false, reason: 'INVOICE_NOT_FOUND' };
  }
  if (invoice.kind === 'storno' || invoice.cancels_invoice_id) {
    return { eligible: false, reason: 'IS_STORNO' };
  }
  if (invoice.status === 'paid') {
    return { eligible: false, reason: 'INVOICE_ALREADY_PAID' };
  }
  if (invoice.status === 'cancelled' || invoice.cancellation_storno_id) {
    return { eligible: false, reason: 'INVOICE_CANCELLED' };
  }
  if (invoice.is_monthly_draft === true || invoice.is_monthly_draft === 1) {
    return { eligible: false, reason: 'MONTHLY_DRAFT_NOT_PAYABLE' };
  }
  if (!PAYABLE_INVOICE_STATUSES.includes(invoice.status)) {
    return { eligible: false, reason: 'INVOICE_NOT_PAYABLE' };
  }
  const currency = String(invoice.currency || '').toUpperCase();
  const openMinor = ensureInt(invoice.total_amount_minor) - ensureInt(invoice.paid_amount_minor || 0);
  if (openMinor <= 0) {
    return { eligible: false, reason: 'INVOICE_ALREADY_PAID' };
  }
  const validation = validateStripeChargeAmount(openMinor, currency);
  if (!validation.ok) {
    return {
      eligible: false,
      reason: validation.reason === 'BELOW_MINIMUM'
        ? 'AMOUNT_BELOW_STRIPE_MINIMUM'
        : validation.reason === 'NON_WHOLE_UNIT'
          ? 'AMOUNT_NON_WHOLE_UNIT'
          : 'AMOUNT_INVALID',
      minimumMinor: validation.minimumMinor,
    };
  }
  return { eligible: true, openMinor, currency };
}

async function isStripeAvailableForInvoices(conn = db) {
  try {
    const enabled = await providers.isInvoiceStripeEnabled(conn);
    if (!enabled) return false;
    const base = await getFrontendBaseUrl();
    return isCheckoutBaseAllowed(base);
  } catch (err) {
    logger.warn('Could not read invoice Stripe availability', { error: err.message });
    return false;
  }
}

function sanitizeCustomerAttempt(row) {
  if (!row) return null;
  return {
    attemptKey: row.attempt_key,
    status: row.status,
    amountMinor: ensureInt(row.amount_minor),
    currency: row.currency,
    paidAt: row.paid_at || null,
    updatedAt: row.updated_at || row.created_at || null,
  };
}

function sanitizeAdminAttempt(row) {
  return {
    id: row.id,
    invoiceId: row.invoice_id,
    attemptKey: row.attempt_key,
    invoiceNumberSnapshot: row.invoice_number_snapshot,
    amountMinor: ensureInt(row.amount_minor),
    receivedAmountMinor: row.received_amount_minor == null ? null : ensureInt(row.received_amount_minor),
    refundedAmountMinor: ensureInt(row.refunded_amount_minor || 0),
    currency: row.currency,
    testMode: Boolean(row.test_mode),
    status: row.status,
    reviewReason: row.review_reason || null,
    checkoutSessionId: row.checkout_session_id || null,
    paymentIntentId: row.payment_intent_id || null,
    chargeId: row.charge_id || null,
    paymentLogId: row.payment_log_id || null,
    initiatedByType: row.initiated_by_type,
    paidAt: row.paid_at || null,
    settledAt: row.settled_at || null,
    lastStripeEventAt: row.last_stripe_event_at || null,
    disputeId: row.dispute_id || null,
    disputeStatus: row.dispute_status || null,
    recoveryError: row.recovery_error || null,
    recoveryNeedsAttention: Boolean(row.recovery_needs_attention),
    acknowledgedAt: row.acknowledged_at || null,
    acknowledgedByAdminId: row.acknowledged_by_admin_id || null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function buildAlertsFromAttempts(rows) {
  const alerts = [];
  for (const row of rows) {
    const needsAttention = Boolean(row.recovery_needs_attention);
    const isAlertStatus = ATTENTION_STATUSES.includes(row.status);
    if (!needsAttention && !isAlertStatus) continue;
    alerts.push({
      attemptId: row.id,
      status: row.status,
      reviewReason: row.review_reason || (needsAttention ? 'recovery_failed' : null),
      amountMinor: ensureInt(row.amount_minor),
      receivedAmountMinor: row.received_amount_minor == null ? null : ensureInt(row.received_amount_minor),
      refundedAmountMinor: ensureInt(row.refunded_amount_minor || 0),
      currency: row.currency,
      paymentIntentId: row.payment_intent_id || null,
      checkoutSessionId: row.checkout_session_id || null,
      disputeStatus: row.dispute_status || null,
      recoveryError: row.recovery_error || null,
      recoveryNeedsAttention: needsAttention,
      acknowledgedAt: row.acknowledged_at || null,
      testMode: Boolean(row.test_mode),
    });
  }
  return alerts;
}

async function getCustomerInvoicePaymentSummaries(customerAccountId, invoiceIds) {
  const map = new Map();
  if (!invoiceIds?.length) return map;
  const rows = await withTrustedCrmAccess('customer portal: invoice stripe summaries', () => db('invoice_stripe_payments')
    .where({ customer_account_id: customerAccountId })
    .whereIn('invoice_id', invoiceIds)
    .orderBy('id', 'desc'));
  for (const row of rows) {
    const existing = map.get(row.invoice_id);
    if (!existing) {
      map.set(row.invoice_id, row);
      continue;
    }
    if (!OPEN_STATUSES.includes(existing.status) && OPEN_STATUSES.includes(row.status)) {
      map.set(row.invoice_id, row);
    }
  }
  const result = new Map();
  for (const [invoiceId, row] of map.entries()) {
    result.set(invoiceId, sanitizeCustomerAttempt(row));
  }
  return result;
}

async function safeExpireSession(client, sessionId) {
  if (!client || !sessionId) return false;
  try {
    await client.checkout.sessions.expire(sessionId);
    return true;
  } catch (_) {
    // Session may already be complete or expired; caller always re-retrieves.
    return false;
  }
}

async function retrieveAuthoritativeSession(client, sessionId) {
  return client.checkout.sessions.retrieve(sessionId, {
    expand: ['payment_intent.latest_charge'],
  });
}

async function resolvePaymentIntentAndCharge(session, client) {
  let paymentIntent = session.payment_intent && typeof session.payment_intent === 'object'
    ? session.payment_intent
    : null;
  const piId = idOf(session.payment_intent);
  if (!paymentIntent && piId && client?.paymentIntents?.retrieve) {
    paymentIntent = await client.paymentIntents.retrieve(piId, { expand: ['latest_charge'] });
  }
  let charge = paymentIntent?.latest_charge && typeof paymentIntent.latest_charge === 'object'
    ? paymentIntent.latest_charge
    : null;
  const chargeId = idOf(paymentIntent?.latest_charge);
  if (!charge && chargeId && client?.charges?.retrieve) {
    charge = await client.charges.retrieve(chargeId);
  }
  return { paymentIntent, piId, charge };
}

async function reconcileChargeRefund(attempt, charge, nowIso = new Date().toISOString()) {
  if (!charge || !(Number(charge.amount_refunded) > 0)) return false;
  const refundedMinor = fromStripeAmount(charge.amount_refunded, charge.currency || attempt.currency);
  const receivedMinor = attempt.received_amount_minor != null
    ? ensureInt(attempt.received_amount_minor)
    : ensureInt(attempt.amount_minor);
  const isFullRefund = refundedMinor >= receivedMinor;
  const nextStatus = isFullRefund ? 'refunded' : 'partially_refunded';

  const updated = await withTrustedCrmAccess('invoice stripe: record refund', () => db.transaction(async (trx) => {
    const q = trx('invoice_stripe_payments').where({ id: attempt.id });
    if (trx.client.config.client === 'pg') q.forUpdate();
    const fresh = await q.first();
    if (!fresh) return false;
    const prevRefunded = ensureInt(fresh.refunded_amount_minor || 0);
    // Do not downgrade an active open/lost dispute back to partial refund, and
    // keep higher-priority hold/review reasons visible on partial refunds so
    // the operator alert is never silently dropped.
    const preserveDispute = fresh.status === 'disputed' && !isFullRefund;
    const preserveReviewReason = !isFullRefund && (
      [
        'paid_after_cancel',
        'overpaid_cross_method',
        'amount_mismatch',
        'currency_mismatch',
        'account_mismatch',
        'invoice_not_issued',
      ].includes(fresh.review_reason)
      || (fresh.review_reason === 'refund_failed' && refundedMinor <= prevRefunded)
    );
    const nextReason = preserveDispute || preserveReviewReason
      ? fresh.review_reason
      : (isFullRefund ? 'full_refund_logged' : 'partial_refund');
    if (refundedMinor <= prevRefunded && fresh.status === (preserveDispute ? fresh.status : nextStatus) && fresh.review_reason === nextReason) {
      return false;
    }
    await trx('invoice_stripe_payments').where({ id: fresh.id }).update({
      charge_id: charge.id || fresh.charge_id,
      refunded_amount_minor: Math.max(prevRefunded, refundedMinor),
      status: preserveDispute ? fresh.status : nextStatus,
      review_reason: nextReason,
      last_stripe_event_at: nowIso,
      recovery_needs_attention: true,
      acknowledged_at: null,
      updated_at: nowIso,
    });
    return true;
  }));

  if (updated) {
    try {
      await logActivity('invoice_stripe_refund_recorded', {
        invoiceId: attempt.invoice_id,
        attemptId: attempt.id,
        refundedMinor,
        receivedMinor,
        full: isFullRefund,
      }, null, { type: 'system', name: 'stripe' });
    } catch (_) { /* non-fatal */ }
  }
  return updated;
}

async function reconcileSession(attempt, session, { failed = false, client = null, eventAccount = null } = {}) {
  const nowIso = new Date().toISOString();
  if (!session || typeof session !== 'object') {
    throw new Error('Missing Stripe checkout session');
  }

  // Always verify payment mode matches the attempt.
  if (typeof session.livemode === 'boolean' && session.livemode !== !attempt.test_mode) {
    logger.error('Invoice Stripe session livemode mismatch', { attemptId: attempt.id, invoiceId: attempt.invoice_id });
    return attempt;
  }

  // Verify account matches when known (never overwrite an already-settled row).
  if (eventAccount && attempt.stripe_account_id && eventAccount !== attempt.stripe_account_id) {
    await withTrustedCrmAccess('invoice stripe: account mismatch', () => db.transaction(async (trx) => {
      const q = trx('invoice_stripe_payments').where({ id: attempt.id });
      if (trx.client.config.client === 'pg') q.forUpdate();
      const fresh = await q.first();
      if (!fresh || fresh.payment_log_id) {
        logger.error('Ignoring account-mismatched event for already-settled invoice Stripe payment', {
          attemptId: attempt.id,
          invoiceId: attempt.invoice_id,
        });
        return;
      }
      await trx('invoice_stripe_payments')
        .where({ id: fresh.id })
        .update({
          status: 'needs_review',
          review_reason: 'account_mismatch',
          open_invoice_lock: null,
          recovery_needs_attention: true,
          last_stripe_event_at: nowIso,
          updated_at: nowIso,
        });
    }));
    return withTrustedCrmAccess('invoice stripe: reload', () => db('invoice_stripe_payments').where({ id: attempt.id }).first());
  }

  // Verify metadata linkage when present.
  const meta = session.metadata || {};
  if (meta.picpeak_kind !== undefined) {
    if (
      meta.picpeak_kind !== 'invoice'
      || (meta.picpeak_invoice_id && String(meta.picpeak_invoice_id) !== String(attempt.invoice_id))
      || (meta.picpeak_attempt_key && String(meta.picpeak_attempt_key) !== String(attempt.attempt_key))
    ) {
      logger.error('Invoice Stripe session metadata mismatch', { attemptId: attempt.id, invoiceId: attempt.invoice_id });
      return attempt;
    }
  }

  const { paymentIntent, piId, charge } = await resolvePaymentIntentAndCharge(session, client);
  const chargeId = idOf(charge);
  const paid = session.status === 'complete'
    && session.payment_status === 'paid'
    && paymentIntent?.status === 'succeeded';

  if (!paid) {
    await withTrustedCrmAccess('invoice stripe: update non-paid session', () => db.transaction(async (trx) => {
      const q = trx('invoice_stripe_payments').where({ id: attempt.id });
      if (trx.client.config.client === 'pg') q.forUpdate();
      const fresh = await q.first();
      if (!fresh || fresh.payment_log_id || !OPEN_STATUSES.includes(fresh.status)) return;

      const patch = {
        checkout_session_id: fresh.checkout_session_id || session.id || null,
        payment_intent_id: fresh.payment_intent_id || piId || null,
        charge_id: fresh.charge_id || chargeId || null,
        last_stripe_event_at: nowIso,
        updated_at: nowIso,
      };
      if (session.expires_at && !fresh.session_expires_at) {
        patch.session_expires_at = new Date(session.expires_at * 1000).toISOString();
      }

      if (session.status === 'expired') {
        patch.status = 'expired';
        patch.open_invoice_lock = null;
        if (!fresh.review_reason) {
          patch.recovery_needs_attention = false;
          patch.recovery_attempts = 0;
          patch.recovery_error = null;
        }
      } else if (session.status === 'complete') {
        if (failed || ['canceled', 'requires_payment_method'].includes(paymentIntent?.status)) {
          patch.status = 'failed';
          patch.open_invoice_lock = null;
          if (!fresh.review_reason) {
            patch.recovery_needs_attention = false;
            patch.recovery_attempts = 0;
            patch.recovery_error = null;
          }
        } else {
          patch.status = 'processing';
        }
      } else if (failed) {
        patch.status = 'failed';
        patch.open_invoice_lock = null;
        if (!fresh.review_reason) {
          patch.recovery_needs_attention = false;
          patch.recovery_attempts = 0;
          patch.recovery_error = null;
        }
      } else if (session.status === 'open') {
        patch.status = 'open';
      }
      await trx('invoice_stripe_payments').where({ id: fresh.id }).update(patch);
    }));
    return withTrustedCrmAccess('invoice stripe: reload', () => db('invoice_stripe_payments').where({ id: attempt.id }).first());
  }

  // Verified paid: validate currency and exact amount received before ledger write.
  const expectedCurrency = String(attempt.currency || '').toUpperCase();
  const sessionCurrency = String(session.currency || '').toUpperCase();
  const piCurrency = String(paymentIntent.currency || '').toUpperCase();
  const receivedMinor = fromStripeAmount(paymentIntent.amount_received, expectedCurrency);
  const sessionTotalMinor = fromStripeAmount(session.amount_total, expectedCurrency);
  const paidAtSec = charge?.created || paymentIntent.created || null;
  const paidAtIso = paidAtSec
    ? new Date(paidAtSec * 1000).toISOString()
    : nowIso;

  if (sessionCurrency !== expectedCurrency || piCurrency !== expectedCurrency) {
    // Convert received amount using the PaymentIntent's own currency so
    // zero-decimal mismatches (e.g. EUR expected vs JPY received) are not off by 100x.
    const actualReceivedMinor = fromStripeAmount(paymentIntent.amount_received, piCurrency || expectedCurrency);
    await withTrustedCrmAccess('invoice stripe: currency mismatch', () => db.transaction(async (trx) => {
      const q = trx('invoice_stripe_payments').where({ id: attempt.id });
      if (trx.client.config.client === 'pg') q.forUpdate();
      const fresh = await q.first();
      if (!fresh || fresh.payment_log_id) return;
      await trx('invoice_stripe_payments').where({ id: fresh.id }).update({
        status: 'needs_review',
        review_reason: 'currency_mismatch',
        checkout_session_id: fresh.checkout_session_id || session.id || null,
        payment_intent_id: fresh.payment_intent_id || piId || null,
        charge_id: fresh.charge_id || chargeId || null,
        received_amount_minor: Number.isFinite(actualReceivedMinor) ? Math.round(actualReceivedMinor) : null,
        paid_at: paidAtIso,
        last_stripe_event_at: nowIso,
        open_invoice_lock: null,
        recovery_needs_attention: true,
        updated_at: nowIso,
      });
    }));
    try {
      await logActivity('invoice_stripe_review_required', {
        invoiceId: attempt.invoice_id,
        attemptId: attempt.id,
        reason: 'currency_mismatch',
      }, null, { type: 'system', name: 'stripe' });
    } catch (_) { /* non-fatal */ }
    return withTrustedCrmAccess('invoice stripe: reload', () => db('invoice_stripe_payments').where({ id: attempt.id }).first());
  }

  if (
    !Number.isSafeInteger(receivedMinor)
    || !Number.isSafeInteger(sessionTotalMinor)
    || receivedMinor !== ensureInt(attempt.amount_minor)
    || sessionTotalMinor !== ensureInt(attempt.amount_minor)
  ) {
    await withTrustedCrmAccess('invoice stripe: amount mismatch', () => db.transaction(async (trx) => {
      const q = trx('invoice_stripe_payments').where({ id: attempt.id });
      if (trx.client.config.client === 'pg') q.forUpdate();
      const fresh = await q.first();
      if (!fresh || fresh.payment_log_id) return;
      await trx('invoice_stripe_payments').where({ id: fresh.id }).update({
        status: 'needs_review',
        review_reason: 'amount_mismatch',
        checkout_session_id: fresh.checkout_session_id || session.id || null,
        payment_intent_id: fresh.payment_intent_id || piId || null,
        charge_id: fresh.charge_id || chargeId || null,
        received_amount_minor: Number.isFinite(receivedMinor) ? Math.round(receivedMinor) : null,
        paid_at: paidAtIso,
        last_stripe_event_at: nowIso,
        open_invoice_lock: null,
        recovery_needs_attention: true,
        updated_at: nowIso,
      });
    }));
    try {
      await logActivity('invoice_stripe_review_required', {
        invoiceId: attempt.invoice_id,
        attemptId: attempt.id,
        reason: 'amount_mismatch',
        expectedMinor: ensureInt(attempt.amount_minor),
        receivedMinor,
      }, null, { type: 'system', name: 'stripe' });
    } catch (_) { /* non-fatal */ }
    return withTrustedCrmAccess('invoice stripe: reload', () => db('invoice_stripe_payments').where({ id: attempt.id }).first());
  }

  // Atomic settlement transaction.
  // Lock order: invoices FIRST, then invoice_stripe_payments.
  const outcome = await withTrustedCrmAccess('invoice stripe: settle payment', () => db.transaction(async (trx) => {
    const invQ = trx('invoices').where({ id: attempt.invoice_id });
    if (trx.client.config.client === 'pg') invQ.forNoKeyUpdate();
    const inv = await invQ.first();

    const attQ = trx('invoice_stripe_payments').where({ id: attempt.id });
    if (trx.client.config.client === 'pg') attQ.forUpdate();
    const fresh = await attQ.first();

    if (!fresh) return { kind: 'missing' };
    if (fresh.payment_log_id || fresh.settled_at || SETTLED_STATUSES.includes(fresh.status)) {
      return { kind: 'already_settled', fresh };
    }

    const isUnpayableState = !inv
      || inv.status === 'cancelled'
      || inv.cancellation_storno_id
      || inv.kind === 'storno'
      || inv.is_monthly_draft === true
      || inv.is_monthly_draft === 1
      || inv.status === 'pending_delivery';
    if (isUnpayableState) {
      const reason = (!inv || inv.status === 'cancelled' || inv.cancellation_storno_id || inv.kind === 'storno')
        ? 'paid_after_cancel'
        : 'invoice_not_issued';
      await trx('invoice_stripe_payments').where({ id: fresh.id }).update({
        status: 'needs_review',
        review_reason: reason,
        checkout_session_id: fresh.checkout_session_id || session.id || null,
        payment_intent_id: fresh.payment_intent_id || piId || null,
        charge_id: fresh.charge_id || chargeId || null,
        received_amount_minor: receivedMinor,
        paid_at: paidAtIso,
        last_stripe_event_at: nowIso,
        open_invoice_lock: null,
        recovery_needs_attention: true,
        recovery_attempts: 0,
        recovery_error: null,
        updated_at: nowIso,
      });
      return { kind: reason, invoice: inv };
    }

    const openBefore = ensureInt(inv.total_amount_minor) - ensureInt(inv.paid_amount_minor || 0);
    const isCrossMethodOverpay = inv.status === 'paid' || openBefore < receivedMinor;

    // Record the real card transaction in invoice_payment_log (capToOpen: false
    // preserves both bank transfer and card payment honestly on race).
    const markResult = await recordPaymentInTrx(trx, inv.id, {
      amountMinor: receivedMinor,
      paidAt: paidAtIso,
      paymentMethod: 'stripe',
      reference: piId,
      notes: isCrossMethodOverpay
        ? `Stripe card payment (${session.id}) — overlaps existing payment; review overpayment`
        : `Stripe card payment (${session.id})`,
      skontoApplied: false,
      capToOpen: false,
    }, null, { type: 'system', id: null, name: 'stripe' });

    await trx('invoice_stripe_payments').where({ id: fresh.id }).update({
      status: isCrossMethodOverpay ? 'needs_review' : 'settled',
      review_reason: isCrossMethodOverpay ? 'overpaid_cross_method' : null,
      checkout_session_id: fresh.checkout_session_id || session.id || null,
      payment_intent_id: fresh.payment_intent_id || piId || null,
      charge_id: fresh.charge_id || chargeId || null,
      payment_log_id: markResult.paymentLogId,
      received_amount_minor: receivedMinor,
      paid_at: paidAtIso,
      settled_at: nowIso,
      last_stripe_event_at: nowIso,
      open_invoice_lock: null,
      recovery_needs_attention: isCrossMethodOverpay,
      recovery_attempts: 0,
      recovery_error: null,
      updated_at: nowIso,
    });

    return {
      kind: isCrossMethodOverpay ? 'overpaid' : 'settled',
      markResult,
    };
  }));

  if (outcome.markResult) {
    await runPostPaymentSideEffects(outcome.markResult, {
      paymentMethod: 'stripe',
      reference: piId,
      paidAt: paidAtIso,
      fromInvoiceStripe: true,
    });
  }
  if (outcome.kind === 'paid_after_cancel' || outcome.kind === 'overpaid' || outcome.kind === 'invoice_not_issued') {
    try {
      await logActivity('invoice_stripe_review_required', {
        invoiceId: attempt.invoice_id,
        attemptId: attempt.id,
        reason: outcome.kind === 'overpaid' ? 'overpaid_cross_method' : outcome.kind,
        paymentIntentId: piId,
      }, outcome.invoice?.event_id || outcome.markResult?.invoice?.event_id || null, { type: 'system', name: 'stripe' });
    } catch (_) { /* non-fatal */ }
  }

  const reloaded = await withTrustedCrmAccess('invoice stripe: reload', () => db('invoice_stripe_payments').where({ id: attempt.id }).first());
  if (charge && Number(charge.amount_refunded) > 0 && reloaded) {
    await reconcileChargeRefund(reloaded, charge, nowIso);
    return withTrustedCrmAccess('invoice stripe: reload', () => db('invoice_stripe_payments').where({ id: attempt.id }).first());
  }
  return reloaded;
}

/**
 * Recover an attempt stranded in `creating` (e.g., server crashed between
 * reserving the DB row and persisting `checkout_session_id`).
 */
async function recoverCreatingAttempt(attempt, client) {
  const createdMs = toMillis(attempt.created_at) ?? 0;
  let startingAfter = attempt.checkout_scan_cursor || undefined;
  let scanStartedAt = attempt.checkout_scan_started_at || new Date().toISOString();
  let found = null;
  let hasMore = true;

  for (let page = 0; page < MAX_SCAN_PAGES && hasMore; page += 1) {
    const params = { limit: 100 };
    if (createdMs) {
      const createdSec = Math.floor(createdMs / 1000);
      params.created = {
        gte: Math.max(0, createdSec - 60),
        lte: createdSec + Math.floor(CREATING_ABANDON_MS / 1000),
      };
    }
    if (startingAfter) params.starting_after = startingAfter;
    const list = await client.checkout.sessions.list(params);
    const items = list?.data || [];
    for (const session of items) {
      if (session?.metadata?.picpeak_kind === 'invoice'
          && session?.metadata?.picpeak_attempt_key === attempt.attempt_key) {
        found = session;
        break;
      }
      // Bound scan window by creation time (with 1h margin).
      if (createdMs && session.created && (session.created * 1000) < (createdMs - 3600 * 1000)) {
        hasMore = false;
        break;
      }
    }
    if (found) break;
    if (!hasMore || !list?.has_more || !items.length) {
      hasMore = false;
      break;
    }
    startingAfter = items[items.length - 1].id;
  }

  const nowIso = new Date().toISOString();
  if (found) {
    await withTrustedCrmAccess('invoice stripe: adopt recovered session', () => db('invoice_stripe_payments')
      .where({ id: attempt.id })
      .whereNull('checkout_session_id')
      .update({
        checkout_session_id: found.id,
        checkout_scan_cursor: null,
        session_expires_at: found.expires_at ? new Date(found.expires_at * 1000).toISOString() : null,
        updated_at: nowIso,
      }));
    const fresh = await withTrustedCrmAccess('invoice stripe: reload', () => db('invoice_stripe_payments').where({ id: attempt.id }).first());
    const authoritative = await retrieveAuthoritativeSession(client, found.id);
    return { found: true, attempt: await reconcileSession(fresh, authoritative, { client }) };
  }

  if (!hasMore) {
    if (createdMs && (Date.now() - createdMs) >= CREATING_ABANDON_MS) {
      await withTrustedCrmAccess('invoice stripe: expire absent creating attempt', () => db('invoice_stripe_payments')
        .where({ id: attempt.id, status: 'creating' })
        .whereNull('checkout_session_id')
        .update({
          status: 'expired',
          open_invoice_lock: null,
          checkout_scan_cursor: null,
          recovery_error: null,
          updated_at: nowIso,
        }));
      return { found: false, expired: true };
    }
    await withTrustedCrmAccess('invoice stripe: reset scan cursor', () => db('invoice_stripe_payments')
      .where({ id: attempt.id })
      .update({
        checkout_scan_cursor: null,
        checkout_scan_started_at: scanStartedAt,
        updated_at: nowIso,
      }));
    return { found: false, expired: false };
  }

  await withTrustedCrmAccess('invoice stripe: advance scan cursor', () => db('invoice_stripe_payments')
    .where({ id: attempt.id })
    .update({
      checkout_scan_cursor: startingAfter || null,
      checkout_scan_started_at: scanStartedAt,
      updated_at: nowIso,
    }));
  const err = new Error('Checkout scan in progress');
  err.retryAt = new Date(Date.now() + 60000).toISOString();
  throw err;
}

async function createOrReuseCheckout(invoiceId, customerSession) {
  const customerId = customerSession.id;
  const base = await getFrontendBaseUrl();
  if (!(await isStripeAvailableForInvoices())) {
    throw new AppError('Online card payment is not enabled.', 409, 'STRIPE_INVOICES_DISABLED');
  }

  const stripeCreds = await paymentSettings.credentials();
  const stripeConfig = paymentSettings.configurationOf(stripeCreds);
  if (!stripeConfig.checkout_configured || !stripeConfig.webhook_configured) {
    throw new AppError('Online card payment is not configured.', 409, 'STRIPE_INVOICES_DISABLED');
  }
  const stripeAccountId = paymentSettings.resolveStripeAccountId(stripeCreds);
  const client = await stripeClient(stripeCreds);

  const customer = await withTrustedCrmAccess('customer portal: load payer email', () => db('customer_accounts')
    .where({ id: customerId })
    .first('id', 'email', 'billing_email'));
  const payerEmail = customer?.billing_email || customer?.email || null;

  for (let pass = 0; pass < 2; pass += 1) {
    const invoice = await withTrustedCrmAccess('customer portal: load invoice for checkout', () => db('invoices')
      .where({ id: invoiceId, customer_account_id: customerId })
      .first());
    if (!invoice) {
      throw new AppError('Invoice not found', 404);
    }

    const eligibility = evaluateInvoiceEligibility(invoice, { stripeEnabled: true });
    if (!eligibility.eligible) {
      throw new AppError(
        eligibility.reason === 'INVOICE_ALREADY_PAID'
          ? 'This invoice is already paid.'
          : eligibility.reason === 'AMOUNT_BELOW_STRIPE_MINIMUM'
            ? 'The remaining balance is below the minimum card payment amount.'
            : eligibility.reason === 'AMOUNT_NON_WHOLE_UNIT'
              ? 'This currency requires whole-unit amounts for card payments.'
              : 'This invoice cannot be paid by card.',
        409,
        eligibility.reason,
      );
    }

    const { openMinor, currency } = eligibility;

    const existing = await withTrustedCrmAccess('customer portal: check open stripe attempt', () => db('invoice_stripe_payments')
      .where({ open_invoice_lock: invoice.id })
      .first());

    if (existing) {
      if (existing.status === 'creating' && !existing.checkout_session_id) {
        const ageMs = Date.now() - (toMillis(existing.created_at) ?? 0);
        if (ageMs < CREATING_LIVE_GRACE_MS) {
          throw new AppError(
            'A payment session is already being prepared. Please wait a moment and try again.',
            409,
            'CHECKOUT_IN_PROGRESS',
          );
        }
        let recovered;
        try {
          recovered = await recoverCreatingAttempt(existing, client);
        } catch (err) {
          if (err?.retryAt) {
            throw new AppError(
              'A payment session is already being prepared. Please wait a moment and try again.',
              409,
              'CHECKOUT_IN_PROGRESS',
            );
          }
          throw err;
        }
        if (!recovered.found && !recovered.expired) {
          throw new AppError(
            'A payment session is already being prepared. Please wait a moment and try again.',
            409,
            'CHECKOUT_IN_PROGRESS',
          );
        }
        continue;
      }

      if (existing.checkout_session_id) {
        const session = await retrieveAuthoritativeSession(client, existing.checkout_session_id);
        const reconciled = await reconcileSession(existing, session, { client });
        const refreshedInvoice = await withTrustedCrmAccess('customer portal: reload invoice', () => db('invoices').where({ id: invoice.id }).first('status'));

        if (reconciled?.status === 'settled' || refreshedInvoice?.status === 'paid') {
          return {
            status: 'settled',
            attemptKey: existing.attempt_key,
            amountMinor: ensureInt(existing.amount_minor),
            currency: existing.currency,
          };
        }
        if (reconciled?.status === 'processing') {
          return {
            status: 'processing',
            attemptKey: existing.attempt_key,
            amountMinor: ensureInt(existing.amount_minor),
            currency: existing.currency,
          };
        }
        if (reconciled?.status === 'needs_review') {
          return {
            status: 'needs_review',
            attemptKey: existing.attempt_key,
            amountMinor: ensureInt(existing.amount_minor),
            currency: existing.currency,
          };
        }

        const stillOpen = reconciled?.status === 'open' && OPEN_STATUSES.includes(reconciled.status);
        const sameTerms = ensureInt(existing.amount_minor) === openMinor
          && String(existing.currency || '').toUpperCase() === currency
          && Boolean(existing.test_mode) === Boolean(stripeConfig.test_mode)
          && (existing.stripe_account_id || null) === (stripeAccountId || null);
        const notExpiringSoon = session.expires_at
          && (session.expires_at * 1000) > (Date.now() + REUSE_MIN_REMAINING_MS);

        if (stillOpen && sameTerms && session.url && notExpiringSoon) {
          return {
            status: 'open',
            url: session.url,
            attemptKey: existing.attempt_key,
            amountMinor: ensureInt(existing.amount_minor),
            currency: existing.currency,
          };
        }

        if (stillOpen) {
          await safeExpireSession(client, existing.checkout_session_id);
          const recheck = await retrieveAuthoritativeSession(client, existing.checkout_session_id);
          const afterExpire = await reconcileSession(existing, recheck, { client });
          if (afterExpire && (afterExpire.status === 'settled' || afterExpire.status === 'needs_review' || afterExpire.status === 'processing')) {
            return {
              status: afterExpire.status,
              attemptKey: existing.attempt_key,
              amountMinor: ensureInt(existing.amount_minor),
              currency: existing.currency,
            };
          }
          if (afterExpire?.status === 'open') {
            await withTrustedCrmAccess('customer portal: release superseded attempt', () => db('invoice_stripe_payments')
              .where({ id: existing.id, open_invoice_lock: invoice.id, status: 'open' })
              .update({
                status: 'expired',
                open_invoice_lock: null,
                updated_at: new Date().toISOString(),
              }));
          }
        }
        continue;
      }
    }

    // Reserve durable attempt atomically under payment configuration lock + invoice row lock.
    const attemptKey = crypto.randomBytes(24).toString('hex');
    const idempotencyKey = `picpeak-invoice-pay:${attemptKey}`;
    const nowIso = new Date().toISOString();
    let reserved;
    try {
      reserved = await withTrustedCrmAccess('customer portal: reserve invoice stripe attempt', () => db.transaction(async (trx) => {
        await paymentSettings.lock(trx);
        const freshEnabled = await providers.isInvoiceStripeEnabled(trx);
        if (!freshEnabled) {
          throw new AppError('Online card payment is not enabled.', 409, 'STRIPE_INVOICES_DISABLED');
        }
        const freshCreds = await paymentSettings.credentials(trx);
        const freshConfig = paymentSettings.configurationOf(freshCreds);
        const freshAccountId = paymentSettings.resolveStripeAccountId(freshCreds);
        if (
          Boolean(freshConfig.test_mode) !== Boolean(stripeConfig.test_mode)
          || (freshAccountId || null) !== (stripeAccountId || null)
        ) {
          throw new AppError('Payment configuration changed. Please try again.', 409, 'PAYMENT_CONFIG_CHANGED');
        }

        const invQ = trx('invoices').where({ id: invoiceId, customer_account_id: customerId });
        if (trx.client.config.client === 'pg') invQ.forNoKeyUpdate();
        const freshInv = await invQ.first();
        if (!freshInv) throw new AppError('Invoice not found', 404);
        const freshElig = evaluateInvoiceEligibility(freshInv, { stripeEnabled: true });
        if (!freshElig.eligible) {
          throw new AppError('This invoice cannot be paid by card.', 409, freshElig.reason);
        }

        const payCountRow = await trx('invoice_payment_log').where({ invoice_id: freshInv.id }).count('* as cnt').first();
        const balanceRev = computeBalanceRevision(freshInv, Number(payCountRow?.cnt || 0));

        const [inserted] = await trx('invoice_stripe_payments').insert({
          invoice_id: freshInv.id,
          customer_account_id: customerId,
          attempt_key: attemptKey,
          idempotency_key: idempotencyKey,
          invoice_number_snapshot: freshInv.invoice_number,
          invoice_balance_revision: balanceRev,
          amount_minor: freshElig.openMinor,
          currency: freshElig.currency,
          test_mode: Boolean(freshConfig.test_mode),
          stripe_account_id: paymentSettings.resolveStripeAccountId(freshCreds),
          status: 'creating',
          open_invoice_lock: freshInv.id,
          initiated_by_type: customerSession.contactId ? 'customer_contact' : 'customer',
          initiated_by_id: customerSession.contactId || customerId,
          payer_email: payerEmail,
          created_at: nowIso,
          updated_at: nowIso,
        }).returning('id');
        return {
          id: Number(inserted?.id ?? inserted),
          invoice: freshInv,
          openMinor: freshElig.openMinor,
          currency: freshElig.currency,
        };
      }));
    } catch (err) {
      if (isUniqueViolation(err)) {
        if (pass === 0) continue;
        throw new AppError('A payment session is already being prepared. Please wait a moment and try again.', 409, 'CHECKOUT_IN_PROGRESS');
      }
      throw err;
    }

    const baseClean = base.replace(/\/+$/, '');
    const metadata = {
      picpeak_kind: 'invoice',
      picpeak_invoice_id: String(reserved.invoice.id),
      picpeak_invoice_number: reserved.invoice.invoice_number,
      picpeak_attempt_key: attemptKey,
      picpeak_origin: originOf(baseClean) || baseClean,
    };

    let session;
    try {
      session = await client.checkout.sessions.create({
        mode: 'payment',
        payment_method_types: ['card'],
        adaptive_pricing: { enabled: false },
        allow_promotion_codes: false,
        customer_email: payerEmail || undefined,
        client_reference_id: `inv:${reserved.invoice.id}:${attemptKey}`,
        metadata,
        payment_intent_data: {
          metadata,
          description: `Invoice ${reserved.invoice.invoice_number}`,
        },
        line_items: [{
          quantity: 1,
          price_data: {
            currency: reserved.currency.toLowerCase(),
            unit_amount: toStripeAmount(reserved.openMinor, reserved.currency),
            product_data: {
              name: `Invoice ${reserved.invoice.invoice_number}`,
            },
          },
        }],
        expires_at: Math.floor(Date.now() / 1000) + CHECKOUT_MINUTES * 60 + 30,
        success_url: `${baseClean}/customer/bills?stripe_return=success&attempt=${attemptKey}`,
        cancel_url: `${baseClean}/customer/bills?stripe_return=cancelled&attempt=${attemptKey}`,
      }, { idempotencyKey });

      await withTrustedCrmAccess('customer portal: persist checkout session', () => db('invoice_stripe_payments')
        .where({ id: reserved.id, status: 'creating' })
        .update({
          checkout_session_id: session.id,
          status: 'open',
          session_expires_at: session.expires_at ? new Date(session.expires_at * 1000).toISOString() : null,
          updated_at: new Date().toISOString(),
        }));
    } catch (err) {
      const definiteClientError = err?.statusCode >= 400 && err?.statusCode < 500 && err?.statusCode !== 429;
      if (definiteClientError) {
        await withTrustedCrmAccess('customer portal: fail checkout attempt', () => db('invoice_stripe_payments')
          .where({ id: reserved.id, status: 'creating' })
          .update({
            status: 'failed',
            open_invoice_lock: null,
            recovery_error: String(err.code || 'STRIPE_CREATE_REJECTED').slice(0, 64),
            updated_at: new Date().toISOString(),
          }));
      } else {
        await withTrustedCrmAccess('customer portal: schedule creating recovery', () => db('invoice_stripe_payments')
          .where({ id: reserved.id, status: 'creating' })
          .update({
            recovery_next_at: new Date(Date.now() + 30000).toISOString(),
            recovery_error: 'STRIPE_CREATE_AMBIGUOUS',
            updated_at: new Date().toISOString(),
          }));
      }
      logger.error('Failed to create Stripe Checkout session for invoice', {
        invoiceId: reserved.invoice.id,
        attemptId: reserved.id,
        type: err?.type || err?.name,
        statusCode: err?.statusCode || null,
      });
      throw new AppError('The payment page could not be opened. Please try again later.', 502, 'INVOICE_CHECKOUT_FAILED');
    }

    // Re-check invoice state after Stripe creation in case an admin cancelled
    // or recorded a bank payment while sessions.create() was in flight.
    const afterInv = await withTrustedCrmAccess('customer portal: recheck invoice after session create', () => db('invoices')
      .where({ id: reserved.invoice.id })
      .first());
    const afterElig = evaluateInvoiceEligibility(afterInv, { stripeEnabled: true });
    if (!afterElig.eligible || afterElig.openMinor !== reserved.openMinor || afterElig.currency !== reserved.currency) {
      const persistedAttempt = await withTrustedCrmAccess('customer portal: reload attempt after create', () => db('invoice_stripe_payments')
        .where({ id: reserved.id })
        .first());
      await safeExpireSession(client, session.id);
      const recheck = await retrieveAuthoritativeSession(client, session.id);
      const reconciled = await reconcileSession(persistedAttempt, recheck, { client });
      if (reconciled?.status === 'settled' || reconciled?.status === 'needs_review' || reconciled?.status === 'processing') {
        return {
          status: reconciled.status,
          attemptKey,
          amountMinor: reserved.openMinor,
          currency: reserved.currency,
        };
      }
      if (reconciled?.status === 'open') {
        await withTrustedCrmAccess('customer portal: cancel superseded in-flight attempt', () => db('invoice_stripe_payments')
          .where({ id: reserved.id, open_invoice_lock: reserved.invoice.id, status: 'open' })
          .update({
            status: 'cancelled',
            open_invoice_lock: null,
            updated_at: new Date().toISOString(),
          }));
      }
      throw new AppError('This invoice changed while preparing card payment. Please reload and try again.', 409, 'INVOICE_STATE_CHANGED');
    }

    return {
      status: 'open',
      url: session.url,
      attemptKey,
      amountMinor: reserved.openMinor,
      currency: reserved.currency,
    };
  }

  throw new AppError('A payment session is already being prepared. Please wait a moment and try again.', 409, 'CHECKOUT_IN_PROGRESS');
}

async function reconcilePaymentEvent(event, client, { preloadedDispute = null } = {}) {
  const object = event.data?.object;
  if (!object) return false;
  const paymentIntentId = idOf(object.payment_intent) || (object.object === 'payment_intent' ? object.id : null);
  const chargeId = idOf(object.charge) || (object.object === 'charge' ? object.id : null);
  if (!paymentIntentId && !chargeId) return false;

  const attempt = await withTrustedCrmAccess('stripe webhook: lookup invoice payment', () => (
    paymentIntentId
      ? db('invoice_stripe_payments').where({ payment_intent_id: paymentIntentId }).first()
      : db('invoice_stripe_payments').where({ charge_id: chargeId }).first()
  ));
  if (!attempt) return false;

  if (typeof event.livemode === 'boolean' && event.livemode !== !attempt.test_mode) {
    logger.error('Invoice Stripe payment event livemode mismatch', { attemptId: attempt.id, eventType: event.type });
    return true;
  }
  if (event.account && attempt.stripe_account_id && event.account !== attempt.stripe_account_id) {
    logger.error('Invoice Stripe payment event account mismatch', { attemptId: attempt.id, eventType: event.type });
    return true;
  }

  const nowIso = new Date().toISOString();

  if (event.type === 'charge.refunded') {
    const charge = client?.charges?.retrieve ? await client.charges.retrieve(object.id) : object;
    await reconcileChargeRefund(attempt, charge, nowIso);
    return true;
  }

  if (event.type === 'refund.failed' || (event.type === 'refund.updated' && object.status === 'failed')) {
    await withTrustedCrmAccess('stripe webhook: refund failed', () => db.transaction(async (trx) => {
      const q = trx('invoice_stripe_payments').where({ id: attempt.id });
      if (trx.client.config.client === 'pg') q.forUpdate();
      const fresh = await q.first();
      if (!fresh) return;
      const keepReason = ['dispute_open', 'dispute_lost', 'overpaid_cross_method', 'paid_after_cancel', 'full_refund_logged'].includes(fresh.review_reason);
      await trx('invoice_stripe_payments')
        .where({ id: fresh.id })
        .update({
          review_reason: keepReason ? fresh.review_reason : 'refund_failed',
          recovery_needs_attention: true,
          acknowledged_at: null,
          last_stripe_event_at: nowIso,
          updated_at: nowIso,
        });
    }));
    try {
      await logActivity('invoice_stripe_refund_failed', {
        invoiceId: attempt.invoice_id,
        attemptId: attempt.id,
        refundId: object.id || null,
      }, null, { type: 'system', name: 'stripe' });
    } catch (_) { /* non-fatal */ }
    return true;
  }

  if (event.type.startsWith('charge.dispute.')) {
    const dispute = preloadedDispute || (client?.disputes?.retrieve ? await client.disputes.retrieve(object.id) : object);
    const status = String(dispute.status || '');
    const closedWon = ['won', 'warning_closed'].includes(status);

    await withTrustedCrmAccess('stripe webhook: update dispute', () => db.transaction(async (trx) => {
      const q = trx('invoice_stripe_payments').where({ id: attempt.id });
      if (trx.client.config.client === 'pg') q.forUpdate();
      const fresh = await q.first();
      if (!fresh) return;

      const inv = await trx('invoices')
        .where({ id: fresh.invoice_id })
        .first('status', 'total_amount_minor', 'paid_amount_minor', 'cancellation_storno_id', 'kind');

      if (closedWon) {
        const refunded = ensureInt(fresh.refunded_amount_minor || 0);
        const received = fresh.received_amount_minor != null ? ensureInt(fresh.received_amount_minor) : ensureInt(fresh.amount_minor);
        const stillOverpaid = Boolean(inv && ensureInt(inv.paid_amount_minor || 0) > ensureInt(inv.total_amount_minor));
        const paidAfterCancel = Boolean(!fresh.payment_log_id && (!inv || inv.status === 'cancelled' || inv.cancellation_storno_id || inv.kind === 'storno'));

        let nextStatus;
        let nextReason = fresh.review_reason;
        let nextAttention = Boolean(fresh.recovery_needs_attention);
        if (refunded >= received && refunded > 0) {
          nextStatus = 'refunded';
          nextReason = 'full_refund_logged';
          nextAttention = true;
        } else if (refunded > 0) {
          nextStatus = 'partially_refunded';
          nextReason = paidAfterCancel
            ? 'paid_after_cancel'
            : (stillOverpaid ? 'overpaid_cross_method' : 'partial_refund');
          nextAttention = true;
        } else if (stillOverpaid) {
          nextStatus = 'needs_review';
          nextReason = 'overpaid_cross_method';
          nextAttention = true;
        } else if (paidAfterCancel) {
          nextStatus = 'needs_review';
          nextReason = 'paid_after_cancel';
          nextAttention = true;
        } else if (fresh.payment_log_id) {
          nextStatus = 'settled';
          if (['dispute_open', 'dispute_lost'].includes(nextReason)) {
            nextReason = null;
            nextAttention = false;
          }
        } else {
          nextStatus = 'needs_review';
          if (['dispute_open', 'dispute_lost'].includes(nextReason)) {
            nextReason = null;
          }
        }
        await trx('invoice_stripe_payments').where({ id: fresh.id }).update({
          status: nextStatus,
          review_reason: nextReason,
          dispute_id: dispute.id || fresh.dispute_id,
          dispute_status: status,
          recovery_needs_attention: nextAttention,
          last_stripe_event_at: nowIso,
          updated_at: nowIso,
        });
      } else {
        const keepReview = [
          'overpaid_cross_method',
          'paid_after_cancel',
          'amount_mismatch',
          'currency_mismatch',
          'account_mismatch',
          'invoice_not_issued',
        ].includes(fresh.review_reason);
        await trx('invoice_stripe_payments').where({ id: fresh.id }).update({
          status: 'disputed',
          dispute_id: dispute.id || fresh.dispute_id,
          dispute_status: status || 'needs_response',
          review_reason: keepReview ? fresh.review_reason : (status === 'lost' ? 'dispute_lost' : 'dispute_open'),
          recovery_needs_attention: true,
          acknowledged_at: null,
          last_stripe_event_at: nowIso,
          updated_at: nowIso,
        });
      }
    }));
    try {
      await logActivity('invoice_stripe_dispute_updated', {
        invoiceId: attempt.invoice_id,
        attemptId: attempt.id,
        disputeId: dispute.id || null,
        disputeStatus: status,
      }, null, { type: 'system', name: 'stripe' });
    } catch (_) { /* non-fatal */ }
    return true;
  }

  return true;
}

async function reconcileWebhook(event, client) {
  return withTrustedCrmAccess('stripe webhook: invoice payment', async () => {
    if (event.type.startsWith('refund.')
        || event.type.startsWith('charge.dispute.')
        || event.type === 'charge.refunded') {
      return reconcilePaymentEvent(event, client);
    }

    if (!event.type.startsWith('checkout.session.')) return false;

    const object = event.data?.object;
    if (object?.metadata?.picpeak_kind !== 'invoice') return false;

    const currentOrigin = originOf(await getFrontendBaseUrl());
    const eventOrigin = originOf(object.metadata?.picpeak_origin);
    let attempt = await db('invoice_stripe_payments').where({ checkout_session_id: object.id }).first();

    if (!attempt && eventOrigin && currentOrigin && eventOrigin !== currentOrigin) {
      // Belongs to another install sharing this Stripe account.
      return true;
    }

    if (!attempt && object.metadata?.picpeak_attempt_key) {
      attempt = await db('invoice_stripe_payments').where({ attempt_key: object.metadata.picpeak_attempt_key }).first();
      if (attempt && attempt.checkout_session_id && attempt.checkout_session_id !== object.id) {
        logger.warn('Invoice Stripe webhook session ID conflict', { attemptId: attempt.id });
        return true;
      }
      if (attempt && !attempt.checkout_session_id) {
        if (typeof event.livemode === 'boolean' && event.livemode !== !attempt.test_mode) {
          logger.error('Invoice Stripe webhook livemode mismatch before session adoption', { attemptId: attempt.id });
          return true;
        }
        if (event.account && attempt.stripe_account_id && event.account !== attempt.stripe_account_id) {
          logger.error('Invoice Stripe webhook account mismatch before session adoption', { attemptId: attempt.id });
          return true;
        }
        await db('invoice_stripe_payments')
          .where({ id: attempt.id })
          .whereNull('checkout_session_id')
          .update({ checkout_session_id: object.id, updated_at: new Date().toISOString() });
        attempt = await db('invoice_stripe_payments').where({ id: attempt.id }).first();
      }
    }

    if (!attempt) {
      logger.warn('Invoice Stripe webhook references unknown attempt', { sessionId: object.id });
      return true;
    }

    const session = await retrieveAuthoritativeSession(client, object.id);
    await reconcileSession(attempt, session, {
      failed: event.type === 'checkout.session.async_payment_failed',
      client,
      eventAccount: event.account || null,
    });
    return true;
  });
}

async function refreshAttemptForCustomer(invoiceId, attemptKey, customerId, { cancelled = false } = {}) {
  const attempt = await withTrustedCrmAccess('customer portal: lookup stripe attempt', () => db('invoice_stripe_payments')
    .where({ invoice_id: invoiceId, attempt_key: attemptKey, customer_account_id: customerId })
    .first());
  if (!attempt) {
    throw new AppError('Payment attempt not found', 404);
  }

  let current = attempt;
  if (OPEN_STATUSES.includes(attempt.status) && attempt.checkout_session_id) {
    try {
      const creds = await paymentSettings.credentials();
      const config = paymentSettings.configurationOf(creds);
      if (config.checkout_configured && Boolean(config.test_mode) === Boolean(attempt.test_mode)) {
        const client = await stripeClient(creds);
        let didExpire = false;
        if (cancelled && attempt.status === 'open') {
          didExpire = await safeExpireSession(client, attempt.checkout_session_id);
        }
        const session = await retrieveAuthoritativeSession(client, attempt.checkout_session_id);
        current = await reconcileSession(attempt, session, { client });
        if (cancelled && didExpire && current?.status === 'expired') {
          await withTrustedCrmAccess('customer portal: mark attempt cancelled', () => db('invoice_stripe_payments')
            .where({ id: current.id, status: 'expired' })
            .update({ status: 'cancelled', updated_at: new Date().toISOString() }));
          current = { ...current, status: 'cancelled' };
        }
      }
    } catch (err) {
      logger.warn('Customer refresh of Stripe invoice session failed', {
        invoiceId,
        attemptId: attempt.id,
        type: err?.type || err?.name,
      });
    }
  }

  const invoice = await withTrustedCrmAccess('customer portal: load invoice status', () => db('invoices')
    .where({ id: invoiceId, customer_account_id: customerId })
    .first('status', 'total_amount_minor', 'paid_amount_minor', 'currency'));
  const totalAmountMinor = ensureInt(invoice?.total_amount_minor || attempt.amount_minor);
  const paidAmountMinor = ensureInt(invoice?.paid_amount_minor || 0);

  return {
    attemptStatus: current?.status || attempt.status,
    invoiceStatus: invoice?.status || null,
    paidAmountMinor,
    openAmountMinor: Math.max(0, totalAmountMinor - paidAmountMinor),
    totalAmountMinor,
    currency: invoice?.currency || attempt.currency,
  };
}

async function expireOpenAttemptsForInvoice(invoiceId, reason = 'invoice_changed') {
  const attempts = await withTrustedCrmAccess('invoice stripe: load open attempts to expire', () => db('invoice_stripe_payments')
    .where({ invoice_id: invoiceId, open_invoice_lock: invoiceId }));
  if (!attempts.length) return;

  let client = null;
  let config = null;
  try {
    const creds = await paymentSettings.credentials();
    config = paymentSettings.configurationOf(creds);
    if (config.checkout_configured) {
      client = await stripeClient(creds);
    }
  } catch (err) {
    logger.warn('Could not load Stripe client while expiring invoice attempts', { invoiceId, reason, error: err.message });
  }

  for (const attempt of attempts) {
    if (!attempt.checkout_session_id) continue;
    if (!client || Boolean(config?.test_mode) !== Boolean(attempt.test_mode)) continue;
    try {
      await safeExpireSession(client, attempt.checkout_session_id);
      const session = await retrieveAuthoritativeSession(client, attempt.checkout_session_id);
      const updated = await reconcileSession(attempt, session, { client });
      if (updated?.status === 'open') {
        await withTrustedCrmAccess('invoice stripe: release cancelled attempt', () => db('invoice_stripe_payments')
          .where({ id: updated.id, open_invoice_lock: invoiceId, status: 'open' })
          .update({
            status: 'cancelled',
            open_invoice_lock: null,
            updated_at: new Date().toISOString(),
          }));
      }
    } catch (err) {
      logger.warn('Failed to expire open Stripe attempt for invoice', {
        invoiceId,
        attemptId: attempt.id,
        reason,
        type: err?.type || err?.name,
      });
    }
  }
}

async function listAttemptsForInvoice(invoiceId) {
  const rows = await withTrustedCrmAccess('admin invoices: list stripe attempts', () => db('invoice_stripe_payments')
    .where({ invoice_id: invoiceId })
    .orderBy('id', 'desc'));
  return {
    stripePayments: rows.map(sanitizeAdminAttempt),
    stripeAlerts: buildAlertsFromAttempts(rows),
  };
}

async function reconcileAttemptByAdmin(invoiceId, attemptId, adminId) {
  const attempt = await db('invoice_stripe_payments')
    .where({ id: attemptId, invoice_id: invoiceId })
    .first();
  if (!attempt) {
    throw new AppError('Stripe payment attempt not found', 404);
  }

  const creds = await paymentSettings.credentials();
  const config = paymentSettings.configurationOf(creds);
  if (!config.checkout_configured) {
    throw new AppError('Stripe is not configured.', 409, 'STRIPE_NOT_CONFIGURED');
  }
  if (Boolean(config.test_mode) !== Boolean(attempt.test_mode)) {
    throw new AppError('Active Stripe mode does not match this payment attempt.', 409, 'STRIPE_MODE_MISMATCH');
  }

  const client = await stripeClient(creds);
  let current = attempt;

  if (!current.checkout_session_id) {
    const recovered = await recoverCreatingAttempt(current, client);
    current = recovered.attempt || await db('invoice_stripe_payments').where({ id: attempt.id }).first();
  } else {
    const session = await retrieveAuthoritativeSession(client, current.checkout_session_id);
    current = await reconcileSession(current, session, { client });
    let chargeObj = null;
    if (!current.charge_id && current.payment_intent_id && client?.paymentIntents?.retrieve) {
      const pi = await client.paymentIntents.retrieve(current.payment_intent_id, { expand: ['latest_charge'] });
      const latestChargeId = idOf(pi?.latest_charge);
      if (latestChargeId) {
        await db('invoice_stripe_payments')
          .where({ id: attempt.id })
          .whereNull('charge_id')
          .update({ charge_id: latestChargeId, updated_at: new Date().toISOString() });
        current = await db('invoice_stripe_payments').where({ id: attempt.id }).first();
        if (pi?.latest_charge && typeof pi.latest_charge === 'object') {
          chargeObj = pi.latest_charge;
        }
      }
    }
    if (!chargeObj && current.charge_id && client?.charges?.retrieve) {
      chargeObj = await client.charges.retrieve(current.charge_id);
    }
    if (chargeObj && Number(chargeObj.amount_refunded) > 0) {
      await reconcileChargeRefund(current, chargeObj);
      current = await db('invoice_stripe_payments').where({ id: attempt.id }).first();
    }
    let disputeObj = null;
    if (current.dispute_id && client?.disputes?.retrieve) {
      disputeObj = await client.disputes.retrieve(current.dispute_id);
    } else if (chargeObj?.disputed && current.payment_intent_id && client?.disputes?.list) {
      const list = await client.disputes.list({ payment_intent: current.payment_intent_id, limit: 1 });
      disputeObj = list?.data?.[0] || null;
    }
    if (disputeObj) {
      await reconcilePaymentEvent({
        type: 'charge.dispute.updated',
        livemode: !current.test_mode,
        account: current.stripe_account_id || undefined,
        data: { object: { ...disputeObj, payment_intent: current.payment_intent_id } },
      }, client, { preloadedDispute: disputeObj });
      current = await db('invoice_stripe_payments').where({ id: attempt.id }).first();
    }
  }

  const invoice = await db('invoices').where({ id: invoiceId }).first('status', 'paid_amount_minor', 'event_id');
  try {
    await logActivity('invoice_stripe_reconciled_by_admin', {
      invoiceId,
      attemptId: attempt.id,
      status: current?.status || null,
    }, invoice?.event_id || null, { type: 'admin', id: adminId });
  } catch (_) { /* non-fatal */ }

  return {
    attempt: sanitizeAdminAttempt(current),
    invoiceStatus: invoice?.status || null,
    paidAmountMinor: ensureInt(invoice?.paid_amount_minor || 0),
  };
}

async function acknowledgeAttention(invoiceId, attemptId, adminId) {
  const attempt = await db('invoice_stripe_payments')
    .where({ id: attemptId, invoice_id: invoiceId })
    .first();
  if (!attempt) {
    throw new AppError('Stripe payment attempt not found', 404);
  }
  const nowIso = new Date().toISOString();
  await db('invoice_stripe_payments')
    .where({ id: attemptId, invoice_id: invoiceId })
    .update({
      recovery_needs_attention: false,
      acknowledged_at: nowIso,
      acknowledged_by_admin_id: adminId,
      updated_at: nowIso,
    });
  const invoice = await db('invoices').where({ id: invoiceId }).first('event_id');
  try {
    await logActivity('invoice_stripe_attention_acknowledged', {
      invoiceId,
      attemptId,
    }, invoice?.event_id || null, { type: 'admin', id: adminId });
  } catch (_) { /* non-fatal */ }
  return { acknowledged: true };
}

module.exports = {
  OPEN_STATUSES,
  ATTENTION_STATUSES,
  computeBalanceRevision,
  evaluateInvoiceEligibility,
  isStripeAvailableForInvoices,
  getCustomerInvoicePaymentSummaries,
  createOrReuseCheckout,
  reconcileSession,
  reconcileChargeRefund,
  reconcilePaymentEvent,
  reconcileWebhook,
  recoverCreatingAttempt,
  refreshAttemptForCustomer,
  expireOpenAttemptsForInvoice,
  listAttemptsForInvoice,
  reconcileAttemptByAdmin,
  acknowledgeAttention,
};
