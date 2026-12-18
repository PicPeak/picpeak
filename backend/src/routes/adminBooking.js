/**
 * Admin → client booking (#2440, part 2). Mounted at /api/admin/booking,
 * gated by the `calendarBooking` feature flag (and `quotes`, which accepting
 * a request needs).
 *
 *   GET    /requests            list (pending first)      quotes.view
 *   GET    /requests/:id        one request               quotes.view
 *   POST   /requests/:id/accept customer + project + quote   quotes.manage
 *                                                         + customers.create
 *                                                         + events.edit
 *   POST   /requests/:id/decline                          quotes.manage
 *   GET    /blocks  POST /blocks  DELETE /blocks/:id     quotes.view / quotes.manage
 *   GET    /settings  PUT /settings                        quotes.view / quotes.manage
 *   POST   /requests/:id/apply-deposit  book the paid deposit on an
 *                                 invoice of the deal   quotes.manage + bills.manage
 *   POST   /galleries/:eventId/unlock   open a gallery that waits for
 *                                 payment               events.edit + event owner
 *
 * Accept takes the same three permissions the manual path takes (new
 * customer, new project, new quote), so a booking request is no way around
 * any of them.
 */

const express = require('express');
const { body, param, query } = require('express-validator');
const { adminAuth } = require('../middleware/auth');
const { requirePermission, requireSuperAdmin, isSuperAdminUser } = require('../middleware/permissions');
const { isFeatureEnabled } = require('../middleware/requireFeatureFlag');
const { requireEventOwner } = require('../middleware/ownership');
const deposits = require('../services/bookingDeposits');
const { handleAsync, validateRequest, successResponse } = require('../utils/routeHelpers');
const booking = require('../services/bookingService');
const pricingFactors = require('../services/pricingFactorService');
const calendarSync = require('../services/calendarSync');
const { getApiBaseUrl, getAbsoluteFrontendUrl } = require('../utils/frontendUrl');

const OAUTH_BIND_COOKIE = 'picpeak_cal_oauth_bind';
const OAUTH_ERROR_CODE_MAP = Object.freeze({
  OAUTH_DENIED: 'denied',
  OAUTH_STATE_INVALID: 'state_invalid',
  OAUTH_STATE_EXPIRED: 'state_expired',
  OAUTH_STATE_REUSED: 'state_reused',
  OAUTH_BROWSER_MISMATCH: 'browser_mismatch',
  OAUTH_NOT_CONFIGURED: 'not_configured',
  OAUTH_CODE_MISSING: 'code_missing',
  GOOGLE_AUTH_FAILED: 'auth_failed',
  MICROSOFT_AUTH_FAILED: 'auth_failed',
});

const router = express.Router();

// Browser OAuth 2.0 callback from Google / Microsoft does not carry an admin
// Bearer token; it is authenticated by consuming the single-use HMAC-signed
// `state` parameter AND verifying the httpOnly browser-binding cookie set by
// POST /calendars/oauth/:provider/start.
router.get('/calendars/oauth/:provider/callback', async (req, res) => {
  const frontendBase = await getAbsoluteFrontendUrl(req);
  const clearBindCookie = () => res.clearCookie(OAUTH_BIND_COOKIE, {
    httpOnly: true,
    sameSite: 'lax',
    secure: Boolean(req.secure || req.protocol === 'https'),
    path: '/api/admin/booking/calendars/oauth',
  });
  const redirectBack = (params) => {
    clearBindCookie();
    const qs = new URLSearchParams({ tab: 'calendars', ...params }).toString();
    return res.redirect(302, `${frontendBase}/admin/clients/bookings?${qs}`);
  };
  try {
    if (!(await isFeatureEnabled('calendarBooking')) || !(await isFeatureEnabled('quotes'))) {
      return redirectBack({ oauthError: 'disabled' });
    }
    const provider = String(req.params.provider || '').trim().toLowerCase();
    const apiBase = await getApiBaseUrl(req);
    const redirectUri = `${apiBase}/admin/booking/calendars/oauth/${provider}/callback`;
    const browserBind = req.cookies?.[OAUTH_BIND_COOKIE] ? String(req.cookies[OAUTH_BIND_COOKIE]) : null;
    await calendarSync.completeOAuthCallback(provider, {
      code: req.query.code ? String(req.query.code) : '',
      state: req.query.state ? String(req.query.state) : '',
      error: req.query.error ? String(req.query.error) : '',
      redirectUri,
      browserBind,
    });
    return redirectBack({ oauth: 'connected' });
  } catch (err) {
    const mapped = (err && err.code && OAUTH_ERROR_CODE_MAP[err.code]) || 'failed';
    return redirectBack({ oauthError: mapped });
  }
});

router.use(adminAuth);
// Switched off with deposits still to decide: reading and deciding stay open
// (accept, decline and refund, booking the deposit, opening a gallery) until
// none is left. New blocks and settings wait for the flag.
const DECISION_ROUTES = [/^\/requests\/\d+\/(accept|decline|apply-deposit)$/, /^\/galleries\/\d+\/unlock$/];
// With `quotes` off (which also switches booking off) there is no quote or
// invoice to accept into or book on, but a paid deposit can still be
// declined and refunded, and a gallery waiting for payment opened by hand:
// otherwise it would stay locked with no way to record the payment.
const NO_QUOTES_ROUTES = [/^\/requests\/\d+\/decline$/, /^\/galleries\/\d+\/unlock$/];
function openForDecisions(flag, routes, code) {
  return async (req, res, next) => {
    try {
      if (await isFeatureEnabled(flag)) return next();
      const deciding = req.method === 'GET' || (req.method === 'POST' && routes.some((r) => r.test(req.path)));
      if (deciding && await deposits.depositDecisionsOpen()) return next();
      return res.status(403).json({ error: `${flag} feature is disabled`, code });
    } catch (err) {
      return next(err);
    }
  };
}
router.use(openForDecisions('calendarBooking', DECISION_ROUTES, 'BOOKING_DISABLED'));
router.use(openForDecisions('quotes', NO_QUOTES_ROUTES, 'QUOTES_DISABLED'));

// For the admin menu: whether the bookings page is open although the flag
// is off, because deposits still wait for a decision.
router.get(
  '/decisions-open',
  requirePermission('quotes.view'),
  handleAsync(async (req, res) => successResponse(res, { open: await deposits.depositDecisionsOpen() }))
);

function transformRequest(r, extras = {}) {
  let lines = [];
  try { lines = JSON.parse(r.estimate_lines || '[]'); } catch { lines = []; }
  return {
    id: r.id,
    reference: r.reference,
    status: r.status,
    presetId: r.preset_id || null,
    serviceName: r.service_name,
    startsAt: booking.iso(r.starts_at),
    endsAt: booking.iso(r.ends_at),
    holdExpiresAt: booking.iso(r.hold_expires_at),
    name: r.name,
    email: r.email,
    phone: r.phone || null,
    company: r.company || null,
    message: r.message || null,
    language: r.language || null,
    pricingFactors: pricingFactors.parseSnapshot(r.pricing_factors),
    estimateLines: lines.map((l) => ({ description: l.description, totalMinor: Number(l.totalMinor) || 0 })),
    estimateMinor: Number(r.estimate_minor) || 0,
    currency: r.currency,
    decidedAt: booking.iso(r.decided_at),
    declineReason: r.decline_reason || null,
    customerAccountId: r.customer_account_id || null,
    projectId: r.project_id || null,
    quoteId: r.quote_id || null,
    createdAt: booking.iso(r.created_at),
    // Part 3 — deposit and gallery unlock.
    depositMinor: Number(r.deposit_minor || 0),
    depositStatus: r.deposit_status || 'none',
    depositPaidAt: booking.iso(r.deposit_paid_at),
    depositInvoiceId: r.deposit_invoice_id || null,
    depositAppliedMinor: Number(r.deposit_applied_minor || 0),
    // What actually came in (another amount puts the deposit under review).
    depositReceivedMinor: r.deposit_received_minor == null ? null : Number(r.deposit_received_minor),
    paymentIntentId: r.payment_intent_id || null,
    galleryUnlock: r.gallery_unlock || null,
    externalEventSynced: Boolean(r.external_event_href),
    externalSyncError: r.external_sync_error || null,
    galleries: (extras.galleries || []).map((g) => ({
      id: g.id, slug: g.slug, name: g.event_name, locked: Boolean(g.payment_lock) && !g.payment_unlocked_at,
      canUnlock: Boolean(g.can_unlock),
    })),
    invoices: (extras.invoices || []).map((i) => ({
      id: i.id, number: i.invoice_number, status: i.status, currency: i.currency,
      totalMinor: Number(i.total_amount_minor), paidMinor: Number(i.paid_amount_minor || 0),
    })),
  };
}

/** Requests with their galleries and the invoices of their deal. */
async function transformRequests(rows, admin) {
  const accepted = rows.filter((r) => r.quote_id);
  const [galleries, invoices] = await Promise.all([
    deposits.galleryLocksForRequests(accepted.map((r) => r.id), admin),
    deposits.dealInvoicesForRequests(accepted),
  ]);
  return rows.map((r) => transformRequest(r, { galleries: galleries.get(r.id), invoices: invoices.get(r.id) }));
}

function transformSettings(s) {
  return {
    leadTimeHours: Number(s.lead_time_hours),
    horizonDays: Number(s.horizon_days),
    slotStepMinutes: Number(s.slot_step_minutes),
    bufferMinutes: Number(s.buffer_minutes),
    holdHours: Number(s.hold_hours),
    maxOpenRequests: Number(s.max_open_requests),
    introText: s.intro_text || null,
  };
}

function transformBlock(b) {
  return { id: b.id, startsAt: booking.iso(b.starts_at), endsAt: booking.iso(b.ends_at), note: b.note || null };
}

const idParam = param('id').isInt({ min: 1 });

router.get(
  '/requests',
  requirePermission('quotes.view'),
  [query('status').optional().isIn(booking.STATUSES)],
  handleAsync(async (req, res) => {
    validateRequest(req);
    const rows = await booking.listRequests({ status: req.query.status || null });
    return successResponse(res, { requests: await transformRequests(rows, req.admin) });
  })
);

router.get(
  '/requests/:id',
  requirePermission('quotes.view'),
  [idParam],
  handleAsync(async (req, res) => {
    validateRequest(req);
    const [row] = await transformRequests([await booking.getRequest(Number(req.params.id))], req.admin);
    return successResponse(res, { request: row });
  })
);

router.post(
  '/requests/:id/accept',
  requirePermission(['quotes.manage', 'customers.create', 'events.edit'], { requireAll: true }),
  [idParam],
  handleAsync(async (req, res) => {
    validateRequest(req);
    const row = await booking.acceptRequest(Number(req.params.id), req.admin.id);
    const [out] = await transformRequests([row], req.admin);
    return successResponse(res, { request: out });
  })
);

router.post(
  '/requests/:id/decline',
  requirePermission('quotes.manage'),
  [idParam, body('reason').optional({ values: 'falsy' }).isString().isLength({ max: 2000 })],
  handleAsync(async (req, res) => {
    validateRequest(req);
    const row = await booking.declineRequest(Number(req.params.id), req.admin.id, req.body.reason);
    const [out] = await transformRequests([row], req.admin);
    return successResponse(res, { request: out });
  })
);

// Retry a request's external calendar event (issue 2830): write, update or
// remove it to match the request. Failures land on the request again.
router.post(
  '/requests/:id/calendar-sync',
  requirePermission('quotes.manage'),
  [idParam],
  handleAsync(async (req, res) => {
    validateRequest(req);
    const row = await booking.syncCalendarEvent(Number(req.params.id));
    if (!row) return res.status(404).json({ error: 'Booking request not found' });
    const [out] = await transformRequests([row], req.admin);
    return successResponse(res, { request: out });
  })
);

router.post(
  '/requests/:id/apply-deposit',
  requirePermission(['quotes.manage', 'bills.manage'], { requireAll: true }),
  [idParam, body('invoiceId').isInt({ min: 1 })],
  handleAsync(async (req, res) => {
    validateRequest(req);
    const row = await deposits.applyDepositToInvoice(Number(req.params.id), Number(req.body.invoiceId), req.admin.id);
    const [out] = await transformRequests([row], req.admin);
    return successResponse(res, { request: out });
  })
);

router.post(
  '/galleries/:eventId/unlock',
  requirePermission('events.edit'),
  [param('eventId').isInt({ min: 1 })],
  // Owner only, not an assigned admin: opening before payment is a money
  // decision (the issue 743 rule for such actions).
  requireEventOwner,
  handleAsync(async (req, res) => {
    validateRequest(req);
    await deposits.unlockGallery(Number(req.params.eventId));
    return successResponse(res, { unlocked: true });
  })
);

router.get(
  '/blocks',
  requirePermission('quotes.view'),
  handleAsync(async (req, res) => {
    const rows = await booking.listBlocks({ from: new Date(Date.now() - 86400000) });
    return successResponse(res, { blocks: rows.map(transformBlock) });
  })
);

router.post(
  '/blocks',
  requirePermission('quotes.manage'),
  [body('startsAt').isISO8601(), body('endsAt').isISO8601(), body('note').optional({ values: 'falsy' }).isString().isLength({ max: 255 })],
  handleAsync(async (req, res) => {
    validateRequest(req);
    const row = await booking.createBlock(req.body, req.admin.id);
    return successResponse(res, { block: transformBlock(row) }, 201);
  })
);

router.delete(
  '/blocks/:id',
  requirePermission('quotes.manage'),
  [idParam],
  handleAsync(async (req, res) => {
    validateRequest(req);
    await booking.deleteBlock(Number(req.params.id));
    return successResponse(res, { deleted: true });
  })
);

router.get(
  '/settings',
  requirePermission('quotes.view'),
  handleAsync(async (req, res) => {
    const [settings, hours] = await Promise.all([booking.getSettings(), booking.workingHours()]);
    return successResponse(res, {
      settings: transformSettings(settings),
      timezone: hours.timezone,
      hasBusinessHours: Boolean(hours.schedule && Object.values(hours.schedule).some((d) => d.length)),
      // Stripe's smallest charge per currency: a smaller deposit is raised
      // to it (the service form says so).
      depositMinimumsMinor: deposits.STRIPE_MINIMUM_MINOR,
    });
  })
);

router.put(
  '/settings',
  requirePermission('quotes.manage'),
  [
    body('leadTimeHours').optional().isInt(),
    body('horizonDays').optional().isInt(),
    body('slotStepMinutes').optional().isInt(),
    body('bufferMinutes').optional().isInt(),
    body('holdHours').optional().isInt(),
    body('maxOpenRequests').optional().isInt(),
    body('introText').optional({ nullable: true }).isString().isLength({ max: 5000 }),
  ],
  handleAsync(async (req, res) => {
    validateRequest(req);
    const saved = await booking.saveSettings({
      lead_time_hours: req.body.leadTimeHours,
      horizon_days: req.body.horizonDays,
      slot_step_minutes: req.body.slotStepMinutes,
      buffer_minutes: req.body.bufferMinutes,
      hold_hours: req.body.holdHours,
      max_open_requests: req.body.maxOpenRequests,
      intro_text: req.body.introText,
    });
    return successResponse(res, { settings: transformSettings(saved) });
  })
);

// ---------------------------------------------------------------------
// External two-way calendar sync (CalDAV + provider-agnostic interface)
// ---------------------------------------------------------------------

router.get(
  '/calendars',
  requirePermission('quotes.view'),
  handleAsync(async (req, res) => {
    const connections = await calendarSync.listConnections();
    return successResponse(res, { connections });
  })
);

router.get(
  '/calendars/oauth/config',
  requirePermission('quotes.view'),
  handleAsync(async (req, res) => {
    const apiBaseUrl = await getApiBaseUrl(req);
    const providers = await calendarSync.getOAuthConfigStatus({ apiBaseUrl });
    return successResponse(res, { providers });
  })
);

router.put(
  '/calendars/oauth/:provider/config',
  requireSuperAdmin(),
  [
    param('provider').isIn(calendarSync.OAUTH_PROVIDERS),
    body('clientId').isString().trim().isLength({ min: 1, max: 512 }),
    body('clientSecret').optional({ values: 'falsy' }).isString().isLength({ min: 1, max: 1024 }),
    body('tenantId').optional({ values: 'falsy' }).isString().trim().isLength({ min: 1, max: 128 }),
  ],
  handleAsync(async (req, res) => {
    validateRequest(req);
    const saved = await calendarSync.saveOAuthConfig(req.params.provider, {
      clientId: req.body.clientId,
      clientSecret: req.body.clientSecret,
      tenantId: req.body.tenantId,
    });
    const apiBaseUrl = await getApiBaseUrl(req);
    const providers = await calendarSync.getOAuthConfigStatus({ apiBaseUrl });
    return successResponse(res, { config: saved, providers });
  })
);

router.post(
  '/calendars/oauth/:provider/start',
  requirePermission('quotes.manage'),
  [
    param('provider').isIn(calendarSync.OAUTH_PROVIDERS),
    body('name').optional({ values: 'falsy' }).isString().trim().isLength({ max: 120 }),
    body('failClosed').optional().isBoolean(),
    body('writeBackMode').optional().isIn(calendarSync.WRITE_BACK_MODES),
  ],
  handleAsync(async (req, res) => {
    validateRequest(req);
    const provider = String(req.params.provider).trim().toLowerCase();
    const apiBase = await getApiBaseUrl(req);
    const redirectUri = `${apiBase}/admin/booking/calendars/oauth/${provider}/callback`;
    const { authUrl, browserBind } = await calendarSync.startOAuthFlow(provider, req.body, {
      adminId: req.admin.id,
      redirectUri,
    });
    res.cookie(OAUTH_BIND_COOKIE, browserBind, {
      httpOnly: true,
      sameSite: 'lax',
      secure: Boolean(req.secure || req.protocol === 'https'),
      maxAge: 10 * 60 * 1000,
      path: '/api/admin/booking/calendars/oauth',
    });
    return successResponse(res, { authUrl });
  })
);

router.post(
  '/calendars',
  requirePermission('quotes.manage'),
  [
    body('provider').optional().isIn(Object.keys(calendarSync.PROVIDERS)),
    body('name').isString().trim().isLength({ min: 1, max: 120 }),
    body('serverUrl').isString().trim().isLength({ min: 1, max: 2048 }),
    body('username').optional({ values: 'falsy' }).isString().trim().isLength({ min: 1, max: 255 }),
    body('password').optional({ values: 'falsy' }).isString().isLength({ min: 1, max: 1024 }),
    body('allowPrivateNetwork').optional().isBoolean(),
    body('failClosed').optional().isBoolean(),
    body('writeBackMode').optional().isIn(calendarSync.WRITE_BACK_MODES),
  ],
  handleAsync(async (req, res) => {
    validateRequest(req);
    const isSuperAdmin = await isSuperAdminUser(req.admin.id);
    const connection = await calendarSync.createConnection(req.body, req.admin.id, { isSuperAdmin });
    return successResponse(res, { connection }, 201);
  })
);

router.put(
  '/calendars/:id',
  requirePermission('quotes.manage'),
  [
    idParam,
    body('name').optional().isString().trim().isLength({ min: 1, max: 120 }),
    body('enabled').optional().isBoolean(),
    body('failClosed').optional().isBoolean(),
    body('allowPrivateNetwork').optional().isBoolean(),
    body('writeBackMode').optional().isIn(calendarSync.WRITE_BACK_MODES),
    body('serverUrl').optional().isString().trim().isLength({ min: 1, max: 2048 }),
    body('username').optional().isString().trim().isLength({ min: 1, max: 255 }),
    body('password').optional().isString().isLength({ min: 1, max: 1024 }),
    body('calendars').optional().isArray({ max: 100 }),
    body('calendars.*.id').optional().isInt({ min: 1 }),
    body('calendars.*.checkConflicts').optional().isBoolean(),
    body('calendars.*.writeTarget').optional().isBoolean(),
  ],
  handleAsync(async (req, res) => {
    validateRequest(req);
    const isSuperAdmin = await isSuperAdminUser(req.admin.id);
    const connection = await calendarSync.updateConnection(Number(req.params.id), req.body, { isSuperAdmin });
    return successResponse(res, { connection });
  })
);

router.post(
  '/calendars/:id/refresh',
  requirePermission('quotes.manage'),
  [idParam],
  handleAsync(async (req, res) => {
    validateRequest(req);
    const connection = await calendarSync.refreshConnection(Number(req.params.id));
    return successResponse(res, { connection });
  })
);

router.delete(
  '/calendars/:id',
  requirePermission('quotes.manage'),
  [idParam],
  handleAsync(async (req, res) => {
    validateRequest(req);
    const id = Number(req.params.id);
    // Holds and events of requests that no longer hold a slot go with the
    // connection; live bookings stay in the studio's calendar (issue 2830).
    const cleanup = await booking.prepareConnectionDelete(id);
    await calendarSync.deleteConnection(id);
    return successResponse(res, { deleted: true, removedEvents: cleanup.removed, keptEvents: cleanup.kept });
  })
);

module.exports = router;
