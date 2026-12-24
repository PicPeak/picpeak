# Print Lab Connector Operator Guide (`print-lab-connector/v1`)

This guide covers deploying, configuring, verifying, and operating a studio-managed
connector with PicPeak's generic Print Lab API harness (Issue #2341).

PicPeak core stays **provider-neutral**: no lab SDKs, hardcoded SKUs, endpoints,
or API keys exist in core. The harness is gated behind the `printLabApi` feature
flag (default `false`), which requires `printSales` (and `albumProducts`, `bills`).

## Reference Tier 1 DIY Sidecar

For a ready-to-run external sidecar speaking `print-lab-connector/v1`, see the
separately maintained reference image:

- **Image:** `ghcr.io/icelessgo/picpeak-lab-connector:v0.2.1`
- **Repository:** <https://github.com/icelessgo/picpeak-lab-connector>
- **Role:** Optional Tier 1 DIY reference connector deployed alongside PicPeak
  (outside core). Transfer into the `PicPeak` organization can be revisited
  later if the maintainers prefer.

```bash
docker pull ghcr.io/icelessgo/picpeak-lab-connector:v0.2.1
# Run with --init on your connector host to print the Name, Mode, Base URL,
# Secret Source, and Secret Prefix to paste into Settings → Print Sales → API connections.
```

## Core Invariants

- **Absolute billing/lab separation:** Customer retail pricing, VAT, invoices, and
  payments remain exclusively in Native CRM Billing. Supplier quotes, webhooks,
  and lab cancellation events never alter `invoices`, `invoice_line_items`,
  payments, or retail totals.
- **Cancellation separation:** A confirmed lab `cancelled` outcome does **not**
  cancel, credit, or refund the customer invoice. A native invoice Storno/refund
  does **not** mark the lab order cancelled. Perform both sides explicitly.
- **No blind retries:** Every `POST /v1/submissions` is persisted in
  `print_lab_submissions` (`status = 'submitting'`) with a unique idempotency key
  **before** any network call. Timeouts, 5xx errors, or malformed responses move
  the submission to `uncertain` and lock out both new API releases and manual
  submission until reconciled via `GET /v1/submissions/:submissionId`.
- **Disabled connections preserve history:** Disabling a connection blocks new
  quotes, releases, artwork link reissues, and new artwork downloads (returning
  `410 ARTWORK_GRANT_REVOKED`), while webhook authentication, status
  reconciliation, and read-only history display remain active so already-fetched
  in-flight orders finish cleanly. Similarly, toggling the `printLabApi` feature
  flag off blocks new admin management/quote/release actions while intentionally
  leaving `printLabWebhook.js`, `publicPrintArtwork.js`, and worker
  `reconcileOne()` active so in-flight orders can settle cleanly.
- **Manual orders untouched:** Pre-existing accepted orders have zero
  `print_lab_submissions` rows and stay on the manual workflow.
- **Buyer privacy:** Customer-facing order views expose only buyer-safe shipment
  fields (`carrier`, `trackingNumber`, validated `https://` `trackingUrl`,
  `status`, timestamps, and shipped quantities). Provider references, external
  order IDs, raw statuses, and supplier costs remain strictly studio-only.

## Secret Management

Each connection uses **two distinct secrets** so outbound submission credentials
and inbound callback verification can rotate independently:

- **Outbound secret** (`outbound`): PicPeak signs outbound requests to the
  connector (`GET /v1/capabilities`, `POST /v1/quotes`, `POST /v1/submissions`,
  `GET /v1/submissions/:id`, `POST /v1/submissions/:id/cancel`, and optional
  `POST /v1/submissions/:id/artwork` when `capabilities.artworkPush` is `true`).
- **Webhook secret** (`webhook`): The connector signs inbound callbacks posted to
  `POST /api/print-sales/connectors/:connectionId/events` and signed artwork
  fetches (`GET <path>`).

### Option A: Environment References (`env_ref`, Recommended)

Set `secretSource = 'env_ref'` and provide a prefix matching
`^PICPEAK_PRINT_LAB_[A-Z0-9_]+$` (for example, `PICPEAK_PRINT_LAB_STUDIO_TEST`):

```bash
PICPEAK_PRINT_LAB_STUDIO_TEST_OUTBOUND="<random-32+-byte-secret>"
PICPEAK_PRINT_LAB_STUDIO_TEST_WEBHOOK="<different-random-32+-byte-secret>"
```

No secret material is stored in the database.

### Option B: Encrypted Database Secrets (`encrypted_db`)

Set `PRINT_LAB_ENCRYPTION_KEY` in the backend environment to a strong random
value (falls back to `JWT_SECRET` if unset). Secrets are encrypted with
AES-256-GCM and AAD-bound to `connectionId:mode:purpose`.

```bash
PRINT_LAB_ENCRYPTION_KEY="<random-32+-byte-secret>"
```

> **Portable exports:** Portable backups strip encrypted connector secret
> columns so restoring a production archive into staging can never submit live
> orders or accept live callbacks. Re-enter credentials or bind environment
> variables before reactivating an imported connection.

## Network & Self-Hosted Connectors (`INTEGRATION_PRIVATE_ORIGINS`)

Outbound connector requests go through PicPeak's SSRF-protected HTTP client
(`integrationHttp.js`) with socket-level DNS validation, no redirects, bounded
timeouts, and bounded response sizes.

- **Public connectors:** Use `https://` (enforced strictly for `live` mode).
- **Self-hosted / LAN connectors:** Explicit private origins must be allowlisted
  via `INTEGRATION_PRIVATE_ORIGINS` (comma-separated origins) in the backend
  environment. Never disable SSRF protection globally.

```bash
INTEGRATION_PRIVATE_ORIGINS="http://print-connector.internal:8080"
```

Ensure `API_URL` (or `FRONTEND_URL`) points to an address reachable by the
connector (or lab servers) when fetching scoped artwork URLs at
`GET /api/print-sales/artwork/:token`.

## Test vs. Live Separation

- Connection `mode` (`test` or `live`) is **immutable** once created.
- Create separate connections with distinct URLs and distinct secrets for `test`
  and `live`.
- `POST /api/admin/print-sales/connections/:id/test` performs a read-only
  `GET /v1/capabilities` check, enforces `response.mode === connection.mode`,
  and rejects unsupported contract versions. It never places orders.
- Every release requires an explicit quote review and explicit release action in
  the studio order panel. `live` releases display a prominent billable-order
  warning badge.

## Inbound Webhooks & Monotonic Projection

Configure your connector to deliver normalized events to:

```text
POST https://<your-picpeak-host>/api/print-sales/connectors/<connectionId>/events
Content-Type: application/json
X-PicPeak-Lab-Signature: t=<unix-seconds>,v1=<hmac-sha256-hex>
```

The signature is HMAC-SHA256 over `${t}.${rawBody}` using the connection's
**webhook secret** (timestamp tolerance: 300 seconds).

- Both inbound webhooks and `reconcileOne()` polls flow through the single
  idempotent projector (`backend/src/services/printSales/labEvents.js`).
- Events are deduplicated by `(connection_id, event_id)` inside a DB transaction.
- Out-of-order / stale regressions (for example, `dispatched` → `queued` or
  `submission.accepted` arriving after `shipment.created`) are rejected and
  logged without overwriting newer state.
- Tracking URLs are strictly validated to `https://` with no embedded credentials.
- Parent `print_sales_orders.status` transitions to `dispatched` (setting
  `dispatched_at` and `closed_at`) **only** when 100% of snapshot item
  quantities are accounted for as dispatched with zero partial failures or
  quantity mismatches.
- Webhook responses always return `{ "ok": true }` (never secrets, artwork
  tokens, or buyer PII).

## Timeout & `uncertain` Recovery Runbook

If a submission ends in `uncertain` or remains stuck in `submitting`:

1. **Do NOT manually reorder or submit a duplicate purchase.** PicPeak blocks
   both a new API release and manual submission while a blocking row exists.
2. Check the connection's health (`Test` button) and verify the connector is
   reachable and credentials match.
3. Click **Reconcile** in the order's API fulfilment panel (or wait for the
   background worker's exponential backoff sweep, up to 8 attempts). Reconciliation
   only calls `GET /v1/submissions/:submissionId`; it never re-calls
   `POST /v1/submissions`.
4. If the connector returned `ARTWORK_URL_EXPIRED` for a delayed download, use
   **Re-issue Artwork Links**. This mints fresh expiring tokens strictly for the
   frozen `artwork_version` and `sha256` without re-rendering or altering the
   order.
5. If reconciliation repeatedly exhausts retries (`needsAttention`), inspect the
   connector and lab portal directly using `submissionId` / `providerSubmissionRef`.
   - If the lab never received the order and you must close it locally, first
     handle the customer invoice in Native Billing, then use **Close order
     manually** (`resolve`).
   - If the lab accepted the order, continue tracking via webhooks or manual
     reconciliation until all shipments complete.

## Lab Cancellation Runbook

1. Open the order in **Settings → Print Sales**.
2. In the **Print lab API fulfilment** panel, optionally enter a reason and click
   **Request Lab Cancellation** (requires `capabilities.cancel: true`).
3. Review the provider outcome:
   - `cancelled`: Lab confirmed cancellation; artwork grants are revoked.
   - `cancel_pending`: Cancellation requested; await webhook or click **Reconcile**.
   - `refused`: Production progressed too far; provider reason is recorded.
4. Separately open the linked **Native Invoice** to issue a Storno, credit note,
   or refund if appropriate. Do not assume lab cancellation settled billing.

## Conformance & Physical Sample Validation Checklist

Before enabling a `live` connection for customers:

- [ ] Run the conformance suite against the connector's **test** endpoint:
      `PRINT_LAB_CONFORMANCE_URL=https://... PRINT_LAB_CONFORMANCE_SECRET=... npx jest __tests__/services/printLabConnectorConformance.test.js`
- [ ] Verify `GET /v1/capabilities` passes in **Settings → Print Sales → API Connections**
      and reports matching `mode: "test"` and `contractVersion: "1.0"`.
- [ ] Map every active product profile revision and shipping zone; confirm stale
      mappings flag automatically when a profile revision is edited.
- [ ] Test quote rejection for unknown SKU, unsupported destination country, and
      mode mismatch.
- [ ] Test artwork download without a PicPeak login, SHA-256 verification, and
      expired-link re-issue without changing approved artwork bytes.
- [ ] Test webhook signature verification, duplicate `eventId` delivery,
      out-of-order events, multi-order split + partial dispatch, partial failure
      (`needsAttention`), and `https://`-only tracking links.
- [ ] Test timeout-after-create recovery via **Reconcile** (confirming zero
      duplicate lab orders are created).
- [ ] Test `cancellation.confirmed` and `cancellation.refused` and confirm
      native invoices remain completely untouched.
- [ ] Disable the `test` connection and verify new quotes/releases are blocked
      while history and webhooks continue working.
- [ ] Place **one studio-approved billable live sample** order. Inspect physical
      crop/bleed, colour accuracy, print finish, packaging, tracking URL, and
      dispatch status transition before opening live customer ordering.
