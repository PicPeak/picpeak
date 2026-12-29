'use strict';

const {
  DEFAULT_MAX_CROP,
  FORMAT_PRESETS,
  cropFraction,
  adaptSpreads,
  chooseCoverPhoto,
  buildTimestampDraftSpreads,
  spreadsWithinMaxCrop,
} = require('../../src/services/albumDrafts/layoutEngine');
const { validateSpreads, preflightRevisionMetadata } = require('../../src/services/albumDrafts/validation');
const {
  photoSourceVersion,
  buildSourceManifest,
  computeDesignSha256,
  evaluateSourceFreshness,
} = require('../../src/services/albumDrafts/identity');

function photoMap(list) {
  return new Map(list.map((p) => [String(p.id), p]));
}

function makePhoto(id, width, height, extra = {}) {
  return {
    id,
    width,
    height,
    filename: `p_${id}.jpg`,
    size_bytes: 123456,
    updated_at: '2026-06-14T10:00:00.000Z',
    visibility: 'visible',
    deleted_at: null,
    ...extra,
  };
}

describe('albumDrafts layoutEngine (#2251)', () => {
  test('preserves all photos, avoids crease crossings, and enforces <= 15% crop across formats', () => {
    const photos = [
      makePhoto(1, 6000, 4000),
      makePhoto(2, 4000, 6000),
      makePhoto(3, 6000, 4000),
      makePhoto(4, 4000, 6000),
      makePhoto(5, 6000, 4000),
      makePhoto(6, 5000, 5000),
      makePhoto(7, 9000, 3000), // extreme 3:1 panorama triggers dynamic packer
    ];
    const map = photoMap(photos);

    for (const preset of Object.values(FORMAT_PRESETS)) {
      const built = buildTimestampDraftSpreads(photos.map((p) => p.id), map, {
        formatSpec: preset,
        photosPerSpread: 3,
      });
      const placed = built.spreads.flatMap((sp) => sp.slots.map((s) => s.photoId));
      expect(placed.sort((a, b) => a - b)).toEqual(photos.map((p) => p.id));
      expect(built.layoutReport.placedPhotoCount).toBe(photos.length);
      expect(spreadsWithinMaxCrop(built.spreads, map, preset.spreadRatio, DEFAULT_MAX_CROP)).toBe(true);

      for (const sp of built.spreads) {
        if (sp.rects.length > 1) {
          for (const [x, , w] of sp.rects) {
            expect(x + w <= 0.498 || x >= 0.502).toBe(true);
          }
        }
      }
    }
  });

  test('smart orientation selection, portrait safe focusY = 0.35, and cover adaptation', () => {
    const photos = [
      makePhoto(1, 4000, 6000),
      makePhoto(2, 6000, 4000),
    ];
    const map = photoMap(photos);
    const initial = buildTimestampDraftSpreads([1, 2], map, {
      formatSpec: FORMAT_PRESETS.square,
      photosPerSpread: 2,
    });
    expect(initial.spreads).toHaveLength(1);
    const reflowed = adaptSpreads(initial.spreads, map, FORMAT_PRESETS.landscape);
    expect(reflowed.layoutReport.placedPhotoCount).toBe(2);
    expect(spreadsWithinMaxCrop(reflowed.spreads, map, FORMAT_PRESETS.landscape.spreadRatio)).toBe(true);

    // 2 landscapes in portrait book select a matted horizontal template.
    const twoLandscapes = photoMap([makePhoto(10, 6000, 4000), makePhoto(11, 6000, 4000)]);
    const lReflow = adaptSpreads([{
      id: 'sp-1',
      layout: 'pair',
      rects: [[0.015, 0.025, 0.47, 0.95], [0.515, 0.025, 0.47, 0.95]],
      slots: [{ photoId: 10, focusX: 0.5, focusY: 0.5 }, { photoId: 11, focusX: 0.5, focusY: 0.5 }],
    }], twoLandscapes, FORMAT_PRESETS.portrait);
    expect(lReflow.spreads[0].layout).toContain('matted');

    // Cover choice replaces portrait cover on wide landscape target.
    expect(chooseCoverPhoto(1, initial.spreads, map, 0.64)).toBe(1);
    expect(chooseCoverPhoto(1, initial.spreads, map, 1.35)).toBe(2);

    // Crop fraction math check.
    expect(cropFraction(1.5, 1.5)).toBeCloseTo(0, 6);
    expect(cropFraction(2, 1)).toBeCloseTo(0.5, 6);

    // Portrait placed in a wider frame (within 15% crop) gets safe focusY = 0.35.
    const almostSquare = photoMap([makePhoto(20, 4000, 5000)]); // ratio 0.8
    const portraitWide = adaptSpreads([{
      id: 'sp-p',
      layout: 'hero',
      rects: [[0, 0, 1, 1]],
      slots: [{ photoId: 20, focusX: 0.5, focusY: 0.5 }],
    }], almostSquare, { shape: 'square', spreadRatio: 0.92 });
    expect(portraitWide.spreads[0].slots[0].focusY).toBe(0.35);
  });

  test('flags missing dimensions and LOW_RESOLUTION when physical cm dimensions are known', () => {
    const photos = [
      makePhoto(1, null, null),
      makePhoto(2, 800, 600),
    ];
    const map = photoMap(photos);
    const formatSpec = { shape: 'landscape', spreadRatio: 2.67, widthCm: 80, heightCm: 30 };
    const built = buildTimestampDraftSpreads([1, 2], map, { formatSpec, photosPerSpread: 2 });
    const codes = new Set(built.layoutReport.warnings.map((w) => w.code));
    expect(codes.has('MISSING_DIMENSIONS')).toBe(true);
    expect(codes.has('LOW_RESOLUTION')).toBe(true);
  });

  test('pairs single portraits when above minSpreads and respects minSpreads floor', () => {
    const map = photoMap([
      makePhoto(1, 4000, 6000),
      makePhoto(2, 4000, 6000),
      makePhoto(3, 6000, 4000),
    ]);
    const spreads = [
      { id: 's1', chapter: 'Day', layout: 'hero', rects: [[0, 0, 1, 1]], slots: [{ photoId: 3, focusX: 0.5, focusY: 0.5 }] },
      { id: 's2', chapter: 'Portraits', layout: 'hero', rects: [[0, 0, 1, 1]], slots: [{ photoId: 1, focusX: 0.5, focusY: 0.5 }] },
      { id: 's3', chapter: 'Portraits', layout: 'hero', rects: [[0, 0, 1, 1]], slots: [{ photoId: 2, focusX: 0.5, focusY: 0.5 }] },
    ];
    const paired = adaptSpreads(spreads, map, FORMAT_PRESETS.portrait, { minSpreads: 2 });
    expect(paired.spreads).toHaveLength(2);
    expect(paired.layoutReport.placedPhotoCount).toBe(3);

    const floored = adaptSpreads(spreads, map, FORMAT_PRESETS.portrait, { minSpreads: 3 });
    expect(floored.spreads).toHaveLength(3);
  });

  test('groupByCategory keeps total spreads within maxSpreads even with 45 alternating categories', () => {
    const photos = Array.from({ length: 45 }, (_, i) => makePhoto(i + 1, 6000, 4000, {
      category_name: `Cat-${i % 2}`,
    }));
    const built = buildTimestampDraftSpreads(
      photos.map((p) => p.id),
      photoMap(photos),
      { formatSpec: FORMAT_PRESETS.landscape, photosPerSpread: 3, maxSpreads: 40, groupByCategory: true },
    );
    expect(built.spreads.length).toBeLessThanOrEqual(40);
    expect(built.layoutReport.placedPhotoCount).toBe(45);
  });
});

describe('albumDrafts validation & identity (#2251)', () => {
  test('validates spreads structurally and detects source staleness cleanly', () => {
    const p1 = makePhoto(1, 6000, 4000);
    const p2 = makePhoto(2, 4000, 6000);
    const map = photoMap([p1, p2]);
    const built = buildTimestampDraftSpreads([1, 2], map, { formatSpec: FORMAT_PRESETS.landscape, photosPerSpread: 2 });

    expect(validateSpreads(built.spreads, map).valid).toBe(true);
    expect(validateSpreads([], map).valid).toBe(false);
    expect(validateSpreads([{
      id: 'bad',
      layout: 'custom',
      rects: [[0.8, 0, 0.5, 1]],
      slots: [{ photoId: 1, focusX: 0.5, focusY: 0.5 }],
    }], map).valid).toBe(false);
    expect(validateSpreads([{
      id: 'dup',
      layout: 'custom',
      rects: [[0, 0, 0.45, 1], [0.55, 0, 0.45, 1]],
      slots: [{ photoId: 1, focusX: 0.5, focusY: 0.5 }, { photoId: 1, focusX: 0.5, focusY: 0.5 }],
    }], map).valid).toBe(false);

    const { manifest, manifestSha256 } = buildSourceManifest(built.spreads, built.coverPhotoId, map);
    const digestA = computeDesignSha256({
      title: 'Wedding',
      formatSpec: FORMAT_PRESETS.landscape,
      spreads: built.spreads,
      coverPhotoId: built.coverPhotoId,
      coverCrop: built.coverCrop,
    });
    expect(digestA).toMatch(/^[a-f0-9]{64}$/);
    expect(manifestSha256).toMatch(/^[a-f0-9]{64}$/);
    expect(evaluateSourceFreshness({ sourceManifest: manifest }, map).fresh).toBe(true);

    const modifiedMap = photoMap([{ ...p1, size_bytes: 999999 }, p2]);
    expect(photoSourceVersion({ ...p1, size_bytes: 999999 })).not.toBe(photoSourceVersion(p1));
    const stale = evaluateSourceFreshness({ sourceManifest: manifest }, modifiedMap);
    expect(stale.fresh).toBe(false);
    expect(stale.changedPhotoIds).toEqual([1]);

    const missing = evaluateSourceFreshness({ sourceManifest: manifest }, photoMap([p2]));
    expect(missing.fresh).toBe(false);
    expect(missing.missingPhotoIds).toEqual([1]);

    const preflight = preflightRevisionMetadata(
      { spreads: built.spreads, sourceManifest: manifest },
      missing.fresh ? map : photoMap([p2]),
      FORMAT_PRESETS.landscape,
    );
    expect(preflight.fresh).toBe(false);
    expect(preflight.warnings.some((w) => w.code === 'SOURCE_UNAVAILABLE')).toBe(true);
  });
});
