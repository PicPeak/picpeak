/**
 * Rows of deleted galleries and photos on SQLite.
 *
 * event_customer_assignments, image_access_logs, event_category_order,
 * event_feedback_settings, feedback_identity_adoptions, photo_feedback and
 * external_import_exclusions declare ON DELETE CASCADE (two columns SET
 * NULL), but SQLite only honours that with `PRAGMA foreign_keys = ON`, which
 * PicPeak does not set. A backup restore drill (`PRAGMA foreign_key_check`)
 * then reported "rows point at missing parents".
 *
 * Covered with the pragma off, as in production: the gallery delete, the
 * photo purge, the folder watcher's removePhoto, the category delete, the
 * admin delete, and migration 393 for the rows earlier deletes left.
 */
process.env.NODE_ENV = 'test';
process.env.JWT_SECRET = process.env.JWT_SECRET || 'orphan-rows-secret-at-least-32-characters-long';

const os = require('os');
const fs = require('fs');
const path = require('path');
const request = require('supertest');
const express = require('express');
const cookieParser = require('cookie-parser');
const { bootCrmDb, seedMinimal, assignAdminRole, mintAdminToken } = require('./helpers/crmDb');

const idOf = (rows) => (rows[0] && typeof rows[0] === 'object' ? rows[0].id : rows[0]);
const bearerHeader = (token) => ({ Authorization: `Bearer ${token}` });
async function seedEvent(db, overrides) {
  return idOf(await db('events').insert({
    event_type: 'wedding', event_name: `Orphans ${overrides.slug}`, event_date: '2026-08-01',
    host_email: 'host@example.com', admin_email: 'admin@example.com', password_hash: 'x',
    share_link: `/gallery/${overrides.slug}/share`,
    expires_at: new Date(Date.now() + 7 * 24 * 3600 * 1000).toISOString(),
    is_active: true, is_archived: false, is_draft: false, created_at: new Date().toISOString(),
    ...overrides,
  }).returning('id'));
}

const storageDir = fs.mkdtempSync(path.join(os.tmpdir(), 'orphan-rows-'));
process.env.STORAGE_PATH = storageDir;

jest.setTimeout(120000);

const TABLES = [
  'event_customer_assignments', 'image_access_logs', 'event_category_order', 'event_feedback_settings',
  'feedback_identity_adoptions', 'photo_feedback', 'external_import_exclusions',
];

describe('rows of deleted galleries and photos on SQLite', () => {
  let db; let cleanup; let app; let adminId; let customerId; let adminToken; let n = 0;

  const admin = (req) => req.set(bearerHeader(adminToken));
  const now = () => new Date().toISOString();

  async function makeEvent() {
    n += 1;
    return seedEvent(db, { slug: `orphans-${n}`, share_token: `orphans-share-${n}`, created_by: adminId });
  }

  async function makePhoto(eventId, fields = {}) {
    n += 1;
    return idOf(await db('photos').insert({
      event_id: eventId, path: `orphans-${eventId}/IMG_${n}.jpg`, filename: `IMG_${n}.jpg`,
      original_filename: `IMG_${n}.jpg`, type: 'individual', processing_status: 'complete',
      media_type: 'image', mime_type: 'image/jpeg', uploaded_at: now(), ...fields,
    }).returning('id'));
  }

  async function makeCategory(eventId) {
    n += 1;
    return idOf(await db('photo_categories').insert({
      name: `Cat ${n}`, slug: `cat-${n}`, event_id: eventId, is_global: 0,
    }).returning('id'));
  }

  async function makeGuest(eventId) {
    n += 1;
    return idOf(await db('gallery_guests').insert({
      event_id: eventId, name: `Guest ${n}`, identifier: `guest-${n}`, created_at: now(),
    }).returning('id'));
  }

  const feedback = (eventId, photoId, guestId = null) => ({
    event_id: eventId, photo_id: photoId, feedback_type: 'like', guest_name: 'G',
    guest_identifier: `g-${photoId}-${guestId}`, guest_id: guestId, created_at: now(),
  });
  const accessLog = (eventId, photoId) => ({
    event_id: eventId, photo_id: photoId, client_ip: '127.0.0.1', client_fingerprint: 'f'.repeat(32), accessed_at: now(),
  });

  /** One row in each of the seven tables for the gallery, its photo and its category. */
  async function seedChildren(eventId, photoId, categoryId) {
    await db('event_customer_assignments').insert({ event_id: eventId, customer_account_id: customerId, assigned_by_admin_id: adminId });
    await db('image_access_logs').insert(accessLog(eventId, photoId));
    await db('event_category_order').insert({ event_id: eventId, category_id: categoryId, position: 0 });
    await db('event_feedback_settings').insert({ event_id: eventId });
    await db('feedback_identity_adoptions').insert({ subject: `s-${eventId}`, event_id: eventId, adopted_at: now() });
    await db('photo_feedback').insert(feedback(eventId, photoId));
    await db('external_import_exclusions').insert({ event_id: eventId, external_relpath: `nas/${eventId}/x.jpg` });
  }

  const rowsOf = async (table, where) => db(table).where(where);

  async function fkViolations() {
    const out = [];
    for (const table of TABLES) out.push(...Array.from(await db.raw(`PRAGMA foreign_key_check(${table})`)));
    return out;
  }

  beforeAll(async () => {
    ({ db, cleanup } = await bootCrmDb());
    ({ adminId, customerId } = await seedMinimal(db));
    await assignAdminRole(db, adminId, 'super_admin');
    adminToken = mintAdminToken(adminId);
    await db.raw('PRAGMA foreign_keys = OFF');
    expect((await db.raw('PRAGMA foreign_keys'))[0].foreign_keys).toBe(0);
    app = express();
    app.use(express.json());
    app.use(cookieParser());
    app.use('/api/admin/events', require('../../src/routes/adminEvents'));
    app.use('/api/admin/categories', require('../../src/routes/adminCategories'));
  }, 180000);

  afterAll(async () => {
    if (cleanup) await cleanup();
    fs.rmSync(storageDir, { recursive: true, force: true });
  });

  it('deleting a gallery leaves none of its rows in the seven tables', async () => {
    const eventId = await makeEvent();
    const photoId = await makePhoto(eventId);
    const categoryId = await makeCategory(eventId);
    await seedChildren(eventId, photoId, categoryId);
    // A second gallery whose rows must stay.
    const keptEvent = await makeEvent();
    const keptPhoto = await makePhoto(keptEvent);
    const keptCategory = await makeCategory(keptEvent);
    await seedChildren(keptEvent, keptPhoto, keptCategory);

    await admin(request(app).delete(`/api/admin/events/${eventId}`)).expect(200);

    for (const table of TABLES) {
      expect(await rowsOf(table, { event_id: eventId })).toEqual([]);
      expect(await rowsOf(table, { event_id: keptEvent })).toHaveLength(1);
    }
    expect(await rowsOf('photo_feedback', { photo_id: photoId })).toEqual([]);
    expect(await rowsOf('image_access_logs', { photo_id: photoId })).toEqual([]);
    expect(await fkViolations()).toEqual([]);
  });

  it('purging a photo from the trash takes its feedback and access logs', async () => {
    const photoTrash = require('../../src/services/photoTrash');
    const eventId = await makeEvent();
    const event = await db('events').where({ id: eventId }).first();
    const photoId = await makePhoto(eventId);
    const keptPhoto = await makePhoto(eventId);
    for (const id of [photoId, keptPhoto]) {
      await db('photo_feedback').insert(feedback(eventId, id));
      await db('image_access_logs').insert(accessLog(eventId, id));
    }
    const photo = await db('photos').where({ id: photoId }).first();
    expect(await photoTrash.trashPhoto(photo, adminId, 30)).toBe(true);
    expect(await photoTrash.purgePhoto(event, photo)).toBe(true);

    expect(await db('photos').where({ id: photoId }).first()).toBeUndefined();
    expect(await rowsOf('photo_feedback', { photo_id: photoId })).toEqual([]);
    expect(await rowsOf('image_access_logs', { photo_id: photoId })).toEqual([]);
    expect(await rowsOf('photo_feedback', { photo_id: keptPhoto })).toHaveLength(1);
    expect(await rowsOf('image_access_logs', { photo_id: keptPhoto })).toHaveLength(1);
    expect(await fkViolations()).toEqual([]);
  });

  it('a file removed from the watched folder takes its feedback and access logs', async () => {
    const fileWatcher = require('../../src/services/fileWatcher');
    const { getStoragePath } = require('../../src/config/storage');
    const eventId = await makeEvent();
    const photoId = await makePhoto(eventId, { path: `watched-${eventId}/gone.jpg` });
    await db('photo_feedback').insert(feedback(eventId, photoId));
    await db('image_access_logs').insert(accessLog(eventId, photoId));

    await fileWatcher.removePhoto(path.join(getStoragePath(), 'events/active', `watched-${eventId}/gone.jpg`));

    expect(await db('photos').where({ id: photoId }).first()).toBeUndefined();
    expect(await rowsOf('photo_feedback', { photo_id: photoId })).toEqual([]);
    expect(await rowsOf('image_access_logs', { photo_id: photoId })).toEqual([]);
  });

  it('deleting a category takes its place in the folder order', async () => {
    const eventId = await makeEvent();
    const categoryId = await makeCategory(eventId);
    const keptCategory = await makeCategory(eventId);
    await db('event_category_order').insert([
      { event_id: eventId, category_id: categoryId, position: 0 },
      { event_id: eventId, category_id: keptCategory, position: 1 },
    ]);

    await admin(request(app).delete(`/api/admin/categories/${categoryId}`)).expect(200);

    expect(await rowsOf('event_category_order', { category_id: categoryId })).toEqual([]);
    expect(await rowsOf('event_category_order', { category_id: keptCategory })).toHaveLength(1);
  });

  it('deleting an admin clears who made a customer assignment', async () => {
    const userManagement = require('../../src/services/userManagementService');
    const otherId = idOf(await db('admin_users').insert({
      username: 'orphans-other', email: 'orphans-other@example.com', password_hash: 'x',
      must_change_password: false, created_at: now(),
    }).returning('id'));
    const eventId = await makeEvent();
    await db('event_customer_assignments').insert({ event_id: eventId, customer_account_id: customerId, assigned_by_admin_id: otherId });

    await userManagement.deleteAdminUser(otherId, adminId);

    const [row] = await rowsOf('event_customer_assignments', { event_id: eventId });
    expect(row.assigned_by_admin_id).toBeNull();
    expect(await fkViolations()).toEqual([]);
  });

  describe('migration 393', () => {
    const migration = require('../../migrations/core/393_cleanup_orphaned_gallery_rows');

    it('removes the orphans earlier deletes left and keeps every valid row', async () => {
      const eventId = await makeEvent();
      const photoId = await makePhoto(eventId);
      const categoryId = await makeCategory(eventId);
      const guestId = await makeGuest(eventId);
      await seedChildren(eventId, photoId, categoryId);
      await db('photo_feedback').insert(feedback(eventId, photoId, guestId));

      // Orphans, as a delete without the fix left them: a gone gallery, a
      // gone photo in a live gallery, a gone category, a gone customer, and
      // the two SET NULL columns pointing at a gone guest and a gone admin.
      const goneEvent = await makeEvent();
      const gonePhoto = await makePhoto(goneEvent);
      const goneCategory = await makeCategory(goneEvent);
      await seedChildren(goneEvent, gonePhoto, goneCategory);
      const gonePhotoInLive = await makePhoto(eventId);
      await db('photo_feedback').insert(feedback(eventId, gonePhotoInLive));
      await db('image_access_logs').insert(accessLog(eventId, gonePhotoInLive));
      const goneCategoryInLive = await makeCategory(eventId);
      await db('event_category_order').insert({ event_id: eventId, category_id: goneCategoryInLive, position: 1 });
      const goneCustomer = idOf(await db('customer_accounts').insert({
        email: 'gone@example.com', display_name: 'Gone', is_active: 1, created_at: now(),
      }).returning('id'));
      await db('event_customer_assignments').insert({ event_id: eventId, customer_account_id: goneCustomer });
      const goneGuest = await makeGuest(eventId);
      const guestRow = idOf(await db('photo_feedback').insert(feedback(eventId, photoId, goneGuest)).returning('id'));
      const goneAdmin = idOf(await db('admin_users').insert({
        username: 'orphans-gone', email: 'orphans-gone@example.com', password_hash: 'x',
        must_change_password: false, created_at: now(),
      }).returning('id'));
      const otherCustomer = idOf(await db('customer_accounts').insert({
        email: 'kept@example.com', display_name: 'Kept', is_active: 1, created_at: now(),
      }).returning('id'));
      await db('event_customer_assignments').insert({ event_id: eventId, customer_account_id: otherCustomer, assigned_by_admin_id: goneAdmin });

      await db('events').where({ id: goneEvent }).del();
      await db('photos').whereIn('id', [gonePhoto, gonePhotoInLive]).del();
      await db('photo_categories').whereIn('id', [goneCategory, goneCategoryInLive]).del();
      await db('customer_accounts').where({ id: goneCustomer }).del();
      await db('gallery_guests').where({ id: goneGuest }).del();
      await db('admin_users').where({ id: goneAdmin }).del();
      expect((await fkViolations()).length).toBeGreaterThan(0);

      await migration.up(db);
      await migration.up(db); // idempotent

      expect(await fkViolations()).toEqual([]);
      for (const table of TABLES) expect(await rowsOf(table, { event_id: goneEvent })).toEqual([]);
      expect(await rowsOf('photo_feedback', { photo_id: gonePhotoInLive })).toEqual([]);
      expect(await rowsOf('image_access_logs', { photo_id: gonePhotoInLive })).toEqual([]);
      expect(await rowsOf('event_category_order', { category_id: goneCategoryInLive })).toEqual([]);
      expect(await rowsOf('event_customer_assignments', { customer_account_id: goneCustomer })).toEqual([]);
      // SET NULL, not delete.
      expect((await db('photo_feedback').where({ id: guestRow }).first()).guest_id).toBeNull();
      expect((await db('event_customer_assignments').where({ customer_account_id: otherCustomer }).first()).assigned_by_admin_id).toBeNull();
      // The live gallery keeps all of its valid rows.
      expect(await rowsOf('event_customer_assignments', { event_id: eventId, customer_account_id: customerId })).toHaveLength(1);
      expect(await rowsOf('image_access_logs', { photo_id: photoId })).toHaveLength(1);
      expect(await rowsOf('event_category_order', { category_id: categoryId })).toHaveLength(1);
      expect(await rowsOf('event_feedback_settings', { event_id: eventId })).toHaveLength(1);
      expect(await rowsOf('feedback_identity_adoptions', { event_id: eventId })).toHaveLength(1);
      expect(await rowsOf('photo_feedback', { photo_id: photoId, guest_id: guestId })).toHaveLength(1);
      expect(await rowsOf('photo_feedback', { photo_id: photoId })).toHaveLength(3);
      expect(await rowsOf('external_import_exclusions', { event_id: eventId })).toHaveLength(1);

      await expect(migration.down(db)).resolves.toBeUndefined();
    });
  });
});
