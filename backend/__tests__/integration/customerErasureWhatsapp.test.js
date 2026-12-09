/**
 * Customer erasure clears the customer's WhatsApp queue (migration 394).
 * Rows are found by their owner (customer_account_id), so a number the
 * customer used before is covered and another customer on the same number is
 * not; rows without an owner (per-event gallery messages) fall back to the
 * customer's current number. What has not gone out is cancelled, and no row
 * keeps the number or its message data.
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

test('erasing a customer cancels and redacts their own queued WhatsApp messages only', async () => {
  const { normalizePhone } = require('../../src/services/whatsappService');
  const { eraseCustomer } = require('../../src/services/customerAccountsService');
  const customer = (email, phone) => ({
    email, first_name: 'Private', phone, is_active: true, whatsapp_opt_in: true,
    whatsapp_opt_in_at: new Date().toISOString(),
  });
  const [{ id }] = await db('customer_accounts').insert(customer('erase-whatsapp@example.test', '+49 151 2345 6789')).returning('id');
  const [{ id: otherId }] = await db('customer_accounts').insert(customer('same-number@example.test', '+49 151 2345 6789')).returning('id');
  const current = normalizePhone('+49 151 2345 6789');
  const previous = normalizePhone('+49 151 1111 2222');
  const row = (recipient, status, owner) => ({
    recipient_phone: recipient, message_type: 'event_reminder', status, retry_count: 0, customer_account_id: owner,
    message_data: JSON.stringify({ customer_name: 'Private' }), created_at: new Date().toISOString(),
  });
  await db('whatsapp_queue').insert([
    row(previous, 'pending', id), // queued before the customer changed number
    row(current, 'sending', id), // mid-send when the erasure starts
    row(current, 'sent', id),
    row(current, 'pending', null), // a per-event gallery message to this number
    row('+49 151 2345 6789', 'pending', null), // the same, stored as entered
    row(current, 'pending', otherId), // another customer sharing the number
  ]);

  await eraseCustomer(Number(id));

  const rows = await db('whatsapp_queue').orderBy('id');
  const erased = rows.filter((r) => r.recipient_phone === 'erased');
  expect(erased.map((r) => r.status)).toEqual(['cancelled', 'cancelled', 'sent', 'cancelled', 'cancelled']);
  for (const r of erased) expect(JSON.stringify(r.message_data)).not.toContain('Private');
  const kept = rows.find((r) => Number(r.customer_account_id) === Number(otherId));
  expect(kept).toMatchObject({ recipient_phone: current, status: 'pending' });
});
