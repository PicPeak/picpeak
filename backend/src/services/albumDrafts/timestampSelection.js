'use strict';

/**
 * Pure, deterministic timestamp-first photo selection for album drafts (#2251).
 *
 * Direct port of `/home/conor/PicPeak/album-designer/timestamp_selection.py`.
 * Fills the largest uncovered capture-time interval first (O(N * target)),
 * breaking equal time-distance ties by ordinal distance so bursts/repeated
 * timestamps spread evenly instead of clumping at the start.
 *
 * Never mutates input arrays or objects. Zero filesystem, DB, pixel, or AI deps.
 */

const STRATEGY_VERSION = 'timestamp_v1';

function compareIds(a, b) {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

function normalizeInputRecord(raw) {
  if (!raw || typeof raw !== 'object') {
    throw new TypeError('Each photo record must be an object');
  }
  if (typeof raw.id !== 'string' || raw.id.trim().length === 0) {
    throw new TypeError('Each photo record must have a non-empty string id');
  }
  const hasTime = raw.captureTimeMs !== null && raw.captureTimeMs !== undefined;
  if (hasTime && (typeof raw.captureTimeMs !== 'number' || !Number.isFinite(raw.captureTimeMs))) {
    throw new TypeError(`Photo ${raw.id} has an invalid captureTimeMs value`);
  }
  return {
    id: raw.id,
    captureTimeMs: hasTime ? raw.captureTimeMs : null,
    mustUse: Boolean(raw.mustUse),
    excluded: Boolean(raw.excluded),
  };
}

function recordsMatch(a, b) {
  return (
    a.captureTimeMs === b.captureTimeMs
    && a.mustUse === b.mustUse
    && a.excluded === b.excluded
  );
}

/**
 * Select up to `count` photos evenly across the capture-time range while
 * honoring exclusions (precedence over must-use) and must-use pins.
 */
function selectTimestampPhotos(photos, { count = 80, mixedOffsets = false } = {}) {
  if (!Array.isArray(photos)) {
    throw new TypeError('photos must be an array');
  }
  if (!Number.isInteger(count) || count < 1 || count > 100) {
    throw new RangeError('Choose between 1 and 100 photos for a timestamp draft');
  }

  // Collapse identical duplicate IDs; reject conflicting duplicate metadata.
  const byId = new Map();
  const inputOrder = [];
  for (let i = 0; i < photos.length; i += 1) {
    const rec = normalizeInputRecord(photos[i]);
    if (byId.has(rec.id)) {
      if (!recordsMatch(byId.get(rec.id), rec)) {
        throw new Error(`Conflicting duplicate metadata for photo id "${rec.id}"`);
      }
      continue;
    }
    byId.set(rec.id, rec);
    inputOrder.push(rec);
  }

  const eligibleRaw = inputOrder.filter((rec) => !rec.excluded);
  const excludedCount = inputOrder.length - eligibleRaw.length;
  const missingCaptureTimes = eligibleRaw.filter((rec) => rec.captureTimeMs === null).length;

  if (eligibleRaw.length === 0) {
    return {
      photoIds: [],
      report: {
        strategy: STRATEGY_VERSION,
        inputCount: inputOrder.length,
        eligibleCount: 0,
        selectedCount: 0,
        requestedCount: count,
        mustUseCount: 0,
        excludedCount,
        missingCaptureTimes: 0,
        mixedOffsets: Boolean(mixedOffsets),
        identicalCaptureTimes: false,
        sampling: 'photo_order',
        fallbackReason: 'no_eligible_photos',
      },
    };
  }

  const target = Math.min(count, eligibleRaw.length);
  const mustUseCount = eligibleRaw.filter((rec) => rec.mustUse).length;
  if (mustUseCount > target) {
    throw new Error(
      `There are more must-use photos (${mustUseCount}) than the target photo count (${target}). Increase the target or remove some must-use pins.`,
    );
  }

  const canUseCaptureTime = !mixedOffsets && missingCaptureTimes === 0;
  let ordered = eligibleRaw.slice();
  let positions = ordered.map((_, idx) => idx);
  let sampling = 'photo_order';
  let fallbackReason = null;
  let identicalCaptureTimes = false;

  if (mixedOffsets) {
    fallbackReason = 'mixed_timezone_offsets';
  } else if (missingCaptureTimes > 0) {
    fallbackReason = 'missing_capture_times';
  } else if (canUseCaptureTime) {
    // Chronological order with deterministic string-ID tie breaks (independent of input order).
    ordered.sort((a, b) => {
      if (a.captureTimeMs !== b.captureTimeMs) return a.captureTimeMs - b.captureTimeMs;
      return compareIds(a.id, b.id);
    });
    const t0 = ordered[0].captureTimeMs;
    const tEnd = ordered[ordered.length - 1].captureTimeMs;
    if (tEnd === t0) {
      identicalCaptureTimes = true;
      fallbackReason = 'identical_capture_times';
      ordered = eligibleRaw.slice();
      positions = ordered.map((_, idx) => idx);
    } else {
      positions = ordered.map((rec) => rec.captureTimeMs - t0);
      sampling = 'capture_time';
    }
  }

  const picked = new Set();
  for (let i = 0; i < ordered.length; i += 1) {
    if (ordered[i].mustUse) picked.add(i);
  }

  if (target === 1 && picked.size === 0) {
    const midpoint = (positions[0] + positions[positions.length - 1]) / 2;
    let bestIdx = 0;
    let bestDist = Math.abs(positions[0] - midpoint);
    for (let i = 1; i < ordered.length; i += 1) {
      const d = Math.abs(positions[i] - midpoint);
      if (d < bestDist) {
        bestDist = d;
        bestIdx = i;
      }
    }
    picked.add(bestIdx);
  }

  // Retain both endpoints when must-use choices leave room.
  if (picked.size < target) picked.add(0);
  if (picked.size < target) picked.add(ordered.length - 1);

  if (picked.size < target) {
    const timeDist = new Float64Array(ordered.length);
    const ordDist = new Int32Array(ordered.length);
    for (let i = 0; i < ordered.length; i += 1) {
      let minTime = Infinity;
      let minOrd = ordered.length;
      for (const chosen of picked) {
        const dt = Math.abs(positions[i] - positions[chosen]);
        if (dt < minTime) minTime = dt;
        const od = Math.abs(i - chosen);
        if (od < minOrd) minOrd = od;
      }
      timeDist[i] = minTime;
      ordDist[i] = minOrd;
    }

    while (picked.size < target) {
      let bestIdx = -1;
      let bestTime = -1;
      let bestOrd = -1;
      for (let i = 0; i < ordered.length; i += 1) {
        if (picked.has(i)) continue;
        const dt = timeDist[i];
        const od = ordDist[i];
        if (dt > bestTime || (dt === bestTime && od > bestOrd)) {
          bestIdx = i;
          bestTime = dt;
          bestOrd = od;
        }
      }
      if (bestIdx < 0) break;
      picked.add(bestIdx);
      const chosenPos = positions[bestIdx];
      for (let i = 0; i < ordered.length; i += 1) {
        const dt = Math.abs(positions[i] - chosenPos);
        if (dt < timeDist[i]) timeDist[i] = dt;
        const od = Math.abs(i - bestIdx);
        if (od < ordDist[i]) ordDist[i] = od;
      }
    }
  }

  const photoIds = [];
  for (let i = 0; i < ordered.length; i += 1) {
    if (picked.has(i)) photoIds.push(ordered[i].id);
  }

  return {
    photoIds,
    report: {
      strategy: STRATEGY_VERSION,
      inputCount: inputOrder.length,
      eligibleCount: ordered.length,
      selectedCount: photoIds.length,
      requestedCount: count,
      mustUseCount,
      excludedCount,
      missingCaptureTimes,
      mixedOffsets: Boolean(mixedOffsets),
      identicalCaptureTimes,
      sampling,
      fallbackReason,
    },
  };
}

module.exports = {
  STRATEGY_VERSION,
  selectTimestampPhotos,
};
