'use strict';

/**
 * Dedicated DB-leased background worker for timestamp-first album draft jobs (#2251).
 *
 * Modelled on `backend/src/services/printSales/worker.js`:
 * - Single-slot lease with heartbeat renewal & stale-heartbeat crash recovery.
 * - Strictly metadata-only: queries `photos` via canonical visibility helpers;
 *   zero image file / S3 / pixel reads.
 * - Append-only revision creation: NEVER overwrites manual edits, published
 *   revisions, or approval history.
 */

const crypto = require('crypto');
const { isTrue } = require('../../utils/galleryLifecycle');
const logger = require('../../utils/logger');
const { prepareSelectionInputs } = require('./captureTimeAdapter');
const { selectTimestampPhotos, STRATEGY_VERSION } = require('./timestampSelection');
const { buildTimestampDraftSpreads, FORMAT_PRESETS, DEFAULT_MAX_CROP } = require('./layoutEngine');
const {
  photoSourceVersion,
  buildSourceManifest,
  computeDesignSha256,
} = require('./identity');
const { loadEligiblePhotos } = require('./service');

const LEASE_MS = 2 * 60e3;
const HEARTBEAT_MS = 20e3;
const MAX_ATTEMPTS = 3;

const nowIso = () => new Date().toISOString();

const isUniqueViolation = (err) => (
  ['23505', 'SQLITE_CONSTRAINT', 'SQLITE_CONSTRAINT_UNIQUE'].includes(err?.code)
  || /UNIQUE constraint failed|duplicate key value/i.test(err?.message || '')
);

function createWorker({ db, leaseMs = LEASE_MS, heartbeatMs = HEARTBEAT_MS }) {
  async function runOne() {
    let job = null;
    for (let pickAttempt = 0; pickAttempt < 5 && !job; pickAttempt += 1) {
      let skippedTerminal = false;
      job = await db.transaction(async (trx) => {
        if (await trx.schema.hasTable('feature_flags')) {
          const flag = await trx('feature_flags').where({ key: 'albumDrafts' }).first();
          if (!isTrue(flag?.value)) return null;
        }

        const cutoff = new Date(Date.now() - leaseMs).toISOString();
        // Reclaim stale running leases whose heartbeat expired.
        await trx('album_draft_jobs')
          .where({ status: 'running' })
          .where((q) => q.where('heartbeat', '<', cutoff).orWhereNull('heartbeat'))
          .update({
            status: 'queued',
            claim: null,
            heartbeat: null,
            error: 'Interrupted generation recovered',
          });

        // Single-slot execution: wait if another live lease is running.
        const activeLease = await trx('album_draft_jobs')
          .where({ status: 'running' })
          .where('heartbeat', '>=', cutoff)
          .first('id');
        if (activeLease) return null;

        const next = await trx('album_draft_jobs')
          .where({ status: 'queued' })
          .orderBy('created_at', 'asc')
          .orderBy('id', 'asc')
          .first();
        if (!next) return null;

        if (Number(next.attempts || 0) >= MAX_ATTEMPTS) {
          await trx('album_draft_jobs').where({ id: next.id }).update({
            status: 'failed',
            active_dedup_key: null,
            claim: null,
            heartbeat: null,
            finished_at: nowIso(),
            error: 'Generation exceeded maximum retry attempts',
          });
          skippedTerminal = true;
          return null;
        }

        const claim = crypto.randomUUID();
        const ts = nowIso();
        const changed = await trx('album_draft_jobs')
          .where({ id: next.id, status: 'queued' })
          .update({
            status: 'running',
            claim,
            heartbeat: ts,
            started_at: next.started_at || ts,
            attempts: Number(next.attempts || 0) + 1,
          });
        return changed ? { ...next, status: 'running', claim, attempts: Number(next.attempts || 0) + 1 } : null;
      });
      if (!skippedTerminal) break;
    }

    if (!job) return false;

    const controller = new AbortController();
    const { signal } = controller;
    const startedMs = Date.now();
    let heartbeat = Promise.resolve();
    const timer = setInterval(() => {
      heartbeat = heartbeat.then(async () => {
        if (signal.aborted) return;
        const current = await db('album_draft_jobs').where({ id: job.id }).first('status', 'claim');
        if (!current || current.status !== 'running' || current.claim !== job.claim) {
          controller.abort(new Error('Album draft job was cancelled or lease lost'));
          return;
        }
        await db('album_draft_jobs')
          .where({ id: job.id, claim: job.claim, status: 'running' })
          .update({ heartbeat: nowIso() });
      }).catch((err) => {
        logger.warn('Album draft job heartbeat failed', { jobId: job.id, error: err.message });
      });
    }, heartbeatMs);
    if (typeof timer.unref === 'function') timer.unref();

    try {
      const params = JSON.parse(job.params_json || '{}');
      const formatSpec = params.formatSpec || FORMAT_PRESETS.landscape;
      const targetPhotos = Number(params.targetPhotos || 80);
      const photosPerSpread = Number(params.photosPerSpread || 3);
      const mustUseSet = new Set((params.mustUsePhotoIds || []).map(Number));
      const excludedSet = new Set((params.excludedPhotoIds || []).map(Number));
      const groupByCategory = Boolean(params.groupByCategory);

      const { rows: eligibleRows, byId: photosById } = await loadEligiblePhotos(db, job.event_id);
      signal.throwIfAborted();

      const { records, diagnostics } = prepareSelectionInputs(eligibleRows, {
        mustUseSet,
        excludedSet,
      });
      const selection = selectTimestampPhotos(records, {
        count: targetPhotos,
        mixedOffsets: diagnostics.mixedOffsets,
      });
      signal.throwIfAborted();

      const sourceVersionById = new Map();
      for (const row of eligibleRows) {
        sourceVersionById.set(String(row.id), photoSourceVersion(row));
      }

      const existingDraft = await db('album_drafts').where({ id: job.draft_id }).first();
      if (!existingDraft) {
        await db('album_draft_jobs').where({ id: job.id, claim: job.claim }).update({
          status: 'cancelled',
          active_dedup_key: null,
          claim: null,
          heartbeat: null,
          finished_at: nowIso(),
          error: 'Draft was deleted',
        });
        return true;
      }

      const prevRev = existingDraft.current_revision_id
        ? await db('album_draft_revisions').where({ id: existingDraft.current_revision_id }).first('cover_photo_id', 'cover_crop_json')
        : null;
      const candidateCoverId = prevRev?.cover_photo_id != null && !excludedSet.has(Number(prevRev.cover_photo_id))
        ? Number(prevRev.cover_photo_id)
        : null;

      const built = buildTimestampDraftSpreads(selection.photoIds, photosById, {
        formatSpec,
        photosPerSpread,
        maxCrop: DEFAULT_MAX_CROP,
        groupByCategory,
        existingCoverPhotoId: candidateCoverId,
        sourceVersionById,
      });
      signal.throwIfAborted();

      const keptSameCover = candidateCoverId !== null && built.coverPhotoId === candidateCoverId;
      const coverCrop = keptSameCover && prevRev?.cover_crop_json
        ? JSON.parse(prevRev.cover_crop_json)
        : built.coverCrop;
      const { manifest, manifestSha256 } = buildSourceManifest(built.spreads, built.coverPhotoId, photosById);

      const report = {
        ...selection.report,
        diagnostics,
        layout: built.layoutReport,
      };
      const durationMs = Date.now() - startedMs;
      const ts = nowIso();
      const revId = crypto.randomUUID();
      for (let attempt = 0; attempt < 4; attempt += 1) {
        try {
          await db.transaction(async (trx) => {
            const jobQ = trx('album_draft_jobs').where({ id: job.id, claim: job.claim, status: 'running' });
            if (trx.client.config.client === 'pg') jobQ.forUpdate();
            const freshJob = await jobQ.first();
            if (!freshJob) return;

            const draftQ = trx('album_drafts').where({ id: job.draft_id });
            if (trx.client.config.client === 'pg') draftQ.forUpdate();
            const freshDraft = await draftQ.first();
            if (!freshDraft) {
              await trx('album_draft_jobs').where({ id: job.id }).update({
                status: 'cancelled',
                active_dedup_key: null,
                claim: null,
                heartbeat: null,
                finished_at: ts,
                error: 'Draft was deleted',
              });
              return;
            }

            const maxRow = await trx('album_draft_revisions')
              .where({ draft_id: freshDraft.id })
              .max('revision_number as maxRev')
              .first();
            const nextNumber = Number(maxRow?.maxRev || 0) + 1;

            // Append-only revision: NEVER overwrites manual edits, published_revision_id, or approval history!
            const revDesignSha256 = computeDesignSha256({
              title: freshDraft.title,
              formatSpec,
              spreads: built.spreads,
              coverPhotoId: built.coverPhotoId,
              coverCrop,
            });
            await trx('album_draft_revisions').insert({
              id: revId,
              draft_id: freshDraft.id,
              revision_number: nextNumber,
              parent_revision_id: freshDraft.current_revision_id || null,
              source_kind: 'generated',
              strategy: params.strategy || STRATEGY_VERSION,
              title: freshDraft.title,
              format_spec_json: JSON.stringify(formatSpec),
              spreads_json: JSON.stringify(built.spreads),
              cover_photo_id: built.coverPhotoId,
              cover_crop_json: JSON.stringify(coverCrop),
              source_manifest_json: JSON.stringify(manifest),
              source_manifest_sha256: manifestSha256,
              design_sha256: revDesignSha256,
              generator_report_json: JSON.stringify(report),
              mutation_id: null,
              is_frozen: false,
              created_by_admin_id: job.requested_by_admin_id || null,
              created_at: ts,
            });

            await trx('album_drafts').where({ id: freshDraft.id }).update({
              current_revision_id: revId,
              updated_at: ts,
            });

            await trx('album_draft_jobs').where({ id: job.id }).update({
              status: 'completed',
              active_dedup_key: null,
              claim: null,
              heartbeat: null,
              result_revision_id: revId,
              duration_ms: durationMs,
              error: null,
              finished_at: ts,
            });
          });
          break;
        } catch (err) {
          if (attempt < 3 && isUniqueViolation(err)) continue;
          throw err;
        }
      }
    } catch (err) {
      if (signal.aborted) return true;
      const terminal = Number(job.attempts || 0) >= MAX_ATTEMPTS
        || /must-use|Conflicting duplicate|Choose between/i.test(err?.message || '');
      logger.warn('Album draft generation failed', { jobId: job.id, draftId: job.draft_id, error: err.message });
      await db('album_draft_jobs')
        .where({ id: job.id, claim: job.claim, status: 'running' })
        .update({
          status: terminal ? 'failed' : 'queued',
          active_dedup_key: terminal ? null : job.dedup_key,
          claim: null,
          heartbeat: null,
          error: String(err.message || 'Generation failed').slice(0, 500),
          ...(terminal ? { finished_at: nowIso() } : {}),
        });
    } finally {
      clearInterval(timer);
      await heartbeat;
    }

    return true;
  }

  return { runOne };
}

let timer = null;
let running = null;
let stopped = true;

function nudge() {
  if (stopped || running) return;
  const { db } = require('../../database/db');
  running = (async () => {
    const worker = createWorker({ db });
    for (let i = 0; i < 10 && !stopped; i += 1) {
      const processed = await worker.runOne();
      if (!processed) break;
    }
  })()
    .catch((err) => logger.error('Album draft worker error', { error: err.message }))
    .finally(() => { running = null; });
}

function start() {
  if (!stopped) return;
  stopped = false;
  timer = setInterval(nudge, 5000);
  if (typeof timer.unref === 'function') timer.unref();
}

async function stop() {
  stopped = true;
  clearInterval(timer);
  timer = null;
  await running;
}

module.exports = {
  createWorker,
  start,
  stop,
  nudge,
  LEASE_MS,
  MAX_ATTEMPTS,
};
