const express = require('express');
const rateLimit = require('express-rate-limit');
const { rateLimitKey } = require('../../utils/rateLimitKey');
const { db, logActivity } = require('../../database/db');
const { livePhotos, seesWholeSource, viewerOf } = require('../../utils/photoVisibility');
const router = express.Router();

// A photoId that is not a plausible row id is refused here (issue 2078);
// PostgreSQL answers a non-numeric or int4-overflowing id with a 500.
router.param('photoId', (req, res, next, value) => {
  if (parsePositiveInt32(value) === null) {
    return res.status(400).json({ error: 'Invalid photo ID' });
  }
  next();
});
const { verifyGalleryAccess, denySlideshowToken } = require('../../middleware/gallery');
const { resolveGuest, scopeGuestToFeedback, viewGuestId, settleLoggedGuest } = require('../../middleware/guestAuth');
const { noStoreCache } = require('../../middleware/noStoreCache');
const { generateGuestIdentifier } = require('../../middleware/feedbackRateLimit');
const { errorResponse } = require('../../utils/routeHelpers');
const { guestBlockedByReveal } = require('../../utils/revealMode');
const { parseBooleanInput, parsePositiveInt32 } = require('../../utils/parsers');
const downloadZipService = require('../../services/downloadZipService');
const { galleryActor } = require('../../services/downloadQuota');
const GALLERY_OPENED_DEBOUNCE_MS = 6 * 60 * 60 * 1000;
const galleryOpenedNotifiedAt = new Map();
function notifyGalleryOpened(event, req) {
  // Customer-PORTAL opens already log `customer_event_access` on the
  // access-token mint — a second `gallery_opened` per portal click would
  // double-notify. Keyed on the portal provenance (req.viaCustomer), NOT
  // on accessLevel: PIN-client logins are 'client' without any other
  // open signal and must keep notifying (codex review of #849, final
  // round — the previous check had this inverted).
  if (req && req.viaCustomer) return;
  const now = Date.now();
  const last = galleryOpenedNotifiedAt.get(event.id) || 0;
  if (now - last < GALLERY_OPENED_DEBOUNCE_MS) return;
  galleryOpenedNotifiedAt.set(event.id, now);
  // Fire-and-forget — logActivity swallows its own errors.
  logActivity('gallery_opened', {}, event.id, galleryActor(req));
}

router.get('/:slug/photos', verifyGalleryAccess, resolveGuest, scopeGuestToFeedback, noStoreCache, async (req, res) => {
  try {
    const guestIdentifier = await generateGuestIdentifier(req);
    const payload = await require('../../services/galleryQueryService').getGalleryPhotos({
      event: req.event, slug: req.params.slug, query: req.query,
      identity: { guestId: req.guest?.id, guestIdentifier },
      accessLevel: req.accessLevel, viaCustomer: req.viaCustomer, adminPreview: req.isAdminPreview,
      fullView: req.galleryFullView === true,
      hiddenForGuest: guestBlockedByReveal(req),
    });
    // Log view — but NOT for the Live Slideshow kiosk. A running projector
    // refetches this list on every new-upload poll, which would massively
    // inflate total_views / unique_visitors. The slideshow is explicitly
    // excluded from real visitor analytics (migration 138 design).
    // Admin preview (#868) is excluded from guest analytics + the "gallery
    // opened" bell — it's the photographer looking at their own gallery.
    if (req.accessLevel !== 'slideshow' && !req.isAdminPreview && !(Number(req.query.page) > 1)) {
      // Under the guest's id only while the gallery asks guests who they are
      // before downloading (issue 2503); anonymous otherwise, as before.
      const guestId = await viewGuestId(req);
      await db('access_logs').insert({
        event_id: req.event.id,
        ip_address: req.ip,
        user_agent: req.headers['user-agent'],
        action: 'view',
        ...(guestId ? { guest_id: guestId } : {}),
      });
      // A removal that completed since the guest was resolved has missed
      // this row; check the guest once more (settleLoggedGuest).
      if (guestId) await settleLoggedGuest(guestId, req.event.id);
      notifyGalleryOpened(req.event, req);
    }
    
    if (parseBooleanInput(req.event.is_priced, false) && Array.isArray(payload?.photos) && payload.photos.length > 0) {
      const { optionalCustomerAccountId } = require('../../middleware/customerAuth');
      const { customerPurchasedPhotoIds } = require('../../modules/photoSales/purchaseAccess');
      const customerAccountId = await optionalCustomerAccountId(req);
      const ownedIds = customerAccountId
        ? await customerPurchasedPhotoIds(req.event.id, customerAccountId, req.event)
        : new Set();
      payload.photos = payload.photos.map((photo) => ({
        ...photo,
        is_purchased: ownedIds.has(Number(photo.id)),
      }));
    }

    res.json(payload);
  } catch (error) { errorResponse(res, error, 500, 'Failed to fetch photos'); }
});

/**
 * Live refresh (issue 1733, C5): the number of photos in this viewer's list
 * and the highest id among them, so an open gallery can tell that photos
 * arrived without refetching the list. Same middleware and the same query as
 * the list (galleryListQuery), so a hidden, held or still-processing photo
 * never moves the numbers. Also answers while media this viewer will see is
 * still processing (issue 2263), so the gallery can pick it up once it lands;
 * `processing` says whether that is still the case. 404 while the gallery has
 * the option off and nothing is processing. Not logged as a view: it is a
 * poll, not a visit.
 */
router.get('/:slug/photos/state', verifyGalleryAccess, resolveGuest, scopeGuestToFeedback, noStoreCache, async (req, res) => {
  try {
    const galleryQueryService = require('../../services/galleryQueryService');
    const hiddenForGuest = guestBlockedByReveal(req);
    const processing = await galleryQueryService.hasMediaProcessing({
      event: req.event, accessLevel: req.accessLevel, hiddenForGuest, fullView: req.galleryFullView === true,
    });
    if (!processing && !parseBooleanInput(req.event.live_refresh, false)) {
      return res.status(404).json({ error: 'Live refresh is not enabled for this gallery' });
    }
    const guestIdentifier = await generateGuestIdentifier(req);
    res.json(await galleryQueryService.getGalleryPhotoState({
      event: req.event, query: req.query,
      identity: { guestId: req.guest?.id, guestIdentifier },
      accessLevel: req.accessLevel, hiddenForGuest, processing, fullView: req.galleryFullView === true,
    }));
  } catch (error) { errorResponse(res, error, 500, 'Failed to fetch photo state'); }
});

/**
 * People in this gallery (#1074).
 *
 * Returns [] rather than 403 whenever the feature is unavailable — a guest
 * must not be able to tell "this gallery has no people" from "this gallery
 * has the feature switched off". Same reasoning as reveal mode returning an
 * empty photo set rather than an error.
 *
 * Counts and cover faces are computed against the caller's own visibility
 * scope inside facePeopleService; nothing here reads face_count_total.
 */
// no-store for the same reason as /photos: the people list and its scan
// progress are scoped to what THIS viewer may see.
// Not for the Live Slideshow kiosk: a show pinned to one category must not
// learn about the people in the others.
router.get('/:slug/people', verifyGalleryAccess, denySlideshowToken, resolveGuest, noStoreCache, async (req, res) => {
  try {
    const isClient = req.accessLevel === 'client';
    const { isEnabledForEvent, areFacesVisibleToGuests, getThresholds } =
      require('../../services/faceSettings');

    if (!(await isEnabledForEvent(req.event))) {
      return res.json({ people: [] });
    }
    if (!isClient && !areFacesVisibleToGuests(req.event)) {
      return res.json({ people: [] });
    }
    // While a gallery is hidden behind reveal mode (#838), a plain guest sees
    // no photos — so they see no people either.
    if (guestBlockedByReveal(req)) {
      return res.json({ people: [] });
    }

    const { listPeople, getScanStatus } = require('../../services/facePeopleService');
    const thresholds = await getThresholds();

    // A full-link session counts the photos outside the selection too (issue
    // 2356), as its photo list does.
    const fullView = seesWholeSource(viewerOf(req));
    const people = await listPeople(req.event.id, {
      isClient,
      forAdmin: false,
      fullView,
      minClusterSize: thresholds.face_min_cluster_size,
    });

    // Drives the "Finding people… 240/1200" progress line during a backfill.
    // Scoped to what this viewer may see — an unscoped total would leak the
    // number of hidden photos through the progress bar.
    const status = await getScanStatus(req.event.id, { isClient, forAdmin: false, fullView });

    res.json({
      people,
      scan: {
        in_progress: status.in_progress,
        scanned: status.scanned,
        total: status.total,
      },
    });
  } catch (error) {
    errorResponse(res, error, 500, 'Failed to fetch people');
  }
});

/**
 * Find my photos with a selfie (issue 2355).
 *
 * Off unless the event opted in and the people feature is on for this viewer
 * (faceSettings.isSelfieSearchEnabled); then 404, like every face surface
 * that is switched off, and before the upload is read or the rate budget is
 * spent. The guest must tick the consent box, and the server checks it: a
 * face signature is biometric data, and the request is where it is made.
 *
 * The selfie is held in memory only (multer memoryStorage), never written to
 * disk, the database or a log, and gone when the request ends. The answer is
 * the matching photo ids, which the gallery applies as a filter.
 */
const selfieLimiter = rateLimit({
  windowMs: 10 * 60 * 1000,
  max: 5,
  keyGenerator: rateLimitKey,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many selfie searches. Please try again in a few minutes.', code: 'SELFIE_SEARCH_RATE_LIMITED' },
});
const SELFIE_MAX_BYTES = 15 * 1024 * 1024;

async function requireSelfieSearch(req, res, next) {
  try {
    const { isSelfieSearchEnabled } = require('../../services/faceSettings');
    const allowed = !guestBlockedByReveal(req)
      && await isSelfieSearchEnabled(req.event, { isClient: req.accessLevel === 'client' });
    if (!allowed) return res.status(404).json({ error: 'Selfie search is not available for this gallery' });
    next();
  } catch (error) { errorResponse(res, error, 500, 'Selfie search failed'); }
}

function readSelfie(req, res, next) {
  const multer = require('multer');
  const upload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: SELFIE_MAX_BYTES, files: 1, fields: 4 },
  }).single('selfie');
  upload(req, res, (err) => {
    if (!err) return next();
    const tooLarge = err.code === 'LIMIT_FILE_SIZE';
    return res.status(tooLarge ? 413 : 400).json({
      error: tooLarge ? 'The selfie may be at most 15 MB' : 'The upload could not be read',
      code: tooLarge ? 'SELFIE_TOO_LARGE' : 'SELFIE_INVALID',
    });
  });
}

router.post('/:slug/face-search', verifyGalleryAccess, denySlideshowToken, noStoreCache, requireSelfieSearch,
  selfieLimiter, readSelfie, async (req, res) => {
    if (!parseBooleanInput(req.body?.consent, false)) {
      return res.status(400).json({ error: 'Consent is required to search with a selfie', code: 'SELFIE_CONSENT_REQUIRED' });
    }
    if (!req.file?.buffer?.length) {
      return res.status(400).json({ error: 'No selfie was uploaded', code: 'SELFIE_INVALID' });
    }
    const { findPhotosBySelfie, SelfieImageError } = require('../../services/faceSearch');
    const { SidecarUnavailableError } = require('../../services/faceClient');
    try {
      const result = await findPhotosBySelfie({
        event: req.event, accessLevel: req.accessLevel, imageBuffer: req.file.buffer,
      });
      if (!result.faceFound) {
        return res.status(422).json({ error: 'No face was found in the selfie', code: 'SELFIE_NO_FACE' });
      }
      res.json({ photo_ids: result.photoIds });
    } catch (error) {
      if (error instanceof SelfieImageError || error?.name === 'SidecarRejectedError') {
        return res.status(400).json({ error: 'The selfie could not be read', code: 'SELFIE_INVALID' });
      }
      const { isResourceError, isTransient } = require('../../services/imageResourcePolicy');
      if (error instanceof SidecarUnavailableError || isTransient(error)) {
        return res.status(503).json({ error: 'Selfie search is unavailable right now', code: 'SELFIE_SEARCH_UNAVAILABLE' });
      }
      if (isResourceError(error)) {
        // Over the image limits (IMAGE_MAX_PIXELS and the like).
        return res.status(413).json({ error: 'The selfie is too large', code: 'SELFIE_TOO_LARGE' });
      }
      errorResponse(res, error, 500, 'Selfie search failed');
    } finally {
      // Nothing of the selfie outlives the request.
      if (req.file) req.file.buffer = null;
    }
  });

// Toggle photo visibility (client-only)
router.patch('/:slug/photos/:photoId/visibility', verifyGalleryAccess, async (req, res) => {
  try {
    if (req.accessLevel !== 'client') {
      return res.status(403).json({ error: 'Client access required' });
    }

    const { photoId } = req.params;
    const { visibility } = req.body;

    if (!['visible', 'hidden'].includes(visibility)) {
      return res.status(400).json({ error: 'Invalid visibility value' });
    }

    // A photo under review (migration 269) is not the client's to publish,
    // and does not exist for them.
    const photo = await livePhotos(db)
      .where({ id: photoId, event_id: req.event.id })
      .whereNull('moderation_status')
      .first();

    if (!photo) {
      return res.status(404).json({ error: 'Photo not found' });
    }

    await livePhotos(db)
      .where({ id: photoId, event_id: req.event.id })
      .update({ visibility });

    // A client hiding/showing a photo changes the guest download bundle —
    // drop the cached ZIP so it rebuilds fresh (codex review).
    downloadZipService.invalidate(req.event.id);

    res.json({ message: 'Photo visibility updated', visibility });
  } catch (error) {
    errorResponse(res, error, 500, 'Failed to update photo visibility');
  }
});

// Bulk toggle photo visibility (client-only)
router.patch('/:slug/photos/visibility/bulk', verifyGalleryAccess, async (req, res) => {
  try {
    if (req.accessLevel !== 'client') {
      return res.status(403).json({ error: 'Client access required' });
    }

    const { photoIds, visibility } = req.body;

    if (!Array.isArray(photoIds) || photoIds.length === 0
      || photoIds.some((id) => parsePositiveInt32(id) === null)) {
      return res.status(400).json({ error: 'Invalid photo IDs' });
    }

    if (!['visible', 'hidden'].includes(visibility)) {
      return res.status(400).json({ error: 'Invalid visibility value' });
    }

    const count = await livePhotos(db)
      .whereIn('id', photoIds)
      .where('event_id', req.event.id)
      .whereNull('moderation_status')
      .update({ visibility });

    // Client bulk hide/show alters the guest download bundle — invalidate
    // the cached ZIP (codex review).
    downloadZipService.invalidate(req.event.id);

    res.json({ message: `${count} photos updated`, visibility });
  } catch (error) {
    errorResponse(res, error, 500, 'Failed to update photo visibility');
  }
});

module.exports = router;
