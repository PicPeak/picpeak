/**
 * The customer assignment a quote conversion writes must store assigned_at
 * the way a manual assignment does. When the conversion wrote ISO text and
 * the manual paths a Date (epoch ms on SQLite), SQLite sorted every text
 * value above every number, so getCustomerById listed an older converted
 * gallery above a newer manual one (issue 2707 review).
 */
const path = require('path');
const crypto = require('crypto');
const { spawnSync } = require('child_process');
const { bootCrmDb, seedMinimal } = require('./helpers/crmDb');

jest.setTimeout(120000);

let db; let cleanup; let adminId; let customerId;

beforeAll(async () => {
  ({ db, cleanup } = await bootCrmDb());
  ({ adminId, customerId } = await seedMinimal(db));
});

afterAll(async () => { if (cleanup) await cleanup(); });

test('a newer manual assignment is listed above an older converted one (SQLite, outside Jest)', async () => {
  const [q] = await db('quotes').insert({
    quote_number: 'Q-ORDER-1', customer_account_id: customerId, status: 'accepted', currency: 'CHF',
    issue_date: '2026-01-01', net_amount_minor: 100, vat_amount_minor: 0, shipping_amount_minor: 0,
    total_amount_minor: 100, deal_uuid: crypto.randomUUID(), created_by_admin_id: adminId,
  }).returning('id');
  const [e] = await db('events').insert({
    slug: 'manual-gallery', event_name: 'Manual', event_type: 'wedding', event_date: '2026-12-24',
    customer_email: 'c@example.com', admin_email: 'a@example.com', password_hash: 'x',
    share_link: '/gallery/manual-gallery/0123456789abcdef0123456789abcdef', share_token: '0123456789abcdef0123456789abcdef',
    expires_at: '2027-12-24T00:00:00.000Z', created_by: adminId, is_draft: false,
  }).returning('id');
  const manualEventId = e?.id ?? e;

  const child = spawnSync(process.execPath, [
    path.join(__dirname, 'helpers', 'assignmentOrderChild.js'),
    String(q?.id ?? q), String(adminId), String(customerId), String(manualEventId),
  ], { env: { ...process.env, NODE_ENV: 'test' }, encoding: 'utf8', timeout: 60000 });
  expect(child.stderr.split('\n').filter((l) => /Error/.test(l))).toEqual([]);
  const { convertedId, order } = JSON.parse(child.stdout.trim().split('\n').pop());
  expect(order).toEqual([manualEventId, convertedId]);

  const types = await db('event_customer_assignments').where({ customer_account_id: customerId })
    .select('event_id', db.raw('typeof(assigned_at) AS t'));
  expect(new Set(types.map((r) => r.t)).size).toBe(1);
});
