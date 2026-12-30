/**
 * The payment lock on a gallery (migration 355) is opened by full payment or
 * by the owner through POST /admin/booking/galleries/:id/unlock. An admin
 * assigned to the gallery reaches PUT /admin/events/:id too, and must not
 * open the lock there by clearing or rewriting its columns.
 */
const path = require('path');
const fs = require('fs');
const os = require('os');

process.env.NODE_ENV = 'test';
process.env.TEST_DATABASE_PATH = path.join(
  fs.mkdtempSync(path.join(os.tmpdir(), 'picpeak-paylock-')), 'db.sqlite',
);
process.env.JWT_SECRET = process.env.JWT_SECRET || 'paylock-test-secret';
process.env.STORAGE_PATH = fs.mkdtempSync(path.join(os.tmpdir(), 'picpeak-paylock-storage-'));

const request = require('supertest');
const express = require('express');
const cookieParser = require('cookie-parser');
const { bootCrmDb, seedMinimal, assignAdminRole, mintAdminToken } = require('../integration/helpers/crmDb');

describe('event update keeps the payment lock server-managed', () => {
  let db; let cleanup; let app; let eventId;
  const tok = {};
  const id = {};
  const as = (req, who) => req.set('Authorization', `Bearer ${tok[who]}`);
  const now = () => new Date().toISOString();

  async function mkAdmin(name, roleName) {
    const rows = await db('admin_users').insert({
      username: `paylock-${name}`, email: `paylock-${name}@example.com`,
      password_hash: 'x', must_change_password: false, created_at: now(),
    }).returning('id');
    const adminId = rows[0]?.id ?? rows[0];
    await assignAdminRole(db, adminId, roleName);
    tok[name] = mintAdminToken(adminId);
    return adminId;
  }

  beforeAll(async () => {
    ({ db, cleanup } = await bootCrmDb());
    await seedMinimal(db);
    id.owner = await mkAdmin('owner', 'editor');
    id.member = await mkAdmin('member', 'editor');

    const rows = await db('events').insert({
      slug: 'paylock-gallery', event_type: 'wedding', event_name: 'Locked',
      event_date: '2026-08-01', host_email: 'h@example.com', admin_email: 'a@example.com',
      password_hash: 'x', share_token: 'st-paylock', share_link: '/gallery/paylock-gallery/st-paylock',
      created_by: id.owner, expires_at: new Date(Date.now() + 30 * 864e5).toISOString(),
      is_active: 1, is_archived: 0, is_draft: 0, created_at: now(),
      payment_lock: 'full_payment', payment_lock_request_id: 77, payment_unlocked_at: null,
    }).returning('id');
    eventId = rows[0]?.id ?? rows[0];
    await db('event_admin_assignments').insert({
      event_id: eventId, admin_user_id: id.member, assigned_by: id.owner, created_at: now(),
    });

    app = express();
    app.use(express.json());
    app.use(cookieParser());
    app.use('/api/admin/events', require('../../src/routes/adminEvents'));
    app.use('/api/admin/booking', require('../../src/routes/adminBooking'));
    // eslint-disable-next-line no-unused-vars
    app.use((err, req, res, next) => {
      res.status(err.statusCode || err.status || 500).json({ error: err.message, code: err.code });
    });
  }, 120000);

  afterAll(async () => { if (cleanup) await cleanup(); });

  it('an assigned editor cannot clear or rewrite the lock through PUT /:id', async () => {
    const res = await as(request(app).put(`/api/admin/events/${eventId}`), 'member').send({
      event_name: 'Renamed by member',
      payment_lock: null,
      payment_lock_request_id: null,
      payment_unlocked_at: now(),
    });
    expect(res.status).toBe(200);
    const row = await db('events').where({ id: eventId }).first();
    expect(row.event_name).toBe('Renamed by member'); // the ordinary field applied
    expect(row.payment_lock).toBe('full_payment');
    expect(Number(row.payment_lock_request_id)).toBe(77);
    expect(row.payment_unlocked_at).toBeNull();
  });

  it('the owner cannot set it through PUT /:id either', async () => {
    const res = await as(request(app).put(`/api/admin/events/${eventId}`), 'owner')
      .send({ payment_lock: null });
    expect(res.status).toBe(200);
    const row = await db('events').where({ id: eventId }).first();
    expect(row.payment_lock).toBe('full_payment');
  });

  it('the dedicated unlock route stays owner-only and still opens the gallery', async () => {
    const denied = await as(request(app).post(`/api/admin/booking/galleries/${eventId}/unlock`), 'member');
    expect(denied.status).toBe(403);
    expect((await db('events').where({ id: eventId }).first()).payment_unlocked_at).toBeNull();

    const res = await as(request(app).post(`/api/admin/booking/galleries/${eventId}/unlock`), 'owner');
    expect(res.status).toBe(200);
    const row = await db('events').where({ id: eventId }).first();
    expect(row.payment_lock).toBe('full_payment');
    expect(row.payment_unlocked_at).not.toBeNull();
  });
});
