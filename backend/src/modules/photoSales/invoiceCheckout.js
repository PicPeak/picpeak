'use strict';

/**
 * Photo sales by bank transfer, against a native CRM invoice.
 *
 * Only a CRM customer assigned to the gallery, signed in through the
 * customer portal, can order on invoice; an invoice needs a billable
 * customer record. The order waits for the photographer
 * (`awaiting_confirmation`). Confirming creates one invoice for the
 * order and sends it (`awaiting_payment`): the invoice number is only
 * claimed then, so an order the photographer declines leaves no gap in
 * the numbering. Once the invoice is fully paid (invoice/payments.js
 * calls onInvoicePaid), the photos are released exactly like a card
 * purchase: photo_purchases rows and the purchase access email.
 *
 * A zero-total order (the gallery promo covers it) needs no invoice: the
 * confirmation releases it directly.
 */

const { db, logActivity } = require('../../database/db');
const { getAppSetting } = require('../../utils/appSettings');
const { AppError, ConflictError, NotFoundError } = require('../../utils/errors');
const { isTrue } = require('../../utils/galleryLifecycle');
const { vatMinorFor, roundsVatDown, isUkBusiness } = require('../../utils/vatAmount');
const logger = require('../../utils/logger');
const { lock: lockPaymentSettings, revision } = require('./paymentSettings');
const { isGalleryOnSale, sellablePhotos } = require('./sellable');
const { purchaseExpiry, purchaseRows, sendPurchaseEmail } = require('./fulfilment');

const SETTINGS_KEY = 'payments_invoice_checkout';
const PROVIDER = 'invoice';
/** Invoice orders the photographer or the buyer still has to act on. */
const INVOICE_OPEN = ['awaiting_confirmation', 'awaiting_payment'];
/** Open orders one customer may hold per gallery. */
const MAX_OPEN_PER_CUSTOMER = 10;

function checkoutError(message, status, code) {
  return Object.assign(new Error(message), { statusCode: status, code });
}

// ---------------------------------------------------------------------------
// Settings
// ---------------------------------------------------------------------------

/**
 * The bank-transfer switch and the output VAT code its invoices use. A null
 * code is an explicit "no VAT" (small business); a code that no longer
 * exists, or was switched off, makes the provider unavailable rather than
 * silently billing without VAT.
 */
async function invoiceSettings(conn = db) {
  const stored = await getAppSetting(SETTINGS_KEY, null, conn);
  const enabled = stored?.enabled === true;
  const vatCode = typeof stored?.vat_code === 'string' && stored.vat_code ? stored.vat_code : null;
  let vatRate = 0;
  let vatReady = true;
  if (vatCode) {
    const row = await conn('vat_codes').where({ code: vatCode, direction: 'output' }).first('rate', 'active');
    vatReady = !!row && row.active !== false && row.active !== 0;
    vatRate = row ? Number(row.rate) || 0 : 0;
  }
  // A bank-transfer invoice without bank details tells the customer nothing
  // about where to pay: an account (any; the invoice picks the EUR one first)
  // is required.
  const bankAccount = await conn('business_bank_accounts').where({ business_profile_id: 1 }).first('id');
  // Billing switched off leaves the photographer no way to send, manage or
  // record payment for the invoice.
  const flag = await conn('feature_flags').where({ key: 'bills' }).first('value');
  // As adminInvoices' requireBillsFlag reads it: no row is off.
  const billsEnabled = !!flag && isTrue(flag.value);
  return {
    enabled, vat_code: vatCode, vat_rate: vatRate,
    vat_ready: vatReady, bank_account_ready: !!bankAccount, bills_enabled: billsEnabled,
    ready: enabled && vatReady && !!bankAccount && billsEnabled,
    revision: revision(stored),
  };
}

async function saveInvoiceSettings({ revision: expected, enabled, vatCode }) {
  if (typeof enabled !== 'boolean' || (vatCode !== null && (typeof vatCode !== 'string' || !vatCode || vatCode.length > 16))) {
    throw new AppError('Invalid bank-transfer settings.', 400);
  }
  await db.transaction(async (trx) => {
    await lockPaymentSettings(trx);
    const stored = await getAppSetting(SETTINGS_KEY, null, trx);
    if (expected !== revision(stored)) throw new AppError('Payment settings changed. Reload before saving.', 409);
    if (vatCode) {
      const row = await trx('vat_codes').where({ code: vatCode, direction: 'output' }).first('active');
      if (!row || row.active === false || row.active === 0) throw new AppError('Choose an active output VAT code.', 400);
    }
    const value = JSON.stringify({ enabled, vat_code: vatCode });
    await trx('app_settings').insert({ setting_key: SETTINGS_KEY, setting_type: 'payments', setting_value: value })
      .onConflict('setting_key').merge({ setting_value: value, updated_at: new Date().toISOString() });
  });
}

/** The output VAT codes an admin can choose for bank-transfer invoices. */
function outputVatCodes() {
  return db('vat_codes').where({ direction: 'output' }).orderBy('display_order', 'asc')
    .select('code', 'name', 'rate', 'active')
    .then((rows) => rows.filter((r) => r.active !== false && r.active !== 0)
      .map((r) => ({ code: r.code, name: r.name, rate: Number(r.rate) })));
}

// ---------------------------------------------------------------------------
// Buyer
// ---------------------------------------------------------------------------

/**
 * The customer ordering on invoice: assigned to this gallery, active, with
 * an email and bills enabled. Throws a CHECKOUT_* error the gallery route
 * forwards to the browser.
 */
async function invoiceBuyer(conn, gallery, customerId) {
  const settings = await invoiceSettings(conn);
  if (!settings.ready) throw checkoutError('Payment by bank transfer is not available.', 503, 'CHECKOUT_UNAVAILABLE');
  const refused = () => checkoutError('Open this gallery through your customer account to pay by bank transfer.', 403, 'CHECKOUT_INVOICE_CUSTOMER_REQUIRED');
  if (!Number.isSafeInteger(customerId) || customerId <= 0) throw refused();
  const assigned = await conn('event_customer_assignments').where({ event_id: gallery.id, customer_account_id: customerId }).first('event_id');
  const customer = assigned && await conn('customer_accounts').where({ id: customerId }).first();
  if (!customer || !isTrue(customer.is_active) || !customer.email) throw refused();
  try { require('../../services/invoice/helpers').ensureCustomerCanBill(customer); }
  catch { throw refused(); }
  return { customer, settings };
}

/** Whether this viewer may choose bank transfer in the gallery cart. */
async function invoiceAvailableFor(gallery, customerId) {
  if (!customerId || !isGalleryOnSale(gallery)) return false;
  try { await invoiceBuyer(db, gallery, customerId); return true; }
  catch { return false; }
}

/**
 * Refuse a customer who already has too many orders waiting in this gallery,
 * or a photo that is already in one of them (it would be invoiced twice).
 */
async function assertOpenOrderCap(trx, galleryId, customerId, photoIds = []) {
  const open = await trx('photo_purchase_orders')
    .where({ gallery_id: galleryId, customer_account_id: customerId, payment_provider: PROVIDER })
    .whereIn('status', INVOICE_OPEN).select('checkout_quote');
  if (open.length >= MAX_OPEN_PER_CUSTOMER) {
    throw checkoutError('You have several orders waiting for your photographer. Please wait until they are invoiced or paid.', 409, 'CHECKOUT_INVOICE_LIMIT');
  }
  const ordered = new Set(open.flatMap((row) => quoteOf(row).lines.map((line) => Number(line.photoId))));
  if (photoIds.some((id) => ordered.has(Number(id)))) {
    throw checkoutError('Some of these photos are already in an order waiting for your photographer.', 409, 'CHECKOUT_INVOICE_DUPLICATE');
  }
}

// ---------------------------------------------------------------------------
// Invoice lines
// ---------------------------------------------------------------------------

/**
 * The net total whose invoice total (net + VAT, rounded as the invoice
 * rounds) comes closest to the agreed gross price without exceeding it.
 * Photo prices are gross, invoices are net plus VAT: with VAT rounded per
 * invoice not every gross cent amount is reachable, and the buyer is then
 * billed one cent less rather than more.
 */
function netForGross(grossMinor, vatRate, { roundDown = false } = {}) {
  if (!vatRate) return grossMinor;
  const guess = Math.round(grossMinor * 100 / (100 + vatRate));
  let best = null;
  for (let net = Math.max(0, guess - 3); net <= guess + 3; net++) {
    const total = net + vatMinorFor(net, vatRate, { roundDown });
    if (total <= grossMinor && (best === null || total > best.total)) best = { net, total };
  }
  return best ? best.net : Math.max(0, guess - 1);
}

/**
 * One invoice line per photo. Net prices are the quote's gross prices
 * scaled to the net total, the remainder spread a cent at a time, so the
 * lines add up to exactly that net total.
 */
function invoiceLines(quote, vatRate, { roundDown = false } = {}) {
  const gross = quote.lines.reduce((sum, line) => sum + line.amountCents, 0);
  const net = netForGross(gross, vatRate, { roundDown });
  const shares = quote.lines.map((line) => (gross ? Math.floor(line.amountCents * net / gross) : 0));
  let rest = net - shares.reduce((sum, value) => sum + value, 0);
  for (let i = 0; rest > 0 && i < shares.length; i++) {
    if (quote.lines[i].amountCents > 0) { shares[i] += 1; rest -= 1; }
  }
  const de = quote.locale === 'de';
  const promo = de ? 'Galerie-Rabatt angewendet' : 'Gallery promo applied';
  const digital = de ? 'Digitale Datei in voller Qualität, ohne Wasserzeichen' : 'Digital file in full quality, without watermark';
  return quote.lines.map((line, index) => ({
    position: index + 1,
    quantity: 1,
    description: line.name,
    unit_price_minor: shares[index],
    discount_percent: 0,
    line_kind: 'item',
    details_text: line.originalAmountCents > line.amountCents ? `${digital}. ${promo}.` : `${digital}.`,
  }));
}

// ---------------------------------------------------------------------------
// The order's invoice
// ---------------------------------------------------------------------------

/**
 * Invoices are CRM records: a public request has no CRM context and an admin
 * sees only the invoices their role allows. Reading the order's own invoice
 * to decide on the order is not that admin's billing view, so it is trusted.
 */
function trustedInvoices(reason, work) {
  return require('../../database/crmAccess').withTrustedCrmAccess(reason, work);
}

/**
 * The invoice that currently bills an order: a Storno and reissue moves it to
 * the replacement (as print orders follow it). A cancelled invoice without a
 * live replacement is returned as it is.
 */
async function liveInvoice(conn, invoiceId) {
  return trustedInvoices('photo order invoice', () => liveInvoiceOf(conn, invoiceId));
}

/**
 * The invoice that bills an order among the original and every reissue
 * descending from it (a cancelled invoice can be reissued again, so they
 * branch): a paid one first, else one still open, else the original.
 */
async function liveInvoiceOf(conn, invoiceId) {
  const root = await conn('invoices').where({ id: invoiceId }).first();
  if (!root) return null;
  const tree = [root];
  let parents = [root.id];
  const seen = new Set(parents.map(Number));
  while (parents.length && seen.size < 200) {
    const children = (await conn('invoices').whereIn('replaces_invoice_id', parents)).filter((i) => !seen.has(Number(i.id)));
    children.forEach((i) => seen.add(Number(i.id)));
    tree.push(...children);
    parents = children.map((i) => i.id);
  }
  return tree.find((i) => i.status === 'paid') || tree.find((i) => i.status !== 'cancelled') || root;
}

/** The bank-transfer order an invoice (or a reissue of its invoice) bills. */
async function orderForInvoice(invoiceId) {
  return trustedInvoices('photo order invoice', async () => {
    let id = invoiceId;
    const seen = new Set();
    while (id && !seen.has(id) && seen.size < 50) {
      seen.add(id);
      const order = await db('photo_purchase_orders').where({ invoice_id: id, payment_provider: PROVIDER }).first();
      if (order) return order;
      id = (await db('invoices').where({ id }).first('replaces_invoice_id'))?.replaces_invoice_id || null;
    }
    return null;
  });
}

/** Whether the photographer recorded the invoice as settled (Skonto included). */
function settled(invoice) {
  return invoice?.status === 'paid';
}

// ---------------------------------------------------------------------------
// Photographer actions
// ---------------------------------------------------------------------------

function quoteOf(order) { return JSON.parse(order.checkout_quote); }

async function lockedOrder(trx, where) {
  const query = trx('photo_purchase_orders').where(where);
  if (trx.client.config.client === 'pg') query.forUpdate();
  return query.first();
}

async function lockedEvent(trx, id) {
  const query = trx('events').where({ id: id || -1 });
  if (trx.client.config.client === 'pg') query.forUpdate();
  return query.first();
}

async function findOrder(eventId, orderId) {
  const order = await db('photo_purchase_orders')
    .where({ gallery_id: eventId, order_id: String(orderId), payment_provider: PROVIDER }).first();
  if (!order) throw new NotFoundError('Order');
  return order;
}

function adminActor(admin) {
  return { type: 'admin', id: admin.id, name: admin.username };
}

async function compatibleProject(conn, projectId, customerId) {
  if (!projectId) return null;
  const project = await conn('projects').where({ id: projectId }).first('customer_account_id');
  return project && (project.customer_account_id == null || Number(project.customer_account_id) === Number(customerId)) ? projectId : null;
}

/** Refuse removing a gallery that open bank-transfer orders still need. */
async function assertNoOpenOrders(eventId, conn = db) {
  if (await conn('photo_purchase_orders').where({ gallery_id: eventId, payment_provider: PROVIDER }).whereIn('status', INVOICE_OPEN).first('id')) {
    throw Object.assign(new ConflictError('Decline or settle the open bank-transfer photo orders of this gallery before deleting it'), { code: 'PHOTO_ORDERS_OPEN' });
  }
}

/**
 * Confirm an order: create and send its invoice. A zero-total order is
 * released at once instead. Idempotent for an order already invoiced.
 */
async function confirmOrder(eventId, orderId, admin) {
  const order = await findOrder(eventId, orderId);
  if (order.status === 'awaiting_payment' || order.status === 'completed') return order;
  if (order.status !== 'awaiting_confirmation') throw new ConflictError('This order can no longer be confirmed.');
  const quote = quoteOf(order);
  if (quote.totalCents === 0) {
    const event = await db('events').where({ id: eventId }).first();
    try { await invoiceBuyer(db, event, order.customer_account_id); }
    catch { throw new ConflictError('The customer is no longer assigned to this gallery, or cannot be billed.'); }
    if (!(await releaseOrder(order, { confirmedBy: admin }))) {
      const held = await db('photo_purchase_orders').where({ id: order.id }).first('recovery_error');
      throw new ConflictError(releaseRefusal(held?.recovery_error));
    }
    return db('photo_purchase_orders').where({ id: order.id }).first();
  }
  if (!(await invoiceSettings()).ready) throw new ConflictError('Turn on payment by bank transfer and choose its VAT code in Settings → Payments first.');

  const policy = require('../../database/crmAccess');
  const actor = await policy.loadCrmActor({ id: admin.id });
  let gbpRatePending = false;
  await policy.withCrmActor(actor, () => db.transaction(async (trx) => {
    const event = await lockedEvent(trx, eventId);
    const current = await lockedOrder(trx, { id: order.id });
    // A second confirmation that waited on the lock: already invoiced.
    if (current && ['awaiting_payment', 'completed'].includes(current.status)) return;
    if (!current || current.status !== 'awaiting_confirmation') throw new ConflictError('This order changed. Reload and try again.');
    if (!isGalleryOnSale(event)) throw new ConflictError('This gallery is not on sale any more. Reopen it before invoicing the order.');
    // The settings as validated now, inside the transaction, bill the order.
    let settings;
    try { ({ settings } = await invoiceBuyer(trx, event, current.customer_account_id)); }
    catch { throw new ConflictError('The customer is no longer assigned to this gallery, or cannot be billed.'); }
    const photoIds = quote.lines.map((line) => line.photoId);
    const live = await sellablePhotos(trx, event.id).whereIn('photos.id', photoIds).select('photos.id');
    if (live.length !== photoIds.length) throw new ConflictError('Some ordered photos are no longer in the gallery. Decline the order instead.');

    const created = await require('../../services/invoiceService').createInvoice({
      customerAccountId: current.customer_account_id,
      eventId: event.id, eventName: event.event_name,
      // The gallery's project only when it belongs to this customer (or to
      // nobody): a gallery shared by two customers can sit in the other's.
      projectId: await compatibleProject(trx, event.project_id, current.customer_account_id),
      currency: quote.currency, vatCode: settings.vat_code, vatRate: settings.vat_rate,
      lineItems: invoiceLines(quote, settings.vat_rate, { roundDown: await roundsVatDown(trx) }),
      language: quote.locale,
      // Out with the next scheduler run: the photographer has just confirmed it.
      scheduledSendAt: new Date().toISOString(),
      _skipMonthlyRouting: true, skontoDisabled: true,
    }, admin.id, trx);
    if (created.invoiceIds.length !== 1) throw new ConflictError('A photo order needs exactly one invoice.');
    const invoice = await trx('invoices').where({ id: created.invoiceIds[0] }).first('id', 'invoice_number', 'total_amount_minor', 'vat_amount_minor', 'currency', 'vat_gbp_rate');
    // A UK business's invoice with VAT in another currency waits in the
    // scheduler for a GBP exchange rate (invoice/scheduler.js): say so.
    gbpRatePending = Number(invoice.vat_amount_minor) !== 0 && String(invoice.currency).toUpperCase() !== 'GBP'
      && !(Number(invoice.vat_gbp_rate) > 0) && await isUkBusiness(trx);
    if (Number(invoice.total_amount_minor) > quote.totalCents) throw new ConflictError('The invoice total exceeds the order. Check the VAT settings.');
    await trx('photo_purchase_orders').where({ id: order.id, status: 'awaiting_confirmation' }).update({
      status: 'awaiting_payment', invoice_id: invoice.id,
      // What the buyer is asked to pay; the agreed quote stays in checkout_quote.
      total_cents: Number(invoice.total_amount_minor), updated_at: new Date().toISOString(),
    });
    await logActivity('photo_order_invoiced', {
      orderId: order.order_id, invoiceId: invoice.id, invoiceNumber: invoice.invoice_number, eventName: event.event_name,
    }, event.id, adminActor(admin), trx);
  }));
  return { ...await db('photo_purchase_orders').where({ id: order.id }).first(), gbp_rate_pending: gbpRatePending };
}

/**
 * Decline an order. Before invoicing that is all it takes; an invoiced
 * order first needs its invoice cancelled in billing, so no customer is
 * left with an invoice for photos they will not get.
 */
async function declineOrder(eventId, orderId, admin) {
  const order = await findOrder(eventId, orderId);
  if (order.status === 'cancelled') return order;
  if (!INVOICE_OPEN.includes(order.status)) throw new ConflictError('This order can no longer be declined.');
  await db.transaction(async (trx) => {
    const current = await lockedOrder(trx, { id: order.id });
    if (!current || !INVOICE_OPEN.includes(current.status)) throw new ConflictError('This order changed. Reload and try again.');
    if (current.invoice_id) {
      const invoice = await liveInvoice(trx, current.invoice_id);
      if (!invoice || invoice.status !== 'cancelled') {
        throw new ConflictError('Cancel the invoice in billing (Storno) before declining the order.');
      }
    }
    const now = new Date().toISOString();
    await trx('photo_purchase_orders').where({ id: order.id }).update({
      status: 'cancelled', updated_at: now, recovery_needs_attention: false, recovery_error: null,
    });
    // An unredeemed promo is free again for the next order.
    await trx('photo_purchase_orders').where({ id: order.id, promo_used: false }).update({ promo_gallery_id: null });
    await logActivity('photo_order_declined', { orderId: order.order_id }, eventId, adminActor(admin), trx);
  });
  return db('photo_purchase_orders').where({ id: order.id }).first();
}

/**
 * Release the photos of a paid (or zero-total) order. Called when its
 * invoice is paid, and by the photographer to retry one that could not be
 * released then (gallery closed meanwhile, say). Returns true once granted.
 */
async function releaseOrder(order, { confirmedBy = null } = {}) {
  const quote = quoteOf(order);
  const outcome = await db.transaction(async (trx) => {
    // The event first, as every other grant and pause/resume path locks it.
    const event = await lockedEvent(trx, order.gallery_id);
    const current = await lockedOrder(trx, { id: order.id });
    if (!current) return { granted: false };
    if (current.status === 'completed') return { granted: true };
    if (!INVOICE_OPEN.includes(current.status)) return { granted: false };
    if (current.invoice_id) {
      if (!settled(await liveInvoice(trx, current.invoice_id))) return { granted: false, unpaid: true };
    } else if (quote.totalCents !== 0 || current.status !== 'awaiting_confirmation') {
      return { granted: false, unpaid: true };
    }
    if (!isGalleryOnSale(event, { allowTemporarilyDisabled: true })) return { granted: false, attention: 'GALLERY_UNAVAILABLE' };
    const grantedAt = Date.now();
    // The download window starts at payment, capped by the gallery's expiry.
    const expiresAt = purchaseExpiry(event, grantedAt);
    if (Date.parse(expiresAt) <= grantedAt) return { granted: false, attention: 'GALLERY_UNAVAILABLE' };
    const photoIds = quote.lines.map((line) => line.photoId);
    const live = await sellablePhotos(trx, event.id).whereIn('photos.id', photoIds).select('photos.id');
    if (live.length !== photoIds.length) return { granted: false, attention: 'PHOTOS_UNAVAILABLE' };
    const now = new Date(grantedAt).toISOString();
    // The access link goes to the customer's address as it is now: the
    // invoice went there too, and the one from checkout may have changed.
    const customer = current.customer_account_id
      ? await trx('customer_accounts').where({ id: current.customer_account_id }).first('email') : null;
    const buyerEmail = customer?.email || current.buyer_email;
    const changed = await trx('photo_purchase_orders').where({ id: current.id }).whereIn('status', INVOICE_OPEN).update({
      status: 'completed', purchased_at: now, expires_at: expiresAt, promo_used: !!quote.promoCode, updated_at: now,
      recovery_needs_attention: false, recovery_error: null, buyer_email: buyerEmail,
    });
    if (!changed) return { granted: false };
    await trx('photo_purchases').insert(purchaseRows({
      orderId: current.order_id, galleryId: event.id, buyerEmail, purchasedAt: now,
      expiresAt, accessToken: current.access_token, currency: current.currency, lines: quote.lines,
    }));
    await logActivity('photo_order_released', { orderId: current.order_id, invoiceId: current.invoice_id || null }, event.id,
      confirmedBy ? adminActor(confirmedBy) : { type: 'system', name: 'bank transfer' }, trx);
    return { granted: true };
  });
  if (outcome.attention) {
    await db('photo_purchase_orders').where({ id: order.id }).update({ recovery_needs_attention: true, recovery_error: outcome.attention });
    return false;
  }
  if (!outcome.granted) return false;
  const fresh = await db('photo_purchase_orders').where({ id: order.id }).first();
  await sendPurchaseEmail(fresh, quote.galleryName, quote.lines.length);
  return true;
}

/** Why a release did not happen, for the photographer. */
function releaseRefusal(code) {
  return code === 'GALLERY_UNAVAILABLE'
    ? 'The gallery is closed or expired. Reopen or extend it, then release the photos again.'
    : code === 'PHOTOS_UNAVAILABLE'
      ? 'Some ordered photos are no longer in the gallery.'
      : 'The invoice is not fully paid yet.';
}

/** The photographer retries the release of a paid order. */
async function retryRelease(eventId, orderId, admin) {
  const order = await findOrder(eventId, orderId);
  if (order.status === 'completed') return order;
  if (order.status !== 'awaiting_payment') throw new ConflictError('Only a paid order can be released.');
  const granted = await releaseOrder(order, { confirmedBy: admin });
  const fresh = await db('photo_purchase_orders').where({ id: order.id }).first();
  if (!granted) throw new ConflictError(releaseRefusal(fresh.recovery_error));
  return fresh;
}

/** invoice/payments.js: an invoice was paid in full. */
async function onInvoicePaid(invoiceId) {
  const order = await orderForInvoice(invoiceId);
  if (!order || order.status !== 'awaiting_payment') return false;
  return releaseOrder(order);
}

/**
 * Customer erasure (customerAccountsService.eraseCustomer), inside its
 * transaction. An invoiced, unpaid order must be resolved first; an order
 * still waiting for confirmation is cancelled. Every order then loses the
 * customer link and the buyer's address.
 */
async function eraseCustomer(trx, customerId) {
  const rows = await trx('photo_purchase_orders').where({ customer_account_id: customerId });
  if (rows.some((row) => row.status === 'awaiting_payment')) {
    throw new ConflictError('Resolve the open bank-transfer photo orders before erasing this customer');
  }
  const now = new Date().toISOString();
  for (const row of rows) {
    await trx('photo_purchase_orders').where({ id: row.id }).update({
      // No address is left to mail: a pending purchase email is dropped.
      customer_account_id: null, buyer_email: '', email_sent: true, updated_at: now,
      ...(row.status === 'awaiting_confirmation' ? { status: 'cancelled', ...(row.promo_used ? {} : { promo_gallery_id: null }) } : {}),
    });
    await trx('photo_purchases').where({ order_id: row.order_id }).update({ buyer_email: '' });
  }
}

/** The invoice numbers and states of some orders, for the admin views. */
async function invoicesFor(orders) {
  const ids = [...new Set(orders.map((o) => Number(o.invoice_id)).filter(Boolean))];
  const out = new Map();
  // Followed to a reissue as release and decline do, but read under the
  // admin's own CRM view: an invoice they may not see is not listed.
  for (const id of ids) {
    const invoice = await liveInvoiceOf(db, id);
    if (invoice) out.set(id, { id: invoice.id, invoice_number: invoice.invoice_number, status: invoice.status });
  }
  return out;
}

/**
 * Release the orders whose invoice is paid but which are still waiting: the
 * payment hook runs once, after the payment commits, so a crash or an error
 * between the two would leave them so. Called by the checkout reconciler.
 */
async function reconcilePaidOrders(limit = 20) {
  const now = new Date().toISOString();
  // Rotates through every waiting order: one checked and still unpaid is
  // next looked at in ten minutes, so unpaid orders cannot hold the batch.
  const orders = await db('photo_purchase_orders')
    .where({ payment_provider: PROVIDER, status: 'awaiting_payment', recovery_needs_attention: false })
    .whereNotNull('invoice_id')
    .where((q) => q.whereNull('recovery_next_at').orWhere('recovery_next_at', '<=', now))
    .orderByRaw('COALESCE(recovery_next_at, purchased_at)').orderBy('id').limit(limit);
  for (const order of orders) {
    try {
      if (settled(await liveInvoice(db, order.invoice_id))) await releaseOrder(order);
      else {
        await db('photo_purchase_orders').where({ id: order.id, status: 'awaiting_payment' })
          .update({ recovery_next_at: new Date(Date.now() + 10 * 60e3).toISOString() });
      }
    } catch (error) {
      logger.warn('Could not reconcile a bank-transfer photo order', { orderId: order.order_id, error: error.message });
    }
  }
}

/** Best-effort hook for invoice/payments.js: never fails a recorded payment. */
async function onInvoicePaidSafely(invoiceId) {
  try { await onInvoicePaid(invoiceId); }
  catch (error) { logger.warn('Could not release a bank-transfer photo order', { invoiceId, error: error.message }); }
}

module.exports = {
  PROVIDER, INVOICE_OPEN, SETTINGS_KEY,
  invoiceSettings, saveInvoiceSettings, outputVatCodes,
  invoiceBuyer, invoiceAvailableFor, assertOpenOrderCap, liveInvoice,
  netForGross, invoiceLines,
  confirmOrder, declineOrder, releaseOrder, retryRelease, onInvoicePaid, onInvoicePaidSafely,
  eraseCustomer, invoicesFor, reconcilePaidOrders, releaseRefusal, assertNoOpenOrders,
};
