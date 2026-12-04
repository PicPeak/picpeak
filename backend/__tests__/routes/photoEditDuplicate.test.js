/**
 * "Save as duplicate" in the photo editor (issue 2619): the edit goes onto a
 * new photo, a copy of the original, which stays as it was.
 *
 * Real routes, real sharp, the real upload pipeline (processPhoto), SQLite.
 * Pins:
 *  - the copy is a photo of its own: its own file (the original's bytes),
 *    `name-edit.ext` (numbered when taken), the original's category,
 *    folder, times and manual focal point, the edit saved on it; the
 *    original keeps its own edit
 *  - it is processed like an upload, then its edit is applied, and only
 *    then do guests see it; a copy the admin hid meanwhile stays hidden
 *  - it sits next to the original in every gallery order
 *  - deleting the original leaves the copy's file
 *  - the photo cap and the disk room are honoured, with nothing left behind
 *  - no copy without an edit, of a video, with the flag off or without
 *    photos.edit; develop is dropped for a photo that is no RAW
 */

const path = require('path');
const fs = require('fs');
const os = require('os');

process.env.NODE_ENV = 'test';
process.env.TEST_DATABASE_PATH = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'picpeak-editor-dup-')), 'db.sqlite');
process.env.JWT_SECRET = process.env.JWT_SECRET || 'editor-dup-test-secret';
process.env.STORAGE_PATH = fs.mkdtempSync(path.join(os.tmpdir(), 'picpeak-editor-dup-storage-'));

const request = require('supertest');
const express = require('express');
const cookieParser = require('cookie-parser');
const jwt = require('jsonwebtoken');
const sharp = require('sharp');
const { bootCrmDb, seedMinimal, assignAdminRole, mintAdminToken, buildRouteApp, setFeatureFlags } = require('../integration/helpers/crmDb');
const svc = require('../../src/services/userManagementService');
const { clearPermissionCache } = require('../../src/middleware/permissions');
const { invalidateFeatureFlagCache } = require('../../src/middleware/requireFeatureFlag');

jest.setTimeout(120000);

let db; let cleanup; let app; let galleryApp; let token; let readerToken; let event; let photoId; let secondId; let videoId; let bytes;
const unwrap = (rows) => (typeof rows[0] === 'object' && rows[0] !== null ? rows[0].id : rows[0]);
const auth = (req, tok = token) => req.set('Authorization', `Bearer ${tok}`);
const duplicate = (id, params, tok) => auth(request(app).post(`/api/admin/photos/${event.id}/photos/${id}/edit/duplicate`).send({ params }), tok);
const applyEdits = () => require('../../src/services/photoEdits').runPass({ active: () => true, sleep: async () => {} });
const processRow = (id) => require('../../src/services/photoProcessor').processPhoto(id);
const guestList = (query = '') => request(galleryApp).get(`/api/gallery/${event.slug}/photos${query}`)
  .set('Authorization', `Bearer ${jwt.sign({ eventId: event.id, eventSlug: event.slug, type: 'gallery', accessLevel: 'client' },
    process.env.JWT_SECRET, { expiresIn: '1h', issuer: 'picpeak-auth' })}`);
const storageFile = (key) => path.join(process.env.STORAGE_PATH, key);
// A client sees hidden photos: what is kept from a client is kept from everyone.
const guestGet = (url) => request(galleryApp).get(`/api/gallery/${event.slug}${url}`)
  .set('Authorization', `Bearer ${jwt.sign({ eventId: event.id, eventSlug: event.slug, type: 'gallery', accessLevel: 'client' },
    process.env.JWT_SECRET, { expiresIn: '1h', issuer: 'picpeak-auth' })}`);

beforeAll(async () => {
  ({ db, cleanup } = await bootCrmDb());
  const { adminId } = await seedMinimal(db);
  await assignAdminRole(db, adminId, 'super_admin');
  token = mintAdminToken(adminId);
  const reader = await svc.createRole({ name: 'dup_reader', permissions: ['photos.view'] }, adminId);
  readerToken = mintAdminToken(unwrap(await db('admin_users').insert({
    username: 'reader', email: 'reader@example.com', password_hash: 'x', role_id: reader.id, must_change_password: false, created_at: new Date().toISOString(),
  }).returning('id')));
  clearPermissionCache();
  await setFeatureFlags(db, { photoEditor: true });
  invalidateFeatureFlagCache();

  const eventId = unwrap(await db('events').insert({
    slug: 'dup', event_type: 'wedding', event_name: 'Duplicates', event_date: '2026-08-01',
    host_email: 'h@example.com', admin_email: 'a@example.com', password_hash: 'x', share_token: 'tok-dup', share_link: '/gallery/dup/tok-dup',
    created_by: adminId, expires_at: new Date(Date.now() + 7 * 864e5).toISOString(), is_active: 1, is_archived: 0, is_draft: 0, allow_downloads: 1,
    created_at: new Date().toISOString(),
  }).returning('id'));
  event = await db('events').where({ id: eventId }).first();
  const dir = path.join(process.env.STORAGE_PATH, 'events/active/dup');
  fs.mkdirSync(dir, { recursive: true });
  bytes = await sharp({ create: { width: 600, height: 400, channels: 3, background: { r: 90, g: 120, b: 150 } } }).jpeg({ quality: 90 }).toBuffer();
  const category = unwrap(await db('photo_categories').insert({ name: 'Ceremony', slug: 'ceremony', event_id: eventId }).returning('id'));
  const insert = async (filename, over) => unwrap(await db('photos').insert({
    event_id: eventId, filename, path: `dup/${filename}`, type: 'individual', size_bytes: bytes.length, processing_status: 'complete',
    width: 600, height: 400, media_type: 'image', mime_type: 'image/jpeg', visibility: 'visible', ...over,
  }).returning('id'));
  for (const name of ['dup_individual_0001_aa.jpg', 'dup_individual_0002_bb.jpg', 'dup_individual_0003_cc.jpg']) fs.writeFileSync(path.join(dir, name), bytes);
  fs.writeFileSync(path.join(dir, 'clip.mp4'), 'video');
  photoId = await insert('dup_individual_0002_bb.jpg', {
    original_filename: 'Kiss.JPG', category_id: category, uploaded_at: '2026-08-01T12:00:02.000Z', captured_at: '2026-08-01T11:00:02.000Z',
    focal_x: 0.3, focal_y: 0.4, focal_source: 'manual',
  });
  // Before and after it, in every order.
  await insert('dup_individual_0001_aa.jpg', { original_filename: 'Arrival.JPG', uploaded_at: '2026-08-01T12:00:01.000Z', captured_at: '2026-08-01T11:00:01.000Z' });
  secondId = await insert('dup_individual_0003_cc.jpg', { original_filename: 'Toast.JPG', uploaded_at: '2026-08-01T12:00:03.000Z', captured_at: '2026-08-01T11:00:03.000Z' });
  videoId = await insert('clip.mp4', { original_filename: 'clip.mp4', media_type: 'video', mime_type: 'video/mp4', width: null, height: null, uploaded_at: '2026-08-01T12:00:04.000Z' });

  app = buildRouteApp('/api/admin/photos', require('../../src/routes/adminPhotoEditor'));
  app.use('/api/admin/photos', require('../../src/routes/adminPhotos'));
  galleryApp = express();
  galleryApp.use(express.json());
  galleryApp.use(cookieParser());
  galleryApp.use('/api/gallery', require('../../src/routes/gallery'));
});

afterEach(async () => {
  const { assertEditState } = require('../../src/services/photoEditState');
  for (const photo of await db('photos')) assertEditState(photo);
});

afterAll(async () => {
  await require('../../src/services/downloadZipService').stop?.();
  await require('../../src/services/isolatedSharp').shutdown();
  if (cleanup) await cleanup();
});

describe('save as duplicate', () => {
  let copyId;

  it('makes a photo of its own with the edit, and leaves the original as it was', async () => {
    const res = await duplicate(photoId, { exposure: 0.8, crop: { x: 0.25, y: 0, w: 0.5, h: 1 }, develop: true }).expect(201);
    // Shown as the original's name with -edit; stored under a name of its own that sorts after the original's.
    expect(res.body.original_filename).toBe('Kiss-edit.JPG');
    expect(res.body.filename).toMatch(/^dup_individual_0002_bb_edit_[0-9a-f]{12}\.jpg$/);
    copyId = res.body.id;
    const [original, copy] = [await db('photos').where({ id: photoId }).first(), await db('photos').where({ id: copyId }).first()];
    expect(original).toMatchObject({ edit_params: null, edit_rev: 0 });
    expect(copy).toMatchObject({
      event_id: event.id, category_id: original.category_id, folder_id: original.folder_id, uploaded_at: original.uploaded_at,
      captured_at: original.captured_at, focal_source: 'manual', focal_x: 0.3, focal_y: 0.4, duplicate_of_photo_id: photoId,
      processing_status: 'pending', visibility: 'visible', source_origin: 'managed', path: `dup/${res.body.filename}`,
      edit_rev: 1, edit_applied_rev: 0, edit_width: 300, edit_height: 400,
    });
    expect([true, 1]).toContain(copy.edit_reveal);
    // A JPEG has nothing to develop.
    expect(JSON.parse(copy.edit_params)).toMatchObject({ exposure: 0.8, develop: false, crop: { x: 0.25, y: 0, w: 0.5, h: 1 } });
    expect(fs.readFileSync(storageFile(`events/active/dup/${res.body.filename}`)).equals(bytes)).toBe(true);
    const log = await db('activity_logs').where({ activity_type: 'photo_edit_duplicated' }).first();
    expect(JSON.parse(log.metadata)).toEqual({ photo_id: photoId, duplicate_id: copyId });
  });

  it('is kept from guests and the client until it is processed and its edit is applied, then shown', async () => {
    expect((await guestList()).body.photos.map((p) => p.id)).not.toContain(copyId);
    await processRow(copyId);
    // Processed, the unedited copy is still nobody's (a client sees hidden photos, not this),
    // in the list and by its id on every route that hands out a photo.
    expect((await guestList()).body.photos.map((p) => p.id)).not.toContain(copyId);
    for (const url of [`/photo/${copyId}`, `/thumbnail/${copyId}`, `/preview/${copyId}`, `/hero/${copyId}`, `/download/${copyId}`]) {
      expect([url, (await guestGet(url)).status]).toEqual([url, 403]);
    }
    await applyEdits();
    const copy = await db('photos').where({ id: copyId }).first();
    expect(copy).toMatchObject({ visibility: 'visible', edit_applied_rev: 1, processing_status: 'complete' });
    // Its thumbnail is of the edit (cut from the render), the original's is not.
    expect(copy.thumbnail_path).toBeTruthy();
    expect([false, 0]).toContain(copy.edit_reveal);
    const listed = (await guestList()).body.photos.find((p) => p.id === copyId);
    expect(listed).toMatchObject({ width: 300, height: 400 });
    expect((await guestGet(`/photo/${copyId}?e=1`)).status).toBe(200);
  });

  it('sits next to the original in every order of the gallery', async () => {
    for (const sort of ['upload_date', 'capture_date', 'filename']) {
      for (const order of ['asc', 'desc']) {
        const ids = (await guestList(`?sort=${sort}&order=${order}`)).body.photos.map((p) => p.id).filter((id) => id !== videoId);
        const at = ids.indexOf(photoId);
        expect([ids[at + 1], ids[at - 1]]).toContain(copyId);
        // After it in ascending order, before it in descending order.
        expect([sort, order, ids.indexOf(copyId) - at]).toEqual([sort, order, order === 'asc' ? 1 : -1]);
      }
    }
    // A capture-time tie is broken on the camera's name (captureNameTieBreakSql, PR 2693): the copy has its original's.
    const original = await db('photos').where({ id: photoId }).first('source_filename', 'original_filename', 'filename');
    expect((await db('photos').where({ id: copyId }).first('source_filename')).source_filename)
      .toBe(original.source_filename || original.original_filename || original.filename);
  });

  it('numbers the next copy; a copy of a hidden photo stays hidden', async () => {
    await db('photos').where({ id: photoId }).update({ visibility: 'hidden' });
    const res = await duplicate(photoId, { saturation: -100 }).expect(201);
    await db('photos').where({ id: photoId }).update({ visibility: 'visible' });
    expect(res.body.original_filename).toBe('Kiss-edit-2.JPG');
    await processRow(res.body.id);
    await applyEdits();
    expect(await db('photos').where({ id: res.body.id }).first()).toMatchObject({ visibility: 'hidden', edit_applied_rev: 1 });
  });

  it('keeps its file when the original goes', async () => {
    const { resolvePhotoStorageKey } = require('../../src/services/photoResolver');
    const copy = await db('photos').where({ id: copyId }).first();
    const storage = require('../../src/services/storage').getStorage();
    await storage.delete(resolvePhotoStorageKey(event, await db('photos').where({ id: photoId }).first()));
    expect(fs.existsSync(storageFile(resolvePhotoStorageKey(event, copy)))).toBe(true);
    fs.writeFileSync(storageFile('events/active/dup/dup_individual_0002_bb.jpg'), bytes);
  });

  it('counts against the photo cap and leaves nothing behind when refused', async () => {
    const count = Number((await db('photos').where({ event_id: event.id }).whereNull('deleted_at').count('id as n').first()).n);
    await db('events').where({ id: event.id }).update({ photo_cap: count });
    try {
      const before = fs.readdirSync(storageFile('events/active/dup')).length;
      const res = await duplicate(secondId, { exposure: 1 });
      expect(res.status).toBe(409);
      expect(res.body.code).toBe('PHOTO_CAP_REACHED');
      expect(fs.readdirSync(storageFile('events/active/dup')).length).toBe(before);
    } finally {
      await db('events').where({ id: event.id }).update({ photo_cap: null });
    }
  });

  it('needs room on the disk', async () => {
    const fsp = require('fs/promises');
    const statfs = jest.spyOn(fsp, 'statfs').mockResolvedValue({ bavail: 10, bsize: 4096, blocks: 1000, ffree: 100, files: 1000 });
    try {
      const res = await duplicate(secondId, { exposure: 1 });
      expect(res.status).toBe(507);
      expect(res.body.code).toBe('UPLOAD_STORAGE_LOW');
    } finally {
      statfs.mockRestore();
    }
  });

  it('develops a RAW\'s copy from its sensor data, as Save does, whatever the editor sent', async () => {
    const before = await db('photos').where({ id: secondId }).first('original_filename');
    await db('photos').where({ id: secondId }).update({ original_filename: 'ceremony.NEF' });
    try {
      // An unedited RAW, one slider moved: the editor's params still say develop: false.
      const res = await duplicate(secondId, { exposure: 0.4, develop: false }).expect(201);
      const copy = await db('photos').where({ id: res.body.id }).first('edit_params');
      expect(JSON.parse(copy.edit_params)).toMatchObject({ exposure: 0.4, develop: true });
      // Nothing changed but the flag is still no edit to copy.
      expect((await duplicate(secondId, { develop: false })).status).toBe(400);
    } finally {
      await db('photos').where({ id: secondId }).update(before);
    }
  });

  it('carries everything of the edit, masks, spots and red eyes included (round 5)', async () => {
    const local = {
      masks: [{ id: 'b1', name: 'Brush 1', kind: 'brush', adjust: { exposure: 0.5 }, strokes: [{ radius: 0.03, feather: 50, flow: 80, points: [0.2, 0.2, 0.3, 0.3] }] }],
      spots: [{ kind: 'clone', points: [0.5, 0.5], radius: 0.01, feather: 30, opacity: 100, dx: 0.1, dy: 0 }],
      redEye: [{ x: 0.4, y: 0.4, radius: 0.02, pupil: 60, darken: 40 }],
    };
    const res = await duplicate(photoId, { contrast: 10, ...local }).expect(201);
    const stored = JSON.parse((await db('photos').where({ id: res.body.id }).first()).edit_params);
    expect(stored).toMatchObject({ contrast: 10, masks: [expect.objectContaining({ id: 'b1', strokes: [expect.objectContaining({ points: [0.2, 0.2, 0.3, 0.3] })] })] });
    expect(stored.spots).toEqual([expect.objectContaining({ kind: 'clone', dx: 0.1 })]);
    expect(stored.redEye).toEqual([expect.objectContaining({ pupil: 60 })]);
    await db('photos').where({ id: res.body.id }).del();
  });

  it('refuses a copy without an edit, of a video, with the flag off or without photos.edit', async () => {
    expect((await duplicate(secondId, {})).status).toBe(400);
    expect((await duplicate(secondId, { develop: true })).status).toBe(400);
    expect((await duplicate(videoId, { exposure: 1 })).status).toBe(400);
    expect((await duplicate(secondId, { exposure: 1 }, readerToken)).status).toBe(403);
    expect((await duplicate(secondId, { exposure: 9 })).status).toBe(400);
    await setFeatureFlags(db, { photoEditor: false });
    invalidateFeatureFlagCache();
    try {
      expect((await duplicate(secondId, { exposure: 1 })).status).toBe(403);
    } finally {
      await setFeatureFlags(db, { photoEditor: true });
      invalidateFeatureFlagCache();
    }
  });

  it('gives copies made at once files of their own; one refused at the cap removes only its own', async () => {
    await applyEdits();
    const [a, b] = await Promise.all([duplicate(secondId, { exposure: 0.5 }), duplicate(secondId, { exposure: 0.6 })]);
    expect([a.status, b.status]).toEqual([201, 201]);
    const rows = await db('photos').whereIn('id', [a.body.id, b.body.id]).select('path');
    expect(rows[0].path).not.toBe(rows[1].path);
    for (const row of rows) expect(fs.existsSync(storageFile(`events/active/${row.path}`))).toBe(true);
    // One slot left: one copy is made, the other refused, and the made one keeps its file.
    const count = Number((await db('photos').where({ event_id: event.id }).whereNull('deleted_at').count('id as n').first()).n);
    await db('events').where({ id: event.id }).update({ photo_cap: count + 1 });
    try {
      const both = await Promise.all([duplicate(secondId, { exposure: 0.7 }), duplicate(secondId, { exposure: 0.8 })]);
      expect(both.map((res) => res.status).sort()).toEqual([201, 409]);
      const made = await db('photos').where({ id: both.find((res) => res.status === 201).body.id }).first();
      expect(fs.existsSync(storageFile(`events/active/${made.path}`))).toBe(true);
    } finally {
      await db('events').where({ id: event.id }).update({ photo_cap: null });
    }
  });

  it('wakes the edit pass once the copy is processed, whatever the RAW setting', async () => {
    const pass = require('../../src/services/photoEditPass');
    const res = await duplicate(secondId, { contrast: 20 }).expect(201);
    const wake = jest.spyOn(pass, 'requestPass');
    try {
      await processRow(res.body.id);
      expect(wake).toHaveBeenCalled();
    } finally {
      wake.mockRestore();
    }
    await applyEdits();
  });

  it('is shown with the revision that publishes its edit, even when what follows the publication fails', async () => {
    await applyEdits();
    const res = await duplicate(secondId, { contrast: 30 }).expect(201);
    await processRow(res.body.id);
    const zip = require('../../src/services/downloadZipService');
    const invalidate = jest.spyOn(zip, 'invalidateIfBuilt').mockImplementation(async () => {
      const row = await db('photos').where({ id: res.body.id }).first('edit_applied_rev');
      if (Number(row.edit_applied_rev) === 1) throw new Error('the archive store is away');
    });
    try {
      await applyEdits();
    } finally {
      invalidate.mockRestore();
    }
    const copy = await db('photos').where({ id: res.body.id }).first();
    expect(Number(copy.edit_applied_rev)).toBe(1);
    expect([false, 0]).toContain(copy.edit_reveal);
  });

  it('keeps a focal point set by hand on the picture: one set on an edited original is taken back to the original first', async () => {
    const math = require('../../src/utils/photoEditMath');
    await auth(request(app).put(`/api/admin/photos/${event.id}/photos/${secondId}/edit`).send({ params: { rotate: 90 } })).expect(200);
    await applyEdits();
    // Set on the turned picture as the admin sees it.
    await db('photos').where({ id: secondId }).update({ focal_x: 0.7, focal_y: 0.2, focal_source: 'manual' });
    const res = await duplicate(secondId, { rotate: 90, exposure: 0.4 }).expect(201);
    const copy = await db('photos').where({ id: res.body.id }).first();
    const back = math.mapPointFromEdited(math.validateEditParams({ rotate: 90 }).params, 600, 400, { x: 0.7, y: 0.2 });
    expect(copy.focal_source).toBe('manual');
    expect(copy.focal_x).toBeCloseTo(back.x, 3);
    expect(copy.focal_y).toBeCloseTo(back.y, 3);
    await processRow(res.body.id);
    await applyEdits();
    // With its own turn applied, the copy's point is where the admin set it.
    const applied = await db('photos').where({ id: res.body.id }).first();
    expect(applied.focal_x).toBeCloseTo(0.7, 3);
    expect(applied.focal_y).toBeCloseTo(0.2, 3);
    await auth(request(app).put(`/api/admin/photos/${event.id}/photos/${secondId}/edit`).send({ params: null })).expect(200);
    await db('photos').where({ id: secondId }).update({ focal_x: null, focal_y: null, focal_source: null });
    await applyEdits();
  });

  it('is under review like its original, and not offered as an accidental duplicate in the duplicates view', async () => {
    await db('photos').where({ id: secondId }).update({ moderation_status: 'pending', visibility: 'hidden', content_sha256: 'f'.repeat(64) });
    let copyId2;
    try {
      copyId2 = (await duplicate(secondId, { exposure: 0.3 }).expect(201)).body.id;
    } finally {
      await db('photos').where({ id: secondId }).update({ moderation_status: null, visibility: 'visible' });
    }
    const copy = await db('photos').where({ id: copyId2 }).first();
    expect(copy).toMatchObject({ moderation_status: 'pending', visibility: 'hidden', content_sha256: 'f'.repeat(64) });
    // Same bytes as the original on purpose: not a duplicate upload to clean up.
    const { listDuplicateGroups, duplicatesOf } = require('../../src/services/photoDuplicates');
    const { groups } = await listDuplicateGroups(event.id);
    expect(groups.flatMap((group) => group.photos.map((photo) => photo.id))).not.toContain(copyId2);
    expect(await duplicatesOf(event.id, await db('photos').where({ id: secondId }).first())).toEqual([]);
    await db('photos').where({ id: secondId }).update({ content_sha256: null });
  });

  it('keeps the stored name of a copy short enough for the file system, however long the original\'s is', async () => {
    // A reference-mode import keeps the source's name: 240 bytes, three of them a German umlaut each.
    const long = `${'ä'.repeat(3)}${'x'.repeat(234)}.jpg`;
    fs.writeFileSync(path.join(process.env.STORAGE_PATH, 'events/active/dup', long), bytes);
    const longId = unwrap(await db('photos').insert({
      event_id: event.id, filename: long, path: `dup/${long}`, type: 'individual', size_bytes: bytes.length, processing_status: 'complete',
      width: 600, height: 400, media_type: 'image', mime_type: 'image/jpeg', visibility: 'visible', original_filename: long,
      uploaded_at: '2026-08-01T12:00:05.000Z',
    }).returning('id'));
    const res = await duplicate(longId, { exposure: 0.5 }).expect(201);
    expect(Buffer.byteLength(res.body.filename)).toBeLessThanOrEqual(200);
    expect(res.body.filename).toMatch(/^äää(x+)_edit_[0-9a-f]{12}\.jpg$/);
    expect(fs.readFileSync(storageFile(`events/active/dup/${res.body.filename}`)).equals(bytes)).toBe(true);
  });

  it('keeps the original\'s own price, a free photo included, and whether guests see its credit', async () => {
    for (const price of [25, 0]) {
      await db('photos').where({ id: secondId }).update({ photo_price: price, credit_name: 'Anna', credit_visible_to_guests: true });
      const res = await duplicate(secondId, { exposure: 0.4 }).expect(201);
      const copy = await db('photos').where({ id: res.body.id }).first();
      expect(Number(copy.photo_price)).toBe(price);
      expect(copy.photo_price).not.toBeNull();
      expect([true, 1]).toContain(copy.credit_visible_to_guests);
    }
    // Without a price of its own, the copy has none either: the gallery's applies to both.
    await db('photos').where({ id: secondId }).update({ photo_price: null });
    const res = await duplicate(secondId, { exposure: 0.4 }).expect(201);
    expect((await db('photos').where({ id: res.body.id }).first()).photo_price).toBeNull();
  });

  it('leaves nothing behind when the copy of the file fails', async () => {
    const storage = require('../../src/services/storage').getStorage();
    const before = fs.readdirSync(storageFile('events/active/dup')).sort();
    const copy = jest.spyOn(storage, 'copy').mockImplementation(async (from, to) => {
      fs.writeFileSync(storageFile(to), 'partial');
      throw new Error('the disk is full');
    });
    try {
      expect((await duplicate(secondId, { exposure: 0.2 })).status).toBe(500);
    } finally {
      copy.mockRestore();
    }
    expect(fs.readdirSync(storageFile('events/active/dup')).sort()).toEqual(before);
  });
});

describe('a duplicate stays tied to its original where privacy and visibility follow it (Codex round 62)', () => {
  it('follows its original out of and into an external gallery\'s curated selection on every recompute', async () => {
    const { recomputeSelection } = require('../../src/services/externalSelection');
    await db('events').where({ id: event.id }).update({ source_mode: 'reference', external_path: 'shoot', selection_path: 'picked' });
    await db('photos').where({ id: secondId }).update({ external_relpath: 'shoot/all/toast.jpg' });
    try {
      await recomputeSelection(event.id);
      expect([true, 1]).toContain((await db('photos').where({ id: secondId }).first()).selection_hidden);
      const copy = (await duplicate(secondId, { exposure: 0.3 }).expect(201)).body;
      // The import's recompute (it runs on every import) keeps the copy out with its original.
      await recomputeSelection(event.id);
      expect([true, 1]).toContain((await db('photos').where({ id: copy.id }).first()).selection_hidden);
      // Picked into the selection later: both come in.
      await db('photos').where({ id: secondId }).update({ external_relpath: 'shoot/picked/toast.jpg' });
      await recomputeSelection(event.id);
      expect([false, 0]).toContain((await db('photos').where({ id: copy.id }).first()).selection_hidden);
      await db('photos').where({ id: copy.id }).del();
    } finally {
      await db('events').where({ id: event.id }).update({ source_mode: 'managed', external_path: null, selection_path: null });
      await db('photos').where({ id: secondId }).update({ external_relpath: null, selection_hidden: false });
    }
  });

  it('carries a named guest\'s link, so erasing the guest clears the credit on the copy too', async () => {
    const { clearGuestCredits } = require('../../src/services/photoCredit');
    const guestId = unwrap(await db('gallery_guests').insert({ event_id: event.id, name: 'Anna', identifier: `g-${Date.now()}`, created_at: new Date().toISOString() }).returning('id'));
    await db('photos').where({ id: secondId }).update({ uploader_guest_id: guestId, credit_name: 'Anna', credit_source: 'guest', credit_visible_to_guests: true });
    try {
      const copy = (await duplicate(secondId, { exposure: 0.3 }).expect(201)).body;
      expect(await db('photos').where({ id: copy.id }).first()).toMatchObject({ uploader_guest_id: guestId, credit_name: 'Anna' });
      await clearGuestCredits([guestId]);
      for (const id of [secondId, copy.id]) {
        expect(await db('photos').where({ id }).first()).toMatchObject({ uploader_guest_id: null, credit_name: null, credit_source: null });
      }
      await db('photos').where({ id: copy.id }).del();
    } finally {
      await db('photos').where({ id: secondId }).update({ uploader_guest_id: null, credit_name: null, credit_source: null, credit_visible_to_guests: false });
    }
  });

  describe('a credit corrected by hand on a guest\'s upload (challenge of round 68)', () => {
    const manualCredit = async (label) => {
      const guestId = unwrap(await db('gallery_guests').insert({ event_id: event.id, name: label, identifier: `g-${Date.now()}-${label}`, created_at: new Date().toISOString() }).returning('id'));
      await db('photos').where({ id: secondId }).update({ uploader_guest_id: guestId, credit_name: `${label} Real`, credit_source: 'manual', credit_visible_to_guests: true });
      return guestId;
    };
    const reset = () => db('photos').where({ id: secondId }).update({ uploader_guest_id: null, credit_name: null, credit_source: null, credit_visible_to_guests: false });
    const creditOf = async (id) => {
      const row = await db('photos').where({ id }).first();
      return { credit_name: row.credit_name, credit_source: row.credit_source, uploader_guest_id: row.uploader_guest_id };
    };

    it('the guest erased while the copy is made: the copy ends as the original does', async () => {
      const { clearGuestCredits } = require('../../src/services/photoCredit');
      const guestId = await manualCredit('Dana');
      // The erasure lands between the copy's read of the original and its insert (while its file is copied).
      const storage = require('../../src/services/storage').getStorage();
      const realCopy = storage.copy.bind(storage);
      const copySpy = jest.spyOn(storage, 'copy').mockImplementation(async (from, to) => {
        await db('gallery_guests').where({ id: guestId }).update({ is_deleted: true });
        await clearGuestCredits([guestId]);
        return realCopy(from, to);
      });
      let copyId;
      try {
        const copy = (await duplicate(secondId, { exposure: 0.3 }).expect(201)).body;
        copyId = copy.id;
        expect(await creditOf(copyId)).toEqual(await creditOf(secondId));
        expect(await creditOf(copyId)).toEqual({ credit_name: null, credit_source: 'manual', uploader_guest_id: null });
      } finally {
        copySpy.mockRestore();
        if (copyId) await db('photos').where({ id: copyId }).del();
        await reset();
      }
    });

    it('the guest erased after the copy is made: both lose the name', async () => {
      const { clearGuestCredits } = require('../../src/services/photoCredit');
      const guestId = await manualCredit('Eli');
      let copyId;
      try {
        copyId = (await duplicate(secondId, { exposure: 0.3 }).expect(201)).body.id;
        expect(await creditOf(copyId)).toEqual({ credit_name: 'Eli Real', credit_source: 'manual', uploader_guest_id: guestId });
        await db('gallery_guests').where({ id: guestId }).update({ is_deleted: true });
        await clearGuestCredits([guestId]);
        expect(await creditOf(copyId)).toEqual({ credit_name: null, credit_source: 'manual', uploader_guest_id: null });
        expect(await creditOf(secondId)).toEqual({ credit_name: null, credit_source: 'manual', uploader_guest_id: null });
      } finally {
        if (copyId) await db('photos').where({ id: copyId }).del();
        await reset();
      }
    });
  });

  it('a copy of an erased guest\'s upload made after the erasure carries no name', async () => {
    const guestId = unwrap(await db('gallery_guests').insert({ event_id: event.id, name: 'Ben', identifier: `g-${Date.now()}-b`, is_deleted: true, created_at: new Date().toISOString() }).returning('id'));
    // The original still names the guest (an erasure racing the copy).
    await db('photos').where({ id: secondId }).update({ uploader_guest_id: guestId, credit_name: 'Ben', credit_source: 'guest' });
    try {
      const copy = (await duplicate(secondId, { exposure: 0.3 }).expect(201)).body;
      expect(await db('photos').where({ id: copy.id }).first()).toMatchObject({ uploader_guest_id: null, credit_name: null });
      await db('photos').where({ id: copy.id }).del();
    } finally {
      await db('photos').where({ id: secondId }).update({ uploader_guest_id: null, credit_name: null, credit_source: null });
    }
  });

  // A copy is copied in turn once it is processed (the route refuses one still processing).
  const processedCopyOf = async (id, exposure) => {
    const copy = (await duplicate(id, { exposure }).expect(201)).body;
    await db('photos').where({ id: copy.id }).update({ processing_status: 'complete' });
    return copy;
  };

  it('follows its first ancestor with a source path through copies of copies, out and back in (Codex round 63)', async () => {
    const { recomputeSelection } = require('../../src/services/externalSelection');
    await db('events').where({ id: event.id }).update({ source_mode: 'reference', external_path: 'shoot', selection_path: 'picked' });
    await db('photos').where({ id: secondId }).update({ external_relpath: 'shoot/picked/toast.jpg' });
    const hidden = async (id) => [true, 1].includes((await db('photos').where({ id }).first()).selection_hidden);
    let chain = [];
    try {
      const copy = await processedCopyOf(secondId, 0.3);
      const copyOfCopy = await processedCopyOf(copy.id, 0.5);
      const third = await processedCopyOf(copyOfCopy.id, 0.7);
      chain = [copy.id, copyOfCopy.id, third.id];
      await recomputeSelection(event.id);
      for (const id of [secondId, ...chain]) expect([id, await hidden(id)]).toEqual([id, false]);
      // Moved out of the selection: every generation goes out with it.
      await db('photos').where({ id: secondId }).update({ external_relpath: 'shoot/all/toast.jpg' });
      await recomputeSelection(event.id);
      for (const id of [secondId, ...chain]) expect([id, await hidden(id)]).toEqual([id, true]);
      // And back in: every generation comes back.
      await db('photos').where({ id: secondId }).update({ external_relpath: 'shoot/picked/toast.jpg' });
      await recomputeSelection(event.id);
      for (const id of [secondId, ...chain]) expect([id, await hidden(id)]).toEqual([id, false]);
    } finally {
      if (chain.length) await db('photos').whereIn('id', chain).del();
      await db('events').where({ id: event.id }).update({ source_mode: 'managed', external_path: null, selection_path: null });
      await db('photos').where({ id: secondId }).update({ external_relpath: null, selection_hidden: false });
    }
  });

  it('carries a named guest\'s link through a copy of a copy, so erasing the guest clears every generation (Codex round 63)', async () => {
    const { clearGuestCredits } = require('../../src/services/photoCredit');
    const guestId = unwrap(await db('gallery_guests').insert({ event_id: event.id, name: 'Cleo', identifier: `g-${Date.now()}-c`, created_at: new Date().toISOString() }).returning('id'));
    await db('photos').where({ id: secondId }).update({ uploader_guest_id: guestId, credit_name: 'Cleo', credit_source: 'guest', credit_visible_to_guests: true });
    let chain = [];
    try {
      const copy = await processedCopyOf(secondId, 0.3);
      const copyOfCopy = await processedCopyOf(copy.id, 0.5);
      chain = [copy.id, copyOfCopy.id];
      expect(await db('photos').where({ id: copyOfCopy.id }).first()).toMatchObject({ uploader_guest_id: guestId, credit_name: 'Cleo' });
      await clearGuestCredits([guestId]);
      for (const id of [secondId, ...chain]) {
        expect(await db('photos').where({ id }).first()).toMatchObject({ uploader_guest_id: null, credit_name: null, credit_source: null });
      }
    } finally {
      if (chain.length) await db('photos').whereIn('id', chain).del();
      await db('photos').where({ id: secondId }).update({ uploader_guest_id: null, credit_name: null, credit_source: null, credit_visible_to_guests: false });
    }
  });
});
