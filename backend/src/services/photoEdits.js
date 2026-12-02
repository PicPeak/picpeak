/**
 * Non-destructive photo edits (issue 2619).
 *
 * An edit is a small JSON parameter set on the photo row (photos.edit_params,
 * see utils/photoEditMath.js); the original file is never rewritten. What
 * guests see and download is a full-size JPEG rendered from the original and
 * the params, stored under `edits/` and named in photos.edit_render_path. It
 * is a cache: rendered when an edit is saved, and again whenever it is
 * missing (a restore, an import, a lost file) through ensureEditedSource, so
 * archives and backups only need to carry the params.
 *
 * Every guest-facing reader goes through one of two doors:
 *   - the rendition code (thumbnails, previews, heroes, tiers) asks
 *     ensureEditedSource for the file to cut from;
 *   - the download and delivery routes take deliveredPhoto(photo), a copy of
 *     the row that names the edited file (resolvePhotoStorageKey honours it),
 *     a JPEG type and a `.jpg` name.
 * Internal readers (backups, archives, faces, hashes, the admin's original
 * download) keep resolving the original from the row as before.
 *
 * photos.edit_rev counts saves; edit_applied_rev is the revision whose
 * renditions are in place. Saving bumps edit_rev and asks the background pass
 * (photoEditPass.js) to render the file, rebuild the renditions, drop the watermark copy
 * and the prebuilt gallery ZIP, then raise edit_applied_rev. The queue is the
 * rows themselves, so a restart resumes it, and every step is guarded by the
 * revision it was started for: a save that lands meanwhile wins, and a
 * render of the older revision drops its own file instead of being recorded.
 *
 * Existing edits keep applying while the photoEditor feature flag is off;
 * the flag only hides the editor.
 *
 * The code lives in these files. This one holds saving an edit, a photo's
 * edit files, and the default develop of RAW uploads, and is the door other
 * modules come through. photoEditState.js: what the columns mean and what
 * holds between them. photoEditRows.js: a row as one of its revisions.
 * photoEditRender.js: the render. photoEditDelivery.js: the row as guests
 * receive it. photoEditPass.js: the background pass. photoEditDuplicate.js:
 * an edit saved onto a copy of the photo. photoEditFilters.js: the filters.
 *
 * Tunables (env, all optional):
 *   PHOTO_EDIT_MAX_PIXELS        default 36000000, the largest edited render
 *                                (a larger source is scaled down on decode)
 *   PHOTO_EDIT_JPEG_QUALITY      default 92, the edited JPEG's quality
 *   PHOTO_EDIT_RETOUCH_MAX_MB    default 512, the memory one spot's heal or
 *                                clone may take (more: edit_error 'retouch')
 *   PREVIEW_REGEN_CONCURRENCY    photos applied at once (default 1), shared
 *                                with the preview regeneration
 *   PHOTO_EDIT_DELAY_MS          default 5000, wait after boot
 */

const { db } = require('../database/db');
const logger = require('../utils/logger');
const math = require('../utils/photoEditMath');
const { getStorage } = require('./storage');
const { livePhotos } = require('../utils/photoVisibility');
const editState = require('./photoEditState');
// The modules this one is made of; what other code calls of them is
// re-exported below, so `require('./photoEdits')` stays the one door.
const {
  EDIT_COLUMNS, EDIT_FILE_COLUMNS, SOURCE_COLUMNS, maxPixels, isVideoRow, renditionView, renditionRequestRow, withheldFromGuests, withEditColumns, sourceTag,
  paramsOf, appliedParamsOf, isEdited, isRenderKeyOf, storedEditParams, retouchFrame, retouchRefusal,
} = require('./photoEditRows');
const { withOriginal, renderEditedJpeg, originalPreviewJpeg, ensureEditedSource } = require('./photoEditRender');
const {
  deliveredPhoto, deliveredForArchive, namedAsDelivered, deliversAppliedEdit, appliedEditDelivered, watermarkCopyCurrent, deliveredDimensions, editQuery, editVersionStale, editCacheControl,
} = require('./photoEditDelivery');
const { focalAfterEdit, historicalTierKeys, applyPhoto, runPass, start, stop, requestPass, hasFailed, isRecovering, retry } = require('./photoEditPass');
const { duplicatePhoto } = require('./photoEditDuplicate');

// Photos a default develop saves in one transaction.
const DEVELOP_CHUNK = 200;
/**
 * Save edits: `changes` is [{ photo, params }] with params validated (null
 * resets). One transaction, every row's revision bumped; the background pass
 * renders and rebuilds. Returns the new revisions by photo id.
 *
 * `onlyUnedited`: write only while the row is still the unedited one `photo`
 * was read as (no edit, the same revision); a row that changed meanwhile is
 * left alone and missing from the result. The default RAW develop is queued
 * from such an earlier read and must never replace an edit saved since.
 *
 * A change with `merge(current)` (a batch copy of some parts) has its params
 * worked out here, from the row as it is inside the transaction (locked on
 * PostgreSQL; SQLite has one writer): a save that landed after the caller
 * read the photo keeps the parts the copy was not asked to change. `merge`
 * returns `{ params }`, or `{ error }` when the copy no longer fits the
 * edit as it is now: that photo is left alone and its id and reason go into
 * `refused` (a Map the caller passes), never into the revisions.
 */
async function saveEdits(changes, { onlyUnedited = false, refused = null } = {}) {
  const revisions = {};
  await db.transaction(async (trx) => {
    for (const change of changes) {
      let { photo, params: asked } = change;
      if (change.merge) {
        const read = trx('photos').where({ id: photo.id });
        if (trx.client.config.client === 'pg') read.forUpdate();
        const current = await read.first();
        if (!current) continue;
        const merged = change.merge(current);
        if (!merged || merged.error) {
          refused?.set(Number(photo.id), merged?.error || 'The copy does not fit this photo\'s edit any more');
          continue;
        }
        photo = current;
        asked = merged.params;
      }
      // As every writer stores an edit (photoEditRows.storedEditParams).
      const next = storedEditParams(photo, asked);
      const update = {
        edit_params: next ? math.canonicalJson(next) : null,
        edit_rev: trx.raw('edit_rev + 1'),
        edit_width: null,
        edit_height: null,
      };
      if (next && photo.width > 0 && photo.height > 0) {
        // The shape guests are shown until the render lands with its exact size.
        const size = math.outputSize(next, Number(photo.width), Number(photo.height), { maxPixels: maxPixels() });
        update.edit_width = size.width;
        update.edit_height = size.height;
      }
      // The focal point stays the one of the applied picture, which the
      // previews keep showing; the pass moves it with the geometry when it
      // applies the revision (applyPhoto).
      const target = trx('photos').where({ id: photo.id });
      if (onlyUnedited) target.whereNull('edit_params').where('edit_rev', Number(photo.edit_rev) || 0);
      if (!(await target.update(update))) continue;
      const row = await trx('photos').where({ id: photo.id }).first('edit_rev');
      revisions[photo.id] = Number(row.edit_rev);
      editState.checkWritten({ ...photo, ...update, edit_rev: row.edit_rev }, 'a save');
    }
  });
  // The prebuilt download-all ZIP holds the saved edits' renders: it goes now,
  // not when the render lands, which may never happen if it keeps failing.
  const zip = require('./downloadZipService');
  const events = new Set(changes.filter(({ photo }) => revisions[photo.id] !== undefined).map(({ photo }) => Number(photo.event_id)));
  for (const eventId of events) await zip.invalidateIfBuilt(eventId).catch(() => {});
  requestPass();
  return revisions;
}

/**
 * Every edit cache file of a photo row: its edited render and, for a RAW,
 * its develop preview. Read from the row before the row goes (a gallery
 * delete collects them ahead of its transaction).
 */
function editCacheKeys(photo) {
  if (!photo) return [];
  // The tiers of the edit's revisions too: a reset still waiting for the
  // background pass has not dropped them yet.
  const keys = Number(photo.edit_rev) > 0 ? historicalTierKeys(photo) : [];
  for (const column of EDIT_FILE_COLUMNS) {
    if (isRenderKeyOf(photo, photo[column]) && !keys.includes(photo[column])) keys.push(photo[column]);
  }
  const rawDevelop = require('./rawDevelop');
  if (rawDevelop.isRawPhoto(photo)) keys.push(rawDevelop.previewKey(photo));
  return keys;
}

/** Remove a photo's edit cache files (photo delete, archive, replace). Best effort. */
async function deleteEditedRender(photo) {
  if (!photo) return;
  for (const key of editCacheKeys(photo)) {
    await getStorage().delete(key).catch((err) => {
      logger.warn(`Could not remove the edit file ${key} of photo ${photo.id}: ${err.message}`);
    });
  }
}

const AUTO_DEVELOP_SETTING = 'photo_editor_auto_develop_raw';

/** Whether new RAW uploads are developed with the default look (off by default: CPU). */
async function autoDevelopEnabled() {
  const value = await require('../utils/appSettings').getAppSetting(AUTO_DEVELOP_SETTING, false);
  return value === true || value === 'true' || value === 1;
}

/** Those of `photos` a default develop would take: RAW photos without an edit. */
async function undevelopedRaws(photos) {
  const rawDevelop = require('./rawDevelop');
  const raws = [];
  for (const photo of photos) {
    if (!isVideoRow(photo) && !paramsOf(photo) && await rawDevelop.isRawSource(photo)) raws.push(photo);
  }
  return raws;
}

/**
 * Queue the default develop for RAW photos that have no edit yet (the batch
 * action and, when the setting is on, every finished RAW upload). Their
 * guests then get a JPEG developed from the sensor data instead of the
 * camera's embedded preview. Returns the ids queued.
 */
async function queueDefaultDevelop(photos) {
  const changes = (await undevelopedRaws(photos)).map((photo) => ({ photo, params: { ...math.DEFAULT_PARAMS, develop: true } }));
  // Over the unedited row as read here only: an edit saved meanwhile stays.
  // In bounded transactions: "develop all" can name a whole large gallery.
  const queued = [];
  for (let i = 0; i < changes.length; i += DEVELOP_CHUNK) {
    const part = changes.slice(i, i + DEVELOP_CHUNK);
    const revisions = await saveEdits(part, { onlyUnedited: true });
    queued.push(...part.map((change) => change.photo.id).filter((id) => revisions[id] !== undefined));
  }
  return queued;
}

/**
 * After an upload finished processing: the edit pass is woken for an edit
 * the photo already has (a "save as duplicate" copy is inserted with its
 * edit, which the pass applies only once the photo is processed), and a
 * RAW gets its default develop when the studio asked for that. Every way a
 * photo comes in calls it (upload, folder watch, S3 and share imports, an
 * approved guest upload). Never fails the upload: what goes wrong is
 * logged, and the photo can be developed from the editor.
 */
async function afterUpload(photoId) {
  try {
    const photo = await livePhotos(db).where({ id: photoId }).first();
    if (photo && Number(photo.edit_rev) > Number(photo.edit_applied_rev)) require('./photoEditPass').requestPass();
    if (!(await autoDevelopEnabled())) return;
    if (!(await require('../middleware/requireFeatureFlag').isFeatureEnabled('photoEditor'))) return;
    // Without LibRaw a develop cannot be made (the render refuses it).
    if (!(await require('./rawDevelop').isAvailable())) return;
    // A guest upload held for review is developed once approved
    // (uploadReviewService.moderatePhotos), not before: one that is rejected
    // never costs the render.
    if (photo && !photo.moderation_status) await queueDefaultDevelop([photo]);
  } catch (err) {
    logger.warn(`Could not queue photo ${photoId} for its RAW develop: ${err.message}`);
  }
}

module.exports = {
  EDIT_COLUMNS,
  SOURCE_COLUMNS,
  sourceTag,
  withEditColumns,
  paramsOf,
  appliedParamsOf,
  isVideoRow,
  isEdited,
  isRenderKeyOf,
  renderEditedJpeg,
  originalPreviewJpeg,
  ensureEditedSource,
  deliveredPhoto,
  deliversAppliedEdit,
  appliedEditDelivered,
  renditionView,
  renditionRequestRow,
  storedEditParams,
  retouchFrame,
  retouchRefusal,
  withheldFromGuests,
  EDIT_FILE_COLUMNS,
  deliveredForArchive,
  namedAsDelivered,
  deliveredDimensions,
  editQuery,
  editVersionStale,
  editCacheControl,
  watermarkCopyCurrent,
  focalAfterEdit,
  saveEdits,
  duplicatePhoto,
  editCacheKeys,
  deleteEditedRender,
  AUTO_DEVELOP_SETTING,
  autoDevelopEnabled,
  undevelopedRaws,
  queueDefaultDevelop,
  afterUpload,
  withOriginal,
  applyPhoto,
  runPass,
  start,
  stop,
  requestPass,
  hasFailed,
  isRecovering,
  retry,
};
