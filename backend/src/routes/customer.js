const { isGalleryAvailable, isGalleryExpired } = require('../utils/galleryLifecycle');
/**
 * Customer dashboard routes
 *
 * Mounted at /api/customer (see server.js). Every endpoint here requires
 * a valid 'customer' JWT — see middleware/customerAuth.js.
 */

const express = require('express');
const bcrypt = require('bcrypt');
const jwt = require('jsonwebtoken');
const crypto = require('crypto');
const { body, param, validationResult } = require('express-validator');
const { db, logActivity } = require('../database/db');
const { getBcryptRounds, MAX_PASSWORD_LENGTH, rejectWeakCustomerPassword } = require('../utils/passwordValidation');
const { resolveStoredPathStrict, contractPdfRoots } = require('../utils/safePath');
const { buildContentDisposition } = require('../utils/filenameSanitizer');
const { buildPdfFilename } = require('../utils/pdfFilename');
const { pipeStreamToResponse, answerVanished } = require('../utils/streamResponse');
const logger = require('../utils/logger');
const { errorResponse, safeValidationErrors } = require('../utils/routeHelpers');
const { getClientIp } = require('../utils/requestIp');
const { customerAuth } = require('../middleware/customerAuth');
const { setGalleryAuthCookies } = require('../utils/tokenUtils');
const rateLimit = require('express-rate-limit');
const { receiveDocumentUpload, discardTempFile, sendDocumentAttachment } = require('../middleware/customerDocumentUpload');
const documentFormats = require('../services/documentFormats');
const customerAccountsService = require('../services/customerAccountsService');
const customerContactsService = require('../services/customerContactsService');
const customerDocumentsService = require('../services/customerDocumentsService');
const customerDocumentNotifications = require('../services/customerDocumentNotifications');
const customerDocumentAbuse = require('../services/customerDocumentAbuse');
const customerDocumentRequestsService = require('../services/customerDocumentRequestsService');
const customerPortalService = require('../services/customerPortalService');
const briefService = require('../services/briefService');
const { isInvoiceEditable, orPaidAwaitingDelivery } = require('../services/invoice/helpers');
const invoiceStripePayments = require('../services/invoice/stripePayments');
const { rateLimitKey } = require('../utils/rateLimitKey');
const publicDocumentViews = require('../services/publicDocumentViews');
const { clientIpForAudit } = require('../utils/clientIp');
const contractSignedPdfUpload = require('../utils/contractSignedPdfUpload');
const { auditedUpdate } = require('../services/accountingHistory');
const { neverFrozen } = require('../services/contract/helpers');
const { toDateOnly } = require('../utils/dateOnly');

// Gate a customer-facing route on the global master flag, the per-customer
// override AND a contact's own right — getEffectiveFeaturesForSession combines
// them, so an admin disabling e.g. Bills globally is honoured even when
// feature_bills=true on the row. Sends the 403 and returns false on denial;
// the session's features (truthy) if allowed.
async function customerFeatureAllowed(req, res, featureKey, label) {
  const eff = await customerAccountsService.getEffectiveFeaturesForSession(req.customer);
  if (!eff || !eff[featureKey]) {
    res.status(403).json({ error: `${label} are disabled for this account`, code: 'CUSTOMER_FEATURE_DISABLED' });
    return false;
  }
  return eff;
}

// A contact's right to change something, on top of the read gate a route
// already has. Sends the 403 and returns false on denial.
function customerMayAct(req, res, area) {
  if (customerContactsService.hasRight(req.customer.rights, area, 'act')) return true;
  res.status(403).json({ error: 'Your login may not do this', code: 'CUSTOMER_RIGHT_MISSING' });
  return false;
}

// A contact's view of a document or request: the gallery and contract it hangs
// on are those areas', so the documents right alone does not show them.
function linksForSession(req, dto) {
  const { rights } = req.customer;
  const out = { ...dto };
  if (!customerContactsService.hasRight(rights, 'galleries')) {
    out.eventId = null;
    if ('eventName' in out) out.eventName = null;
    if ('eventSlug' in out) out.eventSlug = null;
  }
  if ('contractId' in out && !customerContactsService.hasRight(rights, 'contracts')) out.contractId = null;
  return out;
}

// These two routes are the older signing flow, which takes any typed name and
// has no signer row to match a contact against.
function holderSigns(req, res) {
  if (!req.customer.contactId) return true;
  res.status(403).json({ error: 'You are not a signer of this contract.', code: 'SIGNER_NOT_FOUND' });
  return false;
}

function customerMaySeeGalleries(req, res) {
  if (customerContactsService.hasRight(req.customer.rights, 'galleries')) return true;
  res.status(403).json({ error: 'Galleries are disabled for this login', code: 'CUSTOMER_RIGHT_MISSING' });
  return false;
}

/**
 * Camel→snake mapping used by the self-service profile PUT. Same field set
 * as the admin update endpoint minus is_active (admin-only) and
 * preferred_language / notes (admin-only metadata, not customer-facing).
 */
const PROFILE_FIELD_MAP = {
  salutation: 'salutation',
  firstName: 'first_name',
  lastName: 'last_name',
  displayName: 'display_name',
  phone: 'phone',
  companyName: 'company_name',
  vatId: 'vat_id',
  addressLine1: 'address_line1',
  addressLine2: 'address_line2',
  postalCode: 'postal_code',
  city: 'city',
  state: 'state',
  countryCode: 'country_code',
  preferredLanguage: 'preferred_language',
};
const CUSTOMER_NAME_FIELDS = new Set(['first_name', 'last_name', 'display_name', 'company_name']);
// What a contact's own profile holds; the rest of the map is the company's.
const CONTACT_PROFILE_FIELDS = new Set(['salutation', 'first_name', 'last_name', 'display_name', 'phone', 'preferred_language']);

function shapeProfile(row) {
  if (!row) return null;
  return {
    id: row.id,
    email: row.email,
    salutation: row.salutation,
    firstName: row.first_name,
    lastName: row.last_name,
    displayName: row.display_name,
    phone: row.phone,
    companyName: row.company_name,
    vatId: row.vat_id,
    addressLine1: row.address_line1,
    addressLine2: row.address_line2,
    postalCode: row.postal_code,
    city: row.city,
    state: row.state,
    countryCode: row.country_code,
    preferredLanguage: row.preferred_language || 'en',
    // Newsletter consent (migration 199, #1264). Read-only here — it is
    // changed through /profile/marketing, which logs the consent change
    // with its own activity entry rather than burying it in a generic
    // profile update.
    marketingOptOut: row.marketing_opt_out === true
      || row.marketing_opt_out === 1
      || row.marketing_opt_out === '1',
  };
}

// A contact sees their own person, and the company's data with the right for
// it. Newsletter consent stays with the customer's own address.
function shapeContactProfile(account, contact, rights) {
  const company = customerContactsService.hasRight(rights, 'company') ? shapeProfile(account) : {};
  return {
    ...shapeProfile(contact),
    id: account.id,
    companyName: company.companyName ?? null,
    vatId: company.vatId ?? null,
    addressLine1: company.addressLine1 ?? null,
    addressLine2: company.addressLine2 ?? null,
    postalCode: company.postalCode ?? null,
    city: company.city ?? null,
    state: company.state ?? null,
    countryCode: company.countryCode ?? null,
    preferredLanguage: contact.preferred_language || account.preferred_language || 'en',
    marketingOptOut: false,
  };
}

async function loadProfile(req) {
  const row = await db('customer_accounts').where('id', req.customer.id).first();
  if (!row || !req.customer.contactId) return shapeProfile(row);
  const contact = await db('customer_contacts').where('id', req.customer.contactId).first();
  return shapeContactProfile(row, contact, req.customer.rights);
}

const router = express.Router();

const GALLERY_TOKEN_TTL_SECONDS = 24 * 60 * 60;

// ---- list assigned events ---------------------------------------------

router.get('/events', customerAuth, async (req, res) => {
  try {
    if (!customerMaySeeGalleries(req, res)) return;
    const events = await customerAccountsService.listEventsForCustomer(req.customer.id);
    // shapeEvent adds `availability` (active | expired | unavailable), decided
    // server-side so the portal never works out expiry from the browser clock.
    res.json({ events: events.map(customerPortalService.shapeEvent) });
  } catch (error) {
    errorResponse(res, error, 500, 'Failed to load events');
  }
});

// ---- access-token exchange --------------------------------------------

/**
 * Customer JWT → Gallery JWT exchange.
 *
 * The gallery API and frontend already expect a 'gallery' token in the
 * gallery_token / gallery_token_{slug} cookie. Rather than teach every
 * gallery code path about a third token type, we mint a fresh gallery
 * token here when the customer is assigned to the event. The frontend
 * stores it in the slug-specific cookie via the existing
 * storeGalleryToken() utility, and from that point on the gallery loads
 * exactly as if the per-event password had been entered.
 *
 * Returns 403 if the customer is not assigned, 404 if the event slug is
 * unknown, 410 if the event is archived/expired (so the dashboard can
 * surface a useful "this gallery has expired" message rather than just
 * an opaque 403).
 */
router.get('/events/:slug/access-token', [
  customerAuth,
  param('slug').isString().notEmpty(),
], async (req, res) => {
  try {
    const errors = validationResult(req);
    if (!errors.isEmpty()) {
      return res.status(400).json({ errors: safeValidationErrors(errors) });
    }
    if (!customerMaySeeGalleries(req, res)) return undefined;

    const { slug } = req.params;
    const event = await db('events').where('slug', slug).first();
    if (!event) {
      return res.status(404).json({ error: 'Event not found' });
    }
    if (event.is_archived) {
      return res.status(410).json({ error: 'This gallery has been archived' });
    }
    if (isGalleryExpired(event)) {
      return res.status(410).json({ error: 'This gallery has expired' });
    }

    if (!isGalleryAvailable(event)) {
      // Only an assigned customer may distinguish a live gallery's pause
      // from a gallery they cannot access. No gallery token is minted.
      if (isGalleryAvailable(event, { allowTemporarilyDisabled: true })
          && await customerAccountsService.customerHasAccessToEvent(req.customer.id, event.id)) {
        return res.status(403).json({ error: 'This gallery is temporarily unavailable.', code: 'GALLERY_TEMPORARILY_DISABLED' });
      }
      return res.status(404).json({ error: 'Event not found' });
    }

    const hasAccess = await customerAccountsService.customerHasAccessToEvent(
      req.customer.id,
      event.id
    );
    if (!hasAccess) {
      logger.warn('Customer attempted to access unassigned event', {
        customerId: req.customer.id,
        eventId: event.id,
        slug,
      });
      return res.status(403).json({ error: 'You do not have access to this gallery' });
    }

    const ipAddress = getClientIp(req);
    // customerAuth already verified this token; its iat (and jti, if any) is
    // the portal session's revocation key, so logging out ends this token too.
    const portalSession = jwt.decode(req.token) || {};
    // Never outlive the portal session: its revocation row is cleaned up at
    // its own exp, after which a longer-lived gallery token would work again.
    const portalSecondsLeft = Number.isFinite(portalSession.exp)
      ? portalSession.exp - Math.floor(Date.now() / 1000) : GALLERY_TOKEN_TTL_SECONDS;
    const galleryTtlSeconds = Math.max(1, Math.min(GALLERY_TOKEN_TTL_SECONDS, portalSecondsLeft));
    // Same shape as /api/auth/gallery/verify — keep them in sync so the
    // gallery middleware (verifyGalleryAccess) doesn't need a code change.
    const token = jwt.sign({
      parentIat: portalSession.iat,
      ...(portalSession.jti && { parentJti: portalSession.jti }),
      eventId: event.id,
      eventSlug: event.slug,
      type: 'gallery',
      // Unique per token: the revocation key falls back to eventId+iat otherwise,
      // so one guest's logout would revoke every same-second login (#1357).
      jti: crypto.randomUUID(),
      ip: ipAddress,
      loginTime: Date.now(),
      // Rechecked on each gallery/media request, including account status.
      via: 'customer',
      customerId: req.customer.id,
      ...(req.customer.contactId && { contactId: req.customer.contactId }),
    }, process.env.JWT_SECRET, {
      expiresIn: galleryTtlSeconds,
      issuer: 'picpeak-auth',
    });

    // Mirror the cookie-write that /api/auth/gallery/verify performs on
    // password success. Without this, the freshly-minted token only lives
    // in the dashboard's sessionStorage; GalleryAuthProvider runs
    // cleanupOldGalleryAuth() on mount and sweeps every gallery_token_*
    // sessionStorage key, including the one we just stored. The cookie
    // (which that cleanup helper does NOT touch when it's slug-scoped)
    // is what keeps the customer authenticated after navigation, hard
    // reloads, and tab restores.
    setGalleryAuthCookies(res, token, event.slug);

    await db('access_logs').insert({
      event_id: event.id,
      ip_address: ipAddress,
      user_agent: req.headers['user-agent'] || '',
      action: 'login_success',
    });

    await logActivity('customer_event_access',
      { customerId: req.customer.id, eventId: event.id, slug },
      event.id,
      { type: 'customer', id: req.customer.id, name: req.customer.email }
    );

    res.json({
      token,
      event: {
        id: event.id,
        slug: event.slug,
        eventName: event.event_name,
      },
    });
  } catch (error) {
    errorResponse(res, error, 500, 'Failed to issue access token');
  }
});

// ---- self-service profile ----------------------------------------------

/**
 * GET /profile
 *
 * Returns the full customer profile (everything the customer can edit on
 * their own profile page). The /auth/session endpoint deliberately stays
 * narrow — only the fields the layout needs — to keep the auth payload
 * tight; this endpoint is the canonical "give me everything" read.
 */
router.get('/profile', customerAuth, async (req, res) => {
  try {
    const profile = await loadProfile(req);
    if (!profile) {
      return res.status(404).json({ error: 'Profile not found' });
    }
    res.json({ profile });
  } catch (error) {
    errorResponse(res, error, 500, 'Failed to load profile');
  }
});

/**
 * PUT /profile
 *
 * Self-service edit. Accepts the same field set as the admin endpoint but
 * deliberately excludes:
 *   - email          (would invalidate the login credential silently)
 *   - is_active      (admin-only)
 *   - notes          (admin-only metadata)
 *   - billing_email  (kept admin-managed for now; we'll surface it later
 *                     when the quotes/bills flows actually need a separate
 *                     billing contact)
 *   - password_hash  (separate /profile/password endpoint)
 */
router.put('/profile', [
  customerAuth,
  body('salutation').optional({ nullable: true }).isString().isLength({ max: 32 }),
  body('firstName').optional({ nullable: true }).isString().isLength({ max: 80 }),
  body('lastName').optional({ nullable: true }).isString().isLength({ max: 80 }),
  body('displayName').optional({ nullable: true }).isString().isLength({ max: 120 }),
  body('phone').optional({ nullable: true }).isString().isLength({ max: 40 }),
  body('companyName').optional({ nullable: true }).isString().isLength({ max: 120 }),
  body('vatId').optional({ nullable: true }).isString().isLength({ max: 40 }),
  body('addressLine1').optional({ nullable: true }).isString().isLength({ max: 255 }),
  body('addressLine2').optional({ nullable: true }).isString().isLength({ max: 255 }),
  body('postalCode').optional({ nullable: true }).isString().isLength({ max: 20 }),
  body('city').optional({ nullable: true }).isString().isLength({ max: 120 }),
  body('state').optional({ nullable: true }).isString().isLength({ max: 120 }),
  body('countryCode').optional({ nullable: true }).isString().isLength({ max: 2 }),
  body('preferredLanguage').optional().isString().isLength({ max: 8 }),
], async (req, res) => {
  try {
    const errors = validationResult(req);
    if (!errors.isEmpty()) {
      return res.status(400).json({ errors: safeValidationErrors(errors) });
    }

    // Normalise incoming values: trim strings, drop empty → null so the DB
    // doesn't end up with `' '` rows that look populated but render blank.
    const updates = {};
    for (const [camel, snake] of Object.entries(PROFILE_FIELD_MAP)) {
      if (!Object.prototype.hasOwnProperty.call(req.body, camel)) continue;
      let value = req.body[camel];
      if (typeof value === 'string') value = value.trim();
      // One stored form per name (NFC), as the admin update path writes it.
      if (typeof value === 'string' && CUSTOMER_NAME_FIELDS.has(snake)) value = value.normalize('NFC');
      if (value === '') value = null;
      if (snake === 'country_code' && value) {
        value = String(value).toUpperCase().slice(0, 2);
      }
      updates[snake] = value;
    }
    updates.updated_at = new Date();
    const changedFields = Object.keys(updates).filter((k) => k !== 'updated_at');

    // The holder's row is both person and company. A contact's person is their
    // own row, and the company's fields take the company right.
    if (req.customer.contactId) {
      const company = {};
      for (const [field, value] of Object.entries(updates)) {
        if (field !== 'updated_at' && !CONTACT_PROFILE_FIELDS.has(field)) {
          company[field] = value;
          delete updates[field];
        }
      }
      if (Object.keys(company).length > 0) {
        if (!customerMayAct(req, res, 'company')) return undefined;
        await auditedUpdate(db, 'customer_accounts', { id: req.customer.id },
          { ...company, updated_at: new Date() },
          { actor: portalActor(req), source: 'customer.portal.profile' });
      }
      await db('customer_contacts').where('id', req.customer.contactId).update(updates);
    } else {
      await auditedUpdate(db, 'customer_accounts', { id: req.customer.id }, updates, {
        actor: { type: 'customer', id: req.customer.id, name: req.customer.displayName || null },
        source: 'customer.portal.profile',
      });
    }

    await logActivity('customer_self_profile_update',
      { customerId: req.customer.id, fields: changedFields },
      null,
      { type: 'customer', id: req.customer.id, name: req.customer.email }
    );

    res.json({ profile: await loadProfile(req) });
  } catch (error) {
    errorResponse(res, error, 500, 'Failed to update profile');
  }
});

/**
 * GET /profile/marketing
 *
 * Newsletter consent, on its own endpoint (migration 199, #1264).
 *
 * Not folded into PUT /profile because a consent change is an auditable
 * event: it needs its own `customer_marketing_opt_out` activity entry with
 * the source recorded, and burying it in a 14-field profile update would
 * lose that. Transactional mail is unaffected either way, which the response
 * says explicitly so the UI never has to guess.
 */
router.get('/profile/marketing', customerAuth, async (req, res) => {
  try {
    if (req.customer.contactId) return res.json({ marketingOptOut: false, marketingOptOutAt: null });
    const row = await db('customer_accounts')
      .where('id', req.customer.id)
      .select('marketing_opt_out', 'marketing_opt_out_at')
      .first();
    if (!row) return res.status(404).json({ error: 'Profile not found' });
    res.json({
      marketingOptOut: row.marketing_opt_out === true
        || row.marketing_opt_out === 1
        || row.marketing_opt_out === '1',
      marketingOptOutAt: row.marketing_opt_out_at || null,
    });
  } catch (error) {
    errorResponse(res, error, 500, 'Failed to load marketing preferences');
  }
});

/**
 * PUT /profile/marketing  { optOut: boolean }
 */
router.put('/profile/marketing', [
  customerAuth,
  body('optOut').isBoolean(),
], async (req, res) => {
  try {
    const errors = validationResult(req);
    if (!errors.isEmpty()) {
      return res.status(400).json({ errors: safeValidationErrors(errors) });
    }
    // The newsletter goes to the customer's own address, which is theirs to
    // decide about.
    if (req.customer.contactId) {
      return res.status(403).json({ error: 'Your login may not do this', code: 'CUSTOMER_RIGHT_MISSING' });
    }
    const newsletterService = require('../services/newsletterService');
    await newsletterService.setMarketingOptOut(
      req.customer.id,
      Boolean(req.body.optOut),
      'portal',
      { type: 'customer', id: req.customer.id, name: req.customer.email }
    );
    res.json({ marketingOptOut: Boolean(req.body.optOut) });
  } catch (error) {
    errorResponse(res, error, 500, 'Failed to update marketing preferences');
  }
});

/**
 * POST /profile/password
 *
 * Customer changes their own password. Requires the current password as
 * proof of identity (so a stolen session cookie can't pivot to a permanent
 * takeover without also having the old password). Bumps
 * password_changed_at so any other active sessions for this customer get
 * invalidated on next request via the customerAuth middleware check.
 */
router.post('/profile/password', [
  customerAuth,
  body('currentPassword').isString().isLength({ min: 1, max: MAX_PASSWORD_LENGTH }),
  body('newPassword').isString().isLength({ min: 8, max: MAX_PASSWORD_LENGTH })
    .withMessage('Password must be at least 8 characters'),
], async (req, res) => {
  try {
    const errors = validationResult(req);
    if (!errors.isEmpty()) {
      return res.status(400).json({ errors: safeValidationErrors(errors) });
    }

    const { currentPassword, newPassword } = req.body;

    if (rejectWeakCustomerPassword(res, newPassword)) return;

    const contactId = req.customer.contactId;
    const row = contactId
      ? await customerContactsService.credentialFor(req.customer.email)
      : await db('customer_accounts').where('id', req.customer.id).first();
    if (!row || !row.password_hash) {
      return res.status(400).json({ error: 'Password change unavailable' });
    }
    const ok = await bcrypt.compare(currentPassword, row.password_hash);
    if (!ok) {
      return res.status(401).json({ error: 'Current password is incorrect' });
    }

    const newHash = await bcrypt.hash(newPassword, getBcryptRounds());
    if (contactId) {
      const updated = await customerContactsService.setPassword(req.customer.email, newHash);
      if (updated !== 1) return res.status(401).json({ error: 'Current password is incorrect' });
    } else {
      // Not a billing field, so this leaves no history entry.
      await auditedUpdate(db, 'customer_accounts', { id: req.customer.id }, {
        password_hash: newHash,
        password_changed_at: new Date(),
        updated_at: new Date(),
      }, { actor: { type: 'customer', id: req.customer.id }, source: 'customer.portal.password' });
    }

    await logActivity('customer_password_change',
      { customerId: req.customer.id },
      null,
      { type: 'customer', id: req.customer.id, name: req.customer.email }
    );

    res.json({ message: 'Password updated' });
  } catch (error) {
    errorResponse(res, error, 500, 'Failed to change password');
  }
});

// ---- quotes (customer-facing read-only) ------------------------------
// Lists quotes belonging to the logged-in customer. Scoped strictly to
// the customer's own customer_account_id so a stale or stolen token can
// never see another customer's quotes. Returns the same shape the admin
// list does, minus fields that are admin-only (internal_notes, pdf_path,
// created_by_admin_id). Disabled when the customer has `feature_quotes`
// off OR the global `quotes` flag is off — the frontend's RequireFeature
// already hides the sidebar entry, but we belt-and-braces it here so a
// direct API hit gets a 403 instead of leaking rows.
router.get('/quotes', customerAuth, async (req, res) => {
  try {
    // Customer-feature gate — master flag AND per-customer override.
    if (!(await customerFeatureAllowed(req, res, 'quotes', 'Quotes'))) return;
    const rows = await db('quotes')
      .where({ customer_account_id: req.customer.id })
      // Hide drafts — they're admin scratch work; nothing has been
      // sent to the customer yet. Mirrors the invoice list above
      // which suppresses 'scheduled' + 'cancelled' for the same
      // reason. Customers should only see quotes the admin has
      // actually issued (sent / accepted / declined / expired /
      // converted).
      .whereNotIn('status', ['draft'])
      .orderBy('issue_date', 'desc')
      .orderBy('id', 'desc')
      .select(
        'id', 'quote_number', 'status', 'currency',
        'issue_date', 'valid_until', 'event_name', 'event_date',
        'net_amount_minor', 'vat_rate', 'vat_amount_minor',
        'shipping_amount_minor', 'total_amount_minor',
        'intro_text', 'outro_text',
        // What intro / outro {{placeholders}} read (#1451); not returned.
        'language', 'hours', 'days',
        'sent_at', 'responded_at', 'response_locked_at',
        'accepted_at', 'declined_at',
      );

    // Intro / outro keep their {{placeholders}}; resolve them for display
    // (texts without any return as they are, without a lookup).
    const { resolveQuoteTexts } = require('../services/quoteTemplateService');
    const textsByQuote = new Map();
    for (const q of rows) {
      textsByQuote.set(q.id, await resolveQuoteTexts({ ...q, customer_account_id: req.customer.id }));
    }

    // Whether each quote can still be answered. The list used to carry the
    // live accept/decline token so the dashboard could link to the public
    // page, which put a bearer secret — usable with no login and no emailed
    // code — into every portal response. The portal now answers through
    // POST /quotes/:id/respond with the customer's session instead.
    const usableTokens = await publicDocumentViews.usableQuoteTokens(rows.map((r) => r.id));

    res.json({
      quotes: rows.map((q) => ({
        id: q.id,
        quoteNumber: q.quote_number,
        status: q.status,
        currency: q.currency,
        issueDate: toDateOnly(q.issue_date),
        validUntil: toDateOnly(q.valid_until),
        eventName: q.event_name,
        eventDate: toDateOnly(q.event_date),
        netAmountMinor: q.net_amount_minor,
        vatRate: q.vat_rate == null ? null : Number(q.vat_rate),
        vatAmountMinor: q.vat_amount_minor,
        shippingAmountMinor: q.shipping_amount_minor,
        totalAmountMinor: q.total_amount_minor,
        introText: textsByQuote.get(q.id).introText,
        outroText: textsByQuote.get(q.id).outroText,
        sentAt: q.sent_at,
        respondedAt: q.responded_at,
        responseLockedAt: q.response_locked_at,
        acceptedAt: q.accepted_at,
        declinedAt: q.declined_at,
        canRespond: customerContactsService.hasRight(req.customer.rights, 'quotes', 'act')
          && publicDocumentViews.quoteAcceptsResponse(q) && usableTokens.has(q.id),
      })),
    });
  } catch (error) {
    errorResponse(res, error, 500, 'Failed to load quotes');
  }
});

// ---- invoices (customer-facing read-only + PDF) ----------------------
// Mirrors /quotes — list owned by the customer with the same feature
// gate. Adds a PDF download endpoint so customers can grab the rendered
// invoice from their dashboard.
const invoiceStripeLimiter = rateLimit({
  windowMs: 60000,
  max: 20,
  keyGenerator: rateLimitKey,
  standardHeaders: true,
  legacyHeaders: false,
});

router.get('/invoices', customerAuth, async (req, res) => {
  try {
    // Customer-feature gate — master flag AND per-customer override.
    if (!(await customerFeatureAllowed(req, res, 'bills', 'Invoices'))) return;
    // Visibility rules for the customer-facing list:
    //   - Hide `scheduled` always (drafts the admin is still tweaking).
    //   - Show `sent`, `overdue`, `paid` always (the customer's
    //     outstanding + paid history).
    //   - Show `cancelled` ONLY when `cancellation_storno_id IS NOT NULL`,
    //     i.e. the cancellation was made customer-visible via a
    //     Stornorechnung (migration 114). Soft-cancelled drafts stay
    //     hidden — the customer never saw the draft, so a "cancelled"
    //     phantom in their list would just be confusing.
    //   - Show `kind='storno'` rows (status='sent' after sendStorno)
    //     unconditionally — they're the customer's legal proof of
    //     cancellation and the only document with the §14c reversal.
    const rows = await db('invoices')
      .leftJoin('invoices as cancels_inv', 'invoices.cancels_invoice_id', 'cancels_inv.id')
      .leftJoin('invoices as cancellation_storno', 'invoices.cancellation_storno_id', 'cancellation_storno.id')
      .where({ 'invoices.customer_account_id': req.customer.id })
      .where((q) => orPaidAwaitingDelivery(q.whereNotIn('invoices.status', ['scheduled', 'pending_delivery', 'skipped'])))
      .andWhere(function () {
        this.whereNot('invoices.status', 'cancelled').orWhereNotNull('invoices.cancellation_storno_id');
      })
      .orderBy('invoices.issue_date', 'desc')
      .orderBy('invoices.id', 'desc')
      .select(
        'invoices.id', 'invoices.kind', 'invoices.invoice_number', 'invoices.status', 'invoices.currency',
        'invoices.issue_date', 'invoices.due_date',
        // Inline event snapshot (migration 123) — the customer portal
        // shows event_name next to the invoice number, mirroring the
        // quotes list.
        'invoices.event_name', 'invoices.event_date',
        'invoices.installment_index', 'invoices.installment_total', 'invoices.installment_label',
        'invoices.net_amount_minor', 'invoices.vat_rate', 'invoices.vat_amount_minor',
        'invoices.shipping_amount_minor', 'invoices.total_amount_minor',
        'invoices.paid_amount_minor', 'invoices.paid_at',
        'invoices.is_monthly_draft',
        'invoices.late_fee_amount_minor', 'invoices.reminder_level', 'invoices.sent_at',
        // Lineage — drives the Storno banner / cancelled-by-Storno
        // indicator on the customer's bills page. Self-join the
        // linked rows so we can surface the human invoice_number,
        // not just the bare DB row id.
        'invoices.cancels_invoice_id', 'invoices.cancellation_storno_id',
        'cancels_inv.invoice_number as cancels_invoice_number',
        'cancellation_storno.invoice_number as cancellation_storno_number',
      );
    const stripeAvailable = await invoiceStripePayments.isStripeAvailableForInvoices();
    const stripeSummaries = await invoiceStripePayments.getCustomerInvoicePaymentSummaries(
      req.customer.id,
      rows.map((i) => i.id),
    );
    res.json({
      stripeAvailable,
      invoices: rows.map((i) => ({
        id: i.id,
        kind: i.kind || 'invoice',
        invoiceNumber: i.invoice_number,
        status: i.status,
        currency: i.currency,
        issueDate: toDateOnly(i.issue_date),
        dueDate: toDateOnly(i.due_date),
        installmentIndex: i.installment_index,
        installmentTotal: i.installment_total,
        installmentLabel: i.installment_label,
        netAmountMinor: i.net_amount_minor,
        vatRate: i.vat_rate == null ? null : Number(i.vat_rate),
        vatAmountMinor: i.vat_amount_minor,
        shippingAmountMinor: i.shipping_amount_minor,
        totalAmountMinor: i.total_amount_minor,
        paidAmountMinor: i.paid_amount_minor,
        paidAt: i.paid_at,
        lateFeeAmountMinor: i.late_fee_amount_minor,
        reminderLevel: i.reminder_level,
        sentAt: i.sent_at,
        cancelsInvoiceId: i.cancels_invoice_id || null,
        cancelsInvoiceNumber: i.cancels_invoice_number || null,
        cancellationStornoId: i.cancellation_storno_id || null,
        cancellationStornoNumber: i.cancellation_storno_number || null,
        eventName: i.event_name || null,
        eventDate: toDateOnly(i.event_date),
        stripePayable: invoiceStripePayments.evaluateInvoiceEligibility(i, { stripeEnabled: stripeAvailable }).eligible,
        stripePayment: stripeSummaries.get(i.id) || null,
      })),
    });
  } catch (error) {
    errorResponse(res, error, 500, 'Failed to load invoices');
  }
});

router.post(
  '/invoices/:id/stripe-checkout',
  customerAuth,
  invoiceStripeLimiter,
  [param('id').isInt({ min: 1 })],
  async (req, res) => {
    try {
      if (!(await customerFeatureAllowed(req, res, 'bills', 'Invoices'))) return;
      const errors = validationResult(req);
      if (!errors.isEmpty()) return res.status(400).json({ errors: safeValidationErrors(errors) });
      const result = await invoiceStripePayments.createOrReuseCheckout(parseInt(req.params.id, 10), req.customer);
      return res.json(result);
    } catch (error) {
      return errorResponse(res, error, error.statusCode || 500, error.statusCode ? error.message : 'Failed to start card payment');
    }
  },
);

router.post(
  '/invoices/:id/stripe-checkout/:attemptKey/refresh',
  customerAuth,
  invoiceStripeLimiter,
  [
    param('id').isInt({ min: 1 }),
    param('attemptKey').matches(/^[a-f0-9]{16,64}$/),
    body('cancelled').optional().isBoolean(),
  ],
  async (req, res) => {
    try {
      if (!(await customerFeatureAllowed(req, res, 'bills', 'Invoices'))) return;
      const errors = validationResult(req);
      if (!errors.isEmpty()) return res.status(400).json({ errors: safeValidationErrors(errors) });
      const result = await invoiceStripePayments.refreshAttemptForCustomer(
        parseInt(req.params.id, 10),
        req.params.attemptKey,
        req.customer.id,
        { cancelled: Boolean(req.body?.cancelled) },
      );
      return res.json(result);
    } catch (error) {
      return errorResponse(res, error, error.statusCode || 500, error.statusCode ? error.message : 'Failed to refresh payment status');
    }
  },
);

// A rendered or stored document PDF, inline, named after its number and
// the customer (utils/pdfFilename).
async function sendPdf(req, res, buf, docNumber, fallback) {
  const customer = await db('customer_accounts').where({ id: req.customer.id }).first();
  const filename = buildPdfFilename({ docNumber, customer, fallback });
  res.set('Content-Type', 'application/pdf');
  res.set('Content-Disposition', buildContentDisposition(filename, 'inline'));
  res.send(buf);
}

/**
 * Customer-side quote PDF — mirrors the invoice PDF endpoint above.
 * The customer can re-download any quote that's been sent to them
 * (the public response page also uses this view). Draft quotes are
 * hidden — they're not yet meant for the customer.
 */
router.get('/quotes/:id/pdf', customerAuth, async (req, res) => {
  try {
    // Feature-gate — master flag AND per-customer override.
    if (!(await customerFeatureAllowed(req, res, 'quotes', 'Quotes'))) return;
    const quote = await db('quotes')
      .where({ id: parseInt(req.params.id, 10), customer_account_id: req.customer.id })
      .first();
    if (!quote) return res.status(404).json({ error: 'Quote not found' });
    if (quote.status === 'draft') {
      // Drafts aren't visible to the customer.
      return res.status(404).json({ error: 'Quote not found' });
    }
    const quoteService = require('../services/quoteService');
    // The file the customer was sent, not a re-render from today's data.
    const buf = await quoteService.getQuotePdfBuffer(quote.id);
    await sendPdf(req, res, buf, quote.quote_number, `quote-${quote.id}`);
  } catch (error) {
    errorResponse(res, error, 500, 'Failed to render quote PDF');
  }
});

router.get('/invoices/:id/pdf', customerAuth, async (req, res) => {
  try {
    // Feature-gate — master flag AND per-customer override.
    if (!(await customerFeatureAllowed(req, res, 'bills', 'Invoices'))) return;
    const invoice = await db('invoices')
      .where({ id: parseInt(req.params.id, 10), customer_account_id: req.customer.id })
      .first();
    if (!invoice) return res.status(404).json({ error: 'Invoice not found' });
    if (isInvoiceEditable(invoice) || ['cancelled', 'skipped'].includes(invoice.status)) {
      // Don't expose scheduled drafts, invoices awaiting delivery,
      // cancelled docs, or skipped empty-monthly placeholders.
      return res.status(404).json({ error: 'Invoice not found' });
    }
    const invoiceService = require('../services/invoiceService');
    // The file the customer was sent, not a re-render from today's data.
    const buf = await invoiceService.getInvoicePdfBuffer(invoice.id);
    await sendPdf(req, res, buf, invoice.invoice_number, `invoice-${invoice.id}`);
  } catch (error) {
    errorResponse(res, error, 500, 'Failed to render invoice PDF');
  }
});

// ---- contracts (customer-facing read-only + PDF + signed-PDF) -------
// Same shape as /quotes and /invoices. Drafts are hidden; everything
// from `sent` onwards is visible. Two PDF download endpoints because
// the signed PDF (stamped with signatures OR a wet-signed upload) is
// the authoritative copy customers want after both parties sign.
router.get('/contracts', customerAuth, async (req, res) => {
  try {
    if (!(await db.schema.hasTable('contracts'))) {
      // Feature not migrated on this install yet.
      return res.json({ contracts: [] });
    }
    // Contracts gate — master flag AND per-customer override (migration 131).
    if (!(await customerFeatureAllowed(req, res, 'contracts', 'Contracts'))) return;
    const rows = await db('contracts')
      .where({ customer_account_id: req.customer.id })
      .whereNotIn('status', ['draft'])
      .orderBy('issue_date', 'desc')
      .orderBy('id', 'desc')
      .select(
        'id', 'contract_number', 'status', 'language',
        'issue_date', 'valid_until', 'title',
        'sent_at', 'signed_by_customer_at', 'signed_by_admin_at',
        'signed_customer_name', 'signed_admin_name',
        'pdf_path', 'signed_pdf_path', 'signing_version', 'signing_order', 'data_request',
      );

    // Whether each contract can still be signed. The list used to carry the
    // live signing token for the dashboard's "Sign now" link; the portal
    // now signs through POST /contracts/:id/sign with the session, so the
    // token never leaves the server.
    const liveTokens = await publicDocumentViews.liveContractTokens(rows.map((r) => r.id));

    // Which of them have a signing certificate to download (#1446). One
    // grouped read rather than a probe per row, and the button is only
    // offered for a contract that actually has one.
    const certified = new Set();
    if (rows.length) {
      const certificates = await db('generated_documents')
        .where({ doc_type: 'contract', kind: 'audit' })
        .whereIn('doc_id', rows.map((r) => r.id))
        .distinct('doc_id');
      for (const row of certificates) certified.add(Number(row.doc_id));
    }

    // For the derived "partly signed (1 of 2)" label (#1446).
    const progress = await require('../services/contract/signers').customerSignerProgress(rows.map((r) => r.id));
    // Whether THIS customer may sign a v2 contract now: not once they have
    // signed, and not before their turn in a sequential one (#1446).
    const mine = await require('../services/contract/signingV2').portalSignerStates(portalSigner(req), rows);
    const mayAct = customerContactsService.hasRight(req.customer.rights, 'contracts', 'act');
    const detailsFor = req.customer.contactId
      ? await require('../services/contract/signingV2').portalDetailsContracts(req.customer, rows)
      : null;

    res.json({
      contracts: rows.map((c) => ({
        id: c.id,
        contractNumber: c.contract_number,
        status: c.status,
        language: c.language,
        issueDate: toDateOnly(c.issue_date),
        validUntil: toDateOnly(c.valid_until),
        // Before the freeze (#1446) the number is all that is shown.
        title: neverFrozen(c) ? null : c.title,
        sentAt: c.sent_at,
        signedByCustomerAt: c.signed_by_customer_at,
        signedByAdminAt: c.signed_by_admin_at,
        signedCustomerName: c.signed_customer_name,
        signedAdminName: c.signed_admin_name,
        // Surface flags only — no paths leaked to the customer.
        hasPdf: !!c.pdf_path,
        hasSignedPdf: !!c.signed_pdf_path,
        hasCertificate: certified.has(Number(c.id)),
        // A signatures-v2 contract signs through a signer session, so it has
        // no action token to look for; one sent before still needs a live one.
        canSign: mayAct && c.status === 'sent' && (Number(c.signing_version) === 2
          ? !!(mine.get(c.id) || {}).canSign
          : !req.customer.contactId && liveTokens.has(c.id)),
        signerState: (mine.get(c.id) || {}).state || null,
        waitingFor: (mine.get(c.id) || {}).waitingFor || null,
        // Collect-then-freeze (#1446): the customer's details come first.
        canCompleteDetails: mayAct && c.status === 'awaiting_data' && Number(c.signing_version) === 2
          && (!detailsFor || detailsFor.has(Number(c.id))),
        signerProgress: progress.get(Number(c.id)) || null,
      })),
    });
  } catch (error) {
    errorResponse(res, error, 500, 'Failed to load contracts');
  }
});

// Signing from the portal (#1446): a signing session for the signer with
// this customer's email — no code needed, they are signed in — or a
// one-hour link for a contract sent before signatures v2. The list above
// hands out nothing that opens a contract.
router.post('/contracts/:id/signing-access', customerAuth, async (req, res) => {
  try {
    if (!(await customerFeatureAllowed(req, res, 'contracts', 'Contracts'))) return;
    if (!customerMayAct(req, res, 'contracts')) return;
    const id = parseInt(req.params.id, 10);
    if (!Number.isInteger(id) || id < 1) return res.status(400).json({ error: 'Invalid contract id' });
    const result = await require('../services/contract/signingV2').portalSigningAccess(req.customer, id);
    return res.json(result);
  } catch (error) {
    const status = error.statusCode || error.status;
    if (status) return res.status(status).json({ error: error.message, code: error.code });
    return errorResponse(res, error, 500, 'Failed to open the contract for signing');
  }
});

router.get('/contracts/:id/pdf', customerAuth, async (req, res) => {
  try {
    if (!(await db.schema.hasTable('contracts'))) {
      return res.status(404).json({ error: 'Contract not found' });
    }
    // Contracts gate — master flag AND per-customer override.
    if (!(await customerFeatureAllowed(req, res, 'contracts', 'Contracts'))) return;
    const contract = await db('contracts')
      .where({ id: parseInt(req.params.id, 10), customer_account_id: req.customer.id })
      .first();
    if (!contract) return res.status(404).json({ error: 'Contract not found' });
    if (contract.status === 'draft') {
      return res.status(404).json({ error: 'Contract not found' });
    }
    // Collecting the customer's details first (#1446): nothing is frozen, and
    // rendering on demand would hand out the unfrozen contract.
    if (neverFrozen(contract)) return sendUnfrozen(res, contract);
    // Prefer the wet-signed PDF when present, otherwise the system-
    // generated PDF (signed in-browser, stamped, or unsigned).
    const path = require('path');
    const fs = require('fs');
    // Same containment the admin and public contract routes apply, with
    // symlinks followed: a stored path outside the contract folders is
    // refused with 403 (a bad row must not become an arbitrary-file read);
    // only a file that is simply missing falls back to rendering.
    const filePath = resolveStoredPathStrict(contract.signed_pdf_path || contract.pdf_path, contractPdfRoots());
    if (!filePath) {
      // Render on-demand so customers who hit the link before the
      // first send still get something usable.
      const contractService = require('../services/contractService');
      const buf = await contractService.renderContractPdfBuffer(contract.id);
      res.set('Content-Type', 'application/pdf');
      res.set('Content-Disposition', `inline; filename="${contract.contract_number}.pdf"`);
      return res.send(buf);
    }
    res.set('Content-Type', 'application/pdf');
    res.set('Content-Disposition', `inline; filename="${path.basename(filePath)}"`);
    // The read stream opens lazily: a file removed after the check above
    // errors after this handler returned, outside the try/catch.
    pipeStreamToResponse(fs.createReadStream(filePath), res, { context: `contract ${contract.id} PDF` });
  } catch (error) {
    if (error && error.statusCode === 403) return res.status(403).json({ error: error.message, code: error.code });
    errorResponse(res, error, 500, 'Failed to render contract PDF');
  }
});

// The signing certificate (#1446): the evidence record issued when the
// contract was completed. Scoped exactly like the PDF route above — the
// customer's own contract, never a draft.
router.get('/contracts/:id/certificate', customerAuth, async (req, res) => {
  try {
    if (!(await db.schema.hasTable('contracts'))) {
      return res.status(404).json({ error: 'Contract not found' });
    }
    if (!(await customerFeatureAllowed(req, res, 'contracts', 'Contracts'))) return;
    const contract = await db('contracts')
      .where({ id: parseInt(req.params.id, 10), customer_account_id: req.customer.id })
      .first();
    if (!contract || contract.status === 'draft') return res.status(404).json({ error: 'Contract not found' });
    if (neverFrozen(contract)) return sendUnfrozen(res, contract);
    const { readCertificate } = require('../services/contract/signatureAssets');
    const { fileName, buffer } = await readCertificate(contract.id);
    res.set('Content-Type', 'application/pdf');
    res.set('X-Content-Type-Options', 'nosniff');
    res.set('Content-Disposition', buildContentDisposition(fileName, 'attachment'));
    return res.send(buffer);
  } catch (error) {
    if (sendServiceRefusal(res, error)) return;
    return errorResponse(res, error, 500, 'Failed to load the signing certificate');
  }
});

// ---- signing and responding from the portal ---------------------------
// A logged-in customer reads, signs and answers here with their session.
// The action token that the public pages use is looked up on the server and
// handed to the same service calls, so the signature evidence and the
// single-use bookkeeping are identical — but the token itself never reaches
// the browser.

// Load a document the customer owns, behind the same feature gate as the
// list. Drafts and other customers' documents are a plain 404.
async function ownedDocument(req, res, { table, featureKey, label, notFound }) {
  if (!(await customerFeatureAllowed(req, res, featureKey, label))) return null;
  const id = Number.parseInt(req.params.id, 10);
  const row = Number.isInteger(id)
    ? await db(table).where({ id, customer_account_id: req.customer.id }).first()
    : null;
  if (!row || row.status === 'draft') {
    res.status(404).json({ error: notFound });
    return null;
  }
  // A contract still collecting the customer's details (#1446) has no
  // frozen content yet: its clauses and price are not shown anywhere.
  // Nor once it expired or was cancelled before the details came in.
  if (table === 'contracts' && neverFrozen(row)) {
    sendUnfrozen(res, row);
    return null;
  }
  return row;
}

function sendUnfrozen(res, contract) {
  if (contract.status !== 'awaiting_data') return res.status(404).json({ error: 'Contract not found' });
  return res.status(409).json({
    error: 'This contract is being prepared. Complete your details first.', code: 'CONTRACT_NOT_READY',
  });
}

// Whether a quote ownedDocument returned is still this customer's after a
// read of it: a quote moved to another customer while the read ran must not
// show this customer what it read.
async function stillOwnedQuote(req, quoteId) {
  return Boolean(await db('quotes').where({ id: quoteId, customer_account_id: req.customer.id })
    .whereNot('status', 'draft').first('id'));
}

const CONTRACT = { table: 'contracts', featureKey: 'contracts', label: 'Contracts', notFound: 'Contract not found' };
const QUOTE = { table: 'quotes', featureKey: 'quotes', label: 'Quotes', notFound: 'Quote not found' };

// The signed-in customer, as the actor the accounting change history records
// for a portal signature, upload or response.
function portalActor(req) {
  return {
    type: 'customer',
    id: req.customer.id,
    name: req.customer.displayName || (req.customer.contactId ? req.customer.email : null),
  };
}

// Who signs through this session: the logged-in person, and only a login with
// the right to sign counts. Without it, no signer row matches.
function portalSigner(req) {
  return customerContactsService.hasRight(req.customer.rights, 'contracts', 'act')
    ? { email: req.customer.email }
    : {};
}

function sendValidationErrors(req, res) {
  const errors = validationResult(req);
  if (errors.isEmpty()) return false;
  res.status(400).json({
    error: 'Validation failed',
    code: 'VALIDATION_ERROR',
    details: safeValidationErrors(errors).map((e) => ({ field: e.path || e.param, message: e.msg })),
  });
  return true;
}

// Operational refusals from the services (expired link, already signed,
// ToS not accepted, ...) go back as they are; anything else is a 500.
function sendServiceRefusal(res, err) {
  if (!err || !err.statusCode || err.statusCode >= 500) return false;
  res.status(err.statusCode).json({ error: err.message, code: err.code });
  return true;
}

router.get('/contracts/:id', customerAuth, async (req, res) => {
  try {
    const contract = await ownedDocument(req, res, CONTRACT);
    if (!contract) return;
    const view = await publicDocumentViews.buildContractView(contract.id);
    if (!view) return res.status(404).json({ error: CONTRACT.notFound });
    const liveTokens = await publicDocumentViews.liveContractTokens([contract.id]);
    // Same rule as the list: a signatures-v2 contract signs through a signer
    // session — when it is this customer's turn and they haven't answered.
    const mine = (await require('../services/contract/signingV2').portalSignerStates(portalSigner(req), [contract])).get(contract.id) || {};
    res.json({
      contract: view,
      canSign: contract.status === 'sent'
        && customerContactsService.hasRight(req.customer.rights, 'contracts', 'act')
        && (Number(contract.signing_version) === 2 ? !!mine.canSign : !req.customer.contactId && liveTokens.has(contract.id)),
      signerState: mine.state || null,
      waitingFor: mine.waitingFor || null,
    });
  } catch (error) {
    errorResponse(res, error, 500, 'Failed to load contract');
  }
});

router.post(
  '/contracts/:id/sign',
  customerAuth,
  [
    body('name').isString().isLength({ min: 1, max: 255 }),
    body('accepted').isBoolean(),
    body('signatureDataUrl').optional({ nullable: true }).isString(),
  ],
  async (req, res) => {
    try {
      if (sendValidationErrors(req, res)) return;
      if (!customerMayAct(req, res, 'contracts') || !holderSigns(req, res)) return;
      const contract = await ownedDocument(req, res, CONTRACT);
      if (!contract) return;
      const token = (await publicDocumentViews.liveContractTokens([contract.id])).get(contract.id);
      if (contract.status !== 'sent' || !token) {
        return res.status(409).json({ error: 'This contract cannot be signed right now.', code: 'NOT_SIGNABLE' });
      }
      const contractService = require('../services/contractService');
      const result = await contractService.recordCustomerSignature({
        token: token.token,
        name: req.body.name,
        signatureDataUrl: req.body.signatureDataUrl,
        accepted: req.body.accepted === true,
        // See utils/clientIp.js — the trusted req.ip only.
        ip: clientIpForAudit(req),
        actor: portalActor(req),
      });
      res.json(result);
    } catch (error) {
      if (sendServiceRefusal(res, error)) return;
      errorResponse(res, error, 500, 'Failed to sign contract');
    }
  },
);

router.post(
  '/contracts/:id/upload-signed-pdf',
  customerAuth,
  // Setting, ownership and signability are all checked BEFORE multer, so a
  // refused upload never writes to disk.
  contractSignedPdfUpload.uploadSignedPdfSettingGuard,
  async (req, res, next) => {
    try {
      if (!customerMayAct(req, res, 'contracts') || !holderSigns(req, res)) return undefined;
      const contract = await ownedDocument(req, res, CONTRACT);
      if (!contract) return undefined;
      const token = (await publicDocumentViews.liveContractTokens([contract.id])).get(contract.id);
      if (contract.status !== 'sent' || !token) {
        return res.status(409).json({ error: 'This contract cannot be signed right now.', code: 'NOT_SIGNABLE' });
      }
      req.publicTokenRow = token;
      return next();
    } catch (error) {
      return next(error);
    }
  },
  contractSignedPdfUpload.signedPdfSingle,
  async (req, res) => {
    try {
      await contractSignedPdfUpload.finishSignedPdfUpload(req, res, { actor: portalActor(req) });
    } catch (error) {
      if (sendServiceRefusal(res, error)) return;
      errorResponse(res, error, 500, 'Failed to upload the signed contract');
    }
  },
);

router.get('/quotes/:id', customerAuth, async (req, res) => {
  try {
    const quote = await ownedDocument(req, res, QUOTE);
    if (!quote) return;
    const view = await publicDocumentViews.buildQuoteView(quote.id);
    if (!view || !(await stillOwnedQuote(req, quote.id))) return res.status(404).json({ error: QUOTE.notFound });
    const usableTokens = await publicDocumentViews.usableQuoteTokens([quote.id]);
    res.json({
      quote: view,
      canRespond: customerContactsService.hasRight(req.customer.rights, 'quotes', 'act')
        && publicDocumentViews.quoteAcceptsResponse(quote) && usableTokens.has(quote.id),
    });
  } catch (error) {
    errorResponse(res, error, 500, 'Failed to load quote');
  }
});

router.get('/quotes/:id/product-images/:imageId', customerAuth, async (req, res) => {
  try { const quote = await ownedDocument(req, res, QUOTE); if (!quote) return;
    const image = await require('../services/albumProducts/crm').quoteImage(db, quote.id, req.params.imageId);
    if (!(await stillOwnedQuote(req, quote.id))) return res.status(404).json({ error: QUOTE.notFound });
    res.set('Cache-Control', 'private, no-store').type('png');
    return pipeStreamToResponse(await require('../services/storage').getStorage().get(image.storage_key), res, { context: 'portal quote product image' });
  } catch (error) { if (sendServiceRefusal(res, error)) return; errorResponse(res, error, 500, 'Failed to load product image'); }
});

router.post('/quotes/:id/totals', customerAuth, [body('selectedOptional').isArray({ max: 200 }), body('configurations').optional().isArray({ max: 200 }), body('configurations.*').isObject()], async (req, res) => {
  try {
    if (sendValidationErrors(req, res)) return;
    const quote = await ownedDocument(req, res, QUOTE); if (!quote) return;
    const totals = await require('../services/quoteService').previewOptionalSelection(quote.id, req.body.selectedOptional, req.body.configurations);
    if (!(await stillOwnedQuote(req, quote.id))) return res.status(404).json({ error: QUOTE.notFound });
    return res.json(totals);
  } catch (error) { if (sendServiceRefusal(res, error)) return; errorResponse(res, error, 500, 'Failed to calculate product choices'); }
});

router.post(
  '/quotes/:id/respond',
  customerAuth,
  [
    body('action').isIn(['accept', 'decline']),
    body('tosAccepted').optional().isBoolean(),
    // The total the page showed. A quote offering add-ons is accepted with
    // its stored choice, and the service refuses a stale total.
    body('expectedTotalMinor').optional({ nullable: true }).isInt({ min: 0 }).toInt(),
    body('configurations').optional().isArray({ max: 200 }), body('configurations.*').isObject(),
    body('selectedOptional').optional().isArray({ max: 200 }),
  ],
  async (req, res) => {
    try {
      if (sendValidationErrors(req, res)) return;
      if (!customerMayAct(req, res, 'quotes')) return;
      const quote = await ownedDocument(req, res, QUOTE);
      if (!quote) return;
      const token = (await publicDocumentViews.usableQuoteTokens([quote.id])).get(quote.id);
      if (!publicDocumentViews.quoteAcceptsResponse(quote) || !token) {
        return res.status(409).json({ error: 'This quote cannot be answered right now.', code: 'NOT_RESPONDABLE' });
      }
      const quoteService = require('../services/quoteService');
      const result = await quoteService.recordResponse({
        token: token.token,
        action: req.body.action,
        ip: clientIpForAudit(req),
        tosAccepted: req.body.tosAccepted === true,
        expectedTotalMinor: req.body.expectedTotalMinor,
        configurations: req.body.configurations,
        selectedOptional: req.body.selectedOptional,
        actor: portalActor(req),
        // The token is looked up after the ownership check, so it may be one
        // sent to a customer the quote moved to meanwhile: the answer counts
        // only while the quote is this customer's.
        customerAccountId: req.customer.id,
      });
      res.json({
        status: result.status,
        lockedAt: result.lockedAt,
        ...(result.revisionQuoteId ? {
          revisionQuoteId: result.revisionQuoteId,
          revisionNumber: result.revisionNumber,
          ...(result.revisionToken ? { revisionToken: result.revisionToken } : {}),
        } : {}),
      });
    } catch (error) {
      if (error && error.code === 'RESPONSE_LOCKED') {
        return res.status(423).json({
          error: error.message,
          code: 'RESPONSE_LOCKED',
          currentStatus: error.currentStatus,
          lockedAt: error.lockedAt,
        });
      }
      if (sendServiceRefusal(res, error)) return;
      errorResponse(res, error, 500, 'Failed to record the response');
    }
  },
);


// ---- dashboard + per-event page (#1444) --------------------------------

/**
 * GET /dashboard
 *
 * What needs the customer's attention (quotes awaiting a response, contracts
 * awaiting their signature, invoices due or overdue) and their galleries,
 * split into active and expired. Each section follows the customer's
 * effective features. customerPortalService builds this and the event page
 * below from the same queries.
 */
router.get('/dashboard', customerAuth, async (req, res) => {
  try {
    res.json(await customerPortalService.getDashboard(req.customer.id, req.customer));
  } catch (error) {
    errorResponse(res, error, 500, 'Failed to load dashboard');
  }
});

/**
 * GET /activity
 *
 * The dashboard's Recent feed at full length, for the portal's activity page.
 */
router.get('/activity', customerAuth, async (req, res) => {
  try {
    res.json(await customerPortalService.getActivity(req.customer.id, req.customer));
  } catch (error) {
    errorResponse(res, error, 500, 'Failed to load activity');
  }
});

/**
 * GET /agreements
 *
 * The project briefs the studio sent to this customer (issue 2678), as sent:
 * only the fields marked visible and the shared arrangements, plus price and
 * deposit from the project's quote and invoice where the session may see
 * quotes and invoices. Behind the projects flag.
 */
router.get('/agreements', customerAuth, async (req, res) => {
  try {
    const features = await customerFeatureAllowed(req, res, 'agreements', 'Agreements');
    if (!features) return;
    res.json({ agreements: await briefService.listForCustomer(req.customer.id, features) });
  } catch (error) {
    errorResponse(res, error, 500, 'Failed to load agreements');
  }
});

/**
 * GET /events/:slug/overview
 *
 * One event: gallery state, quotes, contracts, invoices and documents.
 * 404 when the event is unknown, archived or not assigned to this customer —
 * the three look the same from outside.
 */
router.get('/events/:slug/overview', [
  customerAuth,
  param('slug').isString().isLength({ min: 1, max: 255 }),
], async (req, res) => {
  try {
    const errors = validationResult(req);
    if (!errors.isEmpty()) {
      return res.status(400).json({ errors: safeValidationErrors(errors) });
    }
    if (!customerMaySeeGalleries(req, res)) return undefined;
    const overview = await customerPortalService.getEventOverview(req.customer.id, req.params.slug, req.customer);
    if (!overview) return res.status(404).json({ error: 'Event not found' });
    res.json({ ...overview, documents: overview.documents.map((doc) => linksForSession(req, doc)) });
  } catch (error) {
    errorResponse(res, error, 500, 'Failed to load event');
  }
});

// ---- documents (#1444) ---------------------------------------------------
// PDFs shared by the studio plus the customer's own uploads. Every query in
// customerDocumentsService is scoped to req.customer.id.

// Global `documents` flag AND the per-customer override, like the other
// customer features.
async function requireDocumentsFeature(req, res, next) {
  try {
    if (await customerFeatureAllowed(req, res, 'documents', 'Documents')) next();
  } catch (error) {
    errorResponse(res, error, 500, 'Failed to check document access');
  }
}

// Uploads get their own bucket per customer account. Otherwise customers only
// share the global per-IP limit, which everyone behind one address uses up
// together.
const documentUploadLimiter = rateLimit({
  windowMs: 10 * 60 * 1000,
  max: 20,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => `customer-documents:${req.customer.id}`,
  message: { error: 'Too many uploads. Please wait a few minutes and try again.', code: 'UPLOAD_RATE_LIMITED' },
  // Counted as an abuse signal (per customer per hour), then answered as usual.
  handler: (req, res, _next, options) => {
    customerDocumentAbuse.record(req.customer.id, 'rate_limited')
      .finally(() => res.status(options.statusCode).json(options.message));
  },
});

// A 4xx AppError carries a message written for the customer; anything else is
// logged and answered generically.
function sendDocumentError(res, error, fallback) {
  if (error && error.statusCode && error.statusCode < 500) {
    return res.status(error.statusCode).json({ error: error.message, code: error.code });
  }
  return errorResponse(res, error, 500, fallback);
}

router.get('/documents', customerAuth, requireDocumentsFeature, async (req, res) => {
  try {
    const mayAct = customerContactsService.hasRight(req.customer.rights, 'documents', 'act');
    const documents = (await customerDocumentsService.listForCustomer(req.customer.id))
      .map((doc) => linksForSession(req, mayAct ? doc : { ...doc, canDelete: false }));
    const limits = await customerDocumentsService.getLimits();
    const usedBytes = await customerDocumentsService.getUsageBytes(req.customer.id);
    // Drives the upload control's accept list and copy, so it can't drift
    // from what the server accepts.
    const allowedFormats = await documentFormats.getAllowedFormats();
    res.json({ documents, limits: { ...limits, usedBytes }, allowedFormats });
  } catch (error) {
    errorResponse(res, error, 500, 'Failed to load documents');
  }
});

/**
 * POST /documents  multipart: file (PDF), eventId?, contractId?, requestId?
 *
 * The file stays `pending` — not downloadable — until the studio has
 * reviewed it. Quota is checked before multer (no bytes written when it is
 * already used up) and again with the real size.
 */
router.post('/documents', customerAuth, requireDocumentsFeature, documentUploadLimiter, async (req, res) => {
  let file = null;
  try {
    if (!customerMayAct(req, res, 'documents')) return undefined;
    const limits = await customerDocumentsService.getLimits();
    const usedBytes = await customerDocumentsService.getUsageBytes(req.customer.id);
    if (usedBytes >= limits.quotaBytes) {
      await customerDocumentAbuse.record(req.customer.id, 'quota_exceeded');
      return res.status(413).json({ error: 'Your document storage is full.', code: 'QUOTA_EXCEEDED' });
    }
    file = await receiveDocumentUpload(req, res, {
      maxBytes: limits.maxUploadBytes,
      allowedFormats: await documentFormats.getAllowedFormats(),
    });
    if (!file) return res.status(400).json({ error: 'No file was uploaded.', code: 'NO_FILE' });
    // Attaching reaches into that area, and a contract's file cannot be deleted
    // afterwards. Refused rather than dropped, so nobody thinks it is attached.
    if ((req.body.eventId && !customerContactsService.hasRight(req.customer.rights, 'galleries'))
      || (req.body.contractId && !customerContactsService.hasRight(req.customer.rights, 'contracts'))) {
      return res.status(403).json({ error: 'Your login may not do this', code: 'CUSTOMER_RIGHT_MISSING' });
    }
    // The quota is counted again where the row is written, in the same
    // transaction: the check above runs before the body arrives, so uploads
    // landing together would otherwise all measure the same "before".
    // requestId answers a document request (slice 10): anything that isn't
    // an open request of this customer is the request's 404.
    let requestId = null;
    if (req.body.requestId !== undefined && req.body.requestId !== '') {
      requestId = /^\d{1,10}$/.test(String(req.body.requestId)) ? Number(req.body.requestId) : -1;
      if (requestId < 1 || requestId > 2147483647) {
        return res.status(404).json({ error: 'Document request not found', code: 'DOCUMENT_REQUEST_NOT_FOUND' });
      }
    }
    const row = await customerDocumentsService.createDocument({
      customerId: req.customer.id,
      uploaderType: 'customer',
      uploaderId: req.customer.id,
      file,
      requestId,
      links: { eventId: req.body.eventId, contractId: req.body.contractId },
      actor: { type: 'customer', id: req.customer.id, name: req.customer.email },
      quotaBytes: limits.quotaBytes,
      maxUploadBytes: limits.maxUploadBytes,
    });
    // After the row is written; neither can fail the upload.
    await customerDocumentNotifications.notifyUploaded(row);
    await customerDocumentNotifications.emitDocumentWorkflow('document.uploaded', row);
    res.status(201).json({ document: linksForSession(req, customerDocumentsService.toCustomerDto(row)) });
  } catch (error) {
    if (error && error.code === 'QUOTA_EXCEEDED') await customerDocumentAbuse.record(req.customer.id, 'quota_exceeded');
    sendDocumentError(res, error, 'Failed to upload document');
  } finally {
    discardTempFile(file);
  }
});

// One answer per state, shared by the document page and the download. A 410
// is only ever given for a document this customer once saw (see
// getStateForCustomer); everything else — including another customer's id —
// is the same 404 body.
const DOCUMENT_GONE = {
  unshared: { error: 'This document is no longer shared with you.', code: 'DOCUMENT_UNSHARED' },
  removed: { error: 'This document has been removed.', code: 'DOCUMENT_REMOVED' },
};

function documentIdParam(req) {
  const id = Number(req.params.id);
  return Number.isInteger(id) && id > 0 && id <= 2147483647 ? id : null;
}

/** The row when visible; otherwise sends the 404/410 and returns null. */
async function loadCustomerDocument(req, res) {
  const id = documentIdParam(req);
  const found = id ? await customerDocumentsService.getStateForCustomer(req.customer.id, id) : null;
  if (found && found.state === 'visible') return found.row;
  if (found) {
    res.status(410).json(DOCUMENT_GONE[found.state]);
  } else {
    res.status(404).json({ error: 'Document not found', code: 'DOCUMENT_NOT_FOUND' });
    // Counted only when the id exists and is someone else's (never for an
    // id that doesn't exist). After the answer and not awaited: the extra
    // queries a foreign id costs must not show in the response time, or the
    // latency would tell which ids exist.
    if (id) customerDocumentAbuse.recordIfForeignLater(req.customer.id, id);
  }
  return null;
}

/**
 * GET /document-requests — what the studio has asked this customer for and
 * is still waiting on (slice 10).
 */
router.get('/document-requests', customerAuth, requireDocumentsFeature, async (req, res) => {
  try {
    const requests = await customerDocumentRequestsService.listOpenForCustomer(req.customer.id);
    res.json({ requests: requests.map((request) => linksForSession(req, request)) });
  } catch (error) {
    errorResponse(res, error, 500, 'Failed to load document requests');
  }
});

/**
 * GET /documents/:id — one document's details, for the document page and
 * the deep link in a notification. Pending and rejected own uploads answer
 * 200 with their status (no download); unshared and removed ones a 410 with
 * their own code, so the page can say which.
 */
router.get('/documents/:id', customerAuth, requireDocumentsFeature, async (req, res) => {
  try {
    const row = await loadCustomerDocument(req, res);
    if (!row) return undefined;
    const document = linksForSession(req, customerDocumentsService.toCustomerDto(row));
    const mayAct = customerContactsService.hasRight(req.customer.rights, 'documents', 'act');
    return res.json({ document: mayAct ? document : { ...document, canDelete: false } });
  } catch (error) {
    return sendDocumentError(res, error, 'Failed to load document');
  }
});

/**
 * DELETE /documents/:id — the customer deletes their own upload. Only their
 * own uploads (anything else is the portal's usual 404), and not while it is
 * linked to a contract (409 DOCUMENT_CONTRACT_LINKED). Shares the upload
 * rate limit.
 */
router.delete('/documents/:id', customerAuth, requireDocumentsFeature, documentUploadLimiter, async (req, res) => {
  try {
    if (!customerMayAct(req, res, 'documents')) return undefined;
    const id = documentIdParam(req);
    if (!id) return res.status(404).json({ error: 'Document not found', code: 'DOCUMENT_NOT_FOUND' });
    await customerDocumentsService.softDeleteByCustomer(req.customer.id, id,
      { type: 'customer', id: req.customer.id, name: req.customer.email });
    return res.json({ deleted: true });
  } catch (error) {
    if (error && error.code === 'DOCUMENT_NOT_FOUND') {
      // Answered first, recorded after (see loadCustomerDocument).
      sendDocumentError(res, error, 'Failed to delete document');
      const id = documentIdParam(req);
      if (id) customerDocumentAbuse.recordIfForeignLater(req.customer.id, id);
      return undefined;
    }
    return sendDocumentError(res, error, 'Failed to delete document');
  }
});

router.get('/documents/:id/download', customerAuth, requireDocumentsFeature, async (req, res) => {
  try {
    const row = await loadCustomerDocument(req, res);
    if (!row) return undefined;
    if (row.status === 'pending') {
      return res.status(409).json({ error: 'This document is still being reviewed.', code: 'DOCUMENT_PENDING_REVIEW' });
    }
    if (row.status !== 'clean') {
      return res.status(409).json({ error: 'This document was rejected and cannot be downloaded.', code: 'DOCUMENT_REJECTED' });
    }
    const stream = await customerDocumentsService.openStream(row);
    try {
      await customerDocumentsService.recordView(row.id, 'customer', req.customer.id);
      await logActivity('customer_document_downloaded',
        { documentId: row.id, customerId: req.customer.id },
        row.event_id || null,
        { type: 'customer', id: req.customer.id, name: req.customer.email }
      );
    } catch (error) {
      // Nothing will read it now; on S3 it holds a pooled socket.
      stream.destroy();
      throw error;
    }
    sendDocumentAttachment(res, stream, row);
  } catch (error) {
    // Removed after the lookup: answered as a missing file, not a 500.
    if (answerVanished(res, error, 'Document file not found')) return;
    sendDocumentError(res, error, 'Failed to download document');
  }
});

// ---- Image Usage Licences (Issue #2349) --------------------------------

const { noStoreCache } = require('../middleware/noStoreCache');
const licenceService = require('../services/licenceService');
const { getAppSetting } = require('../utils/appSettings');

router.get('/licences', customerAuth, noStoreCache, async (req, res) => {
  try {
    if (!(await customerFeatureAllowed(req, res, 'licences', 'Licences'))) return;
    if (!customerMaySeeGalleries(req, res)) return;
    const [licences, requests] = await Promise.all([
      licenceService.listLicences({ customerAccountId: req.customer.id }),
      licenceService.listLicenceRequests({ customerAccountId: req.customer.id, forCustomer: true }),
    ]);
    res.json({ licences, requests });
  } catch (error) {
    errorResponse(res, error, 500, 'Failed to load licences');
  }
});

router.get('/licences/:id/pdf', customerAuth, noStoreCache, [
  param('id').isInt({ min: 1 }),
], async (req, res) => {
  try {
    if (!(await customerFeatureAllowed(req, res, 'licences', 'Licences'))) return undefined;
    const errors = validationResult(req);
    if (!errors.isEmpty()) {
      return res.status(400).json({ errors: safeValidationErrors(errors) });
    }
    if (!customerMaySeeGalleries(req, res)) return undefined;

    const licence = await licenceService.getLicenceById(Number(req.params.id), {
      customerAccountId: req.customer.id,
    });
    const studioName = (await getAppSetting('branding_company_name', null)) || 'Photography Studio';
    const pdfBuffer = await licenceService.renderLicenceConfirmationPdf(licence, { studioName });
    const filename = `${licence.licenceNumber || `licence-${licence.id}`}.pdf`;
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', buildContentDisposition(filename, 'attachment'));
    return res.send(pdfBuffer);
  } catch (error) {
    if (error && error.statusCode === 404) {
      return res.status(404).json({ error: 'Licence not found' });
    }
    return errorResponse(res, error, 500, 'Failed to generate licence confirmation PDF');
  }
});

// ---- photo purchases (#2348) ------------------------------------------

const PORTAL_VISIBLE_ORDER_STATUSES = [
  'completed', 'refunded', 'refund_pending', 'refund_failed', 'charged_back',
];

async function loadOwnedPhotoOrder(req) {
  const orderId = String(req.params.orderId || '');
  if (!orderId) return null;
  return db('photo_purchase_orders')
    .where({ order_id: orderId, customer_account_id: req.customer.id })
    .first();
}

router.get('/photo-orders', customerAuth, async (req, res) => {
  try {
    if (!customerMaySeeGalleries(req, res)) return;
    const { isTrue } = require('../utils/galleryLifecycle');
    const { sellablePhotos } = require('../modules/photoSales/sellable');
    const { pauseAdjustedExpiry, verifyPurchaseAccess } = require('../modules/photoSales/purchaseAccess');

    const rows = await db('photo_purchase_orders as ppo')
      .leftJoin('events as e', 'e.id', 'ppo.gallery_id')
      .where('ppo.customer_account_id', req.customer.id)
      .whereIn('ppo.status', PORTAL_VISIBLE_ORDER_STATUSES)
      .orderBy('ppo.purchased_at', 'desc')
      .select(
        'ppo.order_id',
        'ppo.gallery_id',
        'ppo.payment_provider',
        'ppo.status',
        'ppo.total_cents',
        'ppo.currency',
        'ppo.purchased_at',
        'ppo.expires_at',
        'e.slug as gallery_slug',
        'e.event_name as gallery_name',
        'e.is_active as gallery_is_active',
        'e.is_archived as gallery_is_archived',
        'e.temporarily_disabled as gallery_temporarily_disabled',
        'e.temporarily_disabled_at as gallery_temporarily_disabled_at',
        'e.expires_at as gallery_expires_at'
      );

    if (!rows.length) {
      return res.json({ orders: [] });
    }

    const orderIds = rows.map((row) => row.order_id);
    const purchaseRows = await db('photo_purchases')
      .whereIn('order_id', orderIds)
      .select('order_id', 'photo_id', 'purchased_at', 'expires_at');

    const galleryIds = [...new Set(rows.map((r) => Number(r.gallery_id)).filter((id) => Number.isInteger(id) && id > 0))];
    const allPhotoIds = [...new Set(purchaseRows.map((p) => Number(p.photo_id)).filter((id) => Number.isInteger(id) && id > 0))];
    const photoById = new Map();
    if (allPhotoIds.length) {
      for (const galleryId of galleryIds) {
        // eslint-disable-next-line no-await-in-loop
        const galleryPhotos = await sellablePhotos(db, galleryId)
          .whereIn('photos.id', allPhotoIds)
          .select('photos.id', 'photos.event_id', 'photos.filename', 'photos.original_filename');
        for (const p of galleryPhotos) {
          photoById.set(Number(p.id), p);
        }
      }
    }

    const purchasesByOrder = new Map();
    for (const p of purchaseRows) {
      if (!purchasesByOrder.has(p.order_id)) purchasesByOrder.set(p.order_id, []);
      purchasesByOrder.get(p.order_id).push(p);
    }

    const orders = rows.map((row) => {
      const gallery = row.gallery_id != null
        ? {
          is_active: row.gallery_is_active,
          is_archived: row.gallery_is_archived,
          temporarily_disabled: row.gallery_temporarily_disabled,
          temporarily_disabled_at: row.gallery_temporarily_disabled_at,
          expires_at: row.gallery_expires_at,
        }
        : null;
      const galleryActive = Boolean(gallery && isTrue(gallery.is_active) && !isTrue(gallery.is_archived));
      const isPaused = Boolean(gallery && isTrue(gallery.temporarily_disabled));
      const effectiveExpiresAt = row.status === 'completed'
        ? pauseAdjustedExpiry(row, gallery)
        : (row.expires_at || null);
      const isExpired = row.status === 'completed'
        ? !verifyPurchaseAccess(row, gallery)
        : false;
      const isDownloadable = row.status === 'completed' && !isExpired && !isPaused && galleryActive;

      const orderPurchases = purchasesByOrder.get(row.order_id) || [];
      const encodedOrderId = encodeURIComponent(row.order_id);
      const photos = orderPurchases
        .map((purchase) => {
          const photo = photoById.get(Number(purchase.photo_id));
          if (!photo) return null;
          const rowDownloadable = isDownloadable && verifyPurchaseAccess(purchase, gallery);
          return {
            id: Number(photo.id),
            filename: photo.original_filename || photo.filename || null,
            thumbnail_url: rowDownloadable
              ? `/api/customer/photo-orders/${encodedOrderId}/photos/${photo.id}/thumbnail`
              : null,
            download_url: rowDownloadable
              ? `/api/customer/photo-orders/${encodedOrderId}/photos/${photo.id}`
              : null,
          };
        })
        .filter(Boolean);

      return {
        order_id: String(row.order_id),
        gallery_id: row.gallery_id != null ? Number(row.gallery_id) : null,
        gallery_slug: row.gallery_slug || null,
        gallery_name: row.gallery_name || null,
        payment_provider: row.payment_provider,
        status: String(row.status),
        total_cents: Number(row.total_cents || 0),
        currency: String(row.currency || 'EUR'),
        purchased_at: row.purchased_at || null,
        expires_at: effectiveExpiresAt,
        is_expired: isExpired,
        is_paused: isPaused,
        is_downloadable: isDownloadable,
        photo_count: orderPurchases.length,
        photos,
      };
    });

    return res.json({ orders });
  } catch (error) {
    return errorResponse(res, error, 500, 'Failed to load photo orders');
  }
});

router.get('/photo-orders/:orderId/photos/:photoId', customerAuth, require('../middleware/noStoreCache').noStoreCache, async (req, res) => {
  try {
    if (!customerMaySeeGalleries(req, res)) return;
    const fs = require('fs');
    const photoEdits = require('../services/photoEdits');
    const { isTrue } = require('../utils/galleryLifecycle');
    const { sellablePhotos } = require('../modules/photoSales/sellable');
    const { verifyPurchaseAccess } = require('../modules/photoSales/purchaseAccess');
    const { resolvePhotoStorageKey, resolvePhotoFilePath } = require('../services/photoResolver');
    const { getStorage } = require('../services/storage');
    const { resolvePhotoContentType } = require('../utils/photoContentType');
    const { getUseOriginalFilenames, pickRawDownloadName } = require('../services/downloadFilenameService');

    const photoId = Number(req.params.photoId);
    if (!Number.isInteger(photoId) || photoId <= 0) {
      return res.status(404).json({ error: 'Photo not found' });
    }

    const order = await loadOwnedPhotoOrder(req);
    if (!order) {
      return res.status(404).json({ error: 'Order not found' });
    }

    const event = order.gallery_id
      ? await db('events').where({ id: order.gallery_id }).first()
      : null;
    if (!event || !isTrue(event.is_active) || isTrue(event.is_archived)) {
      return res.status(403).json({ error: 'Gallery is not available' });
    }
    if (isTrue(event.temporarily_disabled)) {
      return res.status(403).json({ error: 'This gallery is temporarily unavailable.', code: 'GALLERY_TEMPORARILY_DISABLED' });
    }
    if (order.status !== 'completed' || !verifyPurchaseAccess(order, event)) {
      return res.status(403).json({ error: 'Access expired' });
    }

    const purchaseRow = await db('photo_purchases')
      .where({ order_id: order.order_id, photo_id: photoId })
      .first('id', 'photo_id', 'expires_at', 'purchased_at');
    if (!purchaseRow || !verifyPurchaseAccess(purchaseRow, event)) {
      return res.status(403).json({ error: 'This order does not include this photo or access has expired' });
    }

    const photo = await photoEdits.deliveredPhoto(
      await sellablePhotos(db, event.id).where('photos.id', photoId).first('photos.*'),
      { headOnly: req.method === 'HEAD' }
    );
    if (!photo) return res.status(404).json({ error: 'Photo not found' });

    const headers = {
      'Content-Type': resolvePhotoContentType(photo),
      'Content-Disposition': buildContentDisposition(pickRawDownloadName(photo, await getUseOriginalFilenames())),
      'Cache-Control': 'private, no-store',
    };

    const storageKey = resolvePhotoStorageKey(event, photo);
    if (storageKey) {
      const storage = getStorage();
      const stat = await storage.stat(storageKey);
      if (!stat) return res.status(404).json({ error: 'Photo file not found' });
      const stream = await storage.get(storageKey);
      res.set({ ...headers, 'Content-Length': stat.size });
      return pipeStreamToResponse(stream, res, { context: `customer portal download of photo ${photo.id}` });
    }

    const filePath = resolvePhotoFilePath(event, photo);
    if (!fs.existsSync(filePath)) return res.status(404).json({ error: 'Photo file not found' });
    res.set(headers);
    return res.sendFile(filePath, (error) => {
      if (error && !res.headersSent) {
        logger.warn(`Customer portal download of photo ${photo.id} failed: ${error.message}`);
        res.status(500).json({ error: 'Failed to download photo' });
      }
    });
  } catch (error) {
    return errorResponse(res, error, 500, 'Failed to download purchased photo');
  }
});

router.get('/photo-orders/:orderId/photos/:photoId/thumbnail', customerAuth, require('../middleware/noStoreCache').noStoreCache, async (req, res) => {
  try {
    if (!customerMaySeeGalleries(req, res)) return;
    const photoEdits = require('../services/photoEdits');
    const { isTrue } = require('../utils/galleryLifecycle');
    const { sellablePhotos } = require('../modules/photoSales/sellable');
    const { verifyPurchaseAccess } = require('../modules/photoSales/purchaseAccess');
    const { ensureThumbnail } = require('../services/imageProcessor');
    const { isPresentationRenditionKey } = require('../services/galleryAssetPolicy');
    const { getStorage } = require('../services/storage');

    const photoId = Number(req.params.photoId);
    if (!Number.isInteger(photoId) || photoId <= 0) {
      return res.status(404).json({ error: 'Photo not found' });
    }

    const order = await loadOwnedPhotoOrder(req);
    if (!order) {
      return res.status(404).json({ error: 'Order not found' });
    }

    const event = order.gallery_id
      ? await db('events').where({ id: order.gallery_id }).first()
      : null;
    if (!event || !isTrue(event.is_active) || isTrue(event.is_archived)) {
      return res.status(403).json({ error: 'Gallery is not available' });
    }
    if (isTrue(event.temporarily_disabled)) {
      return res.status(403).json({ error: 'This gallery is temporarily unavailable.', code: 'GALLERY_TEMPORARILY_DISABLED' });
    }
    if (order.status !== 'completed' || !verifyPurchaseAccess(order, event)) {
      return res.status(403).json({ error: 'Access expired' });
    }

    const purchaseRow = await db('photo_purchases')
      .where({ order_id: order.order_id, photo_id: photoId })
      .first('id', 'photo_id', 'expires_at', 'purchased_at');
    if (!purchaseRow || !verifyPurchaseAccess(purchaseRow, event)) {
      return res.status(403).json({ error: 'This order does not include this photo or access has expired' });
    }

    const photo = await sellablePhotos(db, event.id)
      .where('photos.id', photoId)
      .first('photos.*');
    if (!photo) {
      return res.status(404).json({ error: 'Photo not found' });
    }

    const storage = getStorage();
    const forRendition = await photoEdits.renditionRequestRow(photo, req.method);
    let thumbnailPath = await ensureThumbnail(forRendition);
    if (thumbnailPath && !isPresentationRenditionKey(thumbnailPath, 'thumbnail')) {
      thumbnailPath = await ensureThumbnail(forRendition, { force: true, checkSettings: true });
    }

    if (thumbnailPath && isPresentationRenditionKey(thumbnailPath, 'thumbnail')) {
      const stat = await storage.stat(thumbnailPath);
      if (stat) {
        res.set({
          'Content-Type': 'image/jpeg',
          'Content-Length': stat.size,
          'Cache-Control': 'private, no-store',
          'X-Content-Type-Options': 'nosniff',
        });
        const stream = await storage.get(thumbnailPath);
        return pipeStreamToResponse(stream, res, { context: `customer portal thumbnail of photo ${photo.id}` });
      }
    }

    // Never fall back to streaming the unwatermarked full-resolution original.
    return res.status(404).json({ error: 'Thumbnail not found' });
  } catch (error) {
    return errorResponse(res, error, 500, 'Failed to load thumbnail');
  }
});

module.exports = router;

