/**
 * Several filter categories per photo (issue 2742, step 2): the admin
 * photo routes write and read them, the category filter matches extras, a
 * category held as an extra is not deletable, and with multiCategory off
 * (or separateFolders off) a photo has one category again.
 */

const path = require('path');
const fs = require('fs');
const os = require('os');

process.env.NODE_ENV = 'test';
process.env.TEST_DATABASE_PATH = path.join(
  fs.mkdtempSync(path.join(os.tmpdir(), 'picpeak-multi-cat-')), 'db.sqlite',
);
process.env.JWT_SECRET = process.env.JWT_SECRET || 'multi-cat-test-secret';
process.env.STORAGE_PATH = fs.mkdtempSync(path.join(os.tmpdir(), 'picpeak-multi-cat-storage-'));

const request = require('supertest');
const express = require('express');
const bcrypt = require('bcrypt');
const jwt = require('jsonwebtoken');

const { bootCrmDb, seedMinimal } = require('../integration/helpers/crmDb');

describe('several categories per photo (issue 2742)', () => {
  let db;
  let cleanup;
  let app;
  let eventId;
  let otherEventId;
  let photoId;
  let secondPhotoId;
  let adminToken;
  let ownCategoryId;
  let globalCategoryId;
  let foreignCategoryId;
  let partyId;
  let foodId;

  const unwrap = (rows) => {
    const row = rows[0];
    return typeof row === 'object' && row !== null ? row.id : row;
  };

  const seedEvent = async (slug) => {
    const inserted = await db('events').insert({
      slug,
      event_type: 'wedding',
      event_name: `Cat Scope ${slug}`,
      event_date: '2026-09-01',
      host_email: 'host@example.com',
      admin_email: 'admin@example.com',
      password_hash: 'x',
      share_link: `/gallery/${slug}/share`,
      share_token: `${slug}-share`,
      expires_at: new Date(Date.now() + 7 * 24 * 3600 * 1000).toISOString(),
      is_active: 1,
      is_archived: 0,
      is_draft: 0,
      created_at: new Date().toISOString(),
    }).returning('id');
    return unwrap(inserted);
  };

  beforeAll(async () => {
    ({ db, cleanup } = await bootCrmDb());
    await seedMinimal(db);

    eventId = await seedEvent('multi-cat-event');
    otherEventId = await seedEvent('multi-cat-other-event');

    // is_global defaults to TRUE on this table, so the event-scoped rows have
    // to say so explicitly — otherwise every category is in scope everywhere.
    ownCategoryId = unwrap(await db('photo_categories').insert({
      event_id: eventId, name: 'Ceremony', slug: 'mc-ceremony', is_global: false, created_at: new Date().toISOString(),
    }).returning('id'));
    globalCategoryId = unwrap(await db('photo_categories').insert({
      event_id: null, name: 'Portraits', slug: 'mc-portraits', is_global: true, created_at: new Date().toISOString(),
    }).returning('id'));
    foreignCategoryId = unwrap(await db('photo_categories').insert({
      event_id: otherEventId, name: 'Reception', slug: 'mc-reception', is_global: false, created_at: new Date().toISOString(),
    }).returning('id'));

    partyId = unwrap(await db('photo_categories').insert({
      event_id: eventId, name: 'Party', slug: 'mc-party', is_global: false, created_at: new Date().toISOString(),
    }).returning('id'));
    foodId = unwrap(await db('photo_categories').insert({
      event_id: eventId, name: 'Food', slug: 'mc-food', is_global: false, created_at: new Date().toISOString(),
    }).returning('id'));
    secondPhotoId = unwrap(await db('photos').insert({
      event_id: eventId, filename: 'second.jpg', path: 'multi-cat-event/second.jpg', type: 'individual',
      uploaded_at: new Date().toISOString(),
    }).returning('id'));
    photoId = unwrap(await db('photos').insert({
      event_id: eventId,
      filename: 'shot.jpg',
      path: 'multi-cat-event/shot.jpg',
      type: 'individual',
      uploaded_at: new Date().toISOString(),
    }).returning('id'));

    const superRole = await db('roles').where({ name: 'super_admin' }).first();
    const rootId = unwrap(await db('admin_users').insert({
      username: 'multi-cat-admin',
      email: 'multi-cat-admin@example.com',
      password_hash: await bcrypt.hash('CatScope123', 4),
      role_id: superRole.id,
      is_active: 1,
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    }).returning('id'));
    adminToken = jwt.sign(
      { id: rootId, username: 'multi-cat-admin', type: 'admin', role: 'super_admin', loginTime: Date.now() },
      process.env.JWT_SECRET,
      { expiresIn: '1h', issuer: 'picpeak-auth' }
    );

    app = express();
    app.use(express.json());
    app.use('/api/admin/photos', require('../../src/routes/adminPhotos'));
    app.use('/api/admin/categories', require('../../src/routes/adminCategories'));
    app.use('/api/admin/feature-flags', require('../../src/routes/adminFeatureFlags'));
    app.use('/api/admin/photo-export', require('../../src/routes/adminPhotoExport'));
  }, 120000);

  afterAll(async () => { if (cleanup) await cleanup(); });

  const auth = (req) => req.set('Authorization', `Bearer ${adminToken}`);
  const patch = (id, body) => auth(request(app).patch(`/api/admin/photos/${eventId}/photos/${id}`)).send(body);
  const bulk = (ids, updates) => auth(request(app).post(`/api/admin/photos/${eventId}/photos/bulk-update`)).send({ photoIds: ids, updates });
  const list = (query = '') => auth(request(app).get(`/api/admin/photos/${eventId}/photos${query}`));
  const extrasOf = async (id) => (await db('photo_extra_categories').where({ photo_id: id }).orderBy('id').pluck('category_id')).map(Number);
  const primaryOf = async (id) => (await db('photos').where({ id }).first()).category_id;
  const listed = async (id, query) => (await list(query)).body.photos.find((p) => p.id === id);

  async function setFlag(key, value) {
    await db('feature_flags').where({ key }).update({ value });
    require('../../src/middleware/requireFeatureFlag').invalidateFeatureFlagCache();
  }

  beforeEach(async () => {
    await db('photos').whereIn('id', [photoId, secondPhotoId]).update({ category_id: null, auto_categorized: false });
    await db('photo_extra_categories').del();
    await setFlag('separateFolders', true);
    await setFlag('multiCategory', true);
  });

  it('is on after the migrations', async () => {
    const row = await db('feature_flags').where({ key: 'multiCategory' }).first();
    expect(Boolean(Number(row.value)) || row.value === true).toBe(true);
  });

  it('PATCH category_ids sets the primary and the extra categories', async () => {
    const res = await patch(photoId, { category_ids: [partyId, foodId, partyId] });
    expect(res.status).toBe(200);
    expect(res.body.photo.category_ids).toEqual([partyId, foodId]);
    expect(await primaryOf(photoId)).toBe(partyId);
    expect(await extrasOf(photoId)).toEqual([foodId]);

    expect((await listed(photoId)).category_ids).toEqual([partyId, foodId]);
    // Filtering by an extra category finds the photo.
    expect(await listed(photoId, `?category_id=${foodId}`)).toBeDefined();
    expect(await listed(secondPhotoId, `?category_id=${foodId}`)).toBeUndefined();
  });

  it('PATCH category_ids refuses a folder and another event\'s category', async () => {
    const folderId = unwrap(await db('photo_categories').insert({
      event_id: eventId, name: 'Friday', slug: 'mc-friday', is_global: false, is_folder: true, created_at: new Date().toISOString(),
    }).returning('id'));
    expect((await patch(photoId, { category_ids: [partyId, folderId] })).status).toBe(400);
    expect((await patch(photoId, { category_ids: [foreignCategoryId] })).status).toBe(400);
    expect(await primaryOf(photoId)).toBeNull();
  });

  it('a single category_id replaces all of them', async () => {
    await patch(photoId, { category_ids: [partyId, foodId] });
    expect((await patch(photoId, { category_id: ownCategoryId })).status).toBe(200);
    expect(await primaryOf(photoId)).toBe(ownCategoryId);
    expect(await extrasOf(photoId)).toEqual([]);
  });

  it('bulk add makes a category the primary where there is none, an extra elsewhere', async () => {
    await patch(photoId, { category_id: partyId });
    const res = await bulk([photoId, secondPhotoId], { add_category_id: foodId });
    expect(res.status).toBe(200);
    expect(await primaryOf(photoId)).toBe(partyId);
    expect(await extrasOf(photoId)).toEqual([foodId]);
    expect(await primaryOf(secondPhotoId)).toBe(foodId);
    expect(await extrasOf(secondPhotoId)).toEqual([]);
    // Adding it again changes nothing.
    await bulk([photoId], { add_category_id: foodId });
    expect(await extrasOf(photoId)).toEqual([foodId]);
  });

  it('bulk add works when none of the photos has a category yet', async () => {
    await db('photos').whereIn('id', [photoId, secondPhotoId]).update({ auto_categorized: true });
    const res = await bulk([photoId, secondPhotoId], { add_category_id: foodId });
    expect(res.status).toBe(200);
    for (const id of [photoId, secondPhotoId]) {
      expect(await primaryOf(id)).toBe(foodId);
      expect(await extrasOf(id)).toEqual([]);
      // Chosen by a person: no longer an automatic category.
      expect(Boolean(Number((await db('photos').where({ id }).first()).auto_categorized))).toBe(false);
    }
  });

  it('bulk add of the category every photo already has as its primary changes nothing', async () => {
    await patch(photoId, { category_id: foodId });
    await db('photos').where({ id: photoId }).update({ auto_categorized: true });
    const res = await bulk([photoId], { add_category_id: foodId });
    expect(res.status).toBe(200);
    expect(await primaryOf(photoId)).toBe(foodId);
    expect(await extrasOf(photoId)).toEqual([]);
    expect(Boolean(Number((await db('photos').where({ id: photoId }).first()).auto_categorized))).toBe(true);
  });

  it('bulk remove takes a category off and promotes the next one', async () => {
    await patch(photoId, { category_ids: [partyId, foodId, ownCategoryId] });
    await patch(secondPhotoId, { category_ids: [foodId] });
    const res = await bulk([photoId, secondPhotoId], { remove_category_id: partyId });
    expect(res.status).toBe(200);
    expect(await primaryOf(photoId)).toBe(foodId);
    expect(await extrasOf(photoId)).toEqual([ownCategoryId]);
    await bulk([photoId, secondPhotoId], { remove_category_id: foodId });
    expect(await primaryOf(photoId)).toBe(ownCategoryId);
    expect(await extrasOf(photoId)).toEqual([]);
    expect(await primaryOf(secondPhotoId)).toBeNull();
  });

  it('bulk refuses add and remove together, and a folder', async () => {
    expect((await bulk([photoId], { add_category_id: partyId, remove_category_id: foodId })).status).toBe(400);
    expect((await bulk([photoId], { add_category_id: partyId, category_id: foodId })).status).toBe(400);
  });

  it('a category held as an extra cannot be deleted', async () => {
    await patch(photoId, { category_ids: [partyId, foodId] });
    const res = await auth(request(app).delete(`/api/admin/categories/${foodId}`));
    expect(res.status).toBe(400);
    expect(await db('photo_categories').where({ id: foodId }).first()).toBeDefined();
  });

  describe('with multiCategory off', () => {
    beforeEach(() => setFlag('multiCategory', false));

    it('refuses several categories, and add or remove', async () => {
      const res = await patch(photoId, { category_ids: [partyId, foodId] });
      expect(res.status).toBe(409);
      expect(res.body.code).toBe('MULTI_CATEGORY_DISABLED');
      expect((await bulk([photoId], { add_category_id: foodId })).status).toBe(409);
      expect((await bulk([photoId], { remove_category_id: foodId })).status).toBe(409);
    });

    it('reports the primary only and keeps the stored extras', async () => {
      await setFlag('multiCategory', true);
      await patch(photoId, { category_ids: [partyId, foodId] });
      await setFlag('multiCategory', false);
      expect((await listed(photoId)).category_ids).toEqual([partyId]);
      expect(await listed(photoId, `?category_id=${foodId}`)).toBeUndefined();
      // A single category set while off leaves the stored extras alone.
      await patch(photoId, { category_id: ownCategoryId });
      expect(await extrasOf(photoId)).toEqual([foodId]);
    });

    it('is forced off by separateFolders off', async () => {
      await setFlag('multiCategory', true);
      await setFlag('separateFolders', false);
      expect((await patch(photoId, { category_ids: [partyId, foodId] })).status).toBe(409);
    });
  });

  it('removes the extra rows when the photo is deleted for good', async () => {
    await patch(photoId, { category_ids: [partyId, foodId] });
    const photo = await db('photos').where({ id: photoId }).first();
    const extras = require('../../src/services/photoExtraCategories');
    await db.transaction((trx) => extras.deleteForPhotos(trx, [photo.id]));
    expect(await extrasOf(photoId)).toEqual([]);
  });

  // Codex review round 1.
  describe('edits that are not about categories', () => {
    it('a price-only PATCH keeps the primary and the extra categories', async () => {
      await patch(photoId, { category_ids: [partyId, foodId] });
      expect((await patch(photoId, { photo_price: 12 })).status).toBe(200);
      expect(await primaryOf(photoId)).toBe(partyId);
      expect(await extrasOf(photoId)).toEqual([foodId]);
    });

    it('a visibility-only PATCH keeps them too, and the automatic marker', async () => {
      await patch(photoId, { category_ids: [partyId, foodId] });
      await db('photos').where({ id: photoId }).update({ auto_categorized: true });
      expect((await patch(photoId, { visibility: 'hidden' })).status).toBe(200);
      expect(await primaryOf(photoId)).toBe(partyId);
      expect(await extrasOf(photoId)).toEqual([foodId]);
      expect(Boolean(Number((await db('photos').where({ id: photoId }).first()).auto_categorized))).toBe(true);
      await db('photos').where({ id: photoId }).update({ visibility: 'visible' });
    });
  });

  it('with multiCategory off, one id in category_ids sets the primary and keeps the extras', async () => {
    await patch(photoId, { category_ids: [partyId, foodId] });
    await setFlag('multiCategory', false);
    expect((await patch(photoId, { category_ids: [ownCategoryId] })).status).toBe(200);
    expect(await primaryOf(photoId)).toBe(ownCategoryId);
    expect(await extrasOf(photoId)).toEqual([foodId]);
    expect((await patch(photoId, { category_ids: [] })).status).toBe(200);
    expect(await extrasOf(photoId)).toEqual([foodId]);
  });

  it('a bulk removal keeps the automatic marker of photos it did not change', async () => {
    await patch(photoId, { category_ids: [partyId] });
    await patch(secondPhotoId, { category_ids: [foodId] });
    await db('photos').whereIn('id', [photoId, secondPhotoId]).update({ auto_categorized: true });
    expect((await bulk([photoId, secondPhotoId], { remove_category_id: partyId })).status).toBe(200);
    const auto = async (id) => Boolean(Number((await db('photos').where({ id }).first()).auto_categorized));
    expect(await auto(photoId)).toBe(false);
    expect(await auto(secondPhotoId)).toBe(true);
  });

  it('deleting a trashed photo\'s primary category moves its next one up', async () => {
    const temp = unwrap(await db('photo_categories').insert({
      event_id: eventId, name: 'Temp', slug: 'mc-temp', is_global: false, created_at: new Date().toISOString(),
    }).returning('id'));
    await patch(photoId, { category_ids: [temp, foodId] });
    await db('photos').where({ id: photoId }).update({ deleted_at: new Date().toISOString() });
    try {
      expect((await auth(request(app).delete(`/api/admin/categories/${temp}`))).status).toBe(200);
      expect(await primaryOf(photoId)).toBe(foodId);
      expect(await extrasOf(photoId)).toEqual([]);
    } finally {
      await db('photos').where({ id: photoId }).update({ deleted_at: null });
    }
  });

  it('turning several categories back on gives a photo without a primary its oldest extra', async () => {
    await patch(photoId, { category_ids: [partyId, foodId, ownCategoryId] });
    await setFlag('multiCategory', false);
    await patch(photoId, { category_id: null });
    expect(await primaryOf(photoId)).toBeNull();
    const res = await auth(request(app).put('/api/admin/feature-flags')).send({ multiCategory: true });
    expect(res.status).toBe(200);
    expect(await primaryOf(photoId)).toBe(foodId);
    expect(await extrasOf(photoId)).toEqual([ownCategoryId]);
  });

  it('a category-filtered export includes photos that carry it as an extra', async () => {
    await patch(photoId, { category_ids: [partyId, foodId] });
    const res = await auth(request(app).post(`/api/admin/photo-export/${eventId}/export`))
      .send({ format: 'json', filter: { category_id: foodId } });
    expect(res.status).toBe(200);
    const body = typeof res.body === 'object' && res.body.photos ? res.body : JSON.parse(res.text);
    expect(body.photos.map((p) => p.id)).toEqual([photoId]);
  });

  // Codex review round 2.
  it('refuses ids that only coerce to numbers', async () => {
    for (const bad of [true, [partyId], '1e3', 2147483648]) {
      expect((await patch(photoId, { category_ids: [bad] })).status).toBe(400);
    }
    expect((await bulk([photoId], { add_category_id: true })).status).toBe(400);
  });

  // Codex review of PR 2794: one bound for PATCH, uploads and v1.
  it('takes at most 50 categories per photo', async () => {
    const many = [];
    for (let i = 0; i < 50; i += 1) {
      many.push(unwrap(await db('photo_categories').insert({
        event_id: eventId, name: `Bulk ${i}`, slug: `mc-bulk-${i}`, is_global: false, created_at: new Date().toISOString(),
      }).returning('id')));
    }
    const refused = await patch(photoId, { category_ids: [partyId, ...many] });
    expect(refused.status).toBe(400);
    expect(refused.body.code).toBe('TOO_MANY_CATEGORIES');
    expect((await patch(photoId, { category_ids: many })).status).toBe(200);
    expect((await extrasOf(photoId)).length).toBe(49);
    await db('photo_extra_categories').del();
    await db('photo_categories').whereIn('id', many).del();
  }, 60000);


  // Codex review of PR 2794: an automatic extra that moves up stays automatic.
  it('a bulk removal moves an automatic extra up as an automatic primary', async () => {
    await patch(photoId, { category_id: partyId });
    await db('photo_extra_categories').insert({ photo_id: photoId, category_id: foodId, event_id: eventId, auto_assigned: true });
    expect((await bulk([photoId], { remove_category_id: partyId })).status).toBe(200);
    const row = await db('photos').where({ id: photoId }).first();
    expect(Number(row.category_id)).toBe(foodId);
    expect(Boolean(Number(row.auto_categorized))).toBe(true);
  });

  it('adding or removing an extra leaves an automatic primary automatic', async () => {
    await patch(photoId, { category_id: partyId });
    await db('photos').where({ id: photoId }).update({ auto_categorized: true });
    await bulk([photoId], { add_category_id: foodId });
    await bulk([photoId], { remove_category_id: foodId });
    expect(Boolean(Number((await db('photos').where({ id: photoId }).first()).auto_categorized))).toBe(true);
  });
});
