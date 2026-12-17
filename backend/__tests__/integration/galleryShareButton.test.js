/**
 * Gallery Share button switch.
 *
 *  - migration 405 adds events.allow_sharing, off by default (existing
 *    galleries keep their look), and is idempotent and reversible
 *  - the guest payload carries the gallery's own share link while the switch
 *    is on, null while it is off, null for a Live Slideshow token, on pages
 *    after the first, and while the gallery is hidden until its reveal
 *  - the event update validates and stores the switch; a duplicate copies it
 *  - a new event takes the Settings > Events default
 *    (event_default_allow_sharing, off when unset) unless the request sends one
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

  const guestPayload = async ({ slug, token }, query = {}) => {
    const res = await request(app).get(`/api/gallery/${slug}/photos`).query(query).set('Authorization', `Bearer ${token}`);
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

  it('is off for an existing gallery, and the guest payload then carries no link', async () => {
    const event = await makeEvent();
    expect(await flagOf(event.id)).toBe(false);
    expect((await guestPayload(event)).event.share_url).toBeNull();
  });

  it('a gallery with sharing on carries its share link on page 1 only', async () => {
    const event = await makeEvent({ allow_sharing: true });
    const { share_url: shareUrl } = (await guestPayload(event)).event;
    expect(shareUrl).toMatch(new RegExp(`/gallery/${event.slug}/${event.shareToken}$`));
    expect((await guestPayload(event, { page: 1, limit: 1 })).event.share_url).toBe(shareUrl);
    expect((await guestPayload(event, { page: 2, limit: 1 })).event.share_url).toBeNull();
  });

  it('hands no link out while the gallery is hidden until its reveal, or to the embed', async () => {
    const event = await makeEvent({ allow_sharing: true });
    const row = await db('events').where({ id: event.id }).first();
    const { getGalleryPhotos } = require('../../src/services/galleryQueryService');
    const call = (extra) => getGalleryPhotos({
      event: row, slug: row.slug, query: {}, identity: { guestIdentifier: 'g' }, accessLevel: 'guest', ...extra,
    });
    expect((await call({})).event.share_url).toContain(event.shareToken);
    expect((await call({ hiddenForGuest: true })).event.share_url).toBeNull();
    expect((await call({ stillsOnly: true })).event.share_url).toBeNull();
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

  it('sends the path alone when the only base is loopback', async () => {
    const event = await makeEvent({ allow_sharing: true });
    const saved = process.env.FRONTEND_URL;
    process.env.FRONTEND_URL = 'http://localhost:3000';
    try {
      const { share_url: shareUrl } = (await guestPayload(event)).event;
      expect(shareUrl).not.toMatch(/localhost/);
      expect(shareUrl).toMatch(new RegExp(`^/gallery/${event.slug}/${event.shareToken}$`));
    } finally {
      if (saved === undefined) delete process.env.FRONTEND_URL; else process.env.FRONTEND_URL = saved;
    }
  });

  it('never hands the link to a Live Slideshow token', async () => {
    const event = await makeEvent({ allow_sharing: true });
    const row = await db('events').where({ id: event.id }).first();
    const { getGalleryPhotos } = require('../../src/services/galleryQueryService');
    const payload = await getGalleryPhotos({
      event: row, slug: row.slug, query: {}, identity: { guestIdentifier: 'kiosk' }, accessLevel: 'slideshow',
    });
    expect(payload.event.share_url).toBeNull();
  });

  it('a new event takes the Settings > Events default unless the request sends one', async () => {
    const { createEvent } = require('../../src/services/eventCreationService');
    const actor = { id: adminId };
    const base = {
      event_type: 'wedding', event_date: '2026-09-01', customer_name: 'C', customer_email: 'c@example.com',
      admin_email: 'a@example.com', require_password: false, expiration_days: 30,
    };
    const setDefault = async (value) => {
      await db('app_settings').where({ setting_key: 'event_default_allow_sharing' }).del();
      if (value !== undefined) {
        await db('app_settings').insert({ setting_key: 'event_default_allow_sharing', setting_value: JSON.stringify(value), setting_type: 'general' });
      }
    };
    await setDefault(undefined);
    const unset = await createEvent({ ...base, event_name: 'Share unset' }, { actor });
    const sentOn = await createEvent({ ...base, event_name: 'Share sent on', allow_sharing: true }, { actor });
    expect(await flagOf(unset.id)).toBe(false);
    expect(await flagOf(sentOn.id)).toBe(true);
    await setDefault(true);
    const followsDefault = await createEvent({ ...base, event_name: 'Share default on' }, { actor });
    const sentOff = await createEvent({ ...base, event_name: 'Share sent off', allow_sharing: false }, { actor });
    expect(await flagOf(followsDefault.id)).toBe(true);
    expect(await flagOf(sentOff.id)).toBe(false);
    await setDefault(undefined);
  });

  it('duplicating an event copies the switch', async () => {
    const on = await makeEvent({ allow_sharing: true });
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
    expect(await flagOf(event.id)).toBe(false);
  });
});
