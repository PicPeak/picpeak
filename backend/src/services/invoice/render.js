const { db } = require('../../database/db');
const { getAppSetting } = require('../../utils/appSettings');
const { AppError } = require('../../utils/errors');
const businessProfileService = require('../businessProfileService');
const { buildIssuerBlock, buildRecipientBlock } = require('../_renderContext');
const pdfService = require('../pdfService');
const { ensureInt, ensureNumber } = require('../../utils/numericHelpers');
const {
  vatGbpMinorFor, normaliseVatGbpRate, latePaymentCompensationPounds,
} = require('../../utils/vatAmount');
const { isUnitedKingdom, isIreland } = require('../../utils/postalAddress');
const { isBusinessCustomer } = require('../../utils/customerKind');
const { parsePromotionSnapshot } = require('../../utils/lineItemTotals');
const { readStoredDocumentPdf } = require('../../utils/storedDocumentPdf');
const { computeInvoiceTotals, parseJsonObject } = require('./helpers');
const { isFrozenTerm } = require('./paymentTerm');
const { getInvoiceById } = require('./queries');


async function buildInvoiceRenderContext(invoice, lineItems) {
  const { profile } = await businessProfileService.getProfile();
  const customer = await db('customer_accounts').where({ id: invoice.customer_account_id }).first();
  const bank = invoice.business_bank_account_id
    ? await db('business_bank_accounts').where({ id: invoice.business_bank_account_id }).first()
    : await businessProfileService.resolveBankAccountForCurrency(invoice.currency);

  // Resolve the PDF logo to a verified absolute disk path. The
  // helper exhaustively tries:
  //   1. business_profile.logo_path
  //   2. app_settings.branding_logo_path  (absolute multer path)
  //   3. app_settings.branding_logo_url   (URL path)
  // …and for each, generates ~7 candidate disk locations before
  // giving up. Returns null + logs a detailed warning when nothing
  // resolves. Already-verified path means the renderer never has
  // to second-guess.
  const { resolveLogoFile } = require('../../utils/resolveLogoFile');
  const resolvedLogoPath = await resolveLogoFile(profile);

  // QR format resolution order (per-invoice override → profile
  // default → none) gated by the global enable toggle. The earlier
  // version had an operator-precedence bug that effectively dropped
  // the profile default; this rewrites it as plain if/else for
  // readability + correctness.
  const qrGloballyEnabled = (await getAppSetting('crm_invoices_qr_enabled')) !== false;
  let resolvedQrFormat = 'none';
  if (qrGloballyEnabled) {
    resolvedQrFormat = invoice.qr_format || profile?.default_qr_format || 'none';
  }

  // Resolve the payment-term snapshot to thread Skonto + net-days into
  // the PDF's "Zahlungsbedingungen" block. A frozen snapshot (every
  // invoice made since migration 374) is the whole term. Without the
  // marker, three sources, in priority order:
  //   1. The invoice's OWN snapshot (migration 113 — set when admin
  //      picks a template directly in the New Invoice form).
  //   2. The originating quote's snapshot, if this invoice was
  //      created from one.
  //   3. The global CRM defaults (settings tab) — `crm_invoices_*`.
  // Both layers above are wrapped in `paymentTerm` exactly as
  // quoteService builds it so pdfService.drawPaymentBlock renders
  // the same block on both document types.
  let paymentTerm = null;
  // An invoice's own term, frozen when it was created (invoice/paymentTerm):
  // shown as it is. The fallbacks below run only for a snapshot without the
  // marker, and behave as before.
  const ownTerm = parseJsonObject(invoice.payment_term_snapshot);
  const frozenTerm = isFrozenTerm(ownTerm);

  // Invoice-level snapshot wins when set.
  if (frozenTerm) {
    paymentTerm = {
      description: ownTerm.description,
      netDays: ownTerm.net_days,
      skontoPercent: ownTerm.skonto_percent,
      skontoWithinDays: ownTerm.skonto_within_days,
    };
  } else if (invoice.payment_term_snapshot) {
    const snapshot = parseJsonObject(invoice.payment_term_snapshot);
    if (snapshot) {
      paymentTerm = {
        description: snapshot.description,
        netDays: snapshot.net_days,
        skontoPercent: snapshot.skonto_percent,
        skontoWithinDays: snapshot.skonto_within_days,
      };
    }
  }

  // Load the source quote once — used for the payment-term snapshot
  // fallback AND for the "Bezug: Angebot Q-..." reference line on
  // the invoice PDF. We deliberately keep invoice numbers on a
  // strict monotonic sequence (tax compliance) and surface the link
  // as a text reference rather than mirroring the number.
  let sourceQuote = null;
  if (invoice.source_quote_id) {
    sourceQuote = await db('quotes').where({ id: invoice.source_quote_id }).first();
    if (!paymentTerm && sourceQuote?.payment_term_snapshot) {
      const snapshot = parseJsonObject(sourceQuote.payment_term_snapshot);
      if (snapshot) {
        paymentTerm = {
          description: snapshot.description,
          netDays: snapshot.net_days,
          skontoPercent: snapshot.skonto_percent,
          skontoWithinDays: snapshot.skonto_within_days,
        };
      }
    }
  }
  // Globally-default Skonto values, always loaded. Used either to
  // FILL a partial source-quote snapshot OR to seed the whole
  // paymentTerm when there's no source quote. Both reads survive
  // missing rows (returns null), unset values (NaN guarded), and
  // string-encoded numbers from app_settings.
  const defaultSkontoPercentRaw = await getAppSetting('crm_invoices_skonto_percent_default');
  const defaultSkontoDaysRaw = await getAppSetting('crm_invoices_skonto_business_days');
  const defaultSkontoPercent = Number.isFinite(Number(defaultSkontoPercentRaw)) && Number(defaultSkontoPercentRaw) > 0
    ? Number(defaultSkontoPercentRaw) : null;
  const defaultSkontoDays = Number.isFinite(Number(defaultSkontoDaysRaw)) && Number(defaultSkontoDaysRaw) > 0
    ? parseInt(defaultSkontoDaysRaw, 10) : null;

  if (frozenTerm) {
    // Resolved when the invoice was made; nothing to fill.
  } else if (paymentTerm) {
    // The source quote's snapshot may carry only some of the Skonto
    // fields (e.g. when the template predates Skonto support); fill
    // missing parts from the global defaults so the PDF still shows
    // the row whenever there's enough info to render it.
    if (paymentTerm.skontoPercent == null && defaultSkontoPercent != null) {
      paymentTerm.skontoPercent = defaultSkontoPercent;
    }
    if (paymentTerm.skontoWithinDays == null && defaultSkontoDays != null) {
      paymentTerm.skontoWithinDays = defaultSkontoDays;
    }
  } else {
    // Ad-hoc invoice (no source quote). Build the paymentTerm from
    // the global defaults. Renders only when BOTH percent + days are
    // set + > 0 (pdfService.drawPaymentBlock guards on that).
    paymentTerm = {
      description: null,
      netDays: 30,
      skontoPercent: defaultSkontoPercent,
      skontoWithinDays: defaultSkontoDays,
    };
  }

  // Per-invoice Skonto opt-out (migration 126). The
  // `resolveSkontoPercentForInvoice` helper above already respects
  // this for payment-tracking surfaces, but the PDF render path was
  // assembling `paymentTerm.skontoPercent/Days` from the snapshot or
  // global defaults and ignoring the flag — so ticking "Disable
  // Skonto" on the invoice cleared it from "Paid with Skonto" buttons
  // but still printed the discount row on the PDF. Zero out both
  // fields here so pdfService.drawPaymentBlock's
  // `paymentTerm?.skontoPercent && paymentTerm?.skontoWithinDays`
  // guard suppresses the row. The per-customer opt-out (migration 112)
  // is honoured here too — a customer flagged skonto_disabled never
  // prints the discount row, mirroring resolveSkontoPercentForInvoice.
  if (invoice.skonto_disabled || customer?.skonto_disabled) {
    paymentTerm.skontoPercent = null;
    paymentTerm.skontoWithinDays = null;
  }

  // Global date format from Settings → General (general_date_format).
  // Stored as JSON `{ format, locale }`; missing or malformed entries
  // fall back to DD.MM.YYYY in the renderer.
  let dateFormat = null;
  try {
    const raw = await getAppSetting('general_date_format');
    if (raw && typeof raw === 'object' && raw.format) dateFormat = raw;
    else if (typeof raw === 'string' && raw.trim()) dateFormat = { format: raw.trim() };
  } catch (_) { /* fall back to default */ }

  // Sub-cent reconciliation (crm_invoice_round_total). "Betrag Netto"
  // shows the sum of the visible line totals so it foots with the items;
  // the stored net may be the clean (rounded-once) value, and the gap is
  // shown as a "Rundung" row. Legacy/unrounded invoices have equal
  // values ⇒ adjustment 0, no row. Suppressed on Storno/Mahnung: those
  // negate the stored net and flip line-total signs at render, so the
  // forward "storedNet − Σ lines" derivation doesn't apply.
  const isReversalDoc = invoice.kind === 'storno' || invoice.kind === 'mahnung';
  const displayedNetMinor = isReversalDoc
    ? ensureInt(invoice.net_amount_minor)
    : lineItems.reduce(
      (s, li) => (li.parent_line_item_id == null && (li.parent_position == null || li.parent_position === '')
        ? s + ensureInt(li.line_total_minor) : s),
      0,
    );
  const roundingAdjustmentMinor = isReversalDoc
    ? 0
    : ensureInt(invoice.net_amount_minor) - displayedNetMinor;

  // Optional free-text VAT / legal note printed directly under the MwSt. line
  // on the invoice PDF (#794). Configured globally in Settings → CRM → Invoices.
  // Data-driven: the admin types the exact wording (e.g. the Austrian
  // Kleinunternehmer statement, § 6 Abs. 1 Z 27 UStG 1994), so no jurisdiction
  // is hardcoded. Empty/whitespace → null (row omitted).
  const vatNoteRaw = await getAppSetting('crm_invoices_vat_note_text');
  const vatNote = typeof vatNoteRaw === 'string' && vatNoteRaw.trim() ? vatNoteRaw.trim() : null;
  // Not VAT-registered (Settings → Accounting): an invoice without VAT shows
  // no MwSt. row, and the VAT note stands in its place. Null = never set.
  const vatRegistered = await require('../../utils/vatRegistration').getVatRegisteredSetting();
  // What the Leistungsdatum row does when the service date is the issue date
  // (Settings → CRM → Invoices, #1546). Unset → state it in words, which keeps
  // the time of supply on the document without printing the same date twice.
  const serviceDateModeRaw = await getAppSetting('crm_invoices_service_date_mode');
  const serviceDateMode = ['note', 'repeat', 'omit'].includes(serviceDateModeRaw)
    ? serviceDateModeRaw : 'note';
  // A UK or Irish business's invoice: UK gets VAT in GBP when in another
  // currency; both UK and Ireland support the optional B2B statutory
  // late-payment notice when switched on in Settings → CRM → Invoices.
  const ukBusiness = isUnitedKingdom(profile?.country_code);
  const ieBusiness = isIreland(profile?.country_code);
  const vatGbpMinor = ukBusiness && String(invoice.currency || '').toUpperCase() !== 'GBP'
    ? vatGbpMinorFor(invoice.vat_amount_minor, invoice.vat_gbp_rate) : null;
  const latePaymentEnabled = (ukBusiness || ieBusiness) && invoice.kind !== 'storno'
    && (await getAppSetting('crm_invoices_late_payment_notice')) === true
    && isBusinessCustomer(customer);
  let latePayment = null;
  if (latePaymentEnabled && ukBusiness) {
    latePayment = { jurisdiction: 'GB', compensationPounds: latePaymentCompensationPounds(invoice.total_amount_minor, invoice.currency) };
  } else if (latePaymentEnabled && ieBusiness) {
    // S.I. No. 580/2012 fixed recovery compensation tiers in EUR.
    const cur = String(invoice.currency || '').toUpperCase();
    const major = (Number(invoice.total_amount_minor) || 0) / 100;
    const compensationEuros = cur === 'EUR' ? (major < 1000 ? 40 : (major < 10000 ? 70 : 100)) : null;
    latePayment = { jurisdiction: 'IE', compensationEuros };
  }

  return {
    locale: invoice.language || profile?.default_locale || 'de',
    currency: invoice.currency,
    qrFormat: resolvedQrFormat,
    dateFormat,
    // PDF theme (#1445): font family, colours, footer, page numbers.
    theme: await require('../pdfThemeService').resolveTheme('invoice'),
    // Shared issuer + recipient builders. Invoices skip the quote-only
    // payment-block toggles; the invoice PDF always shows the payment
    // block. See backend/src/services/_renderContext.js.
    issuer: buildIssuerBlock(profile, resolvedLogoPath),
    recipient: buildRecipientBlock(profile, customer),
    bank: bank ? {
      accountHolder: bank.account_holder || profile?.company_name,
      iban: bank.iban, bic: bank.bic, currency: bank.currency,
    } : null,
    paymentTerm,
    // Free-text VAT/legal note (#794) — rendered under the MwSt. line by drawTotals.
    vatNote,
    vatRegistered,
    serviceDateMode,
    vatGbp: vatGbpMinor == null ? null : { amountMinor: vatGbpMinor, rate: Number(invoice.vat_gbp_rate) },
    latePayment,
    lineItems: lineItems.map((li) => ({
      quantity: li.quantity,
      description: li.description,
      unitPriceMinor: li.unit_price_minor,
      discountPercent: li.discount_percent,
      lineTotalMinor: li.line_total_minor,
      // Migration 119 — hierarchy + notes flow through to PDF.
      parentLineItemId: li.parent_line_item_id || null,
      parentPosition: li.parent_position == null ? null : Number(li.parent_position),
      detailsText: li.details_text || null,
      // Migration 220 — discount lines render as a labelled minus row;
      // `unit` fills the unit column.
      lineKind: li.line_kind || 'item',
      unit: li.unit || null,
      promotion: parsePromotionSnapshot(li.promotion_snapshot),
    })),
    totals: {
      netAmountMinor: displayedNetMinor,
      roundingAdjustmentMinor,
      vatRate: invoice.vat_rate,
      // Migration 130 — VAT-code snapshot (so re-editing preserves it).
      vatCode: invoice.vat_code ?? null,
      vatAmountMinor: invoice.vat_amount_minor,
      shippingAmountMinor: invoice.shipping_amount_minor,
      totalAmountMinor: invoice.total_amount_minor,
      // The Mahngebühr is shown on the separate Mahnung document, NEVER on
      // the (immutable) invoice — so the invoice render always reports 0. The
      // Mahnung render path (applyReminder) overrides this with the tracked fee.
      lateFeeAmountMinor: 0,
    },
    doc: {
      // Document type discriminator. `'invoice'` (default) renders
      // the standard invoice layout. `'storno'` switches the title
      // to "Stornorechnung", forces the mandatory "Storno zu …"
      // reference line, displays signed totals, and suppresses the
      // payment terms / IBAN / QR-bill sections (cancellation
      // documents aren't payment instruments).
      kind: invoice.kind || 'invoice',
      invoiceNumber: invoice.invoice_number,
      issueDate: invoice.issue_date,
      dueDate: invoice.due_date,
      // The date or period of the service (MWSTG Art. 26): a monthly
      // invoice's period, else the event date. Null → no row.
      servicePeriod: invoice.monthly_period_start && invoice.monthly_period_end
        ? { from: invoice.monthly_period_start, to: invoice.monthly_period_end }
        : (invoice.event_date ? { from: invoice.event_date, to: null } : null),
      totalAmountMinor: invoice.total_amount_minor,
      lateFeeMinor: 0,
      // Reminder level — drives Skonto suppression on second
      // reminders (no early-payment discount once the customer
      // is in dunning).
      reminderLevel: invoice.reminder_level || 0,
      // PDF renderer draws "Bezug: Angebot Q-..." under the title
      // when set. Empty/null suppresses the line (standalone invoice).
      sourceQuoteNumber: sourceQuote?.quote_number || null,
      // When this invoice replaces a previously-cancelled one
      // (migration 114, reissue workflow), the renderer stamps a
      // second reference line: "Bezug: Ersetzt Rechnung R-XXXX vom
      // DATE".
      replacesInvoice: await (async () => {
        if (!invoice.replaces_invoice_id) return null;
        const prior = await db('invoices')
          .where({ id: invoice.replaces_invoice_id })
          .select('invoice_number', 'issue_date').first();
        return prior
          ? { number: prior.invoice_number, issueDate: prior.issue_date }
          : null;
      })(),
      // Storno reference — populated only on `kind='storno'` rows.
      // The renderer turns it into the mandatory "Storno zu Rechnung
      // R-XXXX vom DATE" line under the title. Drives §14c-defensible
      // traceability: the customer sees explicitly what was reversed.
      cancelsInvoice: await (async () => {
        if (!invoice.cancels_invoice_id) return null;
        const prior = await db('invoices')
          .where({ id: invoice.cancels_invoice_id })
          .select('invoice_number', 'issue_date').first();
        return prior
          ? { number: prior.invoice_number, issueDate: prior.issue_date }
          : null;
      })(),
    },
  };
}

async function renderInvoicePdfBuffer(invoiceId) {
  const data = await getInvoiceById(invoiceId);
  if (!data) throw new AppError('Invoice not found', 404);
  // Imported (historical) invoices store the original PDF on disk
  // — short-circuit the renderer and stream the file untouched so
  // legal documents stay byte-identical to the source. Path is
  // stored relative to STORAGE_PATH. The file goes to the customer, so
  // it must be one the import route wrote: inside invoice-imports, with
  // symlinks followed. Anything else (a crafted restore naming the
  // evidence key, say) is refused with 403.
  if (data.invoice.imported_pdf_path) {
    const fs = require('fs');
    const path = require('path');
    const { getStoragePath } = require('../../config/storage');
    const { resolveStoredPathStrict } = require('../../utils/safePath');
    const candidate = resolveStoredPathStrict(String(data.invoice.imported_pdf_path).trim(),
      [path.join(getStoragePath(), 'business-docs', 'invoice-imports')]);
    let found = null;
    try { found = candidate && fs.statSync(candidate).isFile() ? candidate : null; } catch { found = null; }
    if (!found) {
      throw new AppError('Imported invoice PDF is missing on disk', 410);
    }
    return fs.readFileSync(found);
  }
  const ctx = await buildInvoiceRenderContext(data.invoice, data.lineItems);
  return await pdfService.renderInvoiceToBuffer(ctx);
}

async function renderInvoicePdfFromPayload(payload) {
  const customer = await db('customer_accounts').where({ id: payload.customerAccountId }).first();
  const lineItems = Array.isArray(payload.lineItems) ? payload.lineItems : [];
  // Migration 119 — preview must match the saved-invoice math:
  //   - Compute every row's raw line_total_minor (qty × unit × discount).
  //   - Then resolveParentTotalsFromSubItems rewrites each parent's
  //     line_total to the sum of its priced sub-items (parent's own
  //     unit_price is ignored when any sub-item has a price).
  //   - Net sums TOP-LEVEL items only (parent_position == null).
  // Without these two steps, the preview shows the parent at 0 and
  // double-counts sub-items into net, neither of which matches the
  // values the renderer would produce for the persisted invoice.
  const items = lineItems.map((li, idx) => {
    const qty = ensureNumber(li.quantity, 1);
    const unit = ensureInt(li.unit_price_minor);
    const discount = ensureNumber(li.discount_percent, 0);
    const lineTotal = Math.round(Math.round(qty * unit) * (1 - discount / 100));
    return { ...li, position: li.position || idx + 1, line_total_minor: lineTotal };
  });
  // Match the saved-invoice math: clean-net reconciliation when the
  // crm_invoice_round_total setting is on (see createInvoice).
  const roundTotal = (await getAppSetting('crm_invoice_round_total', false)) === true;
  const vatRate = ensureNumber(payload.vatRate, 0);
  const { profile: issuerProfile } = await businessProfileService.getProfile();
  const shippingMinor = ensureInt(payload.shippingAmountMinor);
  const { netMinor, vatMinor, totalMinor } = computeInvoiceTotals(items, {
    vatRate, shippingMinor, roundTotal, roundVatDown: isUnitedKingdom(issuerProfile?.country_code),
  });
  const fakeInvoice = {
    invoice_number: 'PREVIEW',
    customer_account_id: payload.customerAccountId,
    language: payload.language || customer?.preferred_language || 'de',
    currency: (payload.currency || 'CHF').toUpperCase(),
    issue_date: payload.issueDate || new Date().toISOString().slice(0, 10),
    due_date: payload.dueDate || new Date(Date.now() + 30 * 86400e3).toISOString().slice(0, 10),
    business_bank_account_id: payload.businessBankAccountId,
    qr_format: payload.qrFormat,
    net_amount_minor: netMinor,
    vat_rate: vatRate,
    vat_amount_minor: vatMinor,
    vat_gbp_rate: normaliseVatGbpRate(payload.vatGbpRate, {
      countryCode: issuerProfile?.country_code, currency: payload.currency || 'CHF',
    }),
    shipping_amount_minor: shippingMinor,
    total_amount_minor: totalMinor,
  };
  const ctx = await buildInvoiceRenderContext(fakeInvoice, items);
  return await pdfService.renderInvoiceToBuffer(ctx);
}
/**
 * The invoice PDF to show an admin or the customer. Once an invoice has
 * left `scheduled`, that is the file that went out — later template,
 * branding or setting changes never alter it. Scheduled invoices render
 * live; imported ones keep streaming their original (renderInvoicePdfBuffer).
 */
async function getInvoicePdfBuffer(invoiceId) {
  const invoice = await db('invoices').where({ id: invoiceId }).first('status', 'pdf_path', 'imported_pdf_path');
  if (!invoice) throw new AppError('Invoice not found', 404);
  if (invoice.status !== 'scheduled' && !invoice.imported_pdf_path) {
    const stored = readStoredDocumentPdf(invoice.pdf_path, 'invoice');
    if (stored) return stored;
  }
  return renderInvoicePdfBuffer(invoiceId);
}

module.exports = {
  buildInvoiceRenderContext,
  renderInvoicePdfBuffer,
  renderInvoicePdfFromPayload,
  getInvoicePdfBuffer,
};
