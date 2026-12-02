/**
 * The background pass that applies saved photo edits (issue 2619): renders
 * the revision, builds its renditions beside the live ones, and moves the
 * row to it in one write. The queue is the rows themselves. Part of
 * photoEdits.js, which re-exports what other modules call.
 */

const pLimit = require('p-limit');
const { db } = require('../database/db');
const logger = require('../utils/logger');
const math = require('../utils/photoEditMath');
const { getStorage } = require('./storage');
const { livePhotos, wherePhotoProcessed } = require('../utils/photoVisibility');
const { createInterruptibleSleep } = require('../utils/interruptibleSleep');
const { intEnv } = require('../utils/intEnv');
const editState = require('./photoEditState');
const maintenanceJobs = require('./maintenanceJobState');
const loadGovernor = require('./loadGovernor');
const { watermarkCopyCurrent } = require('./photoEditDelivery');
const { ensureEditedSource } = require('./photoEditRender');
const { concurrency, paramsOf, appliedParamsOf, dropRender } = require('./photoEditRows');

const JOB_NAME = 'photo_edit_apply';
// Rows one query of the pass takes.
const BATCH = 100;
// Times one row's apply is tried in a pass while its live renditions change under it.
const APPLY_ATTEMPTS = 2;

// How many revisions back the tiers of past edits are looked for.
const TIER_HISTORY = 50;

// The pass looks again this often without being asked: failed rows are
// tried again, and a replica holding the claim is waited out.
const RETRY_MS = 10 * 60 * 1000;

const roundPoint = (value) => Math.round(Math.min(1, Math.max(0, value)) * 1000) / 1000;

/**
 * The focal columns after the geometry changes from `before` to `after`. A
 * point set by hand is carried to where it is in the new image (clamped to
 * it); a detected one is cleared so the rebuild detects it again on the
 * edited image. Undefined when nothing moved.
 */
function focalAfterEdit(photo, before, after) {
  const geometry = (p) => JSON.stringify(math.GEOMETRY_KEYS.map((key) => (p ? p[key] : math.DEFAULT_PARAMS[key])));
  if (geometry(before) === geometry(after)) return undefined;
  if (photo.focal_x == null || photo.focal_y == null || photo.focal_source !== 'manual'
      || !(photo.width > 0) || !(photo.height > 0)) {
    return photo.focal_source === 'manual' || photo.focal_x != null
      ? { focal_x: null, focal_y: null, focal_source: null }
      : undefined;
  }
  const w = Number(photo.width);
  const h = Number(photo.height);
  let point = { x: Number(photo.focal_x), y: Number(photo.focal_y) };
  if (before) point = math.mapPointFromEdited(before, w, h, point);
  if (after) point = math.mapPointToEdited(after, w, h, point);
  return { focal_x: roundPoint(point.x), focal_y: roundPoint(point.y), focal_source: 'manual' };
}

/** The thumbnail tiers a row's current focal point names: the original's and every revision's still around. */
function tierKeysAtCurrentPoint(photo) {
  const imageProcessor = require('./imageProcessor');
  return [...imageProcessor.thumbnailTierKeys({ ...photo, edit_params: null }), ...historicalTierKeys(photo)];
}

/** Rows whose renditions are behind their edit. */
function pendingRows() {
  return wherePhotoProcessed(livePhotos(db))
    .join('events', 'photos.event_id', 'events.id')
    // A newer save, or an applied edit whose render was lost (markRenderLost).
    .where((q) => q.whereRaw('photos.edit_rev > photos.edit_applied_rev')
      .orWhere((lost) => lost.whereRaw('photos.edit_rev = photos.edit_applied_rev')
        .whereNotNull('photos.edit_applied_params').whereNull('photos.edit_applied_render_path')))
    .where(function () {
      this.where('events.is_archived', false).orWhereNull('events.is_archived');
    });
}

/**
 * Delete the renditions a pass staged and did not record (applyPhoto): a
 * key in its rendition's own namespace that no row names, and not the live
 * one. Best effort.
 */
async function dropStaged(stage, live) {
  const { isPresentationRenditionKey } = require('./galleryAssetPolicy');
  const kinds = { thumbnail_path: 'thumbnail', preview_path: 'preview', hero_path: 'hero' };
  for (const [column, kind] of Object.entries(kinds)) {
    const key = stage.values[column];
    if (!key || key === live[column] || !isPresentationRenditionKey(key, kind)) continue;
    try {
      if (await db('photos').where(column, key).first('id')) continue;
      await getStorage().delete(key);
    } catch (err) {
      logger.warn(`Photo edit: could not remove the staged ${kind} ${key}: ${err.message}`);
    }
  }
}

/**
 * The responsive tiers of every revision but the row's current one: a
 * tier's key names the revision it was cut from (imageProcessor versionTag),
 * so the old ones would otherwise stay in storage for good. Dropped once
 * the row's revision is applied.
 */
function staleTierKeys(row) {
  const keys = new Set(historicalTierKeys(row, { upTo: Number(row.edit_rev) - 1 }));
  if (paramsOf(row)) {
    const imageProcessor = require('./imageProcessor');
    const original = { ...row, edit_params: null };
    for (const key of [...imageProcessor.thumbnailTierKeys(original), ...imageProcessor.previewTierKeys(original)]) keys.add(key);
  }
  return [...keys];
}

// Any edit stands in for the one a past revision had: tier keys name the
// revision, not the settings, so this is enough to list them after a reset
// cleared the params.
const PAST_EDIT = math.canonicalJson({ ...math.DEFAULT_PARAMS, develop: true });

/**
 * Tier keys revisions of the edit may have left: from the one whose
 * renditions were last in place up to `upTo` (at most 50 back).
 */
function historicalTierKeys(row, { upTo = Number(row.edit_rev) } = {}) {
  const imageProcessor = require('./imageProcessor');
  const keys = [];
  const from = Math.max(1, Number(row.edit_applied_rev) || 0, upTo - TIER_HISTORY);
  for (let r = from; r <= upTo; r++) {
    const view = { ...row, edit_rev: r, edit_params: PAST_EDIT };
    keys.push(...imageProcessor.thumbnailTierKeys(view), ...imageProcessor.previewTierKeys(view));
  }
  return keys;
}

/** Drop a pre-generated watermark copy that shows another revision. */
async function dropWatermarkCopy(row) {
  if (!row.watermark_path || watermarkCopyCurrent(row, row.watermark_path) && paramsOf(row)) return;
  const cleared = await db('photos').where({ id: row.id, watermark_path: row.watermark_path })
    .update({ watermark_path: null, watermark_generated_at: null });
  if (cleared && !(await db('photos').where({ watermark_path: row.watermark_path }).first('id'))) {
    await require('./watermarkService').deleteWatermarkFile(row.watermark_path);
  }
}

// The step a render failed at, when it is one the admin can act on: the
// RAW develop without LibRaw here, or a retouch over the memory budget.
const failureStep = (err) => ({ RAW_DEVELOP_UNAVAILABLE: 'develop', RETOUCH_TOO_LARGE: 'retouch' })[err.code] || null;

/**
 * Bring one row's renditions to its edit revision. True when done (or
 * superseded), otherwise a short code for what failed (edit_error).
 * `references` is the pass's rendition owner index (renditionRefresh), read
 * once a pass rather than once a photo.
 */
async function applyPhoto(photo, references) {
  const rev = Number(photo.edit_rev);
  try {
    let row = await db('photos').where({ id: photo.id }).first();
    if (!row || Number(row.edit_rev) !== rev) return true;
    // Applied already, its render lost (markRenderLost): rendered again and
    // recorded for both columns; the renditions are left as they are.
    if (Number(row.edit_applied_rev) === rev) {
      if (!paramsOf(row)) return true;
      const rendered = await ensureEditedSource(row, { retryFailed: true }).catch((err) => {
        if (err.code === 'PHOTO_GONE') return 'gone';
        logger.warn(`Photo edit: the lost render of photo ${photo.id} revision ${rev} could not be made: ${err.message}`);
        return failureStep(err);
      });
      if (rendered === 'develop' || rendered === 'retouch') return rendered;
      if (!rendered) return 'render';
      if (rendered !== 'gone') {
        // Made again: a failure recorded for it on an earlier pass is over,
        // and an archive built while it was missing went out without it.
        await db('photos').where({ id: photo.id, edit_rev: rev, edit_failed_rev: rev }).update({ edit_failed_rev: null, edit_error: null });
        await require('./downloadZipService').invalidateIfBuilt(Number(row.event_id));
      }
      return true;
    }
    if (paramsOf(row)) {
      const rendered = await ensureEditedSource(row, { retryFailed: true }).catch((err) => {
        // Deleted meanwhile: nothing left to apply, and no failure to record.
        if (err.code === 'PHOTO_GONE') return 'gone';
        logger.warn(`Photo edit: photo ${photo.id} revision ${rev} could not be rendered: ${err.message}`);
        return failureStep(err);
      });
      if (rendered === 'gone') return true;
      if (rendered === 'develop' || rendered === 'retouch') return rendered;
      if (!rendered) return 'render';
    } else if (row.edit_render_path) {
      // A reset: the original is what guests get once it is applied. The
      // applied revision's render stays until then (renditions are cut from it).
      const cleared = await db('photos').where({ id: row.id, edit_rev: rev, edit_render_path: row.edit_render_path })
        .update({ edit_render_path: null, edit_width: null, edit_height: null });
      if (cleared && row.edit_render_path !== row.edit_applied_render_path) await dropRender(row, row.edit_render_path);
    }
    row = await db('photos').where({ id: photo.id }).first();
    if (!row || Number(row.edit_rev) !== rev) return true;
    // Listed now, dropped once applied: guests are served the applied
    // revision's tiers until then.
    const staleTiers = staleTierKeys(row);
    // Twice at most: the live renditions may change meanwhile (a guest's
    // request rebuilding a lost one for the applied revision); then the new
    // ones are built again before the revision is applied.
    const renditionRefresh = require('./renditionRefresh');
    for (let attempt = 0; attempt < APPLY_ATTEMPTS; attempt++) {
      // The renditions of the revision being applied, cut from its own render
      // (the 'current' view, not the applied view guests' requests get) and
      // staged: built beside the live ones, which stay until the revision is
      // applied, so URL, pixels, size and boxes move together.
      const stage = { values: {}, drops: [] };
      const live = {
        thumbnail_path: row.thumbnail_path ?? null, preview_path: row.preview_path ?? null, hero_path: row.hero_path ?? null,
        focal_x: row.focal_x ?? null, focal_y: row.focal_y ?? null, focal_source: row.focal_source ?? null,
      };
      // The focal point moved with the geometry, from the applied picture to
      // this revision's: the new renditions are cut around it, and it is
      // recorded with them.
      const focal = focalAfterEdit(row, appliedParamsOf(row), paramsOf(row));
      let advanced = 0;
      try {
        const building = editState.withContext({ ...row, ...(focal || {}) }, { view: 'current', retryFailed: true, stage });
        if (!(await renditionRefresh.refreshPhoto(building, references))) {
          return 'renditions';
        }
        await dropWatermarkCopy(row);
        const zip = require('./downloadZipService');
        await zip.invalidateIfBuilt(Number(row.event_id));
        // One write: the new renditions, the applied edit, its size and render.
        // Fenced on the revision applied before and on the live renditions as
        // they were read, so nothing recorded meanwhile is overwritten.
        const appliedNow = {
          edit_applied_rev: rev, edit_applied_params: row.edit_params || null,
          edit_applied_width: row.edit_params ? row.edit_width : null, edit_applied_height: row.edit_params ? row.edit_height : null,
          edit_applied_render_path: row.edit_params ? row.edit_render_path : null,
          edit_failed_rev: null, edit_error: null,
        };
        advanced = await db('photos')
          .where({ id: row.id, edit_rev: rev, edit_applied_rev: Number(row.edit_applied_rev) || 0, ...live })
          // A point detected on the new thumbnail wins over the cleared one.
          // A duplicate held back until its edit is in place is shown by the
          // same write (photoEditDuplicate.js): nothing after it can leave it held.
          .update({ ...(focal || {}), ...stage.values, ...appliedNow, edit_reveal: false });
        if (advanced) editState.checkWritten({ ...row, ...appliedNow }, 'an apply');
      } finally {
        // Not recorded (failed, superseded, or an error): the renditions it
        // staged are nobody's.
        if (!advanced) await dropStaged(stage, live);
      }
      if (advanced) {
        // Again, now that the revision is applied: an archive whose build
        // began after the drop above packed the pictures of the revision
        // before, and nothing else would ever drop it.
        await require('./downloadZipService').invalidateIfBuilt(Number(row.event_id));
        const storage = getStorage();
        // What the revision applied before showed: its renditions, tiers and render.
        for (const [column, oldKey, newKey] of stage.drops) await renditionRefresh.dropSuperseded(row, column, oldKey, newKey, references);
        // Tier keys name the focal point: those cut at a point that moved are
        // reached by no key the row gives any more.
        const written = { ...live, ...(focal || {}), ...stage.values };
        const moved = written.focal_x !== live.focal_x || written.focal_y !== live.focal_y || written.focal_source !== live.focal_source;
        await Promise.all([...staleTiers, ...(moved ? tierKeysAtCurrentPoint(row) : [])].map((key) => storage.delete(key).catch(() => {})));
        const previous = row.edit_applied_render_path;
        if (previous !== row.edit_render_path) await dropRender(row, previous);
        return true;
      }
      row = await db('photos').where({ id: photo.id }).first();
      if (!row || Number(row.edit_rev) !== rev) return true;
    }
    return 'renditions';
  } catch (err) {
    logger.warn(`Photo edit: photo ${photo.id} revision ${rev} could not be applied: ${err.message}`);
    return 'error';
  }
}

let running = false;

// The pass collects unused LUT rows at most this often in a process.
const LUT_SWEEP_MS = 6 * 3600 * 1000;
let lastLutSweep = 0;

let loop = null;

let waits = null;

let rerunRequested = false;

async function runPass({ active = () => running, sleep = (ms) => waits.sleep(ms) } = {}) {
  await maintenanceJobs.ensure(JOB_NAME);
  const token = await maintenanceJobs.claim(JOB_NAME);
  if (!token) return 'busy';
  const lease = maintenanceJobs.startLeaseKeeper(JOB_NAME, token);
  const counts = { applied: 0, failed: 0 };
  const limit = pLimit(concurrency());
  const references = require('./renditionRefresh').createReferenceIndex();
  try {
    let lastId = 0;
    while (active()) {
      if (lease.lost()) break;
      const batch = await pendingRows().where('photos.id', '>', lastId).orderBy('photos.id').limit(BATCH)
        .select('photos.id', 'photos.edit_rev', 'photos.event_id');
      if (!batch.length) break;
      lastId = batch[batch.length - 1].id;
      await Promise.all(batch.map((photo) => limit(async () => {
        if (!active() || lease.lost()) return;
        const outcome = await applyPhoto(photo, references);
        if (outcome === true) {
          counts.applied++;
        } else {
          counts.failed++;
          // On the row, not in memory: every replica reports it, and a retry
          // on any of them clears it. Tried again on later passes anyway.
          // Written only when it is new (another revision or reason, or the
          // first since a success cleared it): a retry that fails the same
          // way changes nothing, so it drops no archive either.
          const failure = { edit_failed_rev: Number(photo.edit_rev), edit_error: outcome };
          const recorded = await db('photos').where({ id: photo.id, edit_rev: Number(photo.edit_rev) })
            .where((q) => q.whereNull('edit_failed_rev').orWhereNot('edit_failed_rev', failure.edit_failed_rev)
              .orWhereNull('edit_error').orWhereNot('edit_error', outcome))
            .update(failure)
            .catch((err) => logger.warn(`Photo edit: could not record the failure of photo ${photo.id}: ${err.message}`));
          if (recorded) editState.checkWritten({ ...photo, ...failure }, 'a recorded failure');
          // A failed crop or turn withholds the photo from guests: an archive
          // prepared with its old pictures goes as when the edit was saved
          // (download jobs check it per photo, downloadJobService).
          if (recorded) await require('./downloadZipService').invalidateIfBuilt(Number(photo.event_id)).catch(() => {});
        }
        const wait = loadGovernor.bulkDelayMs();
        if (wait) await sleep(wait);
      })));
    }
    if (counts.applied || counts.failed) logger.info(`Photo edits: ${counts.applied} applied, ${counts.failed} failed (retried later)`);
    // Now and then, under this pass's claim: the LUT rows nothing names any more (photoEditFilters.collectLuts).
    if (active() && !lease.lost() && Date.now() - lastLutSweep >= LUT_SWEEP_MS) {
      lastLutSweep = Date.now();
      const removed = await require('./photoEditFilters').collectLuts()
        .catch((err) => { logger.warn(`Photo edits: the LUT clean-up failed: ${err.message}`); return []; });
      if (removed.length) logger.info(`Photo edits: ${removed.length} unused filter LUT(s) removed`);
    }
    return counts;
  } finally {
    lease.stop();
    // Released whatever happened, as renditionRefresh does: a pass that
    // threw would otherwise keep every replica 'busy' until the lease is stale.
    await maintenanceJobs.release(JOB_NAME, token, counts).catch(() => {});
  }
}

async function runLoop() {
  await waits.sleep(intEnv('PHOTO_EDIT_DELAY_MS', 5000));
  while (running) {
    rerunRequested = false;
    try {
      await runPass();
    } catch (err) {
      logger.error('Photo edit pass failed', { error: err.message });
    }
    if (!running) return;
    if (rerunRequested) continue;
    // Idle until a save asks again.
    await waits.sleep(RETRY_MS);
  }
}

function start() {
  if (loop) return;
  running = true;
  waits = createInterruptibleSleep();
  const current = runLoop()
    .catch((err) => logger.error('Photo edit loop crashed', { error: err.message }))
    .finally(() => {
      if (loop === current) {
        loop = null;
        running = false;
      }
    });
  loop = current;
}

function stop() {
  if (!loop) return Promise.resolve();
  running = false;
  waits.cancel();
  return loop;
}

/** Run a pass now: wake the idle loop (or start it). */
function requestPass() {
  if (!loop) {
    if (process.env.NODE_ENV === 'test') return;
    start();
    return;
  }
  rerunRequested = true;
  // Wake an idle loop: replace its sleeper (a cancelled one only wakes).
  const previous = waits;
  waits = createInterruptibleSleep();
  previous.cancel();
}

/**
 * Whether the pass failed on this photo's latest save (it is tried again
 * later): to apply it, or, applied, to make its lost render again. The
 * admin listing reports it apart from a pending save, so the editor can
 * offer a retry and the grid stops polling for it.
 */
function hasFailed(photo) {
  // Only a recorded failure of an edited revision: a photo never edited has
  // revision 0 and no failure (Number(null) would read as revision 0).
  if (photo.edit_failed_rev == null) return false;
  const rev = Number(photo.edit_rev) || 0;
  if (rev < 1 || Number(photo.edit_failed_rev) !== rev) return false;
  const applied = Number(photo.edit_applied_rev) || 0;
  // Behind as pendingRows has it: a save not applied yet, or an applied edit
  // (not a reset) whose render was lost.
  return rev > applied || (rev === applied && photo.edit_applied_params != null && !photo.edit_applied_render_path);
}

/**
 * Whether the pass is to make the lost render of this photo's applied edit
 * again, with no failure recorded for it: as good as pending for the admin's
 * list (the event page keeps reading it until the render is made or fails
 * again), though both revisions are the same.
 */
function isRecovering(photo) {
  const rev = Number(photo.edit_rev) || 0;
  return rev >= 1 && rev === (Number(photo.edit_applied_rev) || 0) && photo.edit_applied_params != null
    && !photo.edit_applied_render_path && !hasFailed(photo);
}

/**
 * Ask for failed photos of a gallery to be tried again now: they count as
 * pending until the pass has tried them. Returns how many were failed.
 */
async function retry(eventId, ids) {
  const cleared = await livePhotos(db).where({ event_id: eventId }).whereIn('id', ids)
    .where((q) => q.whereRaw('edit_rev > edit_applied_rev')
      .orWhere((lost) => lost.whereRaw('edit_rev = edit_applied_rev').whereNotNull('edit_applied_params').whereNull('edit_applied_render_path')))
    .whereRaw('edit_failed_rev = edit_rev')
    .update({ edit_failed_rev: null, edit_error: null });
  if (cleared) requestPass();
  return cleared;
}

module.exports = {
  focalAfterEdit,
  historicalTierKeys,
  applyPhoto,
  runPass,
  start,
  stop,
  requestPass,
  hasFailed,
  isRecovering,
  retry,
};
