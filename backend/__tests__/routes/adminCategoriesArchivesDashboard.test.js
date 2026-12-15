'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

process.env.NODE_ENV = 'test';
process.env.TEST_DATABASE_PATH = path.join(
  fs.mkdtempSync(path.join(os.tmpdir(), 'picpeak-admin-fixes-')), 'db.sqlite',
);
process.env.JWT_SECRET = process.env.JWT_SECRET || 'admin-fixes-test-secret';

const express = require('express');
const request = require('supertest');
const { formatBoolean } = require('../../src/utils/dbCompat');
const { bootCrmDb } = require('../integration/helpers/crmDb');

jest.mock('../../src/middleware/auth', () => ({
  adminAuth: (req, _res, next) => {
    req.admin = { id: 1, username: 'admin', role: 'super_admin' };
    req.user = { id: 1, username: 'admin', role: 'super_admin' };
    next();
  },
}));

jest.mock('../../src/middleware/permissions', () => ({
  requirePermission: () => (_req, _res, next) => next(),
  requireSuperAdmin: () => (_req, _res, next) => next(),
  isSuperAdminUser: () => true,
  hasPermission: async () => true,
}));

describe('PR 2 — adminCategories, adminArchives, adminDashboard (#2677)', () => {
  let db;
  let cleanup;
  let app;

  beforeAll(async () => {
    const booted = await bootCrmDb();
    db = booted.db;
    cleanup = booted.cleanup;

    const adminCategoriesRouter = require('../../src/routes/adminCategories');
    const adminArchivesRouter = require('../../src/routes/adminArchives');
    const adminDashboardRouter = require('../../src/routes/adminDashboard');

    app = express();
    app.use(express.json());
    app.use('/api/admin/categories', adminCategoriesRouter);
    app.use('/api/admin/archives', adminArchivesRouter);
    app.use('/api/admin/dashboard', adminDashboardRouter);
  });

  afterAll(async () => {
    if (cleanup) await cleanup();
  });

  async function createEvent(overrides = {}) {
    const uniq = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const [row] = await db('events').insert({
      slug: `test-${uniq}`,
      event_type: 'wedding',
      event_name: `Test ${uniq}`,
      event_date: '2026-12-20',
      host_email: 'host@example.test',
      admin_email: 'admin@example.test',
      password_hash: 'hash',
      share_link: `https://example.test/gallery/test-${uniq}`,
      expires_at: new Date(Date.now() + 3 * 86400000).toISOString(),
      is_active: formatBoolean(true),
      is_archived: formatBoolean(false),
      temporarily_disabled: formatBoolean(false),
      ...overrides,
    }).returning('id');
    return row?.id ?? row;
  }

  test('POST /api/admin/categories treats string is_global="false" as event-scoped', async () => {
    const eventId = await createEvent();
    const res = await request(app)
      .post('/api/admin/categories')
      .send({ name: 'Ceremony String Bool', is_global: 'false', event_id: eventId });

    expect(res.status).toBe(200);
    const created = await db('photo_categories').where({ id: res.body.id }).first();
    expect(Boolean(created.is_global)).toBe(false);
    expect(Number(created.event_id)).toBe(Number(eventId));
  });

  test('DELETE /api/admin/archives/:id deletes notification_dismissals for the archived event', async () => {
    const eventId = await createEvent({ is_archived: formatBoolean(true), is_active: formatBoolean(false) });
    const [logRow] = await db('activity_logs').insert({
      activity_type: 'event_created',
      actor_type: 'admin',
      actor_id: 1,
      event_id: eventId,
      created_at: new Date().toISOString(),
    }).returning('id');
    const logId = logRow?.id ?? logRow;
    await db('notification_dismissals').insert({
      admin_id: 1,
      activity_log_id: logId,
      dismissed_at: new Date().toISOString(),
    });

    const res = await request(app).delete(`/api/admin/archives/${eventId}`);
    expect(res.status).toBe(200);

    const remaining = await db('notification_dismissals').where({ activity_log_id: logId });
    expect(remaining).toHaveLength(0);
  });

  test('GET /api/admin/dashboard/stats excludes temporarily_disabled galleries from expiringEvents', async () => {
    const before = await request(app).get('/api/admin/dashboard/stats');
    expect(before.status).toBe(200);

    await createEvent({
      temporarily_disabled: formatBoolean(true),
      expires_at: new Date(Date.now() + 2 * 86400000).toISOString(),
    });

    const after = await request(app).get('/api/admin/dashboard/stats');
    expect(after.status).toBe(200);
    expect(Number(after.body.expiringEvents)).toBe(Number(before.body.expiringEvents));
  });
});
