/**
 * The studio's presets and filters after the review of PR 2697 (issue 2619).
 * Pins:
 *  - applying and creating take photos.edit; renaming, deleting, replacing a
 *    filter's LUT and its default strength take its creator or settings.edit;
 *    hiding a built-in takes settings.edit; the listings say what each
 *    admin may change (`can_manage`)
 *  - a filter's usage counts only photos of galleries the admin may open
 *  - renaming a preset or a filter is in the activity log
 *  - the preset and filter caps hold under parallel requests
 *  - LUT rows nothing refers to are collected once past their grace, never
 *    one a save has just named (the save marks it used first), never one a
 *    filter, a preset or a photo (trashed too, saved or applied) names; the
 *    install's LUT bytes are capped
 */
const path = require('path');
const fs = require('fs');
const os = require('os');

process.env.NODE_ENV = 'test';
process.env.TEST_DATABASE_PATH = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'picpeak-editor-studio-')), 'db.sqlite');
process.env.JWT_SECRET = process.env.JWT_SECRET || 'editor-studio-test-secret';
process.env.STORAGE_PATH = fs.mkdtempSync(path.join(os.tmpdir(), 'picpeak-editor-studio-storage-'));

const request = require('supertest');
const { bootCrmDb, seedMinimal, assignAdminRole, mintAdminToken, buildRouteApp, setFeatureFlags } = require('../integration/helpers/crmDb');
const svc = require('../../src/services/userManagementService');
const { clearPermissionCache } = require('../../src/middleware/permissions');
const { invalidateFeatureFlagCache } = require('../../src/middleware/requireFeatureFlag');
const math = require('../../src/utils/photoEditMath');

jest.setTimeout(120000);

let db; let cleanup; let filterApp; let presetApp;
let superToken; let ownerToken; let otherToken; let superId; let ownerId; let superEvent; let ownerEvent;
const FILTERS = '/api/admin/photo-edit-filters';
const PRESETS = '/api/admin/photo-edit-presets';
const unwrap = (rows) => (typeof rows[0] === 'object' && rows[0] !== null ? rows[0].id : rows[0]);
const auth = (req, tok) => req.set('Authorization', `Bearer ${tok}`);
const cube = (size, fn) => [
  `LUT_3D_SIZE ${size}`,
  ...Array.from({ length: size ** 3 }, (_, i) => {
    const r = i % size; const g = Math.floor(i / size) % size; const b = Math.floor(i / size / size);
    return fn(r / (size - 1), g / (size - 1), b / (size - 1)).map((v) => v.toFixed(6)).join(' ');
  }),
].join('\n');
let shade = 0;
// A LUT of its own each call.
const freshCube = () => { shade += 1; return cube(2, (r, g, b) => [r * 0.9 + shade / 1e4, g, b * 0.8]); };

async function editor(name) {
  const role = await svc.createRole({ name: `studio_${name}`, permissions: ['photos.view', 'photos.edit', 'events.view'] }, superId);
  const id = unwrap(await db('admin_users').insert({
    username: name, email: `${name}@example.com`, password_hash: 'x', role_id: role.id, must_change_password: false, created_at: new Date().toISOString(),
  }).returning('id'));
  return { id, token: mintAdminToken(id) };
}
async function eventOf(adminId, slug) {
  return unwrap(await db('events').insert({
    slug, event_type: 'wedding', event_name: slug, event_date: '2026-08-01', host_email: 'h@example.com', admin_email: 'a@example.com',
    password_hash: 'x', share_token: `tok-${slug}`, share_link: `/gallery/${slug}/tok`, created_by: adminId,
    expires_at: new Date(Date.now() + 7 * 864e5).toISOString(), is_active: 1, is_archived: 0, is_draft: 0, created_at: new Date().toISOString(),
  }).returning('id'));
}
const photoIn = async (eventId, over = {}) => unwrap(await db('photos').insert({
  event_id: eventId, filename: `p${Math.random().toString(36).slice(2)}.jpg`, path: 'x/p.jpg', type: 'individual', media_type: 'image',
  mime_type: 'image/jpeg', size_bytes: 1, processing_status: 'complete', uploaded_at: new Date().toISOString(), width: 10, height: 10, ...over,
}).returning('id'));
const withFilter = (filter) => math.canonicalJson(math.validateEditParams({ filter: { id: filter.id, lut: filter.lut, amount: 80 } }).params);

beforeAll(async () => {
  ({ db, cleanup } = await bootCrmDb());
  ({ adminId: superId } = await seedMinimal(db));
  await assignAdminRole(db, superId, 'super_admin');
  superToken = mintAdminToken(superId);
  ({ id: ownerId, token: ownerToken } = await editor('owner'));
  ({ token: otherToken } = await editor('other'));
  clearPermissionCache();
  await setFeatureFlags(db, { photoEditor: true });
  invalidateFeatureFlagCache();
  superEvent = await eventOf(superId, 'super-gallery');
  ownerEvent = await eventOf(ownerId, 'owner-gallery');
  filterApp = buildRouteApp(FILTERS, require('../../src/routes/adminPhotoEditFilters'));
  presetApp = buildRouteApp(PRESETS, require('../../src/routes/adminPhotoEditPresets'));
});

afterAll(async () => {
  await require('../../src/services/isolatedSharp').shutdown();
  if (cleanup) await cleanup();
});

describe('who manages the studio\'s presets and filters', () => {
  it('lets anyone with photos.edit apply and create; the creator or settings.edit change and delete', async () => {
    const preset = (await auth(request(presetApp).post(PRESETS).send({ name: 'Owner\'s', params: { contrast: 10 } }), ownerToken).expect(201)).body;
    const filter = (await auth(request(filterApp).post(`${FILTERS}/import`).send({ cube: freshCube(), name: 'Owner\'s look' }), ownerToken).expect(201)).body;
    const listed = async (tok) => ({
      preset: (await auth(request(presetApp).get(PRESETS), tok).expect(200)).body.presets.find((p) => p.id === preset.id),
      filter: (await auth(request(filterApp).get(FILTERS), tok).expect(200)).body.filters.find((f) => f.id === filter.id),
    });
    expect(await listed(otherToken)).toMatchObject({ preset: { can_manage: false }, filter: { can_manage: false } });
    expect(await listed(ownerToken)).toMatchObject({ preset: { can_manage: true }, filter: { can_manage: true } });
    expect(await listed(superToken)).toMatchObject({ preset: { can_manage: true }, filter: { can_manage: true } });
    // Built-ins: nobody renames them, settings.edit hides them.
    expect((await listed(otherToken)).filter).toBeTruthy();
    const builtin = (await auth(request(filterApp).get(FILTERS), otherToken)).body.filters.find((f) => f.builtin);
    expect(builtin.can_manage).toBe(false);

    // Another editor may not touch them.
    expect((await auth(request(presetApp).put(`${PRESETS}/${preset.id}`).send({ name: 'Mine now' }), otherToken)).status).toBe(403);
    expect((await auth(request(presetApp).delete(`${PRESETS}/${preset.id}`), otherToken)).status).toBe(403);
    expect((await auth(request(filterApp).put(`${FILTERS}/${filter.id}`).send({ name: 'Mine now' }), otherToken)).status).toBe(403);
    expect((await auth(request(filterApp).put(`${FILTERS}/${filter.id}`).send({ default_amount: 40 }), otherToken)).status).toBe(403);
    expect((await auth(request(filterApp).put(`${FILTERS}/${filter.id}/lut`).send({ cube: freshCube() }), otherToken)).status).toBe(403);
    expect((await auth(request(filterApp).delete(`${FILTERS}/${filter.id}`), otherToken)).status).toBe(403);
    expect((await auth(request(presetApp).put(`${PRESETS}/settings`).send({ hidden_filters: [builtin.id] }), otherToken)).status).toBe(403);
    // But apply them, and make their own.
    expect((await auth(request(filterApp).get(`${FILTERS}/luts/${filter.lut}`), otherToken)).status).toBe(200);
    expect((await auth(request(presetApp).post(PRESETS).send({ name: 'Other\'s', params: {} }), otherToken)).status).toBe(201);

    // The creator may; so may settings.edit.
    await auth(request(presetApp).put(`${PRESETS}/${preset.id}`).send({ name: 'Renamed' }), ownerToken).expect(200);
    await auth(request(filterApp).put(`${FILTERS}/${filter.id}`).send({ name: 'Renamed look' }), ownerToken).expect(200);
    await auth(request(filterApp).put(`${FILTERS}/${filter.id}/lut`).send({ cube: freshCube() }), superToken).expect(200);
    await auth(request(presetApp).delete(`${PRESETS}/${preset.id}`), superToken).expect(204);
    await auth(request(filterApp).delete(`${FILTERS}/${filter.id}`), ownerToken).expect(204);
  });
});

describe('a filter\'s usage', () => {
  it('counts only photos of galleries the admin may open', async () => {
    const filter = (await auth(request(filterApp).post(`${FILTERS}/import`).send({ cube: freshCube(), name: 'Counted' }), superToken).expect(201)).body;
    await photoIn(superEvent, { edit_params: withFilter(filter), edit_rev: 1 });
    await photoIn(ownerEvent, { edit_params: withFilter(filter), edit_rev: 1 });
    expect((await auth(request(filterApp).get(`${FILTERS}/${filter.id}/usage`), superToken).expect(200)).body).toMatchObject({ photos: 2 });
    expect((await auth(request(filterApp).get(`${FILTERS}/${filter.id}/usage`), ownerToken).expect(200)).body).toMatchObject({ photos: 1 });
    expect((await auth(request(filterApp).get(`${FILTERS}/${filter.id}/usage`), otherToken).expect(200)).body).toMatchObject({ photos: 0 });
  });
});

describe('the activity log', () => {
  it('records a preset and a filter renamed, as their creation and deletion are', async () => {
    const preset = (await auth(request(presetApp).post(PRESETS).send({ name: 'Logged', params: {} }), superToken).expect(201)).body;
    await auth(request(presetApp).put(`${PRESETS}/${preset.id}`).send({ name: 'Logged again' }), superToken).expect(200);
    const presetLog = await db('activity_logs').where({ activity_type: 'photo_edit_preset_updated' }).orderBy('id', 'desc').first();
    expect(JSON.parse(presetLog.metadata)).toEqual({ preset_id: preset.id, changed: ['name'] });
    const filter = (await auth(request(filterApp).post(`${FILTERS}/import`).send({ cube: freshCube(), name: 'Logged look' }), superToken).expect(201)).body;
    await auth(request(filterApp).put(`${FILTERS}/${filter.id}`).send({ name: 'Logged look 2', default_amount: 60 }), superToken).expect(200);
    const filterLog = await db('activity_logs').where({ activity_type: 'photo_edit_filter_updated' }).orderBy('id', 'desc').first();
    expect(JSON.parse(filterLog.metadata)).toEqual({ filter_id: filter.id, changed: ['name', 'default_amount'] });
  });
});

describe('the caps', () => {
  it('hold for presets and filters when requests come at once', async () => {
    const presets = Number((await db('photo_edit_presets').count('id as n').first()).n);
    const now = new Date().toISOString();
    for (let i = presets; i < 199; i++) await db('photo_edit_presets').insert({ name: `p${i}`, params: '{"v":1}', created_at: now, updated_at: now });
    const presetAnswers = await Promise.all(Array.from({ length: 6 }, (_, i) => auth(request(presetApp).post(PRESETS).send({ name: `race ${i}`, params: {} }), superToken)));
    expect(presetAnswers.filter((r) => r.status === 201)).toHaveLength(1);
    expect(presetAnswers.filter((r) => r.status === 409)).toHaveLength(5);
    expect(Number((await db('photo_edit_presets').count('id as n').first()).n)).toBe(200);

    const lut = (await db('photo_edit_luts').first('hash')).hash;
    const filters = Number((await db('photo_edit_filters').count('id as n').first()).n);
    for (let i = filters; i < 199; i++) await db('photo_edit_filters').insert({ name: `f${i}`, lut_hash: lut, default_amount: 100, source: 'cube', created_at: now, updated_at: now });
    const filterAnswers = await Promise.all(Array.from({ length: 6 }, (_, i) => auth(request(filterApp).post(`${FILTERS}/import`).send({ cube: freshCube(), name: `race ${i}` }), superToken)));
    expect(filterAnswers.filter((r) => r.status === 201)).toHaveLength(1);
    expect(Number((await db('photo_edit_filters').count('id as n').first()).n)).toBe(200);
    await db('photo_edit_presets').where('name', 'like', 'p%').orWhere('name', 'like', 'race%').del();
    await db('photo_edit_filters').where('name', 'like', 'f%').orWhere('name', 'like', 'race%').del();
  });
});

describe('collecting LUTs nothing refers to', () => {
  const filters = require('../../src/services/photoEditFilters');
  const DAY = 24 * 3600 * 1000;
  const lutRow = async (label) => {
    const parsed = filters.parseCube(freshCube());
    const hash = await filters.storeLut(parsed.size, parsed.values);
    return { hash, label };
  };
  const exists = async (hash) => Boolean(await db('photo_edit_luts').where({ hash }).first('hash'));
  const age = (hash, ms) => db('photo_edit_luts').where({ hash }).update({ created_at: new Date(Date.now() - ms).toISOString(), used_at: null });
  const edit = (hash) => math.canonicalJson(math.validateEditParams({ filter: { id: 'u1', lut: hash, amount: 50 } }).params);

  it('takes old unreferenced rows, and keeps young ones and every row something names', async () => {
    const old = await lutRow('old');
    const young = await lutRow('young');
    const byFilter = await lutRow('filter');
    const byPreset = await lutRow('preset');
    const bySaved = await lutRow('saved');
    const byApplied = await lutRow('applied');
    const byTrashed = await lutRow('trashed');
    for (const { hash } of [old, byFilter, byPreset, bySaved, byApplied, byTrashed]) await age(hash, 3 * DAY);
    const now = new Date().toISOString();
    await db('photo_edit_filters').insert({ name: 'keeps', lut_hash: byFilter.hash, default_amount: 100, source: 'cube', created_at: now, updated_at: now });
    await db('photo_edit_presets').insert({ name: 'keeps', params: edit(byPreset.hash), created_at: now, updated_at: now });
    await photoIn(superEvent, { edit_params: edit(bySaved.hash), edit_rev: 1 });
    await photoIn(superEvent, { edit_applied_params: edit(byApplied.hash), edit_rev: 1, edit_applied_rev: 1 });
    await photoIn(superEvent, { edit_params: edit(byTrashed.hash), edit_rev: 1, deleted_at: now });
    const removed = await filters.collectLuts();
    expect(removed).toContain(old.hash);
    expect(await exists(old.hash)).toBe(false);
    for (const { hash, label } of [young, byFilter, byPreset, bySaved, byApplied, byTrashed]) expect([label, await exists(hash)]).toEqual([label, true]);
  });

  it('never takes a row a save has just named, even an old one (the save marks it first)', async () => {
    const named = await lutRow('named');
    await age(named.hash, 3 * DAY);
    const params = math.validateEditParams({ filter: { id: 'u1', lut: named.hash, amount: 50 } }).params;
    // The save checks its LUT (and marks it) ...
    expect(await filters.filterRefusal(params)).toBeNull();
    // ... another replica sweeps before the save writes ...
    await filters.collectLuts();
    // ... and the save writes an edit whose LUT is there.
    await photoIn(superEvent, { edit_params: math.canonicalJson(params), edit_rev: 1 });
    expect(await exists(named.hash)).toBe(true);
  });

  it('runs on replace and delete, taking the replaced LUT once it is past its grace', async () => {
    const filter = (await auth(request(filterApp).post(`${FILTERS}/import`).send({ cube: freshCube(), name: 'Replaced' }), superToken).expect(201)).body;
    await age(filter.lut, 3 * DAY);
    await auth(request(filterApp).put(`${FILTERS}/${filter.id}/lut`).send({ cube: freshCube() }), superToken).expect(200);
    // The replace collected it: nothing names it, and it was past its grace.
    expect(await exists(filter.lut)).toBe(false);
    const gone = (await auth(request(filterApp).post(`${FILTERS}/import`).send({ cube: freshCube(), name: 'Deleted' }), superToken).expect(201)).body;
    await age(gone.lut, 3 * DAY);
    await auth(request(filterApp).delete(`${FILTERS}/${gone.id}`), superToken).expect(204);
    expect(await exists(gone.lut)).toBe(false);
  });

  it('caps the LUT bytes of the install, after collecting what it can', async () => {
    const used = Number((await db('photo_edit_luts').sum({ n: db.raw('length(data)') }).first()).n);
    process.env.PHOTO_EDIT_LUT_MAX_BYTES = String(used + 10);
    try {
      const res = await auth(request(filterApp).post(`${FILTERS}/import`).send({ cube: cube(9, (r, g, b) => [r, g * 0.9, b]), name: 'Too much' }), superToken);
      expect(res.status).toBe(409);
      expect(res.body.error).toMatch(/LUT/);
    } finally {
      delete process.env.PHOTO_EDIT_LUT_MAX_BYTES;
    }
  });
});

describe('the edit pass', () => {
  it('collects unused LUTs now and then', async () => {
    const filters = require('../../src/services/photoEditFilters');
    const parsed = filters.parseCube(freshCube());
    const hash = await filters.storeLut(parsed.size, parsed.values);
    await db('photo_edit_luts').where({ hash }).update({ created_at: new Date(Date.now() - 3 * 864e5).toISOString(), used_at: null });
    await require('../../src/services/photoEdits').runPass({ active: () => true, sleep: async () => {} });
    expect(await db('photo_edit_luts').where({ hash }).first()).toBeUndefined();
  });
});

describe('a LUT handed out again (Codex round 61)', () => {
  const filters = require('../../src/services/photoEditFilters');
  const old = (hash) => db('photo_edit_luts').where({ hash }).update({ created_at: new Date(Date.now() - 3 * 864e5).toISOString(), used_at: null });
  it('is marked used when a replace, an import or a baked look finds it stored already', async () => {
    const parsed = filters.parseCube(freshCube());
    const hash = await filters.storeLut(parsed.size, parsed.values);
    await old(hash);
    // Handed out again (the LUT a filter is about to name): a clean-up meanwhile keeps it.
    expect(await filters.storeLut(parsed.size, parsed.values)).toBe(hash);
    await filters.collectLuts();
    expect(await db('photo_edit_luts').where({ hash }).first('hash')).toEqual({ hash });
  });

  it('is marked used when an archive restore finds it stored already', async () => {
    const parsed = filters.parseCube(freshCube());
    const hash = await filters.storeLut(parsed.size, parsed.values);
    const row = await db('photo_edit_luts').where({ hash }).first('hash', 'size', 'data');
    await old(hash);
    await filters.restoreLutRows([row]);
    await filters.collectLuts();
    expect(await db('photo_edit_luts').where({ hash }).first('hash')).toEqual({ hash });
  });
});

describe('the LUT byte cap under load (challenge of round 68)', () => {
  const filters = require('../../src/services/photoEditFilters');
  const lutOf = (seed) => filters.parseCube(cube(9, (r, g, b) => [r * 0.9 + seed / 1e4, g * 0.95, b]));

  it('lets one of two replacements at once in when only one fits', async () => {
    const a = (await auth(request(filterApp).post(`${FILTERS}/import`).send({ cube: freshCube(), name: 'Race A' }), superToken).expect(201)).body;
    const b = (await auth(request(filterApp).post(`${FILTERS}/import`).send({ cube: freshCube(), name: 'Race B' }), superToken).expect(201)).body;
    const one = Buffer.from(require('../../src/utils/photoEditLooks').encodeLut(lutOf(1).values).data).length;
    const used = Number((await db('photo_edit_luts').sum({ n: db.raw('length(data)') }).first()).n);
    process.env.PHOTO_EDIT_LUT_MAX_BYTES = String(used + one + Math.floor(one / 2));
    try {
      const results = await Promise.allSettled([filters.replaceLut(a.id, lutOf(11)), filters.replaceLut(b.id, lutOf(12))]);
      expect(results.map((r) => r.status).sort()).toEqual(['fulfilled', 'rejected']);
      expect(results.find((r) => r.status === 'rejected').reason).toMatchObject({ status: 409 });
      const total = Number((await db('photo_edit_luts').sum({ n: db.raw('length(data)') }).first()).n);
      expect(total).toBeLessThanOrEqual(Number(process.env.PHOTO_EDIT_LUT_MAX_BYTES));
    } finally {
      delete process.env.PHOTO_EDIT_LUT_MAX_BYTES;
    }
  });

  it('lets an archive restore go over the cap, says so, and refuses new LUTs until it is under again', async () => {
    const { encodeLut } = require('../../src/utils/photoEditLooks');
    const lut = encodeLut(lutOf(21).values);
    const row = { hash: lut.hash, size: 9, data: lut.data };
    const used = Number((await db('photo_edit_luts').sum({ n: db.raw('length(data)') }).first()).n);
    process.env.PHOTO_EDIT_LUT_MAX_BYTES = String(used + 10);
    try {
      const restored = await filters.restoreLutRows([row]);
      // Never loses a look: written, and the overrun reported.
      expect(restored).toMatchObject({ written: 1, over_cap: { bytes: used + lut.data.length, cap: used + 10 } });
      expect(await db('photo_edit_luts').where({ hash: lut.hash }).first('hash')).toEqual({ hash: lut.hash });
      await expect(filters.storeLut(9, lutOf(22).values)).rejects.toMatchObject({ status: 409 });
      // Under the cap again, a new one is taken.
      process.env.PHOTO_EDIT_LUT_MAX_BYTES = String(used + lut.data.length + 4 * lut.data.length);
      await expect(filters.storeLut(9, lutOf(22).values)).resolves.toMatch(/^[0-9a-f]{64}$/);
    } finally {
      delete process.env.PHOTO_EDIT_LUT_MAX_BYTES;
    }
  });
});
