/**
 * The photo editor's filters (issue 2619): film looks as 3D LUTs.
 *
 * Real routes, real sharp, SQLite. Pins:
 *  - the built-in looks are listed, and the checked-in data is what the
 *    generator makes from the looks (they cannot drift apart)
 *  - a .cube file is checked strictly: 3D only, size 2..65, exact line
 *    count, finite values in range, a size cap; DOMAIN_MIN/MAX resampled;
 *    named from TITLE; exported again as the same LUT
 *  - a look baked from the sliders is what the sliders do
 *  - an edit names its LUT by hash: saving one the studio lacks is refused,
 *    a built-in's LUT is stored on first use, and a photo keeps its look when
 *    its filter is given another LUT or deleted; a LUT nothing names goes
 *  - the render applies the filter (the guest photo is filtered)
 *  - flag off and without photos.edit: closed
 */

const path = require('path');
const fs = require('fs');
const os = require('os');

process.env.NODE_ENV = 'test';
process.env.TEST_DATABASE_PATH = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'picpeak-editor-filters-')), 'db.sqlite');
process.env.JWT_SECRET = process.env.JWT_SECRET || 'editor-filters-test-secret';
process.env.STORAGE_PATH = fs.mkdtempSync(path.join(os.tmpdir(), 'picpeak-editor-filters-storage-'));

const request = require('supertest');
const sharp = require('sharp');
const { bootCrmDb, seedMinimal, assignAdminRole, mintAdminToken, buildRouteApp, setFeatureFlags } = require('../integration/helpers/crmDb');
const svc = require('../../src/services/userManagementService');
const { clearPermissionCache } = require('../../src/middleware/permissions');
const { invalidateFeatureFlagCache } = require('../../src/middleware/requireFeatureFlag');
const math = require('../../src/utils/photoEditMath');

jest.setTimeout(120000);

let db; let cleanup; let app; let editorApp; let token; let readerToken; let event; let photoId;
const BASE = '/api/admin/photo-edit-filters';
const unwrap = (rows) => (typeof rows[0] === 'object' && rows[0] !== null ? rows[0].id : rows[0]);
const auth = (req, tok = token) => req.set('Authorization', `Bearer ${tok}`);
const applyEdits = () => require('../../src/services/photoEdits').runPass({ active: () => true, sleep: async () => {} });

/** A .cube text of `size` from a function of (r, g, b) in 0..1. */
const cube = (size, fn, head = []) => [
  ...head, `LUT_3D_SIZE ${size}`,
  ...Array.from({ length: size ** 3 }, (_, i) => {
    const r = i % size; const g = Math.floor(i / size) % size; const b = Math.floor(i / size / size);
    return fn(r / (size - 1), g / (size - 1), b / (size - 1)).map((v) => v.toFixed(6)).join(' ');
  }),
].join('\n');
const warmer = (r, g, b) => [Math.min(1, r * 0.9 + 0.1), g * 0.95, b * 0.8];

beforeAll(async () => {
  ({ db, cleanup } = await bootCrmDb());
  const { adminId } = await seedMinimal(db);
  await assignAdminRole(db, adminId, 'super_admin');
  token = mintAdminToken(adminId);
  const reader = await svc.createRole({ name: 'filter_reader', permissions: ['photos.view'] }, adminId);
  readerToken = mintAdminToken(unwrap(await db('admin_users').insert({
    username: 'reader', email: 'reader@example.com', password_hash: 'x', role_id: reader.id, must_change_password: false, created_at: new Date().toISOString(),
  }).returning('id')));
  clearPermissionCache();
  await setFeatureFlags(db, { photoEditor: true });
  invalidateFeatureFlagCache();

  const eventId = unwrap(await db('events').insert({
    slug: 'filters', event_type: 'wedding', event_name: 'Filters', event_date: '2026-08-01',
    host_email: 'h@example.com', admin_email: 'a@example.com', password_hash: 'x',
    share_token: 'tok-filters', share_link: '/gallery/filters/tok-filters', created_by: adminId,
    expires_at: new Date(Date.now() + 7 * 864e5).toISOString(), is_active: 1, is_archived: 0, is_draft: 0, allow_downloads: 1,
    created_at: new Date().toISOString(),
  }).returning('id'));
  event = await db('events').where({ id: eventId }).first();
  const dir = path.join(process.env.STORAGE_PATH, 'events/active/filters');
  fs.mkdirSync(dir, { recursive: true });
  const bytes = await sharp({ create: { width: 320, height: 200, channels: 3, background: { r: 120, g: 120, b: 120 } } }).jpeg({ quality: 95 }).toBuffer();
  fs.writeFileSync(path.join(dir, 'grey.jpg'), bytes);
  photoId = unwrap(await db('photos').insert({
    event_id: eventId, filename: 'grey.jpg', original_filename: 'grey.jpg', path: 'filters/grey.jpg', type: 'individual',
    size_bytes: bytes.length, processing_status: 'complete', uploaded_at: new Date().toISOString(), width: 320, height: 200,
    media_type: 'image', mime_type: 'image/jpeg',
  }).returning('id'));

  app = buildRouteApp(BASE, require('../../src/routes/adminPhotoEditFilters'));
  editorApp = buildRouteApp('/api/admin/photos', require('../../src/routes/adminPhotoEditor'));
});

afterAll(async () => {
  await require('../../src/services/downloadZipService').stop?.();
  await require('../../src/services/isolatedSharp').shutdown();
  if (cleanup) await cleanup();
});

describe('built-in filters', () => {
  it('are listed in their order, our own looks, and the checked-in data is the generator\'s', async () => {
    const res = await auth(request(app).get(BASE)).expect(200);
    const builtins = res.body.filters.filter((filter) => filter.builtin);
    expect(builtins.map((filter) => filter.id)).toEqual(require('../../src/utils/photoEditLooks').LOOKS.map((look) => look.id));
    expect(builtins[0]).toMatchObject({ id: 'neutral', name: 'Neutral', hidden: false, size: 17, default_amount: 100 });
    const generated = require('../../src/utils/photoEditLooks').buildBuiltins();
    expect(require('../../src/constants/photoEditFilters.json').filters).toEqual(generated);
  });

  it('a hidden one is marked, and comes back', async () => {
    const settings = buildRouteApp('/api/admin/photo-edit-presets', require('../../src/routes/adminPhotoEditPresets'));
    await auth(request(settings).put('/api/admin/photo-edit-presets/settings').send({ hidden_filters: ['cool-fade'] })).expect(200);
    expect((await auth(request(app).get(BASE))).body.filters.find((f) => f.id === 'cool-fade').hidden).toBe(true);
    expect((await auth(request(settings).put('/api/admin/photo-edit-presets/settings').send({ hidden_filters: ['u1'] }))).status).toBe(400);
    await auth(request(settings).put('/api/admin/photo-edit-presets/settings').send({ hidden_filters: [] })).expect(200);
    expect((await auth(request(app).get(BASE))).body.filters.find((f) => f.id === 'cool-fade').hidden).toBe(false);
  });

  it('cannot be renamed, given another LUT or deleted', async () => {
    expect((await auth(request(app).put(`${BASE}/warm-film`).send({ name: 'Mine' }))).status).toBe(400);
    expect((await auth(request(app).delete(`${BASE}/warm-film`))).status).toBe(400);
    expect((await auth(request(app).put(`${BASE}/warm-film/lut`).send({ cube: cube(2, warmer) }))).status).toBe(400);
  });

  it('hands out a LUT by its hash, cacheable for good', async () => {
    const warm = (await auth(request(app).get(BASE))).body.filters.find((f) => f.id === 'warm-film');
    const res = await auth(request(app).get(`${BASE}/luts/${warm.lut}`)).expect(200);
    expect(res.headers['cache-control']).toContain('immutable');
    expect(res.body).toMatchObject({ hash: warm.lut, size: 17 });
    expect(Buffer.from(res.body.data, 'base64').length).toBe(17 ** 3 * 3 * 2);
    expect((await auth(request(app).get(`${BASE}/luts/${'0'.repeat(64)}`))).status).toBe(404);
    expect((await auth(request(app).get(`${BASE}/luts/nothex`))).status).toBe(404);
  });
});

describe('importing a .cube file', () => {
  it('takes a 3D LUT, named from its TITLE, and gives the same LUT back as .cube', async () => {
    const res = await auth(request(app).post(`${BASE}/import`).send({ cube: cube(5, warmer, ['# a comment', 'TITLE "Warm \u0007day"']) })).expect(201);
    expect(res.body).toMatchObject({ name: 'Warm day', builtin: false, size: 5, source: 'cube', default_amount: 100 });
    expect(res.body.id).toMatch(/^u\d+$/);
    const out = await auth(request(app).get(`${BASE}/${res.body.id}/cube`)).expect(200);
    expect(out.headers['content-disposition']).toContain('Warm-day.cube');
    const again = await auth(request(app).post(`${BASE}/import`).send({ cube: out.text, name: 'Copy' })).expect(201);
    // Values are stored in 16 bits: the round trip is the very same LUT.
    expect(again.body.lut).toBe(res.body.lut);
  });

  it.each([
    ['a 1D LUT', 'LUT_1D_SIZE 4\n0 0 0\n0.3 0.3 0.3\n0.6 0.6 0.6\n1 1 1', /1D/],
    ['no size', '0 0 0\n1 1 1', /before LUT_3D_SIZE/],
    ['a size of 1', cube(1, warmer), /2 to 65/],
    ['a size of 66', 'LUT_3D_SIZE 66', /2 to 65/],
    ['too few lines', cube(3, warmer).split('\n').slice(0, 20).join('\n'), /needs 27/],
    ['a value that is no number', cube(2, warmer).replace(/\n[^\n]+$/, '\n0.1 NaN 0.3'), /not a number/],
    ['a value out of range', cube(2, warmer).replace(/\n[^\n]+$/, '\n0.1 7 0.3'), /out of range/],
    ['two numbers on a line', cube(2, warmer).replace(/\n[^\n]+$/, '\n0.1 0.3'), /needs 3/],
    ['an unknown keyword', `SOMETHING 1\n${cube(2, warmer)}`, /Unknown keyword/],
    ['an empty file', '', /empty/],
  ])('refuses %s', async (_name, text, message) => {
    const res = await auth(request(app).post(`${BASE}/import`).send({ cube: text, name: 'Bad' }));
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(message);
  });

  it('refuses a file over the size cap, and a file without TITLE or name', async () => {
    // Checked before parsing (the admin API takes JSON bodies far larger than the test app's parser).
    const huge = `LUT_3D_SIZE 2\n${'0 0 0\n'.repeat(math.LIMITS.lut.cubeBytes / 6 + 10)}`;
    expect(require('../../src/services/photoEditFilters').parseCube(huge).error).toMatch(/at most 8 MB/);
    expect((await auth(request(app).post(`${BASE}/import`).send({ cube: cube(2, warmer) }))).body.error).toMatch(/needs a name/);
  });

  it('resamples a LUT made for another domain onto 0..1', async () => {
    // An identity on 0..2: at our 0..1 it halves every value.
    const text = cube(3, (r, g, b) => [r * 2, g * 2, b * 2].map((v) => v / 2), ['DOMAIN_MIN 0 0 0', 'DOMAIN_MAX 2 2 2']);
    const res = await auth(request(app).post(`${BASE}/import`).send({ cube: text, name: 'Wide' })).expect(201);
    const lut = await require('../../src/services/photoEditFilters').lutForHash(res.body.lut);
    expect(math.applyLut(lut, 1, [1, 0.5, 0])).toEqual([expect.closeTo(0.5, 4), expect.closeTo(0.25, 4), expect.closeTo(0, 4)]);
  });
});

describe('a look saved from the sliders', () => {
  it('is what the sliders do to a JPEG, without geometry or detail', async () => {
    const params = { exposure: 1, saturation: -100, rotate: 90, clarity: 80 };
    const res = await auth(request(app).post(BASE).send({ name: 'Bright grey', params })).expect(201);
    expect(res.body).toMatchObject({ name: 'Bright grey', source: 'look', size: 33 });
    const lut = await require('../../src/services/photoEditFilters').lutForHash(res.body.lut);
    const expected = math.referencePixel([0.4, 0.2, 0.1], math.validateEditParams({ exposure: 1, saturation: -100 }).params);
    const got = math.applyLut(lut, 1, [0.4, 0.2, 0.1]);
    got.forEach((v, c) => expect(Math.abs(v - expected[c])).toBeLessThan(0.01));
    expect((await auth(request(app).post(BASE).send({ name: '', params }))).status).toBe(400);
    expect((await auth(request(app).post(BASE).send({ name: 'Bad', params: { exposure: 9 } }))).status).toBe(400);
  });
});

describe('filters in edits', () => {
  const save = (params) => auth(request(editorApp).put(`/api/admin/photos/${event.id}/photos/${photoId}/edit`).send({ params }));

  it('refuses a filter whose LUT the studio does not have; stores a built-in\'s LUT on first use', async () => {
    expect((await save({ filter: { id: 'u99', lut: 'a'.repeat(64), amount: 50 } })).status).toBe(400);
    const vivid = require('../../src/constants/photoEditFilters.json').filters.find((f) => f.id === 'vivid-landscape');
    await db('photo_edit_luts').where({ hash: vivid.hash }).del();
    await save({ filter: { id: 'vivid-landscape', lut: vivid.hash, amount: 60 } }).expect(200);
    expect(await db('photo_edit_luts').where({ hash: vivid.hash }).first('size')).toEqual({ size: 17 });
  });

  it('is in the render guests get: the grey photo comes out tinted by the LUT', async () => {
    const red = await auth(request(app).post(`${BASE}/import`).send({ cube: cube(2, (r, g, b) => [Math.min(1, r + 0.3), g * 0.7, b * 0.7]), name: 'Red' })).expect(201);
    await save({ filter: { id: red.body.id, lut: red.body.lut, amount: 100 } }).expect(200);
    await applyEdits();
    const photo = await db('photos').where({ id: photoId }).first();
    expect(Number(photo.edit_applied_rev)).toBe(Number(photo.edit_rev));
    const rendered = fs.readFileSync(path.join(process.env.STORAGE_PATH, photo.edit_render_path));
    const { data } = await sharp(rendered).raw().toBuffer({ resolveWithObject: true });
    // 120 grey is 0.47 encoded: the 2-point LUT takes red to 0.3 + 0.7 x 0.47 (160), green and blue to 0.7 x 0.47 (84).
    expect(Math.abs(data[0] - 160)).toBeLessThanOrEqual(3);
    expect(Math.abs(data[1] - 84)).toBeLessThanOrEqual(3);
    expect(Math.abs(data[2] - 84)).toBeLessThanOrEqual(3);
  });

  it('keeps its look when the filter gets another LUT or is deleted; a LUT is never deleted', async () => {
    const res = await auth(request(app).post(`${BASE}/import`).send({ cube: cube(3, warmer), name: 'Kept' })).expect(201);
    const first = res.body.lut;
    await save({ filter: { id: res.body.id, lut: first, amount: 80 } }).expect(200);
    const replaced = await auth(request(app).put(`${BASE}/${res.body.id}/lut`).send({ cube: cube(3, (r, g, b) => [r * 0.5, g, b]) })).expect(200);
    expect(replaced.body.lut).not.toBe(first);
    // The photo still names the first LUT, which is still there.
    expect(JSON.parse((await db('photos').where({ id: photoId }).first()).edit_params).filter.lut).toBe(first);
    expect(await db('photo_edit_luts').where({ hash: first }).first('hash')).toBeTruthy();
    expect((await auth(request(app).get(`${BASE}/${res.body.id}/usage`))).body).toEqual({ photos: 0, presets: 0 });
    await auth(request(app).delete(`${BASE}/${res.body.id}`)).expect(204);
    // Both stay: something may still name either (another replica's editor,
    // a gallery archive, an exported preset), and a LUT is a few kilobytes.
    expect(await db('photo_edit_luts').where({ hash: replaced.body.lut }).first('hash')).toBeTruthy();
    expect(await db('photo_edit_luts').where({ hash: first }).first('hash')).toBeTruthy();
    await applyEdits();
    const photo = await db('photos').where({ id: photoId }).first();
    expect(photo.edit_failed_rev).toBeNull();
    expect(Number(photo.edit_applied_rev)).toBe(Number(photo.edit_rev));
  });

  it('takes an edit naming the LUT of a filter deleted meanwhile, and renders it', async () => {
    // An editor opened before the filter was deleted (here, or on another
    // replica) still offers it; nothing names the LUT yet when it goes.
    const res = await auth(request(app).post(`${BASE}/import`).send({ cube: cube(2, (r, g, b) => [r, g * 0.5, b]), name: 'Gone' })).expect(201);
    await auth(request(app).delete(`${BASE}/${res.body.id}`)).expect(204);
    await save({ filter: { id: res.body.id, lut: res.body.lut, amount: 100 } }).expect(200);
    await applyEdits();
    const photo = await db('photos').where({ id: photoId }).first();
    expect(photo.edit_failed_rev).toBeNull();
    expect(Number(photo.edit_applied_rev)).toBe(Number(photo.edit_rev));
  });

  it('checks a saved edit\'s LUT in the database, not in a cache of this process', async () => {
    const filters = require('../../src/services/photoEditFilters');
    const res = await auth(request(app).post(`${BASE}/import`).send({ cube: cube(2, (r, g, b) => [r * 0.9, g, b]), name: 'Cached' })).expect(201);
    expect(await filters.lutForHash(res.body.lut)).toBeTruthy();
    // Gone from the database (an older backup restored), still in this process's cache.
    await db('photo_edit_filters').where({ lut_hash: res.body.lut }).del();
    await db('photo_edit_luts').where({ hash: res.body.lut }).del();
    expect((await save({ filter: { id: res.body.id, lut: res.body.lut, amount: 50 } })).status).toBe(400);
  });

  it('renames and sets the strength a filter starts at', async () => {
    const res = await auth(request(app).post(`${BASE}/import`).send({ cube: cube(2, warmer), name: 'Old' })).expect(201);
    const renamed = await auth(request(app).put(`${BASE}/${res.body.id}`).send({ name: 'New', default_amount: 40 })).expect(200);
    expect(renamed.body).toMatchObject({ name: 'New', default_amount: 40 });
    expect((await auth(request(app).put(`${BASE}/${res.body.id}`).send({ default_amount: 0 }))).status).toBe(400);
    expect((await auth(request(app).put(`${BASE}/u999999`).send({ name: 'X' }))).status).toBe(404);
  });
});

describe('gates', () => {
  it('needs photos.edit, and is closed with the editor', async () => {
    expect((await auth(request(app).get(BASE), readerToken)).status).toBe(403);
    await setFeatureFlags(db, { photoEditor: false });
    invalidateFeatureFlagCache();
    try {
      expect((await auth(request(app).get(BASE))).status).toBe(403);
      expect((await auth(request(app).post(`${BASE}/import`).send({ cube: cube(2, warmer), name: 'X' }))).status).toBe(403);
    } finally {
      await setFeatureFlags(db, { photoEditor: true });
      invalidateFeatureFlagCache();
    }
  });
});
