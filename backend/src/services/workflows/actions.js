/**
 * Workflow action + condition handlers that touch real picpeak data.
 *
 * Registered at load time (index.js requires this module). Kept separate from
 * registry.js (which holds only primitives) so the I/O-coupled handlers don't
 * bloat the pure core.
 *
 * Email routing rule (locked requirement): INTERNAL/admin mail sends
 * immediately; EXTERNAL/customer mail respects the business-hours floor. The
 * action sets queueEmail's `respectBusinessHours` from the recipient class.
 *
 * The create/prepare-document actions (quote/contract/event/gallery/invoice)
 * call the CRM services. A precondition that does not hold (no entity, no
 * recipient) records a `skipped` step with a clear reason rather than failing
 * silently.
 */
const registry = require('./registry');
const { formatBoolean } = require('../../utils/dbCompat');
const { toDateOnly } = require('../../utils/dateOnly');

// --- Conditions ---

// True once the run's invoice entity is settled (paid_at set, status paid, or
// the cumulative paid amount covers the total).
registry.registerCondition('invoice_paid', async (ctx) => {
  if (ctx.run.entity_type !== 'invoice') return false;
  const id = ctx.run.entity_id;
  if (!id) return false;
  const inv = await ctx.db('invoices').where({ id }).first();
  if (!inv) return false;
  if (inv.paid_at) return true;
  if (inv.status === 'paid') return true;
  const paid = Number(inv.paid_amount_minor) || 0;
  const total = Number(inv.total_amount_minor);
  return Number.isFinite(total) && total > 0 && paid >= total;
});

// True when the run's customer is in the configured customer groups (#1443):
// `match: 'any'` (default) in at least one, `'all'` in every one. Membership
// is read here, when the node is evaluated — a delayed node sees the groups as
// they are then, not as they were when the run started. The customer comes
// from `customerAccountId` in the run's vars, which the customer.created,
// quote.*, contract.* and invoice.* triggers set; on any other trigger (the
// gallery and event ones) there is no customer and the condition is false.
// As with a newsletter group rule, a group archived (or deleted) since the
// node was configured contributes nobody — so with `all` it can no longer be
// matched and the condition is false. Read-only, so a dry run evaluates it
// like a real one.
registry.registerCondition('customer_in_group', async (ctx) => {
  const customerId = Number(ctx.vars?.customerAccountId);
  if (!Number.isInteger(customerId) || customerId <= 0) return false;
  const cfg = ctx.node?.config || {};
  const groupIds = [...new Set((Array.isArray(cfg.groupIds) ? cfg.groupIds : [])
    .map(Number).filter((id) => Number.isInteger(id) && id > 0))];
  if (groupIds.length === 0) return false;
  const found = await ctx.db('customer_group_members')
    .join('customer_groups', 'customer_groups.id', 'customer_group_members.group_id')
    .where('customer_groups.is_archived', formatBoolean(false))
    .where('customer_group_members.customer_account_id', customerId)
    .whereIn('customer_group_members.group_id', groupIds)
    .pluck('customer_group_members.group_id');
  const distinct = new Set(found.map(Number)).size;
  return cfg.match === 'all' ? distinct === groupIds.length : distinct > 0;
});

// --- Actions ---

// Queue an email. recipientClass 'admin' (internal) sends immediately;
// anything else (customer/external) respects the business-hours floor.
registry.registerAction('send_email', async (ctx) => {
  const cfg = ctx.node.config || {};
  if (ctx.vars?.__dryRun) return { dryRun: true, would: 'send_email', recipientClass: cfg.recipientClass || cfg.recipient || 'customer', emailType: cfg.emailType || cfg.template };
  const recipientClass = cfg.recipientClass || cfg.recipient || 'customer';
  const isInternal = recipientClass === 'admin' || recipientClass === 'internal';
  let customerEmail = ctx.vars.customerEmail;
  if (!isInternal && !cfg.to && customerEmail) {
    // The run's customer is read as it is now, not as the trigger saw it:
    // a run can wait for days, and the account may since have changed its
    // address, been deactivated or been erased. A trigger that gave no
    // address (a customer it must not mail) still gives none. The run's
    // address is kept while it is still one of the account's own (the
    // billing address an invoice trigger chose, or an active contact's); an
    // address the account no longer has falls back to its primary one.
    const customerId = Number(ctx.vars.customerAccountId);
    if (Number.isInteger(customerId) && customerId > 0) {
      const account = await ctx.db('customer_accounts').where({ id: customerId }).first('email', 'billing_email', 'is_active');
      if (!account || ![true, 1, '1'].includes(account.is_active) || !account.email) {
        return { skipped: true, reason: 'customer account inactive' };
      }
      const norm = (value) => String(value || '').trim().toLowerCase();
      const contactEmails = await ctx.db('customer_contacts')
        .where({ customer_account_id: customerId, is_active: formatBoolean(true) })
        .pluck('email');
      const accountAddresses = new Set([account.email, account.billing_email, ...contactEmails].map(norm).filter(Boolean));
      customerEmail = accountAddresses.has(norm(customerEmail)) ? String(customerEmail).trim() : account.email;
    }
  }
  const to = cfg.to
    || (isInternal ? ctx.vars.adminEmail : customerEmail)
    || ctx.vars.recipientEmail;
  if (!to) return { skipped: true, reason: 'no recipient resolved' };

  const emailProcessor = require('../emailProcessor');
  const eventId = ctx.vars.eventId || null;
  const emailType = cfg.emailType || cfg.template || 'workflow_notification';
  const emailData = { ...(cfg.emailData || {}), ...(ctx.vars.emailData || {}) };
  // Attachments are file paths the mailer reads from disk. Node config and run
  // vars are author- (or test-run-payload-) controlled, so they must never
  // choose a path; actions that attach documents build the list themselves
  // from stored document paths (see escalate_to_collections).
  delete emailData.attachments;

  // INTERNAL/admin = immediate; EXTERNAL/customer = business-hours floor.
  const respectBusinessHours = !isInternal;
  // A workflow test run (engine.testRun, __test) is a test message for usage.
  await emailProcessor.queueEmail(eventId, to, emailType, emailData, { respectBusinessHours, usageEligible: !ctx.vars?.__test });
  return { sent_to: to, recipientClass, respectBusinessHours };
});

// Fire the existing admin payment-check email (the dunning gate). Delegates to
// invoiceService.queuePaymentCheckEmail so the proven escalation +
// Mahngebühr / reminder_level state machine (recordPaymentCheckAction) stays
// the single source of truth — the workflow only decides WHEN it fires. This
// is what makes the built-in dunning flow a faithful replacement for the
// hardcoded ladder (paired with the mutual-exclusion guard in runScheduledTasks).
registry.registerAction('queue_payment_check', async (ctx) => {
  const id = ctx.run.entity_id;
  if (!id) return { skipped: true, reason: 'no invoice entity' };
  if (ctx.vars?.__dryRun) return { dryRun: true, would: 'queue_payment_check', invoiceId: id };
  await require('../invoiceService').queuePaymentCheckEmail(id);
  return { payment_check_queued: id };
});

// After the dunning loop exhausts (e.g. 3 unpaid reminders), consolidate
// everything collections needs into ONE email to the admin: customer data, the
// outstanding total (invoice + late fees − paid) and the invoice PDF attached —
// ready to forward to an Inkasso agency / for Betreibung. Internal mail → sent
// immediately. Does NOT touch the invoice.
registry.registerAction('escalate_to_collections', async (ctx) => {
  const id = ctx.run.entity_id;
  if (!id) return { skipped: true, reason: 'no invoice entity' };
  if (ctx.vars?.__dryRun) return { dryRun: true, would: 'escalate_to_collections', invoiceId: id };
  const { db } = ctx;
  const invoice = await db('invoices').where({ id }).first();
  if (!invoice) return { skipped: true, reason: 'invoice not found' };
  const customer = invoice.customer_account_id
    ? await db('customer_accounts').where({ id: invoice.customer_account_id }).first()
    : null;
  const profile = await db('business_profile').where({ id: 1 }).first();
  const adminEmail = ctx.vars?.adminEmail || profile?.email || null;
  if (!adminEmail) return { skipped: true, reason: 'no admin email' };

  const currency = invoice.currency || 'CHF';
  const fmt = (m) => `${currency} ${(Number(m || 0) / 100).toFixed(2)}`;
  const total = Number(invoice.total_amount_minor || 0);
  const fee = Number(invoice.late_fee_amount_minor || 0);
  const paid = Number(invoice.paid_amount_minor || 0);
  const outstanding = Math.max(0, total + fee - paid);
  const address = [customer?.address, customer?.postal_code, customer?.city, customer?.country_name]
    .filter(Boolean).join(', ');

  const attachments = [];
  try {
    const invoicePdf = require('../../utils/storedDocumentPdf').invoicePdfFile(invoice.pdf_path);
    if (invoicePdf) {
      attachments.push({ filename: `${invoice.invoice_number}.pdf`, contentPath: invoicePdf, contentType: 'application/pdf' });
    }
  } catch (_) { /* attachment is best-effort */ }

  await require('../emailProcessor').queueEmail(invoice.event_id || null, adminEmail, 'invoice_collections_handoff', {
    invoice_number: invoice.invoice_number,
    customer_name: customer?.display_name || customer?.email || '—',
    customer_email: customer?.email || '',
    customer_address: address,
    event_name: invoice.event_name || '',
    original_amount: fmt(total),
    late_fee_amount: fee ? fmt(fee) : '',
    paid_amount: fmt(paid),
    outstanding_amount: fmt(outstanding),
    due_date: toDateOnly(invoice.due_date) || '',
    reminder_level: invoice.reminder_level || 0,
    attachments,
  }, { respectBusinessHours: false, usageEligible: !ctx.vars?.__test }); // internal/admin → immediate

  return { collections_handoff_to: adminEmail, outstanding };
});

// --- Gallery / pre-event notification actions (cutover) ---
//
// These DELEGATE to the existing service send functions, so the engine path is
// byte-identical to the legacy hourly checker/pass it replaces (same templates,
// recipients, variables, dedup). The legacy path stands down when the matching
// built-in flow is enabled (isBuiltinFlowActive guard), so exactly one email
// goes out.

// Send the gallery expiration-warning email for the run's event entity.
registry.registerAction('notify_gallery_expiring', async (ctx) => {
  const id = ctx.run.entity_id;
  if (!id) return { skipped: true, reason: 'no event entity' };
  if (ctx.vars?.__dryRun) return { dryRun: true, would: 'notify_gallery_expiring', eventId: id };
  const event = await ctx.db('events').where({ id }).first();
  if (!event) return { skipped: true, reason: 'event not found' };
  await require('../expirationChecker').queueExpirationWarning(event);
  return { warning_queued: id };
});

// Send the gallery_expired email(s) for the run's event entity.
registry.registerAction('notify_gallery_expired', async (ctx) => {
  const id = ctx.run.entity_id;
  if (!id) return { skipped: true, reason: 'no event entity' };
  if (ctx.vars?.__dryRun) return { dryRun: true, would: 'notify_gallery_expired', eventId: id };
  const event = await ctx.db('events').where({ id }).first();
  if (!event) return { skipped: true, reason: 'event not found' };
  await require('../expirationChecker').sendGalleryExpiredEmails(event);
  return { expired_email_queued: id };
});

// Send the pre-event customer reminder for the run's event entity. Delegates to
// eventReminderService so per-event overrides + sent_at idempotency are honoured.
registry.registerAction('notify_pre_event', async (ctx) => {
  const id = ctx.run.entity_id;
  if (!id) return { skipped: true, reason: 'no event entity' };
  // The template GROUP is chosen on THIS block (config.templateGroup, e.g.
  // 'event_reminder'); the exact template is still auto-picked by event type
  // within that group. Blank → the default group.
  const templateGroup = ctx.node.config?.templateGroup || null;
  if (ctx.vars?.__dryRun) return { dryRun: true, would: 'notify_pre_event', eventId: id, templateGroup };
  const res = await require('../eventReminderService').sendReminderForEvent(id, { templateGroup });
  return res;
});

// Send a WhatsApp template message to the run's customer (migration 394).
// config.messageType picks the template slot (whatsappTemplates
// WORKFLOW_MESSAGE_TYPES: event_reminder, custom_1..3), each configured in
// Settings → WhatsApp. The customer is the run's customerAccountId, else the
// run's customer entity, else the customer account(s) of the run's event
// (the same people its email reminder reaches). Each one needs the WhatsApp
// opt-in and a phone; a kind without an enabled template is never queued.
// Anything that stops the send records a skipped step with the reason.
registry.registerAction('send_whatsapp', async (ctx) => {
  const { WORKFLOW_MESSAGE_TYPES } = require('../whatsappTemplates');
  const messageType = ctx.node.config?.messageType;
  if (!WORKFLOW_MESSAGE_TYPES.includes(messageType)) {
    return { skipped: true, reason: 'no WhatsApp template slot selected' };
  }
  if (ctx.vars?.__dryRun) return { dryRun: true, would: 'send_whatsapp', messageType };

  const whatsappMessaging = require('../whatsappMessaging');
  const status = await whatsappMessaging.channelStatus(messageType);
  if (!status.ready) return { skipped: true, reason: status.reason };

  const eventId = Number(ctx.vars?.eventId) > 0 ? Number(ctx.vars.eventId)
    : (ctx.run.entity_type === 'event' && ctx.run.entity_id ? Number(ctx.run.entity_id) : null);
  const event = eventId ? await ctx.db('events').where({ id: eventId }).first() : null;

  const customerId = Number(ctx.vars?.customerAccountId) > 0 ? Number(ctx.vars.customerAccountId)
    : (ctx.run.entity_type === 'customer' && ctx.run.entity_id ? Number(ctx.run.entity_id) : null);
  let customers;
  if (customerId) {
    const account = await ctx.db('customer_accounts').where({ id: customerId }).first();
    customers = account ? [account] : [];
  } else if (event) {
    customers = await whatsappMessaging.eventCustomers(event);
  } else {
    customers = [];
  }
  if (customers.length === 0) return { skipped: true, reason: 'no customer for this run' };

  let queued = 0;
  const reasons = [];
  for (const customer of customers) {
    const data = await whatsappMessaging.eventMessageData(event, customer);
    const res = await whatsappMessaging.queueForCustomer({
      customer, messageType, eventId: event ? event.id : null, data, channelChecked: true,
    });
    if (res.queued) queued += 1;
    else reasons.push(res.reason);
  }
  if (queued === 0) return { skipped: true, reason: [...new Set(reasons)].join('; ') };
  return { whatsapp_queued: queued, messageType };
});

// Call a webhook (the `webhook` node type + the "Call a webhook" action both
// resolve here). The flow author picks a CONFIGURED webhook subscription
// (config.webhookId, managed in Settings → Webhooks); this enqueues a real
// delivery for it, so it rides the same worker pipeline as every other webhook:
// per-delivery SSRF re-validation (validateExternalUrl / GHSA-wmjx-pc37-272r),
// HMAC signing with the subscription's secret, retries/backoff, and the audit
// log — all inherited, nothing reimplemented. Best-effort: an unset / missing /
// inactive webhook records an observable skipped step.
registry.registerAction('webhook', async (ctx) => {
  const webhookId = ctx.node.config?.webhookId ? Number(ctx.node.config.webhookId) : null;
  if (!webhookId) return { skipped: true, reason: 'no webhook selected (pick one in Settings → Webhooks)' };
  if (ctx.vars?.__dryRun) return { dryRun: true, would: 'webhook', webhookId };

  const eventType = `workflow.${ctx.run.trigger_event || 'webhook'}`;
  const res = await require('../webhookService').enqueueForWebhook(webhookId, eventType, {
    workflow: { id: ctx.run.workflow_id, version: ctx.run.version },
    run: {
      id: ctx.run.id,
      trigger_event: ctx.run.trigger_event,
      entity_type: ctx.run.entity_type,
      entity_id: ctx.run.entity_id,
    },
    vars: ctx.vars || {},
  });
  return res.enqueued
    ? { webhook_enqueued: res.webhookId, deliveryId: res.deliveryId }
    : { skipped: true, reason: res.reason };
});

// --- Booking document actions (draft-seam cutover) ---
//
// The booking flows trigger on quote.accepted, so the run entity is the QUOTE.
// prepare_* create DRAFT documents (idempotent, reusing the proven converters)
// and stash the created ids in the run context; send_document then dispatches
// the matching draft. Flows run system-side, so the actor is resolved from the
// scoped execution principal (legacy fallback never chooses a first admin).

// The step output for a quote of a monthly- or manual-billing customer: its
// amounts are on the customer's running bill, never sent on their own.
const ACCUMULATED_NOTE = 'amounts accumulated on the customer\'s running monthly/manual bill; '
  + 'it is sent on the billing cycle day or with "Trigger invoice now", not by this flow';

async function resolveActor(ctx) {
  const principal = require('../../database/crmAccess').currentCrmActor();
  if (principal) return principal.id;
  try {
    if (ctx.run.entity_type === 'quote' && ctx.run.entity_id) {
      const q = await ctx.db('quotes').where({ id: ctx.run.entity_id }).first('created_by_admin_id');
      if (q?.created_by_admin_id) return q.created_by_admin_id;
    }
    const wf = await ctx.db('workflows').where({ id: ctx.run.workflow_id }).first('created_by');
    if (wf?.created_by) return wf.created_by;
    return null;
  } catch (_) { return null; }
}

// Prepare a DRAFT contract from the accepted quote (idempotent via the quote's
// converted_contract_id back-pointer).
registry.registerAction('prepare_contract', async (ctx) => {
  const quoteId = ctx.run.entity_id;
  if (ctx.run.entity_type !== 'quote' || !quoteId) return { skipped: true, reason: 'prepare_contract needs a quote entity' };
  if (ctx.vars?.__dryRun) return { dryRun: true, would: 'prepare_contract', quoteId };
  const adminId = await resolveActor(ctx);
  const res = await require('../contractService').createFromQuote(quoteId, adminId);
  ctx.vars.preparedContractId = res.contractId;
  return { contract_prepared: res.contractId, alreadyConverted: !!res.alreadyConverted };
});

// Create a DRAFT event/gallery from the accepted quote. convertToEvent creates
// the event as is_draft=true AND (unless skipInvoices) schedules its invoices —
// on HOLD here so they wait for the review gate + send_document. The created
// invoice ids are stashed so the flow's downstream prepare_invoice ADOPTS them
// (instead of double-creating, which would also throw ALREADY_CONVERTED_TO_EVENT).
// Shared by prepare_event, prepare_gallery (alias — a gallery IS an event in
// picpeak), and reserve_date (skipInvoices: a pure date hold, no money docs).
async function doPrepareEvent(ctx, label, { skipInvoices = false } = {}) {
  const quoteId = ctx.run.entity_id;
  if (ctx.run.entity_type !== 'quote' || !quoteId) return { skipped: true, reason: `${label} needs a quote entity` };
  if (ctx.vars?.__dryRun) return { dryRun: true, would: label, quoteId };
  if (ctx.vars.preparedEventId) {
    return { already: true, eventId: ctx.vars.preparedEventId, invoiceIds: ctx.vars.preparedInvoiceIds || [] };
  }
  const adminId = await resolveActor(ctx);
  const res = await require('../quoteService').convertToEvent(quoteId, adminId, { hold: true, skipInvoices });
  ctx.vars.preparedEventId = res.eventId;
  // The flow's prepare_invoice short-circuits on a populated preparedInvoiceIds,
  // so the event's held invoices flow straight through to send_document.
  ctx.vars.preparedInvoiceIds = res.invoiceIds || [];
  return { event_prepared: res.eventId, invoiceIds: ctx.vars.preparedInvoiceIds, alreadyConverted: !!res.alreadyConverted };
}

registry.registerAction('prepare_event', (ctx) => doPrepareEvent(ctx, 'prepare_event'));
// A gallery IS an event in picpeak — same draft-seam behaviour.
registry.registerAction('prepare_gallery', (ctx) => doPrepareEvent(ctx, 'prepare_gallery'));
// Reserve the date only: create the draft event as a pure calendar hold with NO
// invoices. A flow can invoice later (or never).
registry.registerAction('reserve_date', (ctx) => doPrepareEvent(ctx, 'reserve_date', { skipInvoices: true }));

// Create a DRAFT quote. From a quote entity (e.g. quote.declined → re-quote) it
// duplicates that quote; from a customer entity (customer.created) it opens a
// blank draft quote for them. Idempotent via ctx.vars.preparedQuoteId.
registry.registerAction('prepare_quote', async (ctx) => {
  if (ctx.vars?.__dryRun) return { dryRun: true, would: 'prepare_quote', entity: ctx.run.entity_type };
  if (ctx.vars.preparedQuoteId) return { already: true, quoteId: ctx.vars.preparedQuoteId };
  const adminId = await resolveActor(ctx);
  const quoteService = require('../quoteService');
  let quoteId;
  if (ctx.run.entity_type === 'quote' && ctx.run.entity_id) {
    quoteId = await quoteService.duplicateQuote(ctx.run.entity_id, adminId);
  } else if (ctx.run.entity_type === 'customer' && ctx.run.entity_id) {
    quoteId = await quoteService.createQuote({ customerAccountId: ctx.run.entity_id }, adminId);
  } else {
    return { skipped: true, reason: 'prepare_quote needs a quote or customer entity' };
  }
  ctx.vars.preparedQuoteId = quoteId;
  return { quote_prepared: quoteId };
});

// Prepare DRAFT invoice(s) from the accepted quote — created on HOLD (no
// scheduled_send_at) so the scheduler won't auto-send before the review gate.
// When prepare_event already ran in this flow, the event's held invoices are
// already in ctx.vars.preparedInvoiceIds and this adopts them (no double-create).
registry.registerAction('prepare_invoice', async (ctx) => {
  const quoteId = ctx.run.entity_id;
  if (ctx.run.entity_type !== 'quote' || !quoteId) return { skipped: true, reason: 'prepare_invoice needs a quote entity' };
  if (ctx.vars?.__dryRun) return { dryRun: true, would: 'prepare_invoice', quoteId };
  if (Array.isArray(ctx.vars.preparedInvoiceIds) && ctx.vars.preparedInvoiceIds.length) {
    return { already: true, invoiceIds: ctx.vars.preparedInvoiceIds };
  }
  const adminId = await resolveActor(ctx);
  const { accumulatedDraftIds } = require('../invoice/drafts');
  let invoiceIds;
  let accumulated = false;
  try {
    const res = await require('../quoteService').convertToInvoiceOnly(quoteId, adminId, { draft: true });
    invoiceIds = res.invoiceIds || [];
    accumulated = res.accumulated === true;
  } catch (err) {
    // Crash-recovery re-run: the quote may already be 'converted' (convert
    // throws). Recover the drafts by the quote's deal_uuid so we don't lose
    // them, or the running bill the quote was accumulated into.
    invoiceIds = await accumulatedDraftIds(ctx.db, { quoteId });
    accumulated = invoiceIds.length > 0;
    if (!accumulated) {
      const quote = await ctx.db('quotes').where({ id: quoteId }).first('deal_uuid');
      invoiceIds = quote?.deal_uuid
        ? (await ctx.db('invoices').where({ deal_uuid: quote.deal_uuid }).select('id')).map((r) => r.id)
        : [];
    }
    if (!invoiceIds.length) throw err;
  }
  ctx.vars.preparedInvoiceIds = invoiceIds;
  if (accumulated) {
    // A monthly- or manual-billing customer: the amounts went onto the
    // customer's running bill, which goes out on its cycle day or through
    // "Trigger invoice now". send_document skips it (accumulatedInvoiceIds).
    ctx.vars.accumulatedInvoiceIds = invoiceIds;
    return { invoice_prepared: invoiceIds, accumulated: true, note: ACCUMULATED_NOTE };
  }
  return { invoice_prepared: invoiceIds };
});

// Prepare DRAFT invoice(s) from a COMPLETED contract (#1446) — the post-sign
// step of the built-in "Contract completed" flow, which puts an admin
// approval gate in front of it. Refuses anything but a fully signed contract
// (convertToInvoiceOnly does), creates the invoices on hold, and adopts the
// ones an earlier run made instead of making them twice. A failure is on the
// run AND on the contract (recordFollowUpFailure), where the admin looks.
/** Link a quote-backed contract's unlinked invoices to it; returns how many.
 * (A running bill's lineage row takes the contract with the append itself.) */
async function linkQuoteInvoices(db, contractId) {
  const contract = await db('contracts').where({ id: contractId }).first('source_quote_id');
  if (!contract || !contract.source_quote_id) return 0;
  const quote = await db('quotes').where({ id: contract.source_quote_id }).first('converted_contract_id');
  // Only a quote this contract was made from: its invoices came through it.
  if (!quote || Number(quote.converted_contract_id) !== Number(contractId)) return 0;
  const { auditedUpdate } = require('../accountingHistory');
  return auditedUpdate(db, 'invoices',
    (q) => q.where({ source_quote_id: contract.source_quote_id }).whereNull('source_contract_id'),
    { source_contract_id: contractId },
    { actor: null, source: 'contract.convert.invoices' });
}

/** The invoices a contract was converted into: its own, and the running
 * bill its quote was accumulated into (accumulated: true). */
async function contractInvoices(db, contractId) {
  const accumulated = await require('../invoice/drafts').accumulatedDraftIds(db, { contractId });
  const own = (await db('invoices').where({ source_contract_id: contractId }).select('id')).map((r) => r.id);
  return { ids: [...own, ...accumulated.filter((id) => !own.includes(id))], accumulated };
}

registry.registerAction('prepare_contract_invoice', async (ctx) => {
  const contractId = ctx.run.entity_id;
  if (ctx.run.entity_type !== 'contract' || !contractId) {
    return { skipped: true, reason: 'prepare_contract_invoice needs a contract entity' };
  }
  if (ctx.vars?.__dryRun) return { dryRun: true, would: 'prepare_contract_invoice', contractId };
  if (Array.isArray(ctx.vars.preparedInvoiceIds) && ctx.vars.preparedInvoiceIds.length) {
    return { already: true, invoiceIds: ctx.vars.preparedInvoiceIds };
  }
  // Done now: a failure an earlier run recorded is no longer outstanding.
  const cleared = () => require('../contract/signingV2')
    .clearFollowUpFailure(contractId, { steps: ['prepare_contract_invoice'] });
  const existing = await contractInvoices(ctx.db, contractId);
  if (existing.ids.length) {
    ctx.vars.preparedInvoiceIds = existing.ids;
    if (existing.accumulated.length) ctx.vars.accumulatedInvoiceIds = existing.accumulated;
    await cleared();
    return { already: true, invoiceIds: ctx.vars.preparedInvoiceIds };
  }
  try {
    const adminId = await resolveActor(ctx);
    await require('../contract/conversions').convertToInvoiceOnly(contractId, adminId, { draft: true });
  } catch (err) {
    // Crash-recovery re-run: a quote-backed conversion commits the invoices
    // (and marks the quote converted) before it links them to the contract.
    // Link the ones this contract's quote produced, rather than failing on
    // the converted quote for ever.
    if (!(await linkQuoteInvoices(ctx.db, contractId))) {
      await require('../contract/signingV2').recordFollowUpFailure(contractId, 'prepare_contract_invoice', err);
      throw err;
    }
  }
  const created = await contractInvoices(ctx.db, contractId);
  ctx.vars.preparedInvoiceIds = created.ids;
  await cleared();
  if (created.accumulated.length) {
    ctx.vars.accumulatedInvoiceIds = created.accumulated;
    return { invoice_prepared: created.ids, accumulated: true, note: ACCUMULATED_NOTE };
  }
  return { invoice_prepared: ctx.vars.preparedInvoiceIds };
});

// Send a prepared draft document (config.document = 'invoice' | 'contract').
registry.registerAction('send_document', async (ctx) => {
  const doc = ctx.node.config?.document || 'invoice';
  if (ctx.vars?.__dryRun) return { dryRun: true, would: 'send_document', document: doc };
  const adminId = await resolveActor(ctx);

  if (doc === 'invoice') {
    const ids = ctx.vars.preparedInvoiceIds || [];
    if (!ids.length) return { skipped: true, reason: 'no prepared invoice to send' };
    const invoiceService = require('../invoiceService');
    // Only invoices still unsent go out. One the admin already sent, paid or
    // cancelled by hand is reported, never mailed a second time (and
    // sendInvoice itself refuses an automatic re-send).
    // The running monthly / manual bill a quote was accumulated into is not
    // sent here: it goes out on its cycle day or through "Trigger invoice
    // now" (sendInvoice refuses it as MONTHLY_DRAFT_NOT_SENDABLE). Reported
    // as `accumulated`, not a failure.
    const accumulated = new Set((ctx.vars.accumulatedInvoiceIds || []).map(Number));
    const entity = ctx.run?.entity_type === 'contract' ? { contractId: ctx.run.entity_id }
      : ctx.run?.entity_type === 'quote' ? { quoteId: ctx.run.entity_id } : null;
    if (entity && entity[Object.keys(entity)[0]]) {
      for (const id of await require('../invoice/drafts').accumulatedDraftIds(ctx.db, entity)) accumulated.add(id);
    }
    let sent = 0;
    const alreadySent = [];
    const skippedAccumulated = [];
    for (const id of ids) {
      if (accumulated.has(Number(id))) { skippedAccumulated.push(Number(id)); continue; }
      const row = await ctx.db('invoices').where({ id }).first('status');
      if (!row || row.status !== 'scheduled') { alreadySent.push(id); continue; }
      const res = await invoiceService.sendInvoice(id, adminId);
      if (res && res.sent) sent += 1; else alreadySent.push(id);
    }
    const extra = {
      ...(alreadySent.length ? { already_sent: alreadySent } : {}),
      ...(skippedAccumulated.length ? { accumulated: skippedAccumulated } : {}),
    };
    if (!sent) {
      if (skippedAccumulated.length && !alreadySent.length) {
        return { skipped: true, reason: ACCUMULATED_NOTE, ...extra };
      }
      return { skipped: true, reason: 'invoice already sent, paid or cancelled', ...extra };
    }
    return { invoices_sent: sent, ...extra };
  }
  if (doc === 'contract') {
    const cid = ctx.vars.preparedContractId;
    if (!cid) return { skipped: true, reason: 'no prepared contract to send' };
    // Sent by hand already: report it instead of failing the run on the 409.
    const contract = await ctx.db('contracts').where({ id: cid }).first('status');
    if (contract && !['draft', 'awaiting_data'].includes(contract.status)) {
      return { skipped: true, reason: 'contract already sent', status: contract.status };
    }
    const sent = await require('../contractService').sendContract(cid, adminId);
    // Sent, but the invitation failed: recorded on the contract, retried by
    // the hourly sweep. The run log says so rather than failing the step.
    return sent && sent.invitationFailed ? { contract_sent: cid, invitation_failed: true } : { contract_sent: cid };
  }
  return { skipped: true, reason: `send_document for '${doc}' not implemented yet` };
});

module.exports = {};
