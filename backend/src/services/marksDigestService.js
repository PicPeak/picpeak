'use strict';

const path = require('path');
const { db } = require('../database/db');
const logger = require('../utils/logger');
const { formatBoolean } = require('../utils/dbCompat');
const { isUniqueViolation } = require('../utils/dbErrors');
const { joinLivePhotos, wherePhotoProcessed } = require('../utils/photoVisibility');
const { scopeColorLabelsToMode } = require('../utils/photoFilterBuilder');
const { scopeToViewer } = require('./selectionSubmissions');
const {
  DEFAULT_NOTIFY_MARKS_DELAY_SECONDS,
  parseMarksDelaySetting,
} = require('./feedbackDefaults');

const MARK_FEEDBACK_TYPES = Object.freeze(['like', 'favorite', 'color_label']);

function viewerKeyOf({ guestId, guestIdentifier } = {}) {
  if (guestId) return `guest:${guestId}`;
  if (guestIdentifier) return String(guestIdentifier).slice(0, 128);
  return '';
}

function isTruthyFlag(val) {
  return val === true || val === 1 || val === 'true' || val === '1';
}

function parseMarkedIds(raw) {
  if (Array.isArray(raw)) {
    return [...new Set(raw.map(Number).filter(Number.isInteger))].sort((a, b) => a - b);
  }
  if (typeof raw !== 'string' || !raw.trim()) return [];
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return [...new Set(parsed.map(Number).filter(Number.isInteger))].sort((a, b) => a - b);
  } catch {
    return [];
  }
}

// Short per-replica cache so every like/favourite/label does not scan `webhooks`.
// Cache invalidation runs only on the replica handling the webhook mutation, so
// other replicas in a multi-replica deployment can miss baselines for up to 30 s.
const WEBHOOK_ACTIVE_CACHE_TTL_MS = 30 * 1000;
let selectionChangedWebhookCache = null;

function clearSelectionChangedWebhookCache() {
  selectionChangedWebhookCache = null;
}

async function hasActiveSelectionChangedWebhook(executor = db, { bypassCache = false } = {}) {
  const now = Date.now();
  if (!bypassCache && selectionChangedWebhookCache && selectionChangedWebhookCache.expiresAt > now) {
    return selectionChangedWebhookCache.active;
  }
  const candidates = await executor('webhooks').where({ active: formatBoolean(true) }).select('events');
  const active = candidates.some((w) => {
    const evts = Array.isArray(w.events)
      ? w.events
      : (() => { try { return JSON.parse(w.events) || []; } catch { return []; } })();
    return evts.includes('selection.changed');
  });
  selectionChangedWebhookCache = {
    active,
    expiresAt: now + WEBHOOK_ACTIVE_CACHE_TTL_MS,
  };
  return active;
}

async function getTrackingConfig(eventId, executor = db) {
  const settings = await executor('event_feedback_settings')
    .where({ event_id: eventId })
    .first('notify_marks_changed', 'notify_marks_delay_seconds', 'identity_mode');
  const notifyMarksChanged = isTruthyFlag(settings?.notify_marks_changed);
  const delaySeconds = parseMarksDelaySetting(settings?.notify_marks_delay_seconds)
    ?? DEFAULT_NOTIFY_MARKS_DELAY_SECONDS;
  const identityMode = settings?.identity_mode || 'simple';
  if (notifyMarksChanged) {
    return { enabled: true, notifyMarksChanged: true, delaySeconds, identityMode };
  }
  const hasWebhook = await hasActiveSelectionChangedWebhook(executor);
  return {
    enabled: hasWebhook,
    notifyMarksChanged: false,
    delaySeconds,
    identityMode,
  };
}

/**
 * Query a viewer's current live, processed, non-hidden marked photo IDs
 * (likes, favorites, color_labels) for an event.
 */
async function queryViewerMarkedPhotoIds(eventId, viewer, identityMode = 'simple', executor = db) {
  const q = wherePhotoProcessed(executor('photo_feedback'))
    .modify(joinLivePhotos, 'photo_feedback.photo_id', 'photos.id')
    .where('photo_feedback.event_id', eventId)
    .where('photo_feedback.is_hidden', formatBoolean(false))
    .whereIn('photo_feedback.feedback_type', MARK_FEEDBACK_TYPES)
    .where(function () {
      this.whereNot('photo_feedback.feedback_type', 'color_label');
      this.orWhere(function () {
        this.where('photo_feedback.feedback_type', 'color_label');
        scopeColorLabelsToMode(this, identityMode, 'photo_feedback.guest_identifier');
      });
    });
  scopeToViewer(q, viewer, 'photo_feedback');
  const rows = await q.distinct('photo_feedback.photo_id').select('photo_feedback.photo_id');
  return [...new Set(rows.map((r) => Number(r.photo_id)).filter(Number.isInteger))].sort((a, b) => a - b);
}

/**
 * Capture the viewer's pre-change marked photo IDs BEFORE a mark/unmark mutation
 * if and only if tracking is active for this event AND no snapshot row exists
 * yet. Returns null when tracking is off or on error (zero extra writes/reads
 * for untracked events).
 *
 * When running inside a transaction (`executor.savepoint`), wraps the reads in
 * a savepoint so any SQL error rolls back only the savepoint and never aborts
 * the parent PostgreSQL transaction.
 */
async function captureBaselineIfNeeded(eventId, viewer, feedbackType, executor = db) {
  const run = async (exec) => {
    if (!MARK_FEEDBACK_TYPES.includes(feedbackType)) return { tracked: false };
    const config = await getTrackingConfig(eventId, exec);
    if (!config.enabled) return { tracked: false };

    const viewerKey = viewerKeyOf(viewer);
    if (!viewerKey) return { tracked: false };

    const existing = await exec('guest_mark_snapshots')
      .where({ event_id: eventId, guest_identifier: viewerKey })
      .first('id');
    if (existing) {
      return { tracked: true, needsSeed: false };
    }

    const preChangePhotoIds = await queryViewerMarkedPhotoIds(
      eventId,
      viewer,
      config.identityMode,
      exec,
    );
    return { tracked: true, needsSeed: true, preChangePhotoIds };
  };

  try {
    if (executor && typeof executor.savepoint === 'function') {
      return await executor.savepoint(async (sp) => run(sp));
    }
    return await run(executor);
  } catch (err) {
    logger.warn('marksDigestService.captureBaselineIfNeeded failed', {
      eventId, error: err.message,
    });
    return null;
  }
}

/**
 * Record a guest mark/unmark change for debounced notification.
 * Best-effort: never throws.
 */
async function recordMarkChange(
  eventId,
  { guestId = null, guestIdentifier = null, guestName = null, feedbackType, baseline = null } = {},
) {
  try {
    if (!MARK_FEEDBACK_TYPES.includes(feedbackType)) return;
    if (baseline && baseline.tracked === false) return;

    if (!baseline) {
      const config = await getTrackingConfig(eventId, db);
      if (!config.enabled) return;
    }

    const viewer = { guestId: guestId || null, guestIdentifier: guestIdentifier || null };
    const viewerKey = viewerKeyOf(viewer);
    if (!viewerKey) return;

    const now = new Date().toISOString();
    const updateFields = {
      last_changed_at: now,
      updated_at: now,
      ...(viewer.guestId ? { guest_id: viewer.guestId } : {}),
      ...(guestName ? { guest_name: guestName } : {}),
    };

    const updated = await db('guest_mark_snapshots')
      .where({ event_id: eventId, guest_identifier: viewerKey })
      .update(updateFields);
    if (updated > 0) return;

    const seedIds = parseMarkedIds(baseline?.preChangePhotoIds || []);
    try {
      await db('guest_mark_snapshots').insert({
        event_id: eventId,
        guest_id: viewer.guestId || null,
        guest_identifier: viewerKey,
        guest_name: guestName || null,
        marked_photo_ids: JSON.stringify(seedIds),
        last_changed_at: now,
        last_notified_at: null,
        claim_token: null,
        claimed_at: null,
        created_at: now,
        updated_at: now,
      });
    } catch (insertErr) {
      if (!isUniqueViolation(insertErr)) throw insertErr;
      await db('guest_mark_snapshots')
        .where({ event_id: eventId, guest_identifier: viewerKey })
        .update(updateFields);
    }
  } catch (err) {
    logger.warn('marksDigestService.recordMarkChange failed', {
      eventId, error: err.message,
    });
  }
}

function buildLightroomSearch(filenames) {
  return [...new Set((filenames || []).map((name) => path.parse(name).name))].join(', ');
}

/**
 * Anonymize mark snapshots belonging to a deleted/forgotten guest.
 */
async function anonymizeGuest(guestId, executor = db) {
  if (!guestId) return;
  if (!(await executor.schema.hasTable('guest_mark_snapshots'))) return;
  await executor('guest_mark_snapshots')
    .where({ guest_id: guestId })
    .update({
      guest_id: null,
      guest_name: null,
      last_changed_at: null,
      claim_token: null,
      claimed_at: null,
      updated_at: new Date().toISOString(),
    });
}

/**
 * Merge mark snapshots from source guests into the surviving guest inside a transaction.
 */
async function mergeGuests(trx, survivor, sourceGuestIds) {
  if (!survivor?.id || !Array.isArray(sourceGuestIds) || sourceGuestIds.length === 0) return;
  if (!(await trx.schema.hasTable('guest_mark_snapshots'))) return;

  const allIds = [survivor.id, ...sourceGuestIds];
  const allKeys = allIds.map((id) => `guest:${id}`);
  const rows = await trx('guest_mark_snapshots')
    .where({ event_id: survivor.event_id })
    .where((qb) => qb.whereIn('guest_id', allIds).orWhereIn('guest_identifier', allKeys));

  if (rows.length === 0) return;

  const mergedPhotoIds = [...new Set(
    rows.flatMap((row) => parseMarkedIds(row.marked_photo_ids)),
  )].sort((a, b) => a - b);

  let latestChangedAt = null;
  let latestNotifiedAt = null;
  for (const row of rows) {
    if (row.last_changed_at && (!latestChangedAt || row.last_changed_at > latestChangedAt)) {
      latestChangedAt = row.last_changed_at;
    }
    if (row.last_notified_at && (!latestNotifiedAt || row.last_notified_at > latestNotifiedAt)) {
      latestNotifiedAt = row.last_notified_at;
    }
  }

  await trx('guest_mark_snapshots').whereIn('id', rows.map((r) => r.id)).del();

  const now = new Date().toISOString();
  await trx('guest_mark_snapshots').insert({
    event_id: survivor.event_id,
    guest_id: survivor.id,
    guest_identifier: viewerKeyOf({ guestId: survivor.id }),
    guest_name: survivor.name || null,
    marked_photo_ids: JSON.stringify(mergedPhotoIds),
    last_changed_at: latestChangedAt,
    last_notified_at: latestNotifiedAt,
    claim_token: null,
    claimed_at: null,
    created_at: now,
    updated_at: now,
  });
}

module.exports = {
  MARK_FEEDBACK_TYPES,
  viewerKeyOf,
  parseMarkedIds,
  hasActiveSelectionChangedWebhook,
  clearSelectionChangedWebhookCache,
  getTrackingConfig,
  queryViewerMarkedPhotoIds,
  captureBaselineIfNeeded,
  recordMarkChange,
  buildLightroomSearch,
  anonymizeGuest,
  mergeGuests,
};
