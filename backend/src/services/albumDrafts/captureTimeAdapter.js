'use strict';

/**
 * Pure capture-time adapter for timestamp-first album drafts (#2251).
 *
 * Reads PicPeak's `photos.captured_at_wall` first (exact EXIF camera clock,
 * with optional explicit `+HH:MM`/`-HH:MM`/`Z` offset), falling back only to
 * `photos.captured_at` when wall clock is absent. NEVER reads `uploaded_at`
 * and NEVER guesses a camera or server timezone.
 */

const WALL_CLOCK_RE = /^(\d{4})[-:](\d{2})[-:](\d{2})[T ](\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,9}))?(Z|[+-]\d{2}:\d{2})?$/;

function toValidDateParts(y, m, d, hh, mm, ss) {
  const year = Number(y);
  const month = Number(m);
  const day = Number(d);
  const hour = Number(hh);
  const minute = Number(mm);
  const second = Number(ss);
  if (month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59 || second > 59) {
    return null;
  }
  const probe = new Date(Date.UTC(year, month - 1, day, hour, minute, second));
  if (
    Number.isNaN(probe.getTime())
    || probe.getUTCFullYear() !== year
    || probe.getUTCMonth() !== month - 1
    || probe.getUTCDate() !== day
  ) {
    return null;
  }
  return { year, month, day, hour, minute, second };
}

function parseOffsetMinutes(offset) {
  if (!offset) return null;
  if (offset === 'Z') return 0;
  const sign = offset[0] === '-' ? -1 : 1;
  const hours = Number(offset.slice(1, 3));
  const mins = Number(offset.slice(4, 6));
  if (hours > 14 || mins > 59) return null;
  return sign * (hours * 60 + mins);
}

/**
 * Parse a single photo row's capture timestamp with strict provenance.
 * Never inspects `uploaded_at` or assumes local server timezone.
 */
function parseCaptureTimestamp(row) {
  if (!row || typeof row !== 'object') {
    return { ms: null, hasOffset: null, source: 'missing' };
  }

  const wallRaw = typeof row.captured_at_wall === 'string'
    ? row.captured_at_wall.trim().replace(/\0/g, '')
    : '';
  if (wallRaw) {
    const match = WALL_CLOCK_RE.exec(wallRaw);
    if (match) {
      const [, y, m, d, hh, mm, ss, frac, offset] = match;
      const parts = toValidDateParts(y, m, d, hh, mm, ss);
      if (parts) {
        const subMs = frac ? Number(frac.padEnd(3, '0').slice(0, 3)) : 0;
        const utcBaseMs = Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second, subMs);
        if (offset) {
          const offsetMinutes = parseOffsetMinutes(offset);
          if (offsetMinutes !== null) {
            return {
              ms: utcBaseMs - offsetMinutes * 60000,
              hasOffset: true,
              source: 'exif_wall_offset',
            };
          }
        } else {
          // Naive camera clock: kept naive as UTC-epoch-ms purely for relative
          // subtraction against other naive timestamps.
          return {
            ms: utcBaseMs,
            hasOffset: false,
            source: 'exif_wall_naive',
          };
        }
      }
    }
  }

  const legacyRaw = row.captured_at;
  if (legacyRaw !== null && legacyRaw !== undefined && legacyRaw !== '') {
    if (legacyRaw instanceof Date) {
      const ms = legacyRaw.getTime();
      if (Number.isFinite(ms)) {
        return { ms, hasOffset: true, source: 'captured_at_legacy' };
      }
    } else if (typeof legacyRaw === 'number' && Number.isFinite(legacyRaw)) {
      return { ms: legacyRaw, hasOffset: true, source: 'captured_at_legacy' };
    } else if (typeof legacyRaw === 'string') {
      const text = legacyRaw.trim().replace(/\0/g, '');
      if (text) {
        const normalized = /^\d{4}:\d{2}:\d{2} /.test(text)
          ? `${text.slice(0, 10).replace(/:/g, '-')}T${text.slice(11)}`
          : text;
        const wallMatch = WALL_CLOCK_RE.exec(normalized);
        if (wallMatch) {
          const [, y, m, d, hh, mm, ss, frac, offset] = wallMatch;
          const parts = toValidDateParts(y, m, d, hh, mm, ss);
          if (parts) {
            const subMs = frac ? Number(frac.padEnd(3, '0').slice(0, 3)) : 0;
            const utcBaseMs = Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second, subMs);
            if (offset) {
              const offsetMinutes = parseOffsetMinutes(offset);
              if (offsetMinutes !== null) {
                return {
                  ms: utcBaseMs - offsetMinutes * 60000,
                  hasOffset: true,
                  source: 'captured_at_legacy',
                };
              }
            } else {
              return {
                ms: utcBaseMs,
                hasOffset: false,
                source: 'captured_at_legacy',
              };
            }
          }
        } else if (/(Z|[+-]\d{2}:\d{2})$/.test(normalized)) {
          const parsed = Date.parse(normalized);
          if (Number.isFinite(parsed)) {
            return { ms: parsed, hasOffset: true, source: 'captured_at_legacy' };
          }
        }
      }
    }
  }

  return { ms: null, hasOffset: null, source: 'missing' };
}

/**
 * Convert gallery photo rows into immutable inputs for `selectTimestampPhotos`,
 * detecting mixed offset-aware / naive clocks across eligible photos.
 */
function prepareSelectionInputs(photoRows, { mustUseSet = new Set(), excludedSet = new Set() } = {}) {
  let missingCaptureTimes = 0;
  let wallNaiveCount = 0;
  let wallOffsetCount = 0;
  let legacyCapturedAtCount = 0;
  let sawOffsetAware = false;
  let sawOffsetNaive = false;

  const parsedRecords = (photoRows || []).map((row) => {
    const id = String(row.id);
    const numId = Number(row.id);
    const excluded = excludedSet.has(id) || excludedSet.has(numId);
    const mustUse = mustUseSet.has(id) || mustUseSet.has(numId);
    const parsed = parseCaptureTimestamp(row);
    if (!excluded) {
      if (parsed.source === 'exif_wall_offset') wallOffsetCount += 1;
      else if (parsed.source === 'exif_wall_naive') wallNaiveCount += 1;
      else if (parsed.source === 'captured_at_legacy') legacyCapturedAtCount += 1;
      else missingCaptureTimes += 1;

      if (parsed.hasOffset === true) sawOffsetAware = true;
      else if (parsed.hasOffset === false) sawOffsetNaive = true;
    }
    return {
      id,
      captureTimeMs: parsed.ms,
      captureTimeSource: parsed.source,
      hasOffset: parsed.hasOffset,
      mustUse,
      excluded,
    };
  });

  const mixedOffsets = sawOffsetAware && sawOffsetNaive;
  const records = parsedRecords.map(({ id, captureTimeMs, mustUse, excluded }) => ({
    id,
    captureTimeMs: mixedOffsets ? null : captureTimeMs,
    mustUse,
    excluded,
  }));

  return {
    records,
    diagnostics: {
      missingCaptureTimes,
      mixedOffsets,
      wallNaiveCount,
      wallOffsetCount,
      legacyCapturedAtCount,
    },
  };
}

module.exports = {
  parseCaptureTimestamp,
  prepareSelectionInputs,
};
