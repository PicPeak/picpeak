/**
 * GET/PUT /admin/whatsapp/config carry the per-kind templates (migration
 * 394): every kind is listed, a save round-trips, unknown parameter keys are
 * dropped, and a bad name / unknown kind / enabled-without-name rejects the
 * whole save. Also the customer WhatsApp opt-in and its consent stamp.
 */
process.env.JWT_SECRET = process.env.JWT_SECRET || 'admin-whatsapp-templates-test-secret';

jest.mock('../../src/middleware/auth', () => ({
  adminAuth: (req, res, next) => { req.admin = { id: 1, username: 'tester' }; next(); },
}));
jest.mock('../../src/middleware/permissions', () => ({ requirePermission: () => (req, res, next) => next() }));
jest.mock('../../src/middleware/requireFeatureFlag', () => ({
  ...jest.requireActual('../../src/middleware/requireFeatureFlag'),
  requireFeatureFlag: () => (req, res, next) => next(),
}));

const express = require('express');
const request = require('supertest');
const { bootCrmDb, seedMinimal } = require('../integration/helpers/crmDb');

jest.setTimeout(120000);

let db; let cleanup; let app; let customerId; let adminId;

const BASE = {
  phone_number_id: '123', waba_id: '', access_token: 'secret-token', template_name: 'gallery_ready',
  template_language: '', template_params: [], enabled: true,
};

beforeAll(async () => {
  ({ db, cleanup } = await bootCrmDb());
  ({ customerId, adminId } = await seedMinimal(db));
  app = express();
  app.use(express.json());
  app.use('/whatsapp', require('../../src/routes/adminWhatsapp'));
});
afterAll(async () => { if (cleanup) await cleanup(); });

test('GET lists every kind, unconfigured ones blank and off', async () => {
  const res = await request(app).get('/whatsapp/config').expect(200);
  expect(res.body.templates.map((t) => t.message_type))
    .toEqual(['event_reminder', 'portal_invitation_reminder', 'custom_1', 'custom_2', 'custom_3']);
  expect(res.body.templates[0]).toMatchObject({
    template_name: '', enabled: false, template_params: ['customer_name', 'event_name', 'event_date'],
  });
  expect(res.body.templates[1].allowed_params).toContain('invitation_link');
});

test('PUT round-trips the templates and drops unknown parameter keys', async () => {
  await request(app).put('/whatsapp/config').send({
    ...BASE,
    templates: [
      {
        message_type: 'event_reminder', template_name: 'wedding_soon', template_language: 'de_DE',
        template_params: ['days_until', 'gallery_link', 'customer_name', 'days_until'], enabled: true,
      },
      { message_type: 'custom_2', template_name: '', template_language: '', template_params: [], enabled: false },
    ],
  }).expect(200);

  const res = await request(app).get('/whatsapp/config').expect(200);
  const byType = Object.fromEntries(res.body.templates.map((t) => [t.message_type, t]));
  expect(byType.event_reminder).toMatchObject({
    template_name: 'wedding_soon', template_language: 'de_DE', template_params: ['days_until', 'customer_name'], enabled: true,
  });
  expect(byType.custom_2).toMatchObject({ template_name: '', enabled: false });
  expect(res.body.access_token).toBe('********');

  // A save without `templates` leaves them as they are.
  await request(app).put('/whatsapp/config').send({ ...BASE, access_token: '********' }).expect(200);
  const again = await request(app).get('/whatsapp/config').expect(200);
  expect(again.body.templates.find((t) => t.message_type === 'event_reminder').template_name).toBe('wedding_soon');
});

test.each([
  ['a template name Meta would not accept', { message_type: 'custom_1', template_name: 'Bad Name!', enabled: false }, /lowercase/],
  ['an enabled kind without a name', { message_type: 'custom_1', template_name: '', enabled: true }, /required/],
  ['an unknown kind', { message_type: 'gallery_created', template_name: 'x', enabled: false }, /Unknown WhatsApp message type/],
])('PUT rejects %s and saves nothing', async (_name, entry, message) => {
  const before = await db('whatsapp_message_templates').orderBy('id').select('*');
  const res = await request(app).put('/whatsapp/config').send({
    ...BASE, access_token: '********', template_name: 'changed_gallery',
    templates: [{ message_type: 'custom_3', template_name: 'fine', enabled: true }, entry],
  }).expect(400);
  expect(res.body.error).toMatch(message);
  expect(await db('whatsapp_message_templates').orderBy('id').select('*')).toEqual(before);
  expect((await db('whatsapp_configs').first()).template_name).toBe('gallery_ready');
});

test('the customer opt-in is stamped when switched on and cleared when off', async () => {
  const service = require('../../src/services/customerAccountsService');
  let customer = await service.updateCustomer(customerId, { whatsapp_opt_in: true }, adminId);
  expect(Boolean(customer.whatsapp_opt_in)).toBe(true);
  const stamp = customer.whatsapp_opt_in_at;
  expect(stamp).toBeTruthy();

  // Saving the form again with it still on keeps the moment consent was given.
  customer = await service.updateCustomer(customerId, { whatsapp_opt_in: true, phone: '+41 79 000 00 00' }, adminId);
  expect(customer.whatsapp_opt_in_at).toBe(stamp);

  customer = await service.updateCustomer(customerId, { whatsapp_opt_in: false }, adminId);
  expect(Boolean(customer.whatsapp_opt_in)).toBe(false);
  expect(customer.whatsapp_opt_in_at).toBeNull();
});
