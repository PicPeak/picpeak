/**
 * Feature flags admin endpoints (#feature-flags-settings-reorg).
 *
 * GET  /api/admin/feature-flags  → { [key]: boolean }
 * PUT  /api/admin/feature-flags  → body { [key]: boolean }, replaces in tx
 *
 * Server-side dependency rules mirror the frontend:
 *   - quotes=false  forces bills=false
 *   - calendar=false forces calendarBooking=false
 *   - quotes=false forces calendarBooking=false
 *   - galleries is hard-coded true regardless of input
 *
 * Audit log: every successful PUT writes one activity_logs row with the
 * before/after diff so changes are traceable.
 *
 * Beta-only flags (utils/releaseChannel.js BETA_ONLY_FLAGS) on a stable
 * build: GET reports them off and lists them in `unavailable` (always
 * present, empty on beta); PUT answers 409 FEATURE_UNAVAILABLE to switching
 * one on and otherwise leaves their stored rows untouched, so the admin's
 * choice is still there after an upgrade to a build that offers them.
 */

const express = require('express');
const router = express.Router();
const { db, logActivity } = require('../database/db');
const { adminAuth } = require('../middleware/auth');
const { requirePermission } = require('../middleware/permissions');
const { invalidateFeatureFlagCache } = require('../middleware/requireFeatureFlag');
const { unavailableFlags } = require('../utils/releaseChannel');
const logger = require('../utils/logger');

// Canonical flag list. Keep in sync with frontend
// `FeatureKey` union in frontend/src/contexts/FeatureFlagsContext.tsx.
const KNOWN_FLAGS = [
  'albumProducts',
  'albumDrafts',
  'printSales',
  'printLabApi',
  'galleries',
  'reminderEmails',
  // Incoming mail (migration 128) — IMAP polling of a dedicated mailbox into
  // the incoming-invoices inbox. Standalone toggle.
  'incomingMail',
  'calendar',
  'calendarBooking',
  'quotes',
  'bills',
  'messaging',
  'analytics',
  'userManagement',
  // Top-level "Clients" section (#354 follow-up). Parent flag that
  // gates the /admin/clients/* sidebar entry. customerPortal,
  // calendar, quotes, bills and messaging are conceptually its
  // children — when `clients` is off none of them surface in the
  // admin UI even if their individual flags are on.
  'clients',
  // Customer-side portal surface (#354). Gates /customer/* routes
  // and the Accounts sub-page under Clients. See migration 095.
  'customerPortal',
  // CRM developer tools sub-tab — internal helpers (test the
  // payment-check email flow without waiting 30 days, etc.).
  // Strictly opt-in.
  'crmDevelopment',
  // Tax / Steuer report — an Accounting sub-feature (moved out of CRM).
  // Independent of `bills`; forced off when the `accounting` master is off
  // (see applyDependencyRules below).
  'taxReport',
  // Statistics and yearly goals (migration 418), an Accounting sub-feature.
  // Strictly opt-in: while off, /admin/statistics answers 403 and no goal
  // reminder is sent.
  'financialStatistics',
  // Hours logging (migration 129). Master switch for the per-customer
  // Hours card + the auto-append into monthly draft / "Bill these
  // hours" flow. Independent of `bills` because hours are an INPUT to
  // bills — admin who's still in the dogfood phase may want to log
  // hours without enabling the full billing surface yet.
  'hoursLogging',
  // Contracts (migration 130). Independent of quotes/bills — contracts
  // are a standalone legal document type with their own composition
  // (blocks) and signing flow (in-browser canvas + wet-signed PDF
  // upload). Seeded block bodies are EXAMPLES ONLY; admins must have a
  // lawyer review before sending. See https://docs.picpeak.app/features/crm/disclaimers.
  'contracts',
  // Accounting (migration 122). Top-level Accounting area — inbound
  // supplier invoices, expenses + re-bill, and the tax report (which
  // relocates here from CRM when this is on). Strictly opt-in.
  'accounting',
  // Incoming invoices (migration 124) — external supplier-invoice capture +
  // re-bill. Accounting sub-feature; forced off when the `accounting` master
  // is off.
  'incomingInvoices',
  // Expenses (migration 127) — internal expenses (mileage / per-diem / cash).
  // Separate Accounting sub-feature; forced off when `accounting` is off.
  'expenses',
  // Projects (migration 120). Admin-only grouping layer above events +
  // the Project Overview cockpit ("book to project" hours control, 360°
  // rollup feed). Lights up the Clients section. Customers never see it.
  'projects',
  // WhatsApp Business API delivery channel (migration 136, #640D). Strictly
  // opt-in — operators must register a Meta-approved template before turning
  // it on. Independent of email; both can fire on the same event.
  'whatsapp',
  // Live Slideshow ("Diashow") — the per-event fullscreen kiosk link + its
  // per-event-type presets and global watermark defaults tab. Strictly opt-in;
  // gates all slideshow admin UI (per-event card, type preset, settings tab).
  'slideshow',
  // PicTransfer (migration 170) — cross-event file transfers
  // (recipient download link + optional client-upload channel). Strictly
  // opt-in; gates the sidebar entry, the /admin/transfers area AND every
  // transfer route (admin + public token routes).
  'transfers',
  // Workflow / automation engine — admin-configurable visual flows (triggers,
  // conditions, branches, loops, approval gates). Strictly opt-in; master
  // kill-switch for the Workflows admin area AND the engine's runtime side
  // effects (no run is created/resumed while off).
  'workflows',
  // Face recognition — "People in this gallery" (migration 177, #1074).
  // Requires the optional picpeak-ml sidecar container. THIS FLAG IS THE
  // GATE for the whole feature: FACE_ML_URL has a working default (the
  // compose service name), so the variable's presence proves nothing and
  // cannot be used to detect intent. While this is off the backend never
  // contacts the sidecar, the face queue idles, no face UI renders anywhere
  // and no face_status is ever written.
  //
  // Face embeddings are biometric data (GDPR Art. 9). Turning this on is only
  // the first of two deliberate actions — detection still has to be enabled
  // per event. Strictly opt-in.
  'faces',
  // Automatic scene tags (migration 297, issue 1733). Runs in the same
  // optional picpeak-ml sidecar as `faces`, but is its own switch: a scene
  // tag is not biometric data, so the face consent does not gate it. While
  // off, the tag queue idles and no tag_status is ever written. Tagging
  // still has to be enabled per gallery. Strictly opt-in.
  'autoTagging',
  // Newsletter campaigns (migration 199, #1264). Child of `clients` — mass
  // marketing mail to customer accounts, with per-customer opt-out and an
  // unsubscribe link on every send. Strictly opt-in: an install that never
  // turns this on never gains a route, a nav entry or a way to mass-mail.
  'newsletters',
  // Customer documents (migration 225, #1444) — PDF exchange in the customer
  // portal plus the Documents card on the customer record. Strictly opt-in:
  // while off, every documents route (portal and admin) answers 403.
  'documents',
  // Customer gifts (migration 343). Child of `clients` - milestone gift
  // suggestions, gift stock and the gift history on the customer record.
  // Strictly opt-in: while off, every /admin/gifts route answers 403.
  'customerGifts',
  // Backup restore tests (migration 357). Every backup is fetched back,
  // hashed and test-restored into a throwaway database. Strictly opt-in:
  // while off, nothing is tested and the /admin/backup/verifications routes
  // answer 403.
  'backupRestoreTest',
  // Website embed (migration 363, issue 1112). An <iframe> of a gallery
  // without a password on another site. Strictly opt-in: while off, every
  // embed link answers 404 and no page is frameable.
  'embed',
  // Photo editor (migration 380). Hides the editor and refuses
  // its API while off; edits already saved keep applying to what guests see.
  'photoEditor',
  // Website builder (migration 379, issue 2618). While off, `/` stays the
  // single-page public site and every builder route answers 403/404.
  'websiteBuilder',
  // Folders apart from filter categories (migration 395, issue 2742). On by
  // default: the Categories tab lists filter categories only and a category
  // cannot be switched into a folder (or back); folders live in the folder bar.
  'separateFolders',
  // Several filter categories per photo (migration 396, issue 2742). On by
  // default; needs separateFolders. Off, every reader sees the primary
  // category only and the extra categories stay stored.
  'multiCategory',
  // Image usage licences (issue #2349) — commercial licence requests, quotes,
  // frozen licence records, and confirmation PDFs. Strictly opt-in (default off).
  'licences',
];

// Spec defaults for any flag that has no row in feature_flags.
const DEFAULT_FLAGS = {
  albumProducts: false,
  albumDrafts: false,
  printSales: false,
  printLabApi: false,
  galleries: true,
  incomingMail: false,
  // F.3 — reminderEmails is a placeholder card in the Features tab
  // (lockedReason: NOT_YET_AVAILABLE). Default FALSE so it matches
  // the locked-but-off visual state of messaging / calendarBooking
  // instead of being a confusing "on but locked".
  reminderEmails: false,
  calendar: false,
  calendarBooking: false,
  quotes: false,
  bills: false,
  messaging: false,
  analytics: true,
  userManagement: true,
  clients: false,
  taxReport: false,
  financialStatistics: false,
  hoursLogging: false,
  contracts: false,
  accounting: false,
  incomingInvoices: false,
  expenses: false,
  projects: false,
  whatsapp: false,
  slideshow: false,
  transfers: false,
  workflows: false,
  licences: false,
  // #1074 — off by default is the whole "zero behaviour change" guarantee.
  faces: false,
  autoTagging: false,
  newsletters: false,
  documents: false,
  customerGifts: false,
  backupRestoreTest: false,
  embed: false,
  photoEditor: false,
  websiteBuilder: false,
  separateFolders: true,
  multiCategory: true,
};

async function readAllFlags() {
  const rows = await db('feature_flags').select('key', 'value');
  const result = { ...DEFAULT_FLAGS };
  for (const row of rows) {
    if (KNOWN_FLAGS.includes(row.key)) {
      result[row.key] = Boolean(row.value);
    }
  }
  return result;
}

function applyDependencyRules(flags) {
  const out = { ...flags };
  // Galleries is the foundation — never off.
  out.galleries = true;
  // Face recognition is unavailable on the all-in-one single-container image
  // (#1042 / PR #1068) for performance reasons — see
  // faceSettings.isSingleContainerImage. Forced false in BOTH directions:
  // GET reports it off so the UI can show it as unavailable rather than a
  // switch that silently does nothing, and PUT cannot turn it on. The backend
  // gate refuses independently, so this is presentation plus defence in
  // depth, not the enforcement itself.
  const { isSingleContainerImage } = require('../services/faceSettings');
  if (isSingleContainerImage()) out.faces = false;
  // Same sidecar, same reason (tagSettings.isFeatureEnabled refuses too).
  if (isSingleContainerImage()) out.autoTagging = false;
  // Sub-features can't outlive their parents.
  if (out.quotes === false) out.bills = false;
  if (out.calendar === false) out.calendarBooking = false;
  // Accepting a booking request drafts a quote (#2440).
  if (out.quotes === false) out.calendarBooking = false;
  // Several categories per photo build on folders being apart from them.
  if (out.separateFolders === false) out.multiCategory = false;
  // Invoices (Bills) force-enable the Accounting master: invoice VAT config
  // (codes + label) and the hourly rate live under Settings → Accounting, so
  // an install with invoices must have Accounting available. Runs BEFORE the
  // accounting→children rule so the sub-features keep their own stored state.
  if (out.bills === true) out.accounting = true;
  // Accounting is a top-level MASTER; its sub-features can't outlive it.
  // Tax export is now independent of Bills — it relocated permanently
  // into the Accounting section (its own master gate).
  if (out.accounting === false) {
    out.taxReport = false;
    out.financialStatistics = false;
    out.incomingInvoices = false;
    out.expenses = false;
  }
  // Clients parent flag is DERIVED from its children. Admins don't
  // toggle it directly in the Features tab — they enable a specific
  // sub-feature (Accounts today; Calendar/Quotes/Bills/Messaging
  // later) and the Clients sidebar section lights up automatically.
  // Computing the value here (rather than only on writes) means GET
  // /admin/feature-flags also returns a consistent state if the DB
  // ever drifts (e.g. partial migration run).
  out.clients = Boolean(
    out.customerPortal
    || out.crmDevelopment
    || out.quotes
    || out.bills
    || out.hoursLogging
    || out.contracts
    // NOTE: taxReport intentionally removed — Tax export moved to the
    // Accounting section (its own master), no longer a CRM sub-feature.
    // Migration 120 — admin-only Project Overview cockpit lives under Clients.
    || out.projects
    // Migration 137 — admin calendar lights up the Clients section.
    // (calendarBooking is gated behind `calendar` so adding the parent
    // is sufficient.)
    || out.calendar
    // Migration 199 (#1264) — newsletter campaigns live under Clients.
    || out.newsletters
    || out.customerGifts
    // future siblings (out.messaging) go here
  );
  return out;
}

/** What GET and PUT answer: unavailable flags off, and listed. */
function withAvailability(flags) {
  const unavailable = unavailableFlags();
  const out = { ...flags };
  for (const key of unavailable) out[key] = false;
  out.unavailable = unavailable;
  return out;
}

router.get('/', adminAuth, requirePermission(['settings.view', 'settings.features']), async (req, res) => {
  try {
    const flags = await readAllFlags();
    // Always run the rules so derived flags (e.g. `clients`) and
    // hard invariants (galleries always on) are consistent even if
    // the DB row is stale or missing.
    res.json(withAvailability(applyDependencyRules(flags)));
  } catch (error) {
    logger.error('Failed to read feature flags', { error: error.message });
    res.status(500).json({ error: 'Failed to read feature flags' });
  }
});

router.put('/', adminAuth, requirePermission('settings.features'), async (req, res) => {
  try {
    const body = req.body || {};
    if (typeof body !== 'object' || Array.isArray(body)) {
      return res.status(400).json({ error: 'Body must be an object of { key: boolean } pairs' });
    }

    // Validate keys + types up front.
    const cleaned = {};
    for (const [key, value] of Object.entries(body)) {
      if (!KNOWN_FLAGS.includes(key)) {
        return res.status(400).json({ error: `Unknown feature flag: ${key}` });
      }
      if (typeof value !== 'boolean') {
        return res.status(400).json({ error: `Flag ${key} must be boolean, got ${typeof value}` });
      }
      cleaned[key] = value;
    }

    // Not offered by this build: refuse switching one on; an `off` (what GET
    // reported) is ignored, so the stored value stays as it is.
    const unavailable = unavailableFlags();
    const refused = unavailable.filter((key) => cleaned[key] === true);
    if (refused.length) {
      return res.status(409).json({
        error: `Not available in this release: ${refused.join(', ')}`,
        code: 'FEATURE_UNAVAILABLE',
        flags: refused,
      });
    }
    for (const key of unavailable) delete cleaned[key];

    const before = await readAllFlags();
    const merged = applyDependencyRules({ ...before, ...cleaned });

    // Compute diff for audit log.
    const changed = {};
    for (const key of KNOWN_FLAGS) {
      if (merged[key] !== before[key]) {
        changed[key] = { from: before[key], to: merged[key] };
      }
    }

    if (Object.keys(changed).length === 0) {
      // No-op write — return current state, skip audit log.
      return res.json(withAvailability(merged));
    }

    const adminId = req.admin?.id || null;
    const adminUsername = req.admin?.username || 'unknown';

    await db.transaction(async (trx) => {
      for (const key of KNOWN_FLAGS) {
        if (unavailable.includes(key)) continue;
        const value = merged[key];
        const existing = await trx('feature_flags').where({ key }).first();
        if (existing) {
          await trx('feature_flags')
            .where({ key })
            .update({ value, updated_at: trx.fn.now(), updated_by: adminId });
        } else {
          await trx('feature_flags').insert({ key, value, updated_by: adminId });
        }
      }
      // Several categories per photo coming back on (issue 2742): a photo
      // whose primary category was cleared while it was off still carries
      // its extras; the oldest becomes its primary again (codex review).
      const multiOn = (flags) => Boolean(flags.separateFolders && flags.multiCategory);
      if (!multiOn(before) && multiOn(merged)) {
        await require('../services/photoExtraCategories').promoteOrphanExtras(trx);
      }
    });

    // Drop the requireFeatureFlag middleware's short-TTL cache so a toggle takes
    // effect immediately instead of after ≤10s.
    invalidateFeatureFlagCache();

    await logActivity(
      'feature_flags_updated',
      { changed, actor: adminUsername },
      null,
      { type: 'admin', id: adminId, name: req.admin?.username || null }
    );

    res.json(withAvailability(merged));
  } catch (error) {
    logger.error('Failed to update feature flags', { error: error.message, stack: error.stack });
    res.status(500).json({ error: 'Failed to update feature flags' });
  }
});

module.exports = router;
