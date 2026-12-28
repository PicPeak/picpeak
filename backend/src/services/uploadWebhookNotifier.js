'use strict';

const { db } = require('../database/db');
const logger = require('../utils/logger');
const { isUniqueViolation } = require('../utils/dbErrors');
const { livePhotos } = require('../utils/photoVisibility');
const webhookService = require('./webhookService');

const BATCH_NOTIFICATION_RETENTION_DAYS = 30;

/**
 * Called whenever an async-queued photo settles ('complete' or permanently 'failed').
 * Fires `upload.failed` if it failed, and fires `upload.completed` AT MOST ONCE per
 * `upload_id` batch once all live photos in that batch have settled.
 * Skips editor-origin duplicates (`duplicate_of_photo_id` set) so saving an edited
 * copy in the photo editor does not emit spurious `upload.completed` webhooks.
 * Best-effort: never throws.
 */
async function notifyAsyncPhotoSettled(photoId, { failed = false, error = null } = {}) {
  try {
    const photo = await livePhotos(db)
      .where({ id: photoId })
      .first('id', 'event_id', 'upload_id', 'uploaded_by', 'filename', 'original_filename', 'duplicate_of_photo_id');
    if (!photo) return;
    if (photo.duplicate_of_photo_id) return;

    const event = await db('events').where({ id: photo.event_id }).first();
    if (!event) return;

    const eventSubject = webhookService.buildEventSubject(event);

    if (failed) {
      await webhookService.fire('upload.failed', {
        event: eventSubject,
        upload_id: photo.upload_id || null,
        uploaded_by: photo.uploaded_by || 'admin',
        photo: {
          id: photo.id,
          filename: photo.filename,
          original_filename: photo.original_filename,
        },
        error: error ? String(error) : 'Processing failed',
      });
    }

    if (!photo.upload_id) return;

    const remainingRow = await livePhotos(db)
      .where({ upload_id: photo.upload_id })
      .whereIn('processing_status', ['pending', 'processing'])
      .count('id as count')
      .first();
    if (Number(remainingRow?.count || 0) > 0) return;

    try {
      await db('upload_batch_notifications').insert({
        upload_id: photo.upload_id,
        event_id: photo.event_id,
        notified_at: new Date().toISOString(),
      });
    } catch (insertErr) {
      if (isUniqueViolation(insertErr)) return;
      throw insertErr;
    }

    const statusRows = await livePhotos(db)
      .where({ upload_id: photo.upload_id })
      .whereIn('processing_status', ['complete', 'failed'])
      .groupBy('processing_status')
      .select('processing_status')
      .count('id as count');

    let completedCount = 0;
    let failedCount = 0;
    for (const row of statusRows) {
      if (row.processing_status === 'complete') completedCount = Number(row.count) || 0;
      else if (row.processing_status === 'failed') failedCount = Number(row.count) || 0;
    }

    if (completedCount > 0) {
      await webhookService.fire('upload.completed', {
        event: eventSubject,
        upload_id: photo.upload_id,
        uploaded_by: photo.uploaded_by || 'admin',
        count: completedCount,
        failed_count: failedCount,
        total_count: completedCount + failedCount,
      });
    }
  } catch (err) {
    logger.warn('uploadWebhookNotifier.notifyAsyncPhotoSettled failed', {
      photoId, error: err.message,
    });
  }
}

async function pruneOldBatchNotifications(retentionDays = BATCH_NOTIFICATION_RETENTION_DAYS) {
  try {
    const cutoffIso = new Date(Date.now() - retentionDays * 24 * 60 * 60 * 1000).toISOString();
    return await db('upload_batch_notifications')
      .where('notified_at', '<', cutoffIso)
      .del();
  } catch (err) {
    logger.warn('uploadWebhookNotifier.pruneOldBatchNotifications failed', {
      error: err.message,
    });
    return 0;
  }
}

async function notifySyncBatchFailed(event, uploadedBy, errors = []) {
  try {
    if (!event || !Array.isArray(errors) || errors.length === 0) return;
    await webhookService.fire('upload.failed', {
      event: webhookService.buildEventSubject(event),
      upload_id: null,
      uploaded_by: uploadedBy || 'admin',
      failed_count: errors.length,
      errors,
    });
  } catch (err) {
    logger.warn('uploadWebhookNotifier.notifySyncBatchFailed failed', {
      eventId: event?.id, error: err.message,
    });
  }
}

async function notifySyncBatchCompleted(event, uploadedBy, { count, failedCount = 0, totalCount } = {}) {
  try {
    if (!event || !(Number(count) > 0)) return;
    const completedCount = Number(count);
    const failed = Number(failedCount) || 0;
    await webhookService.fire('upload.completed', {
      event: webhookService.buildEventSubject(event),
      upload_id: null,
      uploaded_by: uploadedBy || 'admin',
      count: completedCount,
      failed_count: failed,
      total_count: totalCount != null ? Number(totalCount) : completedCount + failed,
    });
  } catch (err) {
    logger.warn('uploadWebhookNotifier.notifySyncBatchCompleted failed', {
      eventId: event?.id, error: err.message,
    });
  }
}

module.exports = {
  notifyAsyncPhotoSettled,
  notifySyncBatchFailed,
  notifySyncBatchCompleted,
  pruneOldBatchNotifications,
};
