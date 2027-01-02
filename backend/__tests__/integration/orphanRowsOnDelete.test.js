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
 *
 * Then every table whose foreign key reaches a gallery, a photo, a guest or
 * a gallery folder (read from the schema, so a new one is covered without
 * being listed): after a gallery delete and a photo purge, and after
 * migration 394 for what earlier deletes left, `PRAGMA foreign_key_check`
 * finds nothing in the whole database.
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

/**
 * One row in every table whose foreign key reaches `roots` ({table: id}),
 * following ON DELETE CASCADE down to the children's children. Required
 * columns get placeholder values (the first value of an enum), required
 * foreign keys outside the set a parent row of their own, or the row in
 * `reuse`. Returns each seeded row as [table, rowid].
 */
async function seedEverythingUnder(db, roots, reuse = {}) {
  const fkList = async (t) => Array.from(await db.raw(`PRAGMA foreign_key_list("${t}")`));
  const lastRow = async (t) => (await db.raw(`SELECT rowid AS _rowid, * FROM "${t}" ORDER BY rowid DESC LIMIT 1`))[0];
  const made = {};
  for (const [t, id] of Object.entries({ ...reuse, ...roots })) made[t] = await db(t).where({ id }).first();
  const placeholder = (col, sql) => {
    seedSeq += 1;
    const enumOf = sql.match(new RegExp(`[\`"]${col.name}[\`"][^,]*?check \\([\`"]?${col.name}[\`"]? in \\('([^']*)'`, 'i'));
    if (enumOf) return enumOf[1];
    const type = (col.type || '').toLowerCase();
    if (/bool/.test(type)) return 0;
    if (/int|real|float|double|decimal|numeric/.test(type)) return seedSeq;
    if (/date|time/.test(type)) return new Date().toISOString();
    if (/json/.test(type)) return '{}';
    return `seed-${seedSeq}`;
  };
  async function insertRow(table, fixed) {
    const { sql } = await db('sqlite_master').where({ name: table }).first('sql');
    const fks = await fkList(table);
    const row = { ...fixed };
    for (const col of Array.from(await db.raw(`PRAGMA table_info("${table}")`))) {
      if (col.name in row || (col.pk && /int/i.test(col.type))) continue;
      const fk = fks.find((f) => f.from === col.name);
      if (fk) {
        if (col.notnull) row[col.name] = (made[fk.table] || (made[fk.table] = await insertRow(fk.table, {})))[fk.to || 'id'];
      } else if ((col.notnull || col.pk) && col.dflt_value == null) {
        row[col.name] = placeholder(col, sql);
      }
    }
    await db(table).insert(row);
    return lastRow(table);
  }
  const tables = (await db('sqlite_master').where({ type: 'table' }).whereNot('name', 'like', 'sqlite_%').select('name')).map((r) => r.name);
  const edges = [];
  for (const t of tables) for (const f of await fkList(t)) edges.push({ table: t, parent: f.table, onDelete: f.on_delete });
  const inSet = new Set(Object.keys(roots));
  const queue = Object.keys(roots);
  const seeded = [];
  while (queue.length) {
    const parent = queue.shift();
    for (const { table, onDelete } of edges.filter((e) => e.parent === parent)) {
      if (inSet.has(table) || seeded.some(([t]) => t === table)) continue;
      const fixed = {};
      for (const f of await fkList(table)) if (inSet.has(f.table)) fixed[f.from] = made[f.table][f.to || 'id'];
      const row = await insertRow(table, fixed);
      seeded.push([table, row._rowid]);
      if (onDelete === 'CASCADE') { inSet.add(table); made[table] = row; queue.push(table); }
    }
  }
  return seeded;
}
let seedSeq = 0;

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

  it('keeps sold line items with the gallery and photo cleared (migration 395)', async () => {
    const photoTrash = require('../../src/services/photoTrash');
    const migration394 = require('../../migrations/core/394_cleanup_orphaned_gallery_guests_folders');
    const eventId = await makeEvent();
    const photoId = await makePhoto(eventId);
    const purgeEvent = await makeEvent();
    const purged = await makePhoto(purgeEvent);
    const kept = await makePhoto(purgeEvent);
    const [orderA, orderB] = [`sold-a-${eventId}`, `sold-b-${purgeEvent}`];
    const line = (galleryId, pid, orderId) => ({
      order_id: orderId, gallery_id: galleryId, photo_id: pid, buyer_email: 'buyer@example.com',
      purchased_at: now(), expires_at: now(), access_token: `tok-${orderId}`, currency: 'EUR',
      amount_cents: 500, photo_filename: `sold-${pid}.jpg`, gallery_name: `Gallery ${galleryId}`,
    });
    await db('photo_purchases').insert([line(eventId, photoId, orderA), line(purgeEvent, purged, orderB), line(purgeEvent, kept, orderB)]);

    await admin(request(app).delete(`/api/admin/events/${eventId}`)).expect(200);
    const photo = await db('photos').where({ id: purged }).first();
    expect(await photoTrash.trashPhoto(photo, adminId, 30)).toBe(true);
    expect(await photoTrash.purgePhoto(await db('events').where({ id: purgeEvent }).first(), photo)).toBe(true);

    expect(await db('photo_purchases').where({ order_id: orderA }).first()).toMatchObject({
      gallery_id: null, photo_id: null, amount_cents: 500, photo_filename: `sold-${photoId}.jpg`, gallery_name: `Gallery ${eventId}`,
    });
    const b = await db('photo_purchases').where({ order_id: orderB }).orderBy('id');
    expect(b.map((r) => [r.gallery_id, r.photo_id, r.photo_filename])).toEqual([
      [purgeEvent, null, `sold-${purged}.jpg`], [purgeEvent, kept, `sold-${kept}.jpg`],
    ]);
    // A NULL foreign key passes the check, and 394 only sweeps non-NULL ones.
    expect(Array.from(await db.raw('PRAGMA foreign_key_check(photo_purchases)'))).toEqual([]);
    await migration394.up(db);
    expect(await db('photo_purchases').whereIn('order_id', [orderA, orderB])).toHaveLength(3);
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

  describe('every table under a gallery, a photo, a guest and a folder', () => {
    const migration393 = require('../../migrations/core/393_cleanup_orphaned_gallery_rows');
    const migration394 = require('../../migrations/core/394_cleanup_orphaned_gallery_guests_folders');
    const everything = async () => Array.from(await db.raw('PRAGMA foreign_key_check'));
    const stillThere = async (rows) => {
      const gone = [];
      for (const [table, rowid] of rows) {
        if (!(await db.raw(`SELECT 1 FROM "${table}" WHERE rowid = ?`, [rowid])).length) gone.push(table);
      }
      return gone;
    };

    /** A gallery with a photo, a guest and a folder, and a row in every table under them. */
    async function seedGallery() {
      const eventId = await makeEvent();
      const categoryId = await makeCategory(eventId);
      const guestId = await makeGuest(eventId);
      const photoId = await makePhoto(eventId, { category_id: categoryId, uploader_guest_id: guestId });
      const rows = await seedEverythingUnder(db, {
        events: eventId, photos: photoId, gallery_guests: guestId, photo_categories: categoryId,
      });
      return { eventId, photoId, guestId, categoryId, rows };
    }

    async function globalCategory() {
      n += 1;
      return idOf(await db('photo_categories').insert({ name: `Global ${n}`, slug: `global-${n}`, is_global: 1 }).returning('id'));
    }

    it('a gallery delete and a photo purge leave no row pointing at a missing parent', async () => {
      const photoTrash = require('../../src/services/photoTrash');
      const global = await globalCategory();
      const gone = await seedGallery();
      // A global category with the deleted gallery's photo as its hero.
      await db('photo_categories').where({ id: global }).update({ hero_photo_id: gone.photoId });
      const kept = await seedGallery();
      // A photo purged from a live gallery, with a row in every table under it.
      const purgeEvent = await makeEvent();
      const purged = await makePhoto(purgeEvent, { category_id: global });
      await seedEverythingUnder(db, { photos: purged }, { events: purgeEvent });
      expect(gone.rows.map(([t]) => t)).toEqual(expect.arrayContaining([
        'guest_invites', 'download_jobs', 'photo_purchases', 'transfer_files', 'photo_admin_marks',
        'event_category_chapters', 'slug_redirects',
      ]));
      expect(await everything()).toEqual([]);

      await admin(request(app).delete(`/api/admin/events/${gone.eventId}`)).expect(200);
      const photo = await db('photos').where({ id: purged }).first();
      expect(await photoTrash.trashPhoto(photo, adminId, 30)).toBe(true);
      expect(await photoTrash.purgePhoto(await db('events').where({ id: purgeEvent }).first(), photo)).toBe(true);

      expect(await everything()).toEqual([]);
      expect(await db('gallery_guests').where({ event_id: gone.eventId })).toEqual([]);
      expect(await db('photo_categories').where({ event_id: gone.eventId })).toEqual([]);
      // Global categories stay, with the hero slot cleared.
      const globalRow = await db('photo_categories').where({ id: global }).first();
      expect(globalRow).toBeDefined();
      expect(globalRow.hero_photo_id).toBeNull();
      // The other gallery keeps every row.
      expect(await stillThere(kept.rows)).toEqual([]);
      expect(await db('gallery_guests').where({ id: kept.guestId }).first()).toBeDefined();
      expect(await db('photo_categories').where({ id: kept.categoryId }).first()).toBeDefined();

      await migration393.up(db);
      await migration394.up(db);
      expect(await everything()).toEqual([]);
      expect(await stillThere(kept.rows)).toEqual([]);
    });

    it('migration 394 removes what earlier deletes left and keeps every valid row', async () => {
      const global = await globalCategory();
      const gone = await seedGallery();
      const kept = await seedGallery();
      await db('photo_categories').where({ id: global }).update({ hero_photo_id: gone.photoId });
      // A guest and a folder of a live gallery deleted on their own, as by hand.
      const live = await seedGallery();

      // What a delete before the fix did: the gallery, its photos and the
      // rows it already removed by hand; the rest stayed.
      await db('events').where({ id: gone.eventId }).del();
      await db('photos').where({ event_id: gone.eventId }).del();
      await db('gallery_guests').where({ id: live.guestId }).del();
      await db('photos').where({ id: live.photoId }).update({ category_id: null });
      await db('photo_categories').where({ id: live.categoryId }).del();
      const before = await everything();
      expect(before.length).toBeGreaterThan(0);

      await migration394.up(db);
      await migration394.up(db); // idempotent

      // What is left are rows the gallery delete always removed by hand
      // (activity logs, face data, ...): none the migration covers.
      const covered = new Set([
        'gallery_guests.event_id', 'photo_categories.event_id', 'download_jobs.event_id',
        'download_job_recipients.job_id', 'download_job_recipients.guest_id', 'guest_invites.event_id',
        'guest_invites.guest_id', 'guest_verification_codes.event_id', 'folder_requests.event_id',
        'slug_redirects.event_id', 'export_jobs.event_id', 'event_payment_plans.event_id',
        'photo_checkout_verifications.gallery_id', 'photo_purchases.gallery_id', 'photo_purchases.photo_id',
        'transfer_files.photo_id', 'photo_admin_marks.photo_id', 'event_download_grants.photo_id',
        'event_category_chapters.category_id', 'event_category_order.category_id',
        'photo_extra_categories.category_id', 'customer_documents.event_id',
        'customer_document_requests.event_id', 'photo_purchase_orders.gallery_id',
        'photo_purchase_orders.promo_gallery_id', 'licence_requests.gallery_id', 'image_licences.gallery_id',
        'events.hero_photo_id', 'photo_categories.hero_photo_id', 'favorite_lists.guest_id',
        'guest_mark_snapshots.guest_id', 'photo_feedback.guest_id', 'photos.uploader_guest_id',
        'selection_submissions.guest_id',
      ]);
      const left = [];
      for (const v of await everything()) {
        const { from } = Array.from(await db.raw(`PRAGMA foreign_key_list("${v.table}")`)).find((f) => f.id === v.fkid);
        if (covered.has(`${v.table}.${from}`)) left.push(`${v.table}.${from}`);
      }
      expect(left).toEqual([]);
      expect(await db('gallery_guests').where({ event_id: gone.eventId })).toEqual([]);
      expect(await db('photo_categories').where({ event_id: gone.eventId })).toEqual([]);
      expect((await db('photo_categories').where({ id: global }).first()).hero_photo_id).toBeNull();
      expect(await stillThere(kept.rows)).toEqual([]);
      expect(await db('photos').where({ id: live.photoId }).first()).toMatchObject({ uploader_guest_id: null });

      await expect(migration394.down(db)).resolves.toBeUndefined();
    });
  });
});
