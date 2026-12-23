'use strict';

/**
 * Canonical SHA-256 identity & source-version manifest helpers (#2251).
 *
 * Adapted from `/home/conor/PicPeak/album-designer/approval_record.py`,
 * `source_integrity.py`, and `picpeak_bridge.cjs`. Uses DB metadata only —
 * never reads original image files from disk/S3.
 */

const crypto = require('crypto');

function canonicalize(value) {
  if (value === null || value === undefined) return null;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new TypeError('Non-finite number in canonical digest');
    return value;
  }
  if (typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(canonicalize);
  const out = {};
  for (const key of Object.keys(value).sort()) {
    if (value[key] !== undefined) out[key] = canonicalize(value[key]);
  }
  return out;
}

function canonicalSha256(value) {
  const json = JSON.stringify(canonicalize(value));
  return crypto.createHash('sha256').update(json).digest('hex');
}

function toIsoOrNull(value) {
  if (!value) return null;
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value.toISOString();
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? String(value) : parsed.toISOString();
}

/**
 * Deterministic source-version fingerprint for a gallery photo row.
 * Changes whenever the photo is replaced, edited, resized, hidden, or trashed.
 */
function photoSourceVersion(photoRow) {
  return canonicalSha256([
    Number(photoRow.id),
    photoRow.filename || null,
    photoRow.size_bytes === null || photoRow.size_bytes === undefined ? null : Number(photoRow.size_bytes),
    photoRow.width === null || photoRow.width === undefined ? null : Number(photoRow.width),
    photoRow.height === null || photoRow.height === undefined ? null : Number(photoRow.height),
    photoRow.content_sha256 || null,
    photoRow.rendition_version ?? null,
    photoRow.edit_applied_rev ?? null,
    photoRow.visibility || 'visible',
    toIsoOrNull(photoRow.deleted_at),
  ]);
}

function collectUsedPhotoIds(spreads, coverPhotoId) {
  const ids = new Set();
  for (const spread of spreads || []) {
    for (const slot of spread.slots || []) {
      if (slot?.photoId !== undefined && slot?.photoId !== null) {
        ids.add(String(slot.photoId));
      }
    }
  }
  if (coverPhotoId !== null && coverPhotoId !== undefined) {
    ids.add(String(coverPhotoId));
  }
  return [...ids].sort((a, b) => Number(a) - Number(b));
}

/**
 * Build the source manifest mapping every used photo ID to its exact DB version.
 */
function buildSourceManifest(spreads, coverPhotoId, photosById) {
  const manifest = {};
  for (const id of collectUsedPhotoIds(spreads, coverPhotoId)) {
    const row = photosById.get(id);
    if (!row) {
      manifest[id] = { version: null, width: null, height: null, filename: null };
      continue;
    }
    manifest[id] = {
      version: photoSourceVersion(row),
      width: row.width === null || row.width === undefined ? null : Number(row.width),
      height: row.height === null || row.height === undefined ? null : Number(row.height),
      filename: row.filename || null,
    };
  }
  return {
    manifest,
    manifestSha256: canonicalSha256(manifest),
  };
}

function computeDesignSha256({ title, formatSpec, spreads, coverPhotoId, coverCrop }) {
  const normalizedSpreads = (spreads || []).map((sp) => ({
    id: sp.id,
    chapter: sp.chapter || null,
    layout: sp.layout,
    rects: sp.rects,
    slots: (sp.slots || []).map((slot) => ({
      photoId: Number(slot.photoId),
      focusX: Number(slot.focusX ?? 0.5),
      focusY: Number(slot.focusY ?? 0.5),
    })),
  }));
  return canonicalSha256({
    title: title || '',
    formatSpec: formatSpec || {},
    spreads: normalizedSpreads,
    coverPhotoId: coverPhotoId === null || coverPhotoId === undefined ? null : Number(coverPhotoId),
    coverCrop: {
      focusX: Number(coverCrop?.focusX ?? 0.5),
      focusY: Number(coverCrop?.focusY ?? 0.5),
    },
  });
}

function computeApprovalSha256({
  draftId,
  revisionId,
  designSha256,
  sourceManifestSha256,
  approvedAt,
  actorType,
  sessionDigest,
}) {
  return canonicalSha256({
    schemaVersion: 1,
    draftId,
    revisionId,
    designSha256,
    sourceManifestSha256,
    approvedAt,
    actorType,
    sessionDigest: sessionDigest || null,
  });
}

/**
 * Compare a revision's frozen source manifest against live eligible photos.
 */
function evaluateSourceFreshness(revision, livePhotosById) {
  const manifest = revision?.sourceManifest || {};
  const missingPhotoIds = [];
  const changedPhotoIds = [];

  for (const [idStr, entry] of Object.entries(manifest)) {
    const live = livePhotosById.get(idStr);
    if (!live) {
      missingPhotoIds.push(Number(idStr));
      continue;
    }
    const currentVersion = photoSourceVersion(live);
    if (!entry?.version || currentVersion !== entry.version) {
      changedPhotoIds.push(Number(idStr));
    }
  }

  return {
    fresh: missingPhotoIds.length === 0 && changedPhotoIds.length === 0,
    missingPhotoIds,
    changedPhotoIds,
  };
}

module.exports = {
  canonicalSha256,
  photoSourceVersion,
  collectUsedPhotoIds,
  buildSourceManifest,
  computeDesignSha256,
  computeApprovalSha256,
  evaluateSourceFreshness,
};
