'use strict';

/**
 * Gallery-facing image usage licence routes (Issue #2349).
 * Registered on /api/gallery in routes/gallery.js.
 */

const express = require('express');
const rateLimit = require('express-rate-limit');
const { body } = require('express-validator');
const { verifyGalleryAccess, denySlideshowToken } = require('../../middleware/gallery');
const { requireFeatureFlag } = require('../../middleware/requireFeatureFlag');
const { blockHiddenGallery } = require('../../utils/revealMode');
const { noStoreCache } = require('../../middleware/noStoreCache');
const { optionalCustomerAccountId } = require('../../middleware/customerAuth');
const { handleAsync, validateRequest } = require('../../utils/routeHelpers');
const { rateLimitKey } = require('../../utils/rateLimitKey');
const { parseBooleanInput } = require('../../utils/parsers');
const { ForbiddenError } = require('../../utils/errors');
const { viewerOf } = require('../../utils/photoVisibility');
const licenceService = require('../../services/licenceService');

const router = express.Router();

const licenceRequestLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 10,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => `${rateLimitKey(req)}:${req.params?.slug || ''}`,
  message: {
    error: 'Too many licence requests. Please wait a few minutes before submitting another.',
    code: 'LICENCE_REQUEST_RATE_LIMITED',
  },
});

router.get(
  '/:slug/licence-options',
  requireFeatureFlag('licences'),
  noStoreCache,
  verifyGalleryAccess,
  denySlideshowToken,
  blockHiddenGallery,
  handleAsync(async (req, res) => {
    if (!parseBooleanInput(req.event?.allow_licence_requests, false)) {
      throw new ForbiddenError('Licence requests are not enabled for this gallery');
    }
    const groups = await licenceService.listOptionGroups({ activeOnly: true });
    res.json({
      groups,
      legalDisclaimer: licenceService.EXAMPLE_LEGAL_DISCLAIMER,
    });
  }),
);

router.post(
  '/:slug/licence-requests',
  requireFeatureFlag('licences'),
  noStoreCache,
  licenceRequestLimiter,
  verifyGalleryAccess,
  denySlideshowToken,
  blockHiddenGallery,
  body('photoIds').isArray({ min: 1, max: 100 }),
  body('photoIds.*').isInt({ min: 1 }),
  body('selectedOptions').optional(),
  body('note').optional({ nullable: true }).isString().trim().isLength({ max: 2000 }),
  body('requesterName').optional({ nullable: true }).isString().trim().isLength({ max: 200 }),
  body('requesterCompany').optional({ nullable: true }).isString().trim().isLength({ max: 200 }),
  body('requesterEmail').optional({ nullable: true }).isString().trim().isLength({ max: 255 }),
  handleAsync(async (req, res) => {
    validateRequest(req);
    if (req.isAdminPreview) {
      throw new ForbiddenError('Licence requests cannot be submitted in admin preview mode');
    }
    const customerAccountId = await optionalCustomerAccountId(req);
    const requestRecord = await licenceService.createLicenceRequest({
      gallery: req.event,
      viewer: viewerOf(req),
      customerAccountId,
      requester: {
        name: req.body.requesterName,
        company: req.body.requesterCompany,
        email: req.body.requesterEmail,
      },
      photoIds: req.body.photoIds,
      selectedOptions: req.body.selectedOptions || [],
      note: req.body.note || null,
    });
    res.status(201).json({ request: requestRecord });
  }),
);

module.exports = router;
