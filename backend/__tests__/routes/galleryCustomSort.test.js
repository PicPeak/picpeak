/**
 * The photographer's order (migration 406, photos.sort_order).
 *
 * `?sort=custom` returns arranged photos by sort_order, then photos not
 * arranged yet (sort_order NULL, e.g. new uploads) oldest upload first; the
 * `order` param does not flip it. The gallery payload carries sort_order so
 * the browser sorts the same way, and an event may default to it
 * ('custom_asc').
 */

const path = require('path');
const fs = require('fs');
const os = require('os');

process.env.NODE_ENV = 'test';
process.env.TEST_DATABASE_PATH = path.join(
  fs.mkdtempSync(path.join(os.tmpdir(), 'picpeak-customsort-')), 'db.sqlite',
);
process.env.JWT_SECRET = process.env.JWT_SECRET || 'customsort-test-secret';
process.env.STORAGE_PATH = fs.mkdtempSync(path.join(os.tmpdir(), 'picpeak-customsort-storage-'));

const request = require('supertest');
const express = require('express');
const cookieParser = require('cookie-parser');
const { bootCrmDb, seedMinimal } = require('../integration/helpers/crmDb');

const SLUG = 'customsort-gallery';

describe("photographer's order (sort=custom)", () => {
  let db; let cleanup; let app; let eventId;

  const addPhoto = async (filename, sortOrder, uploadedAt, extra = {}) => {
    const row = await db('photos').insert({
      event_id: eventId,
      filename,
      path: `${SLUG}/${filename}`,
      type: 'individual',
      sort_order: sortOrder,
      uploaded_at: uploadedAt,
      ...extra,
    }).returning('id');
    return row[0]?.id ?? row[0];
  };

  const ordered = async (query) => {
    const res = await request(app).get(`/api/gallery/${SLUG}/photos?${query}`);
    expect(res.status).toBe(200);
    return res.body;
  };

  beforeAll(async () => {
    ({ db, cleanup } = await bootCrmDb());
    await seedMinimal(db);

    const ev = await db('events').insert({
      slug: SLUG,
      event_type: 'wedding',
      event_name: 'Custom Sort',
      event_date: '2026-08-01',
      host_email: 'h@example.com',
      admin_email: 'a@example.com',
      password_hash: 'x',
      share_link: `/gallery/${SLUG}/s`,
      share_token: 'customsort-share',
      expires_at: new Date(Date.now() + 7 * 864e5).toISOString(),
      is_active: 1,
      is_archived: 0,
      is_draft: 0,
      require_password: 0,
      default_photo_sort: 'custom_asc',
      created_at: new Date().toISOString(),
    }).returning('id');
    eventId = ev[0]?.id ?? ev[0];

    app = express();
    app.use(express.json());
    app.use(cookieParser());
    app.use('/api/gallery', require('../../src/routes/gallery'));
  }, 120000);

  afterAll(async () => { if (cleanup) await cleanup(); });

  beforeEach(async () => { await db('photos').where({ event_id: eventId }).del(); });

  test('migration 406 added the column', async () => {
    expect(await db.schema.hasColumn('photos', 'sort_order')).toBe(true);
  });

  test('arranged photos come in sort_order, whatever their upload time', async () => {
    await addPhoto('vows.jpg', 3, '2026-01-01 09:00:00');
    await addPhoto('ring.jpg', 1, '2026-01-01 12:00:00');
    await addPhoto('walk.jpg', 2, '2026-01-01 08:00:00');

    const body = await ordered('sort=custom');
    expect(body.photos.map((p) => p.filename)).toEqual(['ring.jpg', 'walk.jpg', 'vows.jpg']);
    expect(body.photos.map((p) => p.sort_order)).toEqual([1, 2, 3]);
  });

  test('photos not arranged yet follow, oldest upload first, and order= does not flip it', async () => {
    await addPhoto('new-late.jpg', null, '2026-03-01 10:00:00');
    await addPhoto('second.jpg', 2, '2026-01-01 10:00:00');
    await addPhoto('new-early.jpg', null, '2026-02-01 10:00:00');
    await addPhoto('first.jpg', 1, '2026-01-01 11:00:00');

    const expected = ['first.jpg', 'second.jpg', 'new-early.jpg', 'new-late.jpg'];
    expect((await ordered('sort=custom&order=asc')).photos.map((p) => p.filename)).toEqual(expected);
    expect((await ordered('sort=custom&order=desc')).photos.map((p) => p.filename)).toEqual(expected);
  });

  test('pages follow the same order', async () => {
    for (let i = 1; i <= 5; i += 1) await addPhoto(`p${i}.jpg`, 6 - i, `2026-01-0${i} 10:00:00`);
    const page1 = await ordered('sort=custom&limit=2&page=1');
    const page2 = await ordered('sort=custom&limit=2&page=2');
    expect([...page1.photos, ...page2.photos].map((p) => p.filename)).toEqual(['p5.jpg', 'p4.jpg', 'p3.jpg', 'p2.jpg']);
  });

  test('other sorts ignore sort_order, and the payload reports the event default', async () => {
    await addPhoto('a.jpg', 2, '2026-01-01 10:00:00');
    await addPhoto('b.jpg', 1, '2026-01-02 10:00:00');

    const body = await ordered('sort=upload_date&order=desc');
    expect(body.photos.map((p) => p.filename)).toEqual(['b.jpg', 'a.jpg']);
    expect(body.event.default_photo_sort).toBe('custom_asc');
  });
});
