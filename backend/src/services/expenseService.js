/**
 * Accounting service — two separate concepts (split in migration 126):
 *
 *   INCOMING INVOICES (external)  → the `inbound_documents` row IS the payable.
 *     It carries its own disposition, supplier-payment, booking (event_id, NULL
 *     = company) and re-bill linkage. A supplier invoice never creates an
 *     `expenses` row, so it appears ONLY in the incoming-invoices surface.
 *
 *   EXPENSES (internal)           → `expenses` rows are own costs entered by
 *     staff: kind = amount | mileage(km) | per_diem, amount = quantity x rate
 *     (rate from accounting settings, per-entry override), optional proof file,
 *     booked to an event or the company. No supplier payment (you incur these).
 *
 * Money is integer minor units. VAT/tax handling is v1 (capture only) — verify
 * with a Treuhaender.
 */
const crypto = require('crypto');
const fsp = require('fs').promises;
const { db, logActivity } = require('../database/db');
const { withTrustedCrmAccess } = require('../database/crmAccess');
const { AppError } = require('../utils/errors');
const logger = require('../utils/logger');
const { toStoredPath } = require('../utils/storedPath');
const { validatePdf } = require('../utils/pdfValidation');
const { toDateOnly } = require('../utils/dateOnly');
const invoiceService = require('./invoiceService');
const { auditedInsert, auditedUpdate, auditedDelete } = require('./accountingHistory');
const { isOpenForLineChanges, retotalUnissuedInvoice } = require('./invoice/drafts');
// Tri-state proof-attach resolver — single source of truth lives with the
// send-time attachment logic (no require cycle: rebillProofs never imports us).
const { resolveDefaultAttach } = require('./invoice/rebillProofs');
const { ownedBy, assertEventLinkable, lockOwned, assertKeepsAccess } = require('./expenseAccess');

/**
 * Actor for logActivity. `adminId` is legitimately absent on automated paths —
 * emailIntakeService calls recordInboundDocument() with none — and an
 * unconditional `{ type: 'admin' }` would store actor_type='admin' with a null
 * id, mislabelling mailbox captures as somebody's deliberate action. Returning
 * null restores logActivity's 'system' attribution for those.
 */
const adminActor = (adminId) => (adminId ? { type: 'admin', id: adminId } : null);

// Actor for the accounting change history: the admin, or null (system).
const historyActor = (adminId) => adminId || null;

// An incoming invoice nobody recorded (mailbox intake) belongs to whoever
// triages it (expenseAccess).
const claimUnowned = (row, adminId) => (row.created_by_admin_id == null && adminId ? { created_by_admin_id: adminId } : {});

const DISPOSITIONS = ['rebill', 'durchlaufend', 'eigener_aufwand', 'duplikat', 'abgelehnt'];
const TAX_TREATMENTS = ['domestic', 'reverse_charge_service', 'foreign_vat_non_reclaimable', 'import_goods'];
const MARKUP_TYPES = ['none', 'percent', 'flat'];
const PAYMENT_METHODS = ['bank_transfer', 'cash', 'twint', 'paypal', 'card', 'other'];
const EXPENSE_KINDS = ['amount', 'mileage', 'per_diem'];

const DISPOSITION_DOC_STATUS = {
  rebill: 'categorized',
  durchlaufend: 'categorized',
  eigener_aufwand: 'categorized',
  duplikat: 'duplicate',
  abgelehnt: 'declined',
};

function toIsoDate(v) {
  if (!v) return null;
  if (v instanceof Date) return v.toISOString().slice(0, 10);
  return String(v).slice(0, 10);
}

// ── Accounting settings (app_settings, type 'accounting') ───────────────────
async function getAccountingSettings() {
  const keys = ['accounting_km_rate_minor', 'accounting_per_diem_rate_minor', 'accounting_require_proof',
    'accounting_vat_reclaim_countries', 'accounting_rebill_attach_proof'];
  let rows = [];
  try {
    rows = await db('app_settings').whereIn('setting_key', keys).select('setting_key', 'setting_value');
  } catch (_e) { /* table may not exist in some test harnesses */ }
  const map = {};
  for (const r of rows) {
    let v = r.setting_value;
    if (typeof v === 'string') { try { v = JSON.parse(v); } catch (_e) { /* keep raw */ } }
    map[r.setting_key] = v;
  }
  return {
    kmRateMinor: Number.isFinite(Number(map.accounting_km_rate_minor)) ? Number(map.accounting_km_rate_minor) : 0,
    perDiemRateMinor: Number.isFinite(Number(map.accounting_per_diem_rate_minor)) ? Number(map.accounting_per_diem_rate_minor) : 0,
    requireProof: map.accounting_require_proof === true || map.accounting_require_proof === 1 || map.accounting_require_proof === '1',
    // Global default for attaching supplier proof PDFs on re-bill invoices (#866).
    rebillAttachProof: map.accounting_rebill_attach_proof === true || map.accounting_rebill_attach_proof === 1 || map.accounting_rebill_attach_proof === '1',
    vatReclaimCountries: Array.isArray(map.accounting_vat_reclaim_countries)
      ? map.accounting_vat_reclaim_countries.map((c) => String(c || '').toUpperCase()) : [],
  };
}

/**
 * Default tax treatment from the supplier country: explicit payload wins; else
 * a country in the reclaim list (typically CH / LI) is `domestic` (input VAT
 * reclaimable), an out-of-list country is `foreign_vat_non_reclaimable`, and an
 * unknown country falls back to `domestic`. reverse_charge / import_goods stay
 * admin-set (can't be auto-detected).
 */
function resolveTaxTreatment(payloadTreatment, supplierCountry, reclaimCountries) {
  if (TAX_TREATMENTS.includes(payloadTreatment)) return payloadTreatment;
  const cc = String(supplierCountry || '').toUpperCase();
  if (!cc) return 'domestic';
  // Don't auto-classify until the admin has actually configured their reclaim
  // countries — an unset (empty) list must not make every supplier, including
  // the admin's own domestic one, "foreign". (PR #636 review #1.)
  if (!reclaimCountries || reclaimCountries.length === 0) return 'domestic';
  return reclaimCountries.includes(cc) ? 'domestic' : 'foreign_vat_non_reclaimable';
}

// ── Incoming invoices (inbound_documents) ───────────────────────────────────
function transformInbound(row) {
  if (!row) return null;
  return {
    id: row.id,
    source: row.source,
    originalFilename: row.original_filename,
    mimeType: row.mime_type,
    status: row.status,
    parseStatus: row.parse_status,
    parseMethod: row.parse_method,
    pageCount: row.page_count,
    supplierName: row.supplier_name,
    invoiceNumber: row.invoice_number,
    invoiceDate: toIsoDate(row.invoice_date),
    dueDate: toIsoDate(row.due_date),
    currency: row.currency,
    netAmountMinor: row.net_amount_minor,
    vatAmountMinor: row.vat_amount_minor,
    totalAmountMinor: row.total_amount_minor,
    qrAmountMinor: row.qr_amount_minor,
    iban: row.iban,
    paymentReference: row.payment_reference,
    duplicateOfId: row.duplicate_of_id,
    // classification + booking (migration 126)
    disposition: row.disposition,
    taxTreatment: row.tax_treatment,
    eventId: row.event_id,
    categoryId: row.category_id,
    markupType: row.markup_type,
    markupPercent: row.markup_percent != null ? Number(row.markup_percent) : null,
    markupFlatMinor: row.markup_flat_minor,
    billedInvoiceId: row.billed_invoice_id,
    billedInvoiceLineItemId: row.billed_invoice_line_item_id,
    billedInvoiceNumber: row.billed_invoice_number || null,
    // re-bill customer linkage (migration 132) — the client a rebill/passthrough
    // is attached to. customerName/Email are denormalised from a LEFT JOIN in
    // list/get (null when the row came from a query without the join).
    customerAccountId: row.customer_account_id || null,
    customerName: row.customer_display_name || row.customer_company_name || null,
    customerEmail: row.customer_email || null,
    supplierCountry: row.supplier_country || null,
    note: row.note || null,
    // supplier payment (paid on the incoming invoice itself)
    supplierPaid: !!row.supplier_paid,
    supplierPaidAt: row.supplier_paid_at,
    supplierPaymentMethod: row.supplier_payment_method,
    supplierPaymentRef: row.supplier_payment_ref,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function clampPage(page, pageSize) {
  const p = Math.max(1, parseInt(page, 10) || 1);
  const ps = Math.min(100, Math.max(1, parseInt(pageSize, 10) || 25));
  return { p, ps };
}

// The intake caps a mail's attachments at 25 MB in total (emailIntakeService);
// a PDF up to that size is checked, anything larger is refused as too large.
const MAX_INBOUND_PDF_BYTES = 25 * 1024 * 1024;

/**
 * Hash the file and, for a PDF, parse it in the PDF worker
 * (utils/pdfValidation): heap, time and inflate budgets, active content and
 * encryption refused. Anyone who can mail the accounting mailbox reaches this
 * unauthenticated, and pdf-lib in this process inflated every object stream
 * of whatever arrived — a small crafted file could take the backend down,
 * and the retained message was ingested again after the restart.
 *
 * A refused PDF is reported as `pdfError`, not thrown: the caller records
 * the document as failed so the message is finished with, not retried.
 */
async function inspectFile(filePath, mimeType) {
  const buf = await fsp.readFile(filePath);
  // The ORIGINAL bytes are what is kept and hashed: a supplier invoice may
  // carry a digital signature (PAdES /ByteRange) that re-serialising would
  // break, and the received file is the accounting evidence.
  const sha = crypto.createHash('sha256').update(buf).digest('hex');
  let pageCount = null;
  let pdfError = null;
  if ((mimeType || '').includes('pdf')) {
    try {
      const info = await validatePdf(buf, { maxBytes: MAX_INBOUND_PDF_BYTES });
      // Because the upload is kept rather than `normalised`, the scan has to
      // agree with what a viewer resolves (pdfInspect.findAmbiguousObjects):
      // a file whose xref points at a definition the scan did not keep could
      // carry active content the check never saw. Refused, like the signed
      // contract upload refuses it.
      if (info.ambiguousObjects) {
        throw new AppError('The PDF defines objects ambiguously and cannot be verified.', 400, 'PDF_AMBIGUOUS_OBJECTS');
      }
      pageCount = info.pages == null ? null : Number(info.pages);
    } catch (e) {
      logger.warn?.(`expenseService: PDF refused for ${filePath}: ${e.code || ''} ${e.message}`);
      pdfError = e;
    }
  }
  return { sha, pageCount, pdfError };
}

async function recordInboundDocument({ source, filePath, originalFilename, mimeType, mailClaim }, adminId) {
  let fileSha256 = null;
  let pageCount = null;
  let pdfError = null;
  try {
    const info = await inspectFile(filePath, mimeType);
    fileSha256 = info.sha; pageCount = info.pageCount; pdfError = info.pdfError;
  } catch (e) {
    logger.warn?.(`expenseService: could not inspect ${filePath}: ${e.message}`);
  }
  // An admin's upload is answered like every other PDF upload: refused, and
  // the file does not stay. The mailbox has nobody to answer, so its refused
  // attachment is recorded below as a failed, declined document instead.
  if (pdfError && source !== 'email') {
    await fsp.unlink(filePath).catch(() => {});
    throw new AppError(pdfError.message, pdfError.statusCode || 400, pdfError.code || 'PDF_MALFORMED');
  }

  let duplicateOfId = null;
  if (fileSha256) {
    const dup = await db('inbound_documents').where({ file_sha256: fileSha256 }).first('id');
    if (dup) duplicateOfId = dup.id;
  }

  const now = new Date();
  const row = {
    source: source || 'upload',
    original_filename: originalFilename || null,
    file_path: toStoredPath(filePath),
    mime_type: mimeType || null,
    file_sha256: fileSha256,
    // A refused PDF is terminal: declined and failed, with the reason, so
    // neither the parsers nor the next poll pick it up again.
    status: pdfError ? 'declined' : (duplicateOfId ? 'duplicate' : 'unsorted'),
    parse_status: pdfError ? 'failed' : 'pending',
    parse_error: pdfError ? `${pdfError.code || 'PDF_MALFORMED'}: ${pdfError.message}`.slice(0, 2000) : null,
    parse_method: 'none',
    // Cap stored page_count to the renderable max (rasterizeService
    // MAX_RENDERABLE_PAGES) so a hostile high-page PDF can't drive an
    // unbounded inbox pager (PR #622 concern 6).
    page_count: pageCount != null ? Math.min(pageCount, 200) : null,
    duplicate_of_id: duplicateOfId,
    created_by_admin_id: adminId || null,
    // ISO text, not a Date: SQLite stores a Date as epoch ms, which the
    // tax report's and journal's date range never matched (migration 337).
    created_at: now.toISOString(),
    updated_at: now.toISOString(),
    ...(mailClaim ? { received_email_id: mailClaim.id, mail_account_key: mailClaim.accountKey } : {}),
  };
  // The mailbox poller records with no admin: attribute it to the intake.
  const insert = async conn => {
    // Automated captures share the quota lock: the duplicate decision must
    // be made there too, not from an earlier pre-lock snapshot.
    if (mailClaim && fileSha256) {
      const duplicate = await conn('inbound_documents').where({ file_sha256: fileSha256 }).first('id');
      duplicateOfId = duplicate?.id || null;
      row.duplicate_of_id = duplicateOfId;
      row.status = pdfError ? 'declined' : duplicateOfId ? 'duplicate' : 'unsorted';
    }
    return auditedInsert(conn, 'inbound_documents', row, {
      actor: adminId || (row.source === 'email' ? 'email-intake' : null),
      source: 'inbound.record',
    });
  };
  const inserted = mailClaim ? await require('./mailRetentionService').recordDocument(mailClaim, insert) : await insert(db);
  const id = inserted[0].id;
  await logActivity('incoming_invoice_captured', { inboundDocumentId: id, source: row.source, duplicate: !!duplicateOfId }, null, adminActor(adminId));
  return getInbound(id);
}

// Denormalise the attached customer's name/email for the inbox UI (re-bill
// chip + pending-pool grouping). LEFT JOIN so docs without a customer still
// return. Selected explicitly to avoid colliding with inbound_documents.*.
const INBOUND_CUSTOMER_SELECT = [
  'inbound_documents.*',
  'c.display_name as customer_display_name',
  'c.company_name as customer_company_name',
  'c.email as customer_email',
  'bi.invoice_number as billed_invoice_number',
];
function inboundWithCustomer() {
  return db('inbound_documents')
    .leftJoin('customer_accounts as c', 'inbound_documents.customer_account_id', 'c.id')
    // The client invoice it is billed on, so its detail can link back to it.
    .leftJoin('invoices as bi', 'inbound_documents.billed_invoice_id', 'bi.id')
    .modify(ownedBy('inbound_documents'));
}

async function getInbound(id) {
  const row = await inboundWithCustomer().where('inbound_documents.id', id).first(INBOUND_CUSTOMER_SELECT);
  if (!row) throw new AppError('Incoming invoice not found', 404, 'INBOUND_NOT_FOUND');
  return transformInbound(row);
}

async function listInbound({ status, page, pageSize } = {}) {
  const { p, ps } = clampPage(page, pageSize);
  const base = inboundWithCustomer();
  if (status) base.where('inbound_documents.status', status);
  const countRow = await base.clone().clearSelect().count({ count: 'inbound_documents.id' }).first();
  const total = parseInt(countRow?.count || 0, 10);
  const rows = await base.clone().orderBy('inbound_documents.created_at', 'desc').limit(ps).offset((p - 1) * ps)
    .select(INBOUND_CUSTOMER_SELECT);
  return { items: rows.map(transformInbound), pagination: { page: p, pageSize: ps, total, totalPages: Math.ceil(total / ps) } };
}

const INBOUND_EDITABLE = {
  supplierName: 'supplier_name', invoiceNumber: 'invoice_number', invoiceDate: 'invoice_date',
  dueDate: 'due_date', currency: 'currency', netAmountMinor: 'net_amount_minor',
  vatAmountMinor: 'vat_amount_minor', totalAmountMinor: 'total_amount_minor', iban: 'iban',
  paymentReference: 'payment_reference', note: 'note', supplierCountry: 'supplier_country',
};

async function updateInbound(id, payload, adminId) {
  const patch = { updated_at: new Date(), parse_status: 'manual' };
  for (const [camel, snake] of Object.entries(INBOUND_EDITABLE)) {
    if (payload[camel] !== undefined) patch[snake] = payload[camel] === '' ? null : payload[camel];
  }
  await db.transaction(async (trx) => {
    if (!(await lockOwned(trx, 'inbound_documents', id))) throw new AppError('Incoming invoice not found', 404, 'INBOUND_NOT_FOUND');
    await auditedUpdate(trx, 'inbound_documents', { id }, patch, {
      actor: historyActor(adminId), source: 'inbound.update',
    });
  });
  await logActivity('incoming_invoice_updated', { inboundDocumentId: id }, null, adminActor(adminId));
  return getInbound(id);
}

// markup helpers (shared with re-bill)
async function resolveMarkup(source, override, contractId, trx) {
  const pick = (type, percent, flatMinor) => ({
    type: MARKUP_TYPES.includes(type) ? type : 'none',
    percent: percent != null ? Number(percent) : null,
    flatMinor: Number.isInteger(flatMinor) ? flatMinor : null,
  });
  if (override && override.markupType && override.markupType !== 'none') {
    return pick(override.markupType, override.markupPercent, override.markupFlatMinor);
  }
  if (source && source.markupType && source.markupType !== 'none') {
    return pick(source.markupType, source.markupPercent, source.markupFlatMinor);
  }
  if (contractId) {
    const c = await (trx || db)('contracts').where({ id: contractId })
      .first('expense_markup_type', 'expense_markup_percent', 'expense_markup_flat_minor');
    if (c && c.expense_markup_type && c.expense_markup_type !== 'none') {
      return pick(c.expense_markup_type, c.expense_markup_percent, c.expense_markup_flat_minor);
    }
  }
  return pick('none', null, null);
}

function computeMarkupMinor(baseMinor, markup) {
  if (markup.type === 'percent' && markup.percent != null) return Math.round(baseMinor * Number(markup.percent) / 100);
  if (markup.type === 'flat' && Number.isInteger(markup.flatMinor)) return markup.flatMinor;
  return 0;
}

// Dispositions that can be billed to a client. 'rebill' always carries a
// customer; 'durchlaufend' (passthrough) may now ALSO attach to a customer
// (with optional markup) so it can be re-billed like a rebill.
const CUSTOMER_DISPOSITIONS = ['rebill', 'durchlaufend'];
// History source written by releaseRebillsForCancelledInvoice (invoice/sending.js).
const REBILL_RELEASE_SOURCE = 'invoice.cancel.releaseRebills';
const BOOKING_DISPOSITIONS = ['rebill', 'durchlaufend'];

/**
 * Can this invoice still be edited (line removed / appended)? Mirrors the
 * hour-entry lock rules (customerHoursService.isEntryLocked, inverted):
 * monthly drafts and not-yet-armed scheduled invoices are mutable; anything
 * sent/paid/overdue/cancelled or past its scheduled_send_at is locked.
 */
function isInvoiceMutable(invoice) {
  if (!invoice) return true; // referenced invoice gone — treat as not billed
  return isOpenForLineChanges(invoice);
}

/**
 * Re-categorisation unwind: remove this document's billed line item from its
 * invoice and recompute the invoice totals, so the disposition can change.
 * Refuses when the invoice is already issued (Storno required instead).
 */
async function unwindBilledLine(trx, doc, adminId) {
  const audit = { actor: historyActor(adminId), source: 'inbound.unwindRebill' };
  const invoice = doc.billedInvoiceId
    ? await trx('invoices').where({ id: doc.billedInvoiceId }).first()
    : null;
  if (invoice && !isInvoiceMutable(invoice)) {
    throw new AppError(
      'This re-bill is on an invoice that has already been issued — Storno it before re-categorising.',
      409, 'INVOICE_LOCKED',
    );
  }
  if (doc.billedInvoiceLineItemId) {
    await auditedDelete(trx, 'invoice_line_items', { id: doc.billedInvoiceLineItemId }, audit);
  }
  if (invoice) {
    const allItems = await trx('invoice_line_items').where({ invoice_id: invoice.id });
    if (allItems.length === 0) {
      // The unwound re-bill was the only line — a net-zero invoice has no reason
      // to survive, and these would otherwise pile up over re-categorisations.
      // It's mutable (checked above) and never issued, so delete it outright
      // (PR #636 review #5). For a monthly draft this just means the next append
      // re-creates one.
      await auditedDelete(trx, 'invoices', { id: invoice.id }, audit);
      return;
    }
    // Same rule as appendToMonthlyDraft (parents resolved, round-total).
    await retotalUnissuedInvoice(trx, invoice, audit);
  }
}

/** The single invoice line that re-bills one incoming invoice (base + markup). */
function buildInboundLineItem(doc, disposition, markup) {
  const base = doc.totalAmountMinor != null ? doc.totalAmountMinor : doc.netAmountMinor;
  if (base == null) throw new AppError('Incoming invoice has no amount to re-bill', 400, 'AMOUNT_REQUIRED');
  const lineTotal = base + computeMarkupMinor(base, markup);
  const label = doc.supplierName || 'Weiterverrechnete Auslage';
  const suffix = disposition === 'durchlaufend' ? ' (Durchlaufende Position)' : ' (Weiterverrechnung)';
  return { description: `${label}${suffix}`, quantity: 1, unit_price_minor: lineTotal, discount_percent: 0, line_total_minor: lineTotal };
}

/**
 * Immediately bill ONE incoming invoice to its customer. createInvoice routes
 * monthly/manual customers onto the running draft (consolidated, like hours)
 * and mints a standalone invoice for per-event customers. Stamps the document
 * with the resulting invoice + line.
 */
async function billInboundNow(trx, id, customerAccountId, eventId, disposition, markup, adminId) {
  const row = await trx('inbound_documents').where({ id }).first();
  const doc = transformInbound(row);
  const lineItem = buildInboundLineItem(doc, disposition, markup);
  const { invoiceIds } = await invoiceService.createInvoice({
    customerAccountId,
    eventId: eventId || doc.eventId || null,
    lineItems: [lineItem],
  }, adminId, trx);
  const invoiceId = Array.isArray(invoiceIds) ? invoiceIds[0] : null;
  if (!invoiceId) throw new AppError('Failed to create the re-bill invoice', 500, 'REBILL_FAILED');
  const line = await trx('invoice_line_items').where({ invoice_id: invoiceId }).orderBy('id', 'desc').first('id');
  await auditedUpdate(trx, 'inbound_documents', { id }, {
    billed_invoice_id: invoiceId,
    billed_invoice_line_item_id: line ? line.id : null,
    updated_at: new Date(),
  }, { actor: historyActor(adminId), source: 'inbound.billNow' });
  // NOTE: no logActivity here — it writes via the GLOBAL db, which deadlocks
  // when called inside this transaction on a SQLite-backed install (a second
  // write connection blocks on the held write lock). Callers log AFTER commit.
  return invoiceId;
}

/**
 * Give an incoming invoice a disposition (updates the document, no expense
 * row). Re-runnable: re-categorising an already-billed document first unwinds
 * its prior re-bill line. For rebill/passthrough with a customer, monthly &
 * manual customers are billed immediately onto the running draft (like hours);
 * per-event customers stay PENDING in the customer's pool until "Bill these".
 */
async function categorizeInbound(id, payload, adminId) {
  const disposition = payload.disposition;
  if (!DISPOSITIONS.includes(disposition)) {
    throw new AppError(`disposition must be one of ${DISPOSITIONS.join(', ')}`, 400, 'BAD_DISPOSITION');
  }
  const billsToCustomer = CUSTOMER_DISPOSITIONS.includes(disposition);
  const customerAccountId = billsToCustomer && payload.customerAccountId ? payload.customerAccountId : null;
  // rebill REQUIRES a customer; passthrough may omit one (then it's only booked
  // to an event/company and never re-billed).
  if (disposition === 'rebill' && !customerAccountId) {
    throw new AppError('customerAccountId is required to re-bill', 400, 'CUSTOMER_REQUIRED');
  }

  // Reclaim-country list for the tax-treatment auto-default (loaded before the
  // transaction — a global-db read).
  const { vatReclaimCountries } = await getAccountingSettings();

  let billedInvoiceId = null;
  await db.transaction(async (trx) => {
    const row = await lockOwned(trx, 'inbound_documents', id);
    if (!row) throw new AppError('Incoming invoice not found', 404, 'INBOUND_NOT_FOUND');
    const doc = transformInbound(row);
    const eventId = BOOKING_DISPOSITIONS.includes(disposition) ? (payload.eventId || null) : null;
    await assertEventLinkable(eventId, trx);
    assertKeepsAccess(row, eventId);

    // A doc attached to a customer will become a client invoice line, which
    // needs an amount. Require one NOW (0 is fine — a legitimately zero-value
    // pass-through — but null is not) rather than letting a value-less item sit
    // PENDING and blow up the whole bundle later at bill time.
    if (customerAccountId && doc.totalAmountMinor == null && doc.netAmountMinor == null) {
      throw new AppError('Set the invoice amount before re-billing (0 is allowed).', 400, 'AMOUNT_REQUIRED');
    }

    // #1: unwind any prior re-bill so the disposition can change.
    if (doc.billedInvoiceId) await unwindBilledLine(trx, doc, adminId);

    // Markup is a re-bill concept only. A pass-through (durchlaufender Posten)
    // is invoiced at cost / VAT-neutral, so it never carries a markup.
    const appliesMarkup = disposition === 'rebill';
    const markup = appliesMarkup
      ? await resolveMarkup(
        { markupType: payload.markupType, markupPercent: payload.markupPercent, markupFlatMinor: payload.markupFlatMinor },
        payload, payload.contractId, trx,
      )
      : { type: 'none', percent: null, flatMinor: null };

    const patch = {
      disposition,
      // Explicit treatment wins; else auto-default from the supplier country.
      tax_treatment: resolveTaxTreatment(payload.taxTreatment, doc.supplierCountry, vatReclaimCountries),
      event_id: eventId,
      category_id: disposition === 'eigener_aufwand' ? (payload.categoryId || null) : null,
      customer_account_id: customerAccountId,
      markup_type: appliesMarkup ? markup.type : 'none',
      markup_percent: appliesMarkup && markup.type === 'percent' ? markup.percent : null,
      markup_flat_minor: appliesMarkup && markup.type === 'flat' ? markup.flatMinor : null,
      // Cleared here; re-set by billInboundNow when we bill immediately.
      billed_invoice_id: null,
      billed_invoice_line_item_id: null,
      status: DISPOSITION_DOC_STATUS[disposition] || 'categorized',
      updated_at: new Date(),
      ...claimUnowned(row, adminId),
    };
    if (disposition === 'duplikat' && payload.duplicateOfId) patch.duplicate_of_id = payload.duplicateOfId;
    await auditedUpdate(trx, 'inbound_documents', { id }, patch, {
      actor: historyActor(adminId), source: 'inbound.categorize',
    });

    if (customerAccountId) {
      const customer = await trx('customer_accounts').where({ id: customerAccountId }).first();
      if (!customer) throw new AppError('Customer not found', 404, 'CUSTOMER_NOT_FOUND');
      // Monthly/manual = accumulator → bill now onto the running draft.
      // Per-event → leave PENDING for bundling via billPendingRebills.
      if (customer.billing_cadence === 'monthly' || customer.billing_cadence === 'manual') {
        billedInvoiceId = await billInboundNow(trx, id, customerAccountId, payload.eventId || null, disposition, markup, adminId);
      }
    }
  });
  // Audit logging AFTER commit — logActivity writes via the global db and would
  // deadlock if run inside the transaction above on a SQLite-backed install.
  await logActivity('incoming_invoice_categorized', { inboundDocumentId: id, disposition }, null, adminActor(adminId));
  if (billedInvoiceId) await logActivity('incoming_invoice_rebilled', { inboundDocumentId: id, invoiceId: billedInvoiceId }, null, adminActor(adminId));
  return getInbound(id);
}

/**
 * Explicit "re-bill this one now" endpoint (legacy /inbound/:id/rebill). Forces
 * an immediate single-document bill regardless of cadence. Re-runnable: unwinds
 * a prior re-bill first.
 */
async function rebillInbound(id, payload, adminId, trx0) {
  if (!payload.customerAccountId) throw new AppError('customerAccountId is required to re-bill', 400, 'CUSTOMER_REQUIRED');
  const run = async (trx) => {
    const row = await lockOwned(trx, 'inbound_documents', id);
    if (!row) throw new AppError('Incoming invoice not found', 404, 'INBOUND_NOT_FOUND');
    const doc = transformInbound(row);
    await assertEventLinkable(payload.eventId, trx);
    // A client invoice line needs an amount (0 allowed, null not) — fail here
    // rather than deep inside buildInboundLineItem.
    if (doc.totalAmountMinor == null && doc.netAmountMinor == null) {
      throw new AppError('Set the invoice amount before re-billing (0 is allowed).', 400, 'AMOUNT_REQUIRED');
    }
    if (doc.billedInvoiceId) await unwindBilledLine(trx, doc, adminId);
    const markup = await resolveMarkup(
      { markupType: doc.markupType, markupPercent: doc.markupPercent, markupFlatMinor: doc.markupFlatMinor },
      payload, payload.contractId, trx,
    );
    await auditedUpdate(trx, 'inbound_documents', { id }, {
      disposition: 'rebill',
      status: 'categorized',
      customer_account_id: payload.customerAccountId,
      event_id: payload.eventId || doc.eventId || null,
      markup_type: markup.type,
      markup_percent: markup.type === 'percent' ? markup.percent : null,
      markup_flat_minor: markup.type === 'flat' ? markup.flatMinor : null,
      updated_at: new Date(),
      ...claimUnowned(row, adminId),
    }, { actor: historyActor(adminId), source: 'inbound.rebill' });
    return billInboundNow(trx, id, payload.customerAccountId, payload.eventId || doc.eventId || null, 'rebill', markup, adminId);
  };
  const invoiceId = trx0 ? await run(trx0) : await db.transaction(run);
  // Log after commit (global-db write — see billInboundNow). When a caller
  // supplied trx0, that outer transaction owns the audit log instead.
  if (!trx0) await logActivity('incoming_invoice_rebilled', { inboundDocumentId: id, invoiceId }, null, adminActor(adminId));
  return { document: await getInbound(id), invoiceId };
}

/**
 * Landing aggregate for the inbox "pending re-bills" card: one row per customer
 * that carries categorised-but-unbilled rebill/passthrough documents, with the
 * count + open amount (base + markup). In practice only per-event customers
 * surface here — monthly/manual cadences bill immediately on categorise.
 * `currency` limits it to documents in that currency or without one.
 */
async function listPendingRebillSummary({ currency } = {}) {
  const rows = await db('inbound_documents as d')
    .join('customer_accounts as c', 'd.customer_account_id', 'c.id')
    .modify(ownedBy('d'))
    .whereNotNull('d.customer_account_id')
    .whereNull('d.billed_invoice_id')
    .whereIn('d.disposition', CUSTOMER_DISPOSITIONS)
    .where('d.status', 'categorized')
    .modify((q) => { if (currency) q.where((c) => c.where('d.currency', currency).orWhereNull('d.currency')); })
    .select(
      'd.customer_account_id', 'd.total_amount_minor', 'd.net_amount_minor',
      'd.markup_type', 'd.markup_percent', 'd.markup_flat_minor',
      'c.company_name', 'c.display_name', 'c.first_name', 'c.last_name',
      'c.email', 'c.password_hash', 'c.billing_cadence',
    );

  const byCustomer = new Map();
  for (const r of rows) {
    let agg = byCustomer.get(r.customer_account_id);
    if (!agg) {
      agg = {
        customerAccountId: r.customer_account_id,
        companyName: r.company_name || null,
        displayName: r.display_name || null,
        firstName: r.first_name || null,
        lastName: r.last_name || null,
        email: r.email || null,
        isPassive: r.password_hash == null,
        billingCadence: r.billing_cadence || null,
        itemCount: 0,
        openAmountMinor: 0,
      };
      byCustomer.set(r.customer_account_id, agg);
    }
    agg.itemCount += 1;
    const base = r.total_amount_minor != null ? Number(r.total_amount_minor)
      : (r.net_amount_minor != null ? Number(r.net_amount_minor) : 0);
    const markup = {
      type: MARKUP_TYPES.includes(r.markup_type) ? r.markup_type : 'none',
      percent: r.markup_percent != null ? Number(r.markup_percent) : null,
      flatMinor: Number.isInteger(r.markup_flat_minor) ? r.markup_flat_minor : null,
    };
    agg.openAmountMinor += base + computeMarkupMinor(base, markup);
  }

  return Array.from(byCustomer.values()).sort((a, b) => b.openAmountMinor - a.openAmountMinor);
}

// Load this customer's pending (categorised-but-unbilled) rebill/passthrough
// documents and build their invoice line items (no `position` yet — the caller
// assigns it, so re-bills can be combined contiguously with hours in one
// invoice; #866). Shared by the re-bills-only path and the combined orchestrator.
async function buildPendingRebillLineItems(trx, customer, { withLines = true } = {}) {
  const pending = trx('inbound_documents')
    .modify(ownedBy('inbound_documents'))
    .where({ customer_account_id: customer.id })
    .whereNull('billed_invoice_id')
    .whereIn('disposition', CUSTOMER_DISPOSITIONS)
    .where('status', 'categorized')
    .orderBy('invoice_date', 'asc').orderBy('id', 'asc');
  // Held until stampBilledRebills has written them (see expenseAccess.lockOwned).
  if (trx.client.config.client === 'pg') pending.forNoKeyUpdate();
  const docs = await pending;
  const lineItems = [];
  for (let i = 0; withLines && i < docs.length; i += 1) {
    const doc = transformInbound(docs[i]);
    // eslint-disable-next-line no-await-in-loop
    const markup = await resolveMarkup(
      { markupType: doc.markupType, markupPercent: doc.markupPercent, markupFlatMinor: doc.markupFlatMinor },
      null, null, trx,
    );
    lineItems.push(buildInboundLineItem(doc, doc.disposition, markup));
  }
  return { docs, lineItems };
}

// Stamp each inbound document with the invoice + its specific line-item id.
// `lineIds` is aligned to `docs` order.
async function stampBilledRebills(trx, docs, invoiceId, lineIds, adminId) {
  const now = new Date();
  for (let i = 0; i < docs.length; i += 1) {
    // eslint-disable-next-line no-await-in-loop
    await auditedUpdate(trx, 'inbound_documents', { id: docs[i].id }, {
      billed_invoice_id: invoiceId,
      billed_invoice_line_item_id: lineIds[i] || null,
      updated_at: now,
    }, { actor: historyActor(adminId), source: 'inbound.billPending' });
  }
}

/**
 * Bill a customer's pending rebill/passthrough documents. Per-event customers:
 * ONE new invoice, one line per document (mirrors
 * customerHoursService.billUnbilledEntries). Monthly/manual customers bill on
 * categorise, so they only have pending items when one came off their draft
 * (its line was removed, or the draft was cancelled): those go onto the
 * running draft, the way categorising puts them there.
 */
async function billPendingRebills(customerId, adminId) {
  const customer = await db('customer_accounts').where({ id: customerId }).first();
  if (!customer) throw new AppError('Customer not found', 404);
  const accumulates = customer.billing_cadence === 'monthly' || customer.billing_cadence === 'manual';

  const result = await db.transaction(async (trx) => {
    // The running-draft path builds each line in billInboundNow instead.
    const { docs: pending, lineItems: rawLines } = await buildPendingRebillLineItems(trx, customer, { withLines: !accumulates });
    if (pending.length === 0) throw new AppError('No pending re-bills to bill', 409, 'NO_PENDING');

    if (accumulates) {
      let invoiceId = null;
      const billed = [];
      for (const row of pending) {
        const doc = transformInbound(row);
        // eslint-disable-next-line no-await-in-loop
        const markup = await resolveMarkup(
          { markupType: doc.markupType, markupPercent: doc.markupPercent, markupFlatMinor: doc.markupFlatMinor },
          null, null, trx,
        );
        // eslint-disable-next-line no-await-in-loop
        invoiceId = await billInboundNow(trx, doc.id, customer.id, doc.eventId || null, doc.disposition, markup, adminId);
        billed.push({ inboundDocumentId: doc.id, invoiceId });
      }
      return { invoiceId, count: pending.length, billed };
    }

    const lineItems = rawLines.map((li, idx) => ({ ...li, position: idx + 1 }));
    const { invoiceIds } = await invoiceService.createInvoice({
      customerAccountId: customer.id,
      lineItems,
    }, adminId, trx);
    const invoiceId = invoiceIds[0];

    const insertedLines = await trx('invoice_line_items').where({ invoice_id: invoiceId }).orderBy('position', 'asc');
    const lineByPos = new Map(insertedLines.map((li) => [li.position, li.id]));
    const lineIds = pending.map((_, i) => lineByPos.get(i + 1) || null);
    await stampBilledRebills(trx, pending, invoiceId, lineIds, adminId);

    return { invoiceId, count: pending.length };
  });
  // Audit log after commit (global-db write — see billInboundNow). Items put
  // back onto a running draft are logged one by one, as categorising does,
  // since they did not make a new bundled invoice.
  if (result.billed) {
    for (const entry of result.billed) {
      // eslint-disable-next-line no-await-in-loop
      await logActivity('incoming_invoice_rebilled', entry, null, adminActor(adminId));
    }
    return { invoiceId: result.invoiceId, count: result.count };
  }
  await logActivity('incoming_invoices_rebilled_bundle', { customerId: customer.id, invoiceId: result.invoiceId, count: result.count }, null, adminActor(adminId));
  return result;
}

// Derive a re-bill row's status from its linked client-invoice lifecycle — no
// duplicated status column (avoids drift, #866). A covering invoice that was
// cancelled (Storno) drops back to 'open' so storno'd items never inflate the
// sent/paid aggregates.
function deriveRebillStatus(billedInvoiceId, invoiceStatus) {
  if (!billedInvoiceId) return 'open';
  if (invoiceStatus === 'paid') return 'paid';
  if (invoiceStatus === 'cancelled') return 'open';
  return 'sent'; // scheduled / sent / overdue
}

/**
 * Re-bill / passthrough items for one customer (issue #866, Feature 2). One row
 * per captured supplier invoice attached to this customer as a rebill/
 * passthrough, with cost vs re-billed amount (incl. markup), mode, linked event
 * + client invoice, and a status DERIVED from the invoice lifecycle. History-
 * only — feeds the CRM → Customer panel.
 */
async function listCustomerRebills(customerId) {
  const rows = await db('inbound_documents as d')
    .leftJoin('invoices as inv', 'd.billed_invoice_id', 'inv.id')
    .leftJoin('events as e', 'd.event_id', 'e.id')
    .modify(ownedBy('d'))
    .where('d.customer_account_id', customerId)
    .whereIn('d.disposition', CUSTOMER_DISPOSITIONS)
    .where('d.status', 'categorized')
    .orderBy('d.invoice_date', 'desc').orderBy('d.id', 'desc')
    .select(
      'd.id', 'd.supplier_name', 'd.invoice_date', 'd.currency',
      'd.net_amount_minor', 'd.total_amount_minor', 'd.disposition',
      'd.markup_type', 'd.markup_percent', 'd.markup_flat_minor',
      'd.billed_invoice_id', 'd.proof_attach_error', 'd.file_path', 'd.event_id',
      'e.event_name as event_name',
      'inv.invoice_number as invoice_number', 'inv.status as invoice_status',
    );

  return rows.map((r) => {
    const base = r.total_amount_minor != null ? Number(r.total_amount_minor)
      : (r.net_amount_minor != null ? Number(r.net_amount_minor) : 0);
    const isPassthrough = r.disposition === 'durchlaufend';
    // Passthrough is invoiced at cost (VAT-neutral, no markup); re-bill carries
    // the stored markup snapshot.
    const markup = isPassthrough ? { type: 'none', percent: null, flatMinor: null } : {
      type: MARKUP_TYPES.includes(r.markup_type) ? r.markup_type : 'none',
      percent: r.markup_percent != null ? Number(r.markup_percent) : null,
      flatMinor: Number.isInteger(r.markup_flat_minor) ? r.markup_flat_minor : null,
    };
    const status = deriveRebillStatus(r.billed_invoice_id, r.invoice_status);
    const billed = status !== 'open';
    return {
      id: r.id,
      supplierName: r.supplier_name || null,
      date: toIsoDate(r.invoice_date),
      currency: r.currency || null,
      costMinor: base,
      rebilledMinor: base + computeMarkupMinor(base, markup),
      mode: isPassthrough ? 'passthrough' : 'rebill',
      eventId: r.event_id || null,
      eventName: r.event_name || null,
      hasProof: !!r.file_path,
      proofAttachError: r.proof_attach_error || null,
      status,
      invoiceId: billed ? r.billed_invoice_id : null,
      invoiceNumber: billed ? (r.invoice_number || null) : null,
    };
  });
}

/**
 * Re-bill proofs attached to ONE (not-yet-sent) client invoice, for the Send
 * dialog's per-file selection (#866, Feature 1). Also returns the resolved
 * attach default (per-customer override else global) so the dialog can
 * pre-check the boxes.
 */
async function listInvoiceRebillProofs(invoiceId) {
  const rows = await db('inbound_documents')
    .where({ billed_invoice_id: invoiceId })
    .whereIn('disposition', CUSTOMER_DISPOSITIONS)
    .orderBy('id', 'asc')
    .select('id', 'supplier_name', 'original_filename', 'file_path', 'currency',
      'net_amount_minor', 'total_amount_minor', 'disposition', 'proof_attach_error');
  const proofs = rows.map((r) => ({
    id: r.id,
    supplierName: r.supplier_name || null,
    filename: r.original_filename || null,
    hasProof: !!r.file_path,
    currency: r.currency || null,
    amountMinor: r.total_amount_minor != null ? Number(r.total_amount_minor)
      : (r.net_amount_minor != null ? Number(r.net_amount_minor) : 0),
    mode: r.disposition === 'durchlaufend' ? 'passthrough' : 'rebill',
    proofAttachError: r.proof_attach_error || null,
  }));

  const inv = await db('invoices').where({ id: invoiceId }).first('customer_account_id');
  const customer = inv && inv.customer_account_id
    ? await db('customer_accounts').where({ id: inv.customer_account_id }).first('rebill_attach_proof')
    : null;
  const { rebillAttachProof } = await getAccountingSettings();
  return { proofs, attachDefault: resolveDefaultAttach(customer, rebillAttachProof) };
}

/** Mark the supplier paid on the incoming invoice (the payable lives here). */
async function markInboundSupplierPayment(id, { paid, paidAt, paymentMethod, paymentReference }, adminId) {
  if (paymentMethod && !PAYMENT_METHODS.includes(paymentMethod)) {
    throw new AppError(`paymentMethod must be one of ${PAYMENT_METHODS.join(', ')}`, 400, 'BAD_PAYMENT_METHOD');
  }
  await db.transaction(async (trx) => {
    if (!(await lockOwned(trx, 'inbound_documents', id))) throw new AppError('Incoming invoice not found', 404, 'INBOUND_NOT_FOUND');
    await auditedUpdate(trx, 'inbound_documents', { id }, {
      supplier_paid: !!paid,
      supplier_paid_at: paid ? (paidAt ? new Date(paidAt) : new Date()) : null,
      supplier_payment_method: paid ? (paymentMethod || null) : null,
      supplier_payment_ref: paid ? (paymentReference || null) : null,
      updated_at: new Date(),
    }, { actor: historyActor(adminId), source: 'inbound.supplierPayment' });
  });
  await logActivity('incoming_invoice_supplier_payment', { inboundDocumentId: id, paid: !!paid }, null, adminActor(adminId));
  return getInbound(id);
}

// ── Expenses (internal) ─────────────────────────────────────────────────────
function transformExpense(row) {
  if (!row) return null;
  return {
    id: row.id,
    kind: row.kind || 'amount',
    quantity: row.quantity != null ? Number(row.quantity) : null,
    rateMinor: row.rate_minor,
    eventId: row.event_id, // null = company
    supplierName: row.supplier_name,
    description: row.description,
    // The day it was incurred; null = the day it was entered (createdAt).
    expenseDate: toDateOnly(row.expense_date),
    chfAmountMinor: row.chf_amount_minor,
    categoryId: row.category_id,
    receiptPath: row.receipt_path,
    hasProof: !!row.receipt_path,
    taxTreatment: row.tax_treatment,
    // invoiced = added to a real client invoice (locks editing); paid = settled.
    billedInvoiceId: row.billed_invoice_id,
    billedInvoiceLineItemId: row.billed_invoice_line_item_id,
    invoiced: !!row.billed_invoice_id,
    customerAccountId: row.customer_account_id,
    paid: !!row.supplier_paid,
    paidAt: row.supplier_paid_at,
    paymentMethod: row.payment_method,
    status: row.status,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

/** Compute the booked amount (minor) for an internal expense. */
function computeExpenseAmount(kind, quantity, rateMinor, amountMinor) {
  if (kind === 'mileage' || kind === 'per_diem') {
    if (quantity != null && rateMinor != null) return Math.round(Number(quantity) * Number(rateMinor));
    return null;
  }
  return Number.isInteger(amountMinor) ? amountMinor : null;
}

function buildExpenseInsert(payload, adminId, opts = {}) {
  const now = new Date();
  const kind = EXPENSE_KINDS.includes(payload.kind) ? payload.kind : 'amount';
  let rateMinor = null;
  if (kind === 'mileage') rateMinor = Number.isInteger(payload.rateMinor) ? payload.rateMinor : (opts.kmRateMinor ?? null);
  else if (kind === 'per_diem') rateMinor = Number.isInteger(payload.rateMinor) ? payload.rateMinor : (opts.perDiemRateMinor ?? null);
  const quantity = (kind === 'mileage' || kind === 'per_diem') && payload.quantity != null ? Number(payload.quantity) : null;
  const chf = computeExpenseAmount(kind, quantity, rateMinor, payload.chfAmountMinor);
  return {
    inbound_document_id: null,
    disposition: 'eigener_aufwand', // internal expenses are always own-cost
    tax_treatment: TAX_TREATMENTS.includes(payload.taxTreatment) ? payload.taxTreatment : 'domestic',
    event_id: payload.eventId || null, // null = company
    supplier_name: payload.supplierName || null,
    description: payload.description || null,
    expense_date: payload.expenseDate || null,
    kind,
    quantity,
    rate_minor: rateMinor,
    chf_amount_minor: chf,
    gross_amount_minor: chf,
    category_id: payload.categoryId || null,
    receipt_path: opts.receiptPath || null,
    status: 'open',
    created_by_admin_id: adminId || null,
    // ISO text, not a Date: see the inbound insert above (migration 337).
    created_at: now.toISOString(),
    updated_at: now.toISOString(),
  };
}

async function getExpense(id) {
  const row = await db('expenses').where({ id }).modify(ownedBy('expenses')).first();
  if (!row) throw new AppError('Expense not found', 404, 'EXPENSE_NOT_FOUND');
  return transformExpense(row);
}

async function createExpense(payload, adminId, { receiptPath } = {}) {
  const settings = await getAccountingSettings();
  if (settings.requireProof && !receiptPath) {
    throw new AppError('A proof file is required for expenses', 400, 'PROOF_REQUIRED');
  }
  await assertEventLinkable(payload.eventId, db);
  const row = buildExpenseInsert(payload, adminId, {
    receiptPath,
    kmRateMinor: settings.kmRateMinor,
    perDiemRateMinor: settings.perDiemRateMinor,
  });
  const inserted = await auditedInsert(db, 'expenses', row, {
    actor: historyActor(adminId), source: 'expense.create',
  });
  const id = inserted[0].id;
  await logActivity('expense_created', { expenseId: id, kind: row.kind }, null, adminActor(adminId));
  return getExpense(id);
}

async function listExpenses({ kind, eventId, categoryId, page, pageSize } = {}) {
  const { p, ps } = clampPage(page, pageSize);
  const base = db('expenses').where({ inbound_document_id: null }).modify(ownedBy('expenses')); // internal only
  if (kind) base.where({ kind });
  if (categoryId) base.where({ category_id: categoryId });
  if (eventId === 'company') base.whereNull('event_id');
  else if (eventId) base.where({ event_id: eventId });
  const countRow = await base.clone().count({ count: '*' }).first();
  const total = parseInt(countRow?.count || 0, 10);
  const rows = await base.clone().orderBy('created_at', 'desc').limit(ps).offset((p - 1) * ps);
  return { items: rows.map(transformExpense), pagination: { page: p, pageSize: ps, total, totalPages: Math.ceil(total / ps) } };
}

const EXPENSE_EDITABLE = {
  supplierName: 'supplier_name', description: 'description', taxTreatment: 'tax_treatment',
  eventId: 'event_id', categoryId: 'category_id', expenseDate: 'expense_date',
};

async function updateExpense(id, payload, adminId, { receiptPath } = {}) {
  const patch = { updated_at: new Date() };
  for (const [camel, snake] of Object.entries(EXPENSE_EDITABLE)) {
    if (payload[camel] !== undefined) patch[snake] = payload[camel] === '' ? null : payload[camel];
  }
  if (patch.expense_date !== undefined) patch.expense_date = patch.expense_date || null;
  if (receiptPath) patch.receipt_path = receiptPath;
  await db.transaction(async (trx) => {
    const row = await lockOwned(trx, 'expenses', id);
    if (!row) throw new AppError('Expense not found', 404, 'EXPENSE_NOT_FOUND');
    if (row.billed_invoice_id) {
      throw new AppError('Expense is invoiced — editing is locked', 409, 'EXPENSE_LOCKED');
    }
    if (patch.event_id != null && Number(patch.event_id) !== Number(row.event_id)) await assertEventLinkable(patch.event_id, trx);
    if (patch.event_id !== undefined) assertKeepsAccess(row, patch.event_id);
    await auditedUpdate(trx, 'expenses', { id }, patch, {
      actor: historyActor(adminId), source: 'expense.update',
    });
  });
  await logActivity('expense_updated', { expenseId: id }, null, adminActor(adminId));
  return getExpense(id);
}

/** Add an internal expense onto a client invoice (mints a line). Marks it
 *  invoiced (locks editing) + links the invoice. base = chf amount + markup. */
async function rebillExpense(id, payload, adminId, trx0) {
  const run = async (trx) => {
    const row = await lockOwned(trx, 'expenses', id);
    if (!row) throw new AppError('Expense not found', 404, 'EXPENSE_NOT_FOUND');
    const exp = transformExpense(row);
    await assertEventLinkable(payload.eventId, trx);
    if (exp.invoiced) throw new AppError('Expense already invoiced', 409, 'ALREADY_INVOICED');
    if (!payload.customerAccountId) throw new AppError('customerAccountId is required', 400, 'CUSTOMER_REQUIRED');
    const base = exp.chfAmountMinor;
    if (base == null) throw new AppError('Expense has no amount to invoice', 400, 'AMOUNT_REQUIRED');
    const markup = await resolveMarkup(
      { markupType: row.markup_type, markupPercent: row.markup_percent, markupFlatMinor: row.markup_flat_minor },
      payload, payload.contractId, trx,
    );
    const lineTotal = base + computeMarkupMinor(base, markup);
    const label = exp.description || exp.supplierName || 'Aufwand';
    const { invoiceIds } = await invoiceService.createInvoice({
      customerAccountId: payload.customerAccountId,
      eventId: payload.eventId || exp.eventId || null,
      lineItems: [{ description: `${label} (Weiterverrechnung)`, quantity: 1, unit_price_minor: lineTotal, discount_percent: 0, line_total_minor: lineTotal }],
    }, adminId, trx);
    const invoiceId = Array.isArray(invoiceIds) ? invoiceIds[0] : null;
    if (!invoiceId) throw new AppError('Failed to create invoice', 500, 'INVOICE_FAILED');
    const line = await trx('invoice_line_items').where({ invoice_id: invoiceId }).orderBy('id', 'desc').first('id');
    await auditedUpdate(trx, 'expenses', { id }, {
      billed_invoice_id: invoiceId,
      billed_invoice_line_item_id: line ? line.id : null,
      billed_at: new Date(),
      customer_account_id: payload.customerAccountId,
      markup_type: markup.type,
      markup_percent: markup.type === 'percent' ? markup.percent : null,
      markup_flat_minor: markup.type === 'flat' ? markup.flatMinor : null,
      status: 'invoiced',
      updated_at: new Date(),
    }, { actor: historyActor(adminId), source: 'expense.rebill' });
    await logActivity('expense_invoiced', { expenseId: id, invoiceId }, null, adminActor(adminId), trx);
    return invoiceId;
  };
  const invoiceId = trx0 ? await run(trx0) : await db.transaction(run);
  return { expense: await getExpense(id), invoiceId };
}

/** Mark an expense paid/settled (manual). */
async function markExpensePaid(id, { paid, paidAt, paymentMethod, paymentReference }, adminId) {
  if (paymentMethod && !PAYMENT_METHODS.includes(paymentMethod)) {
    throw new AppError(`paymentMethod must be one of ${PAYMENT_METHODS.join(', ')}`, 400, 'BAD_PAYMENT_METHOD');
  }
  await db.transaction(async (trx) => {
    if (!(await lockOwned(trx, 'expenses', id))) throw new AppError('Expense not found', 404, 'EXPENSE_NOT_FOUND');
    await auditedUpdate(trx, 'expenses', { id }, {
      supplier_paid: !!paid,
      supplier_paid_at: paid ? (paidAt ? new Date(paidAt) : new Date()) : null,
      payment_method: paid ? (paymentMethod || null) : null,
      payment_reference: paid ? (paymentReference || null) : null,
      updated_at: new Date(),
    }, { actor: historyActor(adminId), source: 'expense.markPaid' });
  });
  await logActivity('expense_paid', { expenseId: id, paid: !!paid }, null, adminActor(adminId));
  return getExpense(id);
}

/**
 * The incoming invoice behind each line of one client invoice, keyed by line
 * id: a re-billed or pass-through line names its supplier document, so the
 * admin can get from the line to the proof without knowing where it came from.
 * Lines with no source are absent from the map.
 */
async function invoiceLineSources(invoiceId) {
  const rows = await db('inbound_documents')
    .where({ billed_invoice_id: invoiceId })
    .whereNotNull('billed_invoice_line_item_id')
    .whereIn('disposition', CUSTOMER_DISPOSITIONS)
    .select('id', 'billed_invoice_line_item_id', 'supplier_name', 'invoice_number', 'disposition');
  // The inbox opens a document only for an admin the ownership rule lets
  // reach it (getInbound). Mark the others so the line names the document
  // without offering a link that answers "could not be opened".
  const openable = rows.length === 0 ? new Set() : new Set((await db('inbound_documents')
    .whereIn('id', rows.map((r) => r.id))
    .modify(ownedBy('inbound_documents'))
    .select('id')).map((r) => Number(r.id)));
  const sources = new Map();
  for (const r of rows) {
    sources.set(Number(r.billed_invoice_line_item_id), {
      id: r.id,
      supplierName: r.supplier_name || null,
      supplierInvoiceNumber: r.invoice_number || null,
      mode: r.disposition === 'durchlaufend' ? 'passthrough' : 'rebill',
      openable: openable.has(Number(r.id)),
    });
  }
  return sources;
}

/** Does any re-billed incoming invoice or expense sit on one of these lines of the invoice? */
async function hasBilledLines(trx, invoiceId, lineIds) {
  const ids = [...lineIds];
  if (ids.length === 0) return false;
  for (const table of ['inbound_documents', 'expenses']) {
    const row = await trx(table).where({ billed_invoice_id: invoiceId }).whereIn('billed_invoice_line_item_id', ids).first('id');
    if (row) return true;
  }
  return false;
}

/**
 * Saving an unissued invoice deletes its lines and inserts them again, so the
 * line each re-billed document (and expense) points at gets a new id. Carry
 * the link over: `idMap` maps an old line id to the line that replaced it.
 * A document whose line the save removed is billed nowhere any more: release
 * it to the pending pool (as cancelling the invoice does), or the cost stays
 * marked billed and is never charged. Only lines in `previousLineIds` (the
 * invoice's lines before the save) are touched; an older, unknown line id is
 * left as it is, since it cannot be told apart from a line still billed.
 */
async function followReplacedLines(trx, invoiceId, previousLineIds, idMap, audit) {
  const oldIds = [...previousLineIds];
  if (oldIds.length === 0) return;
  for (const table of ['inbound_documents', 'expenses']) {
    const rows = await trx(table)
      .where({ billed_invoice_id: invoiceId })
      .whereIn('billed_invoice_line_item_id', oldIds)
      .select('id', 'billed_invoice_line_item_id', ...(table === 'expenses' ? ['status'] : []));
    for (const r of rows) {
      const next = idMap.get(Number(r.billed_invoice_line_item_id));
      if (next != null) {
        await auditedUpdate(trx, table, { id: r.id }, { billed_invoice_line_item_id: next, updated_at: new Date() }, audit);
        continue;
      }
      const release = { billed_invoice_id: null, billed_invoice_line_item_id: null, updated_at: new Date() };
      // An expense is 'invoiced' while on an invoice (rebillExpense); open again.
      if (table === 'expenses') Object.assign(release, { billed_at: null, ...(r.status === 'invoiced' ? { status: 'open' } : {}) });
      await auditedUpdate(trx, table, { id: r.id }, release, audit);
    }
  }
}

/**
 * Documents an invoice's cancellation released (releaseRebillsForCancelledInvoice)
 * and that are still pending for the same customer, with the line they were on.
 * The release clears that line on the document, so it is read from the
 * accounting history. Only the document's last change of invoice counts: one
 * that was on another invoice since does not come back to this one.
 */
async function releasedRebillLinksOf(conn, invoice) {
  const pending = await conn('inbound_documents')
    .where({ customer_account_id: invoice.customer_account_id }).whereNull('billed_invoice_id')
    .whereIn('disposition', CUSTOMER_DISPOSITIONS).pluck('id');
  if (!pending.length) return [];
  // The history is fenced per document type; the documents themselves were
  // read with the caller's own access above.
  const rows = await withTrustedCrmAccess('released re-bills of a reissued invoice', () => conn('accounting_change_history')
    .where({ entity_type: 'inbound_document' }).whereIn('entity_id', pending)
    .orderBy('id', 'desc').select('entity_id', 'source', 'changes'));
  const seen = new Set();
  const links = [];
  for (const row of rows) {
    const id = Number(row.entity_id);
    if (seen.has(id)) continue;
    const changes = typeof row.changes === 'string' ? JSON.parse(row.changes) : row.changes;
    if (!changes?.billed_invoice_id) continue;
    seen.add(id);
    const lineId = changes.billed_invoice_line_item_id?.from;
    if (row.source !== REBILL_RELEASE_SOURCE || Number(changes.billed_invoice_id.from) !== Number(invoice.id) || lineId == null) continue;
    links.push({ table: 'inbound_documents', id, lineId: Number(lineId) });
  }
  return links;
}

/**
 * What is re-billed on an invoice: { table, id, lineId } per document or
 * expense. For one cancelled earlier, also what that cancellation released.
 */
async function rebillLinksOf(conn, invoice) {
  const invoiceId = invoice.id;
  const links = [];
  for (const table of ['inbound_documents', 'expenses']) {
    const rows = await conn(table).where({ billed_invoice_id: invoiceId })
      .whereNotNull('billed_invoice_line_item_id').select('id', 'billed_invoice_line_item_id');
    links.push(...rows.map((r) => ({ table, id: r.id, lineId: Number(r.billed_invoice_line_item_id) })));
  }
  if (invoice.status === 'cancelled') links.push(...await releasedRebillLinksOf(conn, invoice));
  return links;
}

/**
 * Cancel & reissue copies the lines to a new invoice. The Storno releases the
 * re-billed documents to the pending pool, so without this a cost that is on
 * the replacement would be offered for billing again, and its line would count
 * as earned revenue. `links` were read before the Storno. One that was billed
 * elsewhere since is left alone.
 */
async function moveRebillsToReissue(trx, links, fromInvoiceId, toInvoiceId, idMap, audit) {
  for (const { table, id, lineId } of links) {
    const next = idMap.get(lineId);
    const row = next == null ? null : await trx(table).where({ id }).first('billed_invoice_id');
    if (!row || (row.billed_invoice_id != null && Number(row.billed_invoice_id) !== Number(fromInvoiceId))) continue;
    await auditedUpdate(trx, table, { id, billed_invoice_id: row.billed_invoice_id },
      { billed_invoice_id: toInvoiceId, billed_invoice_line_item_id: next, updated_at: new Date() }, audit);
  }
}

module.exports = {
  rebillLinksOf,
  moveRebillsToReissue,
  rebillExpense,
  markExpensePaid,
  // incoming invoices
  recordInboundDocument,
  getInbound,
  listInbound,
  updateInbound,
  categorizeInbound,
  rebillInbound,
  listPendingRebillSummary,
  billPendingRebills,
  listCustomerRebills,
  listInvoiceRebillProofs,
  invoiceLineSources,
  followReplacedLines,
  hasBilledLines,
  // Shared with the combined hours+re-bills orchestrator (#866).
  buildPendingRebillLineItems,
  stampBilledRebills,
  markInboundSupplierPayment,
  // expenses
  createExpense,
  getExpense,
  listExpenses,
  updateExpense,
  // constants
  DISPOSITIONS,
  MARKUP_TYPES,
  PAYMENT_METHODS,
  EXPENSE_KINDS,
  // unit-test surface
  _internal: { computeMarkupMinor, resolveMarkup, computeExpenseAmount, buildExpenseInsert, transformExpense, transformInbound, buildInboundLineItem, isInvoiceMutable, resolveTaxTreatment },
};
