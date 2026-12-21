'use strict';

/**
 * Photo sales by bank transfer (modules/photoSales/invoiceCheckout.js):
 * an assigned customer orders on invoice, the photographer confirms (the
 * invoice is created only then), and paying the invoice releases the
 * photos. Real routes on a migrated SQLite database.
 */

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

// Before anything loads db.js, which binds to this path on first require.
process.env.TEST_DATABASE_PATH = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'picpeak-bank-transfer-')), 'test.sqlite');

const request = require('supertest');
const jwt = require('jsonwebtoken');
const express = require('express');
const { bootCrmDb, seedMinimal, assignAdminRole, mintAdminToken, buildRouteApp } = require('./helpers/crmDb');

jest.mock('../../src/services/emailProcessor', () => ({
  ...jest.requireActual('../../src/services/emailProcessor'),
  queueEmail: jest.fn(async () => true),
  getSupportEmail: jest.fn(async () => 'support@example.test'),
}));
jest.mock('../../src/utils/frontendUrl', () => ({
  ...jest.requireActual('../../src/utils/frontendUrl'),
  getFrontendBaseUrl: jest.fn(async () => 'https://photos.example.test'),
  getApiBaseUrl: jest.fn(async () => 'https://photos.example.test/api'),
}));

jest.setTimeout(120000);

// Loaded after bootCrmDb: db.js binds to the database path set there.
let queueEmail; let invoiceCheckout; let promoIdentity;
let db; let cleanup; let adminId; let customerId; let adminToken;
let galleryApp; let statusApp; let adminApp;
let event; let photoIds; let browserKey; let seq = 0;

const idOf = (row) => (typeof row === 'object' ? row.id : row);

function customerToken(extra = {}) {
  return jwt.sign({
    type: 'gallery', eventId: event.id, eventSlug: event.slug, accessLevel: 'guest',
    via: 'customer', customerId, jti: crypto.randomUUID(), ...extra,
  }, process.env.JWT_SECRET, { expiresIn: '1h', issuer: 'picpeak-auth' });
}
function guestToken() {
  return jwt.sign({ type: 'gallery', eventId: event.id, eventSlug: event.slug, jti: crypto.randomUUID() },
    process.env.JWT_SECRET, { expiresIn: '1h', issuer: 'picpeak-auth' });
}
function checkout(body = {}, token = customerToken()) {
  return request(galleryApp).post(`/api/gallery/${event.slug}/checkout`)
    .set('X-Forwarded-For', `198.51.100.${(++seq % 250) + 1}`)
    .set('Authorization', `Bearer ${token}`)
    .send({ provider: 'invoice', photoIds: photoIds.slice(0, 2), checkoutKey: crypto.randomUUID(), browserKey, language: 'de', ...body });
}
const admin = (method, path) => request(adminApp)[method](`/api/admin/events/${event.id}${path}`)
  .set('Authorization', `Bearer ${adminToken}`);
const orderOf = (response) => db('photo_purchase_orders')
  .where({ checkout_token: response.body.return_url.split('/').pop() }).first();
const pay = (invoiceId, amountMinor) => require('../../src/services/invoiceService')
  .markPaid(invoiceId, { amountMinor, paymentMethod: 'bank_transfer' }, adminId);
const enable = async (vatCode = 'UN81', enabled = true) => {
  const { revision } = await invoiceCheckout.invoiceSettings();
  await invoiceCheckout.saveInvoiceSettings({ revision, enabled, vatCode });
};

beforeAll(async () => {
  ({ db, cleanup } = await bootCrmDb());
  ({ queueEmail } = require('../../src/services/emailProcessor'));
  invoiceCheckout = require('../../src/modules/photoSales/invoiceCheckout');
  promoIdentity = require('../../src/modules/photoSales/promoIdentity');
  ({ adminId, customerId } = await seedMinimal(db));
  await assignAdminRole(db, adminId, 'super_admin');
  adminToken = mintAdminToken(adminId);
  await db('customer_accounts').where({ id: customerId }).update({ email: 'client@example.test', is_active: true });
  // Bank transfer needs Bills switched on and an account the invoice can name.
  await db('feature_flags').where({ key: 'bills' }).del();
  await db('feature_flags').insert({ key: 'bills', value: true });
  await db('business_bank_accounts').insert({ business_profile_id: 1, label: 'Main', iban: 'DE89370400440532013000', currency: 'EUR', is_default: true });
  // Public routes run without a CRM context in production (server.js starts
  // the listener under withoutCrmContext); so do they here, rather than
  // under Jest's trusted fixture context, which would hide CRM reads.
  const denied = (mount, router) => {
    const app = express();
    app.set('trust proxy', true);
    app.use(express.json());
    app.use((req, res, next) => require('../../src/database/crmAccess').withoutCrmContext(async () => next()));
    app.use(mount, router);
    return app;
  };
  galleryApp = denied('/api/gallery', require('../../src/routes/gallery/stripeCheckout'));
  statusApp = denied('/api/photo-checkout', require('../../src/routes/photoCheckout'));
  adminApp = buildRouteApp('/api/admin/events', require('../../src/routes/adminEvents'));
});
afterAll(async () => { if (cleanup) await cleanup(); });

beforeEach(async () => {
  browserKey = crypto.randomBytes(32).toString('hex');
  const slug = `transfer-${crypto.randomUUID()}`;
  const [row] = await db('events').insert({
    slug, event_name: 'Wedding sales', event_type: 'wedding', event_date: '2026-10-01',
    host_email: 'host@example.test', admin_email: 'admin@example.test', password_hash: 'x',
    share_link: `/gallery/${slug}/share`, share_token: crypto.randomUUID(),
    expires_at: new Date(Date.now() + 60 * 864e5).toISOString(), is_active: 1, is_archived: 0, is_draft: 0,
    require_password: 0, allow_downloads: 1, is_priced: 1, photo_price: 5, free_photo_count: 0, created_by: adminId,
  }).returning('id');
  event = { id: idOf(row), slug };
  await db('event_customer_assignments').insert({ event_id: event.id, customer_account_id: customerId });
  photoIds = [];
  for (let i = 0; i < 3; i++) {
    const [photo] = await db('photos').insert({ event_id: event.id, filename: `p-${i}.jpg`, original_filename: `IMG_${i}.jpg`,
      path: `private/p-${i}.jpg`, type: 'individual', media_type: 'image', mime_type: 'image/jpeg', processing_status: 'complete' }).returning('id');
    photoIds.push(idOf(photo));
  }
  await enable();
  queueEmail.mockClear();
});

describe('gross prices on a net invoice', () => {
  const { vatMinorFor } = require('../../src/utils/vatAmount');
  test('the invoice total never exceeds the agreed gross price, and matches it whenever it can', () => {
    for (const rate of [0, 2.6, 7, 8.1, 19, 20]) {
      for (let gross = 1; gross <= 5000; gross += 7) {
        const net = invoiceCheckout.netForGross(gross, rate);
        const total = net + vatMinorFor(net, rate);
        expect(total).toBeLessThanOrEqual(gross);
        expect(gross - total).toBeLessThanOrEqual(1);
      }
    }
    expect(invoiceCheckout.netForGross(1000, 19)).toBe(840);
  });

  test('the lines add up to the net total, a promo line is marked and priced at its share', () => {
    const quote = { locale: 'en', lines: [
      { photoId: 1, name: 'A.jpg', originalAmountCents: 333, amountCents: 333 },
      { photoId: 2, name: 'B.jpg', originalAmountCents: 333, amountCents: 0 },
      { photoId: 3, name: 'C.jpg', originalAmountCents: 334, amountCents: 334 },
    ] };
    const lines = invoiceCheckout.invoiceLines(quote, 19);
    expect(lines.reduce((sum, l) => sum + l.unit_price_minor, 0)).toBe(invoiceCheckout.netForGross(667, 19));
    expect(lines[1]).toMatchObject({ unit_price_minor: 0, details_text: expect.stringContaining('promo') });
    expect(lines.map((l) => l.position)).toEqual([1, 2, 3]);
  });
});

describe('settings', () => {
  test('a stale revision and an unknown VAT code are refused', async () => {
    await expect(invoiceCheckout.saveInvoiceSettings({ revision: 'stale', enabled: true, vatCode: null })).rejects.toThrow('changed');
    const { revision } = await invoiceCheckout.invoiceSettings();
    await expect(invoiceCheckout.saveInvoiceSettings({ revision, enabled: true, vatCode: 'NOPE' })).rejects.toThrow('VAT code');
    await expect(invoiceCheckout.saveInvoiceSettings({ revision, enabled: true, vatCode: 'VST81' })).rejects.toThrow('VAT code');
  });

  test('an explicit "no VAT" setting is ready; a VAT code switched off afterwards is not', async () => {
    await enable(null);
    expect(await invoiceCheckout.invoiceSettings()).toMatchObject({ ready: true, vat_code: null, vat_rate: 0 });
    await enable('UN81');
    await db('vat_codes').where({ code: 'UN81' }).update({ active: false });
    try {
      expect((await invoiceCheckout.invoiceSettings()).ready).toBe(false);
    } finally {
      await db('vat_codes').where({ code: 'UN81' }).update({ active: true });
    }
  });
});

describe('who may order on invoice', () => {
  test('an anonymous gallery guest is refused', async () => {
    const res = await checkout({}, guestToken());
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('CHECKOUT_INVOICE_CUSTOMER_REQUIRED');
    expect(await db('photo_purchase_orders').where({ gallery_id: event.id }).first()).toBeUndefined();
  });

  test('a customer not assigned to this gallery is refused', async () => {
    await db('event_customer_assignments').where({ event_id: event.id }).del();
    // The gallery session itself ends with the assignment.
    expect((await checkout()).status).toBeGreaterThanOrEqual(401);
    expect(await db('photo_purchase_orders').where({ gallery_id: event.id }).first()).toBeUndefined();
    expect(await invoiceCheckout.invoiceAvailableFor(await db('events').where({ id: event.id }).first(), customerId)).toBe(false);
  });

  test('a customer with bills turned off is refused', async () => {
    await db('customer_accounts').where({ id: customerId }).update({ feature_bills: false });
    try {
      expect((await checkout()).body.code).toBe('CHECKOUT_INVOICE_CUSTOMER_REQUIRED');
    } finally {
      await db('customer_accounts').where({ id: customerId }).update({ feature_bills: true });
    }
  });

  test('switched off, the provider is unavailable even for the customer', async () => {
    await enable('UN81', false);
    const res = await checkout();
    expect(res.status).toBe(503);
    expect(await invoiceCheckout.invoiceAvailableFor(await db('events').where({ id: event.id }).first(), customerId)).toBe(false);
  });
});

describe('the order flow', () => {
  test('ordering creates no invoice; confirming creates and schedules one at the agreed gross price', async () => {
    const invoicesBefore = Number((await db('invoices').count({ n: 'id' }).first()).n);
    const res = await checkout();
    expect(res.status).toBe(200);
    expect(res.body.return_url).toMatch(/^\/photo-checkout\/[0-9a-f]{48}$/);
    const order = await orderOf(res);
    expect(order).toMatchObject({ payment_provider: 'invoice', status: 'awaiting_confirmation', buyer_email: 'client@example.test', total_cents: 1000 });
    expect(Number(order.customer_account_id)).toBe(customerId);
    expect(Number((await db('invoices').count({ n: 'id' }).first()).n)).toBe(invoicesBefore);

    // The photographer sees it with its customer and confirms.
    const list = await admin('get', '/photo-orders');
    expect(list.status).toBe(200);
    expect(list.body.orders[0]).toMatchObject({ status: 'awaiting_confirmation', photo_count: 2, customer: { id: customerId } });
    const confirmed = await admin('post', `/photo-orders/${encodeURIComponent(order.order_id)}/confirm`);
    expect(confirmed.status).toBe(200);
    expect(confirmed.body.status).toBe('awaiting_payment');

    const after = await db('photo_purchase_orders').where({ id: order.id }).first();
    const invoice = await db('invoices').where({ id: after.invoice_id }).first();
    expect(Number(invoice.customer_account_id)).toBe(customerId);
    expect(Number(invoice.event_id)).toBe(event.id);
    expect(invoice.vat_code).toBe('UN81');
    expect(Number(invoice.total_amount_minor)).toBe(1000);
    expect(invoice.scheduled_send_at).toBeTruthy();
    const lines = await db('invoice_line_items').where({ invoice_id: invoice.id }).orderBy('position');
    expect(lines.map((l) => l.description)).toEqual(['IMG_0.jpg', 'IMG_1.jpg']);
    expect(lines.reduce((sum, l) => sum + Number(l.line_total_minor), 0)).toBe(Number(invoice.net_amount_minor));

    // Confirming again changes nothing.
    expect((await admin('post', `/photo-orders/${encodeURIComponent(order.order_id)}/confirm`)).status).toBe(200);
    expect(Number((await db('invoices').count({ n: 'id' }).first()).n)).toBe(invoicesBefore + 1);

    // The buyer's status page names the invoice once it was sent, not before.
    const statusOf = () => request(statusApp).get(`/api/photo-checkout/${order.checkout_token}`).set('X-Photo-Checkout-Key', browserKey);
    const scheduled = await statusOf();
    expect(scheduled.body).toMatchObject({ status: 'awaiting_payment', invoice: { status: 'scheduled' }, ordered_photo_ids: photoIds.slice(0, 2) });
    expect(scheduled.body.invoice.number).toBeUndefined();
    await db('invoices').where({ id: invoice.id }).update({ status: 'sent' });
    expect((await statusOf()).body).toMatchObject({ status: 'awaiting_payment', payment_provider: 'invoice', invoice: { number: invoice.invoice_number, total_cents: 1000 } });
  });

  test('a partial payment releases nothing; the full payment releases the photos and mails the link', async () => {
    const order = await orderOf(await checkout());
    await admin('post', `/photo-orders/${encodeURIComponent(order.order_id)}/confirm`).expect(200);
    const { invoice_id: invoiceId } = await db('photo_purchase_orders').where({ id: order.id }).first();

    await pay(invoiceId, 400);
    expect((await db('photo_purchase_orders').where({ id: order.id }).first()).status).toBe('awaiting_payment');
    expect(await db('photo_purchases').where({ order_id: order.order_id }).first()).toBeUndefined();

    await pay(invoiceId, 600);
    const paid = await db('photo_purchase_orders').where({ id: order.id }).first();
    expect(paid.status).toBe('completed');
    expect(Boolean(paid.email_sent)).toBe(true);
    const purchases = await db('photo_purchases').where({ order_id: order.order_id });
    expect(purchases.map((p) => Number(p.photo_id)).sort()).toEqual(photoIds.slice(0, 2).sort());
    expect(purchases.every((p) => p.buyer_email === 'client@example.test')).toBe(true);
    expect(queueEmail).toHaveBeenCalledWith(null, 'client@example.test', 'photo_purchase_access', expect.objectContaining({ photo_count: 2 }), expect.anything());

    const status = await request(statusApp).get(`/api/photo-checkout/${order.checkout_token}`).set('X-Photo-Checkout-Key', browserKey);
    expect(status.body).toMatchObject({ status: 'completed', download_url: `/purchased-downloads/${paid.access_token}` });
  });

  test('declining before the invoice cancels; after it, the invoice has to be cancelled first', async () => {
    const early = await orderOf(await checkout());
    const declined = await admin('post', `/photo-orders/${encodeURIComponent(early.order_id)}/decline`);
    expect(declined.status).toBe(200);
    expect((await db('photo_purchase_orders').where({ id: early.id }).first()).status).toBe('cancelled');

    const late = await orderOf(await checkout());
    await admin('post', `/photo-orders/${encodeURIComponent(late.order_id)}/confirm`).expect(200);
    const refused = await admin('post', `/photo-orders/${encodeURIComponent(late.order_id)}/decline`);
    expect(refused.status).toBe(409);
    expect(refused.body.error).toMatch(/Storno/);
    const { invoice_id: invoiceId } = await db('photo_purchase_orders').where({ id: late.id }).first();
    await db('invoices').where({ id: invoiceId }).update({ status: 'cancelled' });
    expect((await admin('post', `/photo-orders/${encodeURIComponent(late.order_id)}/decline`)).status).toBe(200);
    expect((await db('photo_purchase_orders').where({ id: late.id }).first()).status).toBe('cancelled');
  });

  test('a payment while the gallery is closed needs attention, and the photographer releases it later', async () => {
    const order = await orderOf(await checkout());
    await admin('post', `/photo-orders/${encodeURIComponent(order.order_id)}/confirm`).expect(200);
    const { invoice_id: invoiceId } = await db('photo_purchase_orders').where({ id: order.id }).first();
    await db('events').where({ id: event.id }).update({ expires_at: new Date(Date.now() - 864e5).toISOString() });
    await pay(invoiceId, 1000);
    const held = await db('photo_purchase_orders').where({ id: order.id }).first();
    expect(held).toMatchObject({ status: 'awaiting_payment', recovery_error: 'GALLERY_UNAVAILABLE' });
    expect(Boolean(held.recovery_needs_attention)).toBe(true);
    const refused = await admin('post', `/photo-orders/${encodeURIComponent(order.order_id)}/release`);
    expect(refused.status).toBe(409);

    await db('events').where({ id: event.id }).update({ expires_at: new Date(Date.now() + 30 * 864e5).toISOString() });
    const released = await admin('post', `/photo-orders/${encodeURIComponent(order.order_id)}/release`);
    expect(released.status).toBe(200);
    const done = await db('photo_purchase_orders').where({ id: order.id }).first();
    expect(done.status).toBe('completed');
    expect(Boolean(done.recovery_needs_attention)).toBe(false);
  });

  test('an unpaid order cannot be released by hand', async () => {
    const order = await orderOf(await checkout());
    await admin('post', `/photo-orders/${encodeURIComponent(order.order_id)}/confirm`).expect(200);
    const res = await admin('post', `/photo-orders/${encodeURIComponent(order.order_id)}/release`);
    expect(res.status).toBe(409);
    expect(await db('photo_purchases').where({ order_id: order.order_id }).first()).toBeUndefined();
  });

  test('a retried checkout returns the same order; a customer cannot pile up open orders', async () => {
    const checkoutKey = crypto.randomUUID();
    const first = await checkout({ checkoutKey });
    const again = await checkout({ checkoutKey });
    expect(again.body.return_url).toBe(first.body.return_url);
    // One open order so far; the cap is ten per customer and gallery. Each
    // further order takes a photo of its own (a photo is ordered only once).
    const more = [];
    for (let i = 0; i < 10; i++) {
      const [photo] = await db('photos').insert({ event_id: event.id, filename: `extra-${i}.jpg`, original_filename: `EXTRA_${i}.jpg`,
        path: `private/extra-${i}.jpg`, type: 'individual', media_type: 'image', mime_type: 'image/jpeg', processing_status: 'complete' }).returning('id');
      more.push(idOf(photo));
    }
    for (let i = 0; i < 9; i++) expect((await checkout({ photoIds: [more[i]] })).status).toBe(200);
    const capped = await checkout({ photoIds: [more[9]] });
    expect(capped.status).toBe(409);
    expect(capped.body.code).toBe('CHECKOUT_INVOICE_LIMIT');
  });
});

describe('gallery promo', () => {
  const promoGrant = () => promoIdentity.issueGrant({
    gallery_id: event.id, browser_hash: promoIdentity.browserHash(browserKey), email_hash: promoIdentity.emailHash('client@example.test'),
  });
  beforeEach(() => db('events').where({ id: event.id }).update({ free_photo_count: 1, promo_code: 'FOTO-ONCE' }));

  test('a fully discounted order is released on confirmation without an invoice', async () => {
    const order = await orderOf(await checkout({ photoIds: [photoIds[0]], promoCode: 'FOTO-ONCE', promoGrant: promoGrant() }));
    expect(Number(order.total_cents)).toBe(0);
    await admin('post', `/photo-orders/${encodeURIComponent(order.order_id)}/confirm`).expect(200);
    const done = await db('photo_purchase_orders').where({ id: order.id }).first();
    expect(done).toMatchObject({ status: 'completed', invoice_id: null });
    expect(Boolean(done.promo_used)).toBe(true);
  });

  test('a partly discounted order invoices the rest; declining frees the promo again', async () => {
    const order = await orderOf(await checkout({ promoCode: 'FOTO-ONCE', promoGrant: promoGrant() }));
    expect(Number(order.total_cents)).toBe(500);
    expect(Number(order.promo_gallery_id)).toBe(event.id);
    await admin('post', `/photo-orders/${encodeURIComponent(order.order_id)}/confirm`).expect(200);
    const { invoice_id: invoiceId } = await db('photo_purchase_orders').where({ id: order.id }).first();
    // 5.00 gross is not reachable at 8.1 % VAT on a net invoice (4.62 + 0.37
    // or 4.63 + 0.38): the buyer is billed the cent less, never more.
    const { vatMinorFor } = require('../../src/utils/vatAmount');
    const net = invoiceCheckout.netForGross(500, 8.1);
    expect(Number((await db('invoices').where({ id: invoiceId }).first()).total_amount_minor)).toBe(net + vatMinorFor(net, 8.1));
    expect(Number((await db('photo_purchase_orders').where({ id: order.id }).first()).total_cents)).toBe(499);
    await db('invoices').where({ id: invoiceId }).update({ status: 'cancelled' });
    await admin('post', `/photo-orders/${encodeURIComponent(order.order_id)}/decline`).expect(200);
    expect((await db('photo_purchase_orders').where({ id: order.id }).first()).promo_gallery_id).toBeNull();
  });
});

describe('review follow-ups', () => {
  const confirmOrder = async (order) => {
    await admin('post', `/photo-orders/${encodeURIComponent(order.order_id)}/confirm`).expect(200);
    return db('photo_purchase_orders').where({ id: order.id }).first();
  };

  test('the public status page reads the invoice without a CRM context', async () => {
    const order = await confirmOrder(await orderOf(await checkout()));
    await db('invoices').where({ id: order.invoice_id }).update({ status: 'sent' });
    const status = await request(statusApp).get(`/api/photo-checkout/${order.checkout_token}`).set('X-Photo-Checkout-Key', browserKey);
    expect(status.status).toBe(200);
    expect(status.body.invoice).toMatchObject({ total_cents: 1000 });
  });

  test('an admin who cannot see the invoice still cannot decline past it', async () => {
    const order = await confirmOrder(await orderOf(await checkout()));
    const service = require('../../src/services/userManagementService');
    const role = await service.createRole({ name: `events_only_${crypto.randomBytes(4).toString('hex')}`, permissions: ['events.view', 'events.edit'] }, adminId);
    const [row] = await db('admin_users').insert({ username: `owner-${crypto.randomUUID().slice(0, 8)}`, email: `${crypto.randomUUID()}@example.test`,
      password_hash: 'x', role_id: role.id, is_active: true, must_change_password: false }).returning('id');
    const crm = require('../../src/database/crmAccess');
    const actor = await crm.loadCrmActor({ id: idOf(row) });
    await expect(crm.withCrmActor(actor, () => invoiceCheckout.declineOrder(event.id, order.order_id, { id: idOf(row), username: 'owner' })))
      .rejects.toThrow('Storno');
    expect((await db('photo_purchase_orders').where({ id: order.id }).first()).status).toBe('awaiting_payment');
  });

  test('paying the reissue of a cancelled invoice releases the photos', async () => {
    const order = await confirmOrder(await orderOf(await checkout()));
    const original = await db('invoices').where({ id: order.invoice_id }).first();
    await db('invoices').where({ id: original.id }).update({ status: 'cancelled' });
    const { id: _id, ...copy } = original;
    const [reissue] = await db('invoices').insert({ ...copy, invoice_number: `${original.invoice_number}-R`, status: 'sent', replaces_invoice_id: original.id }).returning('id');
    await pay(idOf(reissue), 1000);
    expect((await db('photo_purchase_orders').where({ id: order.id }).first()).status).toBe('completed');
  });

  test('a Skonto payment that settles the invoice releases the photos', async () => {
    const order = await confirmOrder(await orderOf(await checkout()));
    await require('../../src/services/invoiceService').markPaid(order.invoice_id, { amountMinor: 980, paymentMethod: 'bank_transfer', skontoApplied: true }, adminId);
    expect((await db('photo_purchase_orders').where({ id: order.id }).first()).status).toBe('completed');
  });

  test('a photo already in an open order cannot be ordered again; a declined order starts over', async () => {
    const checkoutKey = crypto.randomUUID();
    const first = await orderOf(await checkout({ checkoutKey }));
    const dup = await checkout({ photoIds: [photoIds[1], photoIds[2]] });
    expect(dup.status).toBe(409);
    expect(dup.body.code).toBe('CHECKOUT_INVOICE_DUPLICATE');
    await admin('post', `/photo-orders/${encodeURIComponent(first.order_id)}/decline`).expect(200);
    const again = await checkout({ checkoutKey });
    expect(again.status).toBe(409);
    expect(again.body.code).toBe('CHECKOUT_ENDED');
    expect((await checkout()).status).toBe(200);
  });

  test('a contact who may only view the customer\'s galleries cannot order on invoice', async () => {
    const contact = async (right) => {
      const email = `${right}-${crypto.randomUUID()}@example.test`;
      await db('customer_logins').insert({ email, password_hash: 'x' });
      const [row] = await db('customer_contacts').insert({ customer_account_id: customerId, email, right_galleries: right,
        is_active: true, created_at: new Date().toISOString(), updated_at: new Date().toISOString() }).returning('id');
      return idOf(row);
    };
    const viewer = await checkout({}, customerToken({ contactId: await contact('view') }));
    expect(viewer.status).toBe(403);
    expect(await db('photo_purchase_orders').where({ gallery_id: event.id }).first()).toBeUndefined();
    expect((await checkout({}, customerToken({ contactId: await contact('act') }))).status).toBe(200);
  });
});

describe('codex review follow-ups', () => {
  const confirmOrder = async (order) => {
    const res = await admin('post', `/photo-orders/${encodeURIComponent(order.order_id)}/confirm`).expect(200);
    return { res, order: await db('photo_purchase_orders').where({ id: order.id }).first() };
  };

  test('an order whose price changed since the cart showed it is refused', async () => {
    const changed = await checkout({ expectedTotalCents: 900 });
    expect(changed.status).toBe(409);
    expect(changed.body.code).toBe('CHECKOUT_PRICE_CHANGED');
    expect((await checkout({ expectedTotalCents: 1000 })).status).toBe(200);
  });

  test('the access link goes to the customer address at payment time', async () => {
    const { order } = await confirmOrder(await orderOf(await checkout()));
    await db('customer_accounts').where({ id: customerId }).update({ email: 'client-new@example.test' });
    try {
      await pay(order.invoice_id, 1000);
      const done = await db('photo_purchase_orders').where({ id: order.id }).first();
      expect(done).toMatchObject({ status: 'completed', buyer_email: 'client-new@example.test' });
      expect((await db('photo_purchases').where({ order_id: order.order_id })).every((p) => p.buyer_email === 'client-new@example.test')).toBe(true);
      expect(queueEmail).toHaveBeenCalledWith(null, 'client-new@example.test', 'photo_purchase_access', expect.anything(), expect.anything());
    } finally {
      await db('customer_accounts').where({ id: customerId }).update({ email: 'client@example.test' });
    }
  });

  test('a paid order whose release did not run is released by the reconciler pass', async () => {
    const { order } = await confirmOrder(await orderOf(await checkout()));
    // As if the process stopped between the payment commit and the hook.
    await db('invoices').where({ id: order.invoice_id }).update({ status: 'paid', paid_amount_minor: 1000 });
    expect((await db('photo_purchase_orders').where({ id: order.id }).first()).status).toBe('awaiting_payment');
    const list = await admin('get', '/photo-orders');
    expect(list.body.orders.find((o) => o.order_id === order.order_id).invoice.status).toBe('paid');
    await invoiceCheckout.reconcilePaidOrders();
    expect((await db('photo_purchase_orders').where({ id: order.id }).first()).status).toBe('completed');
  });

  test('a gallery with an open bank-transfer order cannot be deleted', async () => {
    await orderOf(await checkout());
    const { deleteEventCascade } = require('../../src/routes/adminEvents/helpers');
    await expect(deleteEventCascade(event.id, { id: adminId, username: 'admin' })).rejects.toMatchObject({ code: 'PHOTO_ORDERS_OPEN' });
    expect(await db('events').where({ id: event.id }).first()).toBeTruthy();
  });

  test('the status page shows what is still to pay, and a cancelled invoice as such', async () => {
    const { order } = await confirmOrder(await orderOf(await checkout()));
    await db('invoices').where({ id: order.invoice_id }).update({ status: 'sent' });
    await pay(order.invoice_id, 400);
    const status = () => request(statusApp).get(`/api/photo-checkout/${order.checkout_token}`).set('X-Photo-Checkout-Key', browserKey);
    expect((await status()).body.invoice).toMatchObject({ total_cents: 1000, outstanding_cents: 600 });
    await db('invoices').where({ id: order.invoice_id }).update({ status: 'cancelled' });
    expect((await status()).body.invoice.status).toBe('cancelled');
  });

  test('a free order that cannot be released is refused, not reported as done', async () => {
    await db('events').where({ id: event.id }).update({ free_photo_count: 1, promo_code: 'FOTO-ONCE' });
    const grant = promoIdentity.issueGrant({ gallery_id: event.id, browser_hash: promoIdentity.browserHash(browserKey), email_hash: promoIdentity.emailHash('client@example.test') });
    const order = await orderOf(await checkout({ photoIds: [photoIds[0]], promoCode: 'FOTO-ONCE', promoGrant: grant }));
    await db('photos').where({ id: photoIds[0] }).update({ visibility: 'hidden' });
    const res = await admin('post', `/photo-orders/${encodeURIComponent(order.order_id)}/confirm`);
    expect(res.status).toBe(409);
    expect(res.body.error).toMatch(/no longer in the gallery/);
  });

  test('the orders list names the reissued invoice after a Storno', async () => {
    const { order } = await confirmOrder(await orderOf(await checkout()));
    const original = await db('invoices').where({ id: order.invoice_id }).first();
    await db('invoices').where({ id: original.id }).update({ status: 'cancelled' });
    const { id: _id, ...copy } = original;
    const [reissue] = await db('invoices').insert({ ...copy, invoice_number: `${original.invoice_number}-R`, status: 'sent', replaces_invoice_id: original.id }).returning('id');
    const list = await admin('get', '/photo-orders');
    expect(list.body.orders.find((o) => o.order_id === order.order_id).invoice).toMatchObject({ id: idOf(reissue), number: `${original.invoice_number}-R` });
  });

  test('a UK business is told the invoice waits for a GBP exchange rate', async () => {
    const profile = await db('business_profile').first('id', 'country_code');
    await db('business_profile').where({ id: profile.id }).update({ country_code: 'GB' });
    try {
      const { res } = await confirmOrder(await orderOf(await checkout()));
      expect(res.body.gbp_rate_pending).toBe(true);
    } finally {
      await db('business_profile').where({ id: profile.id }).update({ country_code: profile.country_code });
    }
  });
});

describe('codex review round 2', () => {
  const confirm = async (order) => {
    await admin('post', `/photo-orders/${encodeURIComponent(order.order_id)}/confirm`).expect(200);
    return db('photo_purchase_orders').where({ id: order.id }).first();
  };
  const reissue = async (of, status = 'sent') => {
    const { id: _id, ...copy } = await db('invoices').where({ id: of }).first();
    const [row] = await db('invoices').insert({ ...copy, invoice_number: `${copy.invoice_number}-${crypto.randomBytes(2).toString('hex')}`, status, replaces_invoice_id: of }).returning('id');
    return idOf(row);
  };

  test('with Bills switched off, bank transfer is not offered', async () => {
    await db('feature_flags').where({ key: 'bills' }).del();
    await db('feature_flags').insert({ key: 'bills', value: false });
    try {
      expect(await invoiceCheckout.invoiceSettings()).toMatchObject({ ready: false, bills_enabled: false });
    } finally {
      await db('feature_flags').where({ key: 'bills' }).update({ value: true });
    }
  });

  test('without a bank account, bank transfer is not offered', async () => {
    const accounts = await db('business_bank_accounts').select('*');
    await db('business_bank_accounts').del();
    try {
      expect(await invoiceCheckout.invoiceSettings()).toMatchObject({ ready: false, bank_account_ready: false });
      expect((await checkout()).status).toBe(503);
    } finally {
      await db('business_bank_accounts').insert(accounts);
    }
  });

  test('an unpaid order does not hold up the reconciler for a paid one behind it', async () => {
    // Only this case's orders: earlier cases leave invoiced ones open.
    await db('photo_purchase_orders').where({ status: 'awaiting_payment' }).update({ status: 'cancelled' });
    const unpaid = await confirm(await orderOf(await checkout({ photoIds: [photoIds[0]] })));
    const paid = await confirm(await orderOf(await checkout({ photoIds: [photoIds[1]] })));
    await db('invoices').where({ id: paid.invoice_id }).update({ status: 'paid', paid_amount_minor: 500 });
    await invoiceCheckout.reconcilePaidOrders(1);
    expect((await db('photo_purchase_orders').where({ id: unpaid.id }).first()).recovery_next_at).toBeTruthy();
    await invoiceCheckout.reconcilePaidOrders(1);
    expect((await db('photo_purchase_orders').where({ id: paid.id }).first()).status).toBe('completed');
  });

  test('a live reissue on another branch of the reissue tree still blocks a decline and releases on payment', async () => {
    const order = await confirm(await orderOf(await checkout()));
    await db('invoices').where({ id: order.invoice_id }).update({ status: 'cancelled' });
    // Two reissues of the original, both cancelled again; only the second
    // was reissued once more, and that one is live.
    await reissue(order.invoice_id, 'cancelled');
    const second = await reissue(order.invoice_id, 'cancelled');
    const live = await reissue(second, 'sent');
    const refused = await admin('post', `/photo-orders/${encodeURIComponent(order.order_id)}/decline`);
    expect(refused.status).toBe(409);
    await pay(live, 1000);
    expect((await db('photo_purchase_orders').where({ id: order.id }).first()).status).toBe('completed');
  });

  test('a gallery sitting in another customer\'s project does not link the invoice to it', async () => {
    const [otherCustomer] = await db('customer_accounts').insert({ email: `other-${crypto.randomUUID()}@example.test`, display_name: 'Other', is_active: true, created_at: new Date().toISOString() }).returning('id');
    const [project] = await db('projects').insert({ name: 'Theirs', status: 'active', customer_account_id: idOf(otherCustomer), created_at: new Date().toISOString(), updated_at: new Date().toISOString() }).returning('id');
    await db('events').where({ id: event.id }).update({ project_id: idOf(project) });
    const order = await confirm(await orderOf(await checkout()));
    expect((await db('invoices').where({ id: order.invoice_id }).first()).project_id).toBeNull();
  });

  test('an archived gallery with an open order cannot be deleted from the archive either', async () => {
    await orderOf(await checkout());
    await db('events').where({ id: event.id }).update({ is_archived: true });
    const archives = buildRouteApp('/api/admin/archives', require('../../src/routes/adminArchives'));
    const res = await request(archives).delete(`/api/admin/archives/${event.id}`).set('Authorization', `Bearer ${adminToken}`);
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('PHOTO_ORDERS_OPEN');
    expect(await db('events').where({ id: event.id }).first()).toBeTruthy();
  });
});

describe('customer erasure', () => {
  test('an invoiced, unpaid order blocks it; a waiting order is cancelled and scrubbed', async () => {
    // Only this gallery's orders count here; close the earlier cases' ones.
    await db('photo_purchase_orders').where({ customer_account_id: customerId }).update({ status: 'cancelled' });
    const waiting = await orderOf(await checkout({ photoIds: [photoIds[0]] }));
    const invoiced = await orderOf(await checkout({ photoIds: [photoIds[1], photoIds[2]] }));
    await admin('post', `/photo-orders/${encodeURIComponent(invoiced.order_id)}/confirm`).expect(200);
    await expect(db.transaction((trx) => invoiceCheckout.eraseCustomer(trx, customerId))).rejects.toThrow('Resolve');

    const { invoice_id: invoiceId } = await db('photo_purchase_orders').where({ id: invoiced.id }).first();
    await pay(invoiceId, 1000);
    await db.transaction((trx) => invoiceCheckout.eraseCustomer(trx, customerId));
    const cancelled = await db('photo_purchase_orders').where({ id: waiting.id }).first();
    expect(cancelled).toMatchObject({ status: 'cancelled', buyer_email: '', customer_account_id: null });
    const completed = await db('photo_purchase_orders').where({ id: invoiced.id }).first();
    expect(completed).toMatchObject({ status: 'completed', buyer_email: '', customer_account_id: null });
    expect((await db('photo_purchases').where({ order_id: invoiced.order_id })).every((p) => p.buyer_email === '')).toBe(true);
  });
});
