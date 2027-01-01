'use strict';

// A fixed capability allowlist, not a route/click log. Only the resulting keys
// survive the request. No request body, query, path, IDs or response values are
// passed to the usage service. Read-only status/health/options polls are absent.
const WRITE = ['POST', 'PUT', 'PATCH', 'DELETE'];
const RULES_V2 = [
  [WRITE, /^\/customers(?:\/|$)/, ['crm']],
  [WRITE, /^\/quotes(?:\/|$)/, ['crm', 'crm_quotes']],
  [WRITE, /^\/invoices(?:\/|$)/, ['crm', 'crm_invoices']],
  [WRITE, /^\/contracts(?:\/|$)/, ['crm', 'crm_contracts']],
  [WRITE, /^\/projects(?:\/|$)/, ['crm', 'crm_projects']],
  [['GET'], /^\/calendar\/items\/?$/, ['crm', 'crm_calendar']],
  [WRITE, /^\/customers\/[^/]+\/(?:hour-entries|bill-combined|trigger-monthly-bill)(?:\/|$)/, ['crm', 'crm_hours']],
  [['POST'], /^\/customers\/(?:invite|[^/]+\/send-invite)\/?$/, ['customer_portal']],
  [WRITE, /^\/deals\/[^/]+\/installment-plan\/?$/, ['crm', 'crm_installments']],
  [WRITE, /^\/(?:quotes\/presets|contracts\/blocks)(?:\/|$)/, ['document_templates']],
  [WRITE, /^\/contract-templates(?:\/|$)/, ['document_templates']],
  [WRITE, /^\/document-attachments(?:\/|$)/, ['document_templates']],
  // Quote catalogue + templates (#1451): creating a quote from a template is
  // quote use, maintaining the catalogue is template use.
  [['POST'], /^\/quote-catalog\/templates\/[^/]+\/quotes\/?$/, ['crm', 'crm_quotes']],
  [WRITE, /^\/quote-catalog(?:\/|$)/, ['document_templates']],
  [WRITE, /^\/expenses\/inbound(?:\/|$)/, ['accounting', 'accounting_incoming_invoices']],
  [WRITE, /^\/expenses(?:\/(?!inbound(?:\/|$))|$)/, ['accounting', 'accounting_expenses']],
  [WRITE, /^\/ledger(?:\/|$)/, ['accounting', 'accounting_ledger']],
  [['GET'], /^\/ledger\/export\/?$/, ['accounting', 'accounting_ledger']],
  [['GET'], /^\/tax-report(?:\/(?:pdf|csv))?\/?$/, ['accounting', 'accounting_tax_report']],
  [WRITE, /^\/workflows(?:\/|$)/, ['workflows']],
  [WRITE, /^\/newsletters(?:\/[^/]+)?\/?$/, ['newsletters']],
  [['POST'], /^\/newsletters\/[^/]+\/(?:test|queue|cancel)\/?$/, ['newsletters']],
  [WRITE, /^\/events\/[^/]+\/(?:faces|people)(?:\/|$)/, ['face_recognition']],
  [WRITE, /^\/events\/faces\/auto-categories\/?$/, ['face_recognition']],
  [['POST'], /^\/external-media\/events\/[^/]+\/import-external\/?$/, ['share_mounts']],
  [['POST'], /^\/events\/?$/, ['galleries']],
  [['PUT', 'DELETE'], /^\/events\/[^/]+\/?$/, ['galleries']],
  [['POST'], /^\/events\/[^/]+\/(?:publish|duplicate|toggle-status|extend|rename|reveal|reset-password)\/?$/, ['galleries']],
  [['POST'], /^\/events\/(?:bulk-archive|bulk-delete)\/?$/, ['galleries', 'archive_management']],
  [['POST'], /^\/events\/[^/]+\/archive\/?$/, ['archive_management']],
  [['POST'], /^\/archives\/[^/]+\/restore\/?$/, ['archive_management']],
  [['DELETE'], /^\/archives\/[^/]+\/?$/, ['archive_management']],
  [['GET'], /^\/archives\/[^/]+\/download\/?$/, ['archive_management', 'photo_exports']],
  [WRITE, /^\/(?:events|photos)\/[^/]+\/photos(?:\/|$)/, ['photo_management']],
  [['POST'], /^\/photos\/photos\/[^/]+\/retry\/?$/, ['photo_processing']],
  // Starting a repair run only: status polling and pausing are not new use.
  [['POST'], /^\/photos\/repair-(?:dimensions|capture-dates|orientation|credits|thumb-hashes|content-hashes)\/?$/, ['photo_processing']],
  [['POST', 'PUT'], /^\/thumbnails\/(?:settings|regenerate|regenerate-previews)\/?$/, ['photo_processing']],
  [['POST'], /^\/photo-export\/[^/]+\/export\/?$/, ['photo_exports']],
  [['GET'], /^\/(?:events|photos)\/[^/]+\/photos\/[^/]+\/download\/?$/, ['photo_exports']],
  [['GET'], /^\/events\/[^/]+\/(?:qr|qr-print)\/?$/, ['gallery_sharing']],
  [['POST'], /^\/events\/[^/]+\/(?:send-gallery-email|resend-email)\/?$/, ['gallery_sharing']],
  [['POST'], /^\/events\/[^/]+\/short-urls\/?$/, ['gallery_sharing', 'short_links']],
  [['DELETE'], /^\/short-urls\/[^/]+\/?$/, ['short_links']],
  [WRITE, /^\/categories(?:\/|$)/, ['gallery_categories']],
  [WRITE, /^\/event-types(?:\/|$)/, ['event_types']],
  [WRITE, /^\/events\/[^/]+\/slideshow(?:\/|$)/, ['slideshow']],
  [['PUT'], /^\/settings\/slideshow\/?$/, ['slideshow']],
  [WRITE, /^\/transfers(?:\/|$)/, ['transfers']],
  [['GET'], /^\/transfers\/[^/]+\/(?:download|extra-files\/[^/]+\/download|uploads\/[^/]+\/download)\/?$/, ['transfers']],
  [['POST'], /^\/email\/send\/?$/, ['messaging']],
  [WRITE, /^\/email\/(?:accounts|item\/[^/]+\/[^/]+(?:\/state)?)\/?$/, ['messaging']],
  [WRITE, /^\/email\/templates(?:\/|$)/, ['email_templates']],
  [['PUT'], /^\/settings\/theme\/?$/, ['branding']],
  [WRITE, /^\/settings\/(?:branding|logo|favicon)(?:\/|$)/, ['branding']],
  [WRITE, /^\/events\/[^/]+\/logo\/?$/, ['branding']],
  [['PUT'], /^\/settings\/seo\/?$/, ['seo_customization']],
  [WRITE, /^\/cms\/pages(?:\/|$)/, ['cms']],
  [['POST'], /^\/webhooks\/[^/]+\/(?:test|deliveries\/[^/]+\/replay)\/?$/, ['webhooks']],
  [WRITE, /^\/users(?:\/(?!(?:me|[^/]+\/reset-password)(?:\/|$))|$)/, ['admin_management']],
  [WRITE, /^\/roles(?:\/|$)/, ['admin_management']],
  [['POST'], /^\/restore\/start\/?$/, ['restore']],
  [['GET'], /^\/backup\/picpeak\/export\/?$/, ['backup', 'portable_backup']],
  [['POST'], /^\/backup\/picpeak\/import\/?$/, ['restore', 'portable_backup']],
  [['POST'], /^\/backup\/run\/?$/, ['backup']],
  [['POST'], /^\/database-backup\/backup\/?$/, ['backup', 'database_backup']],
  [['GET'], /^\/dashboard\/analytics\/?$/, ['analytics_dashboard']],
  [WRITE, /^\/feedback\/(?:feedback|word-filters)(?:\/|$)/, ['feedback_moderation']],
  [WRITE, /^\/events\/[^/]+\/guests(?:\/|$)/, ['guest_management']],
  [['GET'], /^\/events\/[^/]+\/guests\/(?:export-all|[^/]+\/export)\/?$/, ['guest_management']],
  // usage.v7 keys (issue 1636). Older consents never record them:
  // markUsed() keeps only keys of the consented catalog. Each rule adds a
  // key; none removes one an earlier version already derives from the
  // same route (the photo editor and moderation stay photo_management).
  [WRITE, /^\/customers\/[^/]+\/(?:documents|document-requests)(?:\/|$)/, ['customer_documents']],
  [WRITE, /^\/customers\/(?:groups(?:\/|$)|[^/]+\/groups\/?$)/, ['crm_customer_groups']],
  [WRITE, /^\/contract-templates(?:\/?$|\/(?![^/]+\/(?:publish-check|preview|preview-content)\/?$))/, ['contract_templates']],
  [['POST'], /^\/contracts\/[^/]+\/signers\/[^/]+\/remind\/?$/, ['contract_signing_reminders']],
  [WRITE, /^\/quotes\/presets\/line-items(?:\/|$)/, ['crm_quote_catalog']],
  [WRITE, /^\/quote-catalog\/templates(?:\/?$|\/(?![^/]+\/quotes\/?$))/, ['crm_quote_catalog']],
  [['POST'], /^\/booking\/requests\/[^/]+\/(?:accept|decline|apply-deposit)\/?$/, ['crm_booking']],
  [WRITE, /^\/gifts(?:\/|$)/, ['crm_gifts']],
  [['PUT'], /^\/briefs\/(?:projects|customers)\/[^/]+\/?$/, ['crm_project_brief']],
  [['POST'], /^\/(?:events|photos)\/[^/]+\/photos\/moderation\/?$/, ['guest_upload_moderation']],
  [['PUT'], /^\/photos\/[^/]+\/photos\/[^/]+\/edit\/?$/, ['photo_editor']],
  [['POST'], /^\/print-sales\/orders\/[^/]+\/actions\/?$/, ['print_sales']],
  [WRITE, /^\/album-products(?:\/|$)/, ['album_products']],
  // Saving, publishing and its settings; a preview, a link lookup or
  // dismissing a notice changes nothing.
  [WRITE, /^\/website\/(?!(?:preview|media\/resolve|notice\/dismiss)\/?$)/, ['website_builder']],
];

function capabilityKeys(method, pathname) {
  return [...new Set(RULES_V2.filter(([methods, pattern]) => methods.includes(method) && pattern.test(pathname))
    .flatMap(([, , keys]) => keys))];
}
module.exports = { RULES_V2, capabilityKeys };
