# Privacy-Safe Anonymized Support Bundle

PicPeak includes an on-demand **Support Bundle** generator in **Settings → System → Health** (`/api/admin/system-health/support-bundles`). It works independently of usage reporting/telemetry — bundles are stored locally on your server and are **never uploaded or transmitted automatically**. It packages diagnostic information into a temporary ZIP archive after automatically redacting secrets, credentials, and personally identifiable information (PII) so administrators can safely share troubleshooting context in GitHub issues or support requests.

## What Is Collected (Strict Allowlist)

Support bundles use a strict allowlist — PicPeak **never** dumps `process.env`, raw database tables, photo or video files, thumbnails, or session stores.

| Component | File(s) in ZIP | Contents |
| --- | --- | --- |
| `runtime` | `runtime.json` | PicPeak version & release channel, Node.js version, platform/arch, OS release, CPU count, total/free memory, process uptime/memory usage, deployment mode (Docker / production compose / single-container), and database engine type (`sqlite` or `postgresql`). Hostname, OS username, and paths are excluded. |
| `config` | `config.json` | Feature flag states, allowlisted non-secret operational environment variables (`NODE_ENV`, `STORAGE_BACKEND`, `LOG_LEVEL`, `TRUST_PROXY` shape only, `COOKIE_SECURE`, `UPDATE_CHECK_ENABLED`, `UPLOAD_MAX_FILE_SIZE`, `PHOTO_PROCESSING_CONCURRENCY`, plus boolean presence flags `REDIS_CONFIGURED`, `SMTP_ENV_CONFIGURED`, `S3_CONFIGURED`), and allowlisted non-secret `app_settings` keys (operational booleans/numbers only — never company names, emails, domains, SMTP hosts, or branding copy). |
| `health` | `health.json` | Deeply redacted dependency health snapshot, email queue processor status, aggregate pending/failed email counts, and aggregate non-PII row counts (`events`, `livePhotos`, `categories`, `adminUsers`). |
| `migrations` | `migrations.json` | Applied `knex_migrations` records (`name`, `batch`, `migration_time`). |
| `logs` | `logs/error.log`, `logs/combined.log`, `logs/security.log` | Tail of each log file (up to 2 MB read per file, filtered to the selected time window, capped at 5,000 lines per file), deeply redacted line-by-line / object-by-object. |
| *(always)* | `manifest.json` | Schema version, bundle correlation ID (`sb_...`), generation timestamp, selected options, file inventory with byte sizes and SHA-256 checksums, redaction rule summary and counts, and privacy notice. |

## Redaction & Pseudonymization Rules

Every generated bundle creates a fresh **ephemeral 32-byte random salt** in memory. The salt is never persisted to disk or included in the archive. Identifiers are pseudonymized via `HMAC-SHA256(salt, kind:value)` truncated to 6 hex characters so repeated references within the **same** bundle stay correlatable (e.g., `[REDACTED_EMAIL:a1b2c3]`), while values across **different** bundles cannot be linked.

1. **PEM Private Keys** → `[REDACTED_SECRET]`
2. **Credentialed Connection Strings / URLs** (Postgres, MySQL, Redis, AMQP, MongoDB, SMTP, HTTP/S) → `[REDACTED_SECRET]`
3. **JWTs** → `[REDACTED_SECRET]`
4. **Auth & Cookie Headers / Bearer & Basic Tokens** → `[REDACTED_SECRET]`
5. **Provider API Keys** (Stripe, GitHub, AWS, Slack, Google, webhook secrets) → `[REDACTED_SECRET]`
6. **Secret Key/Value Assignments** (`password=...`, `token=...`, `secret=...`, etc.) → `<key>=[REDACTED_SECRET]`
7. **Email Addresses** → `[REDACTED_EMAIL:<6hex>]`
8. **IPv4 and IPv6 Addresses** (both public and private) → `[REDACTED_IP:<6hex>]`
9. **URLs & Domains/Hostnames** (preserving safe technical tokens such as `node.js`, `package.json`, `error.log`, `picpeak.app`, `github.com`) → `[REDACTED_DOMAIN:<6hex>]`
10. **Absolute Filesystem Paths** → preserves `<APP_ROOT>/src/...` suffix for backend stack traces; all other paths become `[REDACTED_PATH:<6hex>]`
11. **Media / Upload Filenames** (`.jpg`, `.png`, `.webp`, `.heic`, `.raw`, `.mp4`, etc.) → `[REDACTED_FILE:<6hex>]`
12. **Instance-Specific Identifiers** (OS hostname, site URL host, studio/company name, recent gallery names/slugs, admin usernames/emails, customer emails/names/companies) → `[REDACTED_ENTITY:<6hex>]`
13. **Sensitive Structured Keys** (any object key matching password/secret/token/cookie/dsn/hash/etc.) → `[REDACTED_SECRET]`

### Fail-Closed Safety Gate

Before any ZIP archive is finalized, every serialized file (including `manifest.json`) is scanned by `scanForResidualSecrets`. If any raw PEM header, credentialed URI, JWT, or `Bearer` token remains, the build aborts immediately, deletes any temporary `.tmp` archive, marks the bundle `failed`, and records a `support_bundle_failed` audit event.

## Limitations

- Automated redaction cannot guarantee 100% removal of free-form sensitive text written into custom error messages or third-party library output that does not match known patterns or instance entities.
- Always use the built-in **Inspect & Download** preview modal to review the redacted files before sharing a bundle publicly.

## Retention, Expiry & Cleanup Policy

- Support bundle ZIPs are stored in `<STORAGE_PATH>/.support-bundles/` (mode `0o700`, dotfile-prefixed so S3 auto-import ignores it).
- Bundles expire automatically after **24 hours** (`DEFAULT_TTL_HOURS = 24`).
- At most **10** bundles are retained at a time; creating a new bundle sweeps expired archives and prunes the oldest entries above the cap.
- An hourly background cleanup scheduler (plus a boot-time sweep) deletes expired archives and any orphaned `.zip` / `.tmp` files.
- Administrators can delete any completed or failed bundle immediately from the UI.

## Audit Logging

All lifecycle actions are recorded in the admin activity log with metadata only (never bundle contents):

- `support_bundle_created`
- `support_bundle_downloaded`
- `support_bundle_deleted`
- `support_bundle_failed`

## Safe Sharing Checklist

Before attaching a support bundle to a public issue or support ticket:

1. Open **Inspect & Download** on the generated bundle.
2. Review `manifest.json` and each included file tab (`runtime.json`, `config.json`, `health.json`, `migrations.json`, and `logs/*`). If any file exceeds 64 KB and is truncated in the preview modal, extract the ZIP and review the remainder locally before sharing publicly.
3. Confirm no studio names, customer names, custom domains, or free-form sensitive notes remain in the log lines.
4. Check the confirmation box and download the ZIP.
5. Delete the bundle from PicPeak once you no longer need it (or let it auto-expire after 24 hours).
