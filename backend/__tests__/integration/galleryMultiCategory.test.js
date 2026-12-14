/**
 * Several categories per photo in the gallery payload (issue 2742, step 2):
 * each photo lists every filter category it carries, a category held only
 * as an extra is listed among the gallery's categories, and the payload says
 * whether the filter takes several. With multiCategory off a photo is in its
 * primary category only.
 */

const fs = require('fs');
const path = require('path');
const os = require('os');

describe('gallery payload: several categories per photo', () => {
  let tmpDir; let db; let cleanup; let service; let eventId;
  let partyId; let foodId; let photoId; let otherPhotoId;

  const idOf = (r) => Number(r[0]?.id ?? r[0]);

  beforeAll(async () => {
    tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'picpeak-multi-cat-gallery-'));
    process.env.NODE_ENV = 'test';
    process.env.TEST_DATABASE_PATH = path.join(tmpDir, 'data', 'test.db');
    process.env.JWT_SECRET = 'multi-cat-gallery-test';
    await fs.promises.mkdir(path.dirname(process.env.TEST_DATABASE_PATH), { recursive: true });

    jest.resetModules();
    ({ db, cleanup } = await require('./helpers/crmDb').bootCrmDb());
    service = require('../../src/services/galleryQueryService');

    eventId = idOf(await db('events').insert({
      slug: 'mcg', event_type: 'other', event_name: 'Multi', event_date: '2026-07-03',
      host_email: 'h@example.com', admin_email: 'a@example.com', password_hash: 'x',
      share_link: '/gallery/mcg/s', share_token: 'mcg-share',
      expires_at: new Date(Date.now() + 30 * 864e5).toISOString(),
      is_active: 1, is_archived: 0, is_draft: 0, require_password: 0,
      created_at: new Date().toISOString(),
    }).returning('id'));
    const category = async (name) => idOf(await db('photo_categories').insert({
      event_id: eventId, name, slug: `mcg-${name.toLowerCase()}`, is_global: false, created_at: new Date().toISOString(),
    }).returning('id'));
    partyId = await category('Party');
    foodId = await category('Food');
    const photo = async (filename, categoryId) => idOf(await db('photos').insert({
      event_id: eventId, filename, path: `mcg/${filename}`, thumbnail_path: `thumbnails/${filename}`,
      type: 'individual', category_id: categoryId, uploaded_at: new Date().toISOString(),
    }).returning('id'));
    photoId = await photo('a.jpg', partyId);
    otherPhotoId = await photo('b.jpg', null);
    await db('photo_extra_categories').insert({ photo_id: photoId, category_id: foodId, event_id: eventId });
  }, 180000);

  afterAll(async () => {
    if (cleanup) await cleanup();
    await fs.promises.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  });

  const setFlag = async (key, value) => {
    await db('feature_flags').where({ key }).update({ value });
    require('../../src/middleware/requireFeatureFlag').invalidateFeatureFlagCache();
  };
  const payload = async () => {
    const event = await db('events').where('id', eventId).first();
    return service.getGalleryPhotos({ event, identity: { guestIdentifier: 'x' }, accessLevel: 'guest', slug: 'mcg' });
  };

  it('lists every category of a photo, and a category held only as an extra', async () => {
    await setFlag('multiCategory', true);
    const data = await payload();
    expect(data.event.multi_category).toBe(true);
    const photo = data.photos.find((p) => p.id === photoId);
    expect(photo.category_id).toBe(partyId);
    expect(photo.category_ids).toEqual([partyId, foodId]);
    expect(data.photos.find((p) => p.id === otherPhotoId).category_ids).toEqual([]);
    expect(data.categories.map((c) => c.id).sort()).toEqual([partyId, foodId].sort());
  });

  it('is the primary category only with multiCategory off', async () => {
    await setFlag('multiCategory', false);
    const data = await payload();
    expect(data.event.multi_category).toBe(false);
    expect(data.photos.find((p) => p.id === photoId).category_ids).toEqual([partyId]);
    expect(data.categories.map((c) => c.id)).toEqual([partyId]);
  });

  // Codex review round 3: a slideshow has no category filter, and its pinned
  // selection is not what the extras lookup would see.
  it('lists no extra categories for a slideshow', async () => {
    await setFlag('multiCategory', true);
    const event = await db('events').where('id', eventId).first();
    const data = await service.getGalleryPhotos({ event, identity: { guestIdentifier: 'x' }, accessLevel: 'slideshow', slug: 'mcg' });
    expect(data.categories.map((c) => c.id)).toEqual([partyId]);
    expect(data.photos.find((p) => p.id === photoId).category_ids).toEqual([partyId]);
  });
});
