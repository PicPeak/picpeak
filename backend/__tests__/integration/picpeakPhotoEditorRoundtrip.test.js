'use strict';

/**
 * The photo editor through a portable .picpeak export and import (issue
 * 2619): an install's edits, a duplicate, presets, filters with their LUTs,
 * the studio's editor settings and the geometry guests drew on, exported,
 * wiped, and imported again, are there as they were, and the edits render
 * again (edits/ is not in the archive). The originals stay on disk: their
 * place in the archive is the generic fidelity round trip's.
 *
 * The coordinated restore runs on Linux only (portableRestoreCapability), as
 * in picpeakRoundtrip.test.js; elsewhere this skips.
 */
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-secret-at-least-32-characters-long!!';

const fs = require('fs');
const path = require('path');
const sharp = require('sharp');
const { bootCrmDb, seedMinimal } = require('./helpers/crmDb');

const linuxIt = process.platform === 'linux' ? it : it.skip;
jest.setTimeout(180000);

let db; let cleanup; let tmpDir; let adminId;

beforeAll(async () => {
  ({ db, cleanup, tmpDir } = await bootCrmDb());
  process.env.STORAGE_PATH = tmpDir;
  ({ adminId } = await seedMinimal(db));
}, 120000);

afterAll(async () => {
  await require('../../src/services/isolatedSharp').shutdown();
  await cleanup();
});

const unwrap = (rows) => (typeof rows[0] === 'object' && rows[0] !== null ? rows[0].id : rows[0]);
const lut2 = (fn) => {
  const values = [];
  for (let b = 0; b < 2; b++) for (let g = 0; g < 2; g++) for (let r = 0; r < 2; r++) values.push(...fn(r, g, b));
  return values;
};

describe('.picpeak roundtrip of the photo editor', () => {
  linuxIt('brings back edits, a duplicate, presets, filters and settings, and the edits render again', async () => {
    const math = require('../../src/utils/photoEditMath');
    const filters = require('../../src/services/photoEditFilters');
    const settings = require('../../src/services/photoEditorSettings');
    const photoEdits = require('../../src/services/photoEdits');

    const eventId = unwrap(await db('events').insert({
      slug: 'trip', event_type: 'wedding', event_name: 'Trip', event_date: '2026-08-01', host_email: 'h@example.com', admin_email: 'a@example.com',
      password_hash: 'x', share_token: 'tok-trip', share_link: '/gallery/trip/tok-trip', created_by: adminId,
      expires_at: new Date(Date.now() + 7 * 864e5).toISOString(), is_active: 1, is_archived: 0, is_draft: 0, allow_downloads: 1, created_at: new Date().toISOString(),
    }).returning('id'));
    fs.mkdirSync(path.join(tmpDir, 'events/active/trip'), { recursive: true });
    const bytes = await sharp({ create: { width: 800, height: 400, channels: 3, background: { r: 128, g: 128, b: 128 } } }).jpeg({ quality: 95 }).toBuffer();
    fs.writeFileSync(path.join(tmpDir, 'events/active/trip/scene.jpg'), bytes);
    const photoId = unwrap(await db('photos').insert({
      event_id: eventId, filename: 'scene.jpg', original_filename: 'scene.jpg', path: 'trip/scene.jpg', type: 'individual', size_bytes: bytes.length,
      processing_status: 'complete', uploaded_at: new Date().toISOString(), width: 800, height: 400, media_type: 'image', mime_type: 'image/jpeg',
    }).returning('id'));

    const filter = await filters.createFilter({
      name: 'Red', size: 2, values: lut2((r, g, b) => [Math.min(1, r + 0.3), g * 0.7, b * 0.7]), source: 'cube', adminId,
    });
    // With local work (round 5): a mask, a healed spot and a red eye travel in edit_params.
    const params = math.validateEditParams({
      crop: { x: 0, y: 0, w: 0.5, h: 1 }, filter: { id: filter.id, lut: filter.lut, amount: 100 },
      masks: [{ id: 'lift', name: 'Lift', kind: 'radial', radial: { cx: 0.3, cy: 0.5, rx: 0.05, ry: 0.05, angle: 0, feather: 30 }, adjust: { exposure: 1 } }],
      spots: [{ kind: 'heal', points: [0.1, 0.8], radius: 0.02, feather: 30, opacity: 100, dx: 0.1, dy: -0.1 }],
      redEye: [{ x: 0.2, y: 0.2, radius: 0.02, pupil: 70, darken: 50 }],
    }).params;
    await photoEdits.saveEdits([{ photo: await db('photos').where({ id: photoId }).first(), params }]);
    const copy = await photoEdits.duplicatePhoto(await db('photos').where({ id: photoId }).first(), math.validateEditParams({ saturation: -100 }).params, { adminId });
    await db('photos').where({ id: copy.id }).update({ processing_status: 'complete' });
    await db('photo_edit_presets').insert({ name: 'Red crop', params: math.canonicalJson(params), created_at: new Date().toISOString(), updated_at: new Date().toISOString() });
    await settings.writeSettings({ offer_duplicate: false, shortcuts: { grid: [{ key: 'l' }] }, hidden_filters: ['cool-fade'] });
    await db('photo_feedback').insert({
      photo_id: photoId, event_id: eventId, feedback_type: 'comment', comment_text: 'here', guest_identifier: 'g1', is_approved: true, is_hidden: false,
      annotation_geometry: JSON.stringify({ rotate: 0 }), created_at: new Date().toISOString(),
    });
    await photoEdits.runPass({ active: () => true, sleep: async () => {} });

    const snapshot = async () => ({
      photos: await db('photos').orderBy('id').select('id', 'filename', 'edit_params', 'edit_rev', 'edit_applied_rev', 'duplicate_of_photo_id', 'edit_reveal'),
      presets: await db('photo_edit_presets').orderBy('id').select('name', 'params'),
      filters: await db('photo_edit_filters').orderBy('id').select('name', 'lut_hash', 'default_amount', 'source'),
      luts: await db('photo_edit_luts').orderBy('hash').select('hash', 'size', 'data'),
      settings: await settings.readSettings(),
      geometry: await db('photo_feedback').where({ photo_id: photoId }).select('annotation_geometry'),
    });
    const before = await snapshot();
    expect(before.luts.length).toBeGreaterThan(0);
    expect(before.photos.find((row) => row.id === copy.id).duplicate_of_photo_id).toBe(photoId);
    expect(JSON.parse(before.photos.find((row) => row.id === photoId).edit_params)).toMatchObject({ masks: [expect.any(Object)], spots: [expect.any(Object)], redEye: [expect.any(Object)] });

    const { createPicpeak } = require('../../src/services/picpeakExportService');
    const { importFromPicpeak } = require('../../src/services/picpeakImportService');
    const { filePath } = await createPicpeak({ includePhotos: false });
    try {
      // The install as it would be wiped: the editor's state gone, its renders too.
      for (const table of ['photo_edit_luts', 'photo_edit_filters', 'photo_edit_presets', 'photo_feedback']) await db(table).del();
      await db('photos').update({ edit_params: null, edit_applied_params: null, edit_rev: 0, edit_applied_rev: 0 });
      await db('app_settings').where({ setting_key: settings.SETTINGS_KEY }).del();
      fs.rmSync(path.join(tmpDir, 'edits'), { recursive: true, force: true });

      const result = await importFromPicpeak({ picpeakPath: filePath, currentAdminId: adminId });
      expect(result.restored).toBe(true);
      expect(await snapshot()).toEqual(before);

      // edits/ is not in the archive: the edit is rendered again, cropped and filtered.
      const photo = await db('photos').where({ id: photoId }).first();
      const key = await photoEdits.ensureEditedSource(photoEdits.renditionView(photo));
      const rendered = fs.readFileSync(path.join(tmpDir, key));
      const { data, info } = await sharp(rendered).raw().toBuffer({ resolveWithObject: true });
      expect(info.width).toBe(400);
      expect(Math.abs(data[0] - 166)).toBeLessThanOrEqual(4);
      // And the mask with it: brighter at its centre.
      expect(data[(200 * 400 + 240) * 3 + 1]).toBeGreaterThan(data[1] + 20);
    } finally {
      fs.rmSync(path.dirname(filePath), { recursive: true, force: true });
    }
  });
});
