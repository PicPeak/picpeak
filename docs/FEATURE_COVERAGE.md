# Product-usage coverage: usage.v7

## What usage.v7 adds (issue 1636)

v7 asks 119 questions: the 87 of v6 with unchanged meanings plus 32 new
keys; in total 78 configured/used pairs and 41 configuration-only. Every key with a use
signal also reports `used_30d`: whether that use was last observed in the 30
days before the report. Locally a marker keeps only the capability name and the
UTC day of its last observation (migration 393); markers from before that
migration, or written under an earlier consent, have no day and report
`used_30d: false` until observed again. The Folio layout reports
`gallery-folio` instead of `other`.

v7 also changes the privacy posture on purpose: it adds exact numbers, each one
total for the whole installation, and 30-day activity totals computed at
report time from logs the installation already keeps (`access_logs`,
`activity_logs`, `projects.created_at`). Nothing new is tracked for this, and
no breakdown, identifier, IP address or time leaves the installation.

| Block | Values | Source |
| --- | --- | --- |
| `inventory` | `galleries`, `photos`, `videos`, `customers`, `projects`, `galleries_downloads_disabled`, `galleries_download_limit`, `website_pages`, `website_menu_items` | current rows; videos are the exact complement of photos; website pages and menu entries come from the builder's draft document |
| `activity` | `guest_downloads`, `guest_zip_downloads`, `portal_logins`, `portal_customers`, `projects_created` | 30 days before the report; single downloads are `download` rows with a photo, ZIP downloads are `download_all`/`download_selected`/`download_all_presigned` or a photo-less `download` (a delivered download job); portal values are `customer_login` activity rows |
| `website_blocks` | fixed enum of 18 block types | block `type`s present in the draft document |
| `project_parts` | `brief`, `hours`, `quotes`, `contracts`, `invoices`, `documents`, `booking_requests` | one existence check per table for a non-null `project_id` |

Existing opted-in installations keep sending v6 until an admin consents to
usage-consent.v7. Settings editors are invited once (the same one-time prompt
as the original opt-in, recorded per schema in
`product_usage_state.consent_prompt_version`); declining keeps v6.

The previous v6 notes follow.

## What the numbers mean

The 86 v4 capabilities have all been reviewed for the distinction between
availability, a present configuration, and observed use. v5 asks 87 questions:
six broad admin-management questions are replaced by precisely defined edit
signals, and one question measures real template-mail transport acceptance.
v6 asks the same 87 questions; its one change is that `webhooks` use counts
any successful delivery (HTTP 2xx), automatic or manual, instead of only an
explicit admin test/replay (issue 1740). Still one bit, no delivery data.
There are 64 configured/used pairs and 23 configuration-only signals.
Historical views retain all 94 keys separately. No old value is renamed,
backfilled, reinterpreted, or combined with its replacement.

- **Built in** is availability, never an adoption percentage. This applies to
  gallery/media management, export/maintenance/archive/share/short-link tools,
  restore/import, moderation, guest administration, XMP, replacement and marks,
  as well as the built-in editors. An operation remains the evidence of use.
- **Enabled / configuration present** can be the shipped default, an inherited
  value or an explicit choice. Flags and configuration-only signals do not
  establish deliberate setup, successful delivery, or visitor activity.
- **Observed since consent** is one monotonic boolean. It is not frequency,
  recent activity, the present configuration, or proof of a job's completion.
  Existing operation signals keep their documented boundaries (including
  explicit connection tests, accepted jobs and admin calendar/analytics reads).
- The six new edit signals compare accepted, persisted product values. Empty
  requests, timestamps, previews, unchanged saves and automatically seeded
  records do not establish editing. Restoring a different default does count
  as an edit. Missing setting baselines are conservatively not inferred.
- CMS editing means a real internal title/body change. Changing only a logo or
  external link does not establish internal content editing; no page-view
  hooks are added. Earlier customization is not inferred from row existence,
  creation/update timestamps, activity logs or current private contents.
- Template editing and template sending are independent. An unchanged shipped
  template can be sent. Sending means SMTP accepted at least one recipient or
  the configured mail webhook accepted the real message. Preview, test, raw
  composer and newsletter messages do not set this bit. It includes queued
  and background template mail, but proves neither receipt nor reading.

A false edit/use bit means no qualifying observation since accepted consent;
it must never be presented as proof of unchanged defaults or lifetime non-use.
Old reporters' missing new questions are unknown, not false.

## Privacy and consent

Up to v6, observations contain only fixed allowlisted booleans and the two
installation inventory totals (galleries and non-video photo records); v7
adds the totals described above. No content, recipient, template name/key, category/event identifiers,
logo, business value, per-action count, timestamp or content hash is stored in
usage markers or transmitted. Comparisons take place locally in the existing
admin operation; no content is scanned to reconstruct past usage.

Reports retain the existing stable installation fingerprint, PicPeak version,
daily date/generation time and gallery-layout enum. They are pseudonymous,
not fully anonymous. Existing retention, access controls and deletion apply.

Every v1–v5 wire schema/catalog remains immutable. New evidence is retained only
under active, confirmed usage-consent.v6. The signed consent upgrade preserves
identity and raw history, finishes pending old packets unchanged and resets
markers only after the matching receipt. Opt-out wins over late receipts.
A marker write failure must not retry a successfully sent email.
Deploy the collector before the PicPeak client; existing clients keep working.

## Full audit

The table is the decision for every active v7 capability. The route/flag/settings
inventory is `usage-coverage.v7.json`; historical inventories remain unchanged.
Exact definitions are served at `/schema/features.v7.json` and disclosed in the
PicPeak EN/DE consent catalog. A retired broad management signal remains under
its original definition in the collector's earlier-measurements view/history.

| Capability | Availability/configuration | Evidence of use |
| --- | --- | --- |
| `crm` — Client management | Enabled switch/capability; may be a default. | A documented successful authenticated admin capability operation was observed since consent to this schema. No actor, operation history, parameters or counts. |
| `crm_quotes` — Quotes | Enabled switch/capability; may be a default. | A documented successful authenticated admin capability operation was observed since consent to this schema. No actor, operation history, parameters or counts. |
| `crm_invoices` — Invoices | Enabled switch/capability; may be a default. | A documented successful authenticated admin capability operation was observed since consent to this schema. No actor, operation history, parameters or counts. |
| `crm_contracts` — Contracts | Enabled switch/capability; may be a default. | A documented successful authenticated admin capability operation was observed since consent to this schema. No actor, operation history, parameters or counts. |
| `crm_projects` — Projects | Enabled switch/capability; may be a default. | A documented successful authenticated admin capability operation was observed since consent to this schema. No actor, operation history, parameters or counts. |
| `crm_calendar` — Admin calendar | Enabled switch/capability; may be a default. | A documented successful authenticated admin capability operation was observed since consent to this schema. No actor, operation history, parameters or counts. |
| `crm_hours` — Hours logging | Enabled switch/capability; may be a default. | A documented successful authenticated admin capability operation was observed since consent to this schema. No actor, operation history, parameters or counts. |
| `customer_portal` — Customer portal | Enabled switch/capability; may be a default. | A documented successful authenticated admin capability operation was observed since consent to this schema. No actor, operation history, parameters or counts. |
| `accounting` — Accounting | Enabled switch/capability; may be a default. | A documented successful authenticated admin capability operation was observed since consent to this schema. No actor, operation history, parameters or counts. |
| `workflows` — Workflows | Enabled switch/capability; may be a default. | A documented successful authenticated admin capability operation was observed since consent to this schema. No actor, operation history, parameters or counts. |
| `newsletters` — Newsletters | Enabled switch/capability; may be a default. | A documented successful authenticated admin capability operation was observed since consent to this schema. No actor, operation history, parameters or counts. |
| `face_recognition` — ML face recognition | Enabled switch/capability; may be a default. | A documented successful authenticated admin capability operation was observed since consent to this schema. No actor, operation history, parameters or counts. |
| `custom_css` — Custom CSS | Technical configuration exists; may be a default, not activity. | Applied CSS observed after consent, without observing visitors. |
| `oauth` — Admin SSO | Technical configuration exists; may be a default, not activity. | Successful admin SSO login; no account, identity-provider or session details. |
| `smtp` — SMTP delivery | Technical configuration exists; may be a default, not activity. | A successful explicitly initiated admin SMTP test/send; no recipients or messages. |
| `whatsapp` — WhatsApp integration | Technical configuration exists; may be a default, not activity. | Successful admin integration test; no recipient, message or delivery history. |
| `backup` — Backups | Technical configuration exists; may be a default, not activity. | A documented successful authenticated admin capability operation was observed since consent to this schema. No actor, operation history, parameters or counts. |
| `s3_storage` — S3 storage | Technical configuration exists; may be a default, not activity. | A documented successful authenticated admin capability operation was observed since consent to this schema. No actor, operation history, parameters or counts. |
| `share_mounts` — External folders | Technical configuration exists; may be a default, not activity. | An admin initiated an accepted external-folder import; no scanned paths, files or counts. |
| `galleries` — Gallery management | Built in; display a label, not a percentage. | A documented successful authenticated admin capability operation was observed since consent to this schema. No actor, operation history, parameters or counts. |
| `photo_management` — Media management | Built in; display a label, not a percentage. | A documented successful authenticated admin capability operation was observed since consent to this schema. No actor, operation history, parameters or counts. |
| `photo_exports` — Admin media export | Built in; display a label, not a percentage. | A documented successful authenticated admin capability operation was observed since consent to this schema. No actor, operation history, parameters or counts. |
| `photo_processing` — Media maintenance tools | Built in; display a label, not a percentage. | A documented successful authenticated admin capability operation was observed since consent to this schema. No actor, operation history, parameters or counts. |
| `archive_management` — Gallery archives | Built in; display a label, not a percentage. | A documented successful authenticated admin capability operation was observed since consent to this schema. No actor, operation history, parameters or counts. |
| `gallery_sharing` — Gallery sharing and QR | Built in; display a label, not a percentage. | A documented successful authenticated admin capability operation was observed since consent to this schema. No actor, operation history, parameters or counts. |
| `short_links` — Short links | Built in; display a label, not a percentage. | A documented successful authenticated admin capability operation was observed since consent to this schema. No actor, operation history, parameters or counts. |
| `category_editing` — Category customization | Built in; display a label, not a percentage. | An admin created, changed or deleted a category since consent. Seeded categories, reading and unchanged saves do not count. No names, memberships or identifiers are retained. |
| `event_type_editing` — Event type customization | Built in; display a label, not a percentage. | An admin created, changed or deleted an event type since consent. Seeded presets, reading and unchanged saves do not count. No names, presets or identifiers are retained. |
| `slideshow` — Live slideshow | Enabled switch/capability; may be a default. | A documented successful authenticated admin capability operation was observed since consent to this schema. No actor, operation history, parameters or counts. |
| `transfers` — PicTransfer | Enabled switch/capability; may be a default. | A documented successful authenticated admin capability operation was observed since consent to this schema. No actor, operation history, parameters or counts. |
| `video_uploads` — Admin video uploads | Technical configuration exists; may be a default, not activity. | At least one admin video file was successfully stored/accepted; no names, formats, lengths, sizes or processing/visitor history. |
| `camera_raw_uploads` — Admin camera RAW uploads | Technical configuration exists; may be a default, not activity. | At least one admin camera RAW upload was stored/accepted; only the capability bit, no filename or metadata. |
| `messaging` — Messaging tools | Enabled switch/capability; may be a default. | A documented successful authenticated admin capability operation was observed since consent to this schema. No actor, operation history, parameters or counts. |
| `incoming_mail` — IMAP intake | Technical configuration exists; may be a default, not activity. | A successful explicit admin connection test or non-skipped manual poll; no background intake, messages, attachments or counts. |
| `reminder_emails` — Automatic event reminders | Technical configuration exists; may be a default, not activity. | Not collected. No visitor/customer activity inferred. |
| `email_template_editing` — Email template customization | Built in; display a label, not a percentage. | An admin created a nonempty template or saved a real subject/body change since consent. Defaults, unchanged saves, previews and sending are excluded. This does not establish the current customization of templates edited before consent. |
| `email_webhook` — Email webhook transport | Technical configuration exists; may be a default, not activity. | Successful explicitly initiated admin send/test through the webhook transport; no recipients, messages or automatic deliveries. |
| `accounting_incoming_invoices` — Incoming invoices | Enabled switch/capability; may be a default. | A documented successful authenticated admin capability operation was observed since consent to this schema. No actor, operation history, parameters or counts. |
| `accounting_expenses` — Expenses | Enabled switch/capability; may be a default. | A documented successful authenticated admin capability operation was observed since consent to this schema. No actor, operation history, parameters or counts. |
| `accounting_tax_report` — Tax reports | Enabled switch/capability; may be a default. | A documented successful authenticated admin capability operation was observed since consent to this schema. No actor, operation history, parameters or counts. |
| `accounting_ledger` — Ledger and accounting export | Enabled switch/capability; may be a default. | A documented successful authenticated admin capability operation was observed since consent to this schema. No actor, operation history, parameters or counts. |
| `crm_installments` — Installment-plan tools | Technical configuration exists; may be a default, not activity. | An admin saved an installment plan; no dates, amounts, currencies, payment status or document IDs. |
| `document_templates` — Document presets and blocks | Technical configuration exists; may be a default, not activity. | A documented successful authenticated admin capability operation was observed since consent to this schema. No actor, operation history, parameters or counts. |
| `cms_content_editing` — CMS content editing | Built in; display a label, not a percentage. | An admin saved a real change to an internal CMS page title or body since consent. Unchanged saves, external links, logos, seeded pages and page views do not count. This does not measure whether anyone read the page. |
| `public_site` — Public landing page | Technical configuration exists; may be a default, not activity. | Not collected. No visitor/customer activity inferred. |
| `branding_editing` — Branding customization | Built in; display a label, not a percentage. | An admin changed branding settings, a theme or a logo since consent. Reading settings and unchanged saves do not count. A change can also restore a default; this is not a claim about the current design. |
| `seo_editing` — SEO customization | Built in; display a label, not a percentage. | An admin saved a real change to an allowlisted SEO setting since consent. Defaults, reading and unchanged saves do not count; no rules, paths or search-engine activity are collected. |
| `admin_management` — Admin and role management | Enabled switch/capability; may be a default. | A documented successful authenticated admin capability operation was observed since consent to this schema. No actor, operation history, parameters or counts. |
| `api_integration` — HTTP API integration | Technical configuration exists; may be a default, not activity. | Successful authenticated HTTP API capability call; only this bit, never URLs, request values, token/owner IDs or call counts. Does not trigger a report. |
| `webhooks` — Outbound webhooks | Technical configuration exists; may be a default, not activity. | Successful delivery (HTTP 2xx) of any outbound webhook, whether triggered automatically by an event or by an explicit admin test/replay; no destinations, event types, payloads, timestamps or counts. |
| `restore` — Restore | Built in; display a label, not a percentage. | A documented successful authenticated admin capability operation was observed since consent to this schema. No actor, operation history, parameters or counts. |
| `portable_backup` — Portable PicPeak export/import | Built in; display a label, not a percentage. | A documented successful authenticated admin capability operation was observed since consent to this schema. No actor, operation history, parameters or counts. |
| `database_backup` — Database backups | Technical configuration exists; may be a default, not activity. | A documented successful authenticated admin capability operation was observed since consent to this schema. No actor, operation history, parameters or counts. |
| `s3_photo_storage` — S3 media storage | Technical configuration exists; may be a default, not activity. | Successful admin media storage/accepted upload to S3; no buckets, objects or sizes. |
| `s3_backups` — S3 backup destination | Technical configuration exists; may be a default, not activity. | An admin started a backup to the configured S3 destination or a successful S3 test upload; local exports never imply S3 use. |
| `analytics_dashboard` — Existing analytics module | Enabled switch/capability; may be a default. | A documented successful authenticated admin capability operation was observed since consent to this schema. No actor, operation history, parameters or counts. |
| `feedback_moderation` — Feedback moderation | Built in; display a label, not a percentage. | A documented successful authenticated admin capability operation was observed since consent to this schema. No actor, operation history, parameters or counts. |
| `guest_management` — Guest administration tools | Built in; display a label, not a percentage. | A documented successful authenticated admin capability operation was observed since consent to this schema. No actor, operation history, parameters or counts. |
| `gallery_feedback_likes` — Gallery likes enabled | Technical configuration exists; may be a default, not activity. | Not collected. No visitor/customer activity inferred. |
| `gallery_feedback_ratings` — Gallery star ratings enabled | Technical configuration exists; may be a default, not activity. | Not collected. No visitor/customer activity inferred. |
| `gallery_feedback_comments` — Gallery comments enabled | Technical configuration exists; may be a default, not activity. | Not collected. No visitor/customer activity inferred. |
| `gallery_feedback_favorites` — Gallery favorites enabled | Technical configuration exists; may be a default, not activity. | Not collected. No visitor/customer activity inferred. |
| `gallery_feedback_reactions` — Gallery reactions enabled | Technical configuration exists; may be a default, not activity. | Not collected. No visitor/customer activity inferred. |
| `gallery_feedback_color_labels` — Gallery color labels enabled | Technical configuration exists; may be a default, not activity. | Not collected. No visitor/customer activity inferred. |
| `gallery_guest_accounts` — Guest identities enabled | Technical configuration exists; may be a default, not activity. | Not collected. No visitor/customer activity inferred. |
| `gallery_guest_uploads` — Guest uploads enabled | Technical configuration exists; may be a default, not activity. | Not collected. No visitor/customer activity inferred. |
| `gallery_downloads_restricted` — Gallery downloads restricted | Technical configuration exists; may be a default, not activity. | Not collected. No visitor/customer activity inferred. |
| `download_resolution_picker` — Download resolution picker enabled | Technical configuration exists; may be a default, not activity. | Not collected. No visitor/customer activity inferred. |
| `gallery_client_access` — Client access enabled | Technical configuration exists; may be a default, not activity. | Not collected. No visitor/customer activity inferred. |
| `gallery_watermarks` — Watermarks enabled | Technical configuration exists; may be a default, not activity. | Not collected. No visitor/customer activity inferred. |
| `gallery_image_protection` — Image protection enabled | Technical configuration exists; may be a default, not activity. | Not collected. No visitor/customer activity inferred. |
| `gallery_reveal` — Gallery reveal enabled | Technical configuration exists; may be a default, not activity. | Not collected. No visitor/customer activity inferred. |
| `gallery_expiration` — Gallery expiration configured | Technical configuration exists; may be a default, not activity. | Not collected. No visitor/customer activity inferred. |
| `photo_xmp_export` — XMP export | Built in; display a label, not a percentage. | An admin successfully generated an XMP export; no sidecars, filenames, ratings, selections or counts. |
| `photo_replacement` — Photo replacement | Built in; display a label, not a percentage. | An admin upload actually replaced a photo successfully; no filenames, matching values, IDs or counts. |
| `photo_admin_marks` — Photographer marks | Built in; display a label, not a percentage. | An admin successfully saved their own photo mark; no rating, color, photo or admin identity. |
| `gallery_folders` — Gallery folders configured | Technical configuration exists; may be a default, not activity. | Not collected. No visitor/customer activity inferred. |
| `transfer_upload_links` — PicTransfer upload links enabled | Technical configuration exists; may be a default, not activity. | Not collected. No visitor/customer activity inferred. |
| `workflow_automation_enabled` — Workflow automation enabled | Technical configuration exists; may be a default, not activity. | Not collected. No visitor/customer activity inferred. |
| `s3_auto_import` — S3 automatic import enabled | Technical configuration exists; may be a default, not activity. | Not collected. No visitor/customer activity inferred. |
| `crm_invoice_import` — Invoice import | Enabled switch/capability; may be a default. | An admin successfully imported an existing invoice; no PDF, invoice number, amount, currency, customer or payment status. |
| `crm_combined_billing` — Combined billing | Enabled switch/capability; may be a default. | An admin successfully created a combined bill; no hours, expenses, customer, documents or financial values. |
| `crm_monthly_billing_manual` — Manual monthly billing | Enabled switch/capability; may be a default. | An admin successfully released a monthly draft for delivery; actual email delivery is not measured. No scheduler activity, customer, cadence or invoice values. |
| `crm_document_conversion` — Document conversion | Enabled switch/capability; may be a default. | An admin successfully converted a quote or contract into a document or gallery; no content, links, acceptance states or automatic workflows. |
| `gallery_capture_date_sort` — Capture-date sorting configured | Technical configuration exists; may be a default, not activity. | Not collected. No visitor/customer activity inferred. |
| `download_original_filenames` — Original download filenames enabled | Technical configuration exists; may be a default, not activity. | Not collected. No visitor/customer activity inferred. |
| `email_template_delivery` — Emails sent using templates | Built in; display a label, not a percentage. | At least one real template email was accepted by SMTP or the configured mail webhook since consent, including background sends. Previews, test messages and template-free messages are excluded. Acceptance does not prove receipt or reading. No template key, recipient, contents, message identifier, send time or count is stored in usage markers. |
| `customer_documents` — Customer documents | The documents capability switch is effectively enabled; only a boolean. | An admin uploaded, replaced or removed a customer document or created a document request. No file names, contents, customers or counts. |
| `crm_customer_groups` — Customer groups | At least one active customer group exists; no group names, members or counts. | An admin created, changed or assigned a customer group. No group names, members or counts. |
| `contract_templates` — Contract templates | At least one published contract template exists; no titles or clauses. | An admin created or changed a contract template. No titles, clauses or counts. |
| `contract_multi_signer` — Contracts with several signers | At least one contract has more than one signer; no names, addresses or counts. | Not collected. |
| `contract_signing_reminders` — Manual signing reminders | Available wherever contracts are enabled; this does not measure adoption. | An admin sent a manual reminder to a contract signer. No signer, contract or count. |
| `crm_quote_catalog` — Service catalogue and quote templates | At least one catalogue service or quote template exists; no names, prices or counts. | An admin created or changed a catalogue service or quote template. No names, prices or counts. |
| `crm_pricing_factors` — Pricing factors | At least one pricing factor exists; no names, values or counts. | Not collected. |
| `pdf_custom_fonts` — Uploaded PDF fonts | At least one uploaded, unarchived PDF font exists; no font names or files. | Not collected. |
| `crm_booking` — Booking requests | The calendarBooking capability switch is effectively enabled; only a boolean. | An admin accepted or declined a booking request or applied a deposit. No requester, date, amount or count. |
| `crm_gifts` — Customer gifts | The customerGifts capability switch is effectively enabled; only a boolean. | An admin created or changed a customer gift. No recipients, contents or counts. |
| `crm_project_brief` — Project briefs | At least one project has a brief; no answers, fields or projects. | An admin created or changed a project brief. No answers, fields, projects or counts. |
| `customer_portal_multi_login` — Several portal logins per customer | At least one customer account has more than one portal login; no names, addresses or counts. | Not collected. |
| `gallery_download_limit` — Per-gallery download limit | At least one gallery has a download limit; no limits, galleries or counts. | Not collected. |
| `gallery_default_download_limit` — Default download limit for new galleries | A default download limit for new galleries is set; not the value. | Not collected. |
| `gallery_photo_credits` — Uploader names and photo credits | At least one gallery asks guests for a name or shows photo credits; no names. | Not collected. |
| `gallery_password_recovery` — Recoverable gallery passwords | Gallery passwords are stored recoverably for admins; no passwords. | Not collected. |
| `share_mount_watch` — Watched external folders | At least one gallery imports automatically from a watched external folder; no paths. | Not collected. |
| `gallery_team` — Gallery teams | At least one gallery has an additional assigned admin; no admins, galleries or counts. | Not collected. |
| `guest_upload_moderation` — Guest upload moderation | At least one gallery holds guest uploads for review; no galleries or counts. | An admin approved or rejected a held guest upload. No photos, guests or counts. |
| `gallery_embed` — Gallery embeds | The embed capability is enabled and at least one gallery has an embed link; no links or galleries. | Not collected. |
| `gallery_event_code` — Gallery event codes | At least one gallery has an event code; no codes or galleries. | Not collected. |
| `photo_editor` — Photo editor | The photoEditor capability switch is effectively enabled; only a boolean. | An admin saved an edit in the photo editor. No photos, settings or counts. |
| `photo_sales` — Photo sales | At least one gallery sells photos; no prices, products, orders or galleries. | Not collected. |
| `print_sales` — Print sales | The printSales capability switch is effectively enabled and at least one gallery offers prints; no products or prices. | An admin acted on a print order. No orders, customers, amounts or counts. |
| `album_products` — Album products | The albumProducts capability switch is effectively enabled; only a boolean. | An admin created or changed an album product. No products, prices or counts. |
| `website_builder` — Website builder | The websiteBuilder capability switch is effectively enabled; only a boolean. | An admin saved, published or reverted the website. No content, pages, menu entries or counts. |
| `website_published` — Published website | A website version built with the website builder is published; no content or address. | Not collected. |
| `analytics_umami` — Umami visitor analytics | Umami is the active analytics provider with a valid address and site ID; no address, site ID or key. | Not collected. |
| `analytics_rybbit` — Rybbit visitor analytics | Rybbit is the active analytics provider with a valid address and site ID; no address, site ID or key. | Not collected. |
| `analytics_provider_api` — Analytics statistics in the dashboard | The active analytics provider also has an API key, so the dashboard can show its statistics; no key. | Not collected. |
| `admin_passkeys` — Admin passkeys | At least one admin has registered a passkey; no admins, devices or counts. | Not collected. |
| `rsync_backups` — rsync backup destination | The configured backup destination is rsync with a host present; no host, path or credentials. | An admin started a backup to the configured rsync destination. No host, path, size or count. |
