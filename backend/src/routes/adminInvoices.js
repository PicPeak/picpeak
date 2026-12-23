/**
 * Admin → Invoices Routes
 *
 * Endpoint mounted at /api/admin/invoices. Surface:
 *   GET    /                            list (filter + sort + paginate)
 *   POST   /                            create (status=scheduled or sent)
 *   GET    /:id                         detail incl. line items + payments
 *   PUT    /:id                         update (only when not paid/cancelled)
 *   POST   /:id/send                    render PDF + queue email now
 *   POST   /:id/mark-paid               record a payment
 *   POST   /:id/send-reminder           manually trigger reminder ladder
 *   POST   /:id/cancel                  cancel a non-paid invoice
 *   GET    /:id/pdf                     preview / download PDF
 *   GET    /:id/payment-log             list payment log entries
 *   POST   /preview                     render PDF from unsaved payload
 *
 * Permissions: `bills.view` for reads, `bills.manage` for writes.
 * Global `bills` feature flag enforced at the route layer.
 */

const express = require('express');
const { capabilityEvidence } = require('../usage/capabilityEvidence');
const { body, param, query } = require('express-validator');
const multer = require('multer');
const path = require('path');
const fs = require('fs').promises;
const { adminAuth } = require('../middleware/auth');
const { requirePermission } = require('../middleware/permissions');
const { handleAsync, validateRequest, successResponse } = require('../utils/routeHelpers');
const { renumberLineItemPositions } = require('../utils/lineItemPositions');
const {
  LINE_KINDS, UNITS, PRICE_MODES, BOUND_TO, RATE_SOURCES,
  extendedLineColumns, lineItemToApi, lineItemFromPayload,
} = require('../utils/lineItemTotals');
const { getStoragePath } = require('../config/storage');
const invoiceService = require('../services/invoiceService');
const accountingHistory = require('../services/accountingHistory');
const expenseService = require('../services/expenseService');
const { requireFeatureFlag, isFeatureEnabled } = require('../middleware/requireFeatureFlag');
const { db } = require('../database/db');
const { canLinkCrmToEvent, ownsProject } = require('../middleware/ownership');
const { AppError } = require('../utils/errors');
const { frozenPaymentTerm } = require('../services/invoice/paymentTerm');
const { composePaymentTermSnapshot, computeDueDate, computeInvoiceTotals, ensureEventMatchesCustomer, isInvoiceEditable, resolveNetDaysForRow, UNISSUED_INVOICE_STATUSES } = require('../services/invoice/helpers');
const { toDateOnly } = require('../utils/dateOnly');
const { toIso, toStoredTimestamp, toTimestamp } = require('../utils/dateNormalize');
const { roundsVatDown, normaliseVatGbpRate } = require('../utils/vatAmount');

const router = express.Router();
// Re-bill proof endpoints (#866) are behind the incoming-invoices flag.
const requireIncoming = requireFeatureFlag('incomingInvoices', 'INCOMING_INVOICES_DISABLED');

// PR #603 review follow-up #2 — bound payment dates. `isISO8601()` alone
// accepts year 1900/9999; cash-basis revenue keys on paid_at, so a typo
// (2026→2226) would silently push a payment out of every dashboard window
// forever. Reject anything before 2000-01-01 or more than 30 days in the
// future (small future window covers value-date lag without allowing fat-
// finger years). Use as `.custom(isReasonablePaidAt)` after `.isISO8601()`.
function isReasonablePaidAt(value) {
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) throw new Error('Invalid payment date');
  const min = new Date('2000-01-01T00:00:00Z');
  const max = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000);
  if (d < min || d > max) {
    throw new Error('Payment date must be between 2000-01-01 and 30 days from now');
  }
  return true;
}

// Multer config for "import historical invoice" PDF uploads. Stored
// under storage/business-docs/invoice-imports/<year>/<filename> so
// imported files don't collide with the renderer's own output under
// storage/business-docs/invoice/<year>/. PDF-only, 10MB cap.
const importedInvoiceStorage = multer.diskStorage({
  destination: async (_req, _file, cb) => {
    const year = new Date().getFullYear();
    const dir = path.join(getStoragePath(), 'business-docs', 'invoice-imports', String(year));
    await fs.mkdir(dir, { recursive: true });
    cb(null, dir);
  },
  filename: (_req, file, cb) => {
    const ext = path.extname(file.originalname) || '.pdf';
    cb(null, `imported-${Date.now()}${ext}`);
  },
});
const importedInvoiceUpload = multer({
  storage: importedInvoiceStorage,
  // CVE-2026-82333: single unnamed `pdf` field only — no legitimate
  // array-indexed field names, so reject any bracket-index field name.
  limits: { fileSize: 10 * 1024 * 1024, fieldArrayIndexLimit: 0 },
  fileFilter: (_req, file, cb) => {
    if (file.mimetype === 'application/pdf') cb(null, true);
    else cb(new Error('Only PDF files are allowed for imported invoices'));
  },
});

async function requireBillsFlag(req, res, next) {
  try {
    const row = await db('feature_flags').where({ key: 'bills' }).first();
    const enabled = row && (row.value === true || row.value === 1 || row.value === '1');
    if (!enabled) return res.status(403).json({ error: 'Bills feature is disabled', code: 'BILLS_DISABLED' });
    next();
  } catch (err) { next(err); }
}

router.use(adminAuth);
router.use(requireBillsFlag);
router.use('/:id', require('../database/crmAccess').requireCrmDocument('invoices'));

function transformInvoice(i) {
  if (!i) return null;
  return {
    id: i.id,
    invoiceNumber: i.invoice_number,
    customerAccountId: i.customer_account_id,
    customer: {
      email: i.customer_email,
      displayName: i.customer_display_name,
      firstName: i.customer_first_name,
      lastName: i.customer_last_name,
      companyName: i.customer_company_name,
      // Passive customers (admin-only, no portal access) are
      // identified by a null password_hash. We expose just the
      // boolean — the hash itself is dropped here.
      isPassive: i.customer_password_hash == null,
      // No administrative emails (migration 300): the send action becomes
      // Issue — the document is issued (in the portal when the customer has access), no mail goes out.
      noAdminEmails: i.customer_no_admin_emails === true || i.customer_no_admin_emails === 1,
    },
    // Migration 140 — cross-document lineage UUID. See adminQuotes
    // transform for the rationale; lets the lineage card pull the
    // whole deal in one query.
    dealUuid: i.deal_uuid || null,
    sourceQuoteId: i.source_quote_id,
    sourceQuoteNumber: i.source_quote_number || null,
    // Migration 130 lineage: set by contractService.convertToInvoiceOnly
    // so BillDetailPage can render a "From contract" badge. The number
    // (e.g. LBM-C-2026-0010) comes from the src_contract JOIN; the id
    // is kept as a fallback for invoices generated before the JOIN
    // was wired in.
    sourceContractId: i.source_contract_id || null,
    sourceContractNumber: i.source_contract_number || null,
    eventId: i.event_id,
    // Migration 315: the project it was created in or attached to.
    projectId: i.project_id ?? null,
    language: i.language,
    currency: i.currency,
    issueDate: toDateOnly(i.issue_date),
    dueDate: toDateOnly(i.due_date),
    installmentIndex: i.installment_index,
    installmentTotal: i.installment_total,
    installmentLabel: i.installment_label,
    installmentTrigger: i.installment_trigger,
    status: i.status,
    scheduledSendAt: toIso(i.scheduled_send_at) || null,
    lastSendError: i.last_send_error || null,
    lastSendFailedAt: toIso(i.last_send_failed_at) || null,
    sentAt: i.sent_at,
    netAmountMinor: i.net_amount_minor,
    vatRate: i.vat_rate == null ? null : Number(i.vat_rate),
    // Snapshotted VAT code (migration 130) — the editor needs it to repopulate
    // VatRateSelect on edit; without it the dropdown falls back to rate-matching
    // and a custom-rate code is silently lost.
    vatCode: i.vat_code || null,
    // Migration 352 — GBP per unit of the invoice currency (UK invoices in
    // another currency only); null = no sterling VAT row.
    vatGbpRate: i.vat_gbp_rate == null ? null : Number(i.vat_gbp_rate),
    vatAmountMinor: i.vat_amount_minor,
    shippingAmountMinor: i.shipping_amount_minor,
    totalAmountMinor: i.total_amount_minor,
    paidAmountMinor: i.paid_amount_minor,
    paidAt: i.paid_at,
    paymentMethod: i.payment_method,
    paymentReference: i.payment_reference,
    reminderLevel: i.reminder_level,
    lastReminderSentAt: i.last_reminder_sent_at,
    lateFeeAmountMinor: i.late_fee_amount_minor,
    ccPdfEmail: i.cc_pdf_email,
    qrFormat: i.qr_format,
    pdfPath: i.pdf_path,
    businessBankAccountId: i.business_bank_account_id,
    paymentTermTemplateId: i.payment_term_template_id || null,
    // Split payment-term picker (migration 124). Two new FKs; the
    // editor prefers these. Both must be present for the new path to
    // engage server-side.
    paymentNetDaysTemplateId: i.payment_net_days_template_id || null,
    paymentTimingTemplateId: i.payment_timing_template_id || null,
    // Migration 126 — per-invoice Skonto opt-out. Editor surfaces
    // this as a checkbox so admin can suppress the discount for one
    // invoice without touching the template or global default.
    skontoDisabled: i.skonto_disabled === true || i.skonto_disabled === 1,
    // Monthly billing (migration 128). isMonthlyDraft=true marks the
    // accumulator the editor's banner + save-button-label react to.
    // monthlyPeriodStart/End drive the period banner on the customer
    // detail page and (later) the PDF header.
    isMonthlyDraft: i.is_monthly_draft === true || i.is_monthly_draft === 1,
    monthlyPeriodStart: toDateOnly(i.monthly_period_start),
    monthlyPeriodEnd: toDateOnly(i.monthly_period_end),
    // Storno wiring (migration 114). The four FK columns drive the
    // admin UI's banners + action gating:
    //  - kind: 'invoice' | 'storno' — defaults to 'invoice' for rows
    //    seeded before the column existed (legacy installs).
    //  - replacesInvoiceId: on a reissued invoice → original cancelled id.
    //  - cancelsInvoiceId: on a Storno row → invoice it reverses.
    //  - cancellationStornoId: on a cancelled original → Storno that
    //    cancelled it (so the detail view can link forward).
    kind: i.kind || 'invoice',
    replacesInvoiceId: i.replaces_invoice_id || null,
    cancelsInvoiceId: i.cancels_invoice_id || null,
    cancelsInvoiceNumber: i.cancels_invoice_number || null,
    cancellationStornoId: i.cancellation_storno_id || null,
    cancellationStornoNumber: i.cancellation_storno_number || null,
    // Inline event snapshot (migration 123). The editor binds to
    // these, the list page shows event_name as a column, and email
    // / tax-report rendering reads them in preference to the FK.
    eventName: i.event_name || null,
    eventDate: toDateOnly(i.event_date),
    eventTimeStart: i.event_time_start || null,
    eventTimeEnd: i.event_time_end || null,
    // `isImported` surfaces the historical-PDF flag to the admin UI
    // so the list / detail page can hide line-item editing on rows
    // that originated from a different billing system (migration 111).
    isImported: !!i.imported_pdf_path,
    createdAt: i.created_at,
    updatedAt: i.updated_at,
  };
}

function transformPaymentLog(p) {
  return {
    id: p.id,
    amountMinor: p.amount_minor,
    paidAt: p.paid_at,
    paymentMethod: p.payment_method,
    reference: p.reference,
    notes: p.notes,
    recordedByAdminId: p.recorded_by_admin_id,
    createdAt: p.created_at,
  };
}

const INVOICE_BODY_VALIDATORS = [
  body('customerAccountId').optional({ values: 'falsy' }).isInt({ min: 1 }),
  body('language').optional({ values: 'falsy' }).isString().isLength({ max: 8 }),
  body('currency').optional({ values: 'falsy' }).isString().isLength({ min: 3, max: 3 }),
  body('issueDate').optional({ values: 'falsy' }).isISO8601(),
  body('dueDate').optional({ values: 'falsy' }).isISO8601(),
  // isISO8601 also passes forms that name no instant ('2026-W45'), which would
  // be stored as no send date and turn the invoice into a draft.
  body('scheduledSendAt').optional({ values: 'falsy' }).isISO8601()
    .custom((value) => Number.isFinite(toTimestamp(value))).withMessage('scheduledSendAt is not a date and time'),
  body('installmentIndex').optional({ values: 'falsy' }).isInt({ min: 0 }),
  body('installmentTotal').optional({ values: 'falsy' }).isInt({ min: 1 }),
  body('installmentLabel').optional({ values: 'falsy' }).isString().isLength({ max: 128 }),
  body('installmentTrigger').optional({ values: 'falsy' }).isString().isLength({ max: 32 }),
  body('vatRate').optional({ values: 'falsy' }).isFloat({ min: 0, max: 100 }),
  // Migration 130 — the output VAT code the rate came from (null = custom rate).
  body('vatCode').optional({ nullable: true }).isString().isLength({ max: 16 }),
  // Migration 352 — GBP rate for a UK invoice in another currency.
  body('vatGbpRate').optional({ nullable: true }).isFloat({ gt: 0, max: 1000000 }),
  body('shippingAmountMinor').optional({ values: 'falsy' }).isInt({ min: 0 }),
  body('ccPdfEmail').optional({ values: 'falsy' }).isString().isLength({ max: 255 }),
  body('businessBankAccountId').optional({ values: 'falsy' }).isInt({ min: 1 }),
  body('qrFormat').optional({ values: 'falsy' }).isIn(['swiss', 'epc', 'none']),
  body('paymentTermTemplateId').optional({ values: 'falsy' }).isInt({ min: 1 }),
  // Split payment-term picker (migration 124). Both optional at the
  // validator level so legacy clients still work; the editor will
  // require them once it's updated.
  body('paymentNetDaysTemplateId').optional({ values: 'falsy' }).isInt({ min: 1 }),
  body('paymentTimingTemplateId').optional({ values: 'falsy' }).isInt({ min: 1 }),
  // Ad-hoc installments override (commit #6 of the deal_uuid PR).
  // When the array has ≥2 rows with percent>0, createInvoice routes
  // through spawnInstallmentInvoices (commit #4) and returns
  // invoiceIds[].
  body('installments').optional().isArray(),
  body('installments.*.label').optional({ values: 'falsy' }).isString().isLength({ max: 128 }),
  body('installments.*.percent').optional({ values: 'falsy' }).isFloat({ min: 0, max: 100 }),
  body('installments.*.trigger').optional({ values: 'falsy' }).isIn(['quote_accepted', 'before_event', 'after_event', 'after_delivery', 'fixed_date']),
  body('installments.*.offset_days').optional({ values: 'falsy' }).isInt(),
  body('skontoDisabled').optional().isBoolean(),
  // Inline event snapshot (migration 123). Mirrors quotes — kept
  // optional because standalone invoices may not have an event yet.
  // eventId links the invoice to a gallery event (FK) when created from
  // the event detail page; persisted by createInvoice (event_id).
  body('eventId').optional({ values: 'falsy' }).isInt({ min: 1 }),
  // projectId links the invoice to a project when created from the project
  // page (migration 315). Vetted in POST / (ownership, customer, flag).
  body('projectId').optional({ values: 'falsy' }).isInt({ min: 1 }),
  body('eventName').optional({ values: 'falsy' }).isString().isLength({ max: 255 }),
  body('eventDate').optional({ values: 'falsy' }).isISO8601(),
  body('eventTimeStart').optional({ values: 'falsy' }).isString().isLength({ max: 8 }),
  body('eventTimeEnd').optional({ values: 'falsy' }).isString().isLength({ max: 8 }),
  body('lineItems').optional({ values: 'falsy' }).isArray(),
  body('lineItems.*.description').optional({ values: 'falsy' }).isString().isLength({ min: 1, max: 1000 }),
  body('lineItems.*.quantity').optional({ values: 'falsy' }).isFloat({ min: 0 }),
  // Negative unit prices are allowed so admins can add manual
  // discount / Rabatt lines (e.g. "Treuerabatt -50,00 €"). The
  // service-layer total guard rejects invoices whose net goes below
  // zero — for credit notes, use Storno instead.
  body('lineItems.*.unitPriceMinor').optional({ values: 'falsy' }).isInt(),
  body('lineItems.*.discountPercent').optional({ values: 'falsy' }).isFloat({ min: 0, max: 100 }),
  // Migration 119: sub-item + details support. Cross-row constraints
  // (parent must exist, max 1 level deep) are enforced by the service
  // (validateLineItemHierarchy).
  body('lineItems.*.parentPosition').optional({ values: 'falsy' }).isInt({ min: 1 }),
  body('lineItems.*.detailsText').optional({ values: 'falsy' }).isString().isLength({ max: 2000 }),
  // Migration 220 (#1451). Invoices carry a quote's discount lines and units
  // over; optional add-ons don't exist on invoices.
  body('lineItems.*.lineKind').optional({ values: 'falsy' }).isIn(LINE_KINDS),
  body('lineItems.*.unit').optional({ values: 'falsy' }).isIn(UNITS),
  body('lineItems.*.priceMode').optional({ values: 'falsy' }).isIn(PRICE_MODES),
  body('lineItems.*.rateSource').optional({ values: 'falsy' }).isIn(RATE_SOURCES),
  body('lineItems.*.boundTo').optional({ values: 'falsy' }).isIn(BOUND_TO),
  body('lineItems.*.promotionSnapshot').optional({ nullable: true }).isObject(),
  // Pricing-factor snapshot on a factor-priced service line (#2440).
  body('lineItems.*.pricingFactors').optional({ nullable: true }).isObject(),
  // An option sub-line that adds to its parent's price (migration 371).
  body('lineItems.*.addsToParent').optional({ nullable: true }).isBoolean(),
  // The catalogue service a line came from (an integer column).
  body('lineItems.*.cataloguePresetId').optional({ nullable: true }).isInt({ min: 1, max: 2147483647 }),
];

function mapPayloadToService(body) {
  const out = {};
  const map = {
    customerAccountId: 'customerAccountId',
    sourceQuoteId: 'sourceQuoteId',
    eventId: 'eventId',
    projectId: 'projectId',
    language: 'language', currency: 'currency',
    issueDate: 'issueDate', dueDate: 'dueDate',
    scheduledSendAt: 'scheduledSendAt',
    installmentIndex: 'installmentIndex',
    installmentTotal: 'installmentTotal',
    installmentLabel: 'installmentLabel',
    installmentTrigger: 'installmentTrigger',
    vatRate: 'vatRate', vatCode: 'vatCode', vatGbpRate: 'vatGbpRate', shippingAmountMinor: 'shippingAmountMinor',
    ccPdfEmail: 'ccPdfEmail', businessBankAccountId: 'businessBankAccountId',
    qrFormat: 'qrFormat',
    eventName: 'eventName',
    eventDate: 'eventDate',
    eventTimeStart: 'eventTimeStart',
    eventTimeEnd: 'eventTimeEnd',
    paymentTermTemplateId: 'paymentTermTemplateId',
    paymentNetDaysTemplateId: 'paymentNetDaysTemplateId',
    paymentTimingTemplateId: 'paymentTimingTemplateId',
    skontoDisabled: 'skontoDisabled',
    // Ad-hoc installment plan from the InstallmentsPanel. When the
    // array has ≥2 entries with percent > 0, createInvoice routes
    // through spawnInstallmentInvoices (commit #4).
    installments: 'installments',
  };
  for (const [api, svc] of Object.entries(map)) {
    if (Object.prototype.hasOwnProperty.call(body, api)) out[svc] = body[api];
  }
  if (Array.isArray(body.lineItems)) {
    // Same contract as the quotes route: the editor's `position` is a stable
    // row id, so the payload's array order is the display order and is what
    // gets stored (#1452).
    out.lineItems = renumberLineItemPositions(body.lineItems.map(lineItemFromPayload));
  }
  return out;
}

// ---- list + read -----------------------------------------------------

router.get(
  '/',
  requirePermission('bills.view'),
  [
    query('status').optional({ values: 'falsy' }).isString(),
    query('customerAccountId').optional({ values: 'falsy' }).isInt({ min: 1 }),
    query('sourceQuoteId').optional({ values: 'falsy' }).isInt({ min: 1 }),
    query('unpaidOnly').optional({ values: 'falsy' }).isBoolean(),
    query('includeDrafts').optional({ values: 'falsy' }).isBoolean(),
    query('q').optional({ values: 'falsy' }).isString().isLength({ max: 255 }),
    query('sort').optional({ values: 'falsy' }).isIn(['newest', 'oldest', 'issue_asc', 'issue_desc', 'due_asc', 'due_desc', 'value_asc', 'value_desc', 'customer_asc', 'customer_desc']),
    query('page').optional({ values: 'falsy' }).isInt({ min: 1 }),
    query('pageSize').optional({ values: 'falsy' }).isInt({ min: 1, max: 100 }),
    // The project page's add window: whether each invoice may join this
    // project (projectService.invoiceAttachRefusal, the attach's own rule).
    // Answered only for a project the caller may work on: the rule reads
    // other projects unscoped.
    query('attachTo').optional({ values: 'falsy' }).isInt({ min: 1 }),
  ],
  handleAsync(async (req, res) => {
    validateRequest(req);
    const statusFilter = req.query.status
      ? String(req.query.status).split(',').map((s) => s.trim()).filter(Boolean)
      : [];
    const { rows, total, page, pageSize } = await invoiceService.listInvoices({
      filters: {
        status: statusFilter,
        customerAccountId: req.query.customerAccountId ? parseInt(req.query.customerAccountId, 10) : null,
        sourceQuoteId: req.query.sourceQuoteId ? parseInt(req.query.sourceQuoteId, 10) : null,
        unpaidOnly: req.query.unpaidOnly === 'true' || req.query.unpaidOnly === true,
        // Surface running monthly/manual accumulator drafts (hidden by
        // default per migration 128) when the Bills list explicitly asks.
        includeMonthlyDrafts: req.query.includeDrafts === 'true' || req.query.includeDrafts === true,
        q: req.query.q,
      },
      sort: req.query.sort || 'issue_desc',
      page: req.query.page ? parseInt(req.query.page, 10) : 1,
      pageSize: req.query.pageSize ? parseInt(req.query.pageSize, 10) : 25,
    });
    let invoices = rows.map(transformInvoice);
    const attachTo = req.query.attachTo ? parseInt(req.query.attachTo, 10) : null;
    if (attachTo && await isFeatureEnabled('projects') && await ownsProject(req.admin, attachTo)) {
      const { invoiceAttachRefusal } = require('../services/projectService');
      const refusals = [];
      for (const row of rows) refusals.push(await invoiceAttachRefusal(row, attachTo));
      invoices = invoices.map((inv, i) => ({ ...inv, attachRefusal: refusals[i]?.code || null }));
    }
    return successResponse(res, {
      invoices,
      pagination: { total, page, pageSize, totalPages: Math.ceil(total / pageSize) || 1 },
    });
  })
);

// Change history (migration 219): every change to this invoice, its line
// items and payments, with old and new values, oldest first.
router.get(
  '/:id/history',
  requirePermission('bills.view'),
  [param('id').isInt({ min: 1 })],
  handleAsync(async (req, res) => {
    validateRequest(req);
    const entries = await accountingHistory.listHistory('invoice', parseInt(req.params.id, 10));
    return successResponse(res, { entries });
  }),
);

// Tag each line that re-bills an incoming invoice with that document, so the
// detail page can link from the line to the supplier proof. Behind the
// incoming-invoices flag, like the Send dialog's proof list; bills.view.
async function lineItemsWithSources(invoiceId, lineItems) {
  const out = lineItems.map(lineItemToApi);
  if (!(await isFeatureEnabled('incomingInvoices'))) return out;
  const sources = await expenseService.invoiceLineSources(invoiceId);
  return out.map((li) => ({ ...li, sourceIncomingInvoice: sources.get(Number(li.id)) || null }));
}

router.get(
  '/:id',
  requirePermission('bills.view'),
  [param('id').isInt({ min: 1 })],
  handleAsync(async (req, res) => {
    validateRequest(req);
    const id = parseInt(req.params.id, 10);
    const data = await invoiceService.getInvoiceById(id);
    if (!data) return res.status(404).json({ error: 'Invoice not found' });
    // Resolve the effective Skonto percentage so the BillDetail
    // "Record payment" dialog can render the "Paid with Skonto"
    // checkbox + auto-fill the discounted amount (migration 126).
    // Reuses the same resolver the payment-check email path uses so
    // the two surfaces agree on whether the invoice qualifies.
    const skontoPercent = await invoiceService.resolveSkontoPercentForInvoice(data.invoice);
    const invoiceOut = transformInvoice(data.invoice);
    invoiceOut.skontoPercent = skontoPercent || null;
    const { stripePayments, stripeAlerts } = await require('../services/invoice/stripePayments').listAttemptsForInvoice(id);
    return successResponse(res, {
      invoice: invoiceOut,
      lineItems: await lineItemsWithSources(id, data.lineItems),
      payments: data.payments.map(transformPaymentLog),
      // A booking deposit booked here that was refunded or disputed since.
      depositAlerts: await require('../services/bookingDeposits').depositAlertsForInvoice(data.payments),
      stripePayments,
      stripeAlerts,
    });
  })
);

// ---- create + update -------------------------------------------------

// Why a new invoice may not join project `projectId`, or null when it may:
// - the feature is on;
// - the project is the caller's: created by them, or any for a super admin.
//   The rule the CRM access layer applies to project_id on an invoice insert
//   (crmAccess validateWrite), so it is refused here with a clear answer
//   rather than failing inside createInvoice. 404, so no existence oracle;
// - the customer is billed per event: a monthly or manual customer's lines go
//   into one shared draft (createInvoice → appendToMonthlyDraft), which no
//   single project can hold, so the link would silently drop;
// - it is not another customer's (projects hold one customer), adopting the
//   customer when the project has none yet.
async function projectLinkRefusal(req, projectId) {
  if (!(await isFeatureEnabled('projects'))) {
    return { status: 403, body: { error: 'Projects feature is disabled', code: 'PROJECTS_DISABLED' } };
  }
  const projectService = require('../services/projectService');
  const owned = await projectService.carriedProjectId(projectId, req.admin.id);
  const project = owned ? await db('projects').where({ id: owned }).first('id', 'customer_account_id') : null;
  // Not found, or not one the caller created: the same answer either way.
  if (!project) return { status: 404, body: { error: 'Project not found, or not one you created' } };
  const customer = await db('customer_accounts').where({ id: req.body.customerAccountId }).first('billing_cadence');
  if (customer && (customer.billing_cadence === 'monthly' || customer.billing_cadence === 'manual')) {
    return {
      status: 422,
      body: {
        error: 'This customer is billed monthly or by hand, so the invoice goes into their collected draft and cannot belong to one project. Create it without the project.',
        code: 'PROJECT_INVOICE_COLLECTED_BILLING',
      },
    };
  }
  // Last, because it writes: a project with no customer adopts this one, unless
  // something it holds is another customer's (holdProjectToCustomer is atomic,
  // so two invoices racing on an empty project cannot both win). Done before
  // the invoice exists, so a refused link never leaves an invoice behind.
  // The gallery the invoice is for has to be in the same project, or the
  // invoice would count in the gallery's project and not in this one.
  const eventId = parseInt(req.body.eventId, 10);
  if (eventId) {
    const event = await db('events').where({ id: eventId }).first('project_id');
    if (event?.project_id != null && Number(event.project_id) !== Number(project.id)) {
      return { status: 422, body: { error: 'That gallery belongs to another project', code: 'PROJECT_EVENT_MISMATCH' } };
    }
  }
  // Likewise the quote it is made from (the only source this route takes:
  // mapPayloadToService passes sourceQuoteId on), and anything else of that
  // quote's deal: the deal rolls up into its project, so the invoice would
  // count there as well as here. The deal is read unscoped.
  const sourceQuoteId = parseInt(req.body.sourceQuoteId, 10);
  if (sourceQuoteId) {
    const source = await db('quotes').where({ id: sourceQuoteId }).first('project_id', 'deal_uuid');
    const elsewhere = (source?.project_id != null && Number(source.project_id) !== Number(project.id))
      || (source?.deal_uuid && await projectService.dealProjectElsewhere(source.deal_uuid, project.id));
    if (elsewhere) {
      return { status: 422, body: { error: 'The quote it is made from, or its deal, belongs to another project', code: 'PROJECT_SOURCE_MISMATCH' } };
    }
  }
  const held = await projectService.holdProjectToCustomer(project.id, req.body.customerAccountId);
  if (!held) {
    return { status: 422, body: { error: 'That project belongs to a different customer', code: 'PROJECT_CUSTOMER_MISMATCH' } };
  }
  req.projectCustomerAdopted = held === 'adopted';
  return null;
}

router.post(
  '/',
  requirePermission('bills.manage'),
  [body('customerAccountId').isInt({ min: 1 }), ...INVOICE_BODY_VALIDATORS],
  handleAsync(async (req, res) => {
    validateRequest(req);
    const linkedEvent = parseInt(req.body.eventId, 10);
    // The CRM owner rule (canLinkCrmToEvent; the gallery's ⋯ menu offers
    // "Create invoice" on the same flag, can_link_crm).
    if (linkedEvent && !canLinkCrmToEvent(req.admin, await db('events').where({ id: linkedEvent }).first('id', 'created_by'))) {
      return res.status(403).json({ error: 'That event is not yours to link' });
    }
    const linkedProject = parseInt(req.body.projectId, 10);
    if (linkedProject) {
      const refusal = await projectLinkRefusal(req, linkedProject);
      if (refusal) return res.status(refusal.status).json(refusal.body);
    }
    // createInvoice always returns `{ invoiceIds: number[] }` —
    // single-installment / standalone case is a one-element array,
    // multi-installment is N (auto-routed through
    // spawnInstallmentInvoices). The response surfaces the first
    // invoice's payload (the one the editor redirects to) plus the
    // full id list so the editor can show "N invoices created".
    let created;
    try {
      created = await invoiceService.createInvoice(mapPayloadToService(req.body), req.admin.id);
    } catch (err) {
      // The invoice was refused after the project adopted its customer: give
      // the project back, so the next document for the right customer fits.
      if (linkedProject && req.projectCustomerAdopted) {
        await require('../services/projectService').releaseAdoptedCustomer(linkedProject, req.body.customerAccountId);
      }
      throw err;
    }
    const { invoiceIds } = created;
    if (linkedProject) {
      await require('../services/projectService').promoteInquiry(linkedProject);
    }
    const firstId = invoiceIds[0];
    const data = await invoiceService.getInvoiceById(firstId);
    return successResponse(res, {
      invoice: transformInvoice(data.invoice),
      lineItems: data.lineItems.map(lineItemToApi),
      invoiceIds,
    }, 201, 'Invoice created');
  })
);

// POST /import — attach a historical invoice PDF to a customer's
// account. Inserts a minimal invoice row whose `imported_pdf_path`
// points at the uploaded file. Every PDF endpoint (admin + customer)
// short-circuits the renderer when this column is populated, so the
// customer downloads the original document untouched.
//
// Use case: migrating from QuickBooks / Bexio / Xero — the admin
// keeps the legal records intact but the customer still sees a
// consolidated history in their portal.
//
// Form fields (multipart/form-data):
//   pdf                file (required, application/pdf, max 10MB)
//   customerAccountId  int (required)
//   invoiceNumber      string (required — admin types the original)
//   issueDate          ISO date (required)
//   dueDate            ISO date (optional, defaults to issueDate)
//   totalAmountMinor   int minor units (required)
//   currency           3-letter ISO (optional, default profile/CHF)
//   status             'sent' | 'paid' | 'overdue' (default 'sent')
//   paidAmountMinor    int (optional, for status='paid')
//   paidAt             ISO date (optional — the real historical payment
//                      date; defaults to issueDate, never import time)
//   language           string (optional, default 'de')
router.post(
  '/import',
  requirePermission('bills.manage'),
  importedInvoiceUpload.single('pdf'),
  [
    body('customerAccountId').isInt({ min: 1 }),
    body('invoiceNumber').isString().isLength({ min: 1, max: 64 }),
    body('eventName').optional({ values: 'falsy' }).isString().isLength({ max: 255 }),
    body('eventDate').optional({ values: 'falsy' }).isISO8601(),
    body('issueDate').isISO8601(),
    body('dueDate').optional({ values: 'falsy' }).isISO8601(),
    body('totalAmountMinor').isInt({ min: 0 }),
    body('currency').optional({ values: 'falsy' }).isString().isLength({ min: 3, max: 3 }),
    body('status').optional({ values: 'falsy' }).isIn(['sent', 'paid', 'overdue']),
    body('paidAmountMinor').optional({ values: 'falsy' }).isInt({ min: 0 }),
    body('paidAt').optional({ values: 'falsy' }).isISO8601().custom(isReasonablePaidAt),
    body('language').optional({ values: 'falsy' }).isString().isLength({ max: 8 }),
  ],
  handleAsync(async (req, res) => {
    validateRequest(req);
    if (!req.file) return res.status(400).json({ error: 'PDF file is required' });

    // Confirm the customer exists + has bills enabled (same gate as
    // the regular createInvoice).
    const customer = await db('customer_accounts').where({ id: req.body.customerAccountId }).first();
    if (!customer) {
      // Clean up the uploaded file so failed imports don't leave
      // orphans on disk.
      try { await fs.unlink(req.file.path); } catch (_) { /* ignore */ }
      return res.status(404).json({ error: 'Customer not found' });
    }
    if (customer.feature_bills === false || customer.feature_bills === 0 || customer.feature_bills === '0') {
      try { await fs.unlink(req.file.path); } catch (_) { /* ignore */ }
      return res.status(409).json({
        error: 'This customer has bills disabled',
        code: 'CUSTOMER_FEATURE_DISABLED',
      });
    }

    // Refuse duplicate invoice numbers — tax compliance requires
    // uniqueness within the issuer's books.
    const conflict = await db('invoices').where({ invoice_number: req.body.invoiceNumber }).first();
    if (conflict) {
      try { await fs.unlink(req.file.path); } catch (_) { /* ignore */ }
      return res.status(409).json({
        error: `Invoice number "${req.body.invoiceNumber}" already exists`,
        code: 'INVOICE_NUMBER_TAKEN',
      });
    }

    const totalMinor = parseInt(req.body.totalAmountMinor, 10);
    const status     = req.body.status || 'sent';
    // A paid import with no explicit paid amount means FULLY paid — default
    // paid_amount_minor to the total. The dashboard revenue windows sum
    // paid_amount_minor (not total), so a blank paid amount used to store 0
    // and the paid invoice contributed nothing to revenue.
    const explicitPaid = req.body.paidAmountMinor != null && String(req.body.paidAmountMinor) !== '';
    const paidMinor  = explicitPaid
      ? (parseInt(req.body.paidAmountMinor, 10) || 0)
      : (status === 'paid' ? totalMinor : 0);
    const issueDate  = req.body.issueDate;
    const dueDate    = req.body.dueDate || issueDate;
    // Imported docs are historical: their real send/payment dates are
    // the document's own dates, NOT the moment of import. Stamping
    // import-time here put year-old paid invoices inside the dashboard's
    // rolling "Revenue · last 30 days" window (which keys on paid_at).
    // Anchor to the historical date; let the admin override paid_at when
    // they know the exact payment date.
    const paidAt     = req.body.paidAt || issueDate;
    const currency   = (req.body.currency || customer.preferred_currency || 'CHF').toUpperCase();
    const language   = req.body.language || customer.preferred_language || 'de';

    const row = {
      invoice_number: req.body.invoiceNumber,
      customer_account_id: customer.id,
      source_quote_id: null,
      // No FK link on import — the event may predate picpeak. Store the
      // free-text snapshot only, mirroring createInvoice's event_name /
      // event_date columns (migration 107).
      event_id: null,
      event_name: req.body.eventName || null,
      event_date: req.body.eventDate || null,
      language,
      currency,
      issue_date: issueDate,
      due_date: dueDate,
      installment_index: 0,
      installment_total: 1,
      installment_label: null,
      installment_trigger: null,
      status,
      scheduled_send_at: null,
      sent_at: new Date(issueDate),
      net_amount_minor: totalMinor,         // imported docs lack a breakdown
      vat_rate: 0,                          // VAT info lives in the imported PDF
      vat_amount_minor: 0,
      shipping_amount_minor: 0,
      total_amount_minor: totalMinor,
      paid_amount_minor: paidMinor,
      paid_at: status === 'paid' ? new Date(paidAt) : null,
      // Store the path RELATIVE to STORAGE_PATH so the value survives
      // a host migration (Docker volume remount on a new host with a
      // different absolute path).
      imported_pdf_path: path.relative(getStoragePath(), req.file.path),
      // Its own term like every invoice (invoice/paymentTerm): the defaults.
      payment_term_snapshot: await frozenPaymentTerm(db),
      created_by_admin_id: req.admin.id,
      created_at: new Date(),
      updated_at: new Date(),
    };

    const inserted = await accountingHistory.auditedInsert(db, 'invoices', row, {
      actor: req.admin.id, source: 'invoice.import',
    });
    const invoiceId = inserted[0].id;
    capabilityEvidence(res, 'crm_invoice_import');

    return successResponse(res, {
      invoice: transformInvoice(await db('invoices').where({ id: invoiceId }).first()),
    }, 201, 'Invoice imported');
  })
);

// PUT — full re-save delegated through createInvoice's helper isn't
// straightforward (we keep the existing row). Implementing as a small
// inline shim that overrides scalars + replaces line items.
router.put(
  '/:id',
  requirePermission('bills.manage'),
  [
    param('id').isInt({ min: 1 }),
    ...INVOICE_BODY_VALIDATORS,
    // The line ids the editor loaded (see the stale check below).
    body('loadedLineIds').optional().isArray({ max: 2000 }),
    body('loadedLineIds.*').isInt({ min: 1 }),
  ],
  handleAsync(async (req, res) => {
    validateRequest(req);
    const id = parseInt(req.params.id, 10);
    const existing = await db('invoices').where({ id }).first();
    if (!existing) return res.status(404).json({ error: 'Invoice not found' });
    // A Storno mirrors the invoice it cancels and is never edited, also
    // while it waits to be sent.
    if (existing.kind === 'storno') {
      return res.status(409).json({ error: 'A Storno cannot be edited.', code: 'IS_STORNO' });
    }
    // Once an invoice has been sent to the customer it becomes a
    // legal record under CH/LI/DE/AT tax rules ("Rechnung ist
    // ausgestellt"). Modifying it in place would break the audit
    // trail — the correct workflow is to cancel the original +
    // issue a new one. Only invoices that have not left the system
    // remain editable: `scheduled`, and `pending_delivery`, which
    // is hidden from the customer and the books until "Mark delivered & send".
    if (!UNISSUED_INVOICE_STATUSES.has(existing.status)) {
      return res.status(409).json({
        error: `Cannot edit invoice with status '${existing.status}'. Sent invoices are locked — cancel and reissue if changes are needed.`,
        code: 'INVOICE_LOCKED',
      });
    }
    if (!isInvoiceEditable(existing)) {
      return res.status(409).json({
        error: 'This invoice already has a payment recorded. Cancel and reissue it if changes are needed.',
        code: 'INVOICE_LOCKED',
      });
    }
    const payload = mapPayloadToService(req.body);
    // A delivery invoice goes out with "Mark delivered & send", never by date.
    // Sending sets the issue date, and the release compares the due date with it.
    if (existing.status === 'pending_delivery' && (payload.scheduledSendAt
        || (payload.installmentTrigger && payload.installmentTrigger !== existing.installment_trigger)
        || (payload.issueDate && toDateOnly(payload.issueDate) !== toDateOnly(existing.issue_date)))) {
      return res.status(409).json({
        error: 'An invoice awaiting delivery is sent by marking it delivered. It cannot take a send date, an issue date or another trigger.',
        code: 'INVOICE_SENDS_ON_DELIVERY',
      });
    }
    // The checks above are reads; this makes the write lose to a send or a
    // payment that landed since, instead of changing what was just issued.
    const unchanged = { id, status: existing.status, paid_amount_minor: existing.paid_amount_minor };
    const lockedError = () => new AppError('This invoice was sent or paid in the meantime. Reload it.', 409, 'INVOICE_LOCKED');

    const history = { actor: req.admin.id, source: 'invoice.update' };
    // Configured lines carry an agreed specification and, for gallery items,
    // an explicit source-to-invoice-line billing stamp. The editor replaces
    // line IDs wholesale; use the correction workflow rather than destroying
    // that frozen record (also on SQLite with FK enforcement disabled).
    if ((Array.isArray(payload.lineItems) || payload.vatRate !== undefined || payload.vatCode !== undefined)
        && await db('invoice_line_items').where({ invoice_id: id }).whereNotNull('configuration_snapshot').first()) {
      return res.status(409).json({ error: 'This invoice contains frozen product specifications. Cancel and reissue it through the invoice correction workflow before changing its financial lines.', code: 'PRODUCT_SPECIFICATION_FROZEN' });
    }

    // Recompute totals if line items are present.
    let updates = { updated_at: new Date() };

    // Linked event and VAT code save with the checks createInvoice makes. The
    // customer is fixed once the invoice exists: monthly drafts, quote
    // lineage, installment siblings and re-billed proofs all hang off it, so
    // moving one invoice to another customer would split them.
    if (payload.customerAccountId
        && parseInt(payload.customerAccountId, 10) !== Number(existing.customer_account_id)) {
      return res.status(409).json({
        error: 'The customer of an existing invoice cannot be changed. Cancel this invoice and create a new one for the other customer.',
        code: 'INVOICE_CUSTOMER_LOCKED',
      });
    }
    const nextEventId = Object.prototype.hasOwnProperty.call(payload, 'eventId')
      ? (parseInt(payload.eventId, 10) || null) : existing.event_id;
    if (nextEventId !== (existing.event_id ?? null)) {
      if (nextEventId && !canLinkCrmToEvent(req.admin, await db('events').where({ id: nextEventId }).first('id', 'created_by'))) {
        return res.status(403).json({ error: 'That event is not yours to link' });
      }
      if (nextEventId) await ensureEventMatchesCustomer(nextEventId, existing.customer_account_id);
      updates.event_id = nextEventId;
    }
    if (Object.prototype.hasOwnProperty.call(payload, 'vatCode')) {
      updates.vat_code = payload.vatCode ? String(payload.vatCode).slice(0, 16) : null;
    }
    // The GBP rate of a UK invoice in another currency. A currency change
    // re-checks it, so a switch to GBP drops the rate.
    if (Object.prototype.hasOwnProperty.call(payload, 'vatGbpRate') || payload.currency !== undefined) {
      const { profile } = await require('../services/businessProfileService').getProfile();
      updates.vat_gbp_rate = normaliseVatGbpRate(
        Object.prototype.hasOwnProperty.call(payload, 'vatGbpRate') ? payload.vatGbpRate : existing.vat_gbp_rate,
        { countryCode: profile?.country_code, currency: payload.currency ?? existing.currency },
      );
    }
    const map = {
      language: 'language', currency: 'currency',
      issueDate: 'issue_date', dueDate: 'due_date',
      scheduledSendAt: 'scheduled_send_at',
      installmentIndex: 'installment_index',
      installmentTotal: 'installment_total',
      installmentLabel: 'installment_label',
      installmentTrigger: 'installment_trigger',
      vatRate: 'vat_rate', shippingAmountMinor: 'shipping_amount_minor',
      ccPdfEmail: 'cc_pdf_email', businessBankAccountId: 'business_bank_account_id',
      qrFormat: 'qr_format',
      // Per-invoice Skonto opt-out (migration 126).
      skontoDisabled: 'skonto_disabled',
      // Inline event snapshot (migration 123) — editable as long as
      // the invoice has not been issued (this route already gates on
      // that above).
      eventName: 'event_name',
      eventDate: 'event_date',
      eventTimeStart: 'event_time_start',
      eventTimeEnd: 'event_time_end',
    };
    for (const [api, col] of Object.entries(map)) {
      if (Object.prototype.hasOwnProperty.call(payload, api)) updates[col] = payload[api];
    }
    // A customer has one open monthly draft per currency and VAT rate
    // (migration 375). Moving a draft onto the key of another one would trip
    // the unique index; say so instead.
    if ((existing.is_monthly_draft === true || existing.is_monthly_draft === 1)
        && (updates.currency !== undefined || updates.vat_rate !== undefined)) {
      const taken = await db('invoices')
        .where({
          customer_account_id: existing.customer_account_id, is_monthly_draft: true, status: 'scheduled',
          currency: updates.currency ?? existing.currency,
        })
        .where('vat_rate', Math.round(Number(updates.vat_rate ?? existing.vat_rate ?? 0) * 100) / 100)
        .whereNot('id', id)
        .first('invoice_number');
      if (taken) {
        return res.status(409).json({
          error: `The customer's running bill ${taken.invoice_number} already uses this currency and VAT rate. Add the lines there instead.`,
          code: 'MONTHLY_DRAFT_KEY_TAKEN',
        });
      }
    }
    // Stored as ISO text, so the scheduler's comparison matches on SQLite too.
    // The editor sends a zone-less 'YYYY-MM-DDTHH:mm' cut from the stored UTC
    // value, so it is read as UTC: an unchanged save keeps the same instant.
    if (Object.prototype.hasOwnProperty.call(updates, 'scheduled_send_at')) {
      updates.scheduled_send_at = toStoredTimestamp(updates.scheduled_send_at);
      // A new send date releases an invoice held after its date passed.
      if (updates.scheduled_send_at && existing.send_held_at) updates.send_held_at = null;
    }
    // Editing an unissued invoice clears any prior scheduled-send failure
    // marker so stale error banners disappear and the invoice re-enters the
    // front of the scheduler queue.
    if (existing.last_send_error || existing.last_send_failed_at) {
      updates.last_send_error = null;
      updates.last_send_failed_at = null;
    }
    // Payment-term selection: re-snapshot the template when the admin
    // changes it. Mirrors createInvoice — once the column is set the
    // PDF renderer prefers it over the source-quote fallback.
    if (Object.prototype.hasOwnProperty.call(payload, 'paymentTermTemplateId')) {
      const id = parseInt(payload.paymentTermTemplateId, 10);
      if (id) {
        const tpl = await db('payment_term_templates').where({ id }).first();
        if (tpl) {
          updates.payment_term_template_id = tpl.id;
          updates.payment_term_snapshot = composePaymentTermSnapshot(tpl, tpl);
        }
      } else {
        // Explicit clear — admin picked "no template".
        updates.payment_term_template_id = null;
        updates.payment_term_snapshot = null;
      }
    }

    // Migration 124 — split payment-term picker. When both new FKs are
    // present, prefer them and re-compose the snapshot from the pair.
    // The editor sends both together so we don't have to handle the
    // half-set case; it stays a noop here when only one is supplied.
    if (
      Object.prototype.hasOwnProperty.call(payload, 'paymentNetDaysTemplateId')
      && Object.prototype.hasOwnProperty.call(payload, 'paymentTimingTemplateId')
    ) {
      const netDaysId = parseInt(payload.paymentNetDaysTemplateId, 10);
      const timingId = parseInt(payload.paymentTimingTemplateId, 10);
      if (netDaysId && timingId) {
        const [netDays, timing] = await Promise.all([
          db('payment_net_days_templates').where({ id: netDaysId }).first(),
          db('payment_timing_templates').where({ id: timingId }).first(),
        ]);
        if (netDays && timing) {
          updates.payment_net_days_template_id = netDays.id;
          updates.payment_timing_template_id = timing.id;
          // Clear the legacy FK — the editor is moving off it.
          updates.payment_term_template_id = null;
          updates.payment_term_snapshot = composePaymentTermSnapshot(netDays, timing);
        }
      } else {
        // Explicit clear — admin emptied both.
        updates.payment_net_days_template_id = null;
        updates.payment_timing_template_id = null;
        updates.payment_term_snapshot = null;
      }
    }

    // Stored resolved, as on create (invoice/paymentTerm): a cleared term
    // takes the quote's and the defaults once, not on every render.
    if (Object.prototype.hasOwnProperty.call(updates, 'payment_term_snapshot')) {
      updates.payment_term_snapshot = await frozenPaymentTerm(db, {
        snapshot: updates.payment_term_snapshot, sourceQuoteId: existing.source_quote_id,
      });
    }

    // A delivery invoice's due date stays machine-set until someone changes
    // it, so marking delivered can still re-anchor it. Keep it on the formula
    // when the payment term moves underneath it.
    if (existing.status === 'pending_delivery' && Object.prototype.hasOwnProperty.call(updates, 'payment_term_snapshot')
        && (!payload.dueDate || toDateOnly(payload.dueDate) === toDateOnly(existing.due_date))) {
      const dueAfter = (netDays) => computeDueDate(new Date(toDateOnly(existing.issue_date)), netDays).toISOString().slice(0, 10);
      if (toDateOnly(existing.due_date) === dueAfter(await resolveNetDaysForRow(existing))) {
        updates.due_date = dueAfter(await resolveNetDaysForRow({ ...existing, ...updates }));
      }
    }

    if (Array.isArray(payload.lineItems)) {
      // Recompute everything authoritatively. Migration 119 — sub-
      // items don't roll into net directly; parent totals auto-
      // resolve from priced sub-items via resolveParentTotalsFromSubItems
      // (shared helper in quoteService._internal).
      const items = payload.lineItems.map((li, idx) => {
        const qty = Number(li.quantity || 1);
        const unit = parseInt(li.unit_price_minor, 10) || 0;
        const disc = Number(li.discount_percent || 0);
        const lineTotal = Math.round(Math.round(qty * unit) * (1 - disc / 100));
        const isSubItem = li.parent_position != null && li.parent_position !== '';
        return {
          position: parseInt(li.position, 10) || (idx + 1),
          quantity: qty,
          description: String(li.description || ''),
          unit_price_minor: unit,
          discount_percent: disc,
          line_total_minor: lineTotal,
          parent_position: isSubItem ? parseInt(li.parent_position, 10) : null,
          details_text: li.details_text || null,
          // Migration 220 — keep line kind, unit, rate + promotion on edit.
          ...extendedLineColumns(li, { invoice: true }),
        };
      });
      const vatRate = Number(payload.vatRate ?? existing.vat_rate ?? 0);
      const shipping = parseInt(payload.shippingAmountMinor ?? existing.shipping_amount_minor ?? 0, 10);
      // Optional sub-cent reconciliation (crm_invoice_round_total), as on
      // create: the editor shows it, so the saved net must follow it too.
      const { netMinor: net, vatMinor: vatAmount } = computeInvoiceTotals(items, {
        vatRate,
        shippingMinor: shipping,
        roundTotal: (await require('../utils/appSettings').getAppSetting('crm_invoice_round_total', false)) === true,
        roundVatDown: await roundsVatDown(),
      });
      updates.net_amount_minor = net;
      updates.vat_amount_minor = vatAmount;
      updates.vat_rate = vatRate;
      updates.shipping_amount_minor = shipping;
      updates.total_amount_minor = net + vatAmount + shipping;

      // Negative line items (Rabatt) are allowed, but the resulting
      // invoice total must not go below zero. Credit notes belong in
      // the Storno path, not in regular invoice edits.
      if (updates.total_amount_minor < 0) {
        return res.status(400).json({
          error: 'Invoice total cannot be negative. To issue a credit note, cancel the original invoice with Storno.',
          code: 'INVOICE_TOTAL_NEGATIVE',
        });
      }

      const quoteService = require('../services/quoteService');
      const { validateLineItemHierarchy, insertLineItemsHierarchical } = quoteService._internal;
      await db.transaction(async (trx) => {
        if (!(await accountingHistory.auditedUpdate(trx, 'invoices', unchanged, updates, history))) throw lockedError();
        const previousLineIds = new Set((await trx('invoice_line_items').where({ invoice_id: id }).select('id')).map((r) => Number(r.id)));
        // An editor that missed a save in between (a second tab, a double
        // click) sends line ids the invoice no longer has. With re-billed
        // costs on the lines it cannot say which line is which, so refuse
        // rather than lose or release a cost that is still on the invoice.
        const stale = payload.lineItems.some((li) => li.configuration_source_line_id != null
          && !previousLineIds.has(Number(li.configuration_source_line_id)));
        // A line added while the editor was open (a re-bill appended to a
        // monthly draft) is in neither list the editor sent, so the save
        // would delete it and release its cost without anyone seeing it.
        // The editor sends the line ids it loaded; refuse when a re-billed
        // line exists that it never saw. A caller that omits the list keeps
        // the older behaviour: the removed line's cost goes back to pending.
        const loadedLineIds = Array.isArray(req.body.loadedLineIds)
          ? new Set(req.body.loadedLineIds.map(Number))
          : null;
        const unseenLineIds = loadedLineIds
          ? [...previousLineIds].filter((lineId) => !loadedLineIds.has(lineId))
          : [];
        if ((stale && await expenseService.hasBilledLines(trx, id, previousLineIds))
          || (unseenLineIds.length > 0 && await expenseService.hasBilledLines(trx, id, unseenLineIds))) {
          throw new AppError('This invoice was changed in another window. Reload it, then save again.', 409, 'INVOICE_LINES_CHANGED');
        }
        await accountingHistory.auditedDelete(trx, 'invoice_line_items', { invoice_id: id }, history);
        if (items.length > 0) {
          validateLineItemHierarchy(items);
          await insertLineItemsHierarchical(trx, 'invoice_line_items', 'invoice_id', id, items, history);
        }
        // The lines got new ids: keep each re-billed incoming invoice (and
        // expense) on the line it is billed on, and release the ones whose
        // line was removed. The editor sends each kept line's old id;
        // positions are unique per invoice.
        if (!stale) {
          const newIdAt = new Map((await trx('invoice_line_items').where({ invoice_id: id }).select('id', 'position'))
            .map((r) => [Number(r.position), Number(r.id)]));
          const idMap = new Map();
          payload.lineItems.forEach((li, idx) => {
            if (li.configuration_source_line_id == null) return; // a new line
            const newId = newIdAt.get(items[idx].position);
            if (newId != null) idMap.set(Number(li.configuration_source_line_id), newId);
          });
          await expenseService.followReplacedLines(trx, id, previousLineIds, idMap, history);
        }
      });
    } else if (!(await accountingHistory.auditedUpdate(db, 'invoices', unchanged, updates, history))) {
      throw lockedError();
    }

    const data = await invoiceService.getInvoiceById(id);
    return successResponse(res, {
      invoice: transformInvoice(data.invoice),
      lineItems: await lineItemsWithSources(id, data.lineItems),
    }, 200, 'Invoice updated');
  })
);

// ---- send / pay / remind / cancel ------------------------------------

// Re-bill proofs attached to this (not-yet-sent) invoice + the resolved attach
// default — powers the Send dialog's per-file proof selection (#866). Behind the
// incoming-invoices flag; bills.view since it's part of the invoice send flow.
router.get(
  '/:id/rebill-proofs',
  requireIncoming,
  requirePermission('bills.view'),
  [param('id').isInt({ min: 1 })],
  handleAsync(async (req, res) => {
    validateRequest(req);
    return successResponse(res, await expenseService.listInvoiceRebillProofs(parseInt(req.params.id, 10)));
  })
);

router.post(
  '/:id/send',
  requirePermission('bills.manage'),
  [
    param('id').isInt({ min: 1 }),
    // Optional per-file re-bill proof selection (#866). Array of inbound
    // document ids the admin chose to attach; omitted → resolved default.
    body('proofInboundIds').optional({ nullable: true }).isArray(),
    body('proofInboundIds.*').isInt({ min: 1 }),
  ],
  handleAsync(async (req, res) => {
    validateRequest(req);
    const proofInboundIds = Array.isArray(req.body.proofInboundIds)
      ? req.body.proofInboundIds.map((n) => parseInt(n, 10)).filter(Number.isInteger)
      : undefined;
    // The admin's Send button is the one caller that may re-send an invoice
    // that is already out (the "Resend" action).
    const result = await invoiceService.sendInvoice(parseInt(req.params.id, 10), req.admin.id, { proofInboundIds, allowResend: true });
    // A double click that waited for the first send reports that send, not one of its own.
    return successResponse(res, { sent: !!result?.sent, alreadySent: !!result?.alreadySent });
  })
);

router.post(
  '/:id/mark-paid',
  requirePermission('bills.manage'),
  [
    param('id').isInt({ min: 1 }),
    body('amountMinor').isInt({ min: 1 }),
    body('paidAt').optional({ values: 'falsy' }).isISO8601().custom(isReasonablePaidAt),
    body('paymentMethod').optional({ values: 'falsy' }).isString().isLength({ max: 64 }),
    body('reference').optional({ values: 'falsy' }).isString().isLength({ max: 128 }),
    body('notes').optional({ values: 'falsy' }).isString().isLength({ max: 5000 }),
    body('skontoApplied').optional().isBoolean(),
  ],
  handleAsync(async (req, res) => {
    validateRequest(req);
    const result = await invoiceService.markPaid(parseInt(req.params.id, 10), {
      amountMinor: req.body.amountMinor,
      paidAt: req.body.paidAt,
      paymentMethod: req.body.paymentMethod,
      reference: req.body.reference,
      notes: req.body.notes,
      skontoApplied: req.body.skontoApplied,
    }, req.admin.id);
    return successResponse(res, result);
  })
);

router.post(
  '/:id/send-reminder',
  requirePermission('bills.manage'),
  [
    param('id').isInt({ min: 1 }),
    body('level').optional({ values: 'falsy' }).isInt({ min: 1, max: 2 }),
  ],
  handleAsync(async (req, res) => {
    validateRequest(req);
    const result = await invoiceService.sendReminder(
      parseInt(req.params.id, 10),
      req.body.level || null,
      req.admin.id
    );
    return successResponse(res, result, 200, 'Reminder sent');
  })
);

// Test the admin payment-check email manually — bypasses the 24h
// throttle so the admin can verify the full flow (email → token
// page → action recorded) without waiting for the invoice to age
// past its reminder threshold. Only operates on sent/overdue
// invoices (same gate as the scheduled path).
router.post(
  '/:id/test-payment-check',
  requirePermission('bills.manage'),
  [param('id').isInt({ min: 1 })],
  handleAsync(async (req, res) => {
    validateRequest(req);
    const result = await invoiceService.queuePaymentCheckEmail(
      parseInt(req.params.id, 10),
      { skipThrottle: true, actor: req.admin.id }
    );
    if (!result.sent) {
      return res.status(409).json({
        error: `Payment-check email not sent: ${result.reason}`,
        code: 'PAYMENT_CHECK_NOT_SENT',
        reason: result.reason,
      });
    }
    return successResponse(res, result, 200, 'Test payment-check email queued');
  })
);

// Cancel + reissue — atomically cancels the existing invoice and
// creates a fresh scheduled duplicate with a new sequential number,
// linked via replaces_invoice_id (migration 114). The PDF renderer
// stamps "Bezug: Ersetzt Rechnung R-XXXX vom DATE" on the new
// invoice so the customer + auditors can trace the chain.
router.post(
  '/:id/reissue',
  requirePermission('bills.manage'),
  [param('id').isInt({ min: 1 })],
  handleAsync(async (req, res) => {
    validateRequest(req);
    const result = await invoiceService.reissueInvoice(parseInt(req.params.id, 10), req.admin.id);
    return successResponse(res, result, 201, 'Invoice reissued');
  })
);

// Release a pending_delivery invoice — photographer has confirmed
// delivery and wants the final installment to fire now.
router.post(
  '/:id/release-for-delivery',
  requirePermission('bills.manage'),
  [param('id').isInt({ min: 1 })],
  handleAsync(async (req, res) => {
    validateRequest(req);
    const result = await invoiceService.releaseForDelivery(parseInt(req.params.id, 10), req.admin.id);
    return successResponse(res, result, 200, 'Delivery invoice released');
  })
);

router.post(
  '/:id/cancel',
  requirePermission('bills.manage'),
  [param('id').isInt({ min: 1 })],
  handleAsync(async (req, res) => {
    validateRequest(req);
    // Service returns { cancelled, stornoId } — pass through so the
    // frontend can show "Storno S-XXXX wurde erzeugt" feedback
    // when the invoice was already issued (vs. silent soft-cancel
    // on drafts).
    const result = await invoiceService.cancelInvoice(parseInt(req.params.id, 10), req.admin.id);
    return successResponse(res, result);
  })
);

// ---- PDF -------------------------------------------------------------

router.get(
  '/:id/pdf',
  requirePermission('bills.view'),
  [param('id').isInt({ min: 1 })],
  handleAsync(async (req, res) => {
    validateRequest(req);
    const id = parseInt(req.params.id, 10);
    // A sent invoice opens the file that went out; a scheduled one renders live.
    const buf = await invoiceService.getInvoicePdfBuffer(id);
    // Build a useful filename: `<invoiceNumber>_<customerName>.pdf`.
    // The number + customer come from a small joined fetch; we
    // already loaded everything inside renderInvoicePdfBuffer, but
    // re-fetching here keeps the route a thin shim over the
    // service rather than reaching inside its internals.
    const { buildPdfFilename } = require('../utils/pdfFilename');
    const { buildContentDisposition } = require('../utils/filenameSanitizer');
    const inv = await db('invoices').where({ id }).first();
    const customer = inv ? await db('customer_accounts').where({ id: inv.customer_account_id }).first() : null;
    const filename = buildPdfFilename({
      docNumber: inv?.invoice_number,
      customer,
      fallback: `invoice-${id}`,
    });
    res.set('Content-Type', 'application/pdf');
    res.set('Content-Disposition', buildContentDisposition(filename, 'inline'));
    res.send(buf);
  })
);

router.post(
  '/preview',
  requirePermission('bills.manage'),
  INVOICE_BODY_VALIDATORS,
  handleAsync(async (req, res) => {
    validateRequest(req);
    const payload = mapPayloadToService(req.body);
    const buf = await invoiceService.renderInvoicePdfFromPayload(payload);
    // Preview is unsaved — there's no invoice_number yet. Look up
    // the customer so the filename still reflects who the invoice
    // is for; the number segment falls back to "invoice-preview".
    const { buildPdfFilename } = require('../utils/pdfFilename');
    const { buildContentDisposition } = require('../utils/filenameSanitizer');
    const customer = payload.customerAccountId
      ? await db('customer_accounts').where({ id: payload.customerAccountId }).first()
      : null;
    const filename = buildPdfFilename({
      docNumber: null,
      customer,
      fallback: 'invoice-preview',
    });
    res.set('Content-Type', 'application/pdf');
    res.set('Content-Disposition', buildContentDisposition(filename, 'inline'));
    res.send(buf);
  })
);

router.get(
  '/:id/payment-log',
  requirePermission('bills.view'),
  [param('id').isInt({ min: 1 })],
  handleAsync(async (req, res) => {
    validateRequest(req);
    const data = await invoiceService.getInvoiceById(parseInt(req.params.id, 10));
    if (!data) return res.status(404).json({ error: 'Invoice not found' });
    return successResponse(res, { payments: data.payments.map(transformPaymentLog) });
  })
);

router.post(
  '/:id/stripe-payments/:attemptId/reconcile',
  requirePermission('bills.manage'),
  [param('id').isInt({ min: 1 }), param('attemptId').isInt({ min: 1 })],
  handleAsync(async (req, res) => {
    validateRequest(req);
    const result = await require('../services/invoice/stripePayments').reconcileAttemptByAdmin(
      parseInt(req.params.id, 10),
      parseInt(req.params.attemptId, 10),
      req.admin.id,
    );
    return successResponse(res, result);
  })
);

router.post(
  '/:id/stripe-payments/:attemptId/acknowledge',
  requirePermission('bills.manage'),
  [param('id').isInt({ min: 1 }), param('attemptId').isInt({ min: 1 })],
  handleAsync(async (req, res) => {
    validateRequest(req);
    const result = await require('../services/invoice/stripePayments').acknowledgeAttention(
      parseInt(req.params.id, 10),
      parseInt(req.params.attemptId, 10),
      req.admin.id,
    );
    return successResponse(res, result);
  })
);

module.exports = router;
