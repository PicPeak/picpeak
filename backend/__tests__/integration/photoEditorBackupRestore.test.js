/**
 * The photo editor in backups, restores and portable exports (issue 2619).
 *
 * What the editor keeps, and where a backup has it:
 *  - edits (photos.edit_* columns), presets, filters and their LUTs, the
 *    studio's editor settings, duplicates (rows and their own original
 *    files), the geometry guests drew on (photo_feedback): the database and
 *    the originals, which every backup and export carries;
 *  - the full-size renders and RAW develop previews under edits/: caches,
 *    not backed up, rendered again after a restore.
 *
 * Pins:
 *  - the scheduled database backup and the portable export list every table
 *    the editor writes, and neither leaves one out;
 *  - the file backup covers the originals (a duplicate's included) and calls
 *    edits/ an expected cache, never missed data;
 *  - an install restored without edits/ (and without thumbnails) serves
 *    guests the edit, rendered again from the database (a filter's LUT
 *    included), never the original: HEAD says 503 until it is there;
 *  - (Linux, where the coordinated restore runs) a portable export imported
 *    into a wiped install has the edits, the duplicate, the presets, the
 *    filters and the settings again, and they render.
 */

const path = require('path');
const fs = require('fs');
const os = require('os');

process.env.NODE_ENV = 'test';
process.env.TEST_DATABASE_PATH = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'picpeak-editor-backup-')), 'db.sqlite');
process.env.JWT_SECRET = process.env.JWT_SECRET || 'editor-backup-test-secret-at-least-32-chars';
process.env.STORAGE_PATH = fs.mkdtempSync(path.join(os.tmpdir(), 'picpeak-editor-backup-storage-'));

const request = require('supertest');
const express = require('express');
const cookieParser = require('cookie-parser');
const jwt = require('jsonwebtoken');
const sharp = require('sharp');
const { bootCrmDb, seedMinimal, assignAdminRole, mintAdminToken, buildRouteApp, setFeatureFlags } = require('./helpers/crmDb');
const { invalidateFeatureFlagCache } = require('../../src/middleware/requireFeatureFlag');

jest.setTimeout(180000);

const linuxIt = process.platform === 'linux' ? it : it.skip;
const EDITOR_TABLES = ['photos', 'photo_edit_presets', 'photo_edit_luts', 'photo_edit_filters', 'photo_feedback', 'app_settings'];

let db; let cleanup; let adminId; let app; let filterApp; let presetApp; let galleryApp; let event; let photoId; let copyId; let filter;
const unwrap = (rows) => (typeof rows[0] === 'object' && rows[0] !== null ? rows[0].id : rows[0]);
const applyEdits = () => require('../../src/services/photoEdits').runPass({ active: () => true, sleep: async () => {} });
const guest = (method, url) => request(galleryApp)[method](`/api/gallery/${event.slug}${url}`)
  .set('Authorization', `Bearer ${jwt.sign({ eventId: event.id, eventSlug: event.slug, type: 'gallery', accessLevel: 'client' },
    process.env.JWT_SECRET, { expiresIn: '1h', issuer: 'picpeak-auth' })}`)
  .buffer(true).parse((res, done) => { const chunks = []; res.on('data', (c) => chunks.push(c)); res.on('end', () => done(null, Buffer.concat(chunks))); });
const storagePath = (...parts) => path.join(process.env.STORAGE_PATH, ...parts);
const cube = (size, fn) => [`LUT_3D_SIZE ${size}`, ...Array.from({ length: size ** 3 }, (_, i) => {
  const r = i % size; const g = Math.floor(i / size) % size; const b = Math.floor(i / size / size);
  return fn(r / (size - 1), g / (size - 1), b / (size - 1)).map((v) => v.toFixed(6)).join(' ');
})].join('\n');

beforeAll(async () => {
  ({ db, cleanup } = await bootCrmDb());
  ({ adminId } = await seedMinimal(db));
  await assignAdminRole(db, adminId, 'super_admin');
  const token = mintAdminToken(adminId);
  await setFeatureFlags(db, { photoEditor: true });
  invalidateFeatureFlagCache();
  const eventId = unwrap(await db('events').insert({
    slug: 'restore', event_type: 'wedding', event_name: 'Restore', event_date: '2026-08-01', host_email: 'h@example.com', admin_email: 'a@example.com',
    password_hash: 'x', share_token: 'tok-restore', share_link: '/gallery/restore/tok-restore', created_by: adminId,
    expires_at: new Date(Date.now() + 7 * 864e5).toISOString(), is_active: 1, is_archived: 0, is_draft: 0, allow_downloads: 1, created_at: new Date().toISOString(),
  }).returning('id'));
  event = await db('events').where({ id: eventId }).first();
  fs.mkdirSync(storagePath('events/active/restore'), { recursive: true });
  // Grey on the left half, so the crop and the filter both show.
  const bytes = await sharp({ create: { width: 800, height: 400, channels: 3, background: { r: 128, g: 128, b: 128 } } }).jpeg({ quality: 95 }).toBuffer();
  fs.writeFileSync(storagePath('events/active/restore/scene.jpg'), bytes);
  photoId = unwrap(await db('photos').insert({
    event_id: eventId, filename: 'scene.jpg', original_filename: 'scene.jpg', path: 'restore/scene.jpg', type: 'individual', size_bytes: bytes.length,
    processing_status: 'complete', uploaded_at: new Date().toISOString(), width: 800, height: 400, media_type: 'image', mime_type: 'image/jpeg',
  }).returning('id'));

  app = buildRouteApp('/api/admin/photos', require('../../src/routes/adminPhotoEditor'));
  filterApp = buildRouteApp('/api/admin/photo-edit-filters', require('../../src/routes/adminPhotoEditFilters'));
  presetApp = buildRouteApp('/api/admin/photo-edit-presets', require('../../src/routes/adminPhotoEditPresets'));
  galleryApp = express();
  galleryApp.use(express.json());
  galleryApp.use(cookieParser());
  galleryApp.use('/api/gallery', require('../../src/routes/gallery'));
  const auth = (req) => req.set('Authorization', `Bearer ${token}`);

  // The editor's state: a filter, an edit using it, a duplicate, a preset, settings, a drawing's geometry.
  filter = (await auth(request(filterApp).post('/api/admin/photo-edit-filters/import')
    .send({ name: 'Red', cube: cube(2, (r, g, b) => [Math.min(1, r + 0.3), g * 0.7, b * 0.7]) })).expect(201)).body;
  const params = { crop: { x: 0, y: 0, w: 0.5, h: 1 }, filter: { id: filter.id, lut: filter.lut, amount: 100 } };
  await auth(request(app).put(`/api/admin/photos/${eventId}/photos/${photoId}/edit`).send({ params })).expect(200);
  copyId = (await auth(request(app).post(`/api/admin/photos/${eventId}/photos/${photoId}/edit/duplicate`).send({ params: { saturation: -100 } })).expect(201)).body.id;
  await require('../../src/services/photoProcessor').processPhoto(copyId);
  await auth(request(presetApp).post('/api/admin/photo-edit-presets').send({ name: 'Red crop', params })).expect(201);
  await auth(request(presetApp).put('/api/admin/photo-edit-presets/settings').send({ offer_duplicate: false, shortcuts: { grid: [{ key: 'l' }] } })).expect(200);
  await db('photo_feedback').insert({
    photo_id: photoId, event_id: eventId, feedback_type: 'comment', comment_text: 'here', guest_identifier: 'g1',
    is_approved: true, is_hidden: false, annotation_geometry: JSON.stringify({ rotate: 0 }), created_at: new Date().toISOString(),
  });
  await applyEdits();
});

afterAll(async () => {
  await require('../../src/services/downloadZipService').stop?.();
  await require('../../src/services/isolatedSharp').shutdown();
  if (cleanup) await cleanup();
});

describe('what the backups carry', () => {
  it('the scheduled database backup and the portable export list every table the editor writes', async () => {
    const { databaseBackupService } = require('../../src/services/databaseBackup');
    const backed = await databaseBackupService.getTables();
    const exported = await require('../../src/services/picpeakExportService').listDataTables();
    for (const table of EDITOR_TABLES) {
      expect(backed).toContain(table);
      expect(exported).toContain(table);
    }
    // And the rows are there to be carried.
    expect(Number((await db('photo_edit_luts').count('hash as n').first()).n)).toBeGreaterThan(0);
    expect(await db('photo_edit_filters').where({ name: 'Red' }).first()).toBeTruthy();
    expect((await db('photo_feedback').where({ photo_id: photoId }).first()).annotation_geometry).toBeTruthy();
  });

  it('the file backup covers the originals, a duplicate\'s too, and calls edits/ a cache', async () => {
    const { DEFAULT_PATHS } = require('../../migrations/core/109_add_backup_paths');
    const { resolvePhotoStorageKey } = require('../../src/services/photoResolver');
    const covered = DEFAULT_PATHS.filter((row) => row.include_in_default).map((row) => row.path);
    const copyKey = resolvePhotoStorageKey(event, await db('photos').where({ id: copyId }).first());
    expect(covered.some((root) => copyKey.startsWith(`${root}/`))).toBe(true);
    expect(fs.existsSync(storagePath(copyKey))).toBe(true);
    expect(covered.some((root) => root === 'edits' || root.startsWith('edits/'))).toBe(false);
    expect(require('../../src/services/backupCoverageService').EXPECTED_NON_BACKUP_DIRS.has('edits')).toBe(true);
  });
});

describe('an install restored without the renders', () => {
  it('serves guests the edit, rendered again from the database, never the original', async () => {
    const before = await db('photos').where({ id: photoId }).first();
    expect(Number(before.edit_applied_rev)).toBe(1);
    // What a restore from a backup leaves: the rows and the originals, no edits/, no thumbnails.
    fs.rmSync(storagePath('edits'), { recursive: true, force: true });
    fs.rmSync(storagePath('thumbnails'), { recursive: true, force: true });

    // HEAD answers from what is there: not ready, and not the original.
    const head = await guest('head', `/photo/${photoId}?e=1`);
    expect(head.status).toBe(503);
    expect(head.headers['cache-control']).toBe('no-store');

    await require('../../src/services/photoEdits').runPass({ active: () => true, sleep: async () => {} });
    const res = await guest('get', `/photo/${photoId}?e=1`).expect(200);
    const meta = await sharp(res.body).metadata();
    // The crop: half the width.
    expect([meta.width, meta.height]).toEqual([400, 400]);
    // The filter, from the LUT the database holds: grey 128 (0.5) goes to red 0.65, green 0.35.
    const { data } = await sharp(res.body).raw().toBuffer({ resolveWithObject: true });
    expect(Math.abs(data[0] - 166)).toBeLessThanOrEqual(4);
    expect(Math.abs(data[1] - 89)).toBeLessThanOrEqual(4);

    // The thumbnail is cut again from the edit, not from the original.
    const thumb = await guest('get', `/thumbnail/${photoId}?e=1`).expect(200);
    const thumbMeta = await sharp(thumb.body).metadata();
    expect(thumbMeta.width / thumbMeta.height).toBeLessThan(1.5);
  });

  it('shows the duplicate with its own edit', async () => {
    const copy = await db('photos').where({ id: copyId }).first();
    expect(Number(copy.edit_applied_rev)).toBe(1);
    const res = await guest('get', `/photo/${copyId}?e=1`).expect(200);
    const { data, info } = await sharp(res.body).raw().toBuffer({ resolveWithObject: true });
    expect(info.width).toBe(800);
    // Saturation -100 on grey stays grey.
    expect(Math.abs(data[0] - data[2])).toBeLessThanOrEqual(2);
  });
});

describe('a portable export imported into a wiped install', () => {
  linuxIt('has the edits, the duplicate, the presets, the filters and the settings again, and they render', async () => {
    const { createPicpeak } = require('../../src/services/picpeakExportService');
    const { importFromPicpeak } = require('../../src/services/picpeakImportService');
    const snapshot = async () => ({
      photos: await db('photos').orderBy('id').select('id', 'edit_params', 'edit_rev', 'edit_applied_rev', 'duplicate_of_photo_id', 'edit_reveal', 'filename'),
      presets: await db('photo_edit_presets').orderBy('id').select('name', 'params'),
      filters: await db('photo_edit_filters').orderBy('id').select('name', 'lut_hash', 'default_amount'),
      luts: await db('photo_edit_luts').orderBy('hash').select('hash', 'size', 'data'),
      settings: await db('app_settings').where({ setting_key: 'photo_editor_settings' }).first('setting_value'),
      geometry: await db('photo_feedback').where({ photo_id: photoId }).select('annotation_geometry'),
    });
    const before = await snapshot();
    const { filePath } = await createPicpeak({ includePhotos: true });
    try {
      for (const table of ['photo_edit_luts', 'photo_edit_filters', 'photo_edit_presets', 'photo_feedback']) await db(table).del();
      await db('photos').update({ edit_params: null, edit_rev: 0, edit_applied_rev: 0 });
      await db('app_settings').where({ setting_key: 'photo_editor_settings' }).del();
      fs.rmSync(storagePath('edits'), { recursive: true, force: true });
      const result = await importFromPicpeak({ picpeakPath: filePath, currentAdminId: adminId });
      expect(result.restored).toBe(true);
      expect(await snapshot()).toEqual(before);
      await require('../../src/services/photoEdits').runPass({ active: () => true, sleep: async () => {} });
      const res = await guest('get', `/photo/${photoId}?e=1`).expect(200);
      expect((await sharp(res.body).metadata()).width).toBe(400);
    } finally {
      fs.rmSync(path.dirname(filePath), { recursive: true, force: true });
    }
  });
});
