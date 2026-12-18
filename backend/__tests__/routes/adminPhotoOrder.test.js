/**
 * Arrange photos: PUT /api/admin/photos/:eventId/photos/order.
 *
 * The ids sent keep the slots they already hold, refilled in the new order,
 * so arranging one category moves nothing outside it (a photo also in
 * another category moves there too); never-arranged photos get the
 * positions after the arranged ones (oldest upload first), where the gallery
 * already showed them; the gallery defaults to "Photographer's order" only
 * when asked (makeDefault, which takes events.edit), and that is logged;
 * the admin list sorts the same way with ?sort=custom. Photos in the trash
 * are neither numbered nor accepted.
 */

const path = require('path');
const fs = require('fs');
const os = require('os');

process.env.NODE_ENV = 'test';
process.env.TEST_DATABASE_PATH = path.join(
  fs.mkdtempSync(path.join(os.tmpdir(), 'picpeak-photo-order-')), 'db.sqlite',
);
process.env.JWT_SECRET = process.env.JWT_SECRET || 'photo-order-test-secret-at-least-32-characters';
process.env.STORAGE_PATH = fs.mkdtempSync(path.join(os.tmpdir(), 'picpeak-photo-order-storage-'));

const request = require('supertest');
const express = require('express');

const { bootCrmDb, seedMinimal, assignAdminRole, mintAdminToken } = require('../integration/helpers/crmDb');
const { reslot, MAX_ORDER_IDS } = require('../../src/services/photoOrderService');

const positions = (map) => [...map.entries()].sort((x, y) => x[1] - y[1]).map(([id]) => id);

describe('reslot (pure)', () => {
  it('refills only the slots of the photos being arranged', () => {
    // a b c d e, arrange the subset [d, b] → b and d swap, the rest stays
    expect(positions(reslot([1, 2, 3, 4, 5], [4, 2]))).toEqual([1, 4, 3, 2, 5]);
  });

  it('reorders everything when given everything', () => {
    expect(positions(reslot([1, 2, 3], [3, 1, 2]))).toEqual([3, 1, 2]);
  });

  it('numbers the whole gallery 1..N', () => {
    expect([...reslot([7, 8, 9], [9]).values()].sort()).toEqual([1, 2, 3]);
  });

  it('refuses repeats and foreign ids', () => {
    expect(() => reslot([1, 2, 3], [1, 1])).toThrow(/repeat/);
    expect(() => reslot([1, 2, 3], [1, 9])).toThrow(/not in this gallery/);
  });
});

describe('PUT /:eventId/photos/order', () => {
  let db; let cleanup; let app; let eventId; let otherEventId; let token;
  let catA; let catB; let ids;

  const unwrap = (rows) => { const r = rows[0]; return typeof r === 'object' && r !== null ? r.id : r; };

  const addPhoto = async (event, name, category, sortOrder, uploadedAt, extra = {}) => unwrap(await db('photos').insert({
    event_id: event, filename: name, path: `x/${name}`, type: 'individual',
    category_id: category, sort_order: sortOrder, uploaded_at: uploadedAt, ...extra,
  }).returning('id'));

  const save = (photoIds, event = eventId, extra = {}) => request(app)
    .put(`/api/admin/photos/${event}/photos/order`)
    .set('Authorization', `Bearer ${token}`)
    .send({ photoIds, ...extra });
  const logsOf = (type) => db('activity_logs').where({ activity_type: type, event_id: eventId });
  const metaOf = (log) => (typeof log.metadata === 'string' ? JSON.parse(log.metadata) : log.metadata);

  // The app's rule: arranged first, then the rest oldest upload first.
  const order = async () => (await db('photos').where({ event_id: eventId }).whereNull('deleted_at')
    .orderByRaw('CASE WHEN sort_order IS NULL THEN 1 ELSE 0 END')
    .orderBy('sort_order', 'asc').orderBy('uploaded_at', 'asc')
    .select('filename')).map((r) => r.filename);
  const unarranged = async () => Number((await db('photos').where({ event_id: eventId })
    .whereNull('deleted_at').whereNull('sort_order').count('* as n').first()).n);

  let adminId;
  beforeAll(async () => {
    ({ db, cleanup } = await bootCrmDb());
    ({ adminId } = await seedMinimal(db));
    await assignAdminRole(db, adminId, 'super_admin');
    token = mintAdminToken(adminId);
    const event = (slug) => ({
      slug, event_name: slug, event_type: 'wedding', password_hash: 'unused',
      host_email: 'host@example.test', admin_email: 'admin@example.test',
      share_link: `/gallery/${slug}`, created_by: adminId, default_photo_sort: 'upload_date_desc',
    });
    eventId = unwrap(await db('events').insert(event('order-event')).returning('id'));
    otherEventId = unwrap(await db('events').insert(event('order-other')).returning('id'));
    catA = unwrap(await db('photo_categories').insert({ event_id: eventId, name: 'Ceremony', slug: 'ord-ceremony' }).returning('id'));
    catB = unwrap(await db('photo_categories').insert({ event_id: eventId, name: 'Reception', slug: 'ord-reception' }).returning('id'));

    app = express();
    // The server's admin parser (largeJsonBody) allows far more than the
    // 100 KB default; the oversized list below must reach the route.
    app.use(express.json({ limit: '2mb' }));
    app.use('/api/admin/photos', require('../../src/routes/adminPhotos'));
  }, 120000);

  afterAll(async () => { if (cleanup) await cleanup(); });

  beforeEach(async () => {
    await db('photo_extra_categories').del();
    await db('photos').whereIn('event_id', [eventId, otherEventId]).del();
    await db('events').where({ id: eventId }).update({ default_photo_sort: 'upload_date_desc' });
    await db('activity_logs').where({ event_id: eventId }).del();
    // Ceremony a1 a2, Reception b1 b2 arranged 1-4; n1 n2 never arranged;
    // t1 in the trash with an old number.
    ids = {
      a1: await addPhoto(eventId, 'a1.jpg', catA, 1, '2026-01-01 10:00:00'),
      a2: await addPhoto(eventId, 'a2.jpg', catA, 2, '2026-01-01 09:00:00'),
      b1: await addPhoto(eventId, 'b1.jpg', catB, 3, '2026-01-01 08:00:00'),
      b2: await addPhoto(eventId, 'b2.jpg', catB, 4, '2026-01-01 07:00:00'),
      n2: await addPhoto(eventId, 'n2.jpg', catB, null, '2026-03-01 00:00:00'),
      n1: await addPhoto(eventId, 'n1.jpg', catB, null, '2026-02-01 00:00:00'),
      t1: await addPhoto(eventId, 't1.jpg', catB, 2, '2026-01-01 06:00:00', { deleted_at: new Date().toISOString() }),
    };
  });

  it('arranging one category leaves the other where it was', async () => {
    const res = await save([ids.a2, ids.a1]);
    expect(res.status).toBe(200);
    expect(await order()).toEqual(['a2.jpg', 'a1.jpg', 'b1.jpg', 'b2.jpg', 'n1.jpg', 'n2.jpg']);
  });

  it('places never-arranged photos where the gallery showed them, then arranges', async () => {
    // Reception as shown today: b1 b2 n1 n2 → move the newest upload to the front.
    const res = await save([ids.n2, ids.b1, ids.b2, ids.n1]);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ total: 6 });
    expect(await order()).toEqual(['a1.jpg', 'a2.jpg', 'n2.jpg', 'b1.jpg', 'b2.jpg', 'n1.jpg']);
    expect(await unarranged()).toBe(0);
  });

  it('writes only the rows whose position changes, and leaves the trash alone', async () => {
    const res = await save([ids.a1, ids.a2]);
    // Nothing moved among the arranged; only n1 and n2 gain numbers 5 and 6.
    expect(res.body).toMatchObject({ updated: 2, total: 6 });
    expect((await db('photos').where({ id: ids.t1 }).first()).sort_order).toBe(2);
  });

  it('logs the save and leaves the gallery default alone unless asked', async () => {
    const res = await save([ids.a1, ids.a2]);
    expect(res.body).toMatchObject({ default_photo_sort: 'upload_date_desc', defaultChanged: false });
    expect((await db('events').where({ id: eventId }).first()).default_photo_sort).toBe('upload_date_desc');
    expect(await logsOf('photos_reordered').first()).toBeTruthy();
    expect(await logsOf('event_updated').first()).toBeFalsy();
  });

  it("with makeDefault, makes Photographer's order the gallery default and logs the setting change", async () => {
    await db('events').where({ id: eventId }).update({ default_photo_sort: 'capture_date_asc' });
    const res = await save([ids.a1, ids.a2], eventId, { makeDefault: true });
    expect(res.body).toMatchObject({ default_photo_sort: 'custom_asc', defaultChanged: true });
    expect((await db('events').where({ id: eventId }).first()).default_photo_sort).toBe('custom_asc');
    const log = await logsOf('event_updated').first();
    expect(metaOf(log)).toMatchObject({ changes: ['default_photo_sort'], from: 'capture_date_asc', to: 'custom_asc' });
    // Already the default: nothing more to change or log.
    const again = await save([ids.a2, ids.a1], eventId, { makeDefault: true });
    expect(again.body.defaultChanged).toBe(false);
    expect(Number((await logsOf('event_updated').count('* as n').first()).n)).toBe(1);
  });

  it('makeDefault takes events.edit; the order alone takes photos.edit', async () => {
    const { clearPermissionCache } = require('../../src/middleware/permissions');
    const roleId = unwrap(await db('roles').insert({ name: 'order-photos-only', display_name: 'Photos only' }).returning('id'));
    const perms = await db('permissions').whereIn('name', ['photos.edit', 'photos.view', 'events.view']).select('id');
    await db('role_permissions').insert(perms.map((p) => ({ role_id: roleId, permission_id: p.id })));
    await assignAdminRole(db, adminId, 'order-photos-only');
    clearPermissionCache();
    try {
      const refused = await save([ids.a2, ids.a1], eventId, { makeDefault: true });
      expect(refused.status).toBe(403);
      expect(await order()).toEqual(['a1.jpg', 'a2.jpg', 'b1.jpg', 'b2.jpg', 'n1.jpg', 'n2.jpg']);
      expect((await db('events').where({ id: eventId }).first()).default_photo_sort).toBe('upload_date_desc');
      const ok = await save([ids.a2, ids.a1]);
      expect(ok.status).toBe(200);
      expect((await order()).slice(0, 2)).toEqual(['a2.jpg', 'a1.jpg']);
    } finally {
      await assignAdminRole(db, adminId, 'super_admin');
      clearPermissionCache();
    }
  });

  it('names the photos that are gone, so the dialog can reload', async () => {
    const res = await save([ids.a2, ids.t1, ids.a1]);
    expect(res.status).toBe(400);
    expect(res.body).toMatchObject({ code: 'PHOTOS_NOT_IN_GALLERY', photoIds: [ids.t1] });
    expect(await order()).toEqual(['a1.jpg', 'a2.jpg', 'b1.jpg', 'b2.jpg', 'n1.jpg', 'n2.jpg']);
  });

  it('the admin list sorts by it with ?sort=custom, in one direction', async () => {
    await save([ids.b2, ids.b1]);
    for (const order of ['asc', 'desc']) {
      const res = await request(app).get(`/api/admin/photos/${eventId}/photos?sort=custom&order=${order}`)
        .set('Authorization', `Bearer ${token}`);
      expect(res.status).toBe(200);
      expect(res.body.photos.map((p) => p.filename)).toEqual(['a1.jpg', 'a2.jpg', 'b2.jpg', 'b1.jpg', 'n1.jpg', 'n2.jpg']);
      expect(res.body.photos[0].sort_order).toBe(1);
    }
  });

  describe('a photo in two categories (issue 2742)', () => {
    // b2 is in Reception and, as an extra, in Ceremony: it has one slot (4).
    beforeEach(async () => {
      await db('photo_extra_categories').insert({ photo_id: ids.b2, category_id: catA, event_id: eventId });
    });
    const listed = async (query) => (await request(app).get(`/api/admin/photos/${eventId}/photos?sort=custom&${query}`)
      .set('Authorization', `Bearer ${token}`)).body.photos.map((p) => p.filename);

    it('each category lists it, in the one order', async () => {
      expect(await listed(`category_id=${catA}`)).toEqual(['a1.jpg', 'a2.jpg', 'b2.jpg']);
      expect(await listed(`category_id=${catB}`)).toEqual(['b1.jpg', 'b2.jpg', 'n1.jpg', 'n2.jpg']);
    });

    it('arranging one category moves it in the other too; the rest of the other keeps its order', async () => {
      // Ceremony as the dialog shows it: a1 a2 b2 → b2 first. Slots 1, 2, 4.
      const res = await save([ids.b2, ids.a1, ids.a2]);
      expect(res.status).toBe(200);
      expect(await order()).toEqual(['b2.jpg', 'a1.jpg', 'b1.jpg', 'a2.jpg', 'n1.jpg', 'n2.jpg']);
      expect(await listed(`category_id=${catA}`)).toEqual(['b2.jpg', 'a1.jpg', 'a2.jpg']);
      // Reception: b2 is now first; b1 n1 n2 kept their order.
      expect(await listed(`category_id=${catB}`)).toEqual(['b2.jpg', 'b1.jpg', 'n1.jpg', 'n2.jpg']);
    });
  });

  it('rejects ids from another gallery or the trash, repeats and bad bodies, changing nothing', async () => {
    const foreign = await addPhoto(otherEventId, 'x.jpg', null, null, '2026-01-01 00:00:00');
    const tooMany = Array.from({ length: MAX_ORDER_IDS + 1 }, (_, i) => i + 1);
    for (const body of [[ids.a1, foreign], [ids.a1, ids.t1], [ids.a1, ids.a1], [], ['1'], [1.5], tooMany, undefined]) {
      const res = await save(body);
      expect(res.status).toBe(400);
    }
    expect((await save([ids.a2, ids.a1], eventId, { makeDefault: 'yes' })).status).toBe(400);
    expect(await order()).toEqual(['a1.jpg', 'a2.jpg', 'b1.jpg', 'b2.jpg', 'n1.jpg', 'n2.jpg']);
    expect(await unarranged()).toBe(2);
    expect((await db('events').where({ id: eventId }).first()).default_photo_sort).toBe('upload_date_desc');
  });
});
