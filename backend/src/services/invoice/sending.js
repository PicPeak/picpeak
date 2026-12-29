const crypto = require('crypto');
const { db, logActivity } = require('../../database/db');
const { adminActivityActor } = require('../../utils/activityActor');
const logger = require('../../utils/logger');
const { AppError } = require('../../utils/errors');
const { formatShortDate } = require('../../utils/dateFormatter');
const { toDateOnly } = require('../../utils/dateOnly');
const { toStoredTimestamp } = require('../../utils/dateNormalize');
const { resolveBillingRecipients } = require('../_billingRecipients');
const customerContactsService = require('../customerContactsService');
const pdfService = require('../pdfService');
const emailProcessor = require('../emailProcessor');
const { ensureInt } = require('../../utils/numericHelpers');
const { extendedLineColumns } = require('../../utils/lineItemTotals');
const { frozenPaymentTerm } = require('./paymentTerm');
const { cloneInvoiceLine, computeDueDate, ensureCustomerCanBill, formatMajor, getHierarchyHelpers, nextInvoiceNumber, resolveNetDaysForRow, isInvoiceEditable, issuedDraftDates } = require('./helpers');
const { getInvoiceById, loadInvoiceLines } = require('./queries');
const { createInvoice } = require('./create');
const { buildInvoiceRenderContext } = require('./render');
const { collectRebillProofAttachments } = require('./rebillProofs');
const { auditedInsert, auditedUpdate } = require('../accountingHistory');
const { hasColumnCached } = require('../../utils/schemaCache');
const { assertGbpRateEntered } = require('../../utils/vatAmount');

async function billingContactEmails(customer) {
  const contacts = await customerContactsService.mailRecipients(customer?.id, 'bills');
  return contacts.map((contact) => contact.email);
}


/**
 * Send an invoice email + PDF. Flips status scheduled → sent.
 *
 * @param options.proofInboundIds  optional explicit re-bill proof selection
 *        (issue #866). Set by the manual Send dialog so the admin picks which
 *        supplier proofs ride the email — all, some, or none. When omitted
 *        (auto-send / scheduler) the resolved per-customer/global default
 *        decides all-or-none.
 */
// In-progress sends in this process, by invoice id. The scheduler flush, a
// workflow send_document and an admin click can reach the same scheduled row
// at once; the conditional status flip below is what keeps a second one from
// mailing, this just makes it wait for the first instead of rendering a second
// PDF. When the send it waited for went out, a waiting caller reports that
// send, a re-send included: two quick clicks on Send are one send, not two.
// When it failed, the waiting caller runs the normal path and may send itself.
const sendsInFlight = new Map();
// Separate map: sendInvoice hands a storno row to sendStorno while it still
// holds the id in sendsInFlight.
const stornoSendsInFlight = new Map();

/**
 * Send (or, with options.allowResend, re-send) an invoice to the customer.
 * Only the admin's own Send button passes allowResend: every automatic
 * caller — scheduler, workflow, delivery release, monthly trigger — sends an
 * invoice once, and an invoice that is already out comes back as
 * { sent: false, alreadySent: true } with no email.
 */
async function sendInvoice(id, adminId, options = {}) {
  while (sendsInFlight.has(id)) {
    let other = null;
    try { other = await sendsInFlight.get(id); } catch (_) { /* that send failed; this one may try */ }
    if (other && other.sent) return { sent: false, alreadySent: true };
  }
  const attempt = sendInvoiceOnce(id, adminId, options);
  sendsInFlight.set(id, attempt);
  let result;
  try {
    result = await attempt;
  } finally {
    if (sendsInFlight.get(id) === attempt) sendsInFlight.delete(id);
  }
  // A first send of an invoice a waiting booking run prepared answers that
  // run's review gate. After the in-flight entry is gone: the run continues
  // from here and its own send_document must not wait on this very send.
  if (result && result.firstSend) {
    await require('../workflows').answerGatesForInvoice(id);
  }
  return result && result.sent ? { sent: true, pdfPath: result.pdfPath } : result;
}

async function sendInvoiceOnce(id, adminId, options = {}) {
  const data = await getInvoiceById(id);
  if (!data) throw new AppError('Invoice not found', 404);
  const { invoice, lineItems } = data;
  // Stornorechnungen go through their own send path — different
  // email template, different variables, different PDF render
  // branch. The scheduler's flush loop hits this entry point for
  // every row in status='scheduled', so the dispatch lives here.
  if (invoice.kind === 'storno') {
    return await sendStorno(id, adminId);
  }
  if (!['scheduled', 'sent', 'overdue'].includes(invoice.status)) {
    throw new AppError(`Cannot send invoice with status '${invoice.status}'`, 409);
  }
  if (invoice.status !== 'scheduled' && !options.allowResend) {
    return { sent: false, alreadySent: true };
  }
  // Monthly-draft guard (migration 128). Rows flagged
  // is_monthly_draft=true accumulate line items across the period
  // and must ONLY be issued via triggerMonthlyBillNow / the scheduled
  // monthly flush — both clear the flag before re-entering this
  // function. Without this guard, admin clicks on a draft's Send
  // button would ship the running accumulator early AND leave the
  // flag set, so subsequent createInvoice calls would silently
  // append onto the same already-sent row.
  if (invoice.is_monthly_draft === true || invoice.is_monthly_draft === 1) {
    throw new AppError(
      'This invoice is a monthly draft — use "Trigger invoice now" on the customer detail page, or wait for the scheduled cycle day.',
      409, 'MONTHLY_DRAFT_NOT_SENDABLE',
    );
  }
  const customer = await db('customer_accounts').where({ id: invoice.customer_account_id }).first();
  ensureCustomerCanBill(customer);
  // A UK VAT invoice in another currency states its VAT total in GBP too
  // (VAT Notice 700/21 s.4.1), and a sent invoice can't be changed. So its
  // first send waits for the rate: the invoice stays scheduled and editable,
  // and a scheduled send goes out once the admin has entered it.
  if (invoice.status === 'scheduled') await assertGbpRateEntered(invoice);

  // Re-sync the invoice's language from the customer's current
  // preferred_language at send time when the invoice has never been
  // sent. Picks up admin language changes made between create and
  // send (notable for monthly drafts that accumulate for ~30 days,
  // and for any standalone scheduled invoice where admin updated the
  // customer record after authoring). Sent / overdue invoices keep
  // their existing language because they're legal records — the
  // rendered PDF is the source of truth from the moment it ships.
  if (invoice.status === 'scheduled' && customer.preferred_language
      && customer.preferred_language !== invoice.language) {
    await auditedUpdate(db, 'invoices', { id }, {
      language: customer.preferred_language,
      updated_at: new Date(),
    }, { actor: adminId, source: 'invoice.send.language' });
    invoice.language = customer.preferred_language;
  }

  // Stamp the issue date at the moment the invoice actually goes out.
  // A scheduled invoice's issue_date is provisional — set to the
  // authoring day at creation — but the legal issue date is when it
  // ships. Anchoring it here keeps the printed invoice date, the Skonto
  // window (a relative "pay within N working days" counted from that
  // date) and the net-days due date all consistent with the send date.
  // Only on the first send (status 'scheduled'); 'sent' / 'overdue'
  // rows are immutable legal records and keep their stamped date.
  if (invoice.status === 'scheduled') {
    const sendDateIso = new Date().toISOString().slice(0, 10);
    const netDays = await resolveNetDaysForRow(invoice);
    // Re-anchor the due date too, but only when it was machine-set: if
    // the stored due_date still equals the auto formula off the OLD
    // base (scheduled_send_at, else the old issue_date), the admin never
    // hand-edited it and we slide it to the new issue date. A divergent
    // value means a manual override (the editor's "Override due date"
    // toggle) — leave it untouched.
    const oldBase = invoice.scheduled_send_at
      ? new Date(invoice.scheduled_send_at)
      : new Date(invoice.issue_date);
    const oldAutoDue = computeDueDate(oldBase, netDays).toISOString().slice(0, 10);
    const storedDue = invoice.due_date
      ? new Date(invoice.due_date).toISOString().slice(0, 10)
      : null;
    const updates = { issue_date: sendDateIso, updated_at: new Date() };
    if (storedDue && storedDue === oldAutoDue) {
      updates.due_date = computeDueDate(new Date(sendDateIso), netDays).toISOString().slice(0, 10);
    }
    await auditedUpdate(db, 'invoices', { id, status: 'scheduled' }, updates, { actor: adminId, source: 'invoice.send.issueDate' });
    invoice.issue_date = updates.issue_date;
    if (updates.due_date) invoice.due_date = updates.due_date;
  }

  const ctx = await buildInvoiceRenderContext(invoice, lineItems);
  const buffer = await pdfService.renderInvoiceToBuffer(ctx);

  // Persist the PDF snapshot and record it in generated_documents (#1445).
  const { path: pdfPath, storedPath } = await require('../documentArtifactService').persist({
    docType: 'invoice',
    docId: invoice.id,
    kind: 'sent',
    buffer,
    fileName: `${invoice.invoice_number}.pdf`,
    year: new Date(invoice.issue_date).getFullYear(),
    theme: ctx.theme,
    issuer: ctx.issuer,
  });

  // Before the claim: a failed lookup must not leave it sent with no mail.
  const contactEmails = await billingContactEmails(customer);
  const newStatus = invoice.status === 'overdue' ? 'overdue' : 'sent';
  // Conditional on the status read above: when another process sent this
  // scheduled invoice in the meantime, the row is no longer 'scheduled',
  // nothing updates and no second email is queued.
  // A gallery lock may append a product while the PDF is being rendered.
  // The revision guards even zero-priced products without raw CRM queries.
  const claimed = await auditedUpdate(db, 'invoices', { id, status: invoice.status, ...(invoice.product_items_revision == null ? {} : { product_items_revision: invoice.product_items_revision }) }, {
    status: newStatus, sent_at: new Date(), pdf_path: storedPath, updated_at: new Date(),
    // Sent, a held invoice (migration 358) or prior scheduled send failure (migration 399) is cleared.
    ...(invoice.send_held_at ? { send_held_at: null } : {}),
    ...(invoice.last_send_error || invoice.last_send_failed_at ? { last_send_error: null, last_send_failed_at: null } : {}),
  }, { actor: adminId, source: 'invoice.send' });
  if (!claimed) {
    const current = await db('invoices').where({ id }).first('status');
    if (current?.status === 'scheduled') throw new AppError('Invoice items changed while preparing the PDF. Review the updated invoice and send it again.', 409, 'INVOICE_CHANGED_DURING_SEND');
    logger.warn(`sendInvoice: ${invoice.invoice_number} was sent by another caller — not sending again`);
    return { sent: false, alreadySent: true };
  }

  const { to: invoiceTo, cc: invoiceCc } = resolveBillingRecipients(
    customer, invoice.cc_pdf_email, contactEmails,
  );

  // Re-bill/passthrough proof attachments (#866). Separate attachments — the
  // invoice PDF above is never touched. Selection comes from the Send dialog on
  // a manual send; auto-sends fall back to the resolved default. Best-effort:
  // a missing proof marks the re-bill row but never blocks the send.
  const invoiceAttachments = [{
    filename: `${invoice.invoice_number}.pdf`,
    contentPath: pdfPath,
    contentType: 'application/pdf',
  }];
  try {
    const proofs = await collectRebillProofAttachments(invoice, customer, options.proofInboundIds, adminId);
    if (proofs.length) invoiceAttachments.push(...proofs);
  } catch (e) {
    logger.warn?.(`sendInvoice: proof attachment collection failed for ${invoice.invoice_number}: ${e.message}`);
  }

  await emailProcessor.queueEmail(invoice.event_id || null, invoiceTo, 'invoice_sent', {
    invoice_number: invoice.invoice_number,
    customer_name: customer.display_name || customer.first_name || customer.email.split('@')[0],
    event_name: invoice.event_name || '',
    total_amount: formatMajor(invoice.total_amount_minor, invoice.currency, ctx.locale),
    due_date: toDateOnly(invoice.due_date),
    installment_label: invoice.installment_label || '',
    installment_index: invoice.installment_index + 1,
    installment_total: invoice.installment_total,
    // Send in the customer's language (matches the ctx.locale-formatted amounts
    // above) rather than the event-first default resolution.
    __language: ctx.locale,
    cc: invoiceCc,
    attachments: invoiceAttachments,
  }, { customerAccountId: customer.id });

  try { await logActivity('invoice_sent', { invoiceId: id }, invoice.event_id || null, adminActivityActor(adminId)); } catch (_) { /* non-fatal */ }

  // Fire the workflow engine's invoice.sent trigger (after the row is updated +
  // the email queued). Idempotent per invoice id; no-op when the workflows flag
  // is off. Never throws into the send path.
  try {
    await require('../workflows').emitWorkflowEvent('invoice.sent', {
      entityType: 'invoice',
      entityId: id,
      payload: {
        invoiceId: id,
        invoiceNumber: invoice.invoice_number,
        eventId: invoice.event_id || null,
        customerAccountId: invoice.customer_account_id,
        customerEmail: invoiceTo,
        dueDate: invoice.due_date,
        issueDate: invoice.issue_date,
        totalMinor: invoice.total_amount_minor,
        currency: invoice.currency,
      },
    });
  } catch (_) { /* non-fatal */ }

  return { sent: true, pdfPath, firstSend: invoice.status === 'scheduled' };
}

/**
 * Materialise a Stornorechnung (cancellation invoice) for an already-
 * issued original. Atomic:
 *   1. Insert a new `invoices` row with `kind='storno'`, totals
 *      negated, no due_date / payment terms / bank account / QR,
 *      and `cancels_invoice_id` pointing at the original.
 *   2. Snapshot the original's line items at full positive amounts
 *      (the sign is carried by the row-level totals; the renderer
 *      flips line totals visually for `kind='storno'`). Preserves
 *      the migration-119 sub-item hierarchy via parent_position →
 *      parent_line_item_id resolution in `insertLineItemsHierarchical`.
 *   3. Flip the original to `status='cancelled'` and pin its
 *      `cancellation_storno_id` so the admin detail view can render
 *      a "Cancelled by Storno S-XXXX" banner.
 *
 * Returns the Storno's id. The caller is responsible for actually
 * sending it (sendStorno) — splitting the create/send seam means
 * a failed PDF render or email queue doesn't roll back the
 * cancellation itself; the storno sits in `status='scheduled'`
 * and the cron picks it up.
 */
/**
 * When an invoice is cancelled, detach any re-billed/passed-through supplier
 * invoices linked to it (#866 review). Nothing else clears
 * inbound_documents.billed_invoice_id, so without this a Storno'd cover would
 * strand the supplier cost: the CRM panel shows it as Open but every billing
 * path filters on billed_invoice_id IS NULL, so it could never be re-billed.
 * Mirrors the categorise-time reset; returns the item to the billable pool.
 * Best-effort.
 */
async function releaseRebillsForCancelledInvoice(conn, invoiceId, adminId) {
  try {
    await auditedUpdate(conn, 'inbound_documents', { billed_invoice_id: invoiceId },
      { billed_invoice_id: null, billed_invoice_line_item_id: null, updated_at: new Date() },
      { actor: adminId, source: 'invoice.cancel.releaseRebills' });
  } catch (e) {
    logger.warn?.(`releaseRebillsForCancelledInvoice failed for invoice ${invoiceId}: ${e.message}`);
  }
}

/**
 * When a draft is cancelled, return its hour entries to the unbilled pool.
 * Entries linked to a draft that is no longer `scheduled` are locked
 * (customerHoursService.isEntryLocked), so without this they could be
 * neither edited nor billed again. Runs inside the caller's transaction;
 * `hasHours` is the column check, resolved before it (hasColumnCached reads
 * through the global db, which waits on the held connection on SQLite).
 */
async function releaseHoursForCancelledDraft(conn, invoiceId, adminId, hasHours) {
  if (!hasHours) return;
  await auditedUpdate(conn, 'customer_hour_entries', { invoice_id: invoiceId }, {
    status: 'unbilled',
    invoice_id: null,
    invoice_line_item_id: null,
    billed_at: null,
    updated_at: new Date(),
  }, { actor: adminId, source: 'invoice.cancel.releaseHours' });
}

/** The original row, locked for the rest of the transaction on PostgreSQL. */
async function lockInvoiceRow(trx, id) {
  const query = trx('invoices').where({ id });
  // Compatible with the KEY SHARE lock of foreign-key checks on child rows
  // (see accountingHistory.auditedUpdate); it still serialises two
  // transactions that both want to decide about this row.
  if (trx.client.config.client === 'pg') query.forNoKeyUpdate();
  return query.first();
}

async function createStorno(originalId, adminId, trx = db) {
  // Read under the row lock and flip the original with a compare-and-set
  // below: two cancellations (or a cancellation and a reissue) that both
  // saw a live status used to each insert a Storno, and the later one took
  // over cancellation_storno_id, leaving the other Storno orphaned.
  const original = await lockInvoiceRow(trx, originalId);
  if (!original) throw new AppError('Invoice not found', 404);
  if (original.kind === 'storno') {
    throw new AppError('Cannot Storno a Storno', 409, 'IS_STORNO');
  }
  if (isInvoiceEditable(original)) {
    throw new AppError(
      'This invoice has not been sent yet — Storno only applies to issued documents.',
      409,
      'USE_EDIT_INSTEAD',
    );
  }
  if (original.status === 'cancelled') {
    throw new AppError('Invoice already cancelled', 409, 'ALREADY_CANCELLED');
  }
  // Read through trx: SQLite has one connection, and this transaction holds it.
  const canceller = !original.created_by_admin_id && adminId
    ? await trx('admin_users').leftJoin('roles', 'roles.id', 'admin_users.role_id')
      .where('admin_users.id', adminId).first('roles.name as role_name')
    : null;
  const stornoOwnerForUnownedInvoice = canceller && canceller.role_name !== 'super_admin' ? adminId : null;

  // Generate the Storno's sequence number from the same gap-free
  // series as regular invoices (single sequence — decision locked
  // with the maintainer; satisfies §14 (4) Nr. 4 UStG).
  // Pass trx so the sequence claim joins the caller's transaction —
  // SQLite deadlocks otherwise (1-connection default).
  const stornoNumber = await nextInvoiceNumber(trx);
  const now = new Date();
  const issueDate = now.toISOString().slice(0, 10);

  // Insert the Storno row. Totals negated for accounting integrity
  // (tax report aggregates by row-level totals, so a Storno
  // contributes correctly without the renderer needing to flip
  // signs at report time). Line items below stay positive — the
  // renderer applies the sign at presentation time.
  const insertedRow = await auditedInsert(trx, 'invoices', {
    kind: 'storno',
    invoice_number: stornoNumber,
    customer_account_id: original.customer_account_id,
    event_id: original.event_id,
    // Inline event snapshot — copy so the Storno carries the same
    // event label as the invoice it reverses (migration 123). The
    // bookkeeper expects to see both documents under the same event.
    event_name: original.event_name || null,
    event_date: original.event_date || null,
    event_time_start: original.event_time_start || null,
    event_time_end: original.event_time_end || null,
    source_quote_id: null,
    // Migration 124 — carry the split FKs through onto the Storno row
    // so the lineage stays consistent if anyone audits the
    // cancellation document and checks the picker state.
    payment_net_days_template_id: original.payment_net_days_template_id || null,
    payment_timing_template_id: original.payment_timing_template_id || null,
    currency: original.currency,
    language: original.language,
    vat_rate: original.vat_rate,
    // Migration 130 — carry the original's VAT-code snapshot onto the Storno so
    // both documents export the same code. Conditional spread = safe on pre-130
    // DBs (undefined → omitted).
    ...(original.vat_code ? { vat_code: original.vat_code } : {}),
    // Migration 352 — the Storno states its (negative) VAT in GBP at the
    // rate the invoice it cancels used.
    ...(original.vat_gbp_rate != null ? { vat_gbp_rate: original.vat_gbp_rate } : {}),
    shipping_amount_minor: -ensureInt(original.shipping_amount_minor || 0),
    net_amount_minor: -ensureInt(original.net_amount_minor),
    vat_amount_minor: -ensureInt(original.vat_amount_minor),
    total_amount_minor: -ensureInt(original.total_amount_minor),
    late_fee_amount_minor: 0,
    paid_amount_minor: 0,
    status: 'scheduled',
    scheduled_send_at: toStoredTimestamp(now),
    issue_date: issueDate,
    // Storni have no payment due — mirror issue_date to satisfy the
    // schema's NOT NULL constraint on due_date. The field is dead data
    // for kind='storno' rows: the PDF renderer suppresses the due-date
    // line, and the dunning scheduler filters kind='invoice'.
    due_date: issueDate,
    reminder_level: 0,
    cc_pdf_email: original.cc_pdf_email,
    // No payment block on a Storno — it's not a payment instrument.
    business_bank_account_id: null,
    qr_format: null,
    payment_term_template_id: null,
    // Its own term like every invoice (invoice/paymentTerm): the defaults.
    payment_term_snapshot: await frozenPaymentTerm(trx),
    // Lineage.
    cancels_invoice_id: original.id,
    replaces_invoice_id: null,
    cancellation_storno_id: null,
    // Migration 140 — Storno belongs to the same deal as the invoice
    // it cancels; both render together in the lineage view.
    deal_uuid: original.deal_uuid || crypto.randomUUID(),
    // The Storno belongs to whoever owns the invoice it cancels, so it stays
    // in that admin's deal. An invoice without an owner keeps its Storno
    // without one too, unless the admin cancelling it may only insert rows
    // as themselves (the row policy; a super admin is not bound by it).
    created_by_admin_id: original.created_by_admin_id || stornoOwnerForUnownedInvoice,
    created_at: now,
    updated_at: now,
  }, { actor: adminId, source: 'invoice.storno.create' });
  const stornoId = insertedRow[0].id;

  // Snapshot the original's line items (positive amounts — the
  // Storno's sign convention lives on the row-level totals + the
  // renderer flip).
  const lineItems = await loadInvoiceLines(trx, originalId);
  if (lineItems.length > 0) {
    const cloned = lineItems.map(cloneInvoiceLine);
    const { validateLineItemHierarchy, insertLineItemsHierarchical } = getHierarchyHelpers();
    validateLineItemHierarchy(cloned);
    await insertLineItemsHierarchical(trx, 'invoice_line_items', 'invoice_id', stornoId, cloned,
      { actor: adminId, source: 'invoice.storno.create' });
  }

  // Flip the original to cancelled + link the Storno — only from the status
  // read above. A loser rolls back with its Storno row and sequence claim.
  const flipped = await auditedUpdate(trx, 'invoices', { id: originalId, status: original.status }, {
    status: 'cancelled',
    cancellation_storno_id: stornoId,
    updated_at: now,
  }, { actor: adminId, source: 'invoice.storno.cancelOriginal' });
  if (flipped !== 1) {
    throw new AppError('The invoice changed while it was being cancelled. Reload and try again.', 409, 'INVOICE_STATE_CHANGED');
  }
  // Cancelled: no outstanding payment-check link may act on it any more.
  await require('./payments').revokePendingPaymentCheckTokens(trx, originalId, now.toISOString(), 'revoked');
  // Free any re-billed supplier invoices so the cost isn't stranded (#866 review).
  await releaseRebillsForCancelledInvoice(trx, originalId, adminId);

  try {
    // Pass `trx` so the audit insert rides the transaction's connection;
    // the global db here deadlocks the single-connection SQLite pool.
    await logActivity('invoice_cancelled_via_storno',
      { invoiceId: originalId, stornoId, stornoNumber },
      original.event_id || null, adminActivityActor(adminId), trx);
  } catch (_) { /* non-fatal */ }

  return stornoId;
}

/**
 * Send a Stornorechnung — renders the PDF, persists it on disk,
 * flips the row to `status='sent'`, and queues the `storno_issued`
 * email to the customer with the PDF attached.
 *
 * Mirrors sendInvoice's shape so the scheduler's flush loop can
 * delegate uniformly. The email template ships in Phase 3
 * (renames the dormant `invoice_cancelled` seed); if the worker
 * picks up the job before the template lands it logs the missing
 * template — the row stays in `sent` either way.
 */
async function sendStorno(stornoId, adminId) {
  // Same wait as sendInvoice: a caller that finds a send of this storno in
  // flight waits for it, then reads the row again, so it never reports "sent"
  // for a storno whose send then failed.
  while (stornoSendsInFlight.has(stornoId)) {
    try { await stornoSendsInFlight.get(stornoId); } catch (_) { /* that send failed; this one may try */ }
  }
  const attempt = sendStornoOnce(stornoId, adminId);
  stornoSendsInFlight.set(stornoId, attempt);
  try {
    return await attempt;
  } finally {
    if (stornoSendsInFlight.get(stornoId) === attempt) stornoSendsInFlight.delete(stornoId);
  }
}

async function sendStornoOnce(stornoId, adminId) {
  const data = await getInvoiceById(stornoId);
  if (!data) throw new AppError('Storno not found', 404);
  const { invoice: storno, lineItems } = data;
  if (storno.kind !== 'storno') {
    throw new AppError(`Expected kind='storno', got '${storno.kind}'`, 409);
  }
  if (storno.status === 'sent') return { status: 'sent' };
  const customer = await db('customer_accounts').where({ id: storno.customer_account_id }).first();
  ensureCustomerCanBill(customer);

  const ctx = await buildInvoiceRenderContext(storno, lineItems);
  const buffer = await pdfService.renderInvoiceToBuffer(ctx);

  // Persist the PDF snapshot alongside regular invoices, recorded (#1445).
  const { path: pdfPath, storedPath } = await require('../documentArtifactService').persist({
    docType: 'invoice',
    docId: storno.id,
    kind: 'storno',
    buffer,
    fileName: `${storno.invoice_number}.pdf`,
    year: new Date(storno.issue_date).getFullYear(),
    theme: ctx.theme,
    issuer: ctx.issuer,
  });

  const contactEmails = await billingContactEmails(customer);
  // Same claim as sendInvoice: only the caller that flips the row mails it
  // (cancelInvoice's inline send and the scheduler retry can overlap).
  const claimed = await auditedUpdate(db, 'invoices', { id: stornoId, status: storno.status }, {
    status: 'sent',
    sent_at: new Date(),
    pdf_path: storedPath,
    updated_at: new Date(),
    ...(storno.last_send_error || storno.last_send_failed_at ? { last_send_error: null, last_send_failed_at: null } : {}),
  }, { actor: adminId, source: 'invoice.storno.send' });
  if (!claimed) return { status: 'sent' };

  // Look up the original so we can include both numbers in the
  // email body — customers' bookkeepers expect to see the pair.
  const originalRow = storno.cancels_invoice_id
    ? await db('invoices').where({ id: storno.cancels_invoice_id })
      .select('invoice_number', 'issue_date').first()
    : null;

  const { to: stornoTo, cc: stornoCc } = resolveBillingRecipients(
    customer, storno.cc_pdf_email, contactEmails,
  );
  await emailProcessor.queueEmail(storno.event_id || null, stornoTo, 'storno_issued', {
    storno_number: storno.invoice_number,
    original_invoice_number: originalRow?.invoice_number || '',
    original_issue_date: originalRow?.issue_date ? formatShortDate(originalRow.issue_date, ctx.issuer?.countryCode) : '',
    customer_name: customer.display_name || customer.first_name || customer.email.split('@')[0],
    total_amount: formatMajor(Math.abs(storno.total_amount_minor), storno.currency, ctx.locale),
    // Match the customer's language (as with the ctx.locale-formatted amount).
    __language: ctx.locale,
    cc: stornoCc,
    attachments: [{
      filename: `${storno.invoice_number}.pdf`,
      contentPath: pdfPath,
      contentType: 'application/pdf',
    }],
  }, { customerAccountId: customer.id });

  try {
    await logActivity('storno_sent',
      { stornoId, stornoNumber: storno.invoice_number, originalInvoiceId: storno.cancels_invoice_id || null },
      storno.event_id || null, adminActivityActor(adminId));
  } catch (_) { /* non-fatal */ }

  return { status: 'sent', stornoId };
}

/**
 * Reissue an invoice — the legally-correct alternative to post-send
 * editing.
 *   1. If the original is still live (sent / overdue / paid),
 *      generate a Stornorechnung for it via `createStorno` and
 *      immediately send it to the customer (sendStorno). The
 *      original flips to `status='cancelled'` and its
 *      `cancellation_storno_id` is pinned.
 *   2. Create a fresh `scheduled` invoice with a new sequence
 *      number, line items snapshotted from the original, and
 *      `replaces_invoice_id` pointing at the original so the
 *      renderer can stamp "Bezug: Ersetzt Rechnung R-XXXX".
 *
 * If the original is ALREADY cancelled (admin previously cancelled
 * it via Storno on its own), the cancel step is skipped — only the
 * replacement is created. `scheduled` originals are rejected
 * (USE_EDIT_INSTEAD) since drafts don't need legal cancellation.
 */
async function reissueInvoice(id, adminId) {
  const original = await db('invoices').where({ id }).first();
  if (!original) throw new AppError('Invoice not found', 404);
  if (original.kind === 'storno') {
    throw new AppError('Cannot reissue a Storno document', 409, 'IS_STORNO');
  }
  if (isInvoiceEditable(original)) {
    throw new AppError(
      'This invoice has not been sent yet — use Edit instead of Cancel & reissue.',
      409,
      'USE_EDIT_INSTEAD',
    );
  }

  // Cancel via Storno first if still live. We deliberately commit
  // the Storno BEFORE creating the replacement so a failed sendStorno
  // doesn't roll back the cancellation; the storno sits in
  // status='scheduled' and the cron picks it up. Same resiliency
  // contract as cancelInvoice.
  let stornoId = null;
  const { rebillLinksOf, moveRebillsToReissue } = require('../expenseService');
  // Before the Storno, which releases them. Of an invoice cancelled earlier
  // (or a reissue that failed after its Storno) the released ones are found too.
  const rebillLinks = await rebillLinksOf(db, original);
  if (original.status !== 'cancelled') {
    stornoId = await db.transaction(async (trx) => createStorno(id, adminId, trx));
    try {
      await require('./stripePayments').expireOpenAttemptsForInvoice(id, 'invoice_reissued');
    } catch (err) {
      logger.warn('Could not expire open Stripe attempts for reissued invoice', { invoiceId: id, err: err.message });
    }
    try { await sendStorno(stornoId, adminId); } catch (err) {
      logger.warn('sendStorno during reissue failed — scheduler will retry', { stornoId, err: err.message });
    }
  }

  // Build the replacement. Same shape as the original — re-uses
  // createInvoice so totals are recomputed authoritatively from
  // line items (any rounding drift gets normalised). Self-join
  // carries parent_position so migration-119 sub-items survive.
  //
  // The wrapping transaction is REQUIRED (codex review of #851 round 2):
  // without it, createInvoice's early insert + sequence claim survive a
  // later validation failure, leaving orphan drafts after the Storno
  // already committed. createInvoice's internal reads (getProfile,
  // getAppSetting, bank resolution, audit) all accept the trx now, so
  // the round-1 SQLite deadlock is gone the right way.
  return await db.transaction(async (trx) => {
    // One live replacement per original. Two reissues that both found the
    // original already cancelled (or one that lost the Storno race above and
    // was retried) must not each create a replacement: the original is
    // locked here, and a replacement that is not itself cancelled refuses
    // another.
    if (!(await lockInvoiceRow(trx, id))) throw new AppError('Invoice not found', 404);
    const [existing] = await trx('invoices').where({ replaces_invoice_id: id }).whereNot('status', 'cancelled')
      .select('id', 'invoice_number').limit(1);
    if (existing) {
      throw new AppError(
        `This invoice was already reissued as ${existing.invoice_number}.`, 409, 'ALREADY_REISSUED',
      );
    }
    const lineItems = await loadInvoiceLines(trx, id);
    const liPayload = lineItems.map((li) => ({
      position: li.position,
      quantity: Number(li.quantity),
      description: li.description,
      unit_price_minor: Number(li.unit_price_minor),
      discount_percent: Number(li.discount_percent || 0),
      parent_position: li.parent_position == null ? null : Number(li.parent_position),
      details_text: li.details_text || null,
      ...extendedLineColumns(li, { invoice: true }),
    }));

    const { invoiceIds: reissuedIds } = await createInvoice({
      customerAccountId: original.customer_account_id,
      sourceQuoteId: original.source_quote_id || null,
      eventId: original.event_id || null,
      language: original.language,
      currency: original.currency,
      vatRate: original.vat_rate,
      // Migration 352 — the replacement states its VAT in GBP at the same rate.
      vatGbpRate: original.vat_gbp_rate ?? undefined,
      shippingAmountMinor: original.shipping_amount_minor,
      ccPdfEmail: original.cc_pdf_email,
      businessBankAccountId: original.business_bank_account_id,
      qrFormat: original.qr_format,
      paymentTermTemplateId: original.payment_term_template_id,
      // Reissue always produces a standalone invoice even when the
      // customer is on monthly billing — folding the reissued items
      // into the current period's running draft would conflate two
      // unrelated billing periods. The escape hatch keeps the
      // standard createInvoice flow.
      _skipMonthlyRouting: true,
      // Carry the split picker (migration 124) + event snapshot
      // (migration 123) onto the reissued draft so the admin doesn't
      // have to re-set them after a Cancel & reissue. createInvoice
      // already accepts these on both code paths.
      paymentNetDaysTemplateId: original.payment_net_days_template_id || null,
      paymentTimingTemplateId: original.payment_timing_template_id || null,
      // Without a template, the term the cancelled invoice showed.
      _paymentTermSnapshot: original.payment_term_snapshot || null,
      eventName: original.event_name || null,
      eventDate: original.event_date || null,
      eventTimeStart: original.event_time_start || null,
      eventTimeEnd: original.event_time_end || null,
      // No installment metadata — reissue defaults to a single
      // standalone invoice. If the admin needs the same split they
      // can run the original conversion again from the quote.
      lineItems: liPayload,
      // Migration 140 — reissue inherits the cancelled original's
      // deal_uuid so Storno + replacement + cancelled all group
      // under one deal lineage view.
      dealUuid: original.deal_uuid || null,
    }, adminId, trx);
    // Reissue always produces a single invoice (no installments
    // forced), so the array length is 1.
    const newId = reissuedIds[0];

    await auditedUpdate(trx, 'invoices', { id: newId }, {
      replaces_invoice_id: id,
      updated_at: new Date(),
    }, { actor: adminId, source: 'invoice.reissue' });

    if (rebillLinks.length) {
      const byPosition = new Map((await loadInvoiceLines(trx, newId)).map((li) => [Number(li.position), li.id]));
      const idMap = new Map(lineItems.map((li) => [Number(li.id), byPosition.get(Number(li.position))]));
      await moveRebillsToReissue(trx, rebillLinks, id, newId, idMap, { actor: adminId, source: 'invoice.reissue' });
    }

    try {
      // Pass `trx` so the audit insert rides the transaction's connection.
      await logActivity('invoice_reissued',
        { originalInvoiceId: id, newInvoiceId: newId, stornoId },
        original.event_id || null, adminActivityActor(adminId), trx);
    } catch (_) { /* non-fatal */ }

    return { id: newId, replaces: id, stornoId };
  });
}

/**
 * Release a `pending_delivery` invoice for sending. Used when the
 * photographer has actually delivered the photos and is ready to
 * collect the final installment — flips the status to `scheduled`
 * with `scheduled_send_at = now`, then immediately calls sendInvoice
 * so the email goes out without waiting for the next scheduler tick.
 *
 * Refuses to act on rows that aren't pending — admins should use
 * sendInvoice / sendReminder for the normal `scheduled`/`sent` flow.
 */
async function releaseForDelivery(id, adminId) {
  const invoice = await db('invoices').where({ id }).first();
  if (!invoice) throw new AppError('Invoice not found', 404);
  if (invoice.status !== 'pending_delivery') {
    throw new AppError(
      `Invoice is not awaiting delivery (status: '${invoice.status}')`,
      409,
      'NOT_PENDING_DELIVERY',
    );
  }
  // Released, it is sent at once; without its GBP rate that send is refused,
  // so the release is refused first and the invoice stays awaiting delivery.
  await assertGbpRateEntered(invoice);
  const now = new Date();
  const updates = {
    status: 'scheduled',
    scheduled_send_at: toStoredTimestamp(now),
    updated_at: now,
    ...(invoice.last_send_error || invoice.last_send_failed_at ? { last_send_error: null, last_send_failed_at: null } : {}),
  };
  // Until now the dates assume delivery on event day + 14. Payment runs from
  // the real delivery, unless an admin set the due date by hand. This has to
  // happen here: sendInvoice compares against scheduled_send_at, which from
  // this update on is today and would read the old date as a manual override.
  const netDays = await resolveNetDaysForRow(invoice);
  const assumedDue = computeDueDate(new Date(toDateOnly(invoice.issue_date)), netDays).toISOString().slice(0, 10);
  if (toDateOnly(invoice.due_date) === assumedDue) {
    updates.due_date = computeDueDate(now, netDays).toISOString().slice(0, 10);
  }
  const released = await auditedUpdate(db, 'invoices', { id, status: 'pending_delivery' }, updates,
    { actor: adminId, source: 'invoice.releaseForDelivery' });
  if (!released) throw new AppError('Invoice is no longer awaiting delivery', 409, 'NOT_PENDING_DELIVERY');
  try {
    await logActivity('invoice_released_for_delivery', { invoiceId: id }, invoice.event_id || null, adminActivityActor(adminId));
  } catch (_) { /* non-fatal */ }
  // Fire immediately rather than waiting for the next scheduler
  // tick — admin clicked the button because they want it out now.
  return await sendInvoice(id, adminId);
}

/**
 * Cancel an invoice. The behaviour depends on whether the document
 * was ever issued:
 *
 *   - `scheduled` / `pending_delivery` (not issued, no PDF emitted): soft cancel — status
 *     flips to 'cancelled', nothing leaves the system. No Storno is
 *     generated because no document exists for the customer to
 *     reverse.
 *
 *   - `sent` / `overdue` / `paid` (issued): generate a
 *     Stornorechnung (cancellation invoice) with its own sequence
 *     number, attach a signed PDF, and email it to the customer.
 *     Original flips to 'cancelled' and pins its
 *     `cancellation_storno_id` for the admin lineage view. This is
 *     the only §14c-defensible cancellation path under DACH tax law
 *     once an invoice has been delivered to the recipient.
 *
 *     Note we allow `paid` here on purpose — bookkeepers cancel
 *     paid invoices when issuing refunds. The actual money
 *     movement (refund, carry-forward as Anzahlung) is handled
 *     separately; the Storno is the document leg.
 *
 *   - `cancelled` (already): 409, `ALREADY_CANCELLED`.
 *
 * Returns `{ cancelled: true, stornoId? }` so the caller can
 * surface "Storno S-XXXX wurde erzeugt" feedback when applicable.
 */
async function cancelInvoice(id, adminId) {
  const invoice = await db('invoices').where({ id }).first();
  if (!invoice) throw new AppError('Invoice not found', 404);
  if (invoice.kind === 'storno') {
    throw new AppError('Cannot cancel a Storno document', 409, 'IS_STORNO');
  }
  if (invoice.status === 'cancelled') {
    throw new AppError('Invoice already cancelled', 409, 'ALREADY_CANCELLED');
  }

  // Draft path: nothing was issued, soft cancel and we're done.
  if (isInvoiceEditable(invoice)) {
    // A cancelled monthly draft stops collecting items: the next one opens
    // a fresh draft.
    const hasHours = await hasColumnCached('customer_hour_entries', 'invoice_id');
    const cancelled = await db.transaction(async (trx) => {
      const changed = await auditedUpdate(trx, 'invoices', { id, status: invoice.status }, {
        status: 'cancelled', is_monthly_draft: false, updated_at: new Date(),
        ...(invoice.last_send_error || invoice.last_send_failed_at ? { last_send_error: null, last_send_failed_at: null } : {}),
      }, { actor: adminId, source: 'invoice.cancel' });
      if (!changed) return changed;
      // Free any re-billed supplier invoices so the cost isn't stranded (#866 review).
      await releaseRebillsForCancelledInvoice(trx, id, adminId);
      // Hours on a cancelled draft are locked with it; unlink them so they
      // can be edited and billed again.
      await releaseHoursForCancelledDraft(trx, id, adminId, hasHours);
      return changed;
    });
    if (!cancelled) throw new AppError('This invoice changed in the meantime. Reload it.', 409, 'INVOICE_STATUS_CHANGED');
    try {
      await logActivity('invoice_cancelled',
        { invoiceId: id, viaStorno: false },
        invoice.event_id || null, adminActivityActor(adminId));
    } catch (_) { /* non-fatal */ }
    // Still unsent until now: a booking run's review gate for it is answered.
    await require('../workflows').answerGatesForInvoice(id);
    try {
      await require('./stripePayments').expireOpenAttemptsForInvoice(id, 'invoice_cancelled');
    } catch (err) {
      logger.warn('Could not expire open Stripe attempts for cancelled draft', { invoiceId: id, err: err.message });
    }
    return { cancelled: true, stornoId: null };
  }

  // Issued path: Storno required. Commit createStorno in its own
  // transaction so a failed sendStorno doesn't roll back the
  // cancellation; the scheduler picks up an unsent Storno on the
  // next tick.
  const stornoId = await db.transaction(async (trx) => createStorno(id, adminId, trx));
  try {
    await require('./stripePayments').expireOpenAttemptsForInvoice(id, 'invoice_cancelled');
  } catch (err) {
    logger.warn('Could not expire open Stripe attempts for cancelled invoice', { invoiceId: id, err: err.message });
  }
  try { await sendStorno(stornoId, adminId); } catch (err) {
    logger.warn('sendStorno after cancelInvoice failed — scheduler will retry', { stornoId, err: err.message });
  }
  return { cancelled: true, stornoId };
}

/**
 * Admin override — issue the customer's running monthly drafts NOW,
 * bypassing the cadence-day wait. A customer has one open draft per
 * currency and VAT rate (migration 375); every one with items is issued.
 * Mirrors the scheduler's monthly pass: clears is_monthly_draft, sets the
 * issue date + scheduled_send_at to now, and fires sendInvoice inline so
 * the email goes out on the next email-queue tick (~60s) instead of
 * waiting for the next scheduler iteration.
 *
 * Refuses when:
 *   - no draft exists (admin hasn't queued anything yet)
 *   - every draft has zero line items (nothing to send — same as the
 *     scheduler's empty-month skip path); an empty one next to a filled
 *     one is left open
 *   - a draft to issue still lacks its GBP rate (checked before any is
 *     armed, so none goes out half way)
 *
 * Returns { invoiceId, invoiceNumber } of the first issued draft (the
 * route's toast) and `invoices`, every issued one.
 */
async function triggerMonthlyBillNow(customerId, adminId) {
  const drafts = await db('invoices')
    .where({ customer_account_id: customerId, is_monthly_draft: true, status: 'scheduled' })
    .orderBy('id', 'asc');
  if (!drafts.length) {
    throw new AppError('No pending monthly bill for this customer', 409, 'NO_MONTHLY_DRAFT');
  }
  const filled = [];
  for (const draft of drafts) {
    const items = await db('invoice_line_items').where({ invoice_id: draft.id }).limit(1);
    if (items.length) filled.push(draft);
  }
  if (filled.length === 0) {
    throw new AppError('Monthly draft is empty — nothing to bill', 409, 'EMPTY_DRAFT');
  }

  // The drafts are sent at once; without its GBP rate that send is refused
  // and the scheduler leaves it out, so refuse before arming and the admin
  // sees why (the drafts stay drafts, ready once the rate is entered).
  for (const draft of filled) await assertGbpRateEntered(draft);

  const invoices = [];
  for (const draft of filled) {
    // Arm the draft: clear the discriminator, pin issue_date to today
    // with the due date running from it, and set scheduled_send_at to now
    // so the flush pass + sendInvoice path treats it like any other
    // ready-to-send invoice. Logged as a distinct activity so the audit
    // trail shows admin override vs the scheduler's automatic fire.
    const issueDate = new Date().toISOString().slice(0, 10);
    await auditedUpdate(db, 'invoices', { id: draft.id }, {
      is_monthly_draft: false,
      ...(await issuedDraftDates(draft, issueDate)),
      scheduled_send_at: toStoredTimestamp(new Date()),
      updated_at: new Date(),
    }, { actor: adminId, source: 'invoice.monthly.triggerNow' });
    try {
      await logActivity('monthly_bill_triggered_manually',
        { invoiceId: draft.id, customerId, periodEnd: draft.monthly_period_end },
        null, adminActivityActor(adminId));
    } catch (_) { /* non-fatal */ }

    // Inline send so admin gets immediate feedback (PDF stored, status
    // flipped to 'sent', email queued). A failure here doesn't roll
    // back the arming — the scheduler will pick it up on the next tick.
    try {
      await sendInvoice(draft.id, adminId);
    } catch (err) {
      logger.warn('triggerMonthlyBillNow: inline send failed — scheduler will retry',
        { invoiceId: draft.id, err: err.message });
    }
    invoices.push({ invoiceId: draft.id, invoiceNumber: draft.invoice_number, currency: draft.currency });
  }
  return { invoiceId: invoices[0].invoiceId, invoiceNumber: invoices[0].invoiceNumber, invoices };
}
module.exports = {
  sendInvoice,
  createStorno,
  sendStorno,
  reissueInvoice,
  releaseForDelivery,
  cancelInvoice,
  triggerMonthlyBillNow,
  releaseHoursForCancelledDraft,
};
