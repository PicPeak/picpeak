/**
 * Migration 394: per-kind WhatsApp templates, the customer opt-in, the
 * send-once stamps and the reminder settings. Re-runs are no-ops, down()
 * removes what up() added, and the reminder mail joins the database guard
 * that refuses unsealed account-recovery mail.
 */
process.env.JWT_SECRET = process.env.JWT_SECRET || 'migration-394-test-secret-at-least-32-chars';

const { bootCrmDb } = require('../integration/helpers/crmDb');
const migration = require('../../migrations/core/394_whatsapp_reminders');
const { decodeSettingValue } = require('../helpers/settingValue');

jest.setTimeout(120000);

let db; let cleanup;

const COLUMNS = [
  ['customer_accounts', 'whatsapp_opt_in'],
  ['customer_accounts', 'whatsapp_opt_in_at'],
  ['events', 'event_reminder_whatsapp_sent_at'],
  ['customer_invitations', 'reminder_sent_at'],
];
const SETTING_KEYS = [
  'crm_event_reminders_whatsapp',
  'crm_portal_invitation_reminder_days',
  'crm_portal_invitation_reminder_email',
  'crm_portal_invitation_reminder_whatsapp',
];

async function shape() {
  const columns = {};
  for (const [table, column] of COLUMNS) columns[`${table}.${column}`] = await db.schema.hasColumn(table, column);
  const settings = await db('app_settings').whereIn('setting_key', SETTING_KEYS).orderBy('setting_key')
    .select('setting_key', 'setting_value');
  return { table: await db.schema.hasTable('whatsapp_message_templates'), columns, settings };
}

beforeAll(async () => { ({ db, cleanup } = await bootCrmDb()); });
afterAll(async () => { if (cleanup) await cleanup(); });

test('up() added everything, off by default, and a re-run changes nothing', async () => {
  const before = await shape();
  expect(before.table).toBe(true);
  expect(Object.values(before.columns).every(Boolean)).toBe(true);
  expect(Object.fromEntries(before.settings.map((s) => [s.setting_key, decodeSettingValue(db, s.setting_value)]))).toEqual({
    crm_event_reminders_whatsapp: false,
    crm_portal_invitation_reminder_days: 0,
    crm_portal_invitation_reminder_email: true,
    crm_portal_invitation_reminder_whatsapp: false,
  });

  await db('whatsapp_message_templates').insert({ message_type: 'event_reminder', template_name: 'kept', enabled: true });
  await migration.up(db);
  expect(await shape()).toEqual(before);
  expect((await db('whatsapp_message_templates').first()).template_name).toBe('kept');

  const [{ id }] = await db('customer_accounts').insert({ email: 'optin@example.com', is_active: 1 }).returning('id');
  expect(Boolean((await db('customer_accounts').where({ id }).first()).whatsapp_opt_in)).toBe(false);
});

test('the database refuses an unsealed pending invitation reminder', async () => {
  await expect(db('email_queue').insert({
    recipient_email: 'invitee@example.com',
    email_type: 'customer_invitation_reminder',
    email_data: JSON.stringify({ invite_link: 'https://photos.example/customer/invite/abc' }),
    status: 'pending',
    retry_count: 0,
    created_at: new Date().toISOString(),
  })).rejects.toThrow(/protected storage/);
});

test('down() removes it all and up() brings it back, guard included', async () => {
  await migration.down(db);
  const gone = await shape();
  expect(gone.table).toBe(false);
  expect(Object.values(gone.columns).some(Boolean)).toBe(false);
  expect(gone.settings).toEqual([]);

  await migration.up(db);
  const back = await shape();
  expect(back.table).toBe(true);
  expect(Object.values(back.columns).every(Boolean)).toBe(true);
  expect(back.settings).toHaveLength(SETTING_KEYS.length);
  await expect(db('email_queue').insert({
    recipient_email: 'invitee@example.com',
    email_type: 'customer_invitation_reminder',
    email_data: JSON.stringify({ invite_link: 'x' }),
    status: 'pending',
    retry_count: 0,
    created_at: new Date().toISOString(),
  })).rejects.toThrow(/protected storage/);
  // The token guard on customer_invitations survives the column drop too.
  await expect(db('customer_invitations').insert({
    email: 'x@example.com', token: 'abc', invited_by: 1, expires_at: new Date().toISOString(),
  })).rejects.toThrow(/token_digest/);
});
