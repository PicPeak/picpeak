'use strict';

const crypto = require('crypto');
const { db } = require('../database/db');
const logger = require('../utils/logger');
const { livePhotos } = require('../utils/photoVisibility');
const { getAbsoluteFrontendUrl } = require('../utils/frontendUrl');
const { scheduledTask } = require('./scheduledTask');
const marksDigestService = require('./marksDigestService');
const {
  DEFAULT_NOTIFY_MARKS_DELAY_SECONDS,
  parseMarksDelaySetting,
} = require('./feedbackDefaults');

const POLL_INTERVAL_MS = parseInt(process.env.MARKS_DIGEST_INTERVAL_MS || '15000', 10);
const CLAIM_STALE_MS = 5 * 60 * 1000;

function isTruthyFlag(val) {
  return val === true || val === 1 || val === 'true' || val === '1';
}

function viewerFromSnapshot(row) {
  if (row.guest_id) {
    return { guestId: row.guest_id, guestIdentifier: row.guest_identifier };
  }
  return { guestId: null, guestIdentifier: row.guest_identifier };
}

/**
 * Process all due snapshots in `guest_mark_snapshots`.
 * Returns the number of notifications sent (emails/webhooks).
 * When no snapshot has `last_changed_at` set, returns 0 after a single read-only query.
 */
async function processDueSnapshots({ nowMs = Date.now() } = {}) {
  if (!(await db.schema.hasTable('guest_mark_snapshots'))) return 0;

  const candidates = await db('guest_mark_snapshots')
    .whereNotNull('last_changed_at')
    .select('*');
  if (candidates.length === 0) return 0;

  const hasWebhook = await marksDigestService.hasActiveSelectionChangedWebhook(db, { bypassCache: true });
  const eventCache = new Map();
  const settingsCache = new Map();
  let processedCount = 0;

  const getEventAndSettings = async (eventId) => {
    if (!eventCache.has(eventId)) {
      eventCache.set(eventId, await db('events').where({ id: eventId }).first());
    }
    if (!settingsCache.has(eventId)) {
      settingsCache.set(
        eventId,
        await db('event_feedback_settings').where({ event_id: eventId }).first(),
      );
    }
    return {
      event: eventCache.get(eventId),
      settings: settingsCache.get(eventId),
    };
  };

  const { cameraFilenameOrStored } = require('./photoExportService');
  const webhookService = require('./webhookService');
  const { queueEmail } = require('./emailProcessor');

  for (const row of candidates) {
    const lastChangedMs = Date.parse(row.last_changed_at);
    if (!Number.isFinite(lastChangedMs)) continue;

    const { event, settings } = await getEventAndSettings(row.event_id);
    if (!event) continue;

    const delaySeconds = parseMarksDelaySetting(settings?.notify_marks_delay_seconds)
      ?? DEFAULT_NOTIFY_MARKS_DELAY_SECONDS;
    if (nowMs - lastChangedMs < delaySeconds * 1000) {
      continue;
    }

    const claimToken = crypto.randomUUID();
    const claimedAt = new Date(nowMs).toISOString();
    const staleCutoff = new Date(nowMs - CLAIM_STALE_MS).toISOString();
    const claimedLastChangedAt = row.last_changed_at;

    const claimed = await db('guest_mark_snapshots')
      .where({ id: row.id, last_changed_at: claimedLastChangedAt })
      .where(function () {
        this.whereNull('claim_token').orWhere('claimed_at', '<', staleCutoff);
      })
      .update({ claim_token: claimToken, claimed_at: claimedAt });

    if (claimed !== 1) continue;

    try {
      const notifyEmailEnabled = isTruthyFlag(settings?.notify_marks_changed);
      if (!notifyEmailEnabled && !hasWebhook) {
        await db('guest_mark_snapshots')
          .where({ id: row.id, claim_token: claimToken })
          .update({
            last_changed_at: db.raw(
              'CASE WHEN last_changed_at = ? THEN NULL ELSE last_changed_at END',
              [claimedLastChangedAt],
            ),
            claim_token: null,
            claimed_at: null,
          });
        continue;
      }

      const viewer = viewerFromSnapshot(row);
      const identityMode = settings?.identity_mode || 'simple';
      const currentIds = await marksDigestService.queryViewerMarkedPhotoIds(
        row.event_id,
        viewer,
        identityMode,
        db,
      );
      const previousIds = marksDigestService.parseMarkedIds(row.marked_photo_ids);

      const prevSet = new Set(previousIds);
      const currSet = new Set(currentIds);
      const addedIds = currentIds.filter((id) => !prevSet.has(id));
      const removedIds = previousIds.filter((id) => !currSet.has(id));

      if (addedIds.length === 0 && removedIds.length === 0) {
        await db('guest_mark_snapshots')
          .where({ id: row.id, claim_token: claimToken })
          .update({
            last_changed_at: db.raw(
              'CASE WHEN last_changed_at = ? THEN NULL ELSE last_changed_at END',
              [claimedLastChangedAt],
            ),
            claim_token: null,
            claimed_at: null,
          });
        continue;
      }

      const allPhotoIds = [...new Set([...addedIds, ...removedIds, ...currentIds])];
      const photoRows = allPhotoIds.length > 0
        ? await livePhotos(db)
          .whereIn('id', allPhotoIds)
          .select('id', 'filename', 'original_filename', 'source_filename')
        : [];
      const nameById = new Map(
        photoRows.map((p) => [Number(p.id), cameraFilenameOrStored(p)]),
      );

      const sortNames = (ids) => ids
        .map((id) => nameById.get(id))
        .filter(Boolean)
        .sort((a, b) => a.localeCompare(b));

      const addedFilenames = sortNames(addedIds);
      const removedFilenames = sortNames(removedIds);
      const currentFilenames = sortNames(currentIds);

      // If all changed photo IDs belonged to photos that were trashed in the
      // meantime, prune them from the snapshot without sending an empty digest.
      if (addedFilenames.length === 0 && removedFilenames.length === 0) {
        const pruneIso = new Date().toISOString();
        await db('guest_mark_snapshots')
          .where({ id: row.id, claim_token: claimToken })
          .update({
            marked_photo_ids: JSON.stringify(currentIds),
            last_changed_at: db.raw(
              'CASE WHEN last_changed_at = ? THEN NULL ELSE last_changed_at END',
              [claimedLastChangedAt],
            ),
            claim_token: null,
            claimed_at: null,
            updated_at: pruneIso,
          });
        continue;
      }

      const lightroomSearch = marksDigestService.buildLightroomSearch(currentFilenames);

      let guestName = row.guest_name || null;
      if (row.guest_id) {
        const guest = await db('gallery_guests')
          .where({ id: row.guest_id })
          .first('name', 'is_deleted');
        if (guest && !isTruthyFlag(guest.is_deleted) && guest.name) {
          guestName = guest.name;
        }
      }

      const base = await getAbsoluteFrontendUrl(null, { override: process.env.ADMIN_URL });
      const adminLink = `${base}/admin/events/${event.id}?tab=guests`;

      // Do NOT swallow queueEmail errors: if queueing fails, let the outer
      // catch release the claim without setting last_notified_at so the
      // digest is retried on the next tick instead of silently lost.
      // Delivery is at-least-once: a rare process crash between queueEmail and
      // the final snapshot update below allows the row to be reclaimed after
      // CLAIM_STALE_MS and sent again.
      if (notifyEmailEnabled && event.admin_email) {
        await queueEmail(event.id, event.admin_email, 'marks_changed', {
          event_name: event.event_name,
          guest_name: guestName || '',
          current_count: String(currentFilenames.length),
          added_count: String(addedFilenames.length),
          removed_count: String(removedFilenames.length),
          newly_marked_list: addedFilenames.join('\n'),
          unmarked_list: removedFilenames.join('\n'),
          currently_marked_list: currentFilenames.join('\n'),
          lightroom_search: lightroomSearch,
          admin_link: adminLink,
        });
      }

      if (hasWebhook) {
        await webhookService.fire('selection.changed', {
          event: webhookService.buildEventSubject(event),
          guest_name: guestName || null,
          added_filenames: addedFilenames,
          removed_filenames: removedFilenames,
          current_filenames: currentFilenames,
          added_count: addedFilenames.length,
          removed_count: removedFilenames.length,
          current_count: currentFilenames.length,
          lightroom_search: lightroomSearch,
        });
      }

      const doneIso = new Date().toISOString();
      await db('guest_mark_snapshots')
        .where({ id: row.id, claim_token: claimToken })
        .update({
          marked_photo_ids: JSON.stringify(currentIds),
          last_notified_at: doneIso,
          last_changed_at: db.raw(
            'CASE WHEN last_changed_at = ? THEN NULL ELSE last_changed_at END',
            [claimedLastChangedAt],
          ),
          claim_token: null,
          claimed_at: null,
          updated_at: doneIso,
        });

      processedCount += 1;
    } catch (err) {
      logger.error('marksDigestWorker: failed processing snapshot', {
        snapshotId: row.id, eventId: row.event_id, error: err.message,
      });
      await db('guest_mark_snapshots')
        .where({ id: row.id, claim_token: claimToken })
        .update({ claim_token: null, claimed_at: null })
        .catch(() => {});
    }
  }

  return processedCount;
}

const BATCH_PRUNE_INTERVAL_MS = 60 * 60 * 1000;
let lastBatchPruneAt = 0;

const pollingTask = scheduledTask(
  async () => {
    try {
      await processDueSnapshots();
    } catch (err) {
      logger.error('marksDigestWorker tick failed', { error: err.message });
    }
    const now = Date.now();
    if (now - lastBatchPruneAt >= BATCH_PRUNE_INTERVAL_MS) {
      lastBatchPruneAt = now;
      await require('./uploadWebhookNotifier').pruneOldBatchNotifications();
    }
  },
  { interval: POLL_INTERVAL_MS },
);

function start() {
  pollingTask.start();
}

async function stop() {
  await pollingTask.stop();
}

module.exports = {
  start,
  stop,
  processDueSnapshots,
};
