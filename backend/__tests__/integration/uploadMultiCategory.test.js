/**
 * Uploads with several categories (issue 2742): the admin multipart upload,
 * the chunked upload and the API v1 upload take `category_ids` — the first
 * the primary, the rest extra categories — validated as PATCH category_ids
 * is. With multiCategory off one id is the most they take (409 otherwise),
 * and `category_id` keeps working unchanged.
 */

process.env.NODE_ENV = 'test';
process.env.JWT_SECRET = process.env.JWT_SECRET || 'upload-multi-category-secret';
const request = require('supertest');
const express = require('express');
const jwt = require('jsonwebtoken');
const sharp = require('sharp');

const { bootCrmDb, seedMinimal } = require('./helpers/crmDb');

jest.mock('../../src/services/downloadZipService', () => ({ invalidate: jest.fn() }));

describe('uploads with several categories (issue 2742)', () => {
  let db; let cleanup; let app; let adminToken; let apiToken; let jpeg;
  let event; let otherEvent; let party; let food; let ceremony; let folder; let foreign;
  let counter = 0;
  const idOf = (rows) => Number(rows[0]?.id ?? rows[0]);

  async function makeEvent() {
    counter += 1;
    const slug = `upload-multi-${counter}`;
    const id = idOf(await db('events').insert({
      slug, event_type: 'wedding', event_name: `Upload Multi ${counter}`, event_date: '2026-10-12',
      host_email: 'host@example.com', admin_email: 'admin@example.com', password_hash: 'x',
      share_link: `/gallery/${slug}/share`, share_token: `upload-multi-share-${counter}`,
      expires_at: new Date(Date.now() + 7 * 24 * 3600 * 1000).toISOString(),
      is_active: 1, is_archived: 0, is_draft: 0, created_at: new Date().toISOString(),
    }).returning('id'));
    return db('events').where({ id }).first();
  }
  const category = async (eventId, name, extra = {}) => idOf(await db('photo_categories').insert({
    event_id: eventId, name, slug: `um-${name.toLowerCase()}-${eventId}`, is_global: false, ...extra,
  }).returning('id'));

  async function setFlag(key, value) {
    await db('feature_flags').where({ key }).update({ value });
    require('../../src/middleware/requireFeatureFlag').invalidateFeatureFlagCache();
  }

  const latestPhoto = async (ev) => db('photos').where({ event_id: ev.id }).orderBy('id', 'desc').first();
  const extrasOf = async (photoId) => (await db('photo_extra_categories').where({ photo_id: photoId }).orderBy('id')
    .pluck('category_id')).map(Number);
  const photoCount = async (ev) => Number((await db('photos').where({ event_id: ev.id }).count('id as c').first()).c);

  const adminUpload = (ev, fields = {}) => {
    let req = request(app).post(`/api/admin/photos/${ev.id}/upload`).set('Authorization', `Bearer ${adminToken}`);
    for (const [name, value] of fields) req = req.field(name, value);
    return req.attach('photos', jpeg, { filename: `a-${Math.random()}.jpg`, contentType: 'image/jpeg' });
  };
  const chunked = async (ev, body = {}) => {
    const base = `/api/admin/photos/${ev.id}/chunked-upload`;
    const init = await request(app).post(`${base}/init`).set('Authorization', `Bearer ${adminToken}`)
      .send({ filename: 'large.jpg', fileSize: jpeg.length });
    expect(init.status).toBe(200);
    await request(app).post(`${base}/${init.body.uploadId}/chunk/0`).set('Authorization', `Bearer ${adminToken}`)
      .set('Content-Type', 'application/octet-stream').send(jpeg);
    return request(app).post(`${base}/${init.body.uploadId}/complete`).set('Authorization', `Bearer ${adminToken}`).send(body);
  };
  const v1Upload = (ev, fields = []) => {
    let req = request(app).post(`/api/v1/events/${ev.id}/photos`).set('Authorization', `Bearer ${apiToken}`);
    for (const [name, value] of fields) req = req.field(name, value);
    return req.attach('photo', jpeg, { filename: 'api.jpg', contentType: 'image/jpeg' });
  };

  beforeAll(async () => {
    ({ db, cleanup } = await bootCrmDb());
    const { adminId } = await seedMinimal(db);
    const superRole = await db('roles').where({ name: 'super_admin' }).first();
    await db('admin_users').where({ id: adminId }).update({ role_id: superRole.id, is_active: 1 });
    adminToken = jwt.sign({ id: adminId, username: 'tester', type: 'admin', loginTime: Date.now() },
      process.env.JWT_SECRET, { expiresIn: '1h', issuer: 'picpeak-auth' });
    const issued = require('../../src/middleware/apiTokenAuth').generateApiToken();
    await db('api_tokens').insert({ name: 'Multi', hashed_token: issued.hashed, scopes: 'write', created_by: adminId });
    apiToken = issued.plaintext;
    jpeg = await sharp({ create: { width: 32, height: 24, channels: 3, background: { r: 10, g: 120, b: 200 } } }).jpeg().toBuffer();

    event = await makeEvent();
    otherEvent = await makeEvent();
    party = await category(event.id, 'Party');
    food = await category(event.id, 'Food');
    ceremony = await category(event.id, 'Ceremony');
    folder = await category(event.id, 'Friday', { is_folder: true });
    foreign = await category(otherEvent.id, 'Foreign');

    app = express();
    app.use(express.json());
    app.use('/api/admin/photos', require('../../src/routes/adminPhotos'));
    app.use('/api/v1', require('../../src/routes/v1/events'));
  }, 120000);

  afterAll(async () => {
    require('../../src/services/chunkedUploadService').stop();
    if (cleanup) await cleanup();
  });

  beforeEach(async () => {
    await setFlag('separateFolders', true);
    await setFlag('multiCategory', true);
  });

  describe('admin multipart upload', () => {
    it('takes a JSON array: the first is the primary, the rest extras', async () => {
      const res = await adminUpload(event, [['category_ids', JSON.stringify([party, food, ceremony, food])]]);
      expect(res.status).toBe(202);
      const photo = await latestPhoto(event);
      expect(Number(photo.category_id)).toBe(party);
      expect(await extrasOf(photo.id)).toEqual([food, ceremony]);
      expect(res.body.photos[0].category_ids).toEqual([party, food, ceremony]);
    });

    it('takes repeated fields', async () => {
      const res = await adminUpload(event, [['category_ids', String(food)], ['category_ids', String(party)]]);
      expect(res.status).toBe(202);
      const photo = await latestPhoto(event);
      expect(Number(photo.category_id)).toBe(food);
      expect(await extrasOf(photo.id)).toEqual([party]);
    });

    it('refuses a folder, another event\'s category and junk, storing nothing', async () => {
      const before = await photoCount(event);
      for (const ids of [[party, folder], [foreign], ['1e3'], 'not json [']) {
        const res = await adminUpload(event, [['category_ids', typeof ids === 'string' ? ids : JSON.stringify(ids)]]);
        expect(res.status).toBe(400);
      }
      expect(await photoCount(event)).toBe(before);
    });

    it('refuses a category_id that is not the first of category_ids', async () => {
      const res = await adminUpload(event, [['category_id', String(food)], ['category_ids', JSON.stringify([party])]]);
      expect(res.status).toBe(400);
    });

    it('category_id alone keeps working, with no extras', async () => {
      const res = await adminUpload(event, [['category_id', String(ceremony)]]);
      expect(res.status).toBe(202);
      const photo = await latestPhoto(event);
      expect(Number(photo.category_id)).toBe(ceremony);
      expect(await extrasOf(photo.id)).toEqual([]);
    });

    it('with multiCategory off refuses several and takes one', async () => {
      await setFlag('multiCategory', false);
      const before = await photoCount(event);
      const refused = await adminUpload(event, [['category_ids', JSON.stringify([party, food])]]);
      expect(refused.status).toBe(409);
      expect(refused.body.code).toBe('MULTI_CATEGORY_DISABLED');
      expect(await photoCount(event)).toBe(before);

      const one = await adminUpload(event, [['category_ids', JSON.stringify([food])]]);
      expect(one.status).toBe(202);
      const photo = await latestPhoto(event);
      expect(Number(photo.category_id)).toBe(food);
      expect(await extrasOf(photo.id)).toEqual([]);
    });
  });

  describe('chunked upload', () => {
    it('takes a JSON body array', async () => {
      const res = await chunked(event, { category_ids: [ceremony, party] });
      expect(res.status).toBe(200);
      const photo = await latestPhoto(event);
      expect(Number(photo.category_id)).toBe(ceremony);
      expect(await extrasOf(photo.id)).toEqual([party]);
    });

    it('refuses a folder, and several with multiCategory off', async () => {
      expect((await chunked(event, { category_ids: [folder] })).status).toBe(400);
      await setFlag('multiCategory', false);
      const res = await chunked(event, { category_ids: [ceremony, party] });
      expect(res.status).toBe(409);
      expect(res.body.code).toBe('MULTI_CATEGORY_DISABLED');
    });
  });

  describe('API v1 upload', () => {
    it('takes category_ids as JSON text', async () => {
      const res = await v1Upload(event, [['category_ids', JSON.stringify([food, ceremony])]]);
      expect(res.status).toBe(201);
      expect(res.body.category_id).toBe(food);
      expect(res.body.category_ids).toEqual([food, ceremony]);
      expect(await extrasOf(res.body.id)).toEqual([ceremony]);
    });

    // Codex review: the bounded multipart parser took two text fields, so
    // category_ids beside category_id was refused before the route ran.
    it('takes category_ids beside category_id', async () => {
      const res = await v1Upload(event, [['category_id', String(food)], ['category_ids', JSON.stringify([food, ceremony, party])]]);
      expect(res.status).toBe(201);
      expect(res.body.category_ids).toEqual([food, ceremony, party]);
    });

    it('refuses another event\'s category, a folder, and several with multiCategory off', async () => {
      expect((await v1Upload(event, [['category_ids', JSON.stringify([food, foreign])]])).status).toBe(400);
      expect((await v1Upload(event, [['category_ids', JSON.stringify([folder])]])).status).toBe(400);
      await setFlag('multiCategory', false);
      const res = await v1Upload(event, [['category_ids', JSON.stringify([food, ceremony])]]);
      expect(res.status).toBe(409);
      expect(res.body.code).toBe('MULTI_CATEGORY_DISABLED');
      const one = await v1Upload(event, [['category_ids', JSON.stringify([ceremony])]]);
      expect(one.status).toBe(201);
      expect(await extrasOf(one.body.id)).toEqual([]);
    });
  });
});
