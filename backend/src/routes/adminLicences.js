'use strict';

/**
 * Admin Image Usage Licences routes (Issue #2349).
 * Mounted at /api/admin/licences in server.js.
 */

const express = require('express');
const { body, param } = require('express-validator');
const { adminAuth } = require('../middleware/auth');
const { requirePermission } = require('../middleware/permissions');
const { requireFeatureFlag, isFeatureEnabled } = require('../middleware/requireFeatureFlag');
const { noStoreCache } = require('../middleware/noStoreCache');
const { handleAsync, validateRequest } = require('../utils/routeHelpers');
const { buildContentDisposition } = require('../utils/filenameSanitizer');
const { getAppSetting } = require('../utils/appSettings');
const licenceService = require('../services/licenceService');

const router = express.Router();
router.use(adminAuth, requireFeatureFlag('licences'));

async function resolveStudioName() {
  try {
    const companyName = await getAppSetting('branding_company_name', null);
    if (companyName && String(companyName).trim()) return String(companyName).trim();
    const businessProfileService = require('../services/businessProfileService');
    const res = await businessProfileService.getProfile();
    if (res?.profile?.company_name) return res.profile.company_name;
  } catch (_) {
    // fallback below
  }
  return 'Photography Studio';
}

// ---- Option Groups --------------------------------------------------------

router.get(
  '/options',
  requirePermission(['events.view', 'settings.view']),
  handleAsync(async (req, res) => {
    const activeOnly = req.query.active === 'true' || req.query.active === '1';
    const groups = await licenceService.listOptionGroups({ activeOnly });
    res.json({
      groups,
      legalDisclaimer: licenceService.EXAMPLE_LEGAL_DISCLAIMER,
    });
  }),
);

router.post(
  '/options',
  requirePermission('settings.edit'),
  body('label').isString().trim().isLength({ min: 1, max: 200 }),
  body('slug').optional({ nullable: true }).isString().trim().isLength({ min: 1, max: 120 }),
  body('description').optional({ nullable: true }).isString().trim().isLength({ max: 1000 }),
  body('selectionMode').optional().isIn(['single', 'multiple']),
  body('isRequired').optional().isBoolean().toBoolean(),
  body('sortOrder').optional().isInt(),
  body('isActive').optional().isBoolean().toBoolean(),
  body('options').isArray({ min: 1 }),
  handleAsync(async (req, res) => {
    validateRequest(req);
    const group = await licenceService.createOptionGroup(req.body);
    res.status(201).json({ group });
  }),
);

router.put(
  '/options/:id',
  requirePermission('settings.edit'),
  param('id').isInt({ min: 1 }),
  body('label').optional().isString().trim().isLength({ min: 1, max: 200 }),
  body('slug').optional().isString().trim().isLength({ min: 1, max: 120 }),
  body('description').optional({ nullable: true }).isString().trim().isLength({ max: 1000 }),
  body('selectionMode').optional().isIn(['single', 'multiple']),
  body('isRequired').optional().isBoolean().toBoolean(),
  body('sortOrder').optional().isInt(),
  body('isActive').optional().isBoolean().toBoolean(),
  body('options').optional().isArray({ min: 1 }),
  handleAsync(async (req, res) => {
    validateRequest(req);
    const group = await licenceService.updateOptionGroup(Number(req.params.id), req.body);
    res.json({ group });
  }),
);

router.delete(
  '/options/:id',
  requirePermission('settings.edit'),
  param('id').isInt({ min: 1 }),
  handleAsync(async (req, res) => {
    validateRequest(req);
    const result = await licenceService.deleteOptionGroup(Number(req.params.id));
    res.json(result);
  }),
);

// ---- Licence Requests -----------------------------------------------------

router.get(
  '/requests',
  requirePermission('events.view'),
  handleAsync(async (req, res) => {
    const status = typeof req.query.status === 'string' ? req.query.status : null;
    const galleryId = req.query.galleryId ? Number(req.query.galleryId) : null;
    const requests = await licenceService.listLicenceRequests({
      status,
      galleryId: Number.isInteger(galleryId) && galleryId > 0 ? galleryId : null,
      admin: req.admin,
    });
    res.json({ requests });
  }),
);

router.post(
  '/requests/:id/quote',
  requirePermission('quotes.manage'),
  param('id').isInt({ min: 1 }),
  body('priceCents').optional().isInt({ min: 0 }),
  body('currency').optional().isString().trim().isLength({ min: 3, max: 10 }),
  body('startsAt').optional({ nullable: true }).isISO8601(),
  body('expiresAt').optional({ nullable: true }).isISO8601(),
  body('licenceText').optional({ nullable: true }).isString().isLength({ max: 10000 }),
  body('adminNotes').optional({ nullable: true }).isString().isLength({ max: 4000 }),
  handleAsync(async (req, res) => {
    validateRequest(req);
    if (!(await isFeatureEnabled('quotes'))) {
      return res.status(403).json({
        error: 'Quotes feature is disabled',
        code: 'FEATURE_DISABLED',
      });
    }
    const result = await licenceService.createQuoteForRequest(
      Number(req.params.id),
      {
        priceCents: req.body.priceCents,
        currency: req.body.currency,
        startsAt: req.body.startsAt,
        expiresAt: req.body.expiresAt,
        licenceText: req.body.licenceText,
        adminNotes: req.body.adminNotes,
      },
      req.admin,
    );
    return res.json(result);
  }),
);

router.post(
  '/requests/:id/decline',
  requirePermission('events.edit'),
  param('id').isInt({ min: 1 }),
  body('reason').optional({ nullable: true }).isString().trim().isLength({ max: 1000 }),
  handleAsync(async (req, res) => {
    validateRequest(req);
    const request = await licenceService.declineLicenceRequest(
      Number(req.params.id),
      req.body.reason || null,
      req.admin,
    );
    res.json({ request });
  }),
);

router.post(
  '/requests/:id/issue',
  requirePermission('events.edit'),
  param('id').isInt({ min: 1 }),
  body('priceCents').optional().isInt({ min: 0 }),
  body('currency').optional().isString().trim().isLength({ min: 3, max: 10 }),
  body('startsAt').optional({ nullable: true }).isISO8601(),
  body('expiresAt').optional({ nullable: true }).isISO8601(),
  body('licenceText').optional({ nullable: true }).isString().isLength({ max: 10000 }),
  handleAsync(async (req, res) => {
    validateRequest(req);
    const licence = await licenceService.issueFrozenLicence(
      {
        requestId: Number(req.params.id),
        priceCents: req.body.priceCents,
        currency: req.body.currency,
        startsAt: req.body.startsAt,
        expiresAt: req.body.expiresAt,
        licenceText: req.body.licenceText,
      },
      req.admin,
    );
    res.status(201).json({ licence });
  }),
);

// ---- Issued Licences & Expiry Overview ------------------------------------

router.get(
  '/',
  requirePermission('events.view'),
  handleAsync(async (req, res) => {
    const status = typeof req.query.status === 'string' ? req.query.status : null;
    const expiringWithinDays = req.query.expiringWithinDays != null && req.query.expiringWithinDays !== ''
      ? Number(req.query.expiringWithinDays)
      : null;
    const galleryId = req.query.galleryId ? Number(req.query.galleryId) : null;

    const licences = await licenceService.listLicences({
      status,
      expiringWithinDays: Number.isFinite(expiringWithinDays) && expiringWithinDays > 0 ? expiringWithinDays : null,
      galleryId: Number.isInteger(galleryId) && galleryId > 0 ? galleryId : null,
      admin: req.admin,
    });
    res.json({ licences });
  }),
);

router.get(
  '/:id/pdf',
  requirePermission('events.view'),
  noStoreCache,
  param('id').isInt({ min: 1 }),
  handleAsync(async (req, res) => {
    validateRequest(req);
    const licence = await licenceService.getLicenceById(Number(req.params.id), { admin: req.admin });
    const studioName = await resolveStudioName();
    const pdfBuffer = await licenceService.renderLicenceConfirmationPdf(licence, { studioName });
    const filename = `${licence.licenceNumber || `licence-${licence.id}`}.pdf`;
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', buildContentDisposition(filename, 'attachment'));
    res.send(pdfBuffer);
  }),
);

router.post(
  '/:id/renew',
  requirePermission('events.edit'),
  param('id').isInt({ min: 1 }),
  body('priceCents').optional().isInt({ min: 0 }),
  body('currency').optional().isString().trim().isLength({ min: 3, max: 10 }),
  body('startsAt').optional({ nullable: true }).isISO8601(),
  body('expiresAt').optional({ nullable: true }).isISO8601(),
  body('durationDays').optional({ nullable: true }).isInt({ min: 1 }),
  body('licenceText').optional({ nullable: true }).isString().isLength({ max: 10000 }),
  handleAsync(async (req, res) => {
    validateRequest(req);
    const licence = await licenceService.renewLicence(
      Number(req.params.id),
      {
        priceCents: req.body.priceCents,
        currency: req.body.currency,
        startsAt: req.body.startsAt,
        expiresAt: req.body.expiresAt,
        durationDays: req.body.durationDays,
        licenceText: req.body.licenceText,
      },
      req.admin,
    );
    res.status(201).json({ licence });
  }),
);

module.exports = router;
