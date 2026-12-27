const { toIso } = require('../utils/dateNormalize');
const { toDateOnly } = require('../utils/dateOnly');
const { captureDateOrderSql, captureNameTieBreakSql } = require('../utils/captureDateSql');
const { orderByPhotographer } = require('./photoOrderService');
const { parseStoredExif } = require('./photoExif');
const { publicThemeFields } = require('./galleryTheme');
const { db } = require('../database/db');
const { parseBooleanInput } = require('../utils/parsers');
const { getAppSetting } = require('../utils/appSettings');
const { formatBoolean } = require('../utils/dbCompat');
const { SHARED_COLOR_LABEL_IDENTITY } = require('../constants/colorLabels');
const watermarkService = require('./watermarkService');
const logger = require('../utils/logger');
const { getEventCategoriesOrdered } = require('../utils/categoryOrder');
const extraCategories = require('./photoExtraCategories');
const { chapterStyleOf, chapterRowsForEvent, publicChapterOf } = require('./categoryChapters');
const { languageSettingsOf, publicTranslationsFor } = require('./contentTranslations');
const folderTree = require('./folderTreeService');
const { guestDeliveryPayload } = require('./deliveryService');
const { getUseOriginalFilenames } = require('./downloadFilenameService');
const { resolveEventDownloadPolicy } = require('../utils/downloadResolutions');
const { resolveHeroLogoVisible, originalNeedsPreview } = require('./galleryModel');
const { heroAnchorQuery } = require('../utils/heroAnchor');
const { focalPointOf, focalQuery } = require('../utils/focalPoint');
const photoEdits = require('./photoEdits');
const { applyFeedbackFilter } = require('./galleryPhotoQuery');
const { isPinEntryEnabled } = require('./galleryPinEntryService');
const { scopeToViewer } = require('./selectionSubmissions');
const { getQuota, grantedPhotoIds, drawsOnQuota } = require('./downloadQuota');
const { guestNameModeOf, creditVisibleToGuest } = require('./photoCredit');
const { SLIDESHOW_QUERY_PARAM } = require('../utils/tokenUtils');

// Photo sales: the free quota is a one-time giveaway per
// gallery: true until the gallery's promo code has been redeemed once (a
// buyer who forgets the code does not burn the quota — only actual promo use
// does, matching the single-use gallery promo).
async function freeQuotaAvailable(event) {
  try {
    if (!parseBooleanInput(event.is_priced, false)) return false;
    const prior = await db('photo_purchase_orders')
      .where({ gallery_id: event.id })
      .where((q) => q.where({ promo_used: true }).orWhere({ promo_gallery_id: event.id }))
      .first('id');
    return !prior;
  } catch {
    // Display-only: the webhook re-checks authoritatively at order time.
    return true;
  }
}

const { guestUploadMaxEdgeOf } = require('./guestUploadDownscale');
const { isPhotoSellable, signPhotoSale } = require('../modules/photoSales/sellable');
const { configuration: paymentProviders } = require('../modules/photoSales/providers');
const { isDiscountId } = require('../modules/photoSales/promoDiscount');
const { applyPhotoVisibilityFilter, livePhotos, wherePhotoProcessed, whereNotVideo } = require('../utils/photoVisibility');
const { slideshowPinScope, whereInSlideshowPin } = require('./slideshowPin');
const {
  galleryFullResolutionDenial, isRemuxWebKey, MAXIMUM_PROTECTION_CAP, capsFullSizeView,
} = require('./galleryAssetPolicy');
const { buildShareLinkVariants, getEventShareToken } = require('./shareLinkService');
const { isLoopbackBase } = require('../utils/frontendUrl');
/**
 * The photos a viewer's list is made of, before sorting and paging: this
 * event's processed photos, the viewer's visibility rule, the slideshow pin
 * and the feedback filter. The one place that decides it, so the list, its
 * total and the live-refresh state (getGalleryPhotoState) cannot disagree.
 */
async function galleryListQuery({ event, query = {}, identity, accessLevel, fullView = false }) {
  const isClient = accessLevel === 'client';
  // Guests/clients never see photos still being processed by the
  // background worker — the original is on disk but the thumbnail
  // / dimensions / EXIF haven't landed yet. Photos with a NULL
  // processing_status are pre-async-migration rows and are treated
  // as complete (the migration's column default is 'complete' so
  // this is just defensive against partial migration states).
  let photosQuery = wherePhotoProcessed(livePhotos(db)
    .where('photos.event_id', event.id))
    .select('photos.*');

  // Guests only see visible photos; clients see all but those under review
  // fullView: a full-link session (issue 2356) also sees outside the selection.
  photosQuery = applyPhotoVisibilityFilter(photosQuery, { accessLevel, fullView });

  // The slideshow shows no videos (issue 2285): a video has no slideshow
  // tier, so its slide fell back to /photo, which a slideshow session may
  // not load. The /session and /state counts leave them out the same way.
  if (accessLevel === 'slideshow') whereNotVideo(photosQuery);

  // Live Slideshow category filter (#202). Enforced server-side so the kiosk
  // viewer can't widen the set: when the event pins show_category_id, the
  // slideshow only sees that category. NULL = all photos (unchanged).
  if (accessLevel === 'slideshow' && event.show_category_id) {
    // A folder (issue 1786) pins the slideshow to the folder and everything
    // below it; a filter category to its own photos (services/slideshowPin).
    photosQuery = whereInSlideshowPin(photosQuery, await slideshowPinScope(event));
  }

  // Check if feedback should be visible to guests. Read BEFORE the filter
  // block, not after: the filters below consult it, because a filter that
  // selects on other people's feedback is a way of reading that feedback.
  const feedbackService = require('./feedbackService');
  const feedbackSettings = await feedbackService.getEventFeedbackSettings(event.id);
  const showFeedbackToGuests = isClient || parseBooleanInput(feedbackSettings.show_feedback_to_guests, true);
  // One identity-less colour tag per photo, any guest may overwrite it
  // (#1197). Read in three places below: the colour filters, the per-viewer
  // badge, and the "other viewers" dots that must not double-render it.
  const sharedColorMode = feedbackSettings?.identity_mode === 'shared';

  applyFeedbackFilter(photosQuery, { filter: query.filter, event, identity, sharedColorMode, showFeedbackToGuests });
  return { photosQuery, feedbackService, feedbackSettings, showFeedbackToGuests, sharedColorMode };
}

/**
 * Issue 2263: whether this viewer's list is still waiting on media the worker
 * has not finished (a video being transcoded, say). The list leaves such
 * media out, so an open gallery polls /photos/state while this is true and
 * reloads once it has landed. Same visibility rule as the list, so a hidden
 * or held upload never shows up here. Not for the slideshow, which follows
 * new uploads on its own poll.
 */
async function hasMediaProcessing({ event, accessLevel, hiddenForGuest, fullView = false }) {
  if (hiddenForGuest || accessLevel === 'slideshow') return false;
  const row = await applyPhotoVisibilityFilter(livePhotos(db)
    .where('photos.event_id', event.id)
    .whereIn('photos.processing_status', ['pending', 'processing']), { accessLevel, fullView })
    .first('photos.id');
  return !!row;
}

/**
 * The link the gallery Share button hands out: the event's own share link,
 * built the way the admin's copy is. null when the admin switched sharing
 * off, and for a Live Slideshow token, which is display-only and must not
 * turn into a gallery link. When the only base on hand is loopback (e.g. an
 * explicit FRONTEND_URL=http://localhost:3000 with no public site URL set),
 * the path alone, as the slideshow QR does: the gallery page resolves it
 * against the address the visitor is actually on, instead of handing guests
 * a link to their own localhost.
 */
async function galleryShareUrl(event, accessLevel) {
  if (accessLevel === 'slideshow' || !parseBooleanInput(event.allow_sharing, false)) return null;
  const shareToken = getEventShareToken(event);
  if (!shareToken) return null;
  const { shareUrl, sharePath } = await buildShareLinkVariants({ slug: event.slug, shareToken });
  return isLoopbackBase(shareUrl) ? sharePath : shareUrl;
}

/**
 * Live refresh (issue 1733, C5): how many photos the viewer's list holds and
 * the highest id among them. One aggregate over galleryListQuery, no rows.
 * `processing` is hasMediaProcessing, when the caller has already read it.
 */
async function getGalleryPhotoState({ event, query = {}, identity, accessLevel, hiddenForGuest, processing = false, fullView = false }) {
  if (hiddenForGuest) return { count: 0, max_id: null, processing: false };
  const { photosQuery } = await galleryListQuery({ event, query, identity, accessLevel, fullView });
  const row = await photosQuery.clearSelect().count('photos.id as count').max('photos.id as max_id').first();
  // PostgreSQL hands count back as a string.
  return { count: Number(row.count), max_id: row.max_id == null ? null : Number(row.max_id), processing };
}

const isVideoRow = (photo) => photo.media_type === 'video' || String(photo.mime_type || '').startsWith('video/');

/**
 * One page of a filename-sorted gallery. The filtered list's names are
 * sorted in JS with the rule the browser uses (utils/filenameOrder), videos
 * first when the gallery asks for it, the id breaking ties; then only that
 * page's rows are loaded. Without a page size the whole list is loaded and
 * sorted (a bounded IN list would not fit every gallery).
 */
async function pageByDisplayName(photosQuery, { limit, page, sortOrder, videosFirst }) {
  const { compareFilenames } = require('../utils/filenameOrder');
  const direction = sortOrder === 'asc' ? 1 : -1;
  const rank = (photo) => (videosFirst && isVideoRow(photo) ? 0 : 1);
  // Equal names keep the order the browser receives them in, in either
  // direction: the rows come in the default list order (newest upload
  // first, then the higher id, as the database orders them) and the sort is
  // stable, as the browser's name sort leaves ties as they arrive.
  const order = (a, b) => (rank(a) - rank(b))
    || direction * compareFilenames(a.original_filename || a.filename, b.original_filename || b.filename);
  const defaultOrder = (query) => query.clearOrder().orderBy('photos.uploaded_at', 'desc').orderBy('photos.id', 'desc');
  if (!limit) return (await defaultOrder(photosQuery.clone())).sort(order);
  const keys = await defaultOrder(photosQuery.clone().clearSelect())
    .select('photos.id', 'photos.filename', 'photos.original_filename', 'photos.media_type', 'photos.mime_type');
  const ids = keys.sort(order).slice((page - 1) * limit, page * limit).map((row) => row.id);
  if (!ids.length) return [];
  const rows = await photosQuery.clone().clearOrder().whereIn('photos.id', ids);
  const byId = new Map(rows.map((row) => [Number(row.id), row]));
  return ids.map((id) => byId.get(Number(id))).filter(Boolean);
}

async function getGalleryPhotos({ event, query = {}, identity, accessLevel, viaCustomer = false, adminPreview, hiddenForGuest, slug, fullView = false, stillsOnly = false }) {
  // Get filter and sort parameters from query
  // `guest_id` is deliberately NOT read from the query string: the viewer's
  // own feedback is resolved from the request identity instead (see the
  // filter block). The frontend still sends it; it is ignored.
  const { sort = 'upload_date', order = 'desc' } = query;

  // Get watermark settings to generate cache-busting version for URLs
  const watermarkSettings = await watermarkService.getWatermarkSettingsForEvent(event);
  // The photo route also watermarks on the per-event flag alone (issue 2076),
  // so that flag is part of the version: flipping it must be a new URL, not a
  // 30-minute-fresh cached copy of the other variant.
  const wmVersion = watermarkSettings?.enabled
    ? `wm=${watermarkService.versionTag(watermarkSettings)}`
    : (parseBooleanInput(event.watermark_downloads, false)
      // The gallery's own text is drawn there too, so changing it is a new URL.
      ? `wm=ev${watermarkSettings?.text ? watermarkService.versionTag(watermarkSettings) : ''}` : '');

  // A contain thumbnail is the whole photo padded to the box, so a point of
  // the photo is not the same fraction of it (issue 2377): object-position
  // would push the photo aside and show the padding. Such installs keep the
  // centre everywhere, as before focal points.
  const { getThumbnailSettings } = require('./imageProcessor');
  const focalApplies = (await getThumbnailSettings()).fit !== 'contain';

  // Build the query with sorting
  const sortOrder = order === 'asc' ? 'asc' : 'desc';
  const isClient = accessLevel === 'client';
  const list = await galleryListQuery({ event, query, identity, accessLevel, fullView });
  const { feedbackService, feedbackSettings, showFeedbackToGuests, sharedColorMode } = list;
  let { photosQuery } = list;
  // The website embed (issue 1112) has no player: its pages count stills
  // only, so a videos-first gallery does not open on pages of nothing.
  if (stillsOnly) whereNotVideo(photosQuery);

  // Apply sort option.
  //
  // Every branch carries photos.id as a tiebreaker (#1172). Without one the
  // order within a tie is whatever the engine happens to return, and ties are
  // the normal case rather than the exception: a bulk import writes hundreds
  // of rows inside the same second, so uploaded_at collapses — and with
  // captured_at NULL the COALESCE below collapses onto it too. The visible
  // symptom is a grid that reshuffles between page loads. id is insertion
  // order, so it also makes the fallback ordering meaningful rather than
  // arbitrary.
  //
  // Videos first (issue 2263, per event, off by default): every video ahead
  // of every photo, the chosen sort inside each group, so the pages arrive
  // in the order the gallery shows them. Same test as the frontend's
  // resolveMediaType. Not for the slideshow, which has its own play order.
  const videosFirst = parseBooleanInput(event.videos_first, false) && accessLevel !== 'slideshow';
  // Filename order is applied in JS below, not in SQL (see byDisplayName).
  let byDisplayName = false;
  if (videosFirst) {
    photosQuery = photosQuery
      .orderByRaw('CASE WHEN photos.media_type = \'video\' OR photos.mime_type LIKE \'video/%\' THEN 0 ELSE 1 END');
  }
  if (sort === 'capture_date') {
    // Sort by capture date, falling back to uploaded_at if capture date is
    // null, then by the camera's file name (issue 2617). Both expressions
    // are engine-specific, see utils/captureDateSql.
    photosQuery = photosQuery
      .orderByRaw(`${captureDateOrderSql(db.client.config.client)} ${sortOrder}`)
      .orderByRaw(`${captureNameTieBreakSql(db.client.config.client)} ${sortOrder}`);
    photosQuery = photosQuery.orderBy('photos.id', sortOrder);
  } else if (sort === 'filename') {
    // By the name the gallery shows (the camera original, else the stored
    // name), name before extension, digit runs as numbers: the order the
    // browser sorts the loaded photos in (compareFilenames in
    // utils/photoFilename.ts). SQL could only order the stored name, with
    // the database's collation, so a paged gallery would page in another
    // order than it shows. Ordered below, once the filters are applied.
    byDisplayName = true;
  } else if (sort === 'custom') {
    // The photographer's order (migration 406): arranged photos first, then
    // the rest oldest upload first. `order` is ignored on purpose, a
    // hand-made order has one direction.
    photosQuery = orderByPhotographer(photosQuery);
  } else {
    // Default: sort by upload date
    photosQuery = photosQuery.orderBy('photos.uploaded_at', sortOrder).orderBy('photos.id', sortOrder);
  }

  const limit = query.limit === undefined ? null : Math.min(250, Math.max(1, parseInt(query.limit, 10) || 100));
  const page = Math.max(1, parseInt(query.page, 10) || 1);
  // Read before the list (issue 2263): media that finishes between the two
  // reads is then in the list, or still reported as processing — never
  // missing from the list while the flag says nothing is pending.
  const mediaProcessing = await hasMediaProcessing({ event, accessLevel, hiddenForGuest, fullView });
  const countRow = hiddenForGuest ? { total: 0 } : await photosQuery.clone().clearSelect().clearOrder().count('photos.id as total').first();
  const total = Number(countRow.total);
  let photos;
  if (hiddenForGuest) {
    photos = [];
  } else if (byDisplayName) {
    photos = await pageByDisplayName(photosQuery, { limit, page, sortOrder, videosFirst });
  } else {
    if (limit) photosQuery.limit(limit).offset((page - 1) * limit);
    photos = await photosQuery;
  }
  // Photos withheld while a crop or turn fails to render: their
  // blurred placeholder is of the picture the crop was meant to change.
  const withheldIds = new Set();
  for (const photo of photos) {
    if (photo.edit_failed_rev != null && await photoEdits.withheldFromGuests(photo)) withheldIds.add(photo.id);
  }

  // Then get comment counts separately
  const commentCounts = await db('photo_feedback')
    .whereIn('photo_id', photos.map(p => p.id))
    .where('feedback_type', 'comment')
    .where('is_approved', formatBoolean(true))
    .where('is_hidden', formatBoolean(false))
    .groupBy('photo_id')
    .select('photo_id', db.raw('COUNT(*) as comment_count'));
    
  // Create a map for quick lookup
  const commentMap = {};
  commentCounts.forEach(c => {
    commentMap[c.photo_id] = parseInt(c.comment_count);
  });

  // Per-viewer "is_liked" set (#590 follow-up). Hard refresh on the
  // gallery grid used to reset every heart to empty because the lifted
  // likedPhotoIds state started as a fresh Set on mount — even photos
  // the viewer had actually liked. Surface a per-viewer flag so the
  // frontend can seed correctly. Prefers identity.guestId when a verified
  // guest token is present (per-person identity), falls back to the
  // IP+UA hash that the original like was recorded under — same model
  // the /my-feedback endpoint uses.
  //
  // NOT gated on showFeedbackToGuests (#1286). This query is filtered to
  // the VIEWER — by guest_id or by their own identifier — so what it
  // returns is their own selection, not shared aggregate data. Gating it
  // emptied every heart the guest had set themselves on a gallery with
  // sharing off, which reads as the gallery silently discarding their
  // choices. Same reasoning the colour-label block below already applies;
  // this was the one per-viewer field that disagreed with it.
  const likedPhotoIds = new Set();
  if (photos.length > 0) {
    const likeQuery = db('photo_feedback')
    // Hidden rows are not there, for the viewer's OWN feedback as much as
    // anyone's (#1150). getPhotoFeedback drops them, the filter drops them
    // and updatePhotoFeedbackStats does not count them — leaving the heart
    // filled was the one place that disagreed, so a like the photographer
    // had hidden still showed as liked on a photo whose like_count was 0.
      .where({ event_id: event.id, feedback_type: 'like', is_hidden: formatBoolean(false) })
      .whereIn('photo_id', photos.map(p => p.id));
    scopeToViewer(likeQuery, identity);
    const likedRows = await likeQuery.select('photo_id');
    likedRows.forEach(row => likedPhotoIds.add(row.photo_id));
  }

  // Per-viewer star rating (issue 1733, A3a), same identity resolution and
  // the same hidden-row rule as the likes above. The tile renders a rating
  // control from this, so it has to know the viewer's own stars without
  // opening the lightbox. Only read when ratings are switched on for the
  // event — the control is not rendered otherwise, so there is nothing to
  // seed. Not gated on showFeedbackToGuests: it is the viewer's own
  // selection, like is_liked and my_color_label.
  const ratingsOn = parseBooleanInput(feedbackSettings.feedback_enabled, false)
    && parseBooleanInput(feedbackSettings.allow_ratings, false);
  const myRatingByPhoto = {};
  if (photos.length > 0 && ratingsOn) {
    const ratingQuery = db('photo_feedback')
      .where({ event_id: event.id, feedback_type: 'rating', is_hidden: formatBoolean(false) })
      .whereIn('photo_id', photos.map(p => p.id));
    scopeToViewer(ratingQuery, identity);
    // submitFeedback's check-then-insert is not atomic, so one viewer can own
    // two rating rows for a photo. The row mutated last wins (updated_at,
    // created_at, id) — the same rule getPhotoFeedback applies for the
    // lightbox, so the tile and the lightbox never show different stars.
    const ratingRows = await ratingQuery.select('id', 'photo_id', 'rating', 'created_at', 'updated_at');
    Array.from(ratingRows).sort(feedbackService.lastMutatedFirst).forEach(row => {
      if (row.rating && myRatingByPhoto[row.photo_id] === undefined) {
        myRatingByPhoto[row.photo_id] = Number(row.rating);
      }
    });
  }

  // Per-viewer colour label (#1044), same identity resolution as the likes
  // above. NOT gated on showFeedbackToGuests: a guest's own label is their
  // own selection, not shared aggregate data, and hiding it would blank the
  // grid badges on every refresh in a gallery with sharing switched off.
  //
  // In shared identity mode (#1197) there is no per-viewer label to read:
  // the photo carries one tag and it belongs to everyone, so it arrives on
  // this same field. The badge, the lightbox swatch and the keyboard
  // shortcuts then work unchanged — they were already reading "the colour on
  // this photo, from my point of view", which is precisely what the shared
  // tag is.
  const myColorLabelByPhoto = {};
  if (photos.length > 0 && sharedColorMode) {
    Object.assign(
      myColorLabelByPhoto,
      await feedbackService.getSharedColorLabels(event.id, photos.map(p => p.id)),
    );
  } else if (photos.length > 0) {
    const colorQuery = db('photo_feedback')
    // Same rule as the heart above (#1150).
      .where({ event_id: event.id, feedback_type: 'color_label', is_hidden: formatBoolean(false) })
      .whereIn('photo_id', photos.map(p => p.id));
    scopeToViewer(colorQuery, identity);
    const colorRows = await colorQuery.select('photo_id', 'color_label');
    colorRows.forEach(row => {
      if (row.color_label) myColorLabelByPhoto[row.photo_id] = row.color_label;
    });
  }

  // Per-viewer approve / reject (issue 744) and the reason given, same
  // identity resolution and hidden-row rule as the rating above, and read
  // only when the event has decisions switched on. The viewer's own choice,
  // so not gated on showFeedbackToGuests either.
  const decisionsOn = parseBooleanInput(feedbackSettings.feedback_enabled, false)
    && parseBooleanInput(feedbackSettings.allow_decisions, false);
  const myDecisionByPhoto = {};
  if (photos.length > 0 && decisionsOn) {
    const decisionQuery = db('photo_feedback')
      .where({ event_id: event.id, feedback_type: 'decision', is_hidden: formatBoolean(false) })
      .whereIn('photo_id', photos.map(p => p.id));
    scopeToViewer(decisionQuery, identity);
    const decisionRows = await decisionQuery.select('id', 'photo_id', 'decision', 'comment_text', 'created_at', 'updated_at');
    Array.from(decisionRows).sort(feedbackService.lastMutatedFirst).forEach(row => {
      if (row.decision && myDecisionByPhoto[row.photo_id] === undefined) {
        myDecisionByPhoto[row.photo_id] = { decision: row.decision, reason: row.comment_text || null };
      }
    });
  }

  // OTHER viewers' colour labels, per photo (#1178).
  //
  // The lightbox has always shown these — /photos/:id/feedback returns
  // per-colour tallies across everyone — but the grid had no field carrying
  // them, so a label set by one guest was visible in fullscreen and invisible
  // on the tile. With sharing on, that is just a hole.
  //
  // DISTINCT colours, not counts: a tile has room for a couple of dots, and
  // "who else marked this, and how" is a lightbox question. The viewer's own
  // colour is excluded here so the badge and the dots never say the same
  // thing twice — the frontend renders `my_color_label` as the badge and
  // these beside it.
  //
  // Gated on showFeedbackToGuests, like every other aggregate: this is other
  // people's feedback, unlike my_color_label above.
  //
  // Skipped entirely in shared mode (#1197). There are no other viewers'
  // labels there — there is one tag, already delivered as my_color_label
  // above. Without this the shared row would come back here too (its
  // reserved identity is not the viewer's), and every tile would render the
  // same colour twice: once as the badge, once as a dot beside it.
  const otherColorLabelsByPhoto = {};
  if (photos.length > 0 && showFeedbackToGuests && !sharedColorMode) {
    const othersQuery = db('photo_feedback')
      .where({ event_id: event.id, feedback_type: 'color_label', is_hidden: formatBoolean(false) })
      .whereIn('photo_id', photos.map(p => p.id))
      .whereNotNull('color_label')
    // The other direction of the same rule (#1197): an event switched back
    // out of shared mode keeps its shared tag, and it is nobody's — so
    // without this it would show up as an anonymous other viewer's dot on
    // every tile that still carries one.
      .where(function () {
        this.whereNot('guest_identifier', SHARED_COLOR_LABEL_IDENTITY).orWhereNull('guest_identifier');
      });
    if (identity.guestId) {
      othersQuery.where(function () {
        this.whereNot('guest_id', identity.guestId).orWhereNull('guest_id');
      });
    } else {
      const mine = identity.guestIdentifier;
      othersQuery.where(function () {
        this.whereNot('guest_identifier', mine).orWhereNull('guest_identifier');
      });
    }
    const otherRows = await othersQuery.distinct('photo_id', 'color_label');
    otherRows.forEach(row => {
      if (!otherColorLabelsByPhoto[row.photo_id]) otherColorLabelsByPhoto[row.photo_id] = [];
      if (!otherColorLabelsByPhoto[row.photo_id].includes(row.color_label)) {
        otherColorLabelsByPhoto[row.photo_id].push(row.color_label);
      }
    });
  }

  // People in each photo (#1074). Two independent gates: the feature must
  // be on for this event AND, for a plain guest, the photographer must have
  // left the strip visible. A client (PIN access) is the photographer's own
  // view, so faces_visible_to_guests doesn't restrict them.
  //
  // `photos` is already visibility-filtered above, and this only ever asks
  // about ids in that set, so it cannot widen what the caller sees.
  let peopleEnabled = false;
  let selfieSearchEnabled = false;
  let personIdsByPhoto = new Map();
  try {
    const { isEnabledForEvent, areFacesVisibleToGuests, isSelfieSearchEnabled } = require('./faceSettings');
    if (photos.length > 0 && await isEnabledForEvent(event)) {
      peopleEnabled = isClient || areFacesVisibleToGuests(event);
      if (peopleEnabled) {
        // Selfie search (issue 2355): the same answer POST /face-search gives.
        selfieSearchEnabled = await isSelfieSearchEnabled(event, { isClient });
        const { getPersonIdsByPhoto } = require('./facePeopleService');
        personIdsByPhoto = await getPersonIdsByPhoto(
          event.id,
          photos.map(p => p.id),
          { forAdmin: isClient }
        );
      }
    }
  } catch (err) {
    // A face-feature failure must never take down the gallery payload.
    logger.warn(`gallery: person_ids lookup failed for event ${event.id}`, { error: err.message });
    peopleEnabled = false;
    selfieSearchEnabled = false;
    personIdsByPhoto = new Map();
  }

  // Scene tags (issue 1733). Sent only while the feature flag and the
  // gallery's own switch are both on; otherwise the payload carries no tag
  // key at all. Not for the slideshow, which has no filter UI.
  let tagsEnabled = false;
  let tagKeysByPhoto = new Map();
  let tagCounts = [];
  try {
    if (accessLevel !== 'slideshow' && await require('./tagSettings').isEnabledForEvent(event)) {
      tagsEnabled = true;
      if (!hiddenForGuest) {
        const tagQueries = require('./tagQueries');
        tagKeysByPhoto = await tagQueries.getTagKeysByPhoto(event.id, limit ? photos.map((p) => p.id) : null);
        tagCounts = await tagQueries.getEventTagCounts(event.id, { accessLevel, fullView });
      }
    }
  } catch (err) {
    // A tagging failure must never take down the gallery payload.
    logger.warn(`gallery: tag lookup failed for event ${event.id}`, { error: err.message });
    tagsEnabled = false;
  }

  // Highlights (issue 2549): which photos the layouts draw larger. Over
  // every photo this viewer may see, not just this page, so the pick does not
  // change with paging or a filter. Only the boolean reaches the viewer.
  let highlightIds = new Set();
  if (!hiddenForGuest) {
    try {
      highlightIds = await require('./photoHighlights').highlightIdsForEvent(event, { accessLevel, fullView });
    } catch (err) {
      // A highlight failure must never take down the gallery payload.
      logger.warn(`gallery: highlight lookup failed for event ${event.id}`, { error: err.message });
    }
  }

  // Get actual categories used by photos in this event
  // This includes both global categories and event-specific ones. Only
  // photos this viewer may see count, as for the folders below: a category
  // holding nothing but hidden photos, or a team upload under review
  // (issue 743), must not ship its name.
  const usedFilterIds = hiddenForGuest ? [] : await applyPhotoVisibilityFilter(livePhotos(db)
    .where('event_id', event.id)
    .whereNotNull('category_id'), { accessLevel, fullView })
    .distinct('category_id')
    .pluck('category_id');
  // Folders (issue 1786): every folder that holds photos, plus all of its
  // ancestors — a parent that only contains subfolders still has to render
  // as a tile, or the subfolders below it are unreachable.
  const allFolders = hiddenForGuest ? [] : await folderTree.eventFolders(event.id);
  const folderById = folderTree.indexById(allFolders);
  const usedFolderIds = new Set();
  if (!hiddenForGuest) {
    // Only folders holding a photo this viewer may see: a folder with
    // nothing but hidden or still-processing photos must not ship its name
    // (and its ancestors' names) to guests. Same rules as the photo list.
    let directQuery = wherePhotoProcessed(livePhotos(db)
      .where('event_id', event.id)
      .whereNotNull('folder_id'));
    directQuery = applyPhotoVisibilityFilter(directQuery, { accessLevel, fullView });
    const direct = await directQuery.distinct('folder_id').pluck('folder_id');
    for (const id of direct) {
      let cur = folderById.get(Number(id));
      const seen = new Set();
      while (cur && !seen.has(cur.id)) {
        seen.add(cur.id);
        usedFolderIds.add(Number(cur.id));
        cur = cur.parent_id ? folderById.get(Number(cur.parent_id)) : null;
      }
      // A legacy global "folder" (pre-265 data) is not in the event tree
      // but still holds photos; keep it reachable as a top-level folder.
      if (!folderById.has(Number(id))) usedFolderIds.add(Number(id));
    }
  }
  // Several categories per photo (issue 2742): the extra ones of the photos
  // this viewer may see count as used too.
  const multiCategory = await extraCategories.isMultiCategoryEnabled();
  // Not for a slideshow (codex review): it has no category filter, and a
  // pinned one shows a selection whose extras this lookup would not respect.
  const usedExtraIds = multiCategory && !hiddenForGuest && accessLevel !== 'slideshow'
    ? await db(extraCategories.TABLE)
      // Processed photos only, as for the folders: a category held only by
      // a photo that is still processing or failed must not ship its name.
      .whereIn('photo_id', applyPhotoVisibilityFilter(wherePhotoProcessed(livePhotos(db).where('event_id', event.id)), { accessLevel, fullView }).select('id'))
      .distinct('category_id')
      .pluck('category_id')
    : [];
  const usedCategoryIds = [...new Set([...usedFilterIds.map(Number), ...usedExtraIds.map(Number), ...usedFolderIds])];
  const blockedFolderIds = folderTree.blockedFolderIdsFrom(allFolders);

  // Fetch category details from photo_categories table
  let categories = [];
  if (usedCategoryIds.length > 0) {
    // Resolved category order (#782): per-event override, else global
    // default, else name — restricted to categories that have photos.
    const categoryDetails = await getEventCategoriesOrdered(event.id, {
      onlyIds: usedCategoryIds,
      select: ['c.id', 'c.name', 'c.slug', 'c.is_global', 'c.hero_photo_id', 'c.allow_downloads', 'c.is_folder', 'c.parent_id'],
    });

    categories = categoryDetails.map(cat => ({
      id: cat.id,
      name: cat.name,
      slug: cat.slug,
      is_global: cat.is_global,
      hero_photo_id: cat.hero_photo_id || null,
      // Per-category download flag (#640). false explicitly disables; the
      // gallery hides the download button. Defaults true so categories
      // created before migration 135 keep working.
      allow_downloads: parseBooleanInput(cat.allow_downloads, true),
      // Folder vs filter (#1160). true = the category CONTAINS its photos:
      // they leave the root grid and only render inside the folder. Defaults
      // false so categories predating migration 185 keep filtering.
      is_folder: parseBooleanInput(cat.is_folder, false),
      // Nesting (issue 1786): null = top level. Only folders nest.
      parent_id: cat.parent_id == null ? null : Number(cat.parent_id),
    }));
  }

  // Chapter markers (issue 2548): text only, and only when the gallery
  // shows them. Read after the visibility filter above, so a category the
  // viewer cannot see never ships its marker either.
  const chapterStyle = chapterStyleOf(event);
  if (chapterStyle !== 'off' && categories.length > 0) {
    const chapterRows = await chapterRowsForEvent(event.id);
    for (const category of categories) {
      const chapter = publicChapterOf(category, chapterRows.get(Number(category.id)), event);
      if (chapter) category.chapter = chapter;
    }
  }

  // Multilingual texts (issue 2550): the hand-written texts in other
  // languages, next to the default text each field already carries. Only
  // while the gallery's mode is on, and only for the categories (and
  // markers) this viewer is sent anyway.
  const textTranslations = await publicTranslationsFor(event);
  if (textTranslations) {
    for (const category of categories) {
      const id = Number(category.id);
      category.translations = textTranslations.category.get(id) || {};
      if (category.chapter) category.chapter.translations = textTranslations.chapter.get(id) || {};
    }
  }

  // Build a map for quick category lookup
  const categoryMap = {};
  categories.forEach(cat => {
    categoryMap[cat.id] = cat;
  });

  // A row written before migration 265 (or restored from an older backup)
  // can still carry its folder in category_id. Report it the way current
  // rows are stored — folder in folder_id, no filter category — so the
  // gallery's containment never depends on how the row was written.
  const legacyFolderId = (photo) => (photo.category_id && categoryMap[photo.category_id]?.is_folder
    ? Number(photo.category_id) : null);
  // A folder_id with no folder row (deleted while an upload placed into it
  // was in flight; there is no FK) reads as the gallery root.
  const folderIdOf = (photo) => {
    if (!photo.folder_id) return legacyFolderId(photo);
    const id = Number(photo.folder_id);
    return categoryMap[id] ? id : null;
  };
  const filterCategoryIdOf = (photo) => (legacyFolderId(photo) ? null : (photo.category_id || null));
  // Every filter category of a photo, primary first (issue 2742); only ones
  // this payload lists, never a folder.
  const extrasOf = multiCategory && accessLevel !== 'slideshow' ? await extraCategories.extrasByPhoto(photos.map((p) => p.id)) : new Map();
  const filterCategoryIdsOf = (photo) => extraCategories
    .effectiveIds(filterCategoryIdOf(photo), extrasOf.get(Number(photo.id)))
    .filter((id) => categoryMap[id] && !categoryMap[id].is_folder);
  // Per-category download permission (#640) over every category of the
  // photo: the primary (as stored) and, while several are on, its extras.
  // One with downloads off is enough, the most restrictive wins.
  const categoryBlocksDownloads = (photo) => extraCategories
    .effectiveIds(photo.category_id, extrasOf.get(Number(photo.id)))
    .some((id) => categoryMap[id] && !parseBooleanInput(categoryMap[id].allow_downloads, true));

  // Include protection settings in response
  const protectionSettings = {
    protection_level: event.protection_level || 'standard',
    image_quality: event.image_quality || 85,
    use_canvas_rendering: parseBooleanInput(event.use_canvas_rendering, false),
    overlay_protection: parseBooleanInput(event.overlay_protection, true)
  };

  // Lightbox preview tier (#492). When the admin opts in, the
  // photos response carries a preview_url alongside url/thumbnail_url
  // — the lightbox uses preview_url when present and falls back to
  // url when not, so existing galleries continue working before
  // any preview has actually been generated.
  let lightboxPreviewEnabled = false;
  try {
    // setting_value is JSON-stringified per migration 104; getAppSetting
    // tolerates a raw string too.
    const parsed = await getAppSetting('lightbox_preview_enabled', false);
    lightboxPreviewEnabled = parsed === true || parsed === 'true' || parsed === 1;
  } catch (e) {
    // Setting missing / DB blip → fall back to off so the lightbox
    // keeps working with the original. logger.debug to avoid noise.
    logger.debug('lightbox_preview_enabled lookup failed, treating as off', { error: e?.message });
  }

  // #508: when the admin has flipped the "use original camera filenames"
  // toggle (#493), the lightbox surfaces each photo's original_filename
  // alongside the position counter so the photographer can map a guest's
  // selection back to source files. Tied to the same toggle as downloads —
  // one switch controls both surfaces.
  const useOriginalFilenames = await getUseOriginalFilenames();
  const globalHeroLogoVisible = await getAppSetting('branding_logo_display_hero', true);
  const globalLogoSize = await getAppSetting('branding_logo_size', 'medium');
  const downloadPolicy = await resolveEventDownloadPolicy(event);

  // Download limit (issue 1560). Here rather than in the public /info payload:
  // usage is gallery data and only goes to an authenticated viewer. The
  // granted set lets the UI price a selection (already-downloaded photos are
  // free again) and decides which photos may still load their original.
  // An admin preview is exempt from the limit, so it gets the payload of an
  // unlimited gallery: otherwise the UI would refuse downloads the server
  // lets through.
  const eventQuota = await getQuota(event);
  const downloadQuota = adminPreview ? null : eventQuota;
  const grantedIds = downloadQuota ? await grantedPhotoIds(event.id) : new Set();
  // A zip still streaming holds reserved grants it may give back; its photos
  // keep the preview until it has shipped them.
  const deliveredIds = downloadQuota
    ? await grantedPhotoIds(event.id, null, undefined, { deliveredOnly: true })
    : new Set();
  const withholdOriginals = !!downloadQuota;
  // Adaptive streaming (issue 1733): off unless the setting is on.
  const adaptiveStreaming = await require('./videoHlsService').isEnabled();
  // Only the client (PIN or portal) draws on the quota. A share-link guest
  // downloads preview-size copies instead, so they get no counter they could
  // not use, and no resolution picker: a job would build originals.
  const downloadPreviewOnly = !!downloadQuota && !drawsOnQuota({ accessLevel, viaCustomer });
  const quotaForViewer = downloadPreviewOnly ? null : downloadQuota;
  // Full-resolution zoom (issue 1733): the same rule the photo route enforces.
  const fullResolutionAllowed = !(await galleryFullResolutionDenial(event, accessLevel));

  // Uploader names / photo credits (#1561). Recorded for the admin; a guest
  // sees them only when the per-event switch is on, and a guest-given name
  // only when the switch was also on as it was uploaded (creditVisibleToGuest)
  // — turning it off hides every name again. The PIN client is the host, who
  // sees them regardless — the same exemption the face strip makes.
  // Never for the slideshow: a projector link is display-only and easy to
  // leak, and a name on a wall screen is not what "show to guests" agreed to.
  const creditsVisible = accessLevel !== 'slideshow'
    && (isClient || parseBooleanInput(event.show_credits_to_guests, false));

  // Camera details in the lightbox (issue 1733, D1): the per-event switch
  // decides, for every viewer of the guest gallery.
  const showExif = parseBooleanInput(event.show_exif_to_guests, false);

  // A hero this viewer may not open (outside the curated selection, issue
  // 2356, or hidden by the client) is not named: the hero route would refuse
  // it, and the gallery falls back to its first photo as it does without one.
  const heroIds = [event.hero_photo_id, ...categories.map((c) => c.hero_photo_id)]
    .filter((heroId) => heroId != null);
  const openHeroIds = heroIds.length === 0 ? new Set() : new Set((await applyPhotoVisibilityFilter(
    livePhotos(db).where('photos.event_id', event.id).whereIn('photos.id', heroIds).select('photos.id'),
    { accessLevel, fullView },
  )).map((row) => Number(row.id)));
  const openHero = (heroId) => (heroId != null && openHeroIds.has(Number(heroId)) ? heroId : null);
  for (const category of categories) category.hero_photo_id = openHero(category.hero_photo_id);

  const theme = await publicThemeFields(event);
  const checkout = event.promo_code ? await paymentProviders() : null;
  return {
    pagination: { page, limit: limit || total, total, has_more: !!limit && page * limit < total },
    event: {
      id: event.id,
      event_name: event.event_name,
      event_type: event.event_type,
      // Capability only: the private client link and PIN hash stay server-side.
      client_pin_entry_available: !adminPreview && accessLevel !== 'slideshow' && isPinEntryEnabled(event),
      // Calendar date, like /info and the login responses: GalleryAuthContext
      // refreshes its cached event from this payload, so a pg Date here
      // would reintroduce the previous-day shift west of UTC.
      event_date: toDateOnly(event.event_date),
      welcome_message: event.welcome_message,
      color_theme: theme.color_theme,
      expires_at: event.expires_at,
      hero_photo_id: openHero(event.hero_photo_id),
      // Defaults match /info: downloads on unless explicitly disabled,
      // uploads off unless explicitly enabled (#1028).
      allow_downloads: parseBooleanInput(event.allow_downloads, true),
      allow_user_uploads: parseBooleanInput(event.allow_user_uploads, false),
      allow_licence_requests: parseBooleanInput(event.allow_licence_requests, false) && await require('../middleware/requireFeatureFlag').isFeatureEnabled('licences'),
      // Upload dialog name step (#1561): off | optional | required.
      guest_name_mode: guestNameModeOf(event),
      // Longest edge the upload dialog scales photos to; null sends originals.
      guest_upload_max_edge: guestUploadMaxEdgeOf(event),
      // Whether photos carry credit_name, so the UI can show the "By" filter
      // and the lightbox line.
      credits_visible: creditsVisible,
      // Download resolutions (#858). `choices` drives the picker modal and is
      // empty when the picker is off, so the UI can never offer a size the
      // server would reject.
      download_limit: quotaForViewer ? quotaForViewer.limit : null,
      downloads_used: quotaForViewer ? quotaForViewer.used : 0,
      downloads_remaining: quotaForViewer ? quotaForViewer.remaining : null,
      download_preview_only: downloadPreviewOnly,
      download_resolution: {
        standard: downloadPolicy.standard,
        picker_enabled: downloadPolicy.pickerEnabled && !downloadPreviewOnly,
        choices: downloadPolicy.pickerEnabled && !downloadPreviewOnly ? downloadPolicy.choices : [],
        // Whether downloads carry a watermark, by the rule the download
        // routes apply (resolveWatermarkSettings): the global branding
        // watermark or this gallery's own flag. `watermark_downloads` below
        // is the flag alone, so the download menu (issue 1733, E2) reads
        // this to say what the guest actually gets.
        watermarked: !!watermarkSettings?.enabled || parseBooleanInput(event.watermark_downloads, false),
      },
      // Reveal mode (#838): armed flag lets an open VISIBLE gallery keep
      // polling so a re-hide propagates without a manual reload.
      reveal_armed: parseBooleanInput(event.reveal_mode, false),
      // Live refresh (issue 1733, C5): the open gallery polls /photos/state
      // only when this is on.
      live_refresh: parseBooleanInput(event.live_refresh, false),
      // Media this viewer will see once the worker finishes it (issue 2263):
      // the open gallery polls /photos/state until it has landed.
      media_processing: mediaProcessing,
      // Videos ahead of photos (issue 2263); the client sorts the same way.
      videos_first: parseBooleanInput(event.videos_first, false),
      // Two-stage delivery (issue 1562): null for an ordinary gallery.
      delivery: hiddenForGuest ? null : guestDeliveryPayload(event, total),
      disable_right_click: parseBooleanInput(event.disable_right_click, false),
      watermark_downloads: parseBooleanInput(event.watermark_downloads, false),
      watermark_text: event.watermark_text,
      enable_devtools_protection: parseBooleanInput(event.enable_devtools_protection, false),
      use_canvas_rendering: parseBooleanInput(event.use_canvas_rendering, false),
      hero_logo_visible: resolveHeroLogoVisible(event.hero_logo_visible, globalHeroLogoVisible),
      hero_logo_size: event.hero_logo_size || globalLogoSize || 'medium',
      hero_logo_position: event.hero_logo_position || 'top',
      hero_logo_url: event.hero_logo_url || null,
      header_style: theme.header_style,
      hero_divider_style: theme.hero_divider_style,
      hero_image_anchor: event.hero_image_anchor || 'center',
      chapter_marker_style: chapterStyle,
      // Multilingual texts (issue 2550): mode, languages and, while the mode
      // is on, the title's and welcome message's texts per language.
      ...languageSettingsOf(event),
      ...(textTranslations ? { translations: textTranslations.event } : {}),
      default_photo_sort: event.default_photo_sort || 'upload_date_desc',
      // Photo sales: priced-gallery settings drive the
      // purchase buttons and the free quota in the gallery UI.
      is_priced: parseBooleanInput(event.is_priced, false),
      free_photo_count: Number(event.free_photo_count ?? 0),
      photo_price: event.photo_price != null ? Number(event.photo_price) : null,
      purchase_access_days: Number(event.purchase_access_days ?? 30),
      // The free quota applies ONCE per gallery via a one-time promo code
      // (gallery promo). Exposed when checkout is configured
      // in the store, so the UI never advertises a dead code.
      free_quota_available: await freeQuotaAvailable(event),
      promo_code: event.promo_code || null,
      promo_discount_ready: !!(event.promo_code && (checkout?.available.includes('stripe') || (checkout?.available.includes('snipcart') && isDiscountId(event.snipcart_discount_id)))
        && await require('../modules/photoSales/promoIdentity').emailReady()),
      // Promo banner override (#440). GalleryView has always read
      // promo_mode from THIS payload, but it was never sent — so every
      // per-event promo override silently resolved to 'inherit' and a
      // gallery set to 'off' still showed the global banner.
      promo_mode: event.promo_mode || 'inherit',
      promo_markdown: event.promo_markdown || null,
      // Info banner override (#932). GalleryAuthContext refreshes its cached
      // event from THIS payload, so the fields have to travel here — /info
      // alone isn't enough, the context stops reading it once the guest is
      // authenticated.
      info_mode: event.info_mode || 'inherit',
      info_markdown: event.info_markdown || null,
      // A limited gallery always streams its zip (routes/gallery/downloads.js),
      // and the client must fetch it rather than navigate to it so a refusal
      // can be shown instead of landing as a broken download.
      download_zip_ready: !eventQuota && !!(event.download_zip_path && event.download_zip_generated_at),
      // Mirror of the admin-side toggle so the lightbox can decide
      // whether to surface original camera filenames (#508).
      use_original_filenames: useOriginalFilenames,
      // Neutral photo labels (issue 1733, E6): guests see "Photo 12 of 84"
      // instead of a filename. Display only — `filename` stays in the photo
      // list below, because downloads are still named by it.
      neutral_photo_labels: parseBooleanInput(event.neutral_photo_labels, false),
      // First-visit walkthrough (issue 2551). The client never shows it in
      // an admin preview.
      walkthrough_enabled: parseBooleanInput(event.walkthrough_enabled, false),
      // Optional timestamp-first album drafts (#2251): lets the gallery view
      // skip fetching /album-drafts (and avoid a 403) when the flag is off.
      album_drafts_enabled: Boolean(await require('../middleware/requireFeatureFlag').isFeatureEnabled('albumDrafts')),
      // Share button: the gallery's own share link, as the admin hands it out
      // (public site URL, short form when that setting is on). It opens the
      // gallery no further than it already is: a password gallery still asks.
      // Only page 1 carries it (the client reads the event from page 1), the
      // embed (stillsOnly) drops it, and a gallery hidden until its reveal
      // gets none, so nobody shares a link to the "not yet" screen.
      share_url: (page === 1 && !stillsOnly && !hiddenForGuest)
        ? await galleryShareUrl(event, accessLevel)
        : null,
      // "People in this gallery" (#1074). False whenever the global flag
      // is off, detection is off for this event, or the photographer chose
      // to keep the strip to themselves — the frontend renders no face UI
      // at all in that case.
      people_enabled: peopleEnabled,
      // "Find my photos" with a selfie (issue 2355); never without people_enabled.
      selfie_search_enabled: selfieSearchEnabled,
      // Scene tags (issue 1733): the filter chips hang off this flag.
      tags_enabled: tagsEnabled,
      // Several categories per photo (issue 2742): the category filter then
      // takes more than one, and a photo must be in all of them.
      multi_category: multiCategory,
      ...protectionSettings
    },
    // Reveal mode (#838): the guest UI switches to the upload-only view
    // on this flag; reveal_at lets it show the scheduled time.
    hidden_until_reveal: hiddenForGuest,
    reveal_at: hiddenForGuest ? (event.reveal_at || null) : undefined,
    categories: categories,
    // Tags in use among the photos this viewer may see, with counts
    // (issue 1733). Absent unless tagging is on for the gallery.
    ...(tagsEnabled ? { tags: tagCounts } : {}),
    photos: photos.map(photo => {
      // Every protection level takes the JWT route. Under enhanced/maximum
      // this used to emit `/api/secure-images/.../{{token}}` and rely on the
      // frontend to mint a token and fill the placeholder; nothing in the
      // shipped frontend does (the service that could is imported nowhere),
      // so every still image at those levels answered 403 — the same failure
      // #1370 fixed for videos only. Enhanced and maximum are client-side
      // rendering modes (canvas, context-menu and shortcut guards); the bytes
      // come from the same authenticated route as at standard.
      const isVideo = photo.media_type === 'video'
        || (photo.mime_type && photo.mime_type.startsWith('video/'));
      // Watermark version (cache-busting) + admin-preview flag (#868). In
      // preview mode no gallery cookie is minted, so each <img> request must
      // re-assert the admin session — thread the flag onto every /api/gallery
      // image URL so the browser sends it (the admin_token cookie rides along
      // same-origin). A slideshow session's images name its own cookie the
      // same way (issue 2438): it lives apart from the guest cookie, and an
      // <img> has no other way to say which one it means.
      // An edited photo names its edit revision in every image
      // URL: the renditions are rebuilt under keys the routes cache by URL.
      const imgQuery = [
        wmVersion,
        adminPreview ? 'admin_preview=1' : '',
        accessLevel === 'slideshow' ? `${SLIDESHOW_QUERY_PARAM}=1` : '',
        photoEdits.editQuery(photo),
      ].filter(Boolean).join('&');
      const wmQuery = imgQuery ? `?${imgQuery}` : '';
      // The thumbnail route caches for half an hour and a rebuilt poster
      // lands under the same key, so the frame an admin picked for a video
      // (issue 2263, item 4) rides in the URL: a new pick is a new URL.
      // A photo's crop follows its focal point (issue 2377) under the same
      // key, so a moved point rides in the URL the same way.
      const photoFocalQuery = isVideo ? '' : focalQuery(photo);
      const posterQuery = isVideo && photo.poster_offset_seconds != null
        ? `?${[imgQuery, `poster=${photo.poster_offset_seconds}`].filter(Boolean).join('&')}`
        : photoFocalQuery ? `?${[imgQuery, photoFocalQuery].filter(Boolean).join('&')}` : wmQuery;
      // The hero crop follows the event's focal point (issue 1737) and the
      // hero route caches for an hour, so a non-centre anchor rides in the
      // URL: a changed anchor is a new URL, not a stale cached crop.
      const heroQuery = [imgQuery, heroAnchorQuery(event.hero_image_anchor)].filter(Boolean).join('&');
      const heroPosterQuery = isVideo && photo.poster_offset_seconds != null
        ? [heroQuery, `poster=${photo.poster_offset_seconds}`].filter(Boolean).join('&')
        : heroQuery;
      // Maximum protection caps the photo and preview routes (issue 2152):
      // a capped copy gets its own URL, so a browser never shows a cached
      // uncapped image for it after a level change, or the other way round.
      const capQuery = !isVideo && capsFullSizeView(event)
        ? `?${[imgQuery, `cap=${MAXIMUM_PROTECTION_CAP.tag}`].filter(Boolean).join('&')}`
        : wmQuery;
      const previewUrl = `/api/gallery/${slug}/preview/${photo.id}${capQuery}`;
      // A limited gallery withholds the original of every image it has not
      // granted yet (routes/gallery/media.js), so point straight at the
      // preview instead of at a redirect.
      const downloadDisabled = !parseBooleanInput(event.allow_downloads, true)
        || categoryBlocksDownloads(photo)
        || (photo.folder_id && blockedFolderIds.has(Number(photo.folder_id)));
      const originalWithheld = !isVideo && !adminPreview && (accessLevel === 'slideshow'
        || downloadDisabled || (withholdOriginals && !deliveredIds.has(Number(photo.id))));
      const photoUrl = originalWithheld
        ? previewUrl
        : `/api/gallery/${slug}/photo/${photo.id}${capQuery}`;

      return {
        id: photo.id,
        filename: photo.filename,
        // Raw camera filename (or null for pre-migration-062 uploads).
        // The lightbox renders it when `use_original_filenames` is on.
        original_filename: photo.original_filename || null,
        // The name the camera gave the file, written once at ingest and kept
        // across a replace (migration 193) — what the admin export uses to
        // find the master, so the guest filename list can use it too
        // (issue 1733, A3d).
        source_filename: photo.source_filename || null,
        url: photoUrl,
        // Videos are offered the thumbnail route even with no thumbnail_path
        // recorded yet (#1414). The route regenerates lazily, and for a video
        // it now produces a poster frame or the SVG placeholder rather than
        // failing — whereas a null here makes every grid layout fall back to
        // `thumbnail_url || url` and render the ORIGINAL VIDEO into an <img>,
        // which is both a broken tile and a full download of the file. Images
        // keep the old behaviour: for them the original is a usable fallback.
        thumbnail_url: (photo.thumbnail_path || isVideo)
          ? `/api/gallery/${slug}/thumbnail/${photo.id}${posterQuery}`
          : null,
        // Hero-optimized image URL (1920x1080) for full-width hero sections
        // A video's hero is its poster (the hero route redirects there), so
        // its URL names the frame pick too.
        hero_url: `/api/gallery/${slug}/hero/${photo.id}${heroPosterQuery ? `?${heroPosterQuery}` : ''}`,
        // Lightbox preview URL (#492). Only emitted when the admin
        // has flipped lightbox_preview_enabled — the frontend
        // lightbox reads preview_url with a fallback to url so
        // installs that haven't opted in keep loading the original
        // (current behaviour). Skipped for videos since they don't
        // get a preview tier; lightbox will use the original .url.
        preview_url: (lightboxPreviewEnabled || originalNeedsPreview(photo) || originalWithheld) && !isVideo
          ? previewUrl
          : null,
        // Slideshow source (#1015). Same preview tier, but emitted
        // unconditionally: the slideshow has no `url` fallback worth
        // taking (originals are projector-sized) and must never land on
        // `hero_url`, which is cover-cropped to 16:9 — that made the
        // "no crop" fit letterbox an already-cropped frame. The preview
        // route generates lazily and redirects to the original on any
        // failure, so this is safe even where no preview exists yet.
        slideshow_url: !isVideo
          ? previewUrl
          : null,
        // Full-resolution zoom (issue 1733): where the lightbox may load the
        // original once the viewer zooms in, null where it may not. Only a
        // hint; the route decides again on every request.
        // An original no browser renders (RAW, HEIC) is zoomed into once an
        // applied edit is what guests get: a JPEG.
        full_resolution_url: fullResolutionAllowed && !isVideo && !downloadDisabled
          && (!originalNeedsPreview(photo) || photoEdits.deliversAppliedEdit(photo))
          ? `/api/gallery/${slug}/photo/${photo.id}?${[imgQuery, 'zoom=1'].filter(Boolean).join('&')}`
          : null,
        type: photo.type,
        category_id: filterCategoryIdOf(photo),
        category_ids: filterCategoryIdsOf(photo),
        category_name: filterCategoryIdOf(photo) && categoryMap[photo.category_id] ? categoryMap[photo.category_id].name : null,
        // Per-category download permission (#640). Defaults true for photos
        // without a category or for categories that pre-date migration 135.
        // Since issue 1786 the folder chain counts too (inherited, the most
        // restrictive wins) — the download routes apply the same rule.
        // Several categories (issue 2742): any of them with downloads off.
        category_allow_downloads: !categoryBlocksDownloads(photo)
          && !(photo.folder_id && blockedFolderIds.has(Number(photo.folder_id))),
        // Folder (issue 1786); null = gallery root.
        folder_id: folderIdOf(photo),
        // Delivered as part of a first look (issue 1562); the badge stays.
        first_look: parseBooleanInput(photo.first_look, false),
        // Drawn as a larger tile (issue 2549); never the rating behind it.
        is_highlight: highlightIds.has(Number(photo.id)),
        category_slug: filterCategoryIdOf(photo) && categoryMap[photo.category_id] ? categoryMap[photo.category_id].slug : null,
        // Download limit (issue 1560): already granted, so downloading it
        // again costs nothing.
        download_granted: grantedIds.has(Number(photo.id)),
        // Photo sales: per-photo price override (null =
        // gallery default) for the purchase button.
        photo_price: photo.photo_price != null ? Number(photo.photo_price) : null,
        // Photo sales: the cart line's proof that its buyer passed this
        // gallery's access check (modules/photoSales/sellable.js). Only
        // sellable photos get one: no client-only photo, no video.
        sale_token: parseBooleanInput(event.is_priced, false) && isPhotoSellable(photo) ? signPhotoSale(photo.id) : null,
        size: photo.size_bytes == null ? null : Number(photo.size_bytes),
        // toIso: on SQLite installs rows written with a raw Date (e.g.
        // the pre-fix archive-restore path) hold epoch numbers — the
        // Timeline layout's parseISO() crashes on those (#485 class).
        uploaded_at: toIso(photo.uploaded_at),
        // The photographer's order (migration 406); null: not arranged.
        sort_order: photo.sort_order ?? null,
        // Image dimensions for layout calculations
        // The edited size for an edited photo.
        ...photoEdits.deliveredDimensions(photo),
        // Blurred tile placeholder (issue 1733): a base64 ThumbHash, or null.
        thumb_hash: withheldIds.has(photo.id) ? null : photo.thumb_hash || null,
        // Where a crop keeps the photo's subject (issue 2377), as fractions
        // of the image; null: the centre. The layouts apply it as CSS
        // object-position to any rendition (utils/focalPoint says why the
        // cover-cropped thumbnail needs no other value). Videos have none, nor
        // does any photo under a contain thumbnail (focalApplies).
        focal_point: isVideo || !focalApplies ? null : focalPointOf(photo),
        // EXIF capture date
        captured_at: toIso(photo.captured_at) || null,
        // Camera details (issue 1733, D1), only when the gallery shows them
        // to guests — the key is left out otherwise.
        ...(showExif ? { exif: parseStoredExif(photo.exif_json) } : {}),
        // Media type
        media_type: photo.media_type || null,
        mime_type: photo.mime_type || null,
        duration: photo.duration || null,
        // Adaptive stream (issue 1733): only when a ladder is published, and
        // only where playing it costs this viewer nothing. A video that
        // still takes a download slot is played the way it was (`url`), so
        // the lightbox's slot handling stays in one place. `v` names the
        // ladder, so a re-transcode is a new URL and never a cached segment
        // of the old one; the playlists pass the query on.
        hls_url: adaptiveStreaming && isVideo && accessLevel !== 'slideshow'
            && photo.hls_status === 'complete' && photo.hls_path
            && (!withholdOriginals || deliveredIds.has(Number(photo.id))
              || (photo.web_path && photo.web_status === 'complete' && !isRemuxWebKey(photo.web_path)))
          ? `/api/gallery/${slug}/hls/${photo.id}/master.m3u8?v=${String(photo.hls_path).slice(-12)}${adminPreview ? '&admin_preview=1' : ''}`
          : null,
        // Feedback data (hidden when show_feedback_to_guests is disabled)
        has_feedback: showFeedbackToGuests ? (commentMap[photo.id] > 0 || photo.average_rating > 0 || photo.like_count > 0) : false,
        average_rating: showFeedbackToGuests ? (photo.average_rating || 0) : 0,
        comment_count: showFeedbackToGuests ? (commentMap[photo.id] || 0) : 0,
        like_count: showFeedbackToGuests ? (photo.like_count || 0) : 0,
        // Per-viewer flag (#590 follow-up) — true when this viewer has
        // an active like row for this photo, false otherwise. Lets the
        // grid seed its lifted likedPhotoIds correctly on hard refresh.
        // Survives show_feedback_to_guests being off (#1286): the viewer's
        // own heart is theirs, and the like_count beside it stays hidden.
        is_liked: likedPhotoIds.has(photo.id),
        // The viewer's own star rating (issue 1733), 1-5 or null. Null
        // whenever ratings are off for the event, not just when unrated.
        my_rating: myRatingByPhoto[photo.id] || null,
        favorite_count: showFeedbackToGuests ? (photo.favorite_count || 0) : 0,
        // Colour labels (#1044). The COUNT is aggregate data and follows
        // show_feedback_to_guests like its siblings; the viewer's OWN label
        // is not aggregate and must survive with sharing off, otherwise the
        // grid badge disappears on refresh for the very guest who set it.
        color_label_count: showFeedbackToGuests ? (photo.color_label_count || 0) : 0,
        my_color_label: myColorLabelByPhoto[photo.id] || null,
        // Distinct colours other viewers put on this photo (#1178), so the
        // grid can show them beside the viewer's own badge. Empty with
        // sharing off — it is other people's feedback.
        other_color_labels: otherColorLabelsByPhoto[photo.id] || [],
        // Approve / reject (issue 744): the tallies are aggregate data and
        // follow show_feedback_to_guests; the viewer's own decision and
        // reason do not, like my_color_label.
        approved_count: showFeedbackToGuests ? (photo.approved_count || 0) : 0,
        rejected_count: showFeedbackToGuests ? (photo.rejected_count || 0) : 0,
        my_decision: myDecisionByPhoto[photo.id]?.decision || null,
        my_decision_reason: myDecisionByPhoto[photo.id]?.reason || null,
        // People in this photo (#1074). Empty array when the feature is
        // off for this event or hidden from guests, so the frontend has
        // one shape to handle. Riding along on this payload is what keeps
        // face filtering client-side and instant, like the category and
        // liked/rated filters.
        person_ids: personIdsByPhoto.get(photo.id) || [],
        // Scene tags of this photo (issue 1733), best first. The key is left
        // out while tagging is off for the gallery.
        ...(tagsEnabled ? { tag_keys: tagKeysByPhoto.get(Number(photo.id)) || [] } : {}),
        // Photo credit (#1561), only when the viewer may see names — the key is
        // left out otherwise rather than sent as null. `uploaded_by_guest`
        // lets the "By" filter tell a nameless guest upload from the
        // photographer's own photos.
        ...(creditsVisible ? {
          credit_name: (isClient || creditVisibleToGuest(photo)) ? (photo.credit_name || null) : null,
          uploaded_by_guest: photo.uploaded_by === 'guest',
        } : {}),
        // Visibility (only included for clients)
        ...(isClient ? { visibility: photo.visibility || 'visible' } : {})
      };
    })
  };
}
module.exports = { getGalleryPhotos, getGalleryPhotoState, hasMediaProcessing, galleryListQuery };
