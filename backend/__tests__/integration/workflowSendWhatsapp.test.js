/**
 * Workflow action `send_whatsapp` (migration 394): sends the chosen template
 * slot to the run's customer — by customerAccountId, the customer entity, or
 * the event's customer account — only with opt-in, phone and an enabled
 * template; a dry run sends nothing; every stop is a skipped step with a
 * reason.
 */
process.env.JWT_SECRET = process.env.JWT_SECRET || 'workflow-send-whatsapp-test-secret';

const { bootCrmDb, seedMinimal } = require('./helpers/crmDb');
const { decryptEmailData, whatsappSealType } = require('../../src/utils/emailQueueEncryption');

jest.setTimeout(120000);

let db; let cleanup; let action;
let seq = 0;

async function setFlag(key, value) {
  await db('feature_flags').where({ key }).del();
  await db('feature_flags').insert({ key, value });
  require('../../src/middleware/requireFeatureFlag').invalidateFeatureFlagCache();
}

async function customer(extra = {}) {
  seq += 1;
  const [row] = await db('customer_accounts').insert({
    email: `wf${seq}@example.com`, display_name: `Customer ${seq}`, is_active: 1,
    phone: `+49 170 00000${String(seq).padStart(2, '0')}`, whatsapp_opt_in: 1, ...extra,
  }).returning('id');
  return row.id ?? row;
}

const run = (node, { entityType = null, entityId = null, vars = {} } = {}) => action({
  run: { id: 1, entity_type: entityType, entity_id: entityId },
  node: { config: node },
  vars,
  db,
});

const queued = () => db('whatsapp_queue').where({ message_type: 'custom_1' });

beforeAll(async () => {
  ({ db, cleanup } = await bootCrmDb());
  await seedMinimal(db);
  await setFlag('whatsapp', true);
  await db('whatsapp_configs').insert({ enabled: true, phone_number_id: '123', access_token: 'token', template_name: 'gallery_ready' });
  await db('whatsapp_message_templates').insert({
    message_type: 'custom_1', template_name: 'thanks', template_language: '',
    template_params: JSON.stringify(['customer_name', 'event_name']), enabled: true,
  });
  action = require('../../src/services/workflows').registry.getAction('send_whatsapp');
});
afterAll(async () => { if (cleanup) await cleanup(); });
beforeEach(async () => { await db('whatsapp_queue').del(); });

test('is registered and refuses a missing or unknown template slot', async () => {
  expect(typeof action).toBe('function');
  expect(await run({})).toEqual({ skipped: true, reason: 'no WhatsApp template slot selected' });
  expect(await run({ messageType: 'portal_invitation_reminder' })).toMatchObject({ skipped: true });
});

test('a dry run says what it would do and queues nothing', async () => {
  const id = await customer();
  expect(await run({ messageType: 'custom_1' }, { vars: { customerAccountId: id, __dryRun: true } }))
    .toEqual({ dryRun: true, would: 'send_whatsapp', messageType: 'custom_1' });
  expect(await queued()).toHaveLength(0);
});

test('queues to the run customer with the event values', async () => {
  const id = await customer();
  const [ev] = await db('events').insert({
    slug: 'wf-event', event_type: 'wedding', event_name: 'Garden Wedding', event_date: '2030-06-01',
    admin_email: 'admin@example.com', password_hash: 'x', share_link: 'wf-event-share',
    expires_at: new Date(Date.now() + 90 * 86400000).toISOString(),
  }).returning('id');
  const eventId = ev.id ?? ev;

  const res = await run({ messageType: 'custom_1' }, { vars: { customerAccountId: id, eventId } });
  expect(res).toEqual({ whatsapp_queued: 1, messageType: 'custom_1' });
  const [row] = await queued();
  expect(Number(row.event_id)).toBe(eventId);
  const data = decryptEmailData(whatsappSealType('custom_1'), JSON.parse(row.message_data), row.recipient_phone);
  expect(data).toMatchObject({ customer_name: `Customer ${seq}`, event_name: 'Garden Wedding', event_date: '2030-06-01' });

  // The event entity alone reaches its assigned customer.
  await db('whatsapp_queue').del();
  await db('event_customer_assignments').insert({ event_id: eventId, customer_account_id: id });
  expect(await run({ messageType: 'custom_1' }, { entityType: 'event', entityId: eventId }))
    .toMatchObject({ whatsapp_queued: 1 });
});

test('a customer entity run reaches that customer', async () => {
  const id = await customer();
  expect(await run({ messageType: 'custom_1' }, { entityType: 'customer', entityId: id })).toMatchObject({ whatsapp_queued: 1 });
});

test.each([
  ['no opt-in', { whatsapp_opt_in: 0 }, /not opted in/],
  ['no phone', { phone: null }, /no phone/],
  ['an inactive customer', { is_active: 0 }, /inactive/],
])('skips %s with the reason', async (_name, extra, reason) => {
  const id = await customer(extra);
  const res = await run({ messageType: 'custom_1' }, { vars: { customerAccountId: id } });
  expect(res.skipped).toBe(true);
  expect(res.reason).toMatch(reason);
  expect(await queued()).toHaveLength(0);
});

test('skips without a customer, without an enabled template, or with the flag off', async () => {
  expect(await run({ messageType: 'custom_1' })).toEqual({ skipped: true, reason: 'no customer for this run' });

  const id = await customer();
  expect(await run({ messageType: 'custom_2' }, { vars: { customerAccountId: id } }))
    .toEqual({ skipped: true, reason: 'no enabled whatsapp template for custom_2' });

  await setFlag('whatsapp', false);
  expect(await run({ messageType: 'custom_1' }, { vars: { customerAccountId: id } }))
    .toEqual({ skipped: true, reason: 'whatsapp feature is off' });
  await setFlag('whatsapp', true);
  expect(await queued()).toHaveLength(0);
});
