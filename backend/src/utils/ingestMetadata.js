'use strict';

/**
 * Single-open combined ingest metadata reader (#1561, #1733, #2305, #2617).
 *
 * Replaces three separate `exifr.parse()` calls during photo ingest
 * (`resolveCredit`, `exifColumn`, and `extractCapture`) with one single
 * `parseExif()` call, while keeping `exifr` as the sole binary metadata parser
 * and preserving exact upstream allow-list, credit precedence, wall-clock, and
 * error/retry semantics.
 */

const path = require('path');
const exifr = require('exifr');
const logger = require('./logger');
const { parseExif, normalizeExif } = require('../services/photoExif');

// The capture tags in the order extractCapture prefers them, each with the
// EXIF offset tag that belongs to it (exifr names 0x9004 CreateDate).
const CAPTURE_DATE_TAGS = [
  ['DateTimeOriginal', 'OffsetTimeOriginal'],
  ['CreateDate', 'OffsetTimeDigitized'],
  ['DateTimeDigitized', 'OffsetTimeDigitized'],
  ['ModifyDate', 'OffsetTime'],
];

// exifr's own date reviver (exifr/src/dicts/tiff-revivers.mjs), applied here
// because the tags are read raw: the camera clock read in the server's zone.
function reviveExifDate(string) {
  const [year, month, day, hours, minutes, seconds] = string.trim().split(/[-: ]/g).map(Number);
  const date = new Date(year, month - 1, day);
  if (!Number.isNaN(hours) && !Number.isNaN(minutes) && !Number.isNaN(seconds)) {
    date.setHours(hours);
    date.setMinutes(minutes);
    date.setSeconds(seconds);
  }
  return Number.isNaN(+date) ? string : date;
}

// The EXIF text as the camera wrote it, 'YYYY-MM-DDTHH:MM:SS' plus the
// recorded '+HH:MM' offset when there is one; null when it is not a full
// date-time (blank fields, a date alone).
function exifWallClock(raw, offset) {
  const m = /^(\d{4})[:-](\d{2})[:-](\d{2})[ T](\d{2}):(\d{2}):(\d{2})/.exec(String(raw).trim());
  if (!m) return null;
  const off = typeof offset === 'string' && /^[+-]\d{2}:\d{2}$/.test(offset.trim()) ? offset.trim() : '';
  return `${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6]}${off}`;
}

/**
 * Extract `{ capturedAt, wall }` from raw (unrevived) `exifr` output using
 * the camera-clock reviver and 1990..now bounds.
 */
function captureFromExif(raw) {
  const none = { capturedAt: null, wall: null };
  if (!raw || typeof raw !== 'object') return none;

  const [tag, offsetTag] = CAPTURE_DATE_TAGS.find(([name]) => raw[name]) || [];
  if (!tag) return none;
  const value = raw[tag];
  const captureDate = typeof value === 'string' ? reviveExifDate(value) : value;
  const wall = typeof value === 'string' ? exifWallClock(value, raw[offsetTag]) : null;

  if (captureDate instanceof Date) {
    const now = new Date();
    const minDate = new Date('1990-01-01');
    if (captureDate > minDate && captureDate <= now) {
      return { capturedAt: captureDate, wall };
    }
  }
  if (typeof captureDate === 'string') {
    const parsed = new Date(captureDate);
    if (!Number.isNaN(parsed.getTime())) {
      return { capturedAt: parsed, wall };
    }
  }
  return none;
}

/**
 * Read `{ exif, capture, credit }` columns/values for an ingest path in one
 * `exifr` parse pass. Never throws.
 */
async function readIngestMetadata(localPath, {
  uploadedBy = null,
  isVideo = false,
  readCredit = true,
  readExif = true,
  readCapture = true,
} = {}) {
  const { resolveCredit, creditFromMetadata } = require('../services/photoCredit');

  if (isVideo || !localPath) {
    const credit = readCredit ? await resolveCredit({ uploadedBy, localPath, isVideo }) : {};
    return { exif: {}, capture: null, credit };
  }

  const wantsExifCredit = readCredit && uploadedBy !== 'guest';
  if (!wantsExifCredit && !readExif && !readCapture) {
    return { exif: {}, capture: null, credit: {} };
  }

  // Keep xmp: false on the EXIF/capture pass: exifr merges XMP exif:/tiff:/xmp:
  // namespaces into the same keys even with mergeOutput: false, which would
  // cause XMP lens/make/dates to bleed into exif_json and captured_at whenever
  // credit is requested.
  const options = {
    tiff: true,
    ifd0: true,
    exif: Boolean(readExif || readCapture),
    gps: false,
    interop: false,
    ifd1: false,
    xmp: false,
    iptc: false,
    icc: false,
    jfif: false,
    ihdr: false,
    reviveValues: false,
  };

  // Issue #2617: if exifr's initial 64 KB read did not reach the EXIF APP1
  // segment (e.g. behind large XMP/ICC blocks), let parseExif walk the JPEG
  // marker chain once. When EXIF/IFD0 tags are already present, the segment
  // was already parsed and a second scan cannot add anything.
  const found = (readExif || readCapture)
    ? (first) => Boolean(
      first && (
        Object.keys(normalizeExif(first)).length > 0
        || CAPTURE_DATE_TAGS.some(([tag]) => first[tag])
      ),
    )
    : (first) => creditFromMetadata(first) !== null;

  let raw;
  try {
    raw = await parseExif(localPath, options, found);
  } catch (error) {
    logger.debug(`Could not read ingest metadata from ${path.basename(String(localPath))}: ${error.message}`);
    if (error && error.code) {
      return { exif: {}, capture: null, credit: {} };
    }
    return {
      exif: readExif ? { exif_json: '{}' } : {},
      capture: readCapture ? { capturedAt: null, wall: null } : null,
      credit: {},
    };
  }

  const exif = readExif ? { exif_json: JSON.stringify(normalizeExif(raw)) } : {};
  const capture = readCapture ? captureFromExif(raw) : null;
  let credit = {};
  if (wantsExifCredit) {
    // Credit precedence (#1561): Artist (IFD0) -> XMP dc:creator -> Copyright (IFD0).
    // Only parse XMP when IFD0 Artist did not already supply a valid credit name.
    let name = raw ? creditFromMetadata({ Artist: raw.Artist }) : null;
    if (!name) {
      let xmpRaw = null;
      try {
        xmpRaw = await exifr.parse(localPath, {
          tiff: false,
          ifd0: false,
          exif: false,
          gps: false,
          interop: false,
          ifd1: false,
          xmp: true,
          iptc: false,
          icc: false,
          jfif: false,
          ihdr: false,
          reviveValues: false,
        });
      } catch (error) {
        logger.debug(`Could not read XMP credit from ${path.basename(String(localPath))}: ${error.message}`);
      }
      name = creditFromMetadata({
        Artist: xmpRaw && xmpRaw.Artist,
        creator: xmpRaw && xmpRaw.creator,
        Copyright: raw && raw.Copyright,
      });
    }
    credit = name ? { credit_name: name, credit_source: 'exif' } : {};
  }
  return { exif, capture, credit };
}

module.exports = {
  CAPTURE_DATE_TAGS,
  reviveExifDate,
  exifWallClock,
  captureFromExif,
  readIngestMetadata,
};
