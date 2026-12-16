const { db, logActivity } = require('../../database/db');
const logger = require('../../utils/logger');
const { AppError } = require('../../utils/errors');
const { getAppSetting } = require('../../utils/appSettings');
const { ensureInt } = require('../../utils/numericHelpers');
const { toStoredTimestamp } = require('../../utils/dateNormalize');
const { queuePaymentCheckEmail } = require('./payments');
const { sendInvoice, releaseHoursForCancelledDraft } = require('./sending');
const { auditedUpdate } = require('../accountingHistory');
const { isUkBusiness } = require('../../utils/vatAmount');
const { hasColumnCached } = require('../../utils/schemaCache');
const { issuedDraftDates } = require('./helpers');

const GENERIC_SEND_ERROR = 'Scheduled send failed due to a server error. Check server logs for details.';

/**
 * Turn a thrown send error into an admin-safe string for `invoices.last_send_error`.
 * Operational `AppError` messages (deactivated customer, disabled bills, etc.)
 * are kept verbatim (capped at 500 chars); unexpected runtime/SMTP/IO errors
 * fall back to a generic message so internal hostnames or paths stay in logs.
 */
function formatScheduledSendError(err) {
  if (err && (err instanceof AppError || err.isOperational === true)) {
    const msg = String(err.message || '').trim();
    if (msg) return msg.slice(0, 500);
  }
  return GENERIC_SEND_ERROR;
}

/**
 * Cron tick — find scheduled invoices ready to send + invoices past
 * due date that need a reminder. Called by invoiceSchedulerService.
 */
async function runScheduledTasks() {
  const now = new Date();

  // 1. Flush scheduled invoices, the longest-due first.
  //
  // A UK business's invoice in another currency that carries VAT can't be
  // sent until its GBP rate is entered (sendInvoice answers 409
  // VAT_GBP_RATE_REQUIRED). Those stay out of the batch: picked up and
  // failing on every tick, enough of them would fill the 20-row batch and
  // hold back every other scheduled invoice. Once the rate is entered the
  // invoice qualifies again. sendInvoice keeps the rule itself.
  const waitsForGbpRate = await isUkBusiness();
  const ready = await db('invoices')
    .where({ status: 'scheduled' })
    .andWhere(function() {
      // Compared as stored (ISO text): a Date would bind as epoch milliseconds
      // on SQLite and never match a text value.
      this.whereNotNull('scheduled_send_at').andWhere('scheduled_send_at', '<=', toStoredTimestamp(now));
    })
    .modify((q) => {
      if (!waitsForGbpRate) return;
      q.whereNot(function() {
        this.whereRaw('UPPER(COALESCE(currency, \'\')) <> ?', ['GBP'])
          .andWhere('vat_amount_minor', '<>', 0)
          .andWhere(function() { this.whereNull('vat_gbp_rate').orWhere('vat_gbp_rate', '<=', 0); });
      });
    })
    // Never-failed due invoices go first so persistently failing rows can
    // never fill the 20-row batch and starve newly due invoices; among
    // previously failed rows, retry the least-recently-failed first.
    .orderByRaw('CASE WHEN last_send_failed_at IS NULL THEN 0 ELSE 1 END ASC')
    .orderBy('last_send_failed_at', 'asc')
    .orderBy('scheduled_send_at', 'asc')
    .orderBy('id', 'asc')
    .limit(20);
  for (const inv of ready) {
    try {
      await sendInvoice(inv.id, null);
    } catch (err) {
      logger.error('Scheduled invoice send failed', { invoiceId: inv.id, err: err.message });
      try {
        const message = formatScheduledSendError(err);
        await auditedUpdate(db, 'invoices', { id: inv.id, status: 'scheduled' }, {
          last_send_error: message,
          last_send_failed_at: toStoredTimestamp(new Date()),
          updated_at: new Date(),
        }, { actor: 'scheduler', source: 'invoice.scheduledSendFailed' });
      } catch (markErr) {
        logger.error('Failed to persist scheduled send error on invoice', {
          invoiceId: inv.id, err: markErr.message,
        });
      }
    }
  }

  // 2. Monthly-bill issuance (migration 128).
  //
  // Walk every monthly draft whose period_end is today-or-earlier.
  // - If the draft has zero line items, skip silently (empty month
  //   per user spec — no invoice issued, no email, just a log).
  // - Otherwise flip is_monthly_draft=false and arm scheduled_send_at
  //   to `now` so the next flush-pass picks it up and runs the
  //   standard sendInvoice path. Keeping the issuance one tick away
  //   from this pass means email queueing + activity log + dunning
  //   schedule all stay on the existing well-trodden code paths
  //   instead of duplicating logic here.
  const monthlyToday = new Date(now);
  monthlyToday.setHours(0, 0, 0, 0);
  // Drafts cancelled or paid before closing a draft cleared its marker still
  // carry it: release them, so lists show them as the closed invoices they
  // are and the customer's next item opens a fresh draft. Hours on a
  // cancelled one go back to unbilled, as cancelling a draft now does.
  const hasHours = await hasColumnCached('customer_hour_entries', 'invoice_id');
  const cancelledDrafts = await db('invoices')
    .where({ is_monthly_draft: true, status: 'cancelled' })
    .pluck('id');
  for (const draftId of cancelledDrafts) {
    await db.transaction(async (trx) => {
      await releaseHoursForCancelledDraft(trx, draftId, 'scheduler', hasHours);
      await auditedUpdate(trx, 'invoices', { id: draftId, is_monthly_draft: true },
        { is_monthly_draft: false, updated_at: new Date() },
        { actor: 'scheduler', source: 'invoice.monthly.releaseClosedDraft' });
    });
  }
  await auditedUpdate(db, 'invoices',
    (q) => q.where({ is_monthly_draft: true }).whereNot('status', 'scheduled'),
    { is_monthly_draft: false, updated_at: new Date() },
    { actor: 'scheduler', source: 'invoice.monthly.releaseClosedDraft' });
  const dueDrafts = await db('invoices')
    .where({ is_monthly_draft: true, status: 'scheduled' })
    .andWhere('monthly_period_end', '<=', monthlyToday.toISOString().slice(0, 10))
    .limit(50);
  for (const draft of dueDrafts) {
    try {
      const items = await db('invoice_line_items').where({ invoice_id: draft.id }).limit(1);
      if (items.length === 0) {
        // Empty month — leave the draft alone (admin may still add
        // items between now and end-of-day) OR mark it consumed so
        // the next save creates a fresh period draft. We pick the
        // latter: clear is_monthly_draft so the next createInvoice
        // for this customer mints a new period.
        //
        // Status is 'skipped', not 'cancelled': the latter implies
        // an admin (or Storno) deliberately voided a real invoice;
        // an empty monthly period is a "nothing happened" non-event
        // that we still record for audit-trail continuity. Listing
        // queries that aggregate cancelled rows (e.g. the Bills list
        // cancellation footnote) should not pull skipped rows in.
        await auditedUpdate(db, 'invoices', { id: draft.id }, {
          is_monthly_draft: false,
          status: 'skipped',
          updated_at: new Date(),
        }, { actor: 'scheduler', source: 'invoice.monthly.skipEmpty' });
        logger.info('Monthly bill skipped — no items queued', {
          invoiceId: draft.id, customerId: draft.customer_account_id,
        });
        try {
          await logActivity('monthly_bill_skipped_empty',
            { invoiceId: draft.id, customerId: draft.customer_account_id },
            null, { type: 'system', name: 'scheduler' });
        } catch (_) { /* non-fatal */ }
        continue;
      }
      // Arm for the flush pass: clear the draft flag, set the send
      // time to now, and run the due date from the issue date by the
      // bill's net days (a due date the admin set in the editor stays).
      // The UTC day of now, as sendInvoice stamps it from scheduled_send_at:
      // local midnight would read as yesterday on a server east of UTC.
      const issueDate = new Date().toISOString().slice(0, 10);
      await auditedUpdate(db, 'invoices', { id: draft.id }, {
        is_monthly_draft: false,
        ...(await issuedDraftDates(draft, issueDate)),
        scheduled_send_at: toStoredTimestamp(new Date()),
        updated_at: new Date(),
      }, { actor: 'scheduler', source: 'invoice.monthly.issue' });
      try {
        await logActivity('monthly_bill_issued',
          { invoiceId: draft.id, customerId: draft.customer_account_id,
            periodEnd: draft.monthly_period_end },
          null, { type: 'system', name: 'scheduler' });
      } catch (_) { /* non-fatal */ }
    } catch (err) {
      logger.error('Monthly bill issuance failed', { invoiceId: draft.id, err: err.message });
    }
  }

  // 3. Overdue payment-check prompts (if reminders enabled).
  //
  // NEW behavior (migration 115/116): instead of auto-firing the
  // customer reminder when an invoice goes overdue, we email the
  // ADMIN with three signed-token action buttons:
  //   - Paid in full  → markPaid for the outstanding amount
  //   - Partial       → admin enters amount; partial + reminder
  //   - Not paid yet  → reminder fires (with Mahngebühr at level 2)
  //
  // The reminder thresholds still gate when the prompt fires:
  //   - level 0 invoice past firstCutoff  → prompt for level-1 path
  //   - level 1 invoice past secondCutoff → prompt for level-2 path
  // Throttled to one email per 24h per invoice via
  // invoices.last_payment_check_at.
  const remindersEnabled = await getAppSetting('crm_invoices_reminders_enabled');
  // Mutual exclusion with the workflow engine: the hardcoded ladder stands down
  // only when the invoice_dunning built-in is ENABLED (then the engine fires the
  // payment-check emails). A disabled built-in leaves this ladder running — so
  // the flow can ship disabled without dunning going dark, and disabling the
  // flow reverts to the ladder. Fails closed → ladder stays on if the subsystem
  // is down.
  let engineDrivesDunning = false;
  try {
    engineDrivesDunning = await require('../workflows').isBuiltinFlowActive('invoice_dunning');
  } catch (_) { /* workflows tables absent / flag system down → ladder stays on */ }
  if (remindersEnabled !== false && !engineDrivesDunning) {
    const firstDays  = ensureInt(await getAppSetting('crm_invoices_reminder_first_days')) || 14;
    const secondDays = ensureInt(await getAppSetting('crm_invoices_reminder_second_days')) || 30;

    const firstCutoff  = new Date(now.getTime() - firstDays  * 86400000);
    const secondCutoff = new Date(now.getTime() - secondDays * 86400000);

    // Pre-reminder check (would-be-level-1).
    // `kind='invoice'` filter keeps Stornorechnungen out of the
    // dunning ladder — they have no due_date and no payment
    // expectation; reminding on them would be a customer-facing
    // bug.
    const firstBatch = await db('invoices')
      .where('kind', 'invoice')
      .whereIn('status', ['sent', 'overdue'])
      .where('reminder_level', 0)
      .where('due_date', '<=', firstCutoff)
      .limit(20);
    for (const inv of firstBatch) {
      try {
        await queuePaymentCheckEmail(inv.id, { actor: 'scheduler' });
      } catch (err) {
        logger.error('Payment-check email failed', { invoiceId: inv.id, err: err.message });
      }
    }

    // Pre-reminder check (would-be-level-2, including Mahngebühr).
    const secondBatch = await db('invoices')
      .where('kind', 'invoice')
      .whereIn('status', ['sent', 'overdue'])
      .where('reminder_level', 1)
      .where('due_date', '<=', secondCutoff)
      .limit(20);
    for (const inv of secondBatch) {
      try {
        await queuePaymentCheckEmail(inv.id, { actor: 'scheduler' });
      } catch (err) {
        logger.error('Payment-check email (level 2) failed', { invoiceId: inv.id, err: err.message });
      }
    }
  }
}
module.exports = {
  runScheduledTasks,
  _internal: { formatScheduledSendError },
};
