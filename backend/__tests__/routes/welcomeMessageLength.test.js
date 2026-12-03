/**
 * The welcome message is capped at 10,000 characters on every write path
 * (issue 2701): admin create, admin update and the shared creation
 * validation the v1 API uses. The renderer runs synchronously in e-mail
 * processing, the share preview and the gallery, so it is never fed
 * megabytes. 10,000 is the limit translations of it already have.
 */
process.env.JWT_SECRET = 'welcome-length-secret-at-least-32-characters';
process.env.NODE_ENV = 'test';

const express = require('express');
const cookieParser = require('cookie-parser');
const request = require('supertest');
const { bootCrmDb, seedMinimal, assignAdminRole, mintAdminToken } = require('../integration/helpers/crmDb');

let db, cleanup, app, token, id;
const auth = (req) => req.set('Authorization', `Bearer ${token}`);
const base = {
  event_type: 'wedding', event_name: 'Long Welcome', event_date: '2026-09-01',
  customer_name: 'Client Person', customer_email: 'client@example.com', admin_email: 'admin@example.com',
  require_password: false, is_draft: true,
};

beforeAll(async () => {
  ({ db, cleanup } = await bootCrmDb());
  const { adminId } = await seedMinimal(db);
  await assignAdminRole(db, adminId, 'super_admin');
  token = mintAdminToken(adminId);
  app = express(); app.use(express.json({ limit: '1mb' })); app.use(cookieParser());
  app.use('/api/admin/events', require('../../src/routes/adminEvents'));
  // eslint-disable-next-line no-unused-vars
  app.use((err, req, res, next) => { res.status(err.statusCode || err.status || 500).json({ error: err.message, code: err.code }); });
  const created = await auth(request(app).post('/api/admin/events')).send({ ...base, welcome_message: 'a'.repeat(10000) });
  expect(created.status).toBe(200);
  id = created.body.id;
}, 120000);

afterAll(async () => { await cleanup(); });

test('admin create refuses a welcome message over 10,000 characters', async () => {
  const res = await auth(request(app).post('/api/admin/events')).send({ ...base, event_name: 'Too Long', welcome_message: 'a'.repeat(10001) });
  expect(res.status).toBe(400);
});

test('admin update keeps 10,000 and refuses 10,001', async () => {
  expect((await auth(request(app).put(`/api/admin/events/${id}`)).send({ welcome_message: 'b'.repeat(10000) })).status).toBe(200);
  const res = await auth(request(app).put(`/api/admin/events/${id}`)).send({ welcome_message: 'c'.repeat(10001) });
  expect(res.status).toBe(400);
  expect((await db('events').where({ id }).first()).welcome_message).toBe('b'.repeat(10000));
});

test('the shared creation validation (v1 API) refuses 10,001', async () => {
  // Required after the database is up, as the route modules are.
  const { validateCreationInput } = require('../../src/services/eventCreationValidation');
  await expect(validateCreationInput({ event_name: 'x', event_type: 'wedding', welcome_message: 'a'.repeat(10000) })).resolves.toBeTruthy();
  await expect(validateCreationInput({ event_name: 'x', event_type: 'wedding', welcome_message: 'a'.repeat(10001) })).rejects.toBeTruthy();
});

// Codex challenge round: one counting rule everywhere, code points (what a
// person sees as characters), so 10,000 emoji pass every path and 10,001
// fail every path.
describe('counted in characters as a person sees them (code points)', () => {
  const at = '\u{1F600}'.repeat(10000);
  const over = '\u{1F600}'.repeat(10001);

  test('admin create', async () => {
    expect((await auth(request(app).post('/api/admin/events')).send({ ...base, event_name: 'Emoji ok', welcome_message: at })).status).toBe(200);
    expect((await auth(request(app).post('/api/admin/events')).send({ ...base, event_name: 'Emoji over', welcome_message: over })).status).toBe(400);
  });

  test('admin update', async () => {
    expect((await auth(request(app).put(`/api/admin/events/${id}`)).send({ welcome_message: at })).status).toBe(200);
    expect((await auth(request(app).put(`/api/admin/events/${id}`)).send({ welcome_message: over })).status).toBe(400);
  });

  test('the shared creation validation (v1 API)', async () => {
    const { validateCreationInput } = require('../../src/services/eventCreationValidation');
    await expect(validateCreationInput({ event_name: 'x', event_type: 'wedding', welcome_message: at })).resolves.toBeTruthy();
    await expect(validateCreationInput({ event_name: 'x', event_type: 'wedding', welcome_message: over })).rejects.toBeTruthy();
  });

  test('a translation of the welcome message', async () => {
    const { validateItem } = require('../../src/services/contentTranslations');
    const item = (text) => ({ entity_type: 'event', entity_id: id, field: 'welcome_message', language: 'de', text });
    expect(() => validateItem(item(at), 0)).not.toThrow();
    expect(() => validateItem(item(over), 0)).toThrow(/at most 10000/);
    // What is accepted is stored as it was sent, not cut in UTF-16 units.
    expect(validateItem(item(at), 0).text).toBe(at);
    const mixed = `${'a'.repeat(9999)}😀`;
    expect(validateItem(item(mixed), 0).text).toBe(mixed);
  });
});

