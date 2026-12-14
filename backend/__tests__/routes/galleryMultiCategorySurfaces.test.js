/**
 * Several categories per photo (issue 2742) on the gallery surfaces that
 * used to read the primary category only:
 *
 * - per-category download permission: a photo carrying an extra category
 *   with downloads off is not downloadable (single, Download All, a
 *   selection, the payload's flags), the most restrictive wins;
 * - a slideshow pinned to a filter category shows the photos carrying it as
 *   an extra too (list, /session and /state counts, the media grant).
 *
 * With multiCategory off every one of them reads the primary only again.
 */

const { Readable } = require('stream');

const CACHED_KEY = 'zips/prebuilt-multi-category.zip';
const mockCachedBody = Buffer.from('PREBUILT-ZIP-WITH-EVERY-PHOTO');

const mockStorage = {
  kind: () => 'local',
  stat: jest.fn(async () => ({ size: 8 })),
  get: jest.fn(async (key) => Readable.from([key === CACHED_KEY ? mockCachedBody : Buffer.from('photo-bytes')])),
  getRange: jest.fn(),
  delete: jest.fn(async () => undefined),
  exists: jest.fn(async () => true),
};

jest.mock('../../src/services/storage', () => ({
  getStorage: () => mockStorage,
  initStorage: async () => mockStorage,
}));

const request = require('supertest');
const express = require('express');
const cookieParser = require('cookie-parser');
const jwt = require('jsonwebtoken');
const { bootCrmDb, seedMinimal } = require('../integration/helpers/crmDb');

process.env.JWT_SECRET = process.env.JWT_SECRET || 'multi-category-surfaces-secret';

const SLUG = 'multi-cat-surfaces';
const LINK = 'd'.repeat(64);

describe('several categories per photo on the gallery surfaces (issue 2742)', () => {
  let db; let cleanup; let app; let downloadZipService; let eventId;
  let blockedPhoto; let openPhoto; let pinnedExtraPhoto; let pinnedPrimaryPhoto;

  const unwrap = (rows) => (typeof rows[0] === 'object' && rows[0] !== null ? rows[0].id : rows[0]);
  const guestToken = () => jwt.sign(
    { eventId, eventSlug: SLUG, type: 'gallery' },
    process.env.JWT_SECRET,
    { expiresIn: '1h', issuer: 'picpeak-auth' },
  );
  const asBuffer = (req) => req.buffer(true).parse((response, cb) => {
    const chunks = [];
    response.on('data', (c) => chunks.push(c));
    response.on('end', () => cb(null, Buffer.concat(chunks)));
  });
  const readKeys = () => mockStorage.get.mock.calls.map(([key]) => String(key));
  const read = (name) => readKeys().some((key) => key.endsWith(name));

  async function setFlag(key, value) {
    await db('feature_flags').where({ key }).del();
    await db('feature_flags').insert({ key, value });
    require('../../src/middleware/requireFeatureFlag').invalidateFeatureFlagCache();
  }

  beforeAll(async () => {
    ({ db, cleanup } = await bootCrmDb());
    await seedMinimal(db);
    downloadZipService = require('../../src/services/downloadZipService');
    await setFlag('slideshow', true);

    eventId = unwrap(await db('events').insert({
      slug: SLUG,
      event_type: 'wedding',
      event_name: 'Multi Category Surfaces',
      event_date: '2026-08-01',
      host_email: 'host@example.com',
      admin_email: 'admin@example.com',
      password_hash: 'x',
      share_link: `/gallery/${SLUG}/share`,
      share_token: `${SLUG}-share`,
      show_share_token: LINK,
      expires_at: new Date(Date.now() + 7 * 24 * 3600 * 1000).toISOString(),
      is_active: 1,
      is_archived: 0,
      is_draft: 0,
      allow_downloads: 1,
      created_at: new Date().toISOString(),
    }).returning('id'));
    const category = async (name, allowDownloads = true) => unwrap(await db('photo_categories').insert({
      name, slug: `mcs-${name.toLowerCase()}`, event_id: eventId, is_global: false, allow_downloads: allowDownloads,
    }).returning('id'));
    const party = await category('Party');
    const restricted = await category('Private', false);
    const ceremony = await category('Ceremony');
    await db('events').where({ id: eventId }).update({ show_category_id: ceremony });

    const photo = async (filename, categoryId) => unwrap(await db('photos').insert({
      event_id: eventId, filename, path: `${SLUG}/${filename}`, thumbnail_path: `thumbnails/${filename}`,
      type: 'individual', category_id: categoryId, uploaded_at: new Date().toISOString(),
    }).returning('id'));
    blockedPhoto = await photo('blocked.jpg', party);
    openPhoto = await photo('open.jpg', party);
    pinnedExtraPhoto = await photo('pinned-extra.jpg', party);
    pinnedPrimaryPhoto = await photo('pinned-primary.jpg', ceremony);
    await db('photo_extra_categories').insert([
      { photo_id: blockedPhoto, category_id: restricted, event_id: eventId },
      { photo_id: pinnedExtraPhoto, category_id: ceremony, event_id: eventId },
    ]);

    app = express();
    app.use(express.json());
    app.use(cookieParser());
    app.use('/api/gallery', require('../../src/routes/gallery'));
  }, 180000);

  afterAll(async () => { if (cleanup) await cleanup(); });

  beforeEach(async () => {
    jest.restoreAllMocks();
    mockStorage.get.mockClear();
    jest.spyOn(downloadZipService, 'getZipInfo').mockResolvedValue({ key: CACHED_KEY, size: mockCachedBody.length });
    jest.spyOn(downloadZipService, 'generateZip').mockResolvedValue(undefined);
    await setFlag('separateFolders', true);
    await setFlag('multiCategory', true);
  });

  const payloadPhoto = async (id) => {
    const res = await request(app).get(`/api/gallery/${SLUG}/photos`).set('Authorization', `Bearer ${guestToken()}`);
    expect(res.status).toBe(200);
    return res.body.photos.find((p) => p.id === id);
  };
  const slideshowSession = async () => {
    const res = await request(app).get(`/api/gallery/${SLUG}/show/${LINK}/session`);
    expect(res.status).toBe(200);
    return res.body;
  };

  describe('download permission', () => {
    it('refuses the single download of a photo whose extra category has downloads off', async () => {
      const res = await request(app).get(`/api/gallery/${SLUG}/download/${blockedPhoto}`)
        .set('Authorization', `Bearer ${guestToken()}`);
      expect(res.status).toBe(403);
      expect(res.body.error).toBe('Downloads are disabled for this category');
    });

    it('leaves it out of Download All, which skips the prebuilt zip', async () => {
      const res = await asBuffer(request(app).get(`/api/gallery/${SLUG}/download-all`)
        .set('Authorization', `Bearer ${guestToken()}`));
      expect(res.status).toBe(200);
      expect(downloadZipService.getZipInfo).not.toHaveBeenCalled();
      expect(read('blocked.jpg')).toBe(false);
      expect(read('open.jpg')).toBe(true);
    });

    it('leaves it out of a selection', async () => {
      const res = await asBuffer(request(app).post(`/api/gallery/${SLUG}/download-selected`)
        .set('Authorization', `Bearer ${guestToken()}`)
        .send({ photo_ids: [blockedPhoto, openPhoto] }));
      expect(res.status).toBe(200);
      expect(read('blocked.jpg')).toBe(false);
      expect(read('open.jpg')).toBe(true);
    });

    it('flags it in the gallery payload', async () => {
      const blocked = await payloadPhoto(blockedPhoto);
      expect(blocked.category_allow_downloads).toBe(false);
      expect(blocked.url).toContain('/preview/');
      expect((await payloadPhoto(openPhoto)).category_allow_downloads).toBe(true);
    });

    it('a download job leaves it out too', async () => {
      const jobs = require('../../src/services/downloadJobService');
      const ids = async (multi) => (await jobs.photoQuery(eventId, [blockedPhoto, openPhoto], 'guest', [], multi)
        .select('photos.id')).map((r) => Number(r.id));
      expect(await ids(true)).toEqual([openPhoto]);
      expect((await ids(false)).sort()).toEqual([blockedPhoto, openPhoto].sort());
    });

    // Codex review: SQLite keeps a string the categories route accepted.
    it('reads a stored "false" as off, as the payload does', async () => {
      const restricted = (await db('photo_categories').where({ slug: 'mcs-private' }).first('id')).id;
      await db('photo_categories').where({ id: restricted }).update({ allow_downloads: 'false' });
      try {
        const res = await request(app).get(`/api/gallery/${SLUG}/download/${blockedPhoto}`)
          .set('Authorization', `Bearer ${guestToken()}`);
        expect(res.status).toBe(403);
        const jobs = require('../../src/services/downloadJobService');
        const ids = (await jobs.photoQuery(eventId, [blockedPhoto, openPhoto], 'guest', [], true).select('photos.id')).map((r) => Number(r.id));
        expect(ids).toEqual([openPhoto]);
      } finally {
        await db('photo_categories').where({ id: restricted }).update({ allow_downloads: 0 });
      }
    });

    describe('with multiCategory off', () => {
      beforeEach(() => setFlag('multiCategory', false));

      it('reads the primary category only', async () => {
        const single = await request(app).get(`/api/gallery/${SLUG}/download/${blockedPhoto}`)
          .set('Authorization', `Bearer ${guestToken()}`);
        expect(single.body?.error).not.toBe('Downloads are disabled for this category');
        expect((await payloadPhoto(blockedPhoto)).category_allow_downloads).toBe(true);

        const all = await asBuffer(request(app).get(`/api/gallery/${SLUG}/download-all`)
          .set('Authorization', `Bearer ${guestToken()}`));
        expect(all.status).toBe(200);
        // Nothing restricted any more: the prebuilt archive is served.
        expect(downloadZipService.getZipInfo).toHaveBeenCalled();
        expect(all.body.equals(mockCachedBody)).toBe(true);
      });

      it('is forced off by separateFolders off', async () => {
        await setFlag('multiCategory', true);
        await setFlag('separateFolders', false);
        expect((await payloadPhoto(blockedPhoto)).category_allow_downloads).toBe(true);
      });
    });
  });

  describe('slideshow pinned to a filter category', () => {
    it('shows the photos carrying it as an extra too', async () => {
      const session = await slideshowSession();
      expect(session.photo_count).toBe(2);
      const state = await request(app).get(`/api/gallery/${SLUG}/show/${LINK}/state`);
      expect(state.body.photo_count).toBe(2);

      const list = await request(app).get(`/api/gallery/${SLUG}/photos`).set('Authorization', `Bearer ${session.token}`);
      expect(list.status).toBe(200);
      expect(list.body.photos.map((p) => p.id).sort()).toEqual([pinnedExtraPhoto, pinnedPrimaryPhoto].sort());

      const thumb = await request(app).get(`/api/gallery/${SLUG}/thumbnail/${pinnedExtraPhoto}`)
        .set('Authorization', `Bearer ${session.token}`).redirects(0);
      expect(thumb.status).not.toBe(403);
      const outside = await request(app).get(`/api/gallery/${SLUG}/thumbnail/${openPhoto}`)
        .set('Authorization', `Bearer ${session.token}`).redirects(0);
      expect(outside.status).toBe(403);
    });

    it('is the primary only with multiCategory off', async () => {
      await setFlag('multiCategory', false);
      const session = await slideshowSession();
      expect(session.photo_count).toBe(1);
      const list = await request(app).get(`/api/gallery/${SLUG}/photos`).set('Authorization', `Bearer ${session.token}`);
      expect(list.body.photos.map((p) => p.id)).toEqual([pinnedPrimaryPhoto]);
      const thumb = await request(app).get(`/api/gallery/${SLUG}/thumbnail/${pinnedExtraPhoto}`)
        .set('Authorization', `Bearer ${session.token}`).redirects(0);
      expect(thumb.status).toBe(403);
    });
  });
});
