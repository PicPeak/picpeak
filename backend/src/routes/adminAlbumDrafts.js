'use strict';

/**
 * Admin API routes for optional timestamp-first album drafts (#2251).
 *
 * Mounted at `/api/admin/album-drafts`.
 * Gated by `adminAuth`, `requireFeatureFlag('albumDrafts')`, and
 * `requireEventOwnership` on every event-scoped route.
 * Uses `events.view` / `events.edit` so it works independently of
 * `albumProducts` (#2222) and CRM billing permissions.
 */

const express = require('express');
const { body, param } = require('express-validator');
const { adminAuth } = require('../middleware/auth');
const { requirePermission } = require('../middleware/permissions');
const { requireFeatureFlag } = require('../middleware/requireFeatureFlag');
const { requireEventOwnership } = require('../middleware/ownership');
const { handleAsync, validateRequest } = require('../utils/routeHelpers');
const service = () => require('../services/albumDrafts/service').application();

const router = express.Router();

router.use(adminAuth, requireFeatureFlag('albumDrafts'));
router.use((_req, res, next) => {
  res.set('Cache-Control', 'private, no-store');
  next();
});

const eventIdParam = param('eventId').isInt({ min: 1 }).toInt();
const draftIdParam = param('draftId').isUUID();
const jobIdParam = param('jobId').isUUID();
const revisionIdParam = param('revisionId').isUUID();
const commentIdParam = param('commentId').isUUID();

router.get(
  '/events/:eventId',
  requirePermission('events.view'),
  eventIdParam,
  requireEventOwnership,
  handleAsync(async (req, res) => {
    validateRequest(req);
    res.json(await service().listForEvent(req.params.eventId));
  }),
);

router.post(
  '/events/:eventId',
  requirePermission('events.edit'),
  eventIdParam,
  requireEventOwnership,
  body('title').optional().isString().trim().isLength({ min: 1, max: 120 }),
  body('linkedOfferId').optional({ nullable: true }).isUUID(),
  body('formatPreset').optional().isIn(['landscape', 'square', 'portrait']),
  handleAsync(async (req, res) => {
    validateRequest(req);
    const created = await service().createDraft(req.params.eventId, req.admin.id, {
      title: req.body.title,
      linkedOfferId: req.body.linkedOfferId || null,
      formatPreset: req.body.formatPreset || 'landscape',
    });
    res.status(201).json(created);
  }),
);

router.get(
  '/events/:eventId/:draftId',
  requirePermission('events.view'),
  eventIdParam,
  draftIdParam,
  requireEventOwnership,
  handleAsync(async (req, res) => {
    validateRequest(req);
    res.json(await service().getDraft(req.params.eventId, req.params.draftId));
  }),
);

router.delete(
  '/events/:eventId/:draftId',
  requirePermission('events.edit'),
  eventIdParam,
  draftIdParam,
  requireEventOwnership,
  handleAsync(async (req, res) => {
    validateRequest(req);
    res.json(await service().deleteDraft(req.params.eventId, req.params.draftId, req.admin.id));
  }),
);

router.post(
  '/events/:eventId/:draftId/generate',
  requirePermission('events.edit'),
  eventIdParam,
  draftIdParam,
  requireEventOwnership,
  body('targetPhotos').optional().isInt({ min: 10, max: 100 }),
  body('photosPerSpread').optional().isInt({ min: 1, max: 4 }),
  body('linkedOfferId').optional({ nullable: true }).isUUID(),
  body('formatSpec').optional(),
  body('mustUsePhotoIds').optional().isArray(),
  body('excludedPhotoIds').optional().isArray(),
  body('seedFromFavorites').optional().isBoolean(),
  body('groupByCategory').optional().isBoolean(),
  handleAsync(async (req, res) => {
    validateRequest(req);
    const result = await service().enqueueGeneration(
      req.params.eventId,
      req.params.draftId,
      req.admin.id,
      req.body,
    );
    res.status(202).json(result);
  }),
);

router.get(
  '/events/:eventId/:draftId/jobs/:jobId',
  requirePermission('events.view'),
  eventIdParam,
  draftIdParam,
  jobIdParam,
  requireEventOwnership,
  handleAsync(async (req, res) => {
    validateRequest(req);
    res.json(await service().getJob(req.params.eventId, req.params.draftId, req.params.jobId));
  }),
);

router.post(
  '/events/:eventId/:draftId/jobs/:jobId/cancel',
  requirePermission('events.edit'),
  eventIdParam,
  draftIdParam,
  jobIdParam,
  requireEventOwnership,
  handleAsync(async (req, res) => {
    validateRequest(req);
    res.json(await service().cancelJob(req.params.eventId, req.params.draftId, req.params.jobId));
  }),
);

router.post(
  '/events/:eventId/:draftId/revisions',
  requirePermission('events.edit'),
  eventIdParam,
  draftIdParam,
  requireEventOwnership,
  body('expectedRevisionNumber').optional({ nullable: true }).isInt({ min: 0 }),
  body('mutationId').optional({ nullable: true }).isString().trim().isLength({ min: 1, max: 64 }),
  body('title').optional().isString().trim().isLength({ min: 1, max: 120 }),
  body('spreads').isArray({ min: 1, max: 40 }),
  body('coverPhotoId').optional({ nullable: true }).isInt({ min: 1 }),
  body('coverCrop').optional({ nullable: true }).isObject(),
  body('formatSpec').optional(),
  handleAsync(async (req, res) => {
    validateRequest(req);
    const result = await service().saveManualEdit(
      req.params.eventId,
      req.params.draftId,
      req.admin.id,
      req.body,
    );
    res.status(result.idempotentReplay ? 200 : 201).json(result);
  }),
);

router.post(
  '/events/:eventId/:draftId/revisions/:revisionId/reflow',
  requirePermission('events.edit'),
  eventIdParam,
  draftIdParam,
  revisionIdParam,
  requireEventOwnership,
  body('targetFormatSpec').notEmpty(),
  handleAsync(async (req, res) => {
    validateRequest(req);
    const result = await service().reflowRevision(
      req.params.eventId,
      req.params.draftId,
      req.params.revisionId,
      req.admin.id,
      { targetFormatSpec: req.body.targetFormatSpec },
    );
    res.status(201).json(result);
  }),
);

router.post(
  '/events/:eventId/:draftId/revisions/:revisionId/activate',
  requirePermission('events.edit'),
  eventIdParam,
  draftIdParam,
  revisionIdParam,
  requireEventOwnership,
  handleAsync(async (req, res) => {
    validateRequest(req);
    res.json(await service().activateRevision(
      req.params.eventId,
      req.params.draftId,
      req.params.revisionId,
    ));
  }),
);

router.post(
  '/events/:eventId/:draftId/revisions/:revisionId/publish',
  requirePermission('events.edit'),
  eventIdParam,
  draftIdParam,
  revisionIdParam,
  requireEventOwnership,
  handleAsync(async (req, res) => {
    validateRequest(req);
    res.json(await service().publishRevision(
      req.params.eventId,
      req.params.draftId,
      req.params.revisionId,
      req.admin.id,
    ));
  }),
);

router.post(
  '/events/:eventId/:draftId/unpublish',
  requirePermission('events.edit'),
  eventIdParam,
  draftIdParam,
  requireEventOwnership,
  handleAsync(async (req, res) => {
    validateRequest(req);
    res.json(await service().unpublishDraft(req.params.eventId, req.params.draftId, req.admin.id));
  }),
);

router.patch(
  '/events/:eventId/:draftId/comments/:commentId',
  requirePermission('events.edit'),
  eventIdParam,
  draftIdParam,
  commentIdParam,
  requireEventOwnership,
  body('resolved').isBoolean(),
  handleAsync(async (req, res) => {
    validateRequest(req);
    res.json(await service().resolveComment(
      req.params.eventId,
      req.params.draftId,
      req.params.commentId,
      Boolean(req.body.resolved),
    ));
  }),
);

module.exports = router;
