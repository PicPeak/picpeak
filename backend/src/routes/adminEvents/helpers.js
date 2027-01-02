const { db, logActivity } = require('../../database/db');
const fs = require('fs').promises;
const path = require('path');
const logger = require('../../utils/logger');
const settings = require('../../services/eventSettings');
const { deleteWithAccountingHistory } = require('../../services/accountingHistory');
const { DEFAULT_STALE_MS } = require('../../services/maintenanceJobState');
const { getStoragePath } = require('../../config/storage');

function eventNotFound() {
  const err = new Error('Event not found');
  err.code = 'EVENT_NOT_FOUND';
  return err;
}

/**
 * Take the gallery's archive claim for a write that keeps the gallery live:
 * an extended expiry, a reactivation. An archive running under it would
 * still publish and delete the originals (issue 2012). Throws a 409
 * ARCHIVE_IN_PROGRESS while one runs; the caller releases the lease.
 */
async function claimEventArchive(eventId) {
  const lease = await require('../../services/archiveService').claimArchive(eventId);
  if (!lease) {
    const { AppError } = require('../../utils/errors');
    throw new AppError('This gallery is being archived right now', 409, 'ARCHIVE_IN_PROGRESS');
  }
  return lease;
}

async function deleteEventCascade(eventId, adminContext) {
  const found = await db('events').where('id', eventId).first();
  if (!found) throw eventNotFound();
  // An archive job still reading the photos would upload a zip for a gallery
  // that no longer exists (issue 2012). The delete holds the gallery's
  // archive claim, so none starts under it either, and the row is read again
  // under the claim: a job that finished in between has set archive_path.
  const archiveService = require('../../services/archiveService');
  const lease = await archiveService.claimArchive(found.id);
  if (!lease) {
    const err = new Error('This gallery is being archived right now');
    err.code = 'ARCHIVE_IN_PROGRESS';
    throw err;
  }
  try {
    const event = await db('events').where('id', found.id).first();
    if (!event) throw eventNotFound();
    // Zips earlier restores brought back go with the gallery, the one a
    // restore before per-run keys left at the shared key too.
    const superseded = [...await archiveService.supersededArchives(event.id),
      ...await archiveService.legacyArchiveKeys(event)];
    return await deleteClaimedEvent(eventId, event, adminContext, superseded);
  } finally {
    await lease.release();
  }
}

async function deleteClaimedEvent(eventId, event, adminContext, supersededArchives = []) {

  // Responsive tiers (#1095 / #492) live in the top-level thumbnails/ and
  // previews/ directories, not under the event folder the filesystem sweep
  // below removes, and their keys are derived from the photo rows — which the
  // transaction is about to delete. So they are read here, while the rows
  // still exist, and swept after the commit; miss that window and every tier
  // this event generated is orphaned with nothing left to derive its key from.
  //
  // The managed objects themselves need exactly the same window (#1051), so
  // one query serves both. On an S3/R2 backend the filesystem sweep below
  // removes nothing at all — those paths don't exist locally, `fs.rm` happily
  // succeeds against them, and every originally-uploaded photo stays in the
  // bucket unreferenced and billable. Measured on a 403-photo event: object
  // count unchanged, 679 rows gone.
  const tieredPhotos = await db('photos')
    .where('event_id', eventId)
    // size_bytes, source_mtime_ms: an external row's tier keys carry them,
    // and the tiers are swept after the rows are gone, when they can no
    // longer be read. event_id and processing_attempt_id likewise for a RAW
    // row, whose tier keys are scoped by them (derivativeCacheId).
    .select('id', 'event_id', 'path', 'filename', 'source_origin', 'external_relpath', 'size_bytes', 'source_mtime_ms',
      'processing_attempt_id',
      'thumbnail_path', 'hero_path', 'preview_path', 'watermark_path', 'web_path', 'hls_path', 'hls_status',
      // An edit's tag is in the tier keys too, and its files go.
      'edit_params', 'edit_rev', 'edit_applied_rev', 'edit_width', 'edit_height',
      ...require('../../services/photoEdits').EDIT_FILE_COLUMNS);

  // A Set because a photo can carry the same key in two columns (an unresized
  // gallery's hero and preview can resolve to one object) and deleting it
  // twice would log a spurious failure for the second attempt.
  const storageKeys = new Set();
  // Derived keys separately: unlike the originals, whose keys embed the event
  // slug, these are not event-scoped and need a shared-ownership check below.
  const derivedKeys = new Set();
  try {
    const { resolvePhotoStorageKey } = require('../../services/photoResolver');
    for (const photo of tieredPhotos) {
      try {
        // Returns null for reference/external photos, which live on a mount
        // outside the managed backend and must NOT be deleted — PicPeak does
        // not own those bytes.
        const originalKey = resolvePhotoStorageKey(event, photo);
        if (originalKey) storageKeys.add(originalKey);
      } catch (keyErr) {
        logger.warn('Could not resolve storage key during cascade delete', {
          eventId, photoId: photo.id, error: keyErr.message
        });
      }
      // Derived tiers are stored as canonical keys and pass through verbatim,
      // the same list adminPhotoDimensions.js:801 sweeps on a re-render.
      for (const derived of [photo.thumbnail_path, photo.hero_path, photo.preview_path, photo.watermark_path, photo.web_path]) {
        if (derived) {
          storageKeys.add(derived);
          derivedKeys.add(derived);
        }
      }
      // The edit caches, the render and a RAW's develop preview,
      // are this photo's alone (their keys name it).
      for (const key of require('../../services/photoEdits').editCacheKeys(photo)) storageKeys.add(key);
    }
  } catch (collectErr) {
    logger.warn('Could not enumerate stored objects before cascade delete', {
      eventId, error: collectErr.message
    });
  }

  // A canonical derivative can belong to more than one gallery. Its basename
  // comes from the photo's filename — imageProcessor passes no outputBasename
  // for managed photos, so the key is `thumbnails/thumb_w300_<filename>` with
  // nothing event-scoped in it — and filenames are not unique across events.
  // The responsive-tier code says exactly that, which is why THOSE keys carry
  // a p{id}_ prefix; the canonical ones predate it. Deleting a shared key here
  // would blank a surviving gallery's tile until something regenerated it, so
  // anything another event still points at is left alone. Originals need no
  // such check: their keys embed the slug.
  const derived = Array.from(derivedKeys);
  try {
    // Chunked: SQLite caps bind variables at 999 and this is four columns wide.
    for (let i = 0; i < derived.length; i += 200) {
      const chunk = derived.slice(i, i + 200);
      const shared = await db('photos')
        .whereNot('event_id', eventId)
        .where((qb) => qb
          .whereIn('thumbnail_path', chunk)
          .orWhereIn('hero_path', chunk)
          .orWhereIn('preview_path', chunk)
          .orWhereIn('watermark_path', chunk)
          .orWhereIn('web_path', chunk))
        .select('thumbnail_path', 'hero_path', 'preview_path', 'watermark_path', 'web_path');
      for (const row of shared) {
        for (const key of [row.thumbnail_path, row.hero_path, row.preview_path, row.watermark_path, row.web_path]) {
          if (key && derivedKeys.has(key)) storageKeys.delete(key);
        }
      }
    }
  } catch (sharedErr) {
    // Can't prove ownership — keep the objects. An orphan costs storage; a
    // deleted derivative costs someone else's gallery.
    logger.warn('Could not check for shared derivatives; leaving them in place', {
      eventId, error: sharedErr.message
    });
    for (const key of derivedKeys) storageKeys.delete(key);
  }

  // The archive zip is typically the largest single object an event owns, and
  // archiveService writes it through the backend (`storage.putFromFile`, see
  // archiveService.js:160). The sweep below is the only thing that removes it:
  // it used to be joined onto STORAGE_PATH and unlinked as well, which was a
  // no-op on S3 and, for a row carrying `../`, an unlink outside storage. The
  // backend refuses such a key.
  if (event.archive_path) storageKeys.add(event.archive_path);
  for (const key of supersededArchives) storageKeys.add(key);

  // The download caches are the subtle ones: they live UNDER
  // events/active/{slug}/.download-cache/, so the recursive fs.rm below covers
  // them on local disk and nothing covers them on S3, where the prefix is not
  // a directory. Both are gallery-sized.
  //
  //   - the pre-built "Download All" zip (downloadZipService.js:44)
  //   - one zip per custom-resolution download job (downloadJobService.js:77)
  //
  // The job rows must be read BEFORE the transaction for the same reason the
  // photo rows are: download_jobs.event_id is ON DELETE CASCADE, so on
  // Postgres the rows vanish with the event and their keys with them.
  // NOTE: an in-flight "Download All" build that started before this delete
  // can still upload its zip after the sweep and write the path onto a row
  // that no longer exists, orphaning it. downloadZipService.cleanup() is the
  // service's cancel primitive, but calling it here made the stable twin's
  // backend CI job exceed its 10-minute budget: _cleanup() reaches
  // getStorage(), and where the S3 backend is configured but unreachable
  // every cascade delete pays the adapter's retry backoff — in the request
  // path, not just in tests. Left as a follow-up rather than shipped behind a
  // timeout: the race costs one orphaned object, this cost the whole suite.
  if (event.download_zip_path) storageKeys.add(event.download_zip_path);
  try {
    const jobs = await db('download_jobs')
      .where('event_id', eventId)
      .whereNotNull('zip_path')
      .select('zip_path');
    for (const job of jobs) storageKeys.add(job.zip_path);
  } catch (jobErr) {
    logger.warn('Could not enumerate download job archives before cascade delete', {
      eventId, error: jobErr.message
    });
  }

  await db.transaction(async (trx) => {
    await deleteEventRows(trx, eventId, {
      notificationDismissals: true,
      history: { actor: adminContext?.id ?? null, source: 'event.delete' },
    });

    // Best-effort filesystem cleanup. Failures are logged but don't unwind
    // the transaction — the canonical state lives in the DB; orphan files
    // are recoverable noise, a half-deleted DB row is a permanent mess.
    //
    // #608 — previous code read `event.folder_path`, but that column is
    // never written anywhere in the codebase (grep confirms: two reads in
    // this function, zero writes). It's always undefined, so the
    // `if (event.folder_path)` branch silently no-op'd and every event
    // delete since this cascade landed left its photos orphaned on disk.
    // jodrmx's Pi report (v3.44.0) was the first surfacing.
    //
    // Files actually live at:
    //   {STORAGE_PATH}/events/active/{slug}/...      (uploaded photos)
    //   {STORAGE_PATH}/events/archived/{slug}/...    (after the event
    //     was archived — folder copy survives the archive flow)
    //
    // `event.slug` is NOT NULL on the events table and is slugify-sanitized
    // on every write (lower-case ASCII + dashes only via utils/slug.js),
    // so path-traversal isn't a concern.
    const storagePath = getStoragePath();
    for (const sub of ['active', 'archived']) {
      const eventFolderPath = path.join(storagePath, 'events', sub, event.slug);
      try {
        await fs.rm(eventFolderPath, { recursive: true, force: true });
      } catch (fsErr) {
        logger.warn('Failed to delete event folder during cascade delete', { eventId, path: eventFolderPath, error: fsErr.message });
      }
    }

    if (event.hero_logo_path) {
      try {
        await fs.unlink(require('../../utils/storedPath').resolveStoredPath(event.hero_logo_path) || '');
      } catch (fsErr) {
        logger.warn('Failed to delete event logo during cascade delete', { eventId, path: event.hero_logo_path, error: fsErr.message });
      }
    }
  });

  // Tier sweep, post-commit and best-effort for the same reason as the folder
  // removal above: an orphaned derivative is recoverable noise, a rolled-back
  // delete is not.
  try {
    const { deleteThumbnailTiers, deletePreviewTiers } = require('../../services/imageProcessor');
    const { deleteLadder } = require('../../services/videoHlsService');
    for (const photo of tieredPhotos) {
      await deleteThumbnailTiers(photo);
      await deletePreviewTiers(photo);
      // Adaptive streaming ladder (issue 1733): its keys derive from the id.
      await deleteLadder(photo);
    }
  } catch (tierErr) {
    logger.warn('Failed to delete responsive tiers during cascade delete', { eventId, error: tierErr.message });
  }

  // Managed objects, post-commit for the same reason: a rolled-back
  // transaction must never leave files destroyed for an event that still
  // exists. Every key here goes through the backend on both engines — on
  // local disk the folder sweep above already covers the originals, but the
  // tiers, watermarks and the archive live outside the event folder and would
  // otherwise leak there too.
  // Every generation of the download-all zip (issue 2698), not only the one
  // the row names: a stale build or a failed delete leaves others behind. On
  // local disk the folder removal above took them.
  try {
    const storage = require('../../services/storage').getStorage();
    if (storage.kind() !== 'local') {
      for (const key of await require('../../services/downloadZipService').archiveKeys(event.slug)) storageKeys.add(key);
    }
  } catch (listErr) {
    logger.warn('Could not list the download-all zips during cascade delete', { eventId, error: listErr.message });
  }

  if (storageKeys.size > 0) {
    const { getStorage } = require('../../services/storage');
    let removed = 0;
    try {
      const storage = getStorage();
      const keys = Array.from(storageKeys);

      // Bounded concurrency rather than one await per key. A 400-photo gallery
      // owns ~1600 objects once the derived tiers are counted, and on S3 that
      // many sequential DeleteObject round trips runs to minutes — long enough
      // for a proxy to time the request out AFTER the commit, leaving the
      // event deleted and the sweep half-finished. Deleting is idempotent and
      // order-independent, so there is nothing to serialise for.
      //
      // A pool, not Promise.all over every key: an unbounded fan-out would
      // open one socket per object and exhaust the S3 client's connection
      // pool, which is what #1049 just finished making failures survivable.
      const CONCURRENCY = 16;
      let cursor = 0;
      const worker = async () => {
        while (cursor < keys.length) {
          const key = keys[cursor++];
          try {
            await storage.delete(key);
            removed++;
          } catch (delErr) {
            logger.warn('Failed to delete stored object during cascade delete', {
              eventId, key, error: delErr.message
            });
          }
        }
      };
      await Promise.all(
        Array.from({ length: Math.min(CONCURRENCY, keys.length) }, worker)
      );
    } catch (storageErr) {
      logger.warn('Storage backend unavailable during cascade delete', {
        eventId, error: storageErr.message
      });
    }
    logger.info('Cascade delete removed stored objects', {
      eventId, removed, total: storageKeys.size
    });
  }

  // Audit trail (outside the transaction so a logging failure can't undo
  // the actual delete).
  await logActivity('event_deleted',
    { event_name: event.event_name },
    null,
    { type: 'admin', id: adminContext.id, name: adminContext.username }
  );

  return { id: event.id, name: event.event_name };
}

/**
 * The rows of an event and the event itself, in one transaction: the gallery
 * delete (deleteClaimedEvent) and the archive delete (adminArchives.js
 * DELETE /:id). The child rows go explicitly: activity_logs, access_logs and
 * email_queue reference events WITHOUT ON DELETE CASCADE (db.js), so on
 * PostgreSQL the event row alone would fail on the foreign key, and SQLite
 * never enforces the declared cascades (PicPeak does not set
 * `PRAGMA foreign_keys = ON`).
 *
 * @param {import('knex').Knex.Transaction} trx
 * @param {number|string} eventId
 * @param {object} opts
 * @param {boolean} [opts.notificationDismissals] also delete, on SQLite, the
 *   bell dismissals of the event's activity rows (the gallery delete does).
 * @param {boolean} [opts.staleArchiveClaimOnly] delete the archive claim row
 *   only when nobody holds it (the archive delete), instead of always.
 * @param {{actor: (number|null), source: string}} opts.history the context
 *   deleteWithAccountingHistory records for the event row.
 */
async function deleteEventRows(trx, eventId, { notificationDismissals = false, staleArchiveClaimOnly = false, history }) {
  // Event row first (issue 1560): the download-limit grants lock the event
  // row and then grant/photo rows, so taking them here in the opposite
  // order could deadlock against a download on PostgreSQL. SQLite
  // serialises writers anyway.
  if (trx.client.config.client === 'pg') {
    await trx('events').where({ id: eventId }).forUpdate().first();
    // Then its photos (issue 2069): a face scan locks its photo before
    // the photo's faces, so deleting the faces below first could wait for
    // a scan that waits for the photo delete at the end.
    await trx('photos').where('event_id', eventId).orderBy('id').forUpdate().pluck('id');
  }
  // 1. Delete activity logs (audit trail) — and, for a gallery delete, the
  // per-admin bell dismissals that point at them (migration 261). On
  // PostgreSQL the FK cascade removes them with the activity rows; deleting
  // them first here would take the locks in the opposite order to the
  // download-summary bump (activity row, then its dismissals) and could
  // deadlock with it. SQLite runs without PRAGMA foreign_keys, so there it is
  // explicit.
  if (notificationDismissals && trx.client.config.client !== 'pg') {
    await trx('notification_dismissals')
      .whereIn('activity_log_id', trx('activity_logs').where('event_id', eventId).select('id'))
      .del();
  }
  await trx('activity_logs').where('event_id', eventId).del();
  // 2. Delete access logs
  await trx('access_logs').where('event_id', eventId).del();
  // 3. Delete email queue entries
  await trx('email_queue').where('event_id', eventId).del();
  // 4. Delete photos (also handles hero_photo_id foreign key)
  // Face data (#1074). The FK declares ON DELETE CASCADE, but SQLite only
  // honours that when `PRAGMA foreign_keys = ON`, which PicPeak does not set
  // — so on the SQLite path the cascade is inert and biometric embeddings
  // would outlive the gallery they belong to. Delete explicitly, before the
  // photos, so the guarantee holds on both engines. An archived gallery can
  // still carry them too: archiveEvent's purge step is deliberately nonfatal.
  await trx('photo_faces').where('event_id', eventId).del();
  await trx('event_people').where('event_id', eventId).del();
  // Separations carry a COPY of each side's centroid since #1132, so this
  // table holds biometric data too — and it deliberately has no event FK, so
  // nothing else would ever reach it.
  await trx('event_people_merge_dismissals').where('event_id', eventId).del();
  // Download-limit grants (issue 1560): the same inert-cascade reason.
  await trx('event_download_grants').where('event_id', eventId).del();
  // Team assignments (migration 269): the same inert-cascade reason.
  await trx('event_admin_assignments').where('event_id', eventId).del();
  // Chapter markers (migration 369): the same inert-cascade reason.
  await trx('event_category_chapters').where('event_id', eventId).del();
  // Translated texts (migration 373): the same inert-cascade reason.
  await trx('content_translations').where('event_id', eventId).del();
  // "Mail me when the download is ready" requests (migration 293) hold
  // addresses and hang off download_jobs: the same inert-cascade reason.
  await trx('download_job_recipients')
    .whereIn('job_id', trx('download_jobs').where('event_id', eventId).select('id')).del();
  // feedback_rate_limits.event_id is also ON DELETE CASCADE (#1585), same
  // SQLite caveat as photo_faces above — delete explicitly so an event's
  // rate-limit tracking rows don't outlive it on the SQLite path.
  await trx('feedback_rate_limits').where('event_id', eventId).del();
  // Finished selections and approvals (migration 291): the same reason.
  await trx('selection_submissions').where('event_id', eventId).del();
  // Marks-changed snapshots and upload batch notifications (migration 412).
  await trx('guest_mark_snapshots').where('event_id', eventId).del();
  await trx('upload_batch_notifications').where('event_id', eventId).del();
  // Branded short URLs (issue 2708): the same inert-cascade reason. Left in
  // place they keep the slug taken with no admin screen that lists them.
  await require('../../services/galleryShortUrlService').releaseForEvent(trx, eventId);

  // Choices contain client names and session digests; SQLite FK cascades are
  // off. History before its offers.
  await trx('print_sales_orders').where({ event_id: eventId }).update({ event_id: null });
  await trx('album_product_choice_history').whereIn('offer_id', trx('event_album_products').where({ event_id: eventId }).select('id')).del();
  await trx('album_shipments').whereIn('offer_id', trx('event_album_products').where({ event_id: eventId }).select('id')).del();
  await trx('event_album_products').where({ event_id: eventId }).del();
  // Album drafts (#2251): SQLite FK cascades are off, so delete children
  // before the draft rows and before the photos they reference.
  const draftIds = trx('album_drafts').where({ event_id: eventId }).select('id');
  await trx('album_draft_comments').whereIn('draft_id', draftIds).del();
  await trx('album_draft_approvals').whereIn('draft_id', draftIds).del();
  await trx('album_draft_jobs').where({ event_id: eventId }).del();
  await trx('album_draft_revisions').whereIn('draft_id', draftIds).del();
  await trx('album_drafts').where({ event_id: eventId }).del();

  // The rest of what the declared foreign-key actions would remove or clear,
  // on SQLite only: PostgreSQL runs them itself with the deletes here, and
  // explicit statements there would only change the order it locks rows in.
  if (trx.client.config.client !== 'pg') {
    await require('../../services/photoDependents')
      .clearPhotoDependents(trx, trx('photos').where('event_id', eventId).select('id'));
    // Its guests and their invites. The other rows keyed by guest went
    // above, by event or by download job.
    await trx('guest_invites').where('event_id', eventId).del();
    await trx('gallery_guests').where('event_id', eventId).del();
    // Its own categories and folders. Global ones carry no event_id and stay;
    // the chapters, folder order and extra categories pointing at these went
    // above by event.
    await trx('photo_categories').where('event_id', eventId).del();
    await trx('download_jobs').where('event_id', eventId).del();
    for (const table of ['guest_verification_codes', 'folder_requests', 'slug_redirects', 'export_jobs', 'event_payment_plans']) {
      await trx(table).where('event_id', eventId).del();
    }
    await trx('photo_checkout_verifications').where('gallery_id', eventId).del();
    // Kept, with the gallery cleared (ON DELETE SET NULL). Sold line items
    // (migration 425) keep gallery_name and photo_filename as snapshots.
    await trx('photo_purchases').where('gallery_id', eventId).update({ gallery_id: null });
    await trx('customer_documents').where('event_id', eventId).update({ event_id: null });
    await trx('customer_document_requests').where('event_id', eventId).update({ event_id: null });
    await trx('photo_purchase_orders').where('gallery_id', eventId).update({ gallery_id: null });
    await trx('photo_purchase_orders').where('promo_gallery_id', eventId).update({ promo_gallery_id: null });
    await trx('licence_requests').where('gallery_id', eventId).update({ gallery_id: null });
    await trx('image_licences').where('gallery_id', eventId).update({ gallery_id: null });
  }
  await trx('photos').where('event_id', eventId).del();
  // Favourite lists (issue 2303) carry the names guests gave them: the same
  // inert-cascade reason. After the photos, whose delete takes the
  // favourites in the lists with it on PostgreSQL.
  await trx('favorite_lists').where('event_id', eventId).del();
  // Scene tags (issue 1733): the same inert-cascade reason. After the
  // photos, not with the face data above: a tagging worker locks the photo
  // row before its tags, and the reverse order can deadlock on PostgreSQL.
  await trx('photo_tags').where('event_id', eventId).del();
  // Extra categories (issue 2742), the same reason.
  await trx('photo_extra_categories').where('event_id', eventId).del();
  // Guest feedback and image access logs of its photos, its feedback
  // settings, identity adoptions (migration 234), folder order (migration
  // 160), import exclusions (migration 209) and customer assignments
  // (migration 090): the same inert-cascade reason. After the photos, whose
  // delete takes the photo-level rows with it on PostgreSQL.
  await trx('photo_feedback').where('event_id', eventId).del();
  await trx('image_access_logs').where('event_id', eventId).del();
  await trx('event_feedback_settings').where('event_id', eventId).del();
  await trx('feedback_identity_adoptions').where('event_id', eventId).del();
  await trx('event_category_order').where('event_id', eventId).del();
  await trx('external_import_exclusions').where('event_id', eventId).del();
  await trx('event_customer_assignments').where('event_id', eventId).del();
  // The archive claim row (event_archive:<id>) has no FK to the event, so
  // it would outlive it. The archive delete removes only a claim nobody
  // holds, on claim()'s own terms: a restore that took the gallery after its
  // check still needs its row.
  const claim = trx('maintenance_jobs').where({ job_name: `event_archive:${eventId}` });
  if (staleArchiveClaimOnly) {
    const cutoff = new Date(Date.now() - DEFAULT_STALE_MS).toISOString();
    claim.where(function () { this.where('is_running', false).orWhere('heartbeat_at', '<', cutoff); });
  }
  await claim.del();
  // 5. Finally delete the event row
  await deleteWithAccountingHistory(trx, 'events', { id: eventId }, history);
}

module.exports = { ...settings, deleteEventCascade, deleteEventRows, claimEventArchive };
