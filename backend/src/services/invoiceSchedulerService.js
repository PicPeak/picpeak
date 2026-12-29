/**
 * invoiceSchedulerService — cron worker for CRM automation.
 *
 * Despite the name, this scheduler now drives THREE jobs:
 *   1. Flush invoices whose `scheduled_send_at` has passed and status
 *      is still 'scheduled' — flips them to 'sent' and queues the email.
 *   2. Run the overdue reminder ladder (first reminder at due_date +
 *      reminder_first_days, second at +second_days w/ late fee).
 *   3. Pre-event customer reminders (migration 143) — sends a nudge
 *      N days before `event_date`. Idempotent via
 *      `events.event_reminder_sent_at`.
 *   4. Two-stage delivery reminders to the studio (issue 1562) —
 *      `deliveryService.runDeliveryReminderPass()`, idempotent via
 *      `events.delivery_reminder_sent_at` / `delivery_overdue_notified_at`.
 *   5. Portal-invitation reminders (migration 394) —
 *      `portalInvitationReminderService.runPortalInvitationReminderPass()`,
 *      idempotent via `customer_invitations.reminder_sent_at`.
 *   6. Goal reminder (migration 418) —
 *      `goalReminderService.runGoalReminderPass()`, once per month via
 *      `financial_goals.reminder_month`.
 *
 * Jobs 1+2 delegate to `invoiceService.runScheduledTasks()`; job 3
 * to `eventReminderService.runEventReminderPass()`. The two service
 * calls run sequentially inside the same tick but in independent
 * try/catch blocks so a failure in one doesn't suppress the other.
 *
 * Wired in server.js boot path next to expirationChecker — see that
 * module for the cron pattern. Runs hourly; the per-row guards inside
 * each service prevent duplicate sends.
 *
 * The module name is kept as `invoiceSchedulerService` for backward
 * compatibility with the existing server.js import; rename to
 * `crmSchedulerService` is a future cleanup.
 */

const { scheduledTask } = require('./scheduledTask');
const invoiceService = require('./invoiceService');
const eventReminderService = require('./eventReminderService');
const quoteService = require('./quoteService');
const logger = require('../utils/logger');



function runTick() {
  return require('../database/crmAccess').withTrustedCrmAccess('shipped CRM scheduler', runTickInternal);
}

async function runTickInternal() {
  try {
    await invoiceService.runScheduledTasks();
  } catch (err) {
    logger.error('Invoice scheduler tick failed', { err: err.message });
  }
  try {
    await eventReminderService.runEventReminderPass();
  } catch (err) {
    logger.error('Event reminder pass failed', { err: err.message });
  }
  try {
    // Portal invitations not accepted after N days (migration 394): one
    // reminder by email and/or WhatsApp. Off unless the days setting is set.
    await require('./portalInvitationReminderService').runPortalInvitationReminderPass();
  } catch (err) {
    logger.error('Portal invitation reminder pass failed', { err: err.message });
  }
  try {
    // Two-stage delivery (issue 1562): remind the studio before a promised
    // completion date, once more when it has passed.
    await require('./deliveryService').runDeliveryReminderPass();
  } catch (err) {
    logger.error('Delivery reminder pass failed', { err: err.message });
  }
  try {
    // Yearly goals: a week before month end, tell the chosen admins what is
    // still missing. Off unless switched on under Accounting → Statistics.
    await require('./goalReminderService').runGoalReminderPass();
  } catch (err) {
    logger.error('Goal reminder pass failed', { err: err.message });
  }
  try {
    // Fire workflow events for quote responses whose 15-min toggle window has
    // now locked (deferred at response time so accepting can't convert the quote
    // before the customer's grace period to change their mind expires).
    const finalized = await quoteService.finalizeQuoteResponses();
    if (finalized) logger.info('CRM scheduler: finalized locked quote responses', { finalized });
  } catch (err) {
    logger.error('Quote response finalize pass failed', { err: err.message });
  }
  try {
    // Resume workflow runs whose wait has elapsed. No-op (fails closed) when
    // the `workflows` feature flag is off. Independent try/catch so a workflow
    // failure never suppresses the invoice/reminder jobs above.
    const wf = require('./workflows');
    const resumed = await wf.runDueWaits();
    if (resumed) logger.info('Workflow scheduler: resumed waiting runs', { resumed });
    // Fire pre-event reminders for events entering an enabled flow's lead window.
    const preEvent = await wf.emitDueEventReminders();
    if (preEvent) logger.info('Workflow scheduler: emitted pre-event reminders', { preEvent });
    // Recover runs orphaned by a crash (stuck in running/pending). Runs on the
    // boot tick too, so a restart catches anything stranded during downtime.
    const recovered = await wf.recoverStaleRuns();
    if (recovered) logger.warn('Workflow scheduler: recovered orphaned runs', { recovered });
  } catch (err) {
    logger.error('Workflow resume pass failed', { err: err.message });
  }
}

const task = scheduledTask(runTick, { schedule: '11 * * * *', initialDelay: 0 });
function startInvoiceScheduler() { task.start(); return task; }
const stopInvoiceScheduler = () => task.stop();

module.exports = { startInvoiceScheduler, stopInvoiceScheduler };
