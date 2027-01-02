/**
 * Sold line items outlive their gallery and photo on PostgreSQL (migration
 * 425): photo_purchases.gallery_id and photo_id are ON DELETE SET NULL there,
 * and the snapshots written at purchase time keep the row meaningful.
 *
 * Gated on PICPEAK_PG_TEST_URL; runs the core migrations in a schema of its
 * own and drops it afterwards.
 */
const pgUrl = process.env.PICPEAK_PG_TEST_URL;

(pgUrl ? describe : describe.skip)('photo_purchases kept on PostgreSQL', () => {
  let db; let teardown; let seedEvent; let seedPhoto;

  beforeAll(async () => {
    // The purge's file and face steps are not what is under test.
    jest.doMock('../../src/services/storage', () => ({ getStorage: () => ({ delete: async () => {} }) }));
    jest.doMock('../../src/services/imageProcessor', () => ({ deletePreviewTiers: async () => {}, deleteThumbnailTiers: async () => {} }));
    jest.doMock('../../src/services/faceProcessor', () => ({ purgePhotoFaces: async () => {} }));
    ({ seedEvent, seedPhoto } = require('./helpers/pgLockOrder'));
    ({ db, teardown } = await require('./helpers/pgLockOrder').bootPgSchema(pgUrl, 'pp_kept'));
  }, 180000);

  afterAll(async () => { if (teardown) await teardown(); });

  const line = (galleryId, photoId, orderId, name) => ({
    order_id: orderId, gallery_id: galleryId, photo_id: photoId, buyer_email: 'buyer@example.com',
    purchased_at: new Date().toISOString(), expires_at: new Date().toISOString(), access_token: `tok-${orderId}`,
    currency: 'EUR', amount_cents: 500, photo_filename: name, gallery_name: 'Sold gallery',
  });

  test('a gallery delete and a photo purge keep the line items with NULL parents', async () => {
    const { deleteEventRows } = require('../../src/routes/adminEvents/helpers');
    const photoTrash = require('../../src/services/photoTrash');
    const gone = await seedEvent(db);
    const gonePhoto = await seedPhoto(db, gone);
    const live = await seedEvent(db);
    const purged = await seedPhoto(db, live);
    const kept = await seedPhoto(db, live);
    await db('photo_purchases').insert([
      line(gone, gonePhoto, 'pg-a', 'A.JPG'), line(live, purged, 'pg-b', 'B.JPG'), line(live, kept, 'pg-b', 'C.JPG'),
    ]);

    await db.transaction((trx) => deleteEventRows(trx, gone, { history: { actor: null, source: 'test' } }));
    await db('events').where({ id: gone }).del();
    const photo = await db('photos').where({ id: purged }).first();
    expect(await photoTrash.trashPhoto(photo, null, 30)).toBe(true);
    expect(await photoTrash.purgePhoto(await db('events').where({ id: live }).first(), photo)).toBe(true);

    expect(await db('photo_purchases').where({ order_id: 'pg-a' }).first())
      .toMatchObject({ gallery_id: null, photo_id: null, photo_filename: 'A.JPG', gallery_name: 'Sold gallery', amount_cents: 500 });
    const b = await db('photo_purchases').where({ order_id: 'pg-b' }).orderBy('id');
    expect(b.map((r) => [r.gallery_id, r.photo_id, r.photo_filename])).toEqual([[live, null, 'B.JPG'], [live, kept, 'C.JPG']]);
  });
});
