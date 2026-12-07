/**
 * Gallery Share button switch.
 *
 *  - migration 405 adds events.allow_sharing, on by default, and is
 *    idempotent and reversible
 *  - the guest payload carries the gallery's own share link while the switch
 *    is on, null while it is off, and null for a Live Slideshow token
 *  - the event update validates and stores the switch; a duplicate copies it
 *  - a new event is on unless the request sends false
 */
process.env.NODE_ENV = 'test';
process.env.JWT_SECRET = process.env.JWT_SECRET || 'share-button-secret-at-least-32-characters';

const os = require('os');
const fs = require('fs');
const path = require('path');
const request = require('supertest');
const express = require('express');
const cookieParser = require('cookie-parser');
const jwt = require('jsonwebtoken');
const { bootCrmDb, seedMinimal, assignAdminRole, mintAdminToken } = require('./helpers/crmDb');

const storageDir = fs.mkdtempSync(path.join(os.tmpdir(), 'share-button-'));
process.env.STORAGE_PATH = storageDir;

jest.setTimeout(120000);

describe('gallery Share button switch', () => {
  let db; let cleanup; let app; let adminId; let adminToken; let counter = 0;

  const admin = (req) => req.set('Authorization', `Bearer ${adminToken}`);
  const idOf = (r) => Number(r[0]?.id ?? r[0]);

  async function makeEvent(overrides = {}) {
    counter += 1;
    const slug = `share-button-${counter}`;
    const shareToken = `share-button-token-${counter}`;
    const id = idOf(await db('events').insert({
      slug, event_type: 'wedding', event_name: `Share button ${counter}`, event_date: '2026-08-01',
      host_email: 'h@example.com', admin_email: 'a@example.com', password_hash: 'x',
      share_link: `/gallery/${slug}/${shareToken}`, share_token: shareToken,
      expires_at: new Date(Date.now() + 7 * 24 * 3600 * 1000).toISOString(),
      is_active: 1, is_archived: 0, is_draft: 0, created_by: adminId, created_at: new Date().toISOString(),
      ...overrides,
    }).returning('id'));
    const token = jwt.sign({ eventId: id, eventSlug: slug, type: 'gallery' }, process.env.JWT_SECRET,
      { expiresIn: '1h', issuer: 'picpeak-auth' });
    return { id, slug, token, shareToken };
  }

  const guestPayload = async ({ slug, token }) => {
    const res = await request(app).get(`/api/gallery/${slug}/photos`).set('Authorization', `Bearer ${token}`);
    expect(res.status).toBe(200);
    return res.body;
  };

  const flagOf = async (id) => Boolean((await db('events').where({ id }).first()).allow_sharing);

  beforeAll(async () => {
    ({ db, cleanup } = await bootCrmDb());
    ({ adminId } = await seedMinimal(db));
    await assignAdminRole(db, adminId, 'super_admin');
    adminToken = mintAdminToken(adminId);
    app = express();
    app.use(express.json());
    app.use(cookieParser());
    app.use('/api/gallery', require('../../src/routes/gallery'));
    app.use('/api/admin/events', require('../../src/routes/adminEvents'));
  }, 180000);

  afterAll(async () => {
    if (cleanup) await cleanup();
    fs.rmSync(storageDir, { recursive: true, force: true });
  });

  it('is on for an existing gallery, and the guest payload carries its share link', async () => {
    const event = await makeEvent();
    expect(await flagOf(event.id)).toBe(true);
    const { share_url: shareUrl } = (await guestPayload(event)).event;
    expect(shareUrl).toMatch(new RegExp(`/gallery/${event.slug}/${event.shareToken}$`));
  });

  it('validates and stores the switch, and the payload follows it', async () => {
    const event = await makeEvent();
    const bad = await admin(request(app).put(`/api/admin/events/${event.id}`)).send({ allow_sharing: 'maybe' });
    expect(bad.status).toBe(400);
    await admin(request(app).put(`/api/admin/events/${event.id}`)).send({ allow_sharing: false }).expect(200);
    expect(await flagOf(event.id)).toBe(false);
    expect((await guestPayload(event)).event.share_url).toBeNull();
    await admin(request(app).put(`/api/admin/events/${event.id}`)).send({ allow_sharing: true }).expect(200);
    expect(await flagOf(event.id)).toBe(true);
    expect((await guestPayload(event)).event.share_url).toContain(event.shareToken);
  });

  it('never hands the link to a Live Slideshow token', async () => {
    const event = await makeEvent();
    const row = await db('events').where({ id: event.id }).first();
    const { getGalleryPhotos } = require('../../src/services/galleryQueryService');
    const payload = await getGalleryPhotos({
      event: row, slug: row.slug, query: {}, identity: { guestIdentifier: 'kiosk' }, accessLevel: 'slideshow',
    });
    expect(payload.event.share_url).toBeNull();
  });

  it('a new event is on unless the request sends false', async () => {
    const { createEvent } = require('../../src/services/eventCreationService');
    const actor = { id: adminId };
    const base = {
      event_type: 'wedding', event_date: '2026-09-01', customer_name: 'C', customer_email: 'c@example.com',
      admin_email: 'a@example.com', require_password: false, expiration_days: 30,
    };
    const omitted = await createEvent({ ...base, event_name: 'Share omitted' }, { actor });
    const off = await createEvent({ ...base, event_name: 'Share off', allow_sharing: false }, { actor });
    expect(await flagOf(omitted.id)).toBe(true);
    expect(await flagOf(off.id)).toBe(false);
  });

  it('duplicating an event copies the switch', async () => {
    const on = await makeEvent();
    const off = await makeEvent({ allow_sharing: false });
    const copyOn = await admin(request(app).post(`/api/admin/events/${on.id}/duplicate`)).send({ event_name: 'Copy on' });
    expect(copyOn.status).toBe(200);
    expect(await flagOf(Number(copyOn.body.id))).toBe(true);
    const copyOff = await admin(request(app).post(`/api/admin/events/${off.id}/duplicate`)).send({ event_name: 'Copy off' });
    expect(copyOff.status).toBe(200);
    expect(await flagOf(Number(copyOff.body.id))).toBe(false);
  });

  it('migration 405 is idempotent and reversible', async () => {
    const migration = require('../../migrations/core/405_event_allow_sharing');
    await migration.up(db);
    await migration.down(db);
    expect(await db.schema.hasColumn('events', 'allow_sharing')).toBe(false);
    await migration.down(db);
    await migration.up(db);
    await migration.up(db);
    expect(await db.schema.hasColumn('events', 'allow_sharing')).toBe(true);
    const event = await makeEvent();
    expect(await flagOf(event.id)).toBe(true);
  });
});
