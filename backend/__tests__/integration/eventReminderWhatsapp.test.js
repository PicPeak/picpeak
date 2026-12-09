/**
 * The pre-event reminder's WhatsApp copy (migration 394). It is queued with
 * the reminder email only when the setting, the whatsapp flag and config, an
 * enabled `event_reminder` template, the customer's opt-in and a phone number
 * are all there — and never a second time.
 */
process.env.JWT_SECRET = process.env.JWT_SECRET || 'event-reminder-whatsapp-test-secret';

const { bootCrmDb } = require('./helpers/crmDb');

jest.setTimeout(120000);

let db; let cleanup; let tmpDir; let service;
const prevCwd = process.cwd();

async function setSetting(key, value) {
  await db('app_settings')
    .insert({ setting_key: key, setting_value: JSON.stringify(value), setting_type: 'crm' })
    .onConflict('setting_key').merge();
}
async function setFlag(key, value) {
  await db('feature_flags').where({ key }).del();
  await db('feature_flags').insert({ key, value });
  require('../../src/middleware/requireFeatureFlag').invalidateFeatureFlagCache();
}

const dayOffset = (days) => new Date(Date.now() + days * 86400000).toISOString().slice(0, 10);
let seq = 0;

async function insertCustomer(extra = {}) {
  seq += 1;
  const [row] = await db('customer_accounts').insert({
    email: `bride${seq}@example.com`, display_name: `Bride ${seq}`, is_active: 1, phone: '+49 170 1234567',
    whatsapp_opt_in: 1, preferred_language: 'de', ...extra,
  }).returning('id');
  return row.id ?? row;
}

async function insertEvent(customerEmail) {
  seq += 1;
  const [row] = await db('events').insert({
    slug: `wedding-${seq}`, event_type: 'wedding', event_name: `Wedding ${seq}`, event_date: dayOffset(1),
    customer_email: customerEmail, admin_email: 'admin@example.com', password_hash: 'x',
    share_link: `wedding-${seq}-share`, expires_at: new Date(Date.now() + 90 * 86400000).toISOString(),
  }).returning('id');
  return row.id ?? row;
}

const queuedFor = (eventId) => db('whatsapp_queue').where({ event_id: eventId });

beforeAll(async () => {
  ({ db, cleanup, tmpDir } = await bootCrmDb());
  process.chdir(tmpDir);
  await setSetting('crm_event_reminders_enabled', true);
  await setSetting('crm_event_reminders_days_before', 2);
  await setSetting('crm_event_reminders_whatsapp', true);
  await setFlag('whatsapp', true);
  await db('whatsapp_configs').insert({ enabled: true, phone_number_id: '123', access_token: 'token', template_name: 'gallery_ready' });
  await db('whatsapp_message_templates').insert({
    message_type: 'event_reminder', template_name: 'event_soon', template_language: 'de_DE',
    template_params: JSON.stringify(['customer_name', 'event_name', 'event_date', 'days_until']), enabled: true,
  });
  service = require('../../src/services/eventReminderService');
}, 120000);

afterAll(async () => {
  process.chdir(prevCwd);
  if (cleanup) await cleanup();
});

test('queues the reminder by WhatsApp to an opted-in customer with a phone, once', async () => {
  const customerId = await insertCustomer();
  const customer = await db('customer_accounts').where({ id: customerId }).first();
  const eventId = await insertEvent(customer.email);

  await service.runEventReminderPass();
  const rows = await queuedFor(eventId);
  expect(rows).toHaveLength(1);
  expect(rows[0].message_type).toBe('event_reminder');
  expect(rows[0].recipient_phone).toBe('+491701234567');
  expect((await db('events').where({ id: eventId }).first()).event_reminder_whatsapp_sent_at).toBeTruthy();
  expect(await db('email_queue').where({ event_id: eventId })).toHaveLength(1);

  // Later ticks, and a direct call (the workflow action's path), add nothing.
  await service.runEventReminderPass();
  await db('events').where({ id: eventId }).update({ event_reminder_sent_at: null });
  await service.sendReminderForEvent(eventId);
  expect(await queuedFor(eventId)).toHaveLength(1);
});

test.each([
  ['no opt-in', { whatsapp_opt_in: 0 }],
  ['no phone', { phone: null }],
  ['inactive customer', { is_active: 0 }],
])('sends only the email with %s', async (_name, extra) => {
  const customerId = await insertCustomer(extra);
  const customer = await db('customer_accounts').where({ id: customerId }).first();
  const eventId = await insertEvent(customer.email);
  await service.sendReminderForEvent(eventId);
  expect(await db('email_queue').where({ event_id: eventId })).toHaveLength(1);
  expect(await queuedFor(eventId)).toHaveLength(0);
  expect((await db('events').where({ id: eventId }).first()).event_reminder_whatsapp_sent_at).toBeNull();
});

test('sends only the email when the setting, the template or the flag is off', async () => {
  const run = async () => {
    const customerId = await insertCustomer();
    const customer = await db('customer_accounts').where({ id: customerId }).first();
    const eventId = await insertEvent(customer.email);
    await service.sendReminderForEvent(eventId);
    return (await queuedFor(eventId)).length;
  };

  await setSetting('crm_event_reminders_whatsapp', false);
  expect(await run()).toBe(0);
  await setSetting('crm_event_reminders_whatsapp', true);

  await db('whatsapp_message_templates').where({ message_type: 'event_reminder' }).update({ enabled: false });
  expect(await run()).toBe(0);
  await db('whatsapp_message_templates').where({ message_type: 'event_reminder' }).update({ enabled: true });

  await setFlag('whatsapp', false);
  expect(await run()).toBe(0);
  await setFlag('whatsapp', true);

  expect(await run()).toBe(1);
});

test('an event without an inline address reaches its assigned opted-in customers', async () => {
  const customerId = await insertCustomer();
  seq += 1;
  const [row] = await db('events').insert({
    slug: `assigned-${seq}`, event_type: 'other', event_name: 'Assigned', event_date: dayOffset(1),
    admin_email: 'admin@example.com', password_hash: 'x', share_link: `assigned-${seq}-share`,
    expires_at: new Date(Date.now() + 90 * 86400000).toISOString(),
  }).returning('id');
  const eventId = row.id ?? row;
  await db('event_customer_assignments').insert({ event_id: eventId, customer_account_id: customerId });

  await service.sendReminderForEvent(eventId);
  expect(await queuedFor(eventId)).toHaveLength(1);
});
