/**
 * Customer erasure clears the customer's WhatsApp queue (migration 394):
 * reminders are queued to opted-in customers by phone number, so erasing a
 * customer must cancel what has not gone out and leave no row holding the
 * number or its message data. Other customers' rows are untouched.
 */

const { bootCrmDb } = require('./helpers/crmDb');

jest.setTimeout(120000);

let db;
let cleanup;

beforeAll(async () => {
  ({ db, cleanup } = await bootCrmDb());
});

afterAll(async () => {
  await cleanup?.();
});

test('erasing a customer cancels and redacts their queued WhatsApp messages only', async () => {
  const { normalizePhone } = require('../../src/services/whatsappService');
  const { eraseCustomer } = require('../../src/services/customerAccountsService');
  const [{ id }] = await db('customer_accounts').insert({
    email: 'erase-whatsapp@example.test', first_name: 'Private', phone: '+49 151 2345 6789',
    is_active: true, whatsapp_opt_in: true, whatsapp_opt_in_at: new Date().toISOString(),
  }).returning('id');
  const phone = normalizePhone('+49 151 2345 6789');
  const other = normalizePhone('+49 151 9999 0000');
  const row = (recipient, status) => ({
    recipient_phone: recipient, message_type: 'event_reminder', status, retry_count: 0,
    message_data: JSON.stringify({ customer_name: 'Private' }), created_at: new Date().toISOString(),
  });
  await db('whatsapp_queue').insert([row(phone, 'pending'), row(phone, 'sent'), row(other, 'pending')]);

  await eraseCustomer(Number(id));

  const rows = await db('whatsapp_queue').orderBy('id');
  expect(rows.filter((r) => r.recipient_phone === phone)).toHaveLength(0);
  const erased = rows.filter((r) => r.recipient_phone === 'erased');
  expect(erased.map((r) => r.status).sort()).toEqual(['cancelled', 'sent']);
  for (const r of erased) expect(JSON.stringify(r.message_data)).not.toContain('Private');
  expect(rows.find((r) => r.recipient_phone === other).status).toBe('pending');
});
