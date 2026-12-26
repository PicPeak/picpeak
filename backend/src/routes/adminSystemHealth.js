/**
 * Admin → System Health
 *
 * Endpoint mounted at /api/admin/system-health. The "Backup
 * integrity" sub-endpoint is the on-demand verifier for CRM
 * document artefacts — confirms every `*_path` column on quotes /
 * contracts / invoices points at a file that actually exists on
 * disk and (where a `*_sha256` column is set) the file's bytes
 * still hash to the expected value.
 *
 * Per the design decisions locked with the maintainer:
 *   - On-demand only; no scheduler (D1)
 *   - Not auto-triggered after restore (D2)
 *   - Wet-upload contracts are hash-verified same as system-rendered (D3)
 *
 * Read-only. Returns a JSON report — never mutates DB or fs.
 */

const fs = require('fs');
const express = require('express');
const rateLimit = require('express-rate-limit');
const { body, param, query } = require('express-validator');
const { adminAuth } = require('../middleware/auth');
const { noStoreCache } = require('../middleware/noStoreCache');
const { requirePermission, userHasAnyPermission } = require('../middleware/permissions');
const { isFeatureEnabled } = require('../middleware/requireFeatureFlag');
const { handleAsync, validateRequest, successResponse } = require('../utils/routeHelpers');
const { buildContentDisposition } = require('../utils/filenameSanitizer');
const { rateLimitKey } = require('../utils/rateLimitKey');
const { verifyDocumentArtefacts } = require('../services/backupIntegrityService');
const { getCoverageReport } = require('../services/backupCoverageService');
const { getQueueProcessorStatus } = require('../services/emailProcessor');
const dependencyHealth = require('../services/dependencyHealth');
const { runDoctorChecks } = require('../services/doctorService');
const { CAPABILITIES, isCapability } = require('../services/capabilities');
const { toMillis } = require('../utils/queueTimestamps');
const { redactAddresses } = require('../utils/recipientRedaction');
const {
  isEncryptedEmailData, isProtectedEmailType, PROTECTED_PENDING_STATUS,
} = require('../utils/emailQueueEncryption');
const { parseEmailData } = require('../utils/emailSecretRedaction');
const { db, logActivity } = require('../database/db');
const { mayReachQueuedEmail, queuedEmailListScope } = require('../middleware/emailQueueOwnership');
const { EMAIL_MAX_ATTEMPTS } = require('../utils/emailQueueRetry');
const supportBundleService = require('../services/supportBundleService');

const router = express.Router();
const PENDING_EMAIL_STATUSES = ['pending', PROTECTED_PENDING_STATUS];
const SUPPORT_BUNDLE_PERMISSIONS = ['system.manage', 'settings.edit'];

const supportBundleCreateLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 5,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => (req.admin?.id ? `admin:${req.admin.id}` : rateLimitKey(req)),
  message: {
    error: 'Too many support bundles requested. Please wait before creating another.',
    code: 'RATE_LIMIT_EXCEEDED',
  },
});

router.use(adminAuth);

const VALID_SCOPES = ['quote', 'contract', 'contract-signature', 'invoice'];

// Every column of signing evidence that fieldEncryption writes (#1446).
const EVIDENCE_COLUMNS = ['name_enc', 'email_enc', 'ip_enc', 'user_agent_enc', 'decline_reason_enc'];
// A cap so a large install can't turn the health page into a table scan that
// reads every signer row; the newest rows are the ones that matter for
// "is the current key the one in use".
const EVIDENCE_SCAN_LIMIT = 2000;

/**
 * How much stored evidence the current key can still read (#1446).
 *
 * Each value carries `v1:<keyId>:` in front of it, so the key a row was
 * written under is a prefix read rather than a decryption — counting is
 * cheap and never touches the key material.
 */
async function evidenceKeyUsage(currentKeyId) {
  const fieldEncryption = require('../utils/fieldEncryption');
  const rows = await db('contract_signers')
    .orderBy('id', 'desc')
    .limit(EVIDENCE_SCAN_LIMIT)
    .select('id', ...EVIDENCE_COLUMNS);
  const byKeyId = {};
  let values = 0;
  for (const row of rows) {
    for (const column of EVIDENCE_COLUMNS) {
      if (!row[column]) continue;
      const keyId = fieldEncryption.keyIdOf(row[column]) || 'unreadable';
      byKeyId[keyId] = (byKeyId[keyId] || 0) + 1;
      values += 1;
    }
  }
  const underCurrent = byKeyId[currentKeyId] || 0;
  const otherKeyIds = Object.keys(byKeyId).filter((id) => id !== currentKeyId).sort();
  // The key ring (#1446): older keys that are still available open their
  // values; only values under a key nobody has any more are unreadable.
  const readable = new Set(fieldEncryption.ringKeyIds());
  const unreadableValues = Object.entries(byKeyId)
    .filter(([id]) => !readable.has(id))
    .reduce((sum, [, count]) => sum + count, 0);
  return {
    readableKeyIds: [...readable],
    unreadableValues,
    valuesUnderOlderKeys: values - underCurrent - unreadableValues,
    // Kept for the panel that already reads these two: the newest key id in
    // use, and whether it is the current one.
    storedKeyId: otherKeyIds.length ? otherKeyIds[0] : (values ? currentKeyId : null),
    matchesStored: values === 0 ? null : otherKeyIds.length === 0,
    storedValues: values,
    storedValuesUnderCurrentKey: underCurrent,
    storedKeyIds: byKeyId,
    scanTruncated: rows.length === EVIDENCE_SCAN_LIMIT,
  };
}

/**
 * GET /api/admin/system-health/status
 *
 * What the app depends on and which capabilities that leaves available, from
 * the last probes. Runs no query of its own, though admin auth does. Probe
 * details can name hosts and paths: this stays behind admin auth.
 */
router.get(
  '/status',
  requirePermission(['settings.view', 'system.view']),
  handleAsync(async (req, res) => successResponse(res, dependencyHealth.snapshot())),
);

/**
 * GET /api/admin/system-health/doctor
 *
 * Read-only deployment health diagnostics (equivalent to `picpeak doctor`).
 * Active SMTP verification is only available via POST /doctor.
 */
router.get(
  '/doctor',
  requirePermission(['settings.view', 'system.view']),
  handleAsync(async (req, res) => {
    const report = await runDoctorChecks({ testSmtp: false, req });
    return successResponse(res, report);
  }),
);

router.post(
  '/doctor',
  requirePermission(['system.manage', 'settings.edit']),
  handleAsync(async (req, res) => {
    const testSmtp = req.body?.testSmtp === true;
    const report = await runDoctorChecks({ testSmtp, req });
    return successResponse(res, report);
  }),
);

/**
 * POST /api/admin/system-health/status/recheck
 *
 * Probes now. A dependency that answers well recovers at once instead of
 * waiting out its stable run, for the admin who just fixed the share.
 */
router.post(
  '/status/recheck',
  requirePermission('system.manage'),
  handleAsync(async (req, res) => {
    const snapshot = await dependencyHealth.recheck();
    await logActivity('degradation_rechecked', {}, null, { type: 'admin', id: req.admin.id, name: req.admin.username });
    return successResponse(res, snapshot);
  }),
);

/**
 * PUT /api/admin/system-health/status/settings
 *
 * Observe or enforce, and which capabilities an admin forced off. Only catalog
 * names are accepted, so this cannot reach a security check. There is no
 * force-on: a broken dependency cannot be overruled from here.
 */
router.put(
  '/status/settings',
  requirePermission('system.manage'),
  [
    body('enforcement').optional().isIn(['observe', 'enforce']),
    body('forcedOff').optional().isArray({ max: Object.keys(CAPABILITIES).length }),
    body('forcedOff.*').isString().custom(isCapability),
    body('cpuThresholds').optional().isObject(),
    body('cpuThresholds.throttlePercent').if(body('cpuThresholds').exists()).isInt({ min: 20, max: 95 }).toInt(),
    body('cpuThresholds.resumePercent').if(body('cpuThresholds').exists()).isInt({ min: 5, max: 90 }).toInt(),
  ],
  handleAsync(async (req, res) => {
    validateRequest(req);
    const { enforcement, forcedOff, cpuThresholds } = req.body;
    // Both values arrive together, so this check needs no stored state to race.
    // Without a gap between the two, the workers would flip at every reading.
    if (cpuThresholds && cpuThresholds.resumePercent >= cpuThresholds.throttlePercent) {
      return res.status(400).json({ error: 'The resume point must be below the throttle limit', code: 'INVALID_LOAD_THRESHOLDS' });
    }
    const changes = {
      enforcement,
      forcedOff,
      cpuThresholds: cpuThresholds && {
        throttlePercent: cpuThresholds.throttlePercent,
        resumePercent: cpuThresholds.resumePercent,
      },
    };
    const snapshot = await dependencyHealth.updateSettings(changes);
    await logActivity('degradation_settings_updated', changes, null, {
      type: 'admin', id: req.admin.id, name: req.admin.username,
    });
    return successResponse(res, snapshot);
  }),
);

router.get(
  '/backup-integrity',
  requirePermission(['settings.view', 'system.view']),
  [
    // CSV string like `?scope=contract,invoice`. Each member must be
    // one of the four known scopes. Empty / omitted means full scan.
    query('scope').optional({ values: 'falsy' }).isString().isLength({ max: 128 }),
  ],
  handleAsync(async (req, res) => {
    validateRequest(req);
    let scope;
    if (req.query.scope) {
      scope = String(req.query.scope)
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
      // Defense-in-depth: reject unknown scope tokens so a typo doesn't
      // silently scan everything when the caller wanted just one slice.
      const unknown = scope.filter((s) => !VALID_SCOPES.includes(s));
      if (unknown.length > 0) {
        return res.status(400).json({
          error: `Unknown scope(s): ${unknown.join(', ')}`,
          code: 'BACKUP_INTEGRITY_UNKNOWN_SCOPE',
          validScopes: VALID_SCOPES,
        });
      }
    }
    const report = await verifyDocumentArtefacts({ scope });
    return successResponse(res, { report });
  }),
);

/**
 * GET /api/admin/system-health/backup-coverage
 *
 * Stage C of the backup-hardening plan. Returns the data-driven
 * coverage report — what the next "Run Backup Now" will include /
 * skip / silently miss, plus the database-dump status block.
 *
 * Read-only, on-demand. No scope parameter — the report is cheap
 * (only top-level directory listing under STORAGE_PATH, no recursion).
 *
 * See backupCoverageService.js for the full rationale and the
 * coverage-classification rules.
 */
router.get(
  '/backup-coverage',
  requirePermission(['settings.view', 'system.view']),
  handleAsync(async (req, res) => {
    const report = await getCoverageReport();
    return successResponse(res, { report });
  }),
);

/**
 * How long an email may sit due-but-unsent before it counts as waiting rather
 * than merely in flight.
 *
 * The processor wakes every 60s and takes 10 rows a pass, so it clears on the
 * order of 100 rows inside this window — not thousands. A burst larger than
 * that will therefore show up here for a while even though nothing is wrong,
 * which is why the processor's own state is reported above this list rather
 * than inferred from it: "running, last pass sent 10" next to a backlog reads
 * very differently from "not running" next to the same backlog.
 */
const WAITING_EMAIL_GRACE_MS = 10 * 60 * 1000;

/**
 * Why the two time comparisons happen in JS (toMillis) and not in the WHERE
 * clause: SQLite orders INTEGER before TEXT regardless of value, so comparing
 * the ms-number this column really holds against a bound ISO string is true
 * for EVERY row -- a mail queued one second ago reads as ten minutes overdue,
 * and a scheduled_at years in the future reads as already due. Binding a Date
 * instead is no fix either, since knex hands sqlite3 a Date the same way and
 * jest's sandbox Dates stringify to "[object Object]" (see CLAUDE.md).
 *
 * The time filtering happens in JS, so the candidate rows have to be paged
 * rather than cut off with a single LIMIT: a queue holding a thousand
 * future-scheduled rows (split-payment invoices) would otherwise fill one page
 * with rows that all get filtered out and hide the due row behind them,
 * reporting an empty waiting list. Paging also removes the dependency on
 * ORDER BY created_at being meaningful, which it is not on SQLite when numeric
 * and text timestamps are mixed.
 *
 * WAITING_SCAN_MAX bounds the work: past it the response is explicitly a
 * sample, which the 200-row cap already made it.
 */
const WAITING_PAGE_SIZE = 500;
const WAITING_SCAN_MAX = 10000;
const WAITING_REPORT_LIMIT = 200;

// Recipients are customer addresses (customers.view data): without that
// permission they are blanked, also inside delivery errors.
const mapEmailRow = (r, seesRecipients) => ({
  id: r.id,
  recipientEmail: seesRecipients ? r.recipient_email : null,
  emailType: r.email_type,
  status: r.status === PROTECTED_PENDING_STATUS ? 'pending' : r.status,
  retryCount: r.retry_count,
  errorMessage: seesRecipients ? r.error_message : redactAddresses(r.error_message),
  createdAt: r.created_at,
});

/**
 * GET /api/admin/system-health/failures
 *
 * Surfaces background failures that would otherwise go unnoticed. v1
 * covers stuck/failed outbound emails: rows the queue processor has
 * given up on (status='failed') or exhausted its retries on
 * (status='pending' AND retry_count >= EMAIL_MAX_ATTEMPTS — the processor
 * only picks up retry_count below it). Trigger: a 14h window where 'quote_sent' template
 * errors left invoices unsent with no admin-visible signal.
 *
 * #1262 added the other half. A queue nobody is working produces no failures
 * at all: the rows sit at status='pending' with retry_count 0, matching
 * neither branch above, and the page reported "all clear" while not one email
 * had gone out. That happens whenever the processor never started, or every
 * pass returns early because the transport will not initialise. So the
 * response also carries emails that are DUE and still unsent
 * (`waitingEmails`), plus what the processor itself last did (`processor`).
 */
router.get(
  '/failures',
  requirePermission(['settings.view', 'system.view']),
  handleAsync(async (req, res) => {
    // Only mail the caller may reach (middleware/emailQueueOwnership): the
    // rows carry recipients, and the actions below are held to the same rule.
    const scope = await queuedEmailListScope(req.admin);
    const stuckEmails = await scope(db('email_queue'))
      .where(function () {
        this.where('status', 'failed')
          .orWhere(function () {
            this.whereIn('status', PENDING_EMAIL_STATUSES).andWhere('retry_count', '>=', EMAIL_MAX_ATTEMPTS);
          });
      })
      .orderBy('created_at', 'desc')
      .limit(200)
      .select('id', 'recipient_email', 'email_type', 'status', 'retry_count', 'error_message', 'created_at');

    // Deliberately mirrors the processor's own pickup predicate — pending,
    // under the retry cap, and past any scheduled_at — so a row listed here is
    // one it should already have taken. Rows over the cap are the `stuckEmails`
    // set above and must not be counted twice.
    //
    // Only the engine-safe half of that predicate runs in SQL; the two time
    // comparisons are done in JS — see utils/queueTimestamps.
    const now = Date.now();
    const dueBefore = now - WAITING_EMAIL_GRACE_MS;
    const isWaiting = (r) => {
      const scheduledAt = toMillis(r.scheduled_at);
      // Parked for later on purpose — split-payment invoices, the
      // business-hours floor. Not being sent yet is the point of those.
      if (scheduledAt !== null && scheduledAt > now) return false;
      const createdAt = toMillis(r.created_at);
      // An unreadable created_at cannot be judged overdue; leave it alone
      // rather than reporting every such row as waiting.
      if (createdAt === null) return false;
      // The grace window runs from the moment the row became DUE, not from
      // when it was queued. An invoice created three days ago and scheduled
      // until a minute ago has had one minute of the processor's attention,
      // not three days of it — measuring from created_at would report every
      // split-payment and business-hours mail as unworked the instant it came
      // due, which is most of what this panel would then be showing.
      const dueSince = scheduledAt === null ? createdAt : Math.max(createdAt, scheduledAt);
      return dueSince <= dueBefore;
    };

    const waitingEmails = [];
    let scanTruncated = false;
    let scanned = 0;
    for (let offset = 0; offset < WAITING_SCAN_MAX; offset += WAITING_PAGE_SIZE) {
      // eslint-disable-next-line no-await-in-loop
      const page = await scope(db('email_queue'))
        .whereIn('status', PENDING_EMAIL_STATUSES)
        .where('retry_count', '<', EMAIL_MAX_ATTEMPTS)
        .orderBy('id', 'asc')
        .offset(offset)
        .limit(WAITING_PAGE_SIZE)
        .select('id', 'recipient_email', 'email_type', 'status', 'retry_count',
          'error_message', 'created_at', 'scheduled_at');
      if (page.length === 0) break;
      let examined = 0;
      for (const row of page) {
        examined += 1;
        if (isWaiting(row)) waitingEmails.push(row);
        if (waitingEmails.length >= WAITING_REPORT_LIMIT) break;
      }
      scanned += examined;
      if (waitingEmails.length >= WAITING_REPORT_LIMIT) {
        // Stopped because the response is full, not because the queue is. Any
        // row left unexamined -- in this page or in pages after it -- may also
        // be waiting, so the count is a floor and the report is partial.
        scanTruncated = examined < page.length || page.length === WAITING_PAGE_SIZE;
        break;
      }
      if (page.length < WAITING_PAGE_SIZE) break;
      // Ran out of budget with rows still unread. A queue this size whose head
      // is all future-scheduled could be hiding a due row past the cap, so the
      // empty result below is "not found yet", not "none" — and the UI must
      // not turn it into an all-clear.
      if (offset + WAITING_PAGE_SIZE >= WAITING_SCAN_MAX) scanTruncated = true;
    }

    // Customer documents waiting for a review, or rejected (#1444). Uploads
    // stay pending until an admin marks them clean, so a growing pending
    // count is the thing to notice here.
    // The counts belong to the documents feature: with it off, no route
    // answers for it, this one included. Ops admins (settings.view /
    // system.view) see the aggregate, as they do for the rest of this page.
    // Plus 24-hour abuse signals (slice 9): attempts on other customers'
    // documents, quota refusals, rate-limit hits.
    const customerDocuments = await isFeatureEnabled('documents')
      ? {
        ...await require('../services/customerDocumentsService').getReviewCounts(),
        abuse: await require('../services/customerDocumentAbuse').last24hCounts(),
        // Configured / reachable / last success (slice 8). Never the host.
        scanner: await require('../services/scanners/clamd').health(),
      }
      : null;
    // Where the key for signing evidence comes from (#1446): the env var, the
    // file in business-docs (backed up), or not created yet. Never the key.
    const fieldEncryption = require('../utils/fieldEncryption');
    const evidenceKey = fieldEncryption.keyStatus();
    const backupStatus = await require('../services/backupService').getBackupStatus();
    const backupAuthentication = {
      signingKey: backupStatus.signingKey || require('../utils/backupManifestKey').keyStatus(),
      latestManifest: backupStatus.manifestAuthentication || { authenticated: false, state: 'unavailable' },
    };
    // Stored evidence names the key it was written under. A key that changed
    // — a rotated env var, a restore that brought back another key file —
    // leaves names, emails and addresses unreadable and invitations going out
    // to '', so say so here rather than letting it surface as blank data.
    //
    // Counted across every encrypted column rather than read off the newest
    // row: a key that changed part-way through leaves older rows under the
    // old id, and looking only at the newest name_enc reported "all fine"
    // while most of the evidence on the install was unreadable.
    if (evidenceKey.keyId) {
      Object.assign(evidenceKey, await evidenceKeyUsage(evidenceKey.keyId));
    }

    // Enumeration and replay signals on the signing links, last 24 hours
    // (#1446): counts per kind and the alerts that went out. No addresses.
    const signingSignals = await require('../services/contract/signingSignals').summary();
    const seesRecipients = await userHasAnyPermission(req.admin.id, ['customers.view']);

    return successResponse(res, {
      backupAuthentication,
      // Restore tests (null with the backupRestoreTest flag off).
      backupVerification: backupStatus.verification || null,
      signingSignals,
      stuckEmails: stuckEmails.map((r) => mapEmailRow(r, seesRecipients)),
      waitingEmails: waitingEmails.map((r) => mapEmailRow(r, seesRecipients)),
      processor: getQueueProcessorStatus(),
      customerDocuments,
      evidenceKey,
      counts: {
        stuckEmails: stuckEmails.length,
        waitingEmails: waitingEmails.length,
        pendingScanned: scanned,
      },
      // True when the pending queue was larger than this endpoint will read.
      scanTruncated,
    });
  }),
);

/**
 * POST /failures/email/:id/retry — re-queue a stuck email (status back to
 * pending, retry_count reset, error cleared, scheduled_at cleared so the
 * 60s processor picks it up on its next pass).
 *
 * Deliberately does NOT send the mail itself. An earlier revision flushed the
 * row here via processEmailQueue({ onlyId }), which reads better but races:
 * nothing claims a row before the transport is invoked, so a flush overlapping
 * the scheduled pass has both of them sending the same email. Saving 60
 * seconds is not worth a duplicate landing in a customer's inbox.
 *
 * That is also why waiting rows carry no actions at all — they are already
 * pending with retries and schedule clear, so this endpoint would rewrite them
 * to the state they are in and change nothing. What a waiting row needs is the
 * processor fixed, which the panel above it says.
 *
 * KNOWN, deliberate: clearing scheduled_at leaves created_at at the original
 * enqueue time, so a retried old row shows up in the waiting list right away
 * looking overdue, until the processor sends it on its next tick. Restarting
 * that clock needs a timestamp written here, and there is no shape that works:
 * a Date matches how queueEmail writes the column and how processEmailQueue
 * compares it, but jest's sandbox Dates store as "[object Object]" (CLAUDE.md)
 * so it cannot be tested; an ISO string tests fine but stores as TEXT, and
 * SQLite then orders it above the numeric bound in the processor's own pickup
 * query, leaving the row unsendable. A requeued_at column would settle it.
 * Cosmetic either way, and not worth risking a stuck row for.
 */
router.post(
  '/failures/email/:id/retry',
  requirePermission('system.manage'),
  handleAsync(async (req, res) => {
    const id = parseInt(req.params.id, 10);
    if (!Number.isFinite(id) || id <= 0) return res.status(400).json({ error: 'Invalid id' });
    // Same per-row rule as the Messages and project mail routes; 404 so the
    // route does not tell which ids exist.
    if (!(await mayReachQueuedEmail(req.admin, id))) return res.status(404).json({ error: 'Email not found' });
    const row = await db('email_queue').where({ id }).first('id', 'email_type', 'email_data', 'recipient_email', 'status');
    if (!row) return res.status(404).json({ error: 'Email not found' });
    // Same rule as the Messages retry: a mail held back for a customer who
    // takes no administrative emails (migration 300) is not retried while
    // the switch is on. A row queued before it went on keeps its decision.
    if (row.status === 'suppressed' && await require('../services/_adminEmailOptOut').isRowHeldBack(row)) {
      return res.status(409).json({ error: 'This customer takes no administrative emails, so this email isn\'t sent.', code: 'NO_ADMIN_EMAILS' });
    }
    const encrypted = isEncryptedEmailData(parseEmailData(row.email_data));
    if (isProtectedEmailType(row.email_type) && !encrypted) {
      return res.status(409).json({ error: 'Create a new invitation or password reset; this recovery email cannot be retried.' });
    }
    const updated = await db('email_queue').where({ id }).update({
      status: encrypted ? PROTECTED_PENDING_STATUS : 'pending',
      retry_count: 0,
      error_message: null,
      scheduled_at: null,
      // A retry starts the outage allowance again, like the attempts.
      deferred_since: null,
    });
    if (!updated) return res.status(404).json({ error: 'Email not found' });
    return successResponse(res, { retried: true });
  }),
);

/**
 * DELETE /failures/email/:id — dismiss a stuck email (remove the row so
 * it stops surfacing). Use when the failure is understood + won't be sent.
 */
router.delete(
  '/failures/email/:id',
  requirePermission('system.manage'),
  handleAsync(async (req, res) => {
    const id = parseInt(req.params.id, 10);
    if (!Number.isFinite(id) || id <= 0) return res.status(400).json({ error: 'Invalid id' });
    if (!(await mayReachQueuedEmail(req.admin, id))) return res.status(404).json({ error: 'Email not found' });
    await db('email_queue').where({ id }).del();
    return successResponse(res, { dismissed: true });
  }),
);

// ---------------------------------------------------------------------------
// Privacy-safe anonymized support bundles (#1409)
// ---------------------------------------------------------------------------

const supportBundleOptionsValidation = [
  body('timeWindowHours')
    .optional()
    .isInt()
    .toInt()
    .isIn(supportBundleService.ALLOWED_TIME_WINDOWS_HOURS),
  body('components')
    .optional()
    .isArray({ min: 1, max: supportBundleService.ALL_COMPONENTS.length }),
  body('components.*')
    .isString()
    .isIn(supportBundleService.ALL_COMPONENTS),
];

const supportBundleIdValidation = [
  param('id').matches(supportBundleService.BUNDLE_ID_RE).withMessage('Invalid support bundle ID'),
];

function sendServiceError(res, err, next) {
  if (err && typeof err.status === 'number') {
    return res.status(err.status).json({
      error: err.message,
      ...(err.code ? { code: err.code } : {}),
    });
  }
  return next(err);
}

router.get(
  '/support-bundles',
  noStoreCache,
  requirePermission(SUPPORT_BUNDLE_PERMISSIONS),
  handleAsync(async (req, res) => {
    const bundles = await supportBundleService.listSupportBundles();
    return successResponse(res, {
      bundles,
      metadata: {
        allowedTimeWindowsHours: supportBundleService.ALLOWED_TIME_WINDOWS_HOURS,
        allComponents: supportBundleService.ALL_COMPONENTS,
        defaultTtlHours: supportBundleService.DEFAULT_TTL_HOURS,
      },
    });
  }),
);

router.post(
  '/support-bundles/estimate',
  noStoreCache,
  requirePermission(SUPPORT_BUNDLE_PERMISSIONS),
  supportBundleOptionsValidation,
  handleAsync(async (req, res, next) => {
    validateRequest(req);
    try {
      const estimate = await supportBundleService.estimateBundleSize({
        timeWindowHours: req.body.timeWindowHours,
        components: req.body.components,
      });
      return successResponse(res, { estimate });
    } catch (err) {
      return sendServiceError(res, err, next);
    }
  }),
);

router.post(
  '/support-bundles',
  noStoreCache,
  requirePermission(SUPPORT_BUNDLE_PERMISSIONS),
  supportBundleCreateLimiter,
  supportBundleOptionsValidation,
  handleAsync(async (req, res, next) => {
    validateRequest(req);
    try {
      const { bundle, buildPromise } = await supportBundleService.createSupportBundle({
        admin: req.admin,
        timeWindowHours: req.body.timeWindowHours,
        components: req.body.components,
      });
      // Background build handles its own errors; attach a no-op catch to prevent unhandledRejection.
      buildPromise.catch(() => {});
      return successResponse(res, { bundle }, 202);
    } catch (err) {
      return sendServiceError(res, err, next);
    }
  }),
);

router.get(
  '/support-bundles/:id/preview',
  noStoreCache,
  requirePermission(SUPPORT_BUNDLE_PERMISSIONS),
  supportBundleIdValidation,
  handleAsync(async (req, res, next) => {
    validateRequest(req);
    try {
      const preview = await supportBundleService.getSupportBundlePreview(req.params.id);
      return successResponse(res, preview);
    } catch (err) {
      return sendServiceError(res, err, next);
    }
  }),
);

router.get(
  '/support-bundles/:id/download',
  noStoreCache,
  requirePermission(SUPPORT_BUNDLE_PERMISSIONS),
  supportBundleIdValidation,
  handleAsync(async (req, res, next) => {
    validateRequest(req);
    try {
      const { filePath, filename } = await supportBundleService.getSupportBundleForDownload(
        req.params.id,
        req.admin,
      );
      res.set('Content-Type', 'application/zip');
      res.set('Content-Disposition', buildContentDisposition(filename, 'attachment'));
      const stream = fs.createReadStream(filePath);
      stream.on('error', next);
      res.on('close', () => {
        if (!res.writableEnded) stream.destroy();
      });
      return stream.pipe(res);
    } catch (err) {
      return sendServiceError(res, err, next);
    }
  }),
);

router.delete(
  '/support-bundles/:id',
  noStoreCache,
  requirePermission(SUPPORT_BUNDLE_PERMISSIONS),
  supportBundleIdValidation,
  handleAsync(async (req, res, next) => {
    validateRequest(req);
    try {
      const result = await supportBundleService.deleteSupportBundle(req.params.id, req.admin);
      return successResponse(res, result);
    } catch (err) {
      return sendServiceError(res, err, next);
    }
  }),
);

module.exports = router;
