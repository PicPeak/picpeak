'use strict';

const { selectTimestampPhotos, STRATEGY_VERSION } = require('../../src/services/albumDrafts/timestampSelection');
const { parseCaptureTimestamp, prepareSelectionInputs } = require('../../src/services/albumDrafts/captureTimeAdapter');

function makePhoto(index, seconds = 0, extra = {}) {
  const baseMs = Date.UTC(2026, 5, 14, 8, 0, 0);
  return {
    id: String(index).padStart(5, '0'),
    captureTimeMs: baseMs + seconds * 1000,
    mustUse: false,
    excluded: false,
    ...extra,
  };
}

describe('albumDrafts timestampSelection (#2251)', () => {
  test('2,000-photo burst/day fixture covers elapsed day without burst domination', () => {
    const photos = [];
    for (let i = 0; i < 1900; i += 1) {
      photos.push(makePhoto(i, i / 4));
    }
    for (let i = 0; i < 100; i += 1) {
      photos.push(makePhoto(1900 + i, 900 + i * 300));
    }
    const snapshot = JSON.stringify(photos);
    const { photoIds, report } = selectTimestampPhotos(photos, { count: 80 });
    expect(photoIds).toHaveLength(80);
    expect(new Set(photoIds).size).toBe(80);
    expect(photoIds).toEqual([...photoIds].sort());
    expect(photoIds).toContain('00000');
    expect(photoIds).toContain('01999');
    expect(photoIds.filter((id) => Number(id) < 1900).length).toBeLessThan(10);
    expect(report.strategy).toBe(STRATEGY_VERSION);
    expect(report.sampling).toBe('capture_time');
    expect(report.fallbackReason).toBeNull();
    expect(JSON.stringify(photos)).toBe(snapshot);

    // Deterministic regardless of input ordering.
    const reversed = [...photos].reverse();
    expect(selectTimestampPhotos(reversed, { count: 80 }).photoIds).toEqual(photoIds);
  });

  test('must-use and exclusions take precedence; excess must-use throws', () => {
    const photos = Array.from({ length: 120 }, (_, i) => makePhoto(i, i * 10, {
      mustUse: i === 0 || i === 13 || i === 71,
      excluded: i === 0,
    }));
    const { photoIds, report } = selectTimestampPhotos(photos, { count: 50 });
    expect(photoIds).toContain('00013');
    expect(photoIds).toContain('00071');
    expect(photoIds).not.toContain('00000');
    expect(report.mustUseCount).toBe(2);
    expect(report.excludedCount).toBe(1);

    const excess = Array.from({ length: 51 }, (_, i) => makePhoto(i, i, { mustUse: true }));
    expect(() => selectTimestampPhotos(excess, { count: 50 })).toThrow(/must-use/i);
  });

  test('missing timestamps, mixed offsets, and identical times fall back to photo_order', () => {
    const base = Array.from({ length: 60 }, (_, i) => makePhoto(i, i));
    base[3] = { ...base[3], captureTimeMs: null };
    const missing = selectTimestampPhotos(base, { count: 50 });
    expect(missing.photoIds).toHaveLength(50);
    expect(missing.report.sampling).toBe('photo_order');
    expect(missing.report.fallbackReason).toBe('missing_capture_times');
    expect(missing.report.missingCaptureTimes).toBe(1);

    const mixed = selectTimestampPhotos(Array.from({ length: 60 }, (_, i) => makePhoto(i, i)), {
      count: 50,
      mixedOffsets: true,
    });
    expect(mixed.report.sampling).toBe('photo_order');
    expect(mixed.report.fallbackReason).toBe('mixed_timezone_offsets');
    expect(mixed.report.mixedOffsets).toBe(true);

    const identical = selectTimestampPhotos(
      Array.from({ length: 40 }, (_, i) => makePhoto(i, 0)),
      { count: 80 },
    );
    expect(identical.photoIds).toHaveLength(40);
    expect(new Set(identical.photoIds).size).toBe(40);
    expect(identical.report.sampling).toBe('photo_order');
    expect(identical.report.identicalCaptureTimes).toBe(true);
    expect(identical.report.fallbackReason).toBe('identical_capture_times');
  });

  test('repeated timestamps distribute evenly by ordinal distance', () => {
    const photos = [];
    for (let i = 0; i < 10; i += 1) photos.push(makePhoto(i, 0));
    for (let i = 10; i < 20; i += 1) photos.push(makePhoto(i, 100));
    const { photoIds } = selectTimestampPhotos(photos, { count: 4 });
    expect(photoIds).toHaveLength(4);
    expect(photoIds).toContain('00000');
    expect(photoIds).toContain('00019');
    expect(photoIds.filter((id) => Number(id) < 10).length).toBeGreaterThanOrEqual(2);
  });

  test('empty/fully-excluded galleries and single-photo midpoint selection', () => {
    const empty = selectTimestampPhotos([], { count: 80 });
    expect(empty.photoIds).toEqual([]);
    expect(empty.report.eligibleCount).toBe(0);
    expect(empty.report.fallbackReason).toBe('no_eligible_photos');

    const allExcluded = selectTimestampPhotos([makePhoto(1, 10, { excluded: true })], { count: 10 });
    expect(allExcluded.photoIds).toEqual([]);
    expect(allExcluded.report.excludedCount).toBe(1);

    const trio = [
      { id: 'a', captureTimeMs: Date.parse('2026-06-14T10:00:00+02:00') },
      { id: 'b', captureTimeMs: Date.parse('2026-06-14T08:30:00+00:00') },
      { id: 'c', captureTimeMs: Date.parse('2026-06-14T09:00:00+00:00') },
    ];
    expect(selectTimestampPhotos(trio, { count: 1 }).photoIds).toEqual(['b']);
  });

  test('collapses identical duplicates and rejects conflicting duplicate metadata', () => {
    const dup = makePhoto(1, 100);
    const res = selectTimestampPhotos([dup, { ...dup }, makePhoto(2, 200)], { count: 10 });
    expect(res.photoIds).toEqual(['00001', '00002']);
    expect(res.report.inputCount).toBe(2);

    expect(() => selectTimestampPhotos([
      makePhoto(1, 100),
      makePhoto(1, 200),
    ], { count: 10 })).toThrow(/Conflicting duplicate/i);
  });

  test('rejects out-of-range counts and invalid records', () => {
    for (const bad of [0, 101, 50.5, '50', true, null]) {
      expect(() => selectTimestampPhotos([makePhoto(1, 0)], { count: bad })).toThrow();
    }
    expect(() => selectTimestampPhotos([{ id: '', captureTimeMs: 0 }], { count: 1 })).toThrow();
    expect(() => selectTimestampPhotos([{ id: 'x', captureTimeMs: NaN }], { count: 1 })).toThrow();
  });
});

describe('albumDrafts captureTimeAdapter (#2251)', () => {
  test('reads captured_at_wall first, never falls back to uploaded_at', () => {
    const aware = parseCaptureTimestamp({
      captured_at_wall: '2026-06-14T10:00:00+02:00',
      captured_at: '2026-06-14T15:00:00Z',
      uploaded_at: '2026-06-20T12:00:00Z',
    });
    expect(aware.source).toBe('exif_wall_offset');
    expect(aware.hasOffset).toBe(true);
    expect(aware.ms).toBe(Date.UTC(2026, 5, 14, 8, 0, 0));

    const naive = parseCaptureTimestamp({
      captured_at_wall: '2026:06:14 10:00:00',
      uploaded_at: '2026-06-20T12:00:00Z',
    });
    expect(naive.source).toBe('exif_wall_naive');
    expect(naive.hasOffset).toBe(false);
    expect(naive.ms).toBe(Date.UTC(2026, 5, 14, 10, 0, 0));

    const uploadedOnly = parseCaptureTimestamp({
      uploaded_at: '2026-06-20T12:00:00Z',
    });
    expect(uploadedOnly).toEqual({ ms: null, hasOffset: null, source: 'missing' });

    const offsetFreeLegacy = parseCaptureTimestamp({
      captured_at: '2026-06-14T08:00',
    });
    expect(offsetFreeLegacy).toEqual({ ms: null, hasOffset: null, source: 'missing' });
  });

  test('detects mixed timezone offsets across eligible photos and ignores excluded ones', () => {
    const rows = [
      { id: 1, captured_at_wall: '2026-06-14T10:00:00+02:00' },
      { id: 2, captured_at_wall: '2026-06-14T10:05:00' },
    ];
    const mixed = prepareSelectionInputs(rows);
    expect(mixed.diagnostics.mixedOffsets).toBe(true);
    expect(mixed.records.every((r) => r.captureTimeMs === null)).toBe(true);

    const excludedNaive = prepareSelectionInputs(rows, { excludedSet: new Set([2]) });
    expect(excludedNaive.diagnostics.mixedOffsets).toBe(false);
    expect(excludedNaive.records[0].captureTimeMs).toBe(Date.UTC(2026, 5, 14, 8, 0, 0));
  });
});
