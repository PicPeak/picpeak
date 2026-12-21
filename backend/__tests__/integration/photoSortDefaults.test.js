'use strict';

/**
 * The photo order of new galleries (Settings > Events) and the filename
 * order (name before extension, as Explorer and Lightroom show it).
 */

const request = require('supertest');
const { bootCrmDb, seedMinimal, assignAdminRole, mintAdminToken, buildRouteApp } = require('./helpers/crmDb');
const { compareFilenames } = require('../../src/utils/filenameOrder');

jest.setTimeout(120000);

describe('filename order', () => {
  test('the name without a suffix comes first, digit runs compare as numbers', () => {
    const names = ['image-0015.jpg', 'image-0014_1.jpg', 'IMG_10.jpg', 'image-0014.jpg', 'IMG_9.jpg', 'image-0014-2.jpg'];
    expect([...names].sort(compareFilenames)).toEqual([
      'image-0014.jpg', 'image-0014_1.jpg', 'image-0014-2.jpg', 'image-0015.jpg', 'IMG_9.jpg', 'IMG_10.jpg',
    ]);
  });

  test('the extension decides only between equal names; names without one still sort', () => {
    expect(compareFilenames('a.jpg', 'a.png')).toBeLessThan(0);
    expect(compareFilenames('a', 'a.jpg')).toBeLessThan(0);
    expect(compareFilenames('.hidden', 'a.jpg')).toBeLessThan(0);
    expect(compareFilenames('same.jpg', 'same.jpg')).toBe(0);
  });
});

describe('photo order for new galleries', () => {
  let db; let cleanup; let token; let adminId; let settingsApp; let publicApp;
  const put = (body) => request(settingsApp).put('/api/admin/settings/general')
    .set('Authorization', `Bearer ${token}`).send(body);
  const base = {
    event_type: 'wedding', event_date: '2026-09-01', customer_name: 'C', customer_email: 'c@example.com',
    admin_email: 'a@example.com', require_password: false, expiration_days: 30,
  };
  const create = (extra) => require('../../src/services/eventCreationService')
    .createEvent({ ...base, event_name: `Sort ${Math.random()}`, ...extra }, { actor: { id: adminId } });
  const sortOf = async (created) => (await db('events').where({ id: created.id ?? created.event?.id }).first('default_photo_sort')).default_photo_sort;

  beforeAll(async () => {
    ({ db, cleanup } = await bootCrmDb());
    ({ adminId } = await seedMinimal(db));
    await assignAdminRole(db, adminId, 'super_admin');
    token = mintAdminToken(adminId);
    settingsApp = buildRouteApp('/api/admin/settings', require('../../src/routes/adminSettings'));
    publicApp = buildRouteApp('/api/public/settings', require('../../src/routes/publicSettings'));
  });
  afterAll(async () => { if (cleanup) await cleanup(); });

  test('Settings > Events stores a sort order, but not the photographer\'s own order', async () => {
    expect((await put({ event_default_photo_sort: 'custom_asc' })).status).toBe(400);
    expect((await put({ event_default_photo_sort: 'sideways' })).status).toBe(400);
    expect((await put({ event_default_photo_sort: 'capture_date_asc' })).status).toBe(200);
    const res = await request(publicApp).get('/api/public/settings');
    expect(res.body.event_default_photo_sort).toBe('capture_date_asc');
  });

  test('a new gallery takes the default unless the request names its own', async () => {
    await db('app_settings').where({ setting_key: 'event_default_photo_sort' }).del();
    await db('app_settings').insert({ setting_key: 'event_default_photo_sort', setting_value: JSON.stringify('capture_date_asc'), setting_type: 'general' });
    expect(await sortOf(await create({}))).toBe('capture_date_asc');
    expect(await sortOf(await create({ default_photo_sort: 'filename_asc' }))).toBe('filename_asc');
  });

  test('a gallery made from an accepted quote or signed contract takes the default too', async () => {
    await db('app_settings').where({ setting_key: 'event_default_photo_sort' }).del();
    await db('app_settings').insert({ setting_key: 'event_default_photo_sort', setting_value: JSON.stringify('filename_asc'), setting_type: 'general' });
    const row = await require('../../src/services/quoteService').buildPlaceholderEventRow(db, {
      customer: { first_name: 'C', email: 'c@example.com' }, adminId, documentNumber: 'Q-1', eventName: 'From a quote',
      eventDate: '2026-09-01', eventType: 'wedding', slug: 'from-a-quote', shareLinkToStore: '/gallery/from-a-quote/x',
      shareToken: 'x', expiresAt: null, quoteId: null, projectId: null,
    });
    expect(row.default_photo_sort).toBe('filename_asc');
  });

  test('without a usable default, a new gallery keeps the newest uploads first', async () => {
    await db('app_settings').where({ setting_key: 'event_default_photo_sort' }).del();
    await db('app_settings').insert({ setting_key: 'event_default_photo_sort', setting_value: JSON.stringify('custom_asc'), setting_type: 'general' });
    expect(await sortOf(await create({}))).toBe('upload_date_desc');
    await db('app_settings').where({ setting_key: 'event_default_photo_sort' }).del();
    expect(await sortOf(await create({}))).toBe('upload_date_desc');
    expect((await request(publicApp).get('/api/public/settings')).body.event_default_photo_sort).toBe('upload_date_desc');
  });
});
