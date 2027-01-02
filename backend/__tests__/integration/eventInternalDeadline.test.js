/**
 * The internal delivery deadline of a gallery (migration 423).
 *
 *  - create and the settings PUT take a bare date, clear it with null or '',
 *    and refuse anything else (a date-time, a day the calendar lacks, text)
 *  - the admin detail and list return it, the list sorts by it with galleries
 *    without one last, and status=internal_deadline lists only galleries that
 *    have one and are not archived
 *  - it never reaches the guest gallery, the customer portal or a webhook:
 *    those payloads are asserted by key, not by value
 *  - the creation service refuses the same inputs for the admin and the v1
 *    source (routes/v1/events.js creates through it)
 *  - a duplicate does not copy it (a copy is a new job)
 */
process.env.NODE_ENV = 'test';
process.env.JWT_SECRET = process.env.JWT_SECRET || 'internal-deadline-secret-at-least-32-characters';

const os = require('os');
const fs = require('fs');
const path = require('path');
const request = require('supertest');
const express = require('express');
const cookieParser = require('cookie-parser');
const jwt = require('jsonwebtoken');
const { bootCrmDb, seedMinimal, assignAdminRole, mintAdminToken } = require('./helpers/crmDb');

const storageDir = fs.mkdtempSync(path.join(os.tmpdir(), 'internal-deadline-'));
process.env.STORAGE_PATH = storageDir;

jest.setTimeout(120000);

const DEADLINE = '2027-03-14';

/** Every key anywhere in a JSON value. */
function keysOf(value, out = new Set()) {
  if (Array.isArray(value)) value.forEach((v) => keysOf(v, out));
  else if (value && typeof value === 'object') {
    for (const [key, inner] of Object.entries(value)) {
      out.add(key);
      keysOf(inner, out);
    }
  }
  return out;
}

describe('events.internal_deadline', () => {
  let db; let cleanup; let app; let adminId; let adminToken; let counter = 0;

  const admin = (req) => req.set('Authorization', `Bearer ${adminToken}`);
  const idOf = (r) => Number(r[0]?.id ?? r[0]);
  const stored = async (id) => (await db('events').where({ id }).first('internal_deadline')).internal_deadline;

  async function makeEvent(overrides = {}) {
    counter += 1;
    const slug = `internal-deadline-${counter}`;
    const shareToken = `internal-deadline-token-${counter}`;
    const id = idOf(await db('events').insert({
      slug, event_type: 'wedding', event_name: `Deadline ${counter}`, event_date: '2026-08-01',
      host_email: 'h@example.com', admin_email: 'a@example.com', password_hash: 'x',
      share_link: `/gallery/${slug}/${shareToken}`, share_token: shareToken,
      expires_at: new Date(Date.now() + 30 * 24 * 3600 * 1000).toISOString(),
      is_active: 1, is_archived: 0, is_draft: 0, created_by: adminId, created_at: new Date().toISOString(),
      ...overrides,
    }).returning('id'));
    const token = jwt.sign({ eventId: id, eventSlug: slug, type: 'gallery' }, process.env.JWT_SECRET,
      { expiresIn: '1h', issuer: 'picpeak-auth' });
    return { id, slug, token };
  }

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

  describe('input', () => {
    it('the settings PUT stores a bare date and clears it with null or an empty string', async () => {
      const { id } = await makeEvent();
      expect(await stored(id)).toBeNull();
      await admin(request(app).put(`/api/admin/events/${id}`)).send({ internal_deadline: DEADLINE }).expect(200);
      expect(await stored(id)).toBe(DEADLINE);
      await admin(request(app).put(`/api/admin/events/${id}`)).send({ internal_deadline: null }).expect(200);
      expect(await stored(id)).toBeNull();
      await admin(request(app).put(`/api/admin/events/${id}`)).send({ internal_deadline: DEADLINE }).expect(200);
      await admin(request(app).put(`/api/admin/events/${id}`)).send({ internal_deadline: '' }).expect(200);
      expect(await stored(id)).toBeNull();
    });

    it('a PUT without the field leaves it alone', async () => {
      const { id } = await makeEvent({ internal_deadline: DEADLINE });
      await admin(request(app).put(`/api/admin/events/${id}`)).send({ event_name: 'Renamed' }).expect(200);
      expect(await stored(id)).toBe(DEADLINE);
    });

    it.each([
      '2027-02-30', '2027-13-01', '2027-03-14T00:00', '2027-03-14T12:00:00.000Z', '14.03.2027', 'soon', 20270314, true, [DEADLINE],
    ])('the settings PUT refuses %p', async (value) => {
      const { id } = await makeEvent({ internal_deadline: DEADLINE });
      const res = await admin(request(app).put(`/api/admin/events/${id}`)).send({ internal_deadline: value });
      expect(res.status).toBe(400);
      expect(await stored(id)).toBe(DEADLINE);
    });

    it('create stores the date, and none when none is sent', async () => {
      const base = {
        event_type: 'wedding', event_date: '2026-09-01', customer_name: 'C', customer_email: 'c@example.com',
        admin_email: 'a@example.com', require_password: false, expiration_days: 30,
      };
      const withDeadline = await admin(request(app).post('/api/admin/events'))
        .send({ ...base, event_name: 'Create with deadline', internal_deadline: DEADLINE });
      expect(withDeadline.status).toBe(200);
      expect(await stored(Number(withDeadline.body.id))).toBe(DEADLINE);
      const without = await admin(request(app).post('/api/admin/events')).send({ ...base, event_name: 'Create without' });
      expect(without.status).toBe(200);
      expect(await stored(Number(without.body.id))).toBeNull();
      const bad = await admin(request(app).post('/api/admin/events'))
        .send({ ...base, event_name: 'Create bad', internal_deadline: '2027-02-30' });
      expect(bad.status).toBe(400);
    });

    // The v1 route (routes/v1/events.js) calls createEvent with source 'v1';
    // eventCreationValidation checks the field for every source.
    it.each(['admin', 'v1'])('the creation service with source %s stores a bare date and refuses anything else', async (source) => {
      const { createEvent } = require('../../src/services/eventCreationService');
      const base = {
        event_type: 'wedding', event_date: '2026-09-01', customer_name: 'C', customer_email: 'c@example.com',
        admin_email: 'a@example.com', require_password: false, expiration_days: 30,
      };
      const options = { actor: { id: adminId }, source };
      await expect(createEvent({ ...base, event_name: `Service bad ${source}`, internal_deadline: '2027-03-14T00:00' }, options))
        .rejects.toMatchObject({ statusCode: 400 });
      await expect(createEvent({ ...base, event_name: `Service impossible ${source}`, internal_deadline: '2027-02-30' }, options))
        .rejects.toMatchObject({ statusCode: 400 });
      const ok = await createEvent({ ...base, event_name: `Service ok ${source}`, internal_deadline: DEADLINE }, options);
      expect(await stored(ok.id)).toBe(DEADLINE);
    });

    it('a duplicate does not copy it', async () => {
      const { id } = await makeEvent({ internal_deadline: DEADLINE });
      const copy = await admin(request(app).post(`/api/admin/events/${id}/duplicate`)).send({ event_name: 'Copy' });
      expect(copy.status).toBe(200);
      expect(await stored(Number(copy.body.id))).toBeNull();
    });
  });

  describe('admin reads', () => {
    it('the detail and the list return it as the bare date', async () => {
      const { id } = await makeEvent({ internal_deadline: DEADLINE });
      const detail = await admin(request(app).get(`/api/admin/events/${id}`));
      expect(detail.status).toBe(200);
      expect(detail.body.internal_deadline).toBe(DEADLINE);
      const list = await admin(request(app).get('/api/admin/events')).query({ limit: 100 });
      expect(list.status).toBe(200);
      expect(list.body.events.find((e) => Number(e.id) === id).internal_deadline).toBe(DEADLINE);
    });

    it('sorts by it with galleries without one last in both directions, and filters to galleries that have one', async () => {
      await db('events').update({ is_archived: 1 });
      await makeEvent({ event_name: 'Sort late', internal_deadline: '2027-06-01' });
      await makeEvent({ event_name: 'Sort early', internal_deadline: '2026-12-01' });
      await makeEvent({ event_name: 'Sort mid', internal_deadline: '2027-01-15' });
      await makeEvent({ event_name: 'Sort none' });
      await makeEvent({ event_name: 'Sort archived', internal_deadline: '2026-11-01', is_archived: 1 });

      const names = async (query) => {
        const res = await admin(request(app).get('/api/admin/events')).query({ limit: 100, ...query });
        expect(res.status).toBe(200);
        return res.body.events.map((e) => e.event_name);
      };
      const active = { status: 'active' };
      expect(await names({ ...active, sortBy: 'internal_deadline', sortOrder: 'asc' }))
        .toEqual(['Sort early', 'Sort mid', 'Sort late', 'Sort none']);
      expect(await names({ ...active, sortBy: 'internal_deadline', sortOrder: 'desc' }))
        .toEqual(['Sort late', 'Sort mid', 'Sort early', 'Sort none']);
      expect(await names({ status: 'internal_deadline', sortBy: 'internal_deadline', sortOrder: 'asc' }))
        .toEqual(['Sort early', 'Sort mid', 'Sort late']);
    });
  });

  describe('never leaves the admin area', () => {
    it('the guest gallery payload and /info carry no such key', async () => {
      const event = await makeEvent({ internal_deadline: DEADLINE });
      const photos = await request(app).get(`/api/gallery/${event.slug}/photos`).set('Authorization', `Bearer ${event.token}`);
      expect(photos.status).toBe(200);
      expect(keysOf(photos.body).has('internal_deadline')).toBe(false);
      expect(JSON.stringify(photos.body)).not.toContain(DEADLINE);

      const info = await request(app).get(`/api/gallery/${event.slug}/info`).set('Authorization', `Bearer ${event.token}`);
      expect(info.status).toBe(200);
      expect(keysOf(info.body).has('internal_deadline')).toBe(false);
      expect(JSON.stringify(info.body)).not.toContain(DEADLINE);
    });

    it('the customer portal gallery list carries no such key', async () => {
      const event = await makeEvent({ internal_deadline: DEADLINE });
      const customerId = idOf(await db('customer_accounts')
        .insert({ email: `deadline-${counter}@example.com`, is_active: 1 }).returning('id'));
      await db('event_customer_assignments').insert({
        event_id: event.id, customer_account_id: customerId, assigned_at: new Date().toISOString(),
      });
      const { listEventsForCustomer } = require('../../src/services/customerAccountsService');
      const { shapeEvent } = require('../../src/services/customerPortalService');
      const rows = await listEventsForCustomer(customerId);
      expect(rows.map((r) => Number(r.id))).toContain(event.id);
      const shaped = rows.map(shapeEvent);
      expect(keysOf(shaped).has('internal_deadline')).toBe(false);
      expect(keysOf(rows).has('internal_deadline')).toBe(false);
      // Even handed the whole row, the portal shape drops it.
      const full = await db('events').where({ id: event.id }).first();
      expect(keysOf(shapeEvent(full)).has('internal_deadline')).toBe(false);
    });

    it('a webhook event subject carries no such key, even built from the whole row', async () => {
      const { id } = await makeEvent({ internal_deadline: DEADLINE });
      const full = await db('events').where({ id }).first();
      const { buildEventSubject } = require('../../src/services/webhookService');
      const subject = buildEventSubject(full);
      expect(keysOf(subject).has('internal_deadline')).toBe(false);
      expect(JSON.stringify(subject)).not.toContain(DEADLINE);
    });
  });

  it('migration 423 is idempotent and reversible', async () => {
    const migration = require('../../migrations/core/423_event_internal_deadline');
    await migration.up(db);
    await migration.down(db);
    expect(await db.schema.hasColumn('events', 'internal_deadline')).toBe(false);
    await migration.down(db);
    await migration.up(db);
    await migration.up(db);
    expect(await db.schema.hasColumn('events', 'internal_deadline')).toBe(true);
    const { id } = await makeEvent();
    expect(await stored(id)).toBeNull();
  });
});
