/**
 * The photo editor's admin API (issue 2619).
 *
 *   GET  /:eventId/photos/:photoId/edit        the photo's edit and the size of its upright original
 *   GET  /:eventId/photos/:photoId/edit/base   the unedited photo at 1920 px, the editor's canvas
 *   PUT  /:eventId/photos/:photoId/edit        save an edit ({ params }), or reset it ({ params: null })
 *   POST /:eventId/photos/:photoId/edit/duplicate  save an edit onto a new copy of the photo ({ params }); the photo stays as it is
 *   POST /:eventId/photos/edit/batch           copy settings to photos ({ photo_ids, params, parts: tone, geometry, filter })
 *   POST /:eventId/photos/edit/retry           try failed renders again now ({ photo_ids })
 *   POST /:eventId/photos/edit/develop         develop RAW photos with the default look ({ photo_ids } or { all: true })
 *   GET  /:eventId/photos/:photoId/edit/develop  a RAW photo's 16-bit linear develop preview, the editor's canvas for it
 *
 * Behind the photoEditor feature flag and photos.edit, for the galleries the
 * admin may reach (requireEventOwnership, as the focal point and poster
 * routes). The params are validated strictly here (photoEditMath): nothing a
 * client sends reaches the renderer unchecked. Saving is cheap: the render,
 * the renditions and the gallery ZIP follow in the background
 * (photoEdits.js), one save after another per photo, the last one winning.
 */

const express = require('express');
const { db, logActivity } = require('../database/db');
const { adminAuth } = require('../middleware/auth');
const { requirePermission } = require('../middleware/permissions');
const { requireEventOwnership } = require('../middleware/ownership');
const { requireFeatureFlag } = require('../middleware/requireFeatureFlag');
const { livePhotos } = require('../utils/photoVisibility');
const { parsePositiveInt32 } = require('../utils/parsers');
const { errorResponse } = require('../utils/routeHelpers');
const { answerVanished } = require('../utils/streamResponse');
const math = require('../utils/photoEditMath');
const photoEdits = require('../services/photoEdits');
const filters = require('../services/photoEditFilters');

const router = express.Router();

// The most photos one batch copy takes; a gallery larger than this is copied in parts.
const MAX_BATCH = math.LIMITS.batch;
const BASE_SIZES = math.LIMITS.baseSizes;

const gate = [adminAuth, requireFeatureFlag('photoEditor'), requirePermission('photos.edit'), requireEventOwnership];
const actor = (req) => ({ type: 'admin', id: req.admin.id, name: req.admin.username });

const { isVideoRow } = photoEdits;

/**
 * The photo ids a request lists, without repeats; null (and 400 sent) when
 * it does not list 1 to MAX_BATCH ids. `orAll`: the route also takes
 * `all: true`, which the message then names.
 */
function listedPhotoIds(req, res, { orAll = false } = {}) {
  const raw = req.body?.photo_ids;
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > MAX_BATCH) {
    res.status(400).json({ error: `photo_ids must list 1 to ${MAX_BATCH} photos${orAll ? ', or all must be true' : ''}` });
    return null;
  }
  const ids = [...new Set(raw.map((id) => parsePositiveInt32(id)))];
  if (ids.some((id) => !id)) {
    res.status(400).json({ error: 'photo_ids must be photo ids' });
    return null;
  }
  return ids;
}

/** Why this photo cannot be edited now, as [status, message], or null. */
function refusal(photo, event) {
  if (event.is_archived === true || event.is_archived === 1) return [409, 'An archived gallery cannot be edited'];
  if (isVideoRow(photo)) return [400, 'Videos cannot be edited'];
  if (photo.processing_status === 'pending' || photo.processing_status === 'processing') {
    return [409, 'The photo is still being processed'];
  }
  if (photo.processing_status === 'failed') return [409, 'The photo could not be processed'];
  return null;
}

/** The photo of this gallery named in the URL, or null once answered. */
async function loadPhoto(req, res) {
  const eventId = parsePositiveInt32(req.params.eventId);
  const photoId = parsePositiveInt32(req.params.photoId);
  const photo = eventId && photoId
    ? await livePhotos(db).where({ id: photoId, event_id: eventId }).first()
    : null;
  if (!photo) {
    res.status(404).json({ error: 'Photo not found' });
    return null;
  }
  const event = await db('events').where({ id: eventId }).first('id', 'is_archived');
  return { photo, event };
}

/**
 * Cache headers for the editor's base images, revalidated by the original's
 * source tag. True when the browser's copy is current and 304 went out.
 */
function answeredFromCache(req, res, photo, variant = '') {
  const etag = `"${photoEdits.sourceTag(photo)}${variant}"`;
  res.set({ ETag: etag, 'Cache-Control': 'private, no-cache', 'X-Content-Type-Options': 'nosniff' });
  if (req.headers['if-none-match'] !== etag) return false;
  res.status(304).end();
  return true;
}

/** What the editor needs to open a photo. */
async function editPayload(photo) {
  const rawDevelop = require('../services/rawDevelop');
  return {
    // A RAW the server can develop: the editor works on its 16-bit develop
    // preview with the RAW look, and noise reduction applies.
    raw: rawDevelop.isRawPhoto(photo) && await rawDevelop.isAvailable() && await rawDevelop.isRawSource(photo),
    // Names the original's bytes: the base and develop URLs carry it, so a
    // replaced or rewritten original is never shown from the browser cache.
    source_version: photoEdits.sourceTag(photo),
    params: photoEdits.paramsOf(photo),
    // The upright original: crops and focal points are fractions of it.
    width: photo.width || null,
    height: photo.height || null,
    // The picture the render retouches and a spot's budget there, so the
    // editor refuses a stroke the save would (photoEditLocal.spotWorkspace).
    retouch: photoEdits.retouchFrame(photo),
  };
}

// Progress is read from the photo listing (edit_rev, edit_applied_rev,
// edit_failed), which the event page polls; this only asks again for failed
// renders.
router.post('/:eventId/photos/edit/retry', ...gate, async (req, res) => {
  try {
    const eventId = parsePositiveInt32(req.params.eventId);
    if (!eventId) return res.status(404).json({ error: 'Event not found' });
    const ids = listedPhotoIds(req, res);
    if (!ids) return;
    res.json({ retried: await photoEdits.retry(eventId, ids) });
  } catch (error) {
    errorResponse(res, error, 500, 'Failed to retry the edits');
  }
});

router.post('/:eventId/photos/edit/batch', ...gate, async (req, res) => {
  try {
    const eventId = parsePositiveInt32(req.params.eventId);
    const event = eventId ? await db('events').where({ id: eventId }).first('id', 'is_archived') : null;
    if (!event) return res.status(404).json({ error: 'Event not found' });
    if (event.is_archived === true || event.is_archived === 1) {
      return res.status(409).json({ error: 'An archived gallery cannot be edited' });
    }
    const { params: rawParams, parts: rawParts } = req.body || {};
    const ids = listedPhotoIds(req, res);
    if (!ids) return;
    const parts = Array.isArray(rawParts) ? [...new Set(rawParts)] : ['tone', 'geometry'];
    if (!parts.length || parts.some((part) => !math.PARTS.includes(part))) {
      return res.status(400).json({ error: `parts must name ${math.PARTS.join(', ')}` });
    }
    const { params, error } = math.validateEditParams(rawParams);
    if (error) return res.status(400).json({ error });
    const filterRefused = await filters.filterRefusal(params);
    if (filterRefused) return res.status(400).json({ error: filterRefused });

    // A photo deleted since it was chosen (or not of this gallery) is named
    // and left out: the others of the request are copied all the same.
    const photos = await livePhotos(db).where({ event_id: eventId }).whereIn('id', ids);
    const found = new Set(photos.map((photo) => Number(photo.id)));
    const missing = ids.filter((id) => !found.has(id));
    const changes = [];
    const skipped = [];
    // A photo the copy does not fit (a spot over the retouch budget there,
    // or past a cap after a save landed meanwhile) is left as it is: named
    // in `skipped`, with why.
    const refused = new Map();
    for (const photo of photos) {
      if (refusal(photo, event)) {
        skipped.push(photo.id);
        continue;
      }
      // The copied parts over what the photo has; re-validated as a whole.
      // Checked here against the row as read; written over the row as it is
      // when the save's transaction reaches it, so a save landing meanwhile
      // keeps the parts this copy does not touch.
      const mergeOver = (row) => math.validateEditParams(math.mergeParts(photoEdits.paramsOf(row), params, parts));
      const merged = mergeOver(photo);
      if (merged.error) return res.status(400).json({ error: merged.error });
      const tooLarge = photoEdits.retouchRefusal(photo, merged.params);
      if (tooLarge) {
        refused.set(photo.id, tooLarge.error);
        continue;
      }
      changes.push({ photo, params: merged.params, merge: mergeOver });
    }
    const revisions = changes.length ? await photoEdits.saveEdits(changes, { refused }) : {};
    const queued = Object.keys(revisions).length;
    const reasons = Object.fromEntries(refused);
    skipped.push(...refused.keys());
    await logActivity('photo_edits_copied', { count: queued, parts }, eventId, actor(req));
    res.json({ queued, skipped, missing, revisions, ...(refused.size ? { reasons } : {}) });
  } catch (error) {
    errorResponse(res, error, 500, 'Failed to copy the edit');
  }
});

router.post('/:eventId/photos/edit/develop', ...gate, async (req, res) => {
  try {
    const eventId = parsePositiveInt32(req.params.eventId);
    const event = eventId ? await db('events').where({ id: eventId }).first('id', 'is_archived') : null;
    if (!event) return res.status(404).json({ error: 'Event not found' });
    if (event.is_archived === true || event.is_archived === 1) {
      return res.status(409).json({ error: 'An archived gallery cannot be edited' });
    }
    if (!(await require('../services/rawDevelop').isAvailable())) {
      return res.status(409).json({ error: 'RAW development needs LibRaw (dcraw_emu) on the server', code: 'RAW_DEVELOP_UNAVAILABLE' });
    }
    const { all, count_only: countOnly } = req.body || {};
    if (countOnly !== undefined && typeof countOnly !== 'boolean') return res.status(400).json({ error: 'count_only must be true or false' });
    let query = livePhotos(db).where({ event_id: eventId });
    if (all !== true) {
      const ids = listedPhotoIds(req, res, { orAll: true });
      if (!ids) return;
      query = query.whereIn('id', ids);
    }
    const photos = (await query).filter((photo) => !refusal(photo, event));
    // What a develop would take, for the question before it is run.
    if (countOnly) return res.json({ count: (await photoEdits.undevelopedRaws(photos)).length });
    const queued = await photoEdits.queueDefaultDevelop(photos);
    await logActivity('photo_raws_developed', { count: queued.length }, eventId, actor(req));
    res.json({ queued: queued.length, photo_ids: queued });
  } catch (error) {
    errorResponse(res, error, 500, 'Failed to develop the RAW photos');
  }
});

router.get('/:eventId/photos/:photoId/edit', ...gate, async (req, res) => {
  try {
    const loaded = await loadPhoto(req, res);
    if (!loaded) return;
    if (isVideoRow(loaded.photo)) return res.status(400).json({ error: 'Videos cannot be edited' });
    res.json(await editPayload(loaded.photo));
  } catch (error) {
    errorResponse(res, error, 500, 'Failed to read the edit');
  }
});

router.get('/:eventId/photos/:photoId/edit/base', ...gate, async (req, res) => {
  try {
    const loaded = await loadPhoto(req, res);
    if (!loaded) return;
    if (isVideoRow(loaded.photo)) return res.status(400).json({ error: 'Videos cannot be edited' });
    // One of the fixed sizes, the first unless asked: nothing in between is ever rendered.
    const [standard] = BASE_SIZES;
    const longEdge = req.query.size === undefined ? standard : BASE_SIZES.find((size) => String(size) === req.query.size);
    if (!longEdge) return res.status(400).json({ error: `size must be one of ${BASE_SIZES.join(', ')}` });
    if (answeredFromCache(req, res, loaded.photo, longEdge === standard ? '' : `-${longEdge}`)) return;
    const jpeg = await photoEdits.originalPreviewJpeg(loaded.photo, { longEdge, interactive: true });
    res.set({ 'Content-Type': 'image/jpeg', 'Content-Length': jpeg.length });
    res.end(jpeg);
  } catch (error) {
    if (answerVanished(res, error, 'Photo file not found')) return;
    if (error.status === 503) return res.status(503).set('Retry-After', '5').json({ error: 'Image processing is busy; try again shortly' });
    errorResponse(res, error, 500, 'Failed to load the photo for editing');
  }
});

router.get('/:eventId/photos/:photoId/edit/develop', ...gate, async (req, res) => {
  try {
    const loaded = await loadPhoto(req, res);
    if (!loaded) return;
    const rawDevelop = require('../services/rawDevelop');
    if (!rawDevelop.isRawPhoto(loaded.photo) || !(await rawDevelop.isAvailable()) || !(await rawDevelop.isRawSource(loaded.photo))) {
      return res.status(404).json({ error: 'This photo has no RAW develop' });
    }
    if (answeredFromCache(req, res, loaded.photo)) return;
    const body = await rawDevelop.developPreview(loaded.photo, photoEdits.withOriginal);
    res.set({ 'Content-Type': 'application/octet-stream', 'Content-Length': body.length });
    res.end(body);
  } catch (error) {
    if (answerVanished(res, error, 'Photo file not found')) return;
    if (error.status === 503) return res.status(503).set('Retry-After', '5').json({ error: 'RAW processing is busy; try again shortly' });
    errorResponse(res, error, 500, 'Failed to develop the RAW photo');
  }
});

router.put('/:eventId/photos/:photoId/edit', ...gate, async (req, res) => {
  try {
    const loaded = await loadPhoto(req, res);
    if (!loaded) return;
    const { photo, event } = loaded;
    const denied = refusal(photo, event);
    if (denied) return res.status(denied[0]).json({ error: denied[1] });
    const raw = req.body?.params;
    if (raw === undefined) return res.status(400).json({ error: 'params is required (null resets the edit)' });
    let params = null;
    if (raw !== null) {
      const result = math.validateEditParams(raw);
      if (result.error) return res.status(400).json({ error: result.error });
      params = result.params;
      const filterRefused = await filters.filterRefusal(params);
      if (filterRefused) return res.status(400).json({ error: filterRefused });
      const tooLarge = photoEdits.retouchRefusal(photo, params);
      if (tooLarge) return res.status(400).json(tooLarge);
    }
    await photoEdits.saveEdits([{ photo, params }]);
    const saved = await livePhotos(db).where({ id: photo.id }).first();
    await logActivity('photo_edited', {
      photo_id: photo.id, reset: !photoEdits.paramsOf(saved),
    }, photo.event_id, actor(req));
    res.json(await editPayload(saved));
  } catch (error) {
    errorResponse(res, error, 500, 'Failed to save the edit');
  }
});

// Save as duplicate: the copy is processed like an upload, then its edit is
// applied (photoEditDuplicate.js). Refused like a save, and at the photo
// cap or without disk room.
router.post('/:eventId/photos/:photoId/edit/duplicate', ...gate, async (req, res) => {
  try {
    const loaded = await loadPhoto(req, res);
    if (!loaded) return;
    const { photo, event } = loaded;
    const denied = refusal(photo, event);
    if (denied) return res.status(denied[0]).json({ error: denied[1] });
    const result = math.validateEditParams(req.body?.params);
    if (result.error) return res.status(400).json({ error: result.error });
    // Stored as every writer stores an edit (photoEditRows.storedEditParams):
    // a RAW's copy is developed from its sensor data.
    const params = photoEdits.storedEditParams(photo, result.params);
    if (!params) return res.status(400).json({ error: 'There is no edit to save as a duplicate' });
    const filterRefused = await filters.filterRefusal(params);
    if (filterRefused) return res.status(400).json({ error: filterRefused });
    const tooLarge = photoEdits.retouchRefusal(photo, params);
    if (tooLarge) return res.status(400).json(tooLarge);
    const copy = await photoEdits.duplicatePhoto(photo, params, { adminId: req.admin.id });
    await logActivity('photo_edit_duplicated', { photo_id: photo.id, duplicate_id: copy.id }, photo.event_id, actor(req));
    res.status(201).json({ id: copy.id, filename: copy.filename, original_filename: copy.original_filename });
  } catch (error) {
    if (error.status === 409 || error.status === 507) return res.status(error.status).json({ error: error.message, code: error.code });
    if (answerVanished(res, error, 'Photo file not found')) return;
    errorResponse(res, error, 500, 'Failed to save the duplicate');
  }
});

module.exports = router;
