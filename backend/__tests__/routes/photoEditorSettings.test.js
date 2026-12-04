/**
 * The photo editor's studio settings (issue 2619, Settings, Editor): one set
 * for the install, read by every admin who may edit photos, changed with
 * settings.edit. Pins the defaults, the strict checks of each setting, the
 * keyboard map (unknown commands, malformed keys, a key two commands share,
 * Escape fixed) and that a stored value which no longer validates falls
 * back to its default instead of breaking the editor.
 */

const path = require('path');
const fs = require('fs');
const os = require('os');

process.env.NODE_ENV = 'test';
process.env.TEST_DATABASE_PATH = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'picpeak-editor-settings-')), 'db.sqlite');
process.env.JWT_SECRET = process.env.JWT_SECRET || 'editor-settings-test-secret';

const request = require('supertest');
const { bootCrmDb, seedMinimal, assignAdminRole, mintAdminToken, buildRouteApp, setFeatureFlags } = require('../integration/helpers/crmDb');
const svc = require('../../src/services/userManagementService');
const { clearPermissionCache } = require('../../src/middleware/permissions');
const { invalidateFeatureFlagCache } = require('../../src/middleware/requireFeatureFlag');
const keys = require('../../src/utils/photoEditorKeys');

jest.setTimeout(60000);

let db; let cleanup; let app; let token; let editorToken; let settingsToken;
const BASE = '/api/admin/photo-edit-presets/settings';
const unwrap = (rows) => (typeof rows[0] === 'object' && rows[0] !== null ? rows[0].id : rows[0]);
const auth = (req, tok = token) => req.set('Authorization', `Bearer ${tok}`);

beforeAll(async () => {
  ({ db, cleanup } = await bootCrmDb());
  const { adminId } = await seedMinimal(db);
  await assignAdminRole(db, adminId, 'super_admin');
  token = mintAdminToken(adminId);
  const editor = await svc.createRole({ name: 'settings_editor', permissions: ['photos.view', 'photos.edit'] }, adminId);
  editorToken = mintAdminToken(unwrap(await db('admin_users').insert({
    username: 'editor', email: 'editor@example.com', password_hash: 'x',
    role_id: editor.id, must_change_password: false, created_at: new Date().toISOString(),
  }).returning('id')));
  // Runs the settings, does not edit photos.
  const manager = await svc.createRole({ name: 'settings_manager', permissions: ['settings.view', 'settings.edit'] }, adminId);
  settingsToken = mintAdminToken(unwrap(await db('admin_users').insert({
    username: 'manager', email: 'manager@example.com', password_hash: 'x',
    role_id: manager.id, must_change_password: false, created_at: new Date().toISOString(),
  }).returning('id')));
  clearPermissionCache();
  await setFeatureFlags(db, { photoEditor: true });
  invalidateFeatureFlagCache();
  app = buildRouteApp('/api/admin/photo-edit-presets', require('../../src/routes/adminPhotoEditPresets'));
});

afterAll(async () => {
  if (cleanup) await cleanup();
});

describe('the editor settings', () => {
  it('start at their defaults, for every admin who edits photos', async () => {
    const res = await auth(request(app).get(BASE), editorToken).expect(200);
    expect(res.body).toEqual({
      auto_develop_raw: false, offer_duplicate: true, raw_notice: true, filmstrip: true, compare: 'after', shortcuts: {}, shortcut_notes: {}, hidden_filters: [],
    });
  });

  it('change one at a time with settings.edit, and refuse what is not one', async () => {
    expect((await auth(request(app).put(BASE).send({ offer_duplicate: false }), editorToken)).status).toBe(403);
    for (const bad of [{ offer_duplicate: 'no' }, { compare: 'sideways' }, { colour: 'red' }, { raw_notice: 1 }, []]) {
      expect((await auth(request(app).put(BASE).send(bad))).status).toBe(400);
    }
    const res = await auth(request(app).put(BASE).send({ offer_duplicate: false, compare: 'split-lr' })).expect(200);
    expect(res.body).toMatchObject({ offer_duplicate: false, compare: 'split-lr', raw_notice: true, filmstrip: true });
    await auth(request(app).put(BASE).send({ raw_notice: false })).expect(200);
    expect((await auth(request(app).get(BASE))).body).toMatchObject({ offer_duplicate: false, compare: 'split-lr', raw_notice: false });
    await auth(request(app).put(BASE).send({ offer_duplicate: true, raw_notice: true, compare: 'after' })).expect(200);
  });

  it('stores a changed key; a command set back to its defaults is no change', async () => {
    const res = await auth(request(app).put(BASE).send({ shortcuts: { grid: [{ key: 'l' }], filmstrip: keys.DEFAULT_KEYMAP.filmstrip } })).expect(200);
    expect(res.body.shortcuts).toEqual({ grid: [{ key: 'l' }] });
    // A command with no key at all is allowed: it is still on its button.
    expect((await auth(request(app).put(BASE).send({ shortcuts: { grid: [] } })).expect(200)).body.shortcuts).toEqual({ grid: [] });
    expect((await auth(request(app).put(BASE).send({ shortcuts: null })).expect(200)).body.shortcuts).toEqual({});
  });

  it('refuses a key another command has, and names both', async () => {
    const res = await auth(request(app).put(BASE).send({ shortcuts: { grid: [{ key: 'b' }] } }));
    expect(res.status).toBe(400);
    expect(res.body.conflict.sort()).toEqual(['beforeAfter', 'grid']);
    // R with Shift left open is also R and Shift+R: crop's key, the first one met.
    expect((await auth(request(app).put(BASE).send({ shortcuts: { grid: [{ key: 'r' }] } }))).body.conflict.sort()).toEqual(['crop', 'grid']);
    // B takes Shift+B too (Shift is left open on it).
    expect((await auth(request(app).put(BASE).send({ shortcuts: { grid: [{ key: 'b', shift: true }] } }))).status).toBe(400);
    // Moving the other command first frees the key.
    await auth(request(app).put(BASE).send({ shortcuts: { beforeAfter: [{ key: '\\', code: 'Backslash' }], grid: [{ key: 'b' }] } })).expect(200);
    await auth(request(app).put(BASE).send({ shortcuts: null })).expect(200);
  });

  it('refuses keys that are not keys, unknown commands, and moving Escape', async () => {
    for (const shortcuts of [
      { nothing: [{ key: 'q' }] },
      { escape: [{ key: 'q' }] },
      { grid: [{ key: 'Q' }] },
      { grid: [{ key: '' }] },
      { grid: [{ key: 'tab' }] },
      { grid: [{ key: 'q', mod: true, alt: true }] },
      { grid: [{ key: 'q', extra: true }] },
      { grid: [{ key: 'q', code: 'Key Q' }] },
      { grid: [{ key: 'q' }, { key: 'w' }, { key: 'o' }, { key: 'p' }, { key: 'u' }] },
      { grid: { key: 'q' } },
    ]) {
      expect((await auth(request(app).put(BASE).send({ shortcuts }))).status).toBe(400);
    }
  });

  it('reads a stored value that no longer validates as the defaults', async () => {
    await db('app_settings').where({ setting_key: 'photo_editor_settings' }).del();
    await db('app_settings').insert({
      setting_key: 'photo_editor_settings', setting_type: 'json', updated_at: new Date().toISOString(),
      setting_value: JSON.stringify({ offer_duplicate: 'maybe', compare: 'nowhere', shortcuts: { grid: [{ key: 'b' }] }, filmstrip: false }),
    });
    // The stored key stays (B for the grid); Before only, whose default it was, goes without it, with a note.
    expect((await auth(request(app).get(BASE))).body).toMatchObject({
      offer_duplicate: true, compare: 'after', filmstrip: false,
      shortcuts: { grid: [{ key: 'b' }], beforeAfter: [{ key: '\\', code: 'Backslash' }] }, shortcut_notes: { beforeAfter: { taken_by: 'grid' } },
    });
  });

  it('are read and changed with the settings rights, without photos.edit', async () => {
    const read = await auth(request(app).get('/api/admin/photo-edit-presets/settings'), settingsToken);
    expect(read.status).toBe(200);
    const put = await auth(request(app).put('/api/admin/photo-edit-presets/settings').send({ offer_duplicate: false }), settingsToken);
    expect(put.status).toBe(200);
    await auth(request(app).put('/api/admin/photo-edit-presets/settings').send({ offer_duplicate: true }), settingsToken).expect(200);
    // The presets themselves stay with photo editing.
    expect((await auth(request(app).get('/api/admin/photo-edit-presets'), settingsToken)).status).toBe(403);
  });

  it('refuses keys the browser, the system or text editing keep, and says why', async () => {
    for (const [combo, reason] of [
      [{ key: 'c', mod: true, shift: false }, 'copy'], [{ key: 'v', mod: true }, 'paste'], [{ key: 'x', mod: true, shift: false }, 'cut'],
      [{ key: 'a', mod: true, shift: false }, 'selectAll'], [{ key: 'w', mod: true }, 'closeTab'], [{ key: 't', mod: true, shift: false }, 'newTab'],
      [{ key: 'n', mod: true, shift: false }, 'newWindow'], [{ key: 'q', mod: true, shift: false }, 'quit'], [{ key: 'l', mod: true, shift: false }, 'address'],
      [{ key: 'r', mod: true, shift: false }, 'reload'], [{ key: 'f5', shift: false }, 'reload'], [{ key: 'f4', alt: true, shift: false }, 'closeWindow'],
      [{ key: 'z', mod: true, shift: false }, 'undo'],
    ]) {
      const res = await auth(request(app).put(BASE).send({ shortcuts: { grid: [combo] } }));
      expect([JSON.stringify(combo), res.status, res.body.reserved]).toEqual([JSON.stringify(combo), 400, { command: 'grid', reason }]);
    }
    // Undo and redo keep their own keys.
    await auth(request(app).put(BASE).send({ shortcuts: { undo: [{ key: 'z', mod: true, shift: false }] } })).expect(200);
    await auth(request(app).put(BASE).send({ shortcuts: null })).expect(200);
  });

  it('keeps every stored key that does not clash; a command whose default is taken goes without it, with a note', async () => {
    await db('app_settings').where({ setting_key: 'photo_editor_settings' }).del();
    // Stored before "grid" existed: B for fullscreen, and G for markings, grid's default now.
    await db('app_settings').insert({
      setting_key: 'photo_editor_settings', setting_type: 'json', updated_at: new Date().toISOString(),
      setting_value: JSON.stringify({ shortcuts: {
        fullscreen: [{ key: 'k' }], markings: [{ key: 'g' }], copy: [{ key: 'c', mod: true, shift: false }, { key: 'c', mod: true, shift: true }],
      } }),
    });
    const res = await auth(request(app).get(BASE)).expect(200);
    // A key the system keeps is dropped, the others of the command stay: copy is back at its default.
    // K is the brush's default since round 5: the stored fullscreen key keeps it, as G does for markings.
    expect(res.body.shortcuts).toEqual({ fullscreen: [{ key: 'k' }], markings: [{ key: 'g' }], grid: [], brushTool: [] });
    expect(res.body.shortcut_notes).toEqual({ grid: { taken_by: 'markings' }, brushTool: { taken_by: 'fullscreen' } });
    // Saved back as the settings show them, the map passes the check.
    await auth(request(app).put(BASE).send({ shortcuts: res.body.shortcuts })).expect(200);
    await auth(request(app).put(BASE).send({ shortcuts: null })).expect(200);
  });

  it('keeps every change of overlapping saves of different settings', async () => {
    // The settings tab saves each switch as it is flipped: two flips in a row overlap.
    for (let round = 0; round < 5; round++) {
      await db('app_settings').where({ setting_key: 'photo_editor_settings' }).del();
      await Promise.all([
        auth(request(app).put(BASE).send({ offer_duplicate: false })).expect(200),
        auth(request(app).put(BASE).send({ filmstrip: false })).expect(200),
        auth(request(app).put(BASE).send({ raw_notice: false })).expect(200),
        auth(request(app).put(BASE).send({ compare: 'split-tb' })).expect(200),
      ]);
      expect((await auth(request(app).get(BASE))).body).toMatchObject({ offer_duplicate: false, filmstrip: false, raw_notice: false, compare: 'split-tb' });
    }
    await auth(request(app).put(BASE).send({ offer_duplicate: true, filmstrip: true, raw_notice: true, compare: 'after' })).expect(200);
  });

  it('is closed with the editor', async () => {
    await setFeatureFlags(db, { photoEditor: false });
    invalidateFeatureFlagCache();
    try {
      expect((await auth(request(app).get(BASE))).status).toBe(403);
      expect((await auth(request(app).put(BASE).send({ raw_notice: false }))).status).toBe(403);
    } finally {
      await setFeatureFlags(db, { photoEditor: true });
      invalidateFeatureFlagCache();
    }
  });
});
