/**
 * Admin → Business Profile Routes
 *
 * Endpoint mounted at /api/admin/business-profile (see server.js wiring).
 * Issuer block + bank-account roster that every quote/invoice PDF pulls
 * from. Gated by the existing `settings.edit` permission so any admin
 * who can edit Settings can edit this too — no separate CRM permission
 * required at this layer.
 *
 * Logo upload is delegated to the shared branding-upload helper at
 * /api/admin/branding/upload-logo and we just store the returned URL on
 * business_profile.logo_path; that route already has the multer +
 * resize stack we'd otherwise duplicate.
 */

const express = require('express');
const { body, param } = require('express-validator');
const multer = require('multer');
const path = require('path');
const fs = require('fs').promises;
const { adminAuth } = require('../middleware/auth');
const { requirePermission } = require('../middleware/permissions');
const { handleAsync, validateRequest, successResponse } = require('../utils/routeHelpers');
const { getStoragePath } = require('../config/storage');
const { uploadedPdfLogoPath } = require('../utils/safePath');
const { validateFileType, validateFileContent, ALLOWED_MEDIA_TYPES } = require('../utils/fileSecurityUtils');
const businessProfileService = require('../services/businessProfileService');
const accountingHistory = require('../services/accountingHistory');
const { db } = require('../database/db');
const { validateIban } = require('../utils/iban');
const { validationResult } = require('express-validator');
const { ValidationError } = require('../utils/errors');

/**
 * Same shape as utils/routeHelpers.validateRequest BUT surfaces the
 * FIRST field-level error message as the top-level `error` string —
 * so a user typing a bad IBAN sees "IBAN checksum is invalid — please
 * check for typos" in the toast, not the generic "Validation failed".
 *
 * Scoped to this route file because business-profile is the only
 * surface where field-specific copy is worth the extra wiring;
 * other routes keep the shared helper's behaviour.
 */
function validateRequestWithFieldMessage(req) {
  const errors = validationResult(req);
  if (errors.isEmpty()) return;
  const details = errors.array().map((err) => ({
    field: err.path || err.param,
    message: err.msg,
  }));
  // Use the first field-level message as the top-level message so
  // generic toast UIs that only read `error` still get the precise
  // reason. Falls back to "Validation failed" only when no message
  // was supplied (shouldn't happen with our validators).
  const primary = details[0]?.message || 'Validation failed';
  throw new ValidationError(primary, details);
}

/**
 * express-validator custom rule that runs the ISO 13616 IBAN check
 * AND normalises the value on the request body so the service-layer
 * insert/update stores the canonical spaceless uppercase form. Lets
 * admins paste IBANs with spaces ("CH93 0076 ...") without the
 * uniqueness/render code having to re-normalise downstream.
 *
 * Used by both POST and PUT /bank-accounts. Pass `required: true` on
 * POST (IBAN is mandatory there) and `required: false` on PUT (admin
 * may be patching other fields without touching the IBAN).
 */
function ibanValidator({ required }) {
  return (value, { req }) => {
    if (value == null || value === '') {
      if (required) throw new Error('IBAN is required');
      return true;
    }
    const result = validateIban(value);
    if (!result.valid) {
      const reasonText = {
        EMPTY:    'IBAN is required',
        FORMAT:   'IBAN format is invalid (expected country code + check digits + account)',
        LENGTH:   'IBAN has the wrong length for this country',
        CHECKSUM: 'IBAN checksum is invalid — please check for typos',
      }[result.reason] || 'IBAN is invalid';
      throw new Error(reasonText);
    }
    // Persist the normalised value so the DB never sees a
    // user-typed space.
    req.body.iban = result.normalized;
    return true;
  };
}

const router = express.Router();

// Multer config for the dedicated PDF letterhead logo. Same target
// directory as the global branding upload (storage/uploads/logos)
// but accepts SVG in addition to PNG / JPEG — the PDF renderer
// rasterises SVGs to PNG on the fly via resolveLogoFile() so the
// admin can drop a vector logo here and have it work in print.
//
// GHSA-6wrv-9pr4-hhmw: this route used to take the stored extension
// straight from `file.originalname` and only checked `file.mimetype`
// against an allowlist — a file could declare an image MIME type
// while carrying a `.html`/`.js` extension and arbitrary content, get
// served same-origin from /uploads/logos with that extension, and
// execute as script in the browser. Fixed the same way every sibling
// upload route (adminSettings.js, adminCMS.js) already does it:
// `validateFileType()` pairs the claimed MIME type against the
// extension, and the extension actually written to disk is looked up
// from the validated MIME type — never taken from client input.
const PDF_LOGO_ALLOWED_MIME_TYPES = ['image/png', 'image/jpeg', 'image/svg+xml'];

const pdfLogoStorage = multer.diskStorage({
  destination: async (_req, _file, cb) => {
    const dir = path.join(getStoragePath(), 'uploads/logos');
    await fs.mkdir(dir, { recursive: true });
    cb(null, dir);
  },
  filename: (_req, file, cb) => {
    // fileFilter (below) runs before this and already rejected any
    // mimetype outside PDF_LOGO_ALLOWED_MIME_TYPES, so the lookup below
    // always hits. The extension is derived from the validated MIME
    // type, never from file.originalname.
    const ext = ALLOWED_MEDIA_TYPES[file.mimetype]?.extensions[0] || '.png';
    cb(null, `pdf-logo-${Date.now()}${ext}`);
  },
});

const pdfLogoUpload = multer({
  storage: pdfLogoStorage,
  // CVE-2026-82333: single unnamed `logo` field only — no legitimate
  // array-indexed field names, so reject any bracket-index field name.
  limits: { fileSize: 5 * 1024 * 1024, fieldArrayIndexLimit: 0 },
  fileFilter: (_req, file, cb) => {
    if (validateFileType(file.originalname, file.mimetype, PDF_LOGO_ALLOWED_MIME_TYPES)) {
      cb(null, true);
    } else {
      cb(new Error('Only PNG, JPEG and SVG logos are allowed'));
    }
  },
});

/**
 * DB-shape → API shape. Keep narrow so adding new DB columns doesn't
 * silently leak through the API contract.
 */
function transformProfile(p) {
  if (!p) return null;
  return {
    id: p.id,
    companyName: p.company_name || '',
    addressLine1: p.address_line1 || '',
    addressLine2: p.address_line2 || '',
    postalCode: p.postal_code || '',
    city: p.city || '',
    state: p.state || '',
    countryCode: p.country_code || '',
    countryName: p.country_name || '',
    phone: p.phone || '',
    mobile: p.mobile || '',
    email: p.email || '',
    website: p.website || '',
    vatId: p.vat_id || '',
    // Steuernummer (migration 139). Distinct from VAT-ID; both can
    // appear on the invoice issuer block to satisfy §14 UStG.
    taxId: p.tax_id || '',
    vatLabel: p.vat_label || 'MwSt.',
    vatRateDefault: p.vat_rate_default == null ? null : Number(p.vat_rate_default),
    // Install-wide fallback hourly rate (migration 113), minor units.
    // null = no global default; the hours page then requires a per-
    // customer or per-entry rate.
    defaultHourlyRateMinor: p.default_hourly_rate_minor == null ? null : Number(p.default_hourly_rate_minor),
    // Install-wide fallback day rate (migration 220), minor units.
    defaultDayRateMinor: p.default_day_rate_minor == null ? null : Number(p.default_day_rate_minor),
    defaultCurrency: p.default_currency || 'CHF',
    defaultLocale: p.default_locale || 'de',
    defaultQrFormat: p.default_qr_format || 'none',
    footerLine: p.footer_line || '',
    // Migration 352 — UK disclosures and governing law.
    legalForm: p.legal_form || '',
    registeredName: p.registered_name || '',
    companyNumber: p.company_number || '',
    registeredOffice: p.registered_office || '',
    jurisdiction: p.jurisdiction || '',
    proprietorName: p.proprietor_name || '',
    directorNames: p.director_names || '',
    logoPath: p.logo_path || '',
    pdfFontTtfPath: p.pdf_font_ttf_path || '',
    // Bundled-fonts dropdown (migration 121). NULL = no preference,
    // Helvetica fallback. Surfaces the on-disk directory name (e.g.
    // "Inter", "Playfair-Display"); pdfService maps it to the
    // bundled TTFs at render time.
    pdfFontFamily: p.pdf_font_family || null,
    pdfShowLogo: p.pdf_show_logo == null ? true : (p.pdf_show_logo === true || p.pdf_show_logo === 1 || p.pdf_show_logo === '1'),
    pdfShowCompanyName: p.pdf_show_company_name == null ? true : (p.pdf_show_company_name === true || p.pdf_show_company_name === 1 || p.pdf_show_company_name === '1'),
    pdfFoldingMarks: p.pdf_folding_marks || 'none',
    pdfLogoHeight: p.pdf_logo_height == null ? 56 : Number(p.pdf_logo_height),
    pdfCompanyNameInline: p.pdf_company_name_inline === true || p.pdf_company_name_inline === 1 || p.pdf_company_name_inline === '1',
    pdfQuoteShowNetDays: p.pdf_quote_show_net_days === true || p.pdf_quote_show_net_days === 1 || p.pdf_quote_show_net_days === '1',
    pdfQuoteShowSkonto:  p.pdf_quote_show_skonto  === true || p.pdf_quote_show_skonto  === 1 || p.pdf_quote_show_skonto  === '1',
    // Migration 137 — IANA timezone for the admin calendar. Null when
    // the admin hasn't picked one; frontend falls back to the browser.
    timezone: p.timezone || null,
    // Migration 114 — per-ISO-weekday opening hours (object keyed
    // "1".."7"). Stored as JSON TEXT; parse to an object for the API.
    // null/blank = no hours configured.
    businessHours: parseBusinessHours(p.business_hours),
    // Migration 114 — master switch for the scheduled-email floor.
    // Defaults true (column is NOT NULL default true).
    scheduledEmailFloorEnabled: p.scheduled_email_floor_enabled == null
      ? true
      : (p.scheduled_email_floor_enabled === true
        || p.scheduled_email_floor_enabled === 1
        || p.scheduled_email_floor_enabled === '1'),
    // Migration 198 — global email footer signature. Defaults FALSE so an
    // upgraded install's footer stays byte-identical until an admin opts in.
    emailSignatureEnabled: p.email_signature_enabled === true
      || p.email_signature_enabled === 1
      || p.email_signature_enabled === '1',
    emailSignatureExtra: p.email_signature_extra || '',
    createdAt: p.created_at,
    updatedAt: p.updated_at,
  };
}

/** Parse the stored business_hours JSON to an object, or null. */
function parseBusinessHours(raw) {
  if (raw == null || raw === '') return null;
  if (typeof raw === 'object') return raw; // pg jsonb path (column is text today)
  try {
    const obj = JSON.parse(raw);
    return obj && typeof obj === 'object' ? obj : null;
  } catch (_) {
    return null;
  }
}

function transformBank(b) {
  if (!b) return null;
  return {
    id: b.id,
    label: b.label || '',
    accountHolder: b.account_holder || '',
    iban: b.iban,
    bic: b.bic || '',
    currency: b.currency || '',
    isDefault: b.is_default === 1 || b.is_default === true || b.is_default === '1',
    displayOrder: b.display_order || 0,
    createdAt: b.created_at,
    updatedAt: b.updated_at,
  };
}

router.use(adminAuth);

// ---- GET / ------------------------------------------------------------
router.get(
  '/',
  requirePermission(['settings.view', 'settings.banking']),
  handleAsync(async (req, res) => {
    const { profile, bankAccounts } = await businessProfileService.getProfile();
    return successResponse(res, {
      profile: transformProfile(profile),
      bankAccounts: bankAccounts.map(transformBank),
    });
  })
);

// ---- GET /region ------------------------------------------------------
// Only the business's country, for the editors that apply its rules (a UK
// business rounds VAT down, states VAT in GBP on an invoice in another
// currency, and tells business from consumer customers; issue 2439). The
// admins who write invoices, quotes or customers need it without being
// allowed to read the rest of the profile (bank details, registration).
router.get(
  '/region',
  requirePermission(['settings.view', 'settings.banking', 'bills.view', 'quotes.view', 'customers.view']),
  handleAsync(async (_req, res) => {
    const { profile } = await businessProfileService.getProfile();
    return successResponse(res, { countryCode: profile?.country_code || null });
  })
);

// ---- GET /history -----------------------------------------------------
// Change history (migration 219) of the profile and its bank accounts,
// oldest first. Same gate as the profile itself.
router.get(
  '/history',
  requirePermission(['settings.view', 'settings.banking']),
  handleAsync(async (_req, res) => successResponse(res, {
    entries: await accountingHistory.listHistory('business_profile', 1),
  }))
);

// ---- GET /logo-diagnostic ---------------------------------------------
// Diagnostic for "logo doesn't appear on PDF" tickets. Returns the
// configured logo sources (business_profile.logo_path,
// app_settings.branding_logo_path, app_settings.branding_logo_url),
// the storage root the renderer would use, the candidate paths the
// resolver would try, and which one (if any) currently resolves to
// an existing file. Read-only — never modifies anything.
router.get(
  '/logo-diagnostic',
  requirePermission(['settings.view', 'settings.banking']),
  handleAsync(async (req, res) => {
    const fs = require('fs');
    const path = require('path');
    const { getStoragePath } = require('../config/storage');
    const { getAppSetting } = require('../utils/appSettings');
    const { resolveLogoFile } = require('../utils/resolveLogoFile');

    const { profile } = await businessProfileService.getProfile();
    const storageRoot = getStoragePath();
    const brandingDiskPath = await getAppSetting('branding_logo_path');
    const brandingLogoUrl  = await getAppSetting('branding_logo_url');
    const resolved = await resolveLogoFile(profile);

    // GHSA-29vm: report candidates RELATIVE to the storage roots rather than
    // echoing absolute container paths and process.cwd(). This endpoint exists
    // to answer "which candidate did/didn't exist", which relative paths answer
    // just as well without handing out the filesystem layout.
    const cwdStorage = path.join(process.cwd(), 'storage');
    // Each root under its configured name and its real path: resolveLogoFile
    // returns the real path it checked, which differs from the configured
    // root whenever that root sits behind a symlink.
    const realRoot = (root) => { try { return fs.realpathSync(root); } catch { return null; } };
    const namedRoots = [['STORAGE', storageRoot], ['CWD_STORAGE', cwdStorage]]
      .flatMap(([name, root]) => [[name, root], [name, realRoot(root)]])
      .filter(([, root]) => root);
    const relativise = (p) => {
      for (const [name, root] of namedRoots) {
        const rel = path.relative(root, p);
        if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) {
          return `<${name}>/${rel.split(path.sep).join('/')}`;
        }
      }
      return path.basename(p);
    };

    const inspect = (label, raw) => {
      const value = (raw || '').toString().trim();
      if (!value) return { label, value: null, candidates: [] };
      const stripped = value.replace(/^\/+/, '');
      const baseName = path.basename(value);
      // Mirrors resolveLogoFile's candidate list EXACTLY. It keeps the raw
      // absolute value as a candidate (multer stores branding_logo_path
      // absolute) and lets the storage-root containment filter reject it when
      // it points outside — so the diagnostic must include it too, or a
      // legitimately-contained absolute logo shows every candidate as missing
      // while resolvedTo names the file.
      // The stripped joins (`<ROOT>/<value-minus-leading-slash>`) are gated on
      // containment, NOT on path.isAbsolute(). isAbsolute() cannot tell a
      // multer disk path from a root-relative URL like `/custom/logo.png`, and
      // for the URL form `<STORAGE>/custom/logo.png` is a file the resolver
      // genuinely returns — skipping it made this endpoint report "no source
      // candidate exists" about a logo that renders fine.
      //
      // The gate is instead: does the raw value ALREADY resolve inside a
      // storage root? If so it is a real disk path, the raw candidate below
      // covers it, and the stripped join would only produce a double-prefixed
      // path that can never exist while re-embedding the absolute path
      // GHSA-29vm exists to stop echoing (redact() strips only the leading
      // root, so the inner one would survive).
      const valueInsideRoot = path.isAbsolute(value) && [
        path.resolve(storageRoot), path.resolve(cwdStorage),
      ].some((root) => {
        const r = path.resolve(value);
        return r === root || r.startsWith(root + path.sep);
      });
      const strippedJoins = valueInsideRoot
        ? []
        : [path.join(storageRoot, stripped), path.join(cwdStorage, stripped)];
      const candidates = [
        ...(path.isAbsolute(value) ? [value] : []),
        ...strippedJoins,
        path.join(storageRoot, 'uploads', 'logos', baseName),
        path.join(storageRoot, 'branding', baseName),
        path.join(cwdStorage, 'uploads', 'logos', baseName),
        path.join(cwdStorage, 'branding', baseName),
      ];
      const roots = [path.resolve(storageRoot), path.resolve(cwdStorage)];
      const contained = candidates.filter((c) => {
        const r = path.resolve(c);
        return roots.some((root) => r === root || r.startsWith(root + path.sep));
      });
      return {
        label,
        // GHSA-29vm: branding_logo_path is stored absolute by multer, so
        // echoing it back handed out the filesystem layout just as the
        // candidate paths did. Relativise it the same way.
        value: path.isAbsolute(value) ? relativise(value) : value,
        candidates: [...new Set(contained)].map((p) => ({
          path: relativise(p),
          exists: (() => { try { return fs.existsSync(p) && fs.statSync(p).isFile(); } catch { return false; } })(),
        })),
      };
    };

    return successResponse(res, {
      // Absolute storageRoot / cwd deliberately omitted (GHSA-29vm); the
      // candidate paths below are shown relative to <STORAGE>/<CWD_STORAGE>.
      resolvedTo: resolved ? relativise(resolved) : null,
      sources: [
        inspect('business_profile.logo_path', profile?.logo_path),
        inspect('app_settings.branding_logo_path', brandingDiskPath),
        inspect('app_settings.branding_logo_url',  brandingLogoUrl),
      ],
    });
  })
);

// ---- POST /logo, DELETE /logo -----------------------------------------
// Dedicated PDF letterhead logo upload (separate from the global
// Settings → Branding logo). PNG, JPEG, and SVG accepted; the PDF
// renderer rasterises SVG to PNG via resolveLogoFile() so vector
// uploads work in print. The relative path is stored in
// business_profile.logo_path; the existing fallback to
// branding_logo_path still applies when this is unset.
router.post(
  '/logo',
  requirePermission('settings.banking'),
  pdfLogoUpload.single('logo'),
  handleAsync(async (req, res) => {
    if (!req.file) {
      return res.status(400).json({ error: 'No logo file uploaded' });
    }

    // fileFilter above only pairs the claimed MIME type against the
    // extension — it runs on the in-flight stream, before any bytes are
    // written, so it can't inspect content. Content-sniff the bytes multer
    // just wrote to disk (magic numbers) before trusting them; SVG has no
    // magic-number check (validateFileContent returns true for it), it's
    // protected by the CSP header instead. Matches the cleanup-then-reject
    // pattern createFileUploadValidator() uses for other upload routes.
    const contentIsValid = await validateFileContent(req.file.path, req.file.mimetype);
    if (!contentIsValid) {
      try { await fs.unlink(req.file.path); } catch (_) { /* ignore */ }
      return res.status(400).json({ error: 'File content does not match its declared type' });
    }

    // Clean up the previous PDF logo on disk if it was uploaded via
    // this same endpoint (matches the pdf-logo-* prefix). We leave
    // anything else untouched — the admin may have set logo_path to
    // a path managed by a different system.
    try {
      const previous = await db('business_profile').where({ id: 1 }).first();
      const prevDisk = uploadedPdfLogoPath(previous?.logo_path, getStoragePath());
      if (prevDisk) {
        try { await fs.unlink(prevDisk); } catch (_) { /* ignore */ }
      }
    } catch (_) { /* ignore */ }

    const relative = `/uploads/logos/${req.file.filename}`;
    await businessProfileService.updateProfile(
      { logo_path: relative },
      req.admin.id
    );

    return successResponse(res, { logoPath: relative }, 200, 'PDF logo uploaded');
  })
);

router.delete(
  '/logo',
  requirePermission('settings.banking'),
  handleAsync(async (req, res) => {
    const existing = await db('business_profile').where({ id: 1 }).first();
    const prevDisk = uploadedPdfLogoPath(existing?.logo_path, getStoragePath());
    if (prevDisk) {
      try { await fs.unlink(prevDisk); } catch (_) { /* ignore */ }
    }
    await businessProfileService.updateProfile(
      { logo_path: '' },
      req.admin.id
    );
    return successResponse(res, { cleared: true }, 200, 'PDF logo cleared');
  })
);

// ---- PUT / ------------------------------------------------------------
router.put(
  '/',
  requirePermission('settings.banking'),
  [
    // All fields optional — partial update is fine. We only run shallow
    // shape validation on the types that absolutely must be sane;
    // service layer does the trimming + currency/country normalisation.
    body('companyName').optional({ values: 'falsy' }).isString().isLength({ max: 255 }),
    body('addressLine1').optional({ values: 'falsy' }).isString().isLength({ max: 255 }),
    body('addressLine2').optional({ values: 'falsy' }).isString().isLength({ max: 255 }),
    body('postalCode').optional({ values: 'falsy' }).isString().isLength({ max: 20 }),
    body('city').optional({ values: 'falsy' }).isString().isLength({ max: 120 }),
    body('state').optional({ values: 'falsy' }).isString().isLength({ max: 120 }),
    body('countryCode').optional({ values: 'falsy' }).isString().isLength({ min: 2, max: 2 }),
    body('countryName').optional({ values: 'falsy' }).isString().isLength({ max: 120 }),
    body('phone').optional({ values: 'falsy' }).isString().isLength({ max: 64 }),
    body('mobile').optional({ values: 'falsy' }).isString().isLength({ max: 64 }),
    body('email').optional({ values: 'falsy' }).isEmail().withMessage('Invalid issuer email'),
    body('website').optional({ values: 'falsy' }).isString().isLength({ max: 255 }),
    body('vatId').optional({ values: 'falsy' }).isString().isLength({ max: 64 }),
    // Migration 139 — Steuernummer (DE/AT). Free-text up to 64 chars.
    body('taxId').optional({ values: 'falsy' }).isString().isLength({ max: 64 }),
    body('vatLabel').optional({ values: 'falsy' }).isString().isLength({ max: 64 }),
    body('vatRateDefault').optional({ values: 'falsy' }).isFloat({ min: 0, max: 100 }),
    // Migration 113 — install-wide default hourly rate, minor units.
    // nullable so the admin can clear it; values: 'falsy' would drop a
    // legitimate 0 (which we treat as "explicitly free"), so use the
    // nullable form and let the service coerce.
    body('defaultHourlyRateMinor').optional({ nullable: true }).isInt({ min: 0 }),
    body('defaultDayRateMinor').optional({ nullable: true }).isInt({ min: 0 }),
    body('defaultCurrency').optional({ values: 'falsy' }).isString().isLength({ min: 3, max: 3 }),
    body('defaultLocale').optional({ values: 'falsy' }).isString().isLength({ max: 8 }),
    body('defaultQrFormat').optional({ values: 'falsy' }).isIn(['swiss', 'epc', 'none']),
    body('footerLine').optional({ values: 'falsy' }).isString().isLength({ max: 255 }),
    // GHSA-6wrv-9pr4-hhmw: logoPath is mass-assignable here, so it must
    // only ever be settable to a path the POST /logo upload route itself
    // produced (or '' to clear it, allowed by `values: 'falsy'` above) —
    // not an arbitrary string chaining in a file uploaded elsewhere.
    // uploadedPdfLogoPath() is the same pattern check the delete/replace
    // cleanup path already trusts to name a file this route wrote.
    body('logoPath').optional({ values: 'falsy' }).isString().isLength({ max: 512 })
      .custom((value) => {
        // Image extensions only: a pdf-logo-* file with any other extension
        // can only predate the MIME-derived extension, and is not a logo.
        if (!uploadedPdfLogoPath(value, getStoragePath(), { imageOnly: true })) {
          throw new Error('logoPath must be a path produced by the logo upload endpoint');
        }
        return true;
      }),
    // Bundled-fonts dropdown (migration 121). Free-text upload field
    // (pdfFontTtfPath, migration 103) was retired from the UI in
    // favour of this dropdown; the column stays in the DB so any
    // legacy value continues to be honoured by pdfService.
    body('pdfFontFamily').optional({ nullable: true, values: 'falsy' }).isString().isLength({ max: 128 }),
    // Visibility toggles use the explicit-undefined check pattern so
    // `false` actually reaches the service layer. `optional({ values:
    // 'falsy' })` would drop `false` and the toggle could never be
    // disabled.
    body('pdfShowLogo').optional().isBoolean(),
    body('pdfShowCompanyName').optional().isBoolean(),
    body('pdfCompanyNameInline').optional().isBoolean(),
    body('pdfFoldingMarks').optional({ values: 'falsy' }).isIn(['none', 'half', 'third', 'both']),
    body('pdfLogoHeight').optional({ values: 'falsy' }).isInt({ min: 24, max: 200 }),
    body('pdfQuoteShowNetDays').optional().isBoolean(),
    body('pdfQuoteShowSkonto').optional().isBoolean(),
    // Migration 137 — admin calendar timezone (IANA string e.g.
    // "Europe/Zurich"). Free-text; backend stores up to 64 chars.
    // Frontend falls back to browser Intl when this is blank.
    body('timezone').optional({ values: 'falsy', nullable: true }).isString().isLength({ max: 64 }),
    // Migration 114 — per-weekday opening hours. Object keyed "1".."7" or
    // null to clear. Shape is validated + sanitised in the service layer
    // (normaliseSchedule); here we only reject obviously-wrong types.
    body('businessHours').optional({ nullable: true }).custom((v) => {
      if (v === null || typeof v === 'object') return true;
      throw new Error('businessHours must be an object or null');
    }),
    // Migration 114 — scheduled-email floor master switch.
    body('scheduledEmailFloorEnabled').optional().isBoolean(),
    // Migration 198 — global email footer signature. Boolean uses the
    // explicit-undefined form so `false` reaches the service and the
    // toggle can actually be switched off.
    body('emailSignatureEnabled').optional().isBoolean(),
    body('emailSignatureExtra').optional({ values: 'falsy' }).isString().isLength({ max: 500 }),
    // Migration 352 — UK disclosures. Enums are checked in the service.
    body('legalForm').optional({ values: 'falsy' }).isString().isLength({ max: 20 }),
    body('registeredName').optional({ values: 'falsy' }).isString().isLength({ max: 255 }),
    body('companyNumber').optional({ values: 'falsy' }).isString().isLength({ max: 20 }),
    body('registeredOffice').optional({ values: 'falsy' }).isString().isLength({ max: 500 }),
    body('jurisdiction').optional({ values: 'falsy' }).isString().isLength({ max: 32 }),
    body('proprietorName').optional({ values: 'falsy' }).isString().isLength({ max: 255 }),
    body('directorNames').optional({ values: 'falsy' }).isString().isLength({ max: 500 }),
  ],
  handleAsync(async (req, res) => {
    validateRequest(req);
    // Convert camelCase → snake_case for the service layer.
    const payload = {};
    const map = {
      companyName: 'company_name',
      addressLine1: 'address_line1',
      addressLine2: 'address_line2',
      postalCode: 'postal_code',
      city: 'city',
      state: 'state',
      countryCode: 'country_code',
      countryName: 'country_name',
      phone: 'phone',
      mobile: 'mobile',
      email: 'email',
      website: 'website',
      vatId: 'vat_id',
      taxId: 'tax_id',
      vatLabel: 'vat_label',
      vatRateDefault: 'vat_rate_default',
      defaultHourlyRateMinor: 'default_hourly_rate_minor',
      defaultDayRateMinor: 'default_day_rate_minor',
      defaultCurrency: 'default_currency',
      defaultLocale: 'default_locale',
      defaultQrFormat: 'default_qr_format',
      footerLine: 'footer_line',
      logoPath: 'logo_path',
      pdfFontFamily: 'pdf_font_family',
      pdfShowLogo: 'pdf_show_logo',
      pdfShowCompanyName: 'pdf_show_company_name',
      pdfCompanyNameInline: 'pdf_company_name_inline',
      pdfFoldingMarks: 'pdf_folding_marks',
      pdfLogoHeight: 'pdf_logo_height',
      pdfQuoteShowNetDays: 'pdf_quote_show_net_days',
      pdfQuoteShowSkonto: 'pdf_quote_show_skonto',
      // Migration 137 — admin calendar timezone.
      timezone: 'timezone',
      // Migration 114 — business hours + scheduled-email floor switch.
      businessHours: 'business_hours',
      scheduledEmailFloorEnabled: 'scheduled_email_floor_enabled',
      // Migration 198 — global email footer signature.
      emailSignatureEnabled: 'email_signature_enabled',
      emailSignatureExtra: 'email_signature_extra',
      // Migration 352 — UK disclosures and governing law.
      legalForm: 'legal_form',
      registeredName: 'registered_name',
      companyNumber: 'company_number',
      registeredOffice: 'registered_office',
      jurisdiction: 'jurisdiction',
      proprietorName: 'proprietor_name',
      directorNames: 'director_names',
    };
    for (const [api, db] of Object.entries(map)) {
      if (Object.prototype.hasOwnProperty.call(req.body, api)) {
        payload[db] = req.body[api];
      }
    }

    const { profile, bankAccounts } = await businessProfileService.updateProfile(
      payload,
      req.admin.id
    );
    return successResponse(res, {
      profile: transformProfile(profile),
      bankAccounts: bankAccounts.map(transformBank),
    }, 200, 'Business profile updated');
  })
);

// ---- bank accounts ----------------------------------------------------
router.get(
  '/bank-accounts',
  requirePermission(['settings.view', 'settings.banking']),
  handleAsync(async (req, res) => {
    const { bankAccounts } = await businessProfileService.getProfile();
    return successResponse(res, { bankAccounts: bankAccounts.map(transformBank) });
  })
);

router.post(
  '/bank-accounts',
  requirePermission('settings.banking'),
  [
    body('iban').isString().isLength({ min: 5, max: 64 }).withMessage('IBAN is required')
      .bail().custom(ibanValidator({ required: true })),
    body('label').optional({ values: 'falsy' }).isString().isLength({ max: 128 }),
    body('accountHolder').optional({ values: 'falsy' }).isString().isLength({ max: 255 }),
    body('bic').optional({ values: 'falsy' }).isString().isLength({ max: 16 }),
    body('currency').optional({ values: 'falsy' }).isString().isLength({ min: 3, max: 3 }),
    body('isDefault').optional({ values: 'falsy' }).isBoolean(),
    body('displayOrder').optional({ values: 'falsy' }).isInt({ min: 0, max: 9999 }),
  ],
  handleAsync(async (req, res) => {
    validateRequestWithFieldMessage(req);
    const bank = await businessProfileService.createBankAccount({
      iban: req.body.iban,
      label: req.body.label,
      account_holder: req.body.accountHolder,
      bic: req.body.bic,
      currency: req.body.currency,
      is_default: req.body.isDefault,
      display_order: req.body.displayOrder,
    }, req.admin.id);
    return successResponse(res, { bankAccount: transformBank(bank) }, 201, 'Bank account created');
  })
);

router.put(
  '/bank-accounts/:id',
  requirePermission('settings.banking'),
  [
    param('id').isInt({ min: 1 }),
    body('iban').optional({ values: 'falsy' }).isString().isLength({ min: 5, max: 64 })
      .bail().custom(ibanValidator({ required: false })),
    body('label').optional({ values: 'falsy' }).isString().isLength({ max: 128 }),
    body('accountHolder').optional({ values: 'falsy' }).isString().isLength({ max: 255 }),
    body('bic').optional({ values: 'falsy' }).isString().isLength({ max: 16 }),
    body('currency').optional({ values: 'falsy' }).isString().isLength({ min: 3, max: 3 }),
    body('isDefault').optional({ values: 'falsy' }).isBoolean(),
    body('displayOrder').optional({ values: 'falsy' }).isInt({ min: 0, max: 9999 }),
  ],
  handleAsync(async (req, res) => {
    validateRequestWithFieldMessage(req);
    const id = parseInt(req.params.id, 10);
    const payload = {};
    const map = {
      iban: 'iban',
      label: 'label',
      accountHolder: 'account_holder',
      bic: 'bic',
      currency: 'currency',
      isDefault: 'is_default',
      displayOrder: 'display_order',
    };
    for (const [api, db] of Object.entries(map)) {
      if (Object.prototype.hasOwnProperty.call(req.body, api)) {
        payload[db] = req.body[api];
      }
    }
    const bank = await businessProfileService.updateBankAccount(id, payload, req.admin.id);
    return successResponse(res, { bankAccount: transformBank(bank) }, 200, 'Bank account updated');
  })
);

router.delete(
  '/bank-accounts/:id',
  requirePermission('settings.banking'),
  [param('id').isInt({ min: 1 })],
  handleAsync(async (req, res) => {
    validateRequest(req);
    const id = parseInt(req.params.id, 10);
    await businessProfileService.deleteBankAccount(id, req.admin.id);
    return successResponse(res, { deleted: true }, 200, 'Bank account deleted');
  })
);

module.exports = router;
