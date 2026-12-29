'use strict';

/**
 * Authenticated gallery client routes for published album drafts (#2251).
 *
 * Mirrors the exact access boundary of `gallery/albumProducts.js`:
 * - `verifyGalleryAccess`, `denySlideshowToken`, `blockHiddenGallery`
 * - `requireFeatureFlag('albumDrafts')`
 * - client/customer/admin-preview only (never guests or slideshow tokens)
 * - ZERO new media endpoints: images load strictly through PicPeak's existing
 *   watermarked `/api/gallery/:slug/photo/:photoId` & `/thumbnail/:photoId` routes.
 */

const express = require('express');
const crypto = require('crypto');
const { body, param } = require('express-validator');
const {
  verifyGalleryAccess,
  denySlideshowToken,
  requireContactAct,
} = require('../../middleware/gallery');
const { blockHiddenGallery } = require('../../utils/revealMode');
const { requireFeatureFlag } = require('../../middleware/requireFeatureFlag');
const { handleAsync, validateRequest } = require('../../utils/routeHelpers');
const { ForbiddenError } = require('../../utils/errors');
const customerContactsService = require('../../services/customerContactsService');
const service = () => require('../../services/albumDrafts/service').application();

const router = express.Router();

function sessionDigestOf(req) {
  const session = req.galleryAccess?.session || {};
  return crypto.createHash('sha256').update(JSON.stringify({
    customerId: session.customerId || null,
    contactId: session.contactId || null,
    accessLevel: req.accessLevel || null,
    eventId: req.event?.id || null,
  })).digest('hex');
}

router.use(
  '/:slug/album-drafts',
  verifyGalleryAccess,
  denySlideshowToken,
  blockHiddenGallery,
  requireFeatureFlag('albumDrafts'),
  (req, res, next) => {
    res.set('Cache-Control', 'private, no-store');
    if (req.accessLevel !== 'client' && !req.viaCustomer && !req.isAdminPreview) {
      return next(new ForbiddenError('Client access is required'));
    }
    return next();
  },
);

router.get(
  '/:slug/album-drafts',
  handleAsync(async (req, res) => {
    const data = await service().getClientDrafts(req.event.id);
    const readOnly = !!req.isAdminPreview || (
      !!req.viaCustomer
      && !(await customerContactsService.sessionMayAct(req.galleryAccess?.session, 'galleries'))
    );
    res.json({
      drafts: data.drafts.map((draft) => ({ ...draft, readOnly })),
    });
  }),
);

router.post(
  '/:slug/album-drafts/:draftId/comments',
  requireContactAct('galleries'),
  param('draftId').isUUID(),
  body('revisionId').isUUID(),
  body('spreadId').optional({ nullable: true }).isString().trim().isLength({ min: 1, max: 64 }),
  body('body').isString().trim().isLength({ min: 1, max: 2000 }),
  body('authorName').optional({ nullable: true }).isString().trim().isLength({ min: 1, max: 100 }),
  handleAsync(async (req, res) => {
    validateRequest(req);
    if (req.isAdminPreview) {
      throw new ForbiddenError('Admins cannot post client review notes from preview mode');
    }
    const result = await service().addClientComment(req.event.id, req.params.draftId, {
      revisionId: req.body.revisionId,
      spreadId: req.body.spreadId || null,
      body: req.body.body,
      actor: {
        type: req.viaCustomer ? 'customer' : 'client',
        customerAccountId: req.viaCustomer ? req.galleryAccess?.session?.customerId || null : null,
        name: req.body.authorName || null,
      },
    });
    res.status(201).json(result);
  }),
);

router.post(
  '/:slug/album-drafts/:draftId/approve',
  requireContactAct('galleries'),
  param('draftId').isUUID(),
  body('revisionId').isUUID(),
  body('designSha256').isHexadecimal().isLength({ min: 64, max: 64 }),
  body('sourceManifestSha256').isHexadecimal().isLength({ min: 64, max: 64 }),
  body('name').optional({ nullable: true }).isString().trim().isLength({ min: 1, max: 100 }),
  body('notes').optional({ nullable: true }).isString().trim().isLength({ min: 1, max: 1000 }),
  handleAsync(async (req, res) => {
    validateRequest(req);
    if (req.isAdminPreview) {
      throw new ForbiddenError('Admins cannot approve album drafts from preview mode');
    }
    const result = await service().approvePublishedRevision(req.event.id, req.params.draftId, {
      revisionId: req.body.revisionId,
      designSha256: req.body.designSha256,
      sourceManifestSha256: req.body.sourceManifestSha256,
      actorName: req.body.name || null,
      notes: req.body.notes || null,
      actor: {
        type: req.viaCustomer ? 'customer' : 'client',
        customerAccountId: req.viaCustomer ? req.galleryAccess?.session?.customerId || null : null,
        sessionDigest: sessionDigestOf(req),
      },
    });
    res.status(201).json(result);
  }),
);

module.exports = router;
