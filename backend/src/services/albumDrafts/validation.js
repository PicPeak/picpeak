'use strict';

/**
 * Pure structural validation & metadata preflight for album drafts (#2251).
 *
 * Adapted from `/home/conor/PicPeak/album-designer/renderer.py`
 * (`validate_project` + pure metadata preflight — NO Pillow / pixel reads).
 */

const { DEFAULT_MAX_CROP, computeSlotWarnings } = require('./layoutEngine');
const { evaluateSourceFreshness } = require('./identity');

const MAX_SPREADS_DEFAULT = 40;
const MAX_SLOTS_PER_SPREAD = 4;

function isValidRect(rect) {
  if (!Array.isArray(rect) || rect.length !== 4) return false;
  const [x, y, w, h] = rect;
  if (![x, y, w, h].every((v) => typeof v === 'number' && Number.isFinite(v))) return false;
  if (x < -0.001 || y < -0.001 || w <= 0 || h <= 0) return false;
  if (x + w > 1.001 || y + h > 1.001) return false;
  return true;
}

function isUnitCoord(v) {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= 1;
}

/**
 * Validate draft spreads structure and ensure every referenced photo belongs
 * to `eligiblePhotosById`. Returns `{ valid, errors, normalizedSpreads }`.
 */
function validateSpreads(spreads, eligiblePhotosById, { maxSpreads = MAX_SPREADS_DEFAULT } = {}) {
  const errors = [];
  if (!Array.isArray(spreads) || spreads.length === 0) {
    return { valid: false, errors: ['At least one spread is required'], normalizedSpreads: [] };
  }
  if (spreads.length > maxSpreads) {
    return { valid: false, errors: [`Draft cannot exceed ${maxSpreads} spreads`], normalizedSpreads: [] };
  }

  const seenSpreadIds = new Set();
  const normalizedSpreads = [];

  for (let i = 0; i < spreads.length; i += 1) {
    const sp = spreads[i];
    if (!sp || typeof sp !== 'object') {
      errors.push(`Spread ${i + 1} must be an object`);
      continue;
    }
    const id = typeof sp.id === 'string' && sp.id.trim().length > 0 ? sp.id.trim().slice(0, 64) : '';
    if (!id) {
      errors.push(`Spread ${i + 1} must have a non-empty id`);
      continue;
    }
    if (seenSpreadIds.has(id)) {
      errors.push(`Duplicate spread id "${id}"`);
      continue;
    }
    seenSpreadIds.add(id);

    const slots = sp.slots;
    const rects = sp.rects;
    if (!Array.isArray(slots) || slots.length === 0 || slots.length > MAX_SLOTS_PER_SPREAD) {
      errors.push(`Spread "${id}" must contain between 1 and ${MAX_SLOTS_PER_SPREAD} photos`);
      continue;
    }
    if (!Array.isArray(rects) || rects.length !== slots.length) {
      errors.push(`Spread "${id}" rects count must match slots count`);
      continue;
    }

    const seenInSpread = new Set();
    const normRects = [];
    const normSlots = [];
    for (let j = 0; j < slots.length; j += 1) {
      const rect = rects[j];
      if (!isValidRect(rect)) {
        errors.push(`Spread "${id}" slot ${j + 1} has invalid normalized frame coordinates`);
        continue;
      }
      normRects.push(rect.map((v) => Math.round(v * 10000) / 10000));

      const slot = slots[j];
      const photoId = Number(slot?.photoId);
      if (!Number.isInteger(photoId) || photoId < 1) {
        errors.push(`Spread "${id}" slot ${j + 1} has an invalid photoId`);
        continue;
      }
      if (!eligiblePhotosById.has(String(photoId))) {
        errors.push(`Photo ${photoId} on spread "${id}" is not available in this gallery`);
        continue;
      }
      if (seenInSpread.has(photoId)) {
        errors.push(`Photo ${photoId} appears more than once on spread "${id}"`);
        continue;
      }
      seenInSpread.add(photoId);

      const focusX = slot.focusX === undefined ? 0.5 : Number(slot.focusX);
      const focusY = slot.focusY === undefined ? 0.5 : Number(slot.focusY);
      if (!isUnitCoord(focusX) || !isUnitCoord(focusY)) {
        errors.push(`Spread "${id}" slot ${j + 1} focal point must be within [0, 1]`);
        continue;
      }

      normSlots.push({
        photoId,
        focusX: Math.round(focusX * 10000) / 10000,
        focusY: Math.round(focusY * 10000) / 10000,
        sourceVersion: typeof slot.sourceVersion === 'string' ? slot.sourceVersion : null,
        warnings: Array.isArray(slot.warnings) ? slot.warnings.filter((w) => typeof w === 'string') : [],
      });
    }

    normalizedSpreads.push({
      id,
      chapter: typeof sp.chapter === 'string' && sp.chapter.trim() ? sp.chapter.trim().slice(0, 120) : null,
      layout: typeof sp.layout === 'string' && sp.layout.trim() ? sp.layout.trim().slice(0, 64) : 'custom',
      rects: normRects,
      slots: normSlots,
    });
  }

  return {
    valid: errors.length === 0,
    errors,
    normalizedSpreads,
  };
}

/**
 * Pure metadata preflight for a revision against live gallery photos.
 * Zero pixel or filesystem reads.
 */
function preflightRevisionMetadata(revision, livePhotosById, formatSpec, { maxCrop = DEFAULT_MAX_CROP } = {}) {
  const freshness = evaluateSourceFreshness(revision, livePhotosById);
  const warnings = [];
  const spreadRatio = Number(formatSpec?.spreadRatio || 2.67);
  const spreads = Array.isArray(revision?.spreads) ? revision.spreads : [];

  for (const spread of spreads) {
    const slots = spread.slots || [];
    const rects = spread.rects || [];
    for (let i = 0; i < slots.length; i += 1) {
      const slot = slots[i];
      const rect = rects[i];
      const photo = livePhotosById.get(String(slot.photoId));
      if (!photo) {
        warnings.push({ spreadId: spread.id, photoId: Number(slot.photoId), code: 'SOURCE_UNAVAILABLE' });
        continue;
      }
      if (rect) {
        const codes = computeSlotWarnings({
          photo,
          rect,
          spreadRatio,
          maxCrop,
          formatSpec,
          slotCount: slots.length,
        });
        for (const code of codes) {
          warnings.push({ spreadId: spread.id, photoId: Number(slot.photoId), code });
        }
      }
    }
  }

  return {
    fresh: freshness.fresh,
    missingPhotoIds: freshness.missingPhotoIds,
    changedPhotoIds: freshness.changedPhotoIds,
    warningCount: warnings.length,
    warnings,
  };
}

module.exports = {
  MAX_SPREADS_DEFAULT,
  MAX_SLOTS_PER_SPREAD,
  validateSpreads,
  preflightRevisionMetadata,
};
