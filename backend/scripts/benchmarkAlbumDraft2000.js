#!/usr/bin/env node
'use strict';

/**
 * Reproducible 2,000-photo synthetic benchmark for timestamp-first album draft
 * generation (#2251) — pure JS metadata-only path (zero pixel/FS/DB/model IO).
 */

const { performance } = require('perf_hooks');
const { prepareSelectionInputs } = require('../src/services/albumDrafts/captureTimeAdapter');
const { selectTimestampPhotos } = require('../src/services/albumDrafts/timestampSelection');
const { buildTimestampDraftSpreads, FORMAT_PRESETS } = require('../src/services/albumDrafts/layoutEngine');
const { buildSourceManifest, computeDesignSha256 } = require('../src/services/albumDrafts/identity');

const TOTAL = 2000;
const TARGET = 80;
const baseMs = Date.UTC(2026, 5, 14, 8, 0, 0);

const rows = [];
for (let i = 0; i < 1900; i += 1) {
  rows.push({
    id: i + 1,
    filename: `IMG_${String(i + 1).padStart(4, '0')}.jpg`,
    width: i % 3 === 0 ? 4000 : 6000,
    height: i % 3 === 0 ? 6000 : 4000,
    captured_at_wall: new Date(baseMs + i * 250).toISOString().slice(0, 19),
    size_bytes: 4_500_000,
    updated_at: '2026-06-14T20:00:00.000Z',
    visibility: 'visible',
    deleted_at: null,
  });
}
for (let i = 0; i < 100; i += 1) {
  rows.push({
    id: 1901 + i,
    filename: `IMG_${String(1901 + i).padStart(4, '0')}.jpg`,
    width: i % 4 === 0 ? 4000 : 6000,
    height: i % 4 === 0 ? 6000 : 4000,
    captured_at_wall: new Date(baseMs + 900_000 + i * 300_000).toISOString().slice(0, 19),
    size_bytes: 4_800_000,
    updated_at: '2026-06-14T20:00:00.000Z',
    visibility: 'visible',
    deleted_at: null,
  });
}

const byId = new Map(rows.map((r) => [String(r.id), r]));
const memBefore = process.memoryUsage().rss;
const t0 = performance.now();

const { records, diagnostics } = prepareSelectionInputs(rows);
const tAdapt = performance.now();

const selection = selectTimestampPhotos(records, {
  count: TARGET,
  mixedOffsets: diagnostics.mixedOffsets,
});
const tSelect = performance.now();

const built = buildTimestampDraftSpreads(selection.photoIds, byId, {
  formatSpec: FORMAT_PRESETS.landscape,
  photosPerSpread: 3,
});
const tLayout = performance.now();

const { manifestSha256 } = buildSourceManifest(built.spreads, built.coverPhotoId, byId);
const designSha256 = computeDesignSha256({
  title: 'Synthetic Wedding 2000',
  formatSpec: FORMAT_PRESETS.landscape,
  spreads: built.spreads,
  coverPhotoId: built.coverPhotoId,
  coverCrop: built.coverCrop,
});
const tEnd = performance.now();
const memAfter = process.memoryUsage().rss;

console.log(JSON.stringify({
  arch: process.arch,
  node: process.version,
  photos: TOTAL,
  selected: selection.photoIds.length,
  spreads: built.spreads.length,
  sampling: selection.report.sampling,
  dynamicPackedSpreads: built.layoutReport.dynamicPackedCount,
  maxCropObserved: built.layoutReport.maxCropObserved,
  manifestSha256: manifestSha256.slice(0, 12),
  designSha256: designSha256.slice(0, 12),
  ms: {
    adapt: Number((tAdapt - t0).toFixed(2)),
    select: Number((tSelect - tAdapt).toFixed(2)),
    layout: Number((tLayout - tSelect).toFixed(2)),
    identity: Number((tEnd - tLayout).toFixed(2)),
    total: Number((tEnd - t0).toFixed(2)),
  },
  rssDeltaMb: Number(((memAfter - memBefore) / (1024 * 1024)).toFixed(2)),
}, null, 2));
