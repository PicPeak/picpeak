/**
 * Per-photo face detection (#1074).
 *
 * Runs on the PREVIEW rendition, not the original. A 1920px JPEG is ~40x
 * cheaper to decode than a 45MP original and costs nothing in recall at the
 * face sizes an event gallery actually contains.
 *
 * Note the side effect that has: on an install with `lightbox_preview_enabled`
 * off, no previews exist, so a face backfill generates the whole preview tier
 * as it goes — a real Sharp workload and real disk. That is why the admin
 * toggle warns about it and why the face queue defaults to concurrency 1.
 */

const sharp = require('./isolatedSharp');
const { db } = require('../database/db');
const logger = require('../utils/logger');
const { getStorage } = require('./storage');
const { ensurePreviewImage } = require('./imageProcessor');
// SidecarUnavailableError is deliberately NOT caught here — it propagates to
// faceQueue, which is the only layer that knows to retry rather than fail.
const { detectFaces } = require('./faceClient');
const {
  assignFaces, lockEventPeople, packEmbedding, recomputeCentroid, refreshSeparationSnapshots,
} = require('./faceClustering');
const { getThresholds, isEnabledForEvent } = require('./faceSettings');
const { streamToBuffer, isVideoPhoto } = require('./sidecarImage');

/**
 * Thrown when a scan finishes but the photo is no longer the row we claimed —
 * the event was purged, archived or re-queued mid-flight. Not a failure of
 * the photo, so the queue must not mark it 'failed'.
 */
class StaleScanError extends Error {
  constructor(photoId) {
    super(`Face scan for photo ${photoId} was superseded`);
    this.name = 'StaleScanError';
  }
}

/**
 * Thrown when the photo's source could not be READ, as opposed to being
 * unreadable. An NFS or SMB mount that is down, remounting, or refusing
 * permissions makes ensurePreviewImage return null exactly like a corrupt
 * JPEG does — but one clears itself and the other never will. Marking the
 * first 'failed' strands the photo, because the queue only ever claims
 * 'pending' and nothing re-queues a failure automatically: a mount that
 * blinked during a scan of an external library would cost the whole gallery
 * a manual Re-scan.
 */
class TransientSourceError extends Error {
  constructor(photoId, reason, eventId) {
    super(`Face scan for photo ${photoId} deferred: ${reason}`);
    this.name = 'TransientSourceError';
    // The queue backs off per EVENT, not per photo: one dead mount makes every
    // row in that event unreachable, and probing each of them costs a stat
    // against storage that may be hard-mounted and slow to time out.
    this.eventId = eventId;
  }
}

/**
 * Distinguish "this mount is not there" from "this file is not there".
 *
 * Deliberately probes the containing DIRECTORY rather than the file. A missing
 * file inside a healthy directory is a genuinely broken photo and should fail;
 * a directory that cannot be reached at all means the storage is gone, and
 * every photo under it would otherwise be burnt in a loop.
 *
 * Returns a reason string when the source looks unreachable, null when it
 * looks like a per-photo problem. Any error deciding that is treated as
 * per-photo: guessing 'transient' on an unknown condition would retry forever.
 */
async function externalSourceUnreachable(photo) {
  if (photo.source_origin !== 'external' && photo.source_origin !== 'reference') return null;
  try {
    const fs = require('fs').promises;
    const { resolvePhotoFilePath } = require('./photoResolver');
    const event = await db('events').where({ id: photo.event_id }).first();
    if (!event) return null;

    const { resolveExternalPath } = require('./externalMediaService');
    const filePath = resolvePhotoFilePath(event, photo);

    // 1. The EVENT ROOT, not the photo's own directory. This is what decides
    //    whether the storage is there, and it has to be judged separately: a
    //    deleted or renamed subfolder (individual/ gone, collages/ still fine)
    //    also reports ENOENT on the photo's directory, and treating that as an
    //    outage would defer the whole event and starve the healthy siblings.
    const eventRoot = resolveExternalPath(event, '');
    try {
      await fs.access(eventRoot);
    } catch (e) {
      return `source root unreachable (${e.code || e.message})`;
    }
    try {
      // Unmounting an NFS or SMB share usually leaves the mountpoint behind as
      // an ordinary empty directory, so access() succeeds on storage that is
      // entirely gone. An empty root is that outage.
      //
      // The trade is deliberate: a root an admin genuinely emptied is retried
      // rather than failed. That costs one attempt per backoff window, because
      // a deferred row parks in 'processing' rather than returning to the front
      // of the queue. Burning a gallery on a flapping mount is the worse one.
      const entries = await fs.readdir(eventRoot);
      if (entries.length === 0) return 'source root is empty (mount not attached?)';
    } catch (e) {
      return `source root unreadable (${e.code || e.message})`;
    }

    // 2. The storage is up, so anything wrong from here is about this photo —
    //    with one exception. A file that exists but cannot be READ (EACCES on a
    //    reconnected share, EIO, or the classic NFS ESTALE handle) is a
    //    transient condition wearing a per-file disguise; only ENOENT means the
    //    photo is genuinely gone.
    try {
      await fs.access(filePath, fs.constants.R_OK);
    } catch (e) {
      if (e.code && e.code !== 'ENOENT') {
        return `source file unreadable (${e.code})`;
      }
    }
    return null;
  } catch (e) {
    // Could not even resolve a path — that is a property of this row, not of
    // the mount, so let the caller fail it.
    return null;
  }
}

/**
 * The row as long as it still belongs to this claim (issue 2069).
 * `face_attempt_id` is written by the claim and cleared by everything that
 * takes the row away (purge, re-queue, janitor), and a new claim writes a new
 * one. 'processing' alone cannot tell a purge followed by a second claim from
 * the first claim, so a scan of the old bytes would publish over the new one.
 */
function claimGuard(claimed, conn = db) {
  return conn('photos').where({
    id: claimed.id, face_status: 'processing', face_attempt_id: claimed.face_attempt_id,
  });
}

/**
 * Detect and cluster the faces in one claimed photo (the row
 * faceQueue.claimNextPhoto returned).
 *
 * Throws SidecarUnavailableError when the sidecar is down — the caller must
 * return the row to 'pending' rather than failing it.
 */
async function processPhotoFaces(claimed) {
  const photoId = claimed.id;
  // Read under the claim: a purge or re-claim between the claim and here
  // already took the row away.
  const photo = await claimGuard(claimed).first();
  if (!photo) {
    logger.warn(`faceProcessor: photo ${photoId} disappeared or was re-queued before processing`);
    return { status: 'skipped' };
  }

  const event = await db('events').where({ id: photo.event_id }).first();
  if (!(await isEnabledForEvent(event))) {
    // The toggle was switched off between enqueue and claim. Not an error.
    await claimGuard(claimed).update({
      face_status: 'skipped', face_started_at: null, face_attempt_id: null, face_error: null,
    });
    return { status: 'skipped' };
  }

  // Videos have no preview tier and no meaningful single frame to scan.
  if (isVideoPhoto(photo)) {
    await claimGuard(claimed).update({
      face_status: 'skipped', face_started_at: null, face_attempt_id: null, face_count: 0,
    });
    return { status: 'skipped' };
  }

  // No external/reference guard here on purpose (#1090). One used to skip
  // them, because resolvePhotoStorageKey returns null for photos outside
  // managed storage and ensurePreviewImage could not build a preview. #1078
  // removed that limitation: ensurePreviewImage now reads externals straight
  // off the mount via resolvePhotoFilePath and writes the preview into
  // managed storage, so the key below is readable like any other. Keeping the
  // guard made the whole feature a no-op on external-media installs, where
  // every photo in the library can be external.
  //
  // A photo whose source really is gone still returns null and lands in the
  // 'failed' branch below, which is the honest outcome — that is a broken
  // photo, not an unsupported one.
  //
  // What is scanned is chosen first. A photo that has had an edit may show
  // it in its preview, maybe cropped or turned (the applied one, also while
  // a newer save, a reset included, is pending): its faces are found on the
  // original, in its pixels, and its preview (cut from the edit's render,
  // which may fail) is never needed. Any other photo is scanned from its
  // preview, made here if missing.
  const photoEdits = require('./photoEdits');
  const scansOriginal = Number((await photoEdits.withEditColumns(photo)).edit_rev) > 0;
  const sourceGone = async () => {
    // Before failing the photo, check whether it is the STORAGE that is gone
    // rather than the file: only one of them is the photo's fault (see
    // TransientSourceError).
    const unreachable = await externalSourceUnreachable(photo);
    if (unreachable) throw new TransientSourceError(photoId, unreachable, photo.event_id);
  };
  let buffer;
  if (scansOriginal) {
    try {
      buffer = await photoEdits.originalPreviewJpeg(photo);
    } catch (err) {
      await sourceGone();
      throw err;
    }
  } else {
    // Throws when the storage backend cannot be reached while the stored
    // preview is checked (issue 1785); faceQueue retries that, it is not this
    // photo's fault.
    const previewKey = await ensurePreviewImage(photo);
    if (!previewKey) {
      await sourceGone();
      // No preview and no way to make one — the source is missing or corrupt.
      // That is a property of this photo, so it fails rather than retries.
      await claimGuard(claimed).update({
        face_status: 'failed',
        face_started_at: null,
        face_attempt_id: null,
        face_error: 'Could not generate a preview rendition to scan',
      });
      return { status: 'failed' };
    }
    buffer = await streamToBuffer(await getStorage().get(previewKey));
  }

  // Throws SidecarUnavailableError upward on a down sidecar — deliberately
  // not caught here, so the queue can distinguish "retry" from "failed".
  const result = await detectFaces(buffer, photo.filename || 'photo.jpg');
  const faces = result?.faces || [];
  const modelVersion = result?.model_version || null;

  // Bounding boxes come back in the pixel space of the image the SIDECAR was
  // given — which is the preview (≤1920px long edge), not the original. Every
  // consumer compares them against photos.width/height, which are the
  // ORIGINAL dimensions: the strip's avatar crop works in ratios of them, and
  // the auto-category portrait rule divides face area by frame area.
  //
  // Left unscaled, a 6000px photo yields boxes ~3x too small (and areas ~9x
  // too small), so avatars crop to the wrong place and "Portraits" never
  // fires. It is invisible on any photo already under 1920px, which is why
  // the demo gallery looked correct.
  //
  // Scale here, once, so everything downstream can assume original-image
  // coordinates.
  let boxScale = 1;
  try {
    const previewMeta = await sharp(buffer).metadata();
    if (previewMeta?.width && photo.width) {
      boxScale = photo.width / previewMeta.width;
    }
  } catch (err) {
    logger.warn(`faceProcessor: could not read preview dimensions for photo ${photoId}`, {
      error: err.message,
    });
  }

  const thresholds = await getThresholds();

  try {
    await db.transaction(async (trx) => {
      // Commit the photo only if it is STILL the row we claimed. An admin who
      // purges or archives the event while this worker was waiting on the
      // sidecar has already cleared face_status; without this guard the worker
      // would write its rows back moments after "all face data deleted"
      // reported success, so an erasure request would silently not stick.
      // The attempt id also catches a purge followed by a new claim (a file
      // refreshed in place, a re-scan): that claim scans the new bytes, and
      // these faces describe the old ones (issue 2069).
      //
      // First, not last: on PostgreSQL the update locks the photo row, so the
      // purges (which invalidate the photo before touching its faces) and
      // this scan take their locks in the same order. Checked last, a purge
      // could delete the faces, this scan commit new ones, and the purge then
      // only clear the status; or the two could deadlock on each other.
      //
      // The event row before that, when there are faces to insert: their
      // foreign key (and a new person's) takes a key-share lock on it, and a
      // capped trash restore or an archive holds it FOR UPDATE before it
      // touches the photo. Taken after the photo, that is a lock cycle. A scan
      // with no faces inserts nothing and takes no event lock at all, as
      // before.
      if (faces.length && trx.client.config.client === 'pg') {
        await trx('events').where({ id: photo.event_id }).forKeyShare().first('id');
      }
      const committed = await claimGuard(claimed, trx)
        .update({
          face_status: 'done',
          face_count: faces.length,
          face_started_at: null,
          face_attempt_id: null,
          face_error: null,
        });

      if (committed === 0) {
        logger.info(
          `faceProcessor: photo ${photoId} was purged or re-queued while scanning — discarding results`
        );
        throw new StaleScanError(photoId);
      }

      // Replace rather than append: a re-scan of the same photo must not
      // double its faces. Detaching first keeps the FK to event_people clean.
      //
      // Remember which people the OLD faces belonged to. Deleting the rows does
      // not undo their contribution to event_people.face_count_total or to the
      // running-mean centroid, so without recomputing those afterwards a
      // re-scan inflates every count (typically doubling it) and leaves ghost
      // people behind when a face is no longer detected.
      //
      // The event's people lock (PostgreSQL) before any face or person row is
      // read or written, as a recluster takes it (issue 2112) and a merge
      // or split takes it first thing (issue 2119): a recluster holding it waits for the event's
      // face rows, and a re-scan that deleted its old faces first and only
      // then asked for the lock closed a cycle with it. After the claim check,
      // so a superseded scan never holds it while it waits for the photo
      // (issue 2069). Taken first, the old people read below are also the ones
      // a recluster that ran meanwhile left.
      await lockEventPeople(photo.event_id, trx);
      const affectedPeople = await trx('photo_faces')
        .where({ photo_id: photoId })
        .whereNotNull('person_id')
        .distinct('person_id')
        .pluck('person_id');

      await trx('photo_faces').where({ photo_id: photoId }).del();

      const inserted = [];
      for (const face of faces) {
        const [bx, by, bw, bh] = (face.bbox || [0, 0, 0, 0]).map((v) => v * boxScale);
        const row = {
          photo_id: photoId,
          event_id: photo.event_id,
          bbox_x: bx, bbox_y: by, bbox_w: bw, bbox_h: bh,
          det_score: face.score ?? null,
          yaw: face.yaw ?? null,
          pitch: face.pitch ?? null,
          blur: face.blur ?? null,
          embedding: face.embedding ? packEmbedding(face.embedding) : null,
          model_version: modelVersion,
          // ISO string, not a Date — under Jest a Date handed to the sqlite3
          // binding stores as the literal "[object Object]" (see CLAUDE.md).
          created_at: new Date().toISOString(),
        };
        const [id] = await trx('photo_faces').insert(row).returning('id');
        inserted.push({ ...row, id: typeof id === 'object' ? id.id : id });
      }

      // Rebuild the people the removed faces belonged to BEFORE assigning the
      // replacements, so assignment compares against honest centroids. Under
      // the people lock taken above (issue 2108).
      for (const personId of affectedPeople) {
        await recomputeCentroid(personId, trx);
      }

      if (inserted.length) {
        await assignFaces(photo.event_id, inserted, { thresholds, trx });
      }

    });
  } catch (err) {
    // Losing a race with a purge is an expected outcome, not a photo that
    // failed to scan. The transaction has already rolled back, so nothing was
    // written; leave face_status exactly as the purge left it.
    if (err instanceof StaleScanError) return { status: 'skipped' };
    throw err;
  }

  // The crop follows the faces (issue 2377), unless an admin set the point.
  // After the commit, like the categories below: a rebuild that fails costs
  // the crop, not the faces.
  if (faces.length) await require('./faceFocalPoint').refocusFromFaces(photo);

  // Auto-categories (#1074 phase 3) run as a distinct step AFTER detection,
  // outside the transaction: they are a convenience, and a rule-engine
  // failure must never roll back the faces we just paid the sidecar for.
  // No-ops unless separately enabled.
  try {
    const { categorizeEvent } = require('./faceAutoCategories');
    // This photo only takes an extra category; uncategorised photos of the
    // gallery are still swept (issue 2742, codex review).
    await categorizeEvent(photo.event_id, { photoIds: [photo.id] });
  } catch (err) {
    logger.warn(`faceProcessor: auto-categorisation failed for event ${photo.event_id}`, {
      error: err.message,
    });
  }

  return { status: 'done', faceCount: faces.length };
}

/**
 * Queue every eligible photo in an event for (re-)scanning.
 *
 * `onlyUnscanned` is the backfill case — enabling the toggle on a gallery
 * that already has photos. Without it, this is a full re-scan.
 */
async function enqueueEvent(eventId, { onlyUnscanned = false } = {}) {
  const query = db('photos')
    .where({ event_id: eventId })
    // Photos still being processed have no preview and no dimensions yet;
    // photoProcessor enqueues them itself on completion.
    .where(function () {
      this.where('processing_status', 'complete').orWhereNull('processing_status');
    });

  if (onlyUnscanned) {
    query.where(function () {
      this.whereNull('face_status').orWhereIn('face_status', ['failed', 'skipped']);
    });
  }

  const updated = await query.update({
    face_status: 'pending',
    face_started_at: null,
    face_attempt_id: null,
    face_error: null,
  });

  logger.info(`faceProcessor: queued ${updated} photo(s) for face detection in event ${eventId}`);
  return updated;
}

/**
 * Remove every face row for an event. Used by "delete all face data", by the
 * per-event toggle going off, and by archival.
 */
async function purgeEvent(eventId) {
  return db.transaction(async (trx) => {
    // The event row first on PostgreSQL (issue 2108), where this transaction
    // ends anyway: a capped trash restore, an archive delete and a rename
    // hold it FOR UPDATE before they touch the photos, and taken last it
    // closed a lock cycle with each of them. NO KEY UPDATE is the lock the
    // update below takes, so a scan's key share does not wait for it.
    if (trx.client.config.client === 'pg') {
      await trx('events').where({ id: eventId }).forNoKeyUpdate().first('id');
    }
    // Then the claims, as purgePhotoFaces does: on PostgreSQL this locks the
    // photo rows, so a scan committing at the same moment either finished
    // before (and its faces are deleted below) or finds its claim gone. With
    // the faces deleted first, a scan could commit in between and its faces
    // would outlive the erasure.
    await trx('photos').where({ event_id: eventId }).update({
      face_status: null, face_count: null, face_started_at: null, face_attempt_id: null, face_error: null,
    });
    // Detach before deleting people so the SET NULL FK never fires against
    // rows that are about to go anyway.
    await trx('photo_faces').where({ event_id: eventId }).update({ person_id: null });
    const faces = await trx('photo_faces').where({ event_id: eventId }).del();
    const people = await trx('event_people').where({ event_id: eventId }).del();

    // Everything the erasure was about is gone, so the records ABOUT that
    // grouping go too (#1107): dismissal rows name people that no longer
    // exist, and a consolidation count left standing would have the card
    // reporting merges beside an empty people list. Inside purgeEvent rather
    // than the route so archival gets the same treatment.
    await trx('event_people_merge_dismissals').where({ event_id: eventId }).del()
      .catch(() => { /* pre-migration install — nothing to clear */ });
    await trx('events').where({ id: eventId }).update({
      faces_last_consolidated_count: 0,
      faces_last_consolidated_at: null,
    }).catch(() => { /* pre-migration install */ });
    logger.info(`faceProcessor: purged ${faces} face(s) and ${people} person(s) from event ${eventId}`);
    return { faces, people };
  });
}

/**
 * Remove the face rows belonging to one photo, and rebuild the people that
 * lose members as a result.
 *
 * Called from every photo-deletion path. The schema declares ON DELETE
 * CASCADE, but SQLite only enforces foreign keys when `PRAGMA foreign_keys`
 * is on and PicPeak does not enable it globally — so on SQLite the cascade
 * never fires and biometric embeddings would outlive the photo. Even where it
 * does fire (Postgres), the cascade cannot fix up event_people counts or
 * centroids, which is the other half of this.
 *
 * Safe to call for photos that were never scanned: it simply deletes nothing.
 */
async function purgePhotoFaces(photoId, trx = db) {
  const affectedRows = await trx('photo_faces')
    .where({ photo_id: photoId })
    .whereNotNull('person_id')
    .distinct('person_id', 'event_id')
    .select('person_id', 'event_id');
  const affected = [...new Set(affectedRows.map((r) => r.person_id))];
  const eventId = affectedRows[0]?.event_id;

  // Drop any in-flight claim as well. A worker holding this photo would
  // otherwise still satisfy its commit guard and write fresh faces straight
  // after the purge — and with FK enforcement off on SQLite, the subsequent
  // photo delete cannot cascade them away, leaving orphaned biometric rows.
  // face_attempt_id is left alone on purpose: migration 186 calls this before
  // migration 310 adds the column, and NULL status already voids the claim
  // (the next claim writes a new id anyway).
  await trx('photos').where({ id: photoId }).update({
    face_status: null, face_count: null, face_started_at: null, face_error: null,
  });

  const removed = await trx('photo_faces').where({ photo_id: photoId }).del();
  if (!removed) return { removed: 0 };

  for (const personId of affected) {
    // Deletes the person outright when it has no members left.
    await recomputeCentroid(personId, trx);
  }

  // A separation row carries a COPY of each side's centroid (#1132), derived
  // from the faces that person held — including the ones just deleted. Re-take
  // each side from the live cluster it still describes, and drop the row if it
  // describes nothing that is left. Otherwise deleting a photo would leave a
  // vector built from it standing in a table nothing else touches.
  await refreshSeparationSnapshots(eventId, trx);

  return { removed, peopleTouched: affected.length };
}

module.exports = {
  processPhotoFaces, claimGuard, enqueueEvent, purgeEvent, purgePhotoFaces,
  TransientSourceError, externalSourceUnreachable,
};
