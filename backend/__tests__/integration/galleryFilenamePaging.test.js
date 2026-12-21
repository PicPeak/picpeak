'use strict';

/**
 * A filename-sorted gallery pages in the order the browser shows it: by the
 * displayed name (camera original, else the stored name), name before
 * extension, digit runs as numbers, videos first when the gallery asks.
 */

const crypto = require('crypto');
const { bootCrmDb } = require('./helpers/crmDb');

jest.setTimeout(120000);

let db; let cleanup; let event;
const ORIGINALS = ['image-0015.jpg', 'image-0014_1.jpg', 'IMG_10.jpg', 'image-0014.jpg', 'IMG_9.jpg', 'image-0014-2.jpg'];
const EXPECTED = ['image-0014.jpg', 'image-0014_1.jpg', 'image-0014-2.jpg', 'image-0015.jpg', 'IMG_9.jpg', 'IMG_10.jpg'];

async function page(query) {
  const { getGalleryPhotos } = require('../../src/services/galleryQueryService');
  const fresh = await db('events').where({ id: event.id }).first();
  return getGalleryPhotos({ event: fresh, slug: fresh.slug, query: { sort: 'filename', ...query },
    identity: { guestIdentifier: 'paging-test' }, accessLevel: 'guest' });
}
const names = (payload) => payload.photos.map((p) => p.original_filename);

beforeAll(async () => {
  ({ db, cleanup } = await bootCrmDb());
  const slug = `paging-${crypto.randomUUID()}`;
  const [row] = await db('events').insert({
    slug, event_name: 'Paging', event_type: 'wedding', event_date: '2026-10-01',
    host_email: 'host@example.test', admin_email: 'admin@example.test', password_hash: 'x',
    share_link: `/gallery/${slug}/share`, share_token: crypto.randomUUID(),
    expires_at: new Date(Date.now() + 30 * 864e5).toISOString(), is_active: 1, is_archived: 0, is_draft: 0,
    require_password: 0, allow_downloads: 1,
  }).returning('id');
  event = { id: typeof row === 'object' ? row.id : row, slug };
  // Stored names deliberately sort the other way round, so the test fails
  // if the order still comes from photos.filename.
  for (const [index, original] of ORIGINALS.entries()) {
    await db('photos').insert({ event_id: event.id, filename: `${String(99 - index).padStart(3, '0')}-${crypto.randomUUID()}.jpg`,
      original_filename: original, path: `private/${index}.jpg`, type: 'individual', media_type: 'image',
      mime_type: 'image/jpeg', processing_status: 'complete' });
  }
});
afterAll(async () => { if (cleanup) await cleanup(); });

test('pages follow the displayed name, name before extension', async () => {
  const first = await page({ order: 'asc', limit: 4, page: 1 });
  const second = await page({ order: 'asc', limit: 4, page: 2 });
  expect([...names(first), ...names(second)]).toEqual(EXPECTED);
  expect(first.pagination).toMatchObject({ total: 6, has_more: true });
  expect(second.pagination.has_more).toBe(false);
});

test('descending reverses it, and an unpaged list is sorted the same way', async () => {
  expect(names(await page({ order: 'desc', limit: 3, page: 1 }))).toEqual([...EXPECTED].reverse().slice(0, 3));
  expect(names(await page({ order: 'asc' }))).toEqual(EXPECTED);
});

test('videos come first when the gallery asks, the name order within each group', async () => {
  await db('photos').where({ event_id: event.id, original_filename: 'IMG_10.jpg' }).update({ media_type: 'video', mime_type: 'video/mp4' });
  await db('photos').where({ event_id: event.id, original_filename: 'image-0015.jpg' }).update({ media_type: 'video', mime_type: 'video/mp4' });
  await db('events').where({ id: event.id }).update({ videos_first: true });
  try {
    expect(names(await page({ order: 'asc', limit: 3, page: 1 }))).toEqual(['image-0015.jpg', 'IMG_10.jpg', 'image-0014.jpg']);
    // Videos stay first in descending order too, as the SQL order did.
    expect(names(await page({ order: 'desc', limit: 2, page: 1 }))).toEqual(['IMG_10.jpg', 'image-0015.jpg']);
  } finally {
    await db('events').where({ id: event.id }).update({ videos_first: false });
    await db('photos').where({ event_id: event.id }).update({ media_type: 'image', mime_type: 'image/jpeg' });
  }
});

test('a page past the end is empty', async () => {
  const payload = await page({ order: 'asc', limit: 4, page: 3 });
  expect(payload.photos).toEqual([]);
  expect(payload.pagination.total).toBe(6);
});

test('equal names keep the newest upload first in both directions, as the browser receives them', async () => {
  const twins = [];
  for (const [index, uploaded] of ['2026-08-01T10:00:00Z', '2026-08-03T10:00:00Z', '2026-08-02T10:00:00Z'].entries()) {
    const [row] = await db('photos').insert({ event_id: event.id, filename: `twin-${index}-${crypto.randomUUID()}.jpg`,
      original_filename: 'AAA_0001.jpg', path: `private/twin-${index}.jpg`, type: 'individual', media_type: 'image',
      mime_type: 'image/jpeg', processing_status: 'complete', uploaded_at: uploaded }).returning('id');
    twins.push(typeof row === 'object' ? row.id : row);
  }
  try {
    const newestFirst = [twins[1], twins[2], twins[0]];
    const ids = (payload) => payload.photos.map((p) => p.id).filter((id) => twins.includes(id));
    // Split over a page boundary on purpose.
    const asc = [...ids(await page({ order: 'asc', limit: 2, page: 1 })), ...ids(await page({ order: 'asc', limit: 2, page: 2 }))];
    expect(asc).toEqual(newestFirst);
    expect(ids(await page({ order: 'desc' }))).toEqual(newestFirst);
  } finally {
    await db('photos').whereIn('id', twins).del();
  }
});
