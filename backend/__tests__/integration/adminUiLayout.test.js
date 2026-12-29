'use strict';

/**
 * Each admin's side menu and dashboard layout (migration 419): the routes,
 * the installation default, what is refused, and that the rows travel with a
 * portable backup.
 */
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-secret-at-least-32-characters-long!!';

const fs = require('fs');
const os = require('os');
const path = require('path');
const request = require('supertest');
// The supervised restore worker is not what this pins; the row handling is.
jest.mock('../../src/services/portableRestoreWorker', () => ({
  ...jest.requireActual('../../src/services/portableRestoreWorker'),
  assertWorkerAuthority: jest.fn(async () => ({})),
}));

const { bootCrmDb, seedMinimal, assignAdminRole, mintAdminToken, buildRouteApp } = require('./helpers/crmDb');

const MOUNT = '/api/admin/ui-layout';
let db; let cleanup; let app; let settingsApp; let owner; let viewer;

const as = (id) => ({ Authorization: `Bearer ${mintAdminToken(id)}` });
const idOf = (rows) => (typeof rows[0] === 'object' ? rows[0].id : rows[0]);
const addAdmin = async (email, role) => {
  const id = idOf(await db('admin_users').insert({
    username: email, email, password_hash: 'x', must_change_password: false, is_active: true, created_at: new Date(),
  }).returning('id'));
  await assignAdminRole(db, id, role);
  return id;
};

beforeAll(async () => {
  ({ db, cleanup } = await bootCrmDb());
  ({ adminId: owner } = await seedMinimal(db));
  await assignAdminRole(db, owner);
  viewer = await addAdmin('viewer@example.com', 'viewer');
  app = buildRouteApp(MOUNT, require('../../src/routes/adminLayout'));
  settingsApp = buildRouteApp('/api/admin/settings', require('../../src/routes/adminSettings'));
});
afterAll(async () => { await cleanup(); });
beforeEach(async () => {
  await db('admin_ui_layouts').del();
  await db('app_settings').where({ setting_key: 'admin_ui_default_layout' }).del();
});

const LAYOUT = {
  main: [{ id: 'clients' }, { id: 'page:clients.bills' }, { id: 'dashboard', hidden: true }, { id: 'settings' }],
  sections: { clients: [{ id: 'bills' }, { id: 'quotes', hidden: true }] },
  dashboard: [{ id: 'activity' }, { id: 'stat-downloads', hidden: true }],
};

describe('own layout', () => {
  it('starts empty, saves for the caller only, saves again and resets', async () => {
    const first = await request(app).get(MOUNT).set(as(viewer));
    expect(first.body).toEqual({ own: null, default: null });

    // The viewer role holds no settings.edit: arranging one's own menu needs none.
    expect((await request(app).patch(MOUNT).set(as(viewer)).send(LAYOUT)).body.own).toEqual(LAYOUT);
    expect((await request(app).get(MOUNT).set(as(owner))).body.own).toBeNull();

    // What a save does not name stays: another tab may have changed it.
    const again = { sections: { accounting: [{ id: 'inbox' }] }, dashboard: [{ id: 'activity', hidden: true }] };
    expect((await request(app).patch(MOUNT).set(as(viewer)).send(again)).body.own).toEqual({
      main: LAYOUT.main, sections: { ...LAYOUT.sections, ...again.sections }, dashboard: again.dashboard,
    });
    expect(await db('admin_ui_layouts')).toHaveLength(1);

    expect((await request(app).delete(MOUNT).set(as(viewer))).body.own).toBeNull();
  });

  it('needs a login', async () => {
    expect((await request(app).get(MOUNT)).status).toBe(401);
    expect((await request(app).patch(MOUNT).send(LAYOUT)).status).toBe(401);
  });

  it.each([
    ['Settings hidden', { main: [{ id: 'settings', hidden: true }] }],
    ['an item twice', { main: [{ id: 'clients' }, { id: 'clients' }] }],
    ['an id that is not one', { dashboard: [{ id: '<b>' }] }],
    ['a list that is not one', { sections: { clients: 'bills' } }],
    ['hidden that is not a boolean', { main: [{ id: 'clients', hidden: 'yes' }] }],
    ['too many items', { main: Array.from({ length: 201 }, (_, i) => ({ id: `i${i}` })) }],
    ['a list instead of a layout', []],
  ])('refuses %s', async (_name, body) => {
    expect((await request(app).patch(MOUNT).set(as(owner)).send(body)).status).toBe(400);
    expect(await db('admin_ui_layouts')).toHaveLength(0);
  });

  it('drops keys it does not know', async () => {
    const res = await request(app).patch(MOUNT).set(as(owner)).send({
      main: [{ id: 'clients', label: 'x' }], sections: { clients: [{ id: 'bills' }], studio: [{ id: 'a' }] }, extra: 1,
    });
    expect(res.body.own).toEqual({ main: [{ id: 'clients' }], sections: { clients: [{ id: 'bills' }] } });
  });

  it('knows every menu section the frontend can arrange', async () => {
    const source = fs.readFileSync(path.join(__dirname, '../../../frontend/src/components/admin/adminLayout/layout.ts'), 'utf8');
    const keys = [...source.match(/PAGE_SECTIONS = \[(.+?)\]/)[1].matchAll(/'(.+?)'/g)].map((match) => match[1]);
    const sections = Object.fromEntries(keys.map((key) => [key, [{ id: 'a' }]]));
    expect((await request(app).patch(MOUNT).set(as(owner)).send({ sections })).body.own).toEqual({ sections });
  });

  it('reads an unreadable stored layout as none', async () => {
    await db('admin_ui_layouts').insert({ admin_user_id: owner, layout: '{broken' });
    const res = await request(app).get(MOUNT).set(as(owner));
    expect(res.status).toBe(200);
    expect(res.body.own).toBeNull();
  });

  it('goes with a deleted admin account', async () => {
    const gone = await addAdmin('gone@example.com', 'viewer');
    await request(app).patch(MOUNT).set(as(gone)).send(LAYOUT);
    await require('../../src/services/userManagementService').deleteAdminUser(gone, owner);
    expect(await db('admin_ui_layouts').where({ admin_user_id: gone })).toHaveLength(0);
  });
});

describe('installation default', () => {
  it('is set and reset with settings.edit, and every admin reads it', async () => {
    expect((await request(app).patch(`${MOUNT}/default`).set(as(viewer)).send(LAYOUT)).status).toBe(403);
    expect((await request(app).delete(`${MOUNT}/default`).set(as(viewer))).status).toBe(403);

    expect((await request(app).patch(`${MOUNT}/default`).set(as(owner)).send(LAYOUT)).body).toEqual({ own: null, default: LAYOUT });
    expect((await request(app).get(MOUNT).set(as(viewer))).body).toEqual({ own: null, default: LAYOUT });

    const log = await db('activity_logs').where({ activity_type: 'general_settings_updated' }).orderBy('id', 'desc').first();
    expect(Number(log.actor_id)).toBe(Number(owner));

    expect((await request(app).delete(`${MOUNT}/default`).set(as(owner))).body.default).toBeNull();
  });

  it('keeps both of two saves made at the same time', async () => {
    const { dashboard, main } = LAYOUT;
    const answers = await Promise.all([{ main }, { dashboard }].map((part) => (
      request(app).patch(`${MOUNT}/default`).set(as(owner)).send(part))));
    expect(answers.map((res) => res.status)).toEqual([200, 200]);
    expect((await request(app).get(MOUNT).set(as(owner))).body.default).toEqual({ main, dashboard });
  });

  it('cannot be written through the generic settings route', async () => {
    await request(settingsApp).put('/api/admin/settings/general').set(as(owner))
      .send({ admin_ui_default_layout: { main: [{ id: 'settings', hidden: true }] } });
    expect(await db('app_settings').where({ setting_key: 'admin_ui_default_layout' }).first()).toBeUndefined();
  });
});

describe('portable backup', () => {
  async function restore(tables, rows, currentAdmin = null) {
    const { listDataTables } = require('../../src/services/picpeakExportService');
    const { replaceAllTables } = require('../../src/services/picpeakImportService');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'picpeak-layout-'));
    try {
      for (const table of tables) {
        fs.writeFileSync(path.join(dir, `${table}.ndjson`), rows[table].map((row) => JSON.stringify(row)).join('\n'));
      }
      const allTables = await listDataTables();
      expect(allTables).toContain('admin_ui_layouts');
      await db.transaction((trx) => replaceAllTables(tables, dir, currentAdmin, null, { executor: trx, allTables }));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }

  const TABLES = ['admin_ui_layouts', 'admin_users', 'app_settings', 'permissions', 'role_permissions', 'roles'];
  const dump = async () => Object.fromEntries(await Promise.all(TABLES.map(async (table) => [table, await db(table)])));

  it('brings each admin\'s layout and the default back, also onto a reinstalled operator account', async () => {
    const service = require('../../src/services/adminLayoutService');
    await service.saveOwn(owner, LAYOUT);
    await service.saveOwn(viewer, { main: [{ id: 'messages' }] });
    await service.saveDefault({ id: owner, username: 'tester' }, { dashboard: [{ id: 'activity' }] });
    const rows = await dump();
    const operator = rows.admin_users.find((row) => Number(row.id) === Number(owner));

    // The target: the operator signs in under the same address with another
    // id, and that id is another admin's in the archive.
    await service.resetOwn(owner);
    await service.saveOwn(viewer, { main: [{ id: 'accounting' }] });
    await restore(TABLES, rows, { ...operator, id: viewer });

    const operatorId = (await db('admin_users').where({ email: 'tester@example.com' }).first()).id;
    expect(await service.getLayouts(operatorId)).toEqual({ own: LAYOUT, default: { dashboard: [{ id: 'activity' }] } });
    expect((await service.getLayouts(viewer)).own).toEqual({ main: [{ id: 'messages' }] });
  });

  it('clears layouts an older archive knows nothing about', async () => {
    const service = require('../../src/services/adminLayoutService');
    const rows = await dump();
    await service.saveOwn(viewer, LAYOUT);
    await restore(TABLES.filter((table) => table !== 'admin_ui_layouts'), rows);
    expect(await db('admin_ui_layouts')).toHaveLength(0);
  });
});
