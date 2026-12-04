/**
 * Public v1 API — events + photo upload + share link.
 *
 * Surface chosen for the n8n / automation use case (#322): create gallery,
 * upload photos, get a share URL. Intentionally narrow — update/delete
 * are admin-only via the UI for v1. Mounts under /api/v1 with apiTokenAuth.
 *
 * Each route is annotated with @openapi JSDoc that swagger-jsdoc picks
 * up to generate docs/openapi.yaml (gitignored), which is then synced
 * into the picpeak-docs site at docs.picpeak.app.
 */

const express = require('express');
const path = require('path');
const fs = require('fs').promises;
const fsSync = require('fs');
const crypto = require('crypto');
const multer = require('multer');
const sharp = require('../../services/isolatedSharp');
const { body, query, validationResult } = require('express-validator');
const { safeValidationErrors } = require('../../utils/routeHelpers');
const { db, logActivity } = require('../../database/db');
const { apiTokenAuth, requireApiScope } = require('../../middleware/apiTokenAuth');
const { requireEventOwnership, scopeEventsQuery } = require('../../middleware/ownership');
// GHSA-9697: migration 081 defines a token's effective permissions as the
// INTERSECTION of the owner's role permissions and the token's scope flags.
// requireApiScope only ever checked the scope half — so a token minted while
// its owner was super_admin kept full write access after the owner was demoted
// to viewer (userManagementService never touches api_tokens). These
// requirePermission gates supply the missing half; they key on req.admin.id,
// which apiTokenAuth populates.
const { requirePermission } = require('../../middleware/permissions');

const { buildShareLinkVariants } = require('../../services/shareLinkService');
const { generateThumbnail, withProcessableImage } = require('../../services/imageProcessor');
const logger = require('../../utils/logger');

const { formatBoolean } = require('../../utils/dbCompat');
const { parseBooleanInput } = require('../../utils/parsers');
const { getEventCategoriesOrdered, categoryInEventScope } = require('../../utils/categoryOrder');

const { isValidEventType } = require('../../services/eventTypeService');
const { replacePhoto } = require('../../services/photoReplacementService');
const { getMaxFileSizeBytes, DEFAULT_MAX_FILE_SIZE_MB, getMaxVideoSizeBytes, DEFAULT_MAX_VIDEO_SIZE_MB, getAllowedMimeTypes } = require('../../services/uploadSettings');
const { isVideoMimeType } = require('../../services/videoProcessor');
const { isVideo } = require('../../services/downloadRendition');
const { withPublicUpload } = require('../../middleware/publicUploadStream');
const { createUploadFileGuard } = require('../../utils/uploadAdmissionType');
const uploadQuota = require('../../services/publicUploadQuota');
const { getStorage } = require('../../services/storage');
const { validateFileContent, validateFileType, normalizeUploadMimeType, ALLOWED_MEDIA_TYPES } = require('../../utils/fileSecurityUtils');
const { isHeifFilename } = require('../../services/imageProcessor');
const { validateUploadedFiles, readsAsImage } = require('../../middleware/uploadValidation');
const downloadZipService = require('../../services/downloadZipService');
const { PhotoFilterBuilder } = require('../../utils/photoFilterBuilder');
const { PhotoExportService } = require('../../services/photoExportService');
const { mergeMarks } = require('../../services/markMerge');

const router = express.Router();

// Reused for its getPhotosWithFeedback() enrichment (colour tallies + the
// caller's own marks); the v1 surface exposes no export formats.
const photoExportService = new PhotoExportService();

// ──────────────────────────────────────────────────────────────────────────
// Multer for single-photo upload. Lean — no replace-by-name, no batching.
// ──────────────────────────────────────────────────────────────────────────
const buildPhotoUpload = (maxFileSizeBytes, { storage, streamHandler, rejectBody }) => multer({
  storage,
  streamHandler,
  // Only category_id and replaces_photo_id are consumed by this endpoint.
  limits: { fileSize: maxFileSizeBytes, files: 1, fields: 2, fieldSize: 1024,
    parts: 3, headerPairs: 2000, fieldArrayIndexLimit: 0 },
  fileFilter: (req, file, cb) => {
    // Preserve v1's image contract without the UI extension allow-list.
    // A video takes the UI's gate instead (Lightroom plugin issue 8): only a
    // type the admin enabled in general_allowed_file_types, extension matching.
    // A .HEIC or RAW file often arrives with a generic type (issue 2368).
    file.mimetype = normalizeUploadMimeType(file.originalname, file.mimetype);
    if (/^image\//.test(file.mimetype)) cb(null, true);
    else if (isVideoMimeType(file.mimetype) && validateFileType(file.originalname, file.mimetype, req.allowedMimeTypes)) cb(null, true);
    else {
      const error = isVideoMimeType(file.mimetype)
        ? Object.assign(new Error('This file type is not enabled on this server'), { status: 400, code: 'UPLOAD_TYPE_REJECTED' })
        : new Error('Only image uploads are accepted on this endpoint');
      rejectBody(error); cb(error);
    }
  },
}).single('photo');

// slugify now imported from ../../utils/slug — shared with adminEvents
// and events.js so the diacritic fix from #502 lands here too (#525).

// ──────────────────────────────────────────────────────────────────────────
// POST /events — create event
// ──────────────────────────────────────────────────────────────────────────

/**
 * @openapi
 * /events:
 *   post:
 *     tags: [Events]
 *     summary: Create a gallery event
 *     description: Returns the new event's id, slug, and absolute share URL.
 *     security: [{ bearerAuth: [] }]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [event_name, event_type]
 *             properties:
 *               event_name: { type: string }
 *               event_type:
 *                 type: string
 *                 description: "Slug of an active event type from the catalog (Settings → Event Types). Defaults on a fresh install: wedding, birthday, corporate, other. GET /api/v1/event-types lists the live values."
 *               event_date: { type: string, format: date, nullable: true }
 *               customer_name: { type: string, nullable: true }
 *               customer_email: { type: string, format: email, nullable: true }
 *               customer_phone: { type: string, nullable: true, description: "Only persisted when the global phone-field setting is enabled." }
 *               admin_email: { type: string, format: email, nullable: true }
 *               require_password: { type: boolean, nullable: true, description: "When omitted, falls back to the global event_default_require_password setting." }
 *               password: { type: string, nullable: true, description: "Required when require_password resolves to true." }
 *               expires_at: { type: string, format: date-time, nullable: true }
 *               color_theme: { type: string, nullable: true, description: "Preset name (e.g. 'default') or JSON-encoded ThemeConfig. Persisted as-is on the event row." }
 *               feedback_enabled: { type: boolean, nullable: true, description: "Enable guest feedback for this gallery. When omitted, falls back to the global event_default_feedback_enabled setting." }
 *               enable_devtools_protection: { type: boolean, nullable: true, description: "Block right-click / devtools shortcuts in the gallery. When omitted, falls back to the global enable_devtools_protection setting." }
 *               protection_level: { type: string, nullable: true, enum: [basic, standard, enhanced, maximum], description: "Image protection level. When omitted, falls back to the global default_protection_level setting." }
 *               use_canvas_rendering: { type: boolean, nullable: true, description: "Render gallery images to a canvas instead of an img tag. When omitted, falls back to the global enable_canvas_rendering setting." }
 *               image_quality: { type: integer, minimum: 1, maximum: 100, nullable: true, description: "Stored for compatibility only; it does not change how gallery images are encoded. When omitted, the global default_image_quality setting is stored, or 85 if that is unset." }
 *               hero_logo_visible: { type: boolean, nullable: true, description: "Show event logo in the hero block. When omitted, falls back to the global branding_logo_display_hero setting." }
 *               hero_logo_size: { type: string, nullable: true, enum: [small, medium, large, xlarge], description: "Hero logo size. When omitted, falls back to the global branding_logo_size setting." }
 *               hero_logo_position: { type: string, nullable: true, enum: [top, center, bottom], description: "Hero logo position. Defaults to 'top' (not settings-backed — see migration 084)." }
 *     responses:
 *       201:
 *         description: Event created
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 id: { type: integer }
 *                 slug: { type: string }
 *                 share_url: { type: string, format: uri }
 *                 share_token: { type: string }
 *       400: { description: Validation error }
 *       401: { description: Missing/invalid token }
 *       403: { description: Token lacks admin scope }
 */
router.post(
  '/events',
  apiTokenAuth,
  requireApiScope('admin'),
  requirePermission('events.create'),
  [
    body('event_name').isString().trim().notEmpty(),
    // Validate against the live event_types catalog (admins can rename/delete
    // the defaults and add custom types), not a hardcoded whitelist (#800).
    body('event_type').isString().trim().notEmpty().bail().custom(async (value) => {
      if (!(await isValidEventType(value))) {
        throw new Error('Unknown event type — must match an active event type slug');
      }
      return true;
    }),
    body('event_date').optional({ nullable: true, checkFalsy: true }).isISO8601(),
    body('customer_name').optional({ nullable: true }).isString(),
    body('customer_email').optional({ nullable: true, checkFalsy: true }).isEmail(),
    body('customer_phone').optional({ nullable: true, checkFalsy: true }).isString().isLength({ max: 32 }),
    body('admin_email').optional({ nullable: true, checkFalsy: true }).isEmail(),
    body('require_password').optional().isBoolean(),
    body('password').optional({ nullable: true }).isString().isLength({ min: 6 }),
    body('expires_at').optional({ nullable: true, checkFalsy: true }).isISO8601(),
    body('color_theme').optional({ nullable: true }).isString().trim(),
    body('feedback_enabled').optional().isBoolean(),
    body('enable_devtools_protection').optional().isBoolean(),
    body('protection_level').optional().not().isArray().isIn(['basic', 'standard', 'enhanced', 'maximum']),
    body('use_canvas_rendering').optional().not().isArray().isBoolean().toBoolean(),
    body('image_quality').optional().not().isArray().isInt({ min: 1, max: 100 }).toInt(),
    body('hero_logo_visible').optional().isBoolean(),
    body('hero_logo_size').optional().isIn(['small', 'medium', 'large', 'xlarge']),
    body('hero_logo_position').optional().isIn(['top', 'center', 'bottom'])
  ],
  async (req, res) => {
    try {
      const errors = validationResult(req);
      if (!errors.isEmpty()) return res.status(400).json({ errors: safeValidationErrors(errors) });
      const created = await require('../../services/eventCreationService').createEvent(req.body, {
        actor: req.admin, source: 'v1',
      });
      res.status(201).json({ id: created.id, slug: created.slug, share_url: created.share_link, share_token: created.share_token });
    } catch (error) {
      if (error.isOperational) return res.status(error.statusCode).json(error.responseBody || { error: error.message, code: error.code });
      logger.error('v1 POST /events failed', { error: error.message, stack: error.stack });
      res.status(500).json({ error: 'Failed to create event', detail: error.message });
    }
  }
);

// ──────────────────────────────────────────────────────────────────────────
// GET /events — list
// ──────────────────────────────────────────────────────────────────────────

/**
 * @openapi
 * /events:
 *   get:
 *     tags: [Events]
 *     summary: List gallery events (paginated)
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - in: query
 *         name: page
 *         schema: { type: integer, minimum: 1, default: 1 }
 *       - in: query
 *         name: limit
 *         schema: { type: integer, minimum: 1, maximum: 100, default: 25 }
 *     responses:
 *       200:
 *         description: Paginated list
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 events:
 *                   type: array
 *                   items: { $ref: '#/components/schemas/EventSummary' }
 *                 pagination:
 *                   type: object
 *                   properties:
 *                     page: { type: integer }
 *                     limit: { type: integer }
 *                     total: { type: integer }
 */
router.get(
  '/events',
  apiTokenAuth,
  requireApiScope('read'),
  requirePermission('events.view'),
  [
    query('page').optional().isInt({ min: 1 }).toInt(),
    query('limit').optional().isInt({ min: 1, max: 100 }).toInt()
  ],
  async (req, res) => {
    try {
      const page = req.query.page || 1;
      const limit = req.query.limit || 25;
      const offset = (page - 1) * limit;

      // Scope to events the token owner may see (GHSA-9697). Previously this
      // listed every event on the instance regardless of who owned the token.
      const [events, totalRow] = await Promise.all([
        scopeEventsQuery(
          db('events')
            .select('id', 'slug', 'event_name', 'event_type', 'event_date', 'expires_at',
              'is_active', 'is_archived', 'is_draft', 'created_at'),
          req.admin
        )
          .orderBy('created_at', 'desc')
          .limit(limit)
          .offset(offset),
        scopeEventsQuery(db('events').count('id as count'), req.admin).first()
      ]);
      const total = parseInt(totalRow?.count || 0, 10);
      res.json({ events, pagination: { page, limit, total } });
    } catch (error) {
      logger.error('v1 GET /events failed', { error: error.message });
      res.status(500).json({ error: 'Failed to list events' });
    }
  }
);

// ──────────────────────────────────────────────────────────────────────────
// GET /event-types — read (catalog discovery for event creation, #800)
// ──────────────────────────────────────────────────────────────────────────

/**
 * @openapi
 * /event-types:
 *   get:
 *     tags: [Events]
 *     summary: List active event types
 *     description: The slugs accepted as `event_type` when creating events. The catalog is admin-customizable (Settings → Event Types), so integrations should discover values here instead of hardcoding them.
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200:
 *         description: Active event types
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 eventTypes:
 *                   type: array
 *                   items:
 *                     type: object
 *                     properties:
 *                       slug_prefix: { type: string }
 *                       name: { type: string }
 *                       emoji: { type: string }
 */
router.get('/event-types', apiTokenAuth, requireApiScope('read'), requirePermission('events.view'), async (req, res) => {
  try {
    const types = await db('event_types')
      .where('is_active', formatBoolean(true))
      .orderBy('display_order', 'asc')
      .select('slug_prefix', 'name', 'emoji');
    res.json({ eventTypes: types });
  } catch (error) {
    logger.error('v1 GET /event-types failed', { error: error.message });
    res.status(500).json({ error: 'Failed to list event types' });
  }
});

// ──────────────────────────────────────────────────────────────────────────
// GET /events/:id — read
// ──────────────────────────────────────────────────────────────────────────

/**
 * @openapi
 * /events/{id}:
 *   get:
 *     tags: [Events]
 *     summary: Get a single event
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema: { type: integer }
 *     responses:
 *       200: { description: Event details }
 *       404: { description: Not found }
 */
router.get('/events/:id', apiTokenAuth, requireApiScope('read'), requirePermission('events.view'), requireEventOwnership, async (req, res) => {
  try {
    const event = await db('events').where({ id: req.params.id }).first();
    if (!event) return res.status(404).json({ error: 'Event not found' });
    delete event.password_hash;
    delete event.client_password_hash;
    // #1271 — the encrypted copies are server-only as well
    delete event.password_recoverable;
    delete event.client_password_recoverable;
    res.json(event);
  } catch (error) {
    logger.error('v1 GET /events/:id failed', { error: error.message });
    res.status(500).json({ error: 'Failed to fetch event' });
  }
});

// ──────────────────────────────────────────────────────────────────────────
// GET /events/:id/categories — read (the ids POST /events/:id/photos takes)
// ──────────────────────────────────────────────────────────────────────────

/**
 * @openapi
 * /events/{id}/categories:
 *   get:
 *     tags: [Events]
 *     summary: List the categories a photo upload to this event can use
 *     description: |
 *       The event's own categories and the global categories, in the
 *       gallery's order. These are exactly the ids `category_id` on
 *       POST /events/{id}/photos accepts for this event; any other id is
 *       refused there with 400. `name` is the category's name. The response
 *       has the same shape as on the beta line: this release line has no
 *       nested folders or translated gallery texts, so `parent_id` is always
 *       null and `name_translations` always empty.
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema: { type: integer }
 *     responses:
 *       200:
 *         description: Categories usable for uploads to this event
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 categories:
 *                   type: array
 *                   items:
 *                     type: object
 *                     properties:
 *                       id: { type: integer }
 *                       name: { type: string }
 *                       slug: { type: string }
 *                       is_folder: { type: boolean }
 *                       parent_id: { type: integer, nullable: true }
 *                       scope: { type: string, enum: [event, global] }
 *                       name_translations:
 *                         type: object
 *                         additionalProperties: { type: string }
 *       403: { description: "Token lacks scope or permission, or the event is not the token owner's" }
 *       404: { description: Event not found }
 */
router.get('/events/:id/categories', apiTokenAuth, requireApiScope('read'), requirePermission('events.view'), requireEventOwnership, async (req, res) => {
  try {
    const event = await db('events').where({ id: req.params.id }).first('id');
    if (!event) return res.status(404).json({ error: 'Event not found' });
    const rows = await getEventCategoriesOrdered(event.id, {
      select: ['c.id', 'c.name', 'c.slug', 'c.is_folder', 'c.is_global'],
    });
    const categories = Array.from(rows, (row) => ({
      id: Number(row.id),
      name: row.name,
      slug: row.slug,
      is_folder: parseBooleanInput(row.is_folder, false),
      parent_id: null,
      scope: parseBooleanInput(row.is_global, false) ? 'global' : 'event',
      name_translations: {},
    }));
    res.json({ categories });
  } catch (error) {
    logger.error('v1 GET /events/:id/categories failed', { error: error.message });
    res.status(500).json({ error: 'Failed to list categories' });
  }
});

// ──────────────────────────────────────────────────────────────────────────
// POST /events/:id/photos — upload one photo
// ──────────────────────────────────────────────────────────────────────────

/**
 * @openapi
 * /events/{id}/photos:
 *   post:
 *     tags: [Photos]
 *     summary: Upload a single photo or video to an event
 *     description: |
 *       Any image/* type is accepted, up to the per-file photo cap
 *       (general_max_file_size_mb). A video (mp4/m4v, webm, mov, avi) is
 *       accepted only when its extension is enabled in the allowed file types
 *       setting (general_allowed_file_types), up to the video cap
 *       (general_max_video_size_mb). A video is stored right away and its
 *       poster frame is made in the background, so its thumbnail_path is
 *       null in the response.
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema: { type: integer }
 *     requestBody:
 *       required: true
 *       content:
 *         multipart/form-data:
 *           schema:
 *             type: object
 *             required: [photo]
 *             properties:
 *               photo: { type: string, format: binary, description: "The image or video file." }
 *               replaces_photo_id:
 *                 type: integer
 *                 description: |
 *                   Optional. Replaces the file of this photo of the event,
 *                   keeping its id. A video replaces only a video and an
 *                   image only an image.
 *               category_id:
 *                 type: integer
 *                 description: |
 *                   Optional. If provided, the photo is filed under the
 *                   given photo_categories.id (must belong to the event
 *                   or be a global category; GET /events/{id}/categories
 *                   lists exactly these). If omitted, the photo
 *                   lands uncategorized.
 *     responses:
 *       201:
 *         description: Photo uploaded
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 id: { type: integer }
 *                 filename: { type: string }
 *                 path: { type: string }
 *                 thumbnail_path: { type: string, nullable: true }
 *                 size_bytes: { type: integer }
 *                 category_id: { type: integer, nullable: true }
 *                 media_type: { type: string, enum: [image, video] }
 *       400: { description: "No file, an invalid or disabled type, a file over its cap, or a replacement by another media type" }
 *       404: { description: "Event not found, or replaces_photo_id not in this event" }
 */
router.post(
  '/events/:id/photos',
  apiTokenAuth,
  requireApiScope('write'),
  requirePermission('photos.upload'),
  requireEventOwnership,
  async (req, res) => {
    const eventId = Number(req.params.id);
    if (!/^\d+$/.test(req.params.id) || !Number.isSafeInteger(eventId) || eventId < 1) {
      if (!req.readableEnded) res.set('Connection', 'close');
      return res.status(404).json({ error: 'Event not found' });
    }
    req.params.id = String(eventId);
    let maxFileSizeBytes;
    try { maxFileSizeBytes = await getMaxFileSizeBytes(); }
    catch { maxFileSizeBytes = DEFAULT_MAX_FILE_SIZE_MB * 1024 * 1024; }
    let maxVideoSizeBytes;
    try { maxVideoSizeBytes = await getMaxVideoSizeBytes(); }
    catch { maxVideoSizeBytes = DEFAULT_MAX_VIDEO_SIZE_MB * 1024 * 1024; }
    // The type is not known when multer is built: it takes the larger cap and
    // the file guard holds each file to its own, as the admin upload does.
    const maxUploadBytes = Math.max(maxFileSizeBytes, maxVideoSizeBytes);
    // Read by the file filter; falls back to the defaults itself.
    req.allowedMimeTypes = await getAllowedMimeTypes();
    await withPublicUpload(req, res, {
      eventId, mode: 'admin', accountId: req.admin.id, maxFiles: 1, maxFileBytes: maxUploadBytes, fileField: 'photo',
      fileExtension: file => {
        const extension = path.extname(file.originalname).toLowerCase();
        return /^\.[a-z0-9]{1,10}$/i.test(extension) ? extension : '';
      },
      fileGuard: file => createUploadFileGuard(file, maxFileSizeBytes, maxVideoSizeBytes),
      formatError: err => ({ status: 400, body: { error: err.code === 'LIMIT_FILE_SIZE'
        ? `File too large. Maximum size is ${Math.floor(maxUploadBytes / (1024 * 1024))} MB per file.`
        : err instanceof multer.MulterError ? `Upload error: ${err.message}` : 'Only image uploads are accepted on this endpoint' } }),
    }, options => buildPhotoUpload(maxUploadBytes, options),
    async (_session, reply) => handleV1PhotoUpload(req, reply));
  }
);

async function handleV1PhotoUpload(req, res) {
  let tempPath = null;
  let object;
  let promotionSettled = false;
  let storage;
  try {
    if (!req.file) return res.status(400).json({ error: 'No file uploaded under field "photo"' });
    tempPath = req.file.path;

    // The same content check the admin multipart upload applies: the bytes
    // must match the declared type, and an image must decode. The declared
    // image/* type says nothing about the file. v1 takes any image/* type
    // (TIFF, AVIF, ...); one the signature table does not know has to be an
    // image Sharp can read instead. A video passed the file filter only as a
    // type the table knows, so it gets the signature check and no decode.
    // A photo is served by its name's type, so a HEIF name has to hold HEIF bytes.
    const declaredType = isHeifFilename(req.file.originalname)
      ? normalizeUploadMimeType(req.file.originalname, '')
      : req.file.mimetype;
    req.file.mimetype = declaredType;
    const videoUpload = isVideoMimeType(declaredType);
    // The HEIF signature is only a container's `ftyp`, which says nothing about
    // an image in it, so that name has to read as one as well.
    const contentMatches = ALLOWED_MEDIA_TYPES[declaredType]
      ? await validateFileContent(tempPath, declaredType)
        && (!isHeifFilename(req.file.originalname) || await readsAsImage(tempPath))
      : await readsAsImage(tempPath);
    if (!contentMatches) {
      await fs.unlink(tempPath).catch(() => {});
      return res.status(400).json({ error: `File content does not match declared type: ${req.file.originalname}` });
    }
    const checked = {
      files: [{ originalname: req.file.originalname, path: tempPath, mimetype: declaredType }],
      publicUploadReservation: req.publicUploadReservation,
    };
    await validateUploadedFiles(checked, res, () => {});
    if (checked.files.length === 0) {
      await fs.unlink(tempPath).catch(() => {});
      return res.status(400).json({ error: `Invalid image file: ${req.file.originalname}` });
    }

    const event = await db('events').where({ id: req.params.id }).first();
    if (!event) {
      await fs.unlink(tempPath).catch(() => {});
      return res.status(404).json({ error: 'Event not found' });
    }

    // Optional category assignment, mirroring the admin upload route
    // (adminPhotos.js). Multipart form field `category_id`. If the
    // category looks up to a "collage" slug, the photo's `type` flips
    // accordingly so existing collage-aware UI paths still work.
    const rawCategoryId = req.body?.category_id;
    const parsedCategoryId = rawCategoryId ? parseInt(rawCategoryId, 10) : NaN;
    let categoryId = null;
    let photoType = 'individual';
    if (!Number.isNaN(parsedCategoryId)) {
      // Scope to categories owned by this event (event_id = event.id) or
      // marked global (is_global = true) — see migration
      // backend/migrations/legacy/004_add_categories_and_cms.js. An API
      // token inherits its owning admin's powers (no per-event scoping
      // in apiTokenAuth), so accepting any category_id would silently
      // mis-file uploads under a category belonging to a different event.
      // Same scope as GET /events/:id/categories lists.
      const category = await db('photo_categories')
        .where({ id: parsedCategoryId })
        .andWhere(categoryInEventScope(event.id))
        .first();
      if (!category) {
        // The staged file is on disk by now and the temp sweeper ignores v1_*
        // files, so an early exit without this leaks it for good
        // (Codex security audit 2026-09-30).
        await fs.unlink(tempPath).catch(() => {});
        return res.status(400).json({
          error: `Unknown or out-of-scope category_id ${parsedCategoryId}`,
        });
      }
      categoryId = category.id;
      if (category.slug === 'collage' || category.slug === 'collages') {
        photoType = 'collage';
      }
    }

    // Replacement (#745). The Lightroom plugin stores the picpeak photo id
    // on the catalogue photo, so the id rides along even after the editor
    // renames the render — which makes the id, not the filename, the
    // reliable key for putting a finished edit back over its proof.
    //
    // Scoped to this event on purpose: a token inherits its owner's powers
    // across every event they can see, so an id from another gallery would
    // otherwise overwrite a photo the caller never named in the URL.
    const rawReplacesId = req.body?.replaces_photo_id;
    if (rawReplacesId !== undefined && rawReplacesId !== null && rawReplacesId !== '') {
      const replacesId = parseInt(rawReplacesId, 10);
      if (Number.isNaN(replacesId)) {
        // Cleanup is in this route's catch block, so an early return has to
        // drop the multer temp file itself or it leaks.
        await fs.unlink(tempPath).catch(() => {});
        tempPath = null;
        return res.status(400).json({ error: 'replaces_photo_id must be an integer' });
      }
      const target = await db('photos')
        .where({ id: replacesId, event_id: event.id })
        .first();
      if (!target) {
        await fs.unlink(tempPath).catch(() => {});
        tempPath = null;
        return res.status(404).json({
          error: `No photo ${replacesId} in event ${event.id}`,
        });
      }
      // A video in a photo's place (or the reverse) changes what the row is,
      // not just its file; the plugin sends the id of whatever it uploaded.
      // isVideo is falsy, not false, for an image with no mime_type (a restored
      // legacy archive), so compare booleans.
      if (Boolean(isVideo(target)) !== videoUpload) {
        await fs.unlink(tempPath).catch(() => {});
        tempPath = null;
        return res.status(400).json({
          error: videoUpload ? 'A video can only replace a video' : 'An image can only replace an image',
        });
      }

      const result = await replacePhoto(target, tempPath, {
        originalFilename: req.file.originalname,
        mimeType: req.file.mimetype,
        event,
        uploadReservation: req.publicUploadReservation,
      });
        // replacePhoto unlinks the temp file on success. Unlink again anyway:
        // a FAILED replacement returns before doing so, and this route only
        // cleans up in its catch block, so the failure path would otherwise
        // strand the upload. Already-gone is not an error here.
      await fs.unlink(tempPath).catch(() => {});
      tempPath = null;
      if (!result.success) {
        return res.status(500).json({ error: `Replacement failed: ${result.error}` });
      }

      // Guests are served a cached ZIP of the whole gallery. Without this
      // they keep downloading the pre-edit photo indefinitely, which
      // defeats the point of putting the edit back. adminPhotos.js does the
      // same after its replacements.
      downloadZipService.invalidate(event.id);

      // event.id, not null: the dashboard feed excludes NULL-event rows for
      // scoped callers (GHSA-jhcf), so a system-level entry would vanish
      // from the audit trail of the photographer who owns the event.
      await logActivity('photo_replaced', {
        photoId: result.photo.id,
        originalFilename: req.file.originalname,
        previousFilename: result.previousFilename,
        eventName: event.event_name,
        via: 'v1_api',
      }, event.id, { type: 'admin', id: req.admin.id, name: req.admin.username });

      return res.status(200).json({
        replaced: true,
        photo: {
          id: result.photo.id,
          filename: result.photo.filename,
          original_filename: result.photo.original_filename,
          source_filename: result.photo.source_filename,
          previous_filename: result.previousFilename,
          size_bytes: result.photo.size_bytes == null ? null : Number(result.photo.size_bytes),
          width: result.photo.width,
          height: result.photo.height,
        },
      });
    }

    const ext = path.extname(req.file.originalname);
    const finalName = `${Date.now()}_${crypto.randomBytes(4).toString('hex')}${ext}`;
    // photo.path is stored relative to events/active so resolvePhotoStorageKey
    // can rebuild the full key on read. Same shape as adminPhotos uploads.
    const relPath = path.posix.join(event.slug, finalName);
    const finalKey = path.posix.join('events/active', relPath);

    const stat = fsSync.statSync(tempPath);

    // Read sharp metadata + generate thumbnail FROM the local temp file
    // before uploading the original through the storage backend. (Same
    // ordering as adminPhotos.js so sharp/ffmpeg always have a real fs path.)
    // A video skips all of it: its row is queued like an admin upload's, and
    // the background worker (photoProcessor.processPhoto) makes the poster
    // and reads the metadata.
    let width = null;
    let height = null;
    let thumbRel = null;
    if (!videoUpload) {
      try {
        const meta = await sharp(tempPath).metadata();
        // Oriented, not raw — see imageProcessor.orientedDimensions (#1185).
        ({ width, height } = require('../../services/imageProcessor').orientedDimensions(meta));
      } catch (error) {
        if (require('../../services/imageResourcePolicy').isResourceError(error)) throw error;
      }

      try {
        const processable = await withProcessableImage(tempPath, req.file.originalname);
        try {
          thumbRel = await generateThumbnail(processable.path, { outputBasename: path.basename(tempPath) });
        } finally {
          await processable.cleanup();
        }
      } catch (err) {
        logger.warn('v1 thumbnail generation failed', { err: err.message });
        if (require('../../services/imageResourcePolicy').isResourceError(err)) throw err;
      }
    }

    // Upload the original via the storage backend (local fs OR S3),
    // then drop the multer temp file.
    storage = getStorage();
    object = await uploadQuota.prepareObject(req.publicUploadReservation, finalKey, stat.size);
    await storage.putFromFile(finalKey, tempPath, { contentType: req.file.mimetype });
    promotionSettled = true;
    const promoted = await storage.stat(finalKey);
    if (!promoted || promoted.size !== stat.size) throw new Error('Size mismatch after upload');
    await fs.unlink(tempPath).catch(() => {});
    tempPath = null;

    const photoData = {
      event_id: event.id,
      filename: finalName,
      original_filename: req.file.originalname,
      // The camera-original name, kept separate so a later replace can
      // overwrite original_filename without losing the round-trip's match
      // key (migration 193, #745).
      source_filename: req.file.originalname,
      path: relPath,
      thumbnail_path: thumbRel,
      type: photoType,
      category_id: categoryId,
      size_bytes: stat.size,
      width,
      height,
      media_type: videoUpload ? 'video' : 'image',
      mime_type: req.file.mimetype,
      ...(videoUpload ? { processing_status: 'pending' } : {}),
      uploaded_at: new Date().toISOString()
    };
    const id = await uploadQuota.commitObject(object, 'photo', async conn => {
      const insertResult = await conn('photos').insert(photoData).returning('id');
      return insertResult[0]?.id || insertResult[0];
    });

    await logActivity('photo_uploaded', { via: 'api_v1', filename: finalName }, event.id, {
      type: 'admin', id: req.admin.id, name: req.admin.username
    });

    // Webhook (#327): one event per uploaded photo so receivers get a
    // 1:1 stream they can react to. A video's fires from the worker once it
    // is processed, as for an admin upload.
    if (!videoUpload) {
      try {
        const webhookService = require('../../services/webhookService');
        await webhookService.fire('photo.uploaded', {
          event: { id: event.id, slug: event.slug, event_name: event.event_name },
          photo: { id, filename: finalName, original_filename: req.file.originalname, size_bytes: stat.size, width, height },
        });
      } catch (e) { /* non-fatal */ }
    }

    res.status(201).json({
      id,
      filename: finalName,
      path: relPath,
      thumbnail_path: thumbRel,
      size_bytes: stat.size,
      category_id: categoryId,
      media_type: videoUpload ? 'video' : 'image'
    });
  } catch (error) {
    if (object) {
      try { await uploadQuota.failedObject(object, { storage, settled: promotionSettled }); }
      catch (cleanupError) {
        logger.warn('v1 object cleanup failed; charge retained', { objectId: object.id, error: cleanupError.message });
      }
    }
    logger.error('v1 POST /events/:id/photos failed', { error: error.message });
    if (tempPath) await fs.unlink(tempPath).catch(() => {});
    res.status(500).json({ error: 'Failed to upload photo' });
  }
}

// ──────────────────────────────────────────────────────────────────────────
// GET /events/:id/share-link — full URL for sending to guests
// ──────────────────────────────────────────────────────────────────────────

/**
 * @openapi
 * /events/{id}/share-link:
 *   get:
 *     tags: [Events]
 *     summary: Get the absolute share URL for an event
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema: { type: integer }
 *     responses:
 *       200:
 *         description: Share URL
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 slug: { type: string }
 *                 share_token: { type: string }
 *                 share_url: { type: string, format: uri }
 *       404: { description: Not found }
 */
router.get('/events/:id/share-link', apiTokenAuth, requireApiScope('read'), requirePermission('events.view'), requireEventOwnership, async (req, res) => {
  try {
    const event = await db('events').where({ id: req.params.id }).first();
    if (!event) return res.status(404).json({ error: 'Event not found' });
    const { shareUrl } = await buildShareLinkVariants({ slug: event.slug, shareToken: event.share_token });
    res.json({ slug: event.slug, share_token: event.share_token, share_url: shareUrl });
  } catch (error) {
    logger.error('v1 GET /events/:id/share-link failed', { error: error.message });
    res.status(500).json({ error: 'Failed to build share link' });
  }
});

/**
 * @openapi
 * /events/{id}/photos:
 *   get:
 *     summary: List an event's photos with their proofing marks
 *     description: >
 *       Feeds the Lightroom round-trip (#745): the plugin fetches the photos a
 *       client (or the photographer) marked while proofing, matches them to
 *       local RAW files by `source_filename`, and applies the stars and colour
 *       labels in the catalogue. Also usable for any automation that needs to
 *       know what was picked.
 *     tags: [Photos]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema: { type: integer }
 *       - in: query
 *         name: page
 *         schema: { type: integer, minimum: 1, default: 1 }
 *       - in: query
 *         name: limit
 *         schema: { type: integer, minimum: 1, maximum: 100, default: 50 }
 *       - in: query
 *         name: marked_only
 *         schema: { type: boolean }
 *         description: Only photos carrying a star rating or colour label from `mark_source`.
 *       - in: query
 *         name: mark_source
 *         schema: { type: string, enum: [client, mine, either], default: either }
 *         description: >
 *           Whose marks `marked_only` and the merged `label`/`rating` fields
 *           reflect. `mine` is the calling token owner's own triage.
 *       - in: query
 *         name: color_labels
 *         schema: { type: string }
 *         description: Comma-separated client colours, e.g. `green,yellow`.
 *       - in: query
 *         name: my_color_labels
 *         schema: { type: string }
 *         description: Comma-separated colours from the token owner's own marks.
 *       - in: query
 *         name: min_rating
 *         schema: { type: number, minimum: 0, maximum: 5 }
 *       - in: query
 *         name: my_min_rating
 *         schema: { type: integer, minimum: 1, maximum: 5 }
 *       - in: query
 *         name: logic
 *         schema: { type: string, enum: [AND, OR], default: AND }
 *     responses:
 *       200:
 *         description: Photos with feedback
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 photos:
 *                   type: array
 *                   items:
 *                     type: object
 *                     properties:
 *                       id: { type: integer }
 *                       filename: { type: string }
 *                       original_filename: { type: string, nullable: true }
 *                       source_filename:
 *                         type: string
 *                         nullable: true
 *                         description: Camera-original name, preserved across replaces. Match on this.
 *                       average_rating: { type: number }
 *                       feedback_count: { type: integer }
 *                       like_count: { type: integer }
 *                       favorite_count: { type: integer }
 *                       comment_count: { type: integer }
 *                       color_labels:
 *                         type: object
 *                         description: >
 *                           Per-colour tallies across guests, keyed by colour —
 *                           for example a green count of 2 and a red count of 1.
 *                           Braces are spelled out here on purpose: an inline
 *                           JSON example in an unquoted YAML scalar parses as a
 *                           flow mapping and swagger-jsdoc drops the whole route.
 *                       dominant_color_label: { type: string, nullable: true }
 *                       my_rating: { type: integer, nullable: true }
 *                       my_color_label: { type: string, nullable: true }
 *                       color_label:
 *                         type: string
 *                         nullable: true
 *                         description: Merged colour for `mark_source`. What a client should apply.
 *                       rating:
 *                         type: integer
 *                         nullable: true
 *                         description: Merged 0-5 rating for `mark_source`.
 *                 pagination:
 *                   type: object
 *                   properties:
 *                     page: { type: integer }
 *                     limit: { type: integer }
 *                     total: { type: integer }
 *                     filtered: { type: integer }
 *                     pages: { type: integer }
 *       403: { description: Token lacks scope or permission }
 *       404: { description: Event not found }
 */
router.get(
  '/events/:id/photos',
  apiTokenAuth,
  requireApiScope('read'),
  requirePermission('photos.view'),
  requireEventOwnership,
  [
    query('page').optional().isInt({ min: 1 }).toInt(),
    query('limit').optional().isInt({ min: 1, max: 100 }).toInt(),
    query('marked_only').optional().isBoolean(),
    query('mark_source').optional().isIn(['client', 'mine', 'either']),
    query('color_labels').optional().isString(),
    query('my_color_labels').optional().isString(),
    query('min_rating').optional().isFloat({ min: 0, max: 5 }).toFloat(),
    query('my_min_rating').optional().isInt({ min: 1, max: 5 }).toInt(),
    query('logic').optional().isIn(['AND', 'OR'])
  ],
  async (req, res) => {
    try {
      const errors = validationResult(req);
      if (!errors.isEmpty()) {
        return res.status(400).json({ errors: safeValidationErrors(errors) });
      }

      const eventId = parseInt(req.params.id, 10);
      const event = await db('events').where({ id: eventId }).first();
      if (!event) return res.status(404).json({ error: 'Event not found' });

      const page = req.query.page || 1;
      const limit = req.query.limit || 50;
      const markSource = req.query.mark_source || 'either';

      const filters = {
        min_rating: req.query.min_rating,
        my_min_rating: req.query.my_min_rating,
        color_labels: req.query.color_labels,
        my_color_labels: req.query.my_color_labels,
        marked_only: req.query.marked_only,
        mark_source: markSource,
        // The token's owning admin. `my_*` filters and marks are per-admin
        // (migration 183 is unique on photo_id + admin_id), so a second
        // admin's triage is deliberately invisible here.
        admin_id: req.admin.id,
        logic: req.query.logic || 'AND'
      };

      // Two-step on purpose: PhotoFilterBuilder knows how to FILTER on marks
      // but its select list carries none of them, while
      // photoExportService.getPhotosWithFeedback knows how to ENRICH but does
      // not filter. Filter to a page of ids first, then enrich just those —
      // which also keeps the per-colour tally query bounded by page size.
      const filterBuilder = new PhotoFilterBuilder(
        db('photos').select('photos.id'),
        eventId
      );
      filterBuilder
        .applyFilters(filters)
        .applySorting('filename', 'asc')
        .applyPagination(page, limit);

      const [idRows, countResult, summary] = await Promise.all([
        filterBuilder.getQuery(),
        PhotoFilterBuilder.buildCountQuery(db, eventId, filters),
        PhotoFilterBuilder.getSummary(db, eventId)
      ]);

      const pageIds = idRows.map(r => r.id);
      const photos = pageIds.length
        ? await photoExportService.getPhotosWithFeedback(eventId, pageIds, req.admin.id)
        : [];

      const filtered = parseInt(countResult[0]?.count, 10) || 0;

      res.json({
        photos: photos.map(photo => {
          const merged = mergeMarks(photo, markSource);
          return {
            id: photo.id,
            filename: photo.filename,
            original_filename: photo.original_filename || null,
            // What the round-trip matches on. Null only for rows predating
            // migration 193 that had no original_filename either.
            // filename is the last fallback on purpose: fileWatcher and
            // external-media ingest never set original_filename, so for NAS
            // and auto-import galleries the camera name lives only there.
            source_filename: photo.source_filename || photo.original_filename || photo.filename || null,
            category: photo.category_name || null,
            average_rating: photo.average_rating ? parseFloat(photo.average_rating) : 0,
            feedback_count: photo.feedback_count || 0,
            like_count: photo.like_count || 0,
            favorite_count: photo.favorite_count || 0,
            comment_count: photo.comment_count || 0,
            color_labels: photo.color_labels || {},
            dominant_color_label: photo.dominant_color_label || null,
            my_rating: photo.my_rating ?? null,
            my_color_label: photo.my_color_label || null,
            color_label: merged.color_label,
            rating: merged.rating,
            width: photo.width || null,
            height: photo.height || null,
            uploaded_at: photo.uploaded_at || null
          };
        }),
        pagination: {
          page,
          limit,
          total: summary.total,
          filtered,
          pages: Math.ceil(filtered / limit) || 0
        }
      });
    } catch (error) {
      logger.error('v1 GET /events/:id/photos failed', { error: error.message });
      res.status(500).json({ error: 'Failed to list photos' });
    }
  }
);

module.exports = router;
