/**
 * GET /api/v1/events/:id/categories (photo-booth integration request).
 *
 * The v1 upload takes an optional category_id; this route lists exactly the
 * ids that upload accepts for the event: the event's own categories and the
 * global ones. Pinned here: scope and event access as on the other v1 event
 * routes, the response shape, and that the list and the upload agree.
 */

const path = require('path');
const fs = require('fs');
const os = require('os');

process.env.NODE_ENV = 'test';
process.env.TEST_DATABASE_PATH = path.join(
  fs.mkdtempSync(path.join(os.tmpdir(), 'picpeak-v1cat-')), 'db.sqlite',
);
process.env.JWT_SECRET = process.env.JWT_SECRET || 'v1cat-test-secret';
process.env.STORAGE_PATH = fs.mkdtempSync(path.join(os.tmpdir(), 'picpeak-v1cat-storage-'));

const request = require('supertest');
const express = require('express');
const bcrypt = require('bcrypt');
const sharp = require('sharp');

const { bootCrmDb, seedMinimal } = require('../integration/helpers/crmDb');
const { generateApiToken } = require('../../src/middleware/apiTokenAuth');

describe('GET /api/v1/events/:id/categories', () => {
  let db; let cleanup; let app; let jpeg;
  let readToken; let writeToken; let passwordsOnlyToken; let superToken;
  let ownEvent; let foreignEvent;
  let boothId; let videosFolderId; let foreignCategoryId; let globalId;

  const insertId = (r) => r[0]?.id ?? r[0];

  const mkAdmin = async (username, roleName) => {
    const role = await db('roles').where({ name: roleName }).first();
    return insertId(await db('admin_users').insert({
      username,
      email: `${username}@example.com`,
      password_hash: await bcrypt.hash('Passw0rd!', 4),
      role_id: role.id,
      is_active: 1,
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    }).returning('id'));
  };

  const mkToken = async (adminId, scopes) => {
    const { plaintext, hashed } = generateApiToken();
    await db('api_tokens').insert({
      name: `tok-${adminId}-${scopes}`,
      hashed_token: hashed,
      scopes,
      created_by: adminId,
      created_at: new Date().toISOString(),
    });
    return plaintext;
  };

  const mkEvent = async (slug, createdBy) => {
    const id = insertId(await db('events').insert({
      slug,
      event_type: 'wedding',
      event_name: slug,
      event_date: '2026-08-01',
      host_email: 'h@example.com',
      admin_email: 'a@example.com',
      password_hash: 'x',
      share_token: `${slug}-share-token`,
      share_link: `/gallery/${slug}/${slug}-share-token`,
      created_by: createdBy,
      expires_at: new Date(Date.now() + 7 * 864e5).toISOString(),
      is_active: 1, is_archived: 0, is_draft: 0,
      created_at: new Date().toISOString(),
    }).returning('id'));
    await fs.promises.mkdir(path.join(process.env.STORAGE_PATH, 'events', 'active', slug), { recursive: true });
    return { id, slug };
  };

  const mkCategory = async (fields) => insertId(await db('photo_categories').insert({
    is_global: 0, is_folder: 0, created_at: new Date().toISOString(), ...fields,
  }).returning('id'));

  const list = (eventId, token) => request(app)
    .get(`/api/v1/events/${eventId}/categories`)
    .set('Authorization', `Bearer ${token}`);

  const upload = (eventId, categoryId, name) => request(app)
    .post(`/api/v1/events/${eventId}/photos`)
    .set('Authorization', `Bearer ${writeToken}`)
    .field('category_id', String(categoryId))
    .attach('photo', jpeg, name);

  beforeAll(async () => {
    ({ db, cleanup } = await bootCrmDb());
    await seedMinimal(db);

    const editorId = await mkAdmin('booth-editor', 'editor');
    const superId = await mkAdmin('booth-root', 'super_admin');
    readToken = await mkToken(editorId, 'read');
    writeToken = await mkToken(editorId, 'write');
    passwordsOnlyToken = await mkToken(editorId, 'gallery_passwords:read');
    superToken = await mkToken(superId, 'read');

    ownEvent = await mkEvent('booth-own', editorId);
    foreignEvent = await mkEvent('booth-foreign', superId);

    globalId = await mkCategory({ name: 'Ceremony', slug: 'ceremony', is_global: 1, display_order: 1 });
    boothId = await mkCategory({ name: 'Photo booth', slug: 'photo-booth', event_id: ownEvent.id });
    videosFolderId = await mkCategory({ name: 'Videos', slug: 'videos', event_id: ownEvent.id, is_folder: 1 });
    foreignCategoryId = await mkCategory({ name: 'Other gallery', slug: 'other-gallery', event_id: foreignEvent.id });

    await db('content_translations').insert({
      event_id: ownEvent.id, entity_type: 'category', entity_id: boothId, field: 'name',
      language: 'de', text: 'Fotobox', created_at: new Date().toISOString(),
    });

    jpeg = await sharp({ create: { width: 16, height: 12, channels: 3, background: { r: 200, g: 40, b: 40 } } })
      .jpeg().toBuffer();

    app = express();
    app.use(express.json());
    app.use('/api/v1', require('../../src/routes/v1/events'));
  }, 120000);

  afterAll(async () => { if (cleanup) await cleanup(); });

  it('lists the event\'s own and the global categories for a read token', async () => {
    const res = await list(ownEvent.id, readToken);

    expect(res.status).toBe(200);
    const byId = new Map(res.body.categories.map((c) => [c.id, c]));
    expect(byId.get(boothId)).toEqual({
      id: boothId, name: 'Photo booth', slug: 'photo-booth', is_folder: false,
      parent_id: null, scope: 'event', name_translations: { de: 'Fotobox' },
    });
    expect(byId.get(videosFolderId)).toEqual({
      id: videosFolderId, name: 'Videos', slug: 'videos', is_folder: true,
      parent_id: null, scope: 'event', name_translations: {},
    });
    expect(byId.get(globalId)).toMatchObject({ name: 'Ceremony', slug: 'ceremony', is_folder: false, scope: 'global' });
    expect(byId.has(foreignCategoryId)).toBe(false);

    // Every global category on the instance is listed, nothing else.
    const globals = (await db('photo_categories').where('is_global', 1).pluck('id')).map(Number);
    expect([...byId.keys()].sort((a, b) => a - b))
      .toEqual([...globals, boothId, videosFolderId].sort((a, b) => a - b));
    for (const category of res.body.categories) {
      expect(Object.keys(category).sort())
        .toEqual(['id', 'is_folder', 'name', 'name_translations', 'parent_id', 'scope', 'slug']);
    }
  });

  it('refuses a token without the read scope', async () => {
    const res = await list(ownEvent.id, passwordsOnlyToken);
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('INSUFFICIENT_SCOPE');
  });

  it('refuses a request without a token', async () => {
    const res = await request(app).get(`/api/v1/events/${ownEvent.id}/categories`);
    expect(res.status).toBe(401);
  });

  it('answers a foreign event as the other v1 event routes do', async () => {
    const res = await list(foreignEvent.id, readToken);
    const shareLink = await request(app)
      .get(`/api/v1/events/${foreignEvent.id}/share-link`)
      .set('Authorization', `Bearer ${readToken}`);
    expect(res.status).toBe(403);
    expect(res.status).toBe(shareLink.status);
    expect(res.body).toEqual(shareLink.body);
    expect(JSON.stringify(res.body)).not.toContain('Other gallery');
  });

  it('answers 404 for an unknown or malformed event id', async () => {
    expect((await list(999999, superToken)).status).toBe(404);
    expect((await list(999999, readToken)).status).toBe(404);
    expect((await list('1e1', readToken)).status).toBe(404);
  });

  it('lists exactly the ids the upload accepts', async () => {
    const res = await list(ownEvent.id, writeToken);
    expect(res.status).toBe(200);

    for (const [i, category] of res.body.categories.entries()) {
      const up = await upload(ownEvent.id, category.id, `listed-${i}.jpg`);
      expect(up.status).toBe(201);
      const photo = await db('photos').where({ id: up.body.id }).first();
      if (category.is_folder) expect(Number(photo.folder_id)).toBe(category.id);
      else expect(Number(photo.category_id)).toBe(category.id);
    }

    const listed = new Set(res.body.categories.map((c) => c.id));
    expect(listed.has(foreignCategoryId)).toBe(false);
    const refused = await upload(ownEvent.id, foreignCategoryId, 'unlisted.jpg');
    expect(refused.status).toBe(400);
    expect(refused.body.error).toMatch(/out-of-scope category_id/);
  }, 60000);
});
