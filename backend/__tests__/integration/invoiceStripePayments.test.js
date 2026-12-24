'use strict';

/**
 * Integration tests for optional Stripe card payments on native CRM invoices (#2252).
 */

const crypto = require('crypto');
const path = require('path');
const fs = require('fs');
const os = require('os');
const Stripe = require('stripe');
const express = require('express');
const cookieParser = require('cookie-parser');
const request = require('supertest');
const jwt = require('jsonwebtoken');

process.env.TEST_DATABASE_PATH = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'picpeak-inv-stripe-')), 'test.sqlite');
process.env.STRIPE_SECRET_KEY = ['rk', 'test', crypto.randomBytes(18).toString('hex')].join('_');
process.env.STRIPE_WEBHOOK_SECRET = crypto.randomBytes(32).toString('hex');
process.env.JWT_SECRET = crypto.randomBytes(32).toString('hex');

const mockAccountsRetrieve = jest.fn(async () => ({ id: 'acct_test123' }));
const mockSessionsListForSettings = jest.fn(async () => ({ data: [], has_more: false }));
jest.mock('stripe', () => {
  const Actual = jest.requireActual('stripe');
  return class extends Actual {
    constructor(...args) {
      super(...args);
      this.accounts.retrieve = mockAccountsRetrieve;
      this.checkout.sessions.list = mockSessionsListForSettings;
    }
  };
});

jest.mock('express-rate-limit', () => () => (_req, _res, next) => next());

jest.mock('../../src/utils/frontendUrl', () => ({
  getFrontendBaseUrl: jest.fn(async () => 'https://photos.example.test'),
  getApiBaseUrl: async () => 'https://photos.example.test/api',
  isLoopbackBase: () => false,
}));

const sessions = new Map();
const paymentIntents = new Map();
const charges = new Map();
const disputes = new Map();

const sdk = new Stripe(process.env.STRIPE_SECRET_KEY);
const mockStripe = {
  webhooks: sdk.webhooks,
  accounts: {
    retrieve: jest.fn(async () => ({ id: 'acct_test123' })),
  },
  checkout: {
    sessions: {
      create: jest.fn(async (body, opts) => {
        const id = `cs_inv_${crypto.randomUUID().replace(/-/g, '')}`;
        const piId = `pi_inv_${crypto.randomUUID().replace(/-/g, '')}`;
        const session = {
          id,
          status: 'open',
          payment_status: 'unpaid',
          payment_intent: null,
          livemode: false,
          mode: 'payment',
          currency: body.line_items[0].price_data.currency,
          amount_total: body.line_items[0].price_data.unit_amount,
          metadata: body.metadata,
          expires_at: body.expires_at,
          created: Math.floor(Date.now() / 1000),
          url: `https://checkout.stripe.com/c/pay/${id}`,
          __piId: piId,
          __idempotencyKey: opts?.idempotencyKey || null,
          __body: body,
        };
        sessions.set(id, session);
        return { ...session };
      }),
      retrieve: jest.fn(async (id) => {
        const s = sessions.get(id);
        if (!s) throw new Error(`No such checkout session: ${id}`);
        const copy = { ...s };
        if (s.payment_intent && typeof s.payment_intent === 'string' && paymentIntents.has(s.payment_intent)) {
          const pi = { ...paymentIntents.get(s.payment_intent) };
          if (pi.latest_charge && typeof pi.latest_charge === 'string' && charges.has(pi.latest_charge)) {
            pi.latest_charge = { ...charges.get(pi.latest_charge) };
          }
          copy.payment_intent = pi;
        }
        return copy;
      }),
      expire: jest.fn(async (id) => {
        const s = sessions.get(id);
        if (!s || s.status !== 'open') throw new Error('Session cannot be expired');
        s.status = 'expired';
        return { ...s };
      }),
      list: jest.fn(async () => ({
        data: [...sessions.values()].sort((a, b) => (b.created || 0) - (a.created || 0)),
        has_more: false,
      })),
    },
  },
  paymentIntents: {
    retrieve: jest.fn(async (id) => {
      const pi = paymentIntents.get(id);
      if (!pi) throw new Error(`No such payment_intent: ${id}`);
      const copy = { ...pi };
      if (pi.latest_charge && typeof pi.latest_charge === 'string' && charges.has(pi.latest_charge)) {
        copy.latest_charge = { ...charges.get(pi.latest_charge) };
      }
      return copy;
    }),
  },
  charges: {
    retrieve: jest.fn(async (id) => {
      const ch = charges.get(id);
      if (!ch) throw new Error(`No such charge: ${id}`);
      return { ...ch };
    }),
  },
  disputes: {
    retrieve: jest.fn(async (id) => {
      const d = disputes.get(id);
      if (!d) throw new Error(`No such dispute: ${id}`);
      return { ...d };
    }),
  },
};

jest.mock('../../src/modules/photoSales/stripeClient', () => ({
  ...jest.requireActual('../../src/modules/photoSales/stripeClient'),
  stripeClient: async () => mockStripe,
}));

const {
  bootCrmDb, seedMinimal, assignAdminRole, mintAdminToken, buildRouteApp,
} = require('./helpers/crmDb');

jest.setTimeout(120000);

let db;
let cleanup;
let adminId;
let adminToken;
let customerA;
let customerB;
let customerAToken;
let customerBToken;
let customerApp;
let adminInvoicesApp;
let webhookApp;
let invSeq = 0;

function mintCustomerToken(customerId) {
  return jwt.sign(
    { customerId, type: 'customer', tokenVersion: 0 },
    process.env.JWT_SECRET,
    { expiresIn: '1h', issuer: 'picpeak-auth', algorithm: 'HS256' },
  );
}

async function setInvoiceStripeEnabled(enabled) {
  const providers = require('../../src/modules/photoSales/providers');
  const prefs = await providers.preferences();
  await providers.savePreferences({
    revision: prefs.revision,
    stripe: true,
    snipcart: true,
    invoices_stripe: enabled,
  });
}

async function createInvoice(customerId, overrides = {}) {
  invSeq += 1;
  const now = new Date().toISOString();
  const [inserted] = await db('invoices').insert({
    invoice_number: `TEST-2026-${String(invSeq).padStart(4, '0')}`,
    customer_account_id: customerId,
    kind: 'invoice',
    status: 'sent',
    currency: 'EUR',
    issue_date: '2026-10-01',
    due_date: '2026-10-31',
    net_amount_minor: 10000,
    vat_rate: 19,
    vat_amount_minor: 1900,
    shipping_amount_minor: 0,
    total_amount_minor: 11900,
    paid_amount_minor: 0,
    late_fee_amount_minor: 0,
    reminder_level: 0,
    is_monthly_draft: false,
    installment_index: 0,
    installment_total: 1,
    created_by_admin_id: adminId,
    sent_at: now,
    created_at: now,
    updated_at: now,
    ...overrides,
  }).returning('id');
  return Number(inserted?.id ?? inserted);
}

function markSessionPaid(sessionId, { amountReceived, currency, piStatus = 'succeeded', amountRefunded = 0 } = {}) {
  const s = sessions.get(sessionId);
  const piId = s.__piId || `pi_${crypto.randomUUID().replace(/-/g, '')}`;
  const chId = `ch_${crypto.randomUUID().replace(/-/g, '')}`;
  const paidCurrency = (currency || s.currency).toLowerCase();
  const amount = amountReceived !== undefined ? amountReceived : s.amount_total;

  charges.set(chId, {
    id: chId,
    object: 'charge',
    payment_intent: piId,
    amount,
    amount_refunded: amountRefunded,
    currency: paidCurrency,
  });
  paymentIntents.set(piId, {
    id: piId,
    object: 'payment_intent',
    status: piStatus,
    currency: paidCurrency,
    amount,
    amount_received: piStatus === 'succeeded' ? amount : 0,
    created: Math.floor(Date.now() / 1000),
    latest_charge: chId,
  });
  s.status = 'complete';
  s.payment_status = piStatus === 'succeeded' ? 'paid' : 'unpaid';
  s.payment_intent = piId;
  return { session: s, piId, chId };
}

async function sendSignedWebhook(type, dataObject, { livemode = false, account = undefined, secret = process.env.STRIPE_WEBHOOK_SECRET } = {}) {
  const event = {
    id: `evt_${crypto.randomUUID().replace(/-/g, '')}`,
    object: 'event',
    type,
    livemode,
    ...(account ? { account } : {}),
    data: { object: dataObject },
  };
  const payload = JSON.stringify(event);
  const signature = sdk.webhooks.generateTestHeaderString({ payload, secret });
  return request(webhookApp)
    .post('/api/photo-sales/stripe/webhook')
    .set('Content-Type', 'application/json')
    .set('stripe-signature', signature)
    .send(payload);
}

beforeAll(async () => {
  const boot = await bootCrmDb();
  db = boot.db;
  cleanup = boot.cleanup;
  const seed = await seedMinimal(db);
  adminId = seed.adminId;
  await assignAdminRole(db, adminId, 'super_admin');
  adminToken = mintAdminToken(adminId);

  // Enable global bills feature (master feature_flags + legacy customer_surface setting).
  await db('feature_flags')
    .insert({ key: 'bills', value: true, updated_at: new Date().toISOString() })
    .onConflict('key')
    .merge({ value: true });
  await db('app_settings')
    .insert({ setting_key: 'customer_feature_bills_enabled', setting_type: 'customer_surface', setting_value: 'true' })
    .onConflict('setting_key')
    .merge({ setting_value: 'true', setting_type: 'customer_surface' });

  const now = new Date().toISOString();
  const [cA] = await db('customer_accounts').insert({
    email: 'payer-a@example.test',
    billing_email: 'billing-a@example.test',
    first_name: 'Alice',
    last_name: 'A',
    display_name: 'Alice A',
    is_active: true,
    feature_bills: true,
    created_at: now,
    updated_at: now,
  }).returning('id');
  const [cB] = await db('customer_accounts').insert({
    email: 'payer-b@example.test',
    first_name: 'Bob',
    last_name: 'B',
    display_name: 'Bob B',
    is_active: true,
    feature_bills: true,
    created_at: now,
    updated_at: now,
  }).returning('id');
  customerA = Number(cA?.id ?? cA);
  customerB = Number(cB?.id ?? cB);
  customerAToken = mintCustomerToken(customerA);
  customerBToken = mintCustomerToken(customerB);

  customerApp = express();
  customerApp.use(express.json());
  customerApp.use(cookieParser());
  customerApp.use('/api/customer', require('../../src/routes/customer'));
  adminInvoicesApp = buildRouteApp('/api/admin/invoices', require('../../src/routes/adminInvoices'));
  webhookApp = express();
  webhookApp.use('/api/photo-sales/stripe/webhook', require('../../src/routes/stripeWebhook'));
});

beforeEach(async () => {
  sessions.clear();
  paymentIntents.clear();
  charges.clear();
  disputes.clear();
  jest.clearAllMocks();
  await db('invoice_stripe_payments').del();
  await db('invoice_payment_check_tokens').del();
  await db('invoice_payment_log').del();
  await db('email_queue').del();
  await setInvoiceStripeEnabled(true);
});

afterAll(async () => {
  await cleanup();
});

describe('invoice Stripe card payments (#2252)', () => {
  test('opt-in gate defaults to false and blocks checkout when disabled', async () => {
    const providers = require('../../src/modules/photoSales/providers');
    await db('app_settings').where({ setting_key: 'payments_provider_availability' }).del();
    providers.invalidateConfiguration();

    const prefs = await providers.preferences();
    expect(prefs.stripe).toBe(true);
    expect(prefs.invoices_stripe).toBe(false);

    const invId = await createInvoice(customerA);
    const listRes = await request(customerApp)
      .get('/api/customer/invoices')
      .set('Cookie', `customer_token=${customerAToken}`);
    expect(listRes.status).toBe(200);
    expect(listRes.body.stripeAvailable).toBe(false);
    const row = listRes.body.invoices.find((i) => i.id === invId);
    expect(row.stripePayable).toBe(false);

    const checkoutRes = await request(customerApp)
      .post(`/api/customer/invoices/${invId}/stripe-checkout`)
      .set('Cookie', `customer_token=${customerAToken}`);
    expect(checkoutRes.status).toBe(409);
  });

  test('enforces auth, feature gates, cross-customer isolation, and invoice eligibility', async () => {
    const invA = await createInvoice(customerA);
    const invDraft = await createInvoice(customerA, { status: 'scheduled', sent_at: null });
    const invPending = await createInvoice(customerA, { status: 'pending_delivery', sent_at: null });
    const invPaid = await createInvoice(customerA, { status: 'paid', paid_amount_minor: 11900 });
    const invCancelled = await createInvoice(customerA, { status: 'cancelled' });
    const invStorno = await createInvoice(customerA, { kind: 'storno', total_amount_minor: -11900 });
    const invMonthly = await createInvoice(customerA, { is_monthly_draft: true });
    const invTooSmall = await createInvoice(customerA, { total_amount_minor: 30, net_amount_minor: 30, vat_amount_minor: 0 });
    const invJpyFraction = await createInvoice(customerA, { currency: 'JPY', total_amount_minor: 10050, net_amount_minor: 10050, vat_amount_minor: 0 });

    // Unauthenticated rejected.
    expect((await request(customerApp).post(`/api/customer/invoices/${invA}/stripe-checkout`)).status).toBe(401);

    // Cross-customer rejected with 404.
    expect((await request(customerApp)
      .post(`/api/customer/invoices/${invA}/stripe-checkout`)
      .set('Cookie', `customer_token=${customerBToken}`)).status).toBe(404);

    // Non-payable states rejected with 409.
    for (const id of [invDraft, invPending, invPaid, invCancelled, invStorno, invMonthly, invTooSmall, invJpyFraction]) {
      const res = await request(customerApp)
        .post(`/api/customer/invoices/${id}/stripe-checkout`)
        .set('Cookie', `customer_token=${customerAToken}`);
      expect(res.status).toBe(409);
    }

    // Disabled bills right returns 403.
    await db('customer_accounts').where({ id: customerB }).update({ feature_bills: false });
    const denied = await request(customerApp)
      .post(`/api/customer/invoices/${invA}/stripe-checkout`)
      .set('Cookie', `customer_token=${customerBToken}`);
    expect(denied.status).toBe(403);
    await db('customer_accounts').where({ id: customerB }).update({ feature_bills: true });
  });

  test('creates card-only session with no surcharge, reuses it, and replaces on partial bank payment', async () => {
    const invId = await createInvoice(customerA, { total_amount_minor: 20000, net_amount_minor: 20000, vat_amount_minor: 0 });

    // Client tries to spoof amount/currency/email — must be ignored!
    const first = await request(customerApp)
      .post(`/api/customer/invoices/${invId}/stripe-checkout`)
      .set('Cookie', `customer_token=${customerAToken}`)
      .send({ amountMinor: 100, currency: 'USD', email: 'attacker@evil.test' });
    expect(first.status).toBe(200);
    expect(first.body.status).toBe('open');
    expect(first.body.amountMinor).toBe(20000);
    expect(first.body.currency).toBe('EUR');
    expect(mockStripe.checkout.sessions.create).toHaveBeenCalledTimes(1);

    const createBody = mockStripe.checkout.sessions.create.mock.calls[0][0];
    expect(createBody.payment_method_types).toEqual(['card']);
    expect(createBody.adaptive_pricing).toEqual({ enabled: false });
    expect(createBody.allow_promotion_codes).toBe(false);
    expect(createBody.customer_email).toBe('billing-a@example.test');
    expect(createBody.line_items).toHaveLength(1);
    expect(createBody.line_items[0].price_data.unit_amount).toBe(20000);

    // Second call with unchanged balance reuses the open session URL.
    const second = await request(customerApp)
      .post(`/api/customer/invoices/${invId}/stripe-checkout`)
      .set('Cookie', `customer_token=${customerAToken}`);
    expect(second.status).toBe(200);
    expect(second.body.url).toBe(first.body.url);
    expect(second.body.attemptKey).toBe(first.body.attemptKey);
    expect(mockStripe.checkout.sessions.create).toHaveBeenCalledTimes(1);

    // Cross-customer cannot refresh A's attempt key.
    const crossRefresh = await request(customerApp)
      .post(`/api/customer/invoices/${invId}/stripe-checkout/${first.body.attemptKey}/refresh`)
      .set('Cookie', `customer_token=${customerBToken}`);
    expect(crossRefresh.status).toBe(404);

    // Partial bank payment changes remaining balance -> expires open session.
    const invoicePayments = require('../../src/services/invoice/payments');
    await invoicePayments.markPaid(invId, { amountMinor: 5000, paymentMethod: 'bank_transfer' }, adminId);
    expect(mockStripe.checkout.sessions.expire).toHaveBeenCalledTimes(1);

    // Next card checkout charges exact remaining balance (15000).
    const third = await request(customerApp)
      .post(`/api/customer/invoices/${invId}/stripe-checkout`)
      .set('Cookie', `customer_token=${customerAToken}`);
    expect(third.status).toBe(200);
    expect(third.body.amountMinor).toBe(15000);
    expect(third.body.attemptKey).not.toBe(first.body.attemptKey);
    expect(mockStripe.checkout.sessions.create).toHaveBeenCalledTimes(2);
  });

  test('unpaid completed session never settles; verified paid webhook settles once idempotently', async () => {
    const invId = await createInvoice(customerA);
    // Pending payment-check token must be revoked on full settlement.
    await db('invoice_payment_check_tokens').insert({
      invoice_id: invId,
      token: crypto.randomBytes(24).toString('hex'),
      expires_at: new Date(Date.now() + 86400000).toISOString(),
      created_at: new Date().toISOString(),
    });

    const checkout = await request(customerApp)
      .post(`/api/customer/invoices/${invId}/stripe-checkout`)
      .set('Cookie', `customer_token=${customerAToken}`);
    const attemptKey = checkout.body.attemptKey;
    const attemptRow = await db('invoice_stripe_payments').where({ attempt_key: attemptKey }).first();
    const sessionId = attemptRow.checkout_session_id;

    // Complete session with unpaid status -> must NOT settle.
    const s = sessions.get(sessionId);
    s.status = 'complete';
    s.payment_status = 'unpaid';
    const unpaidWh = await sendSignedWebhook('checkout.session.completed', { id: sessionId, metadata: s.metadata });
    expect(unpaidWh.status).toBe(200);
    expect((await db('invoices').where({ id: invId }).first()).status).toBe('sent');
    expect(await db('invoice_payment_log').where({ invoice_id: invId })).toHaveLength(0);
    expect((await db('invoice_stripe_payments').where({ id: attemptRow.id }).first()).status).toBe('processing');

    // Now Stripe marks paid + succeeded.
    const { piId } = markSessionPaid(sessionId);

    // Bad signature rejected.
    const badSig = await sendSignedWebhook('checkout.session.async_payment_succeeded', { id: sessionId, metadata: s.metadata }, { secret: 'whsec_wrong' });
    expect(badSig.status).toBe(400);

    // Wrong livemode rejected.
    const badMode = await sendSignedWebhook('checkout.session.async_payment_succeeded', { id: sessionId, metadata: s.metadata }, { livemode: true });
    expect(badMode.status).toBe(400);

    // Duplicate webhooks + customer refresh -> exactly one invoice_payment_log row!
    const [wh1, wh2, ref] = await Promise.all([
      sendSignedWebhook('checkout.session.async_payment_succeeded', { id: sessionId, metadata: s.metadata }),
      sendSignedWebhook('checkout.session.completed', { id: sessionId, metadata: s.metadata }),
      request(customerApp)
        .post(`/api/customer/invoices/${invId}/stripe-checkout/${attemptKey}/refresh`)
        .set('Cookie', `customer_token=${customerAToken}`),
    ]);
    expect(wh1.status).toBe(200);
    expect(wh2.status).toBe(200);
    expect(ref.status).toBe(200);

    const inv = await db('invoices').where({ id: invId }).first();
    expect(inv.status).toBe('paid');
    expect(Number(inv.paid_amount_minor)).toBe(11900);

    const logs = await db('invoice_payment_log').where({ invoice_id: invId });
    expect(logs).toHaveLength(1);
    expect(logs[0].payment_method).toBe('stripe');
    expect(logs[0].reference).toBe(piId);
    expect(logs[0].recorded_by_admin_id).toBeNull();

    // Pending payment-check token revoked.
    const tokenRow = await db('invoice_payment_check_tokens').where({ invoice_id: invId }).first();
    expect(tokenRow.used_action).toBe('revoked');

    // Admin notification email queued.
    const emails = await db('email_queue').where({ email_type: 'invoice_paid_admin_notification' });
    expect(emails.length).toBeGreaterThanOrEqual(1);
  });

  test('recheck before reuse settles already-paid session instead of starting second checkout', async () => {
    const invId = await createInvoice(customerA);
    const first = await request(customerApp)
      .post(`/api/customer/invoices/${invId}/stripe-checkout`)
      .set('Cookie', `customer_token=${customerAToken}`);
    const attemptRow = await db('invoice_stripe_payments').where({ attempt_key: first.body.attemptKey }).first();
    markSessionPaid(attemptRow.checkout_session_id);

    const second = await request(customerApp)
      .post(`/api/customer/invoices/${invId}/stripe-checkout`)
      .set('Cookie', `customer_token=${customerAToken}`);
    expect(second.status).toBe(200);
    expect(second.body.status).toBe('settled');
    expect(second.body.url).toBeUndefined();
    expect(mockStripe.checkout.sessions.create).toHaveBeenCalledTimes(1);
    expect((await db('invoices').where({ id: invId }).first()).status).toBe('paid');
  });

  test('mismatched amount or currency holds payment in needs_review without settling', async () => {
    const inv1 = await createInvoice(customerA);
    const c1 = await request(customerApp).post(`/api/customer/invoices/${inv1}/stripe-checkout`).set('Cookie', `customer_token=${customerAToken}`);
    const a1 = await db('invoice_stripe_payments').where({ attempt_key: c1.body.attemptKey }).first();
    markSessionPaid(a1.checkout_session_id, { amountReceived: 9999 });
    await sendSignedWebhook('checkout.session.completed', { id: a1.checkout_session_id, metadata: sessions.get(a1.checkout_session_id).metadata });
    expect((await db('invoices').where({ id: inv1 }).first()).status).toBe('sent');
    const r1 = await db('invoice_stripe_payments').where({ id: a1.id }).first();
    expect(r1.status).toBe('needs_review');
    expect(r1.review_reason).toBe('amount_mismatch');
    expect(Boolean(r1.recovery_needs_attention)).toBe(true);

    const inv2 = await createInvoice(customerA);
    const c2 = await request(customerApp).post(`/api/customer/invoices/${inv2}/stripe-checkout`).set('Cookie', `customer_token=${customerAToken}`);
    const a2 = await db('invoice_stripe_payments').where({ attempt_key: c2.body.attemptKey }).first();
    markSessionPaid(a2.checkout_session_id, { currency: 'USD' });
    await sendSignedWebhook('checkout.session.completed', { id: a2.checkout_session_id, metadata: sessions.get(a2.checkout_session_id).metadata });
    expect((await db('invoices').where({ id: inv2 }).first()).status).toBe('sent');
    const r2 = await db('invoice_stripe_payments').where({ id: a2.id }).first();
    expect(r2.status).toBe('needs_review');
    expect(r2.review_reason).toBe('currency_mismatch');
  });

  test('cross-method bank + card race preserves both ledger entries and flags overpaid_cross_method', async () => {
    const invId = await createInvoice(customerA);
    const checkout = await request(customerApp)
      .post(`/api/customer/invoices/${invId}/stripe-checkout`)
      .set('Cookie', `customer_token=${customerAToken}`);
    const attempt = await db('invoice_stripe_payments').where({ attempt_key: checkout.body.attemptKey }).first();

    // Bank payment settles right before Stripe completes (simulate expire racing with complete).
    mockStripe.checkout.sessions.expire.mockImplementationOnce(async () => {
      throw new Error('Session already complete');
    });
    markSessionPaid(attempt.checkout_session_id);
    await require('../../src/services/invoice/payments').markPaid(invId, { amountMinor: 11900, paymentMethod: 'bank_transfer' }, adminId);

    const logs = await db('invoice_payment_log').where({ invoice_id: invId }).orderBy('id', 'asc');
    expect(logs).toHaveLength(2);
    expect(logs.map((l) => l.payment_method).sort()).toEqual(['bank_transfer', 'stripe']);

    const updatedAttempt = await db('invoice_stripe_payments').where({ id: attempt.id }).first();
    expect(updatedAttempt.status).toBe('needs_review');
    expect(updatedAttempt.review_reason).toBe('overpaid_cross_method');
    expect(Boolean(updatedAttempt.recovery_needs_attention)).toBe(true);

    const adminRes = await request(adminInvoicesApp)
      .get(`/api/admin/invoices/${invId}`)
      .set('Authorization', `Bearer ${adminToken}`);
    expect(adminRes.status).toBe(200);
    expect(adminRes.body.stripeAlerts).toHaveLength(1);
    expect(adminRes.body.stripeAlerts[0].reviewReason).toBe('overpaid_cross_method');
  });

  test('late card payment after invoice cancel/Storno never settles cancelled invoice and flags paid_after_cancel', async () => {
    const invId = await createInvoice(customerA);
    const checkout = await request(customerApp)
      .post(`/api/customer/invoices/${invId}/stripe-checkout`)
      .set('Cookie', `customer_token=${customerAToken}`);
    const attempt = await db('invoice_stripe_payments').where({ attempt_key: checkout.body.attemptKey }).first();

    // Cancel invoice while Stripe session is open (simulate late payment winning the race).
    mockStripe.checkout.sessions.expire.mockImplementationOnce(async () => {
      throw new Error('Already complete');
    });
    markSessionPaid(attempt.checkout_session_id);
    await require('../../src/services/invoice/sending').cancelInvoice(invId, adminId);

    const cancelledInv = await db('invoices').where({ id: invId }).first();
    expect(cancelledInv.status).toBe('cancelled');
    expect(await db('invoice_payment_log').where({ invoice_id: invId })).toHaveLength(0);

    const updatedAttempt = await db('invoice_stripe_payments').where({ id: attempt.id }).first();
    expect(updatedAttempt.status).toBe('needs_review');
    expect(updatedAttempt.review_reason).toBe('paid_after_cancel');
  });

  test('reconciles partial/full refunds and out-of-order disputes without mutating invoice_payment_log', async () => {
    const invId = await createInvoice(customerA);
    const checkout = await request(customerApp)
      .post(`/api/customer/invoices/${invId}/stripe-checkout`)
      .set('Cookie', `customer_token=${customerAToken}`);
    const attempt = await db('invoice_stripe_payments').where({ attempt_key: checkout.body.attemptKey }).first();
    const { piId, chId } = markSessionPaid(attempt.checkout_session_id);
    await sendSignedWebhook('checkout.session.completed', { id: attempt.checkout_session_id, metadata: sessions.get(attempt.checkout_session_id).metadata });

    // Partial refund.
    charges.get(chId).amount_refunded = 4000;
    await sendSignedWebhook('charge.refunded', { id: chId, payment_intent: piId, amount_refunded: 4000 });
    let row = await db('invoice_stripe_payments').where({ id: attempt.id }).first();
    expect(row.status).toBe('partially_refunded');
    expect(Number(row.refunded_amount_minor)).toBe(4000);
    expect(row.review_reason).toBe('partial_refund');
    // Payment log untouched.
    expect(await db('invoice_payment_log').where({ invoice_id: invId })).toHaveLength(1);

    // Full refund.
    charges.get(chId).amount_refunded = 11900;
    await sendSignedWebhook('charge.refunded', { id: chId, payment_intent: piId, amount_refunded: 11900 });
    row = await db('invoice_stripe_payments').where({ id: attempt.id }).first();
    expect(row.status).toBe('refunded');
    expect(row.review_reason).toBe('full_refund_logged');
    expect(await db('invoice_payment_log').where({ invoice_id: invId })).toHaveLength(1);

    // Admin acknowledge clears attention flag.
    const ackRes = await request(adminInvoicesApp)
      .post(`/api/admin/invoices/${invId}/stripe-payments/${attempt.id}/acknowledge`)
      .set('Authorization', `Bearer ${adminToken}`);
    expect(ackRes.status).toBe(200);
    row = await db('invoice_stripe_payments').where({ id: attempt.id }).first();
    expect(Boolean(row.recovery_needs_attention)).toBe(false);

    // Out-of-order dispute: Stripe says 'won', stale 'needs_response' webhook must NOT reopen!
    const inv2 = await createInvoice(customerA);
    const c2 = await request(customerApp).post(`/api/customer/invoices/${inv2}/stripe-checkout`).set('Cookie', `customer_token=${customerAToken}`);
    const a2 = await db('invoice_stripe_payments').where({ attempt_key: c2.body.attemptKey }).first();
    const paid2 = markSessionPaid(a2.checkout_session_id);
    await sendSignedWebhook('checkout.session.completed', { id: a2.checkout_session_id, metadata: sessions.get(a2.checkout_session_id).metadata });

    const dpId = 'dp_test_won';
    disputes.set(dpId, { id: dpId, status: 'won', payment_intent: paid2.piId });
    await sendSignedWebhook('charge.dispute.updated', { id: dpId, status: 'needs_response', payment_intent: paid2.piId });
    const afterWon = await db('invoice_stripe_payments').where({ id: a2.id }).first();
    expect(afterWon.status).toBe('settled');
    expect(Boolean(afterWon.recovery_needs_attention)).toBe(false);

    // Lost dispute flags dispute_lost and needs attention.
    disputes.set(dpId, { id: dpId, status: 'lost', payment_intent: paid2.piId });
    await sendSignedWebhook('charge.dispute.closed', { id: dpId, status: 'lost', payment_intent: paid2.piId });
    const afterLost = await db('invoice_stripe_payments').where({ id: a2.id }).first();
    expect(afterLost.status).toBe('disputed');
    expect(afterLost.review_reason).toBe('dispute_lost');
    expect(Boolean(afterLost.recovery_needs_attention)).toBe(true);
  });

  test('reconciler recovers stranded creating attempt and settles missed webhook', async () => {
    const invId = await createInvoice(customerA);
    const attemptKey = crypto.randomBytes(24).toString('hex');
    const sessionId = `cs_stranded_${crypto.randomUUID().replace(/-/g, '')}`;
    const piId = `pi_stranded_${crypto.randomUUID().replace(/-/g, '')}`;
    const oldCreated = new Date(Date.now() - 5 * 60 * 1000).toISOString();

    await db('invoice_stripe_payments').insert({
      invoice_id: invId,
      customer_account_id: customerA,
      attempt_key: attemptKey,
      idempotency_key: `picpeak-invoice-pay:${attemptKey}`,
      invoice_number_snapshot: 'R-STRANDED',
      invoice_balance_revision: 'rev',
      amount_minor: 11900,
      currency: 'EUR',
      test_mode: true,
      status: 'creating',
      open_invoice_lock: invId,
      checkout_session_id: null,
      initiated_by_type: 'customer',
      created_at: oldCreated,
      updated_at: oldCreated,
    });

    sessions.set(sessionId, {
      id: sessionId,
      status: 'open',
      payment_status: 'unpaid',
      livemode: false,
      currency: 'eur',
      amount_total: 11900,
      created: Math.floor(Date.now() / 1000) - 240,
      metadata: {
        picpeak_kind: 'invoice',
        picpeak_invoice_id: String(invId),
        picpeak_attempt_key: attemptKey,
      },
      __piId: piId,
    });
    markSessionPaid(sessionId);

    const { reconcileInvoiceStripePayments } = require('../../src/services/invoicePaymentReconciler');
    await reconcileInvoiceStripePayments();

    const inv = await db('invoices').where({ id: invId }).first();
    expect(inv.status).toBe('paid');
    const attempt = await db('invoice_stripe_payments').where({ attempt_key: attemptKey }).first();
    expect(attempt.status).toBe('settled');
    expect(attempt.checkout_session_id).toBe(sessionId);
    expect(attempt.open_invoice_lock).toBeNull();
  });

  test('customer GDPR erasure scrubs payer_email while preserving financial rows', async () => {
    const invId = await createInvoice(customerA);
    const checkout = await request(customerApp)
      .post(`/api/customer/invoices/${invId}/stripe-checkout`)
      .set('Cookie', `customer_token=${customerAToken}`);
    const attemptKey = checkout.body.attemptKey;
    const before = await db('invoice_stripe_payments').where({ attempt_key: attemptKey }).first();
    expect(before.payer_email).toBe('billing-a@example.test');

    await require('../../src/services/customerAccountsService').eraseCustomer(customerA, adminId);

    const after = await db('invoice_stripe_payments').where({ attempt_key: attemptKey }).first();
    expect(after).toBeTruthy();
    expect(after.payer_email).toBeNull();
    expect(Number(after.amount_minor)).toBe(11900);
  });

  test('non-invoice checkout webhook is ignored by invoice handler', async () => {
    const handled = await require('../../src/services/invoice/stripePayments').reconcileWebhook({
      type: 'checkout.session.completed',
      livemode: false,
      data: { object: { id: 'cs_photo_sale', metadata: { order_id: 'ORD-1' } } },
    }, mockStripe);
    expect(handled).toBe(false);
  });

  test('paymentSettings.save blocks account and live-to-test switches when invoice Stripe payments exist', async () => {
    const paymentSettings = require('../../src/modules/photoSales/paymentSettings');
    const savedSecret = process.env.STRIPE_SECRET_KEY;
    const savedWebhook = process.env.STRIPE_WEBHOOK_SECRET;
    delete process.env.STRIPE_SECRET_KEY;
    delete process.env.STRIPE_WEBHOOK_SECRET;
    try {
      const testKey = ['rk', 'test', crypto.randomBytes(18).toString('hex')].join('_');
      const liveKey = ['rk', 'live', crypto.randomBytes(18).toString('hex')].join('_');
      const whSecret = `whsec_${crypto.randomBytes(18).toString('hex')}`;
      const storedLive = {
        secret_key: paymentSettings.encrypt(liveKey),
        webhook_secret: paymentSettings.encrypt(whSecret),
        account_id: 'acct_live123',
        test_mode: false,
        verified_at: new Date().toISOString(),
      };
      await db('app_settings')
        .insert({
          setting_key: 'payments_stripe_credentials',
          setting_type: 'payments',
          setting_value: JSON.stringify(storedLive),
        })
        .onConflict('setting_key')
        .merge({ setting_value: JSON.stringify(storedLive) });

      const invId = await createInvoice(customerA);
      await db('invoice_stripe_payments').insert({
        invoice_id: invId,
        customer_account_id: customerA,
        attempt_key: crypto.randomBytes(24).toString('hex'),
        idempotency_key: `idem-${crypto.randomUUID()}`,
        invoice_number_snapshot: 'TEST-LIVE',
        invoice_balance_revision: 'rev',
        amount_minor: 11900,
        currency: 'EUR',
        test_mode: false,
        stripe_account_id: 'acct_live123',
        status: 'settled',
        open_invoice_lock: null,
        initiated_by_type: 'customer',
      });

      const currentRev = (await paymentSettings.settings()).revision;

      // Account switch blocked.
      mockAccountsRetrieve.mockResolvedValueOnce({ id: 'acct_other999' });
      await expect(paymentSettings.save({
        revision: currentRev,
        secret_key: liveKey,
        webhook_secret: whSecret,
      })).rejects.toMatchObject({ statusCode: 409 });

      // Live -> test switch blocked when live history exists.
      mockAccountsRetrieve.mockResolvedValueOnce({ id: 'acct_live123' });
      await expect(paymentSettings.save({
        revision: currentRev,
        secret_key: testKey,
        webhook_secret: whSecret,
      })).rejects.toMatchObject({ statusCode: 409 });
    } finally {
      await db('app_settings').where({ setting_key: 'payments_stripe_credentials' }).del();
      process.env.STRIPE_SECRET_KEY = savedSecret;
      process.env.STRIPE_WEBHOOK_SECRET = savedWebhook;
    }
  });

  test('audit regressions: preserves overpaid_cross_method across dispute win, ignores account_mismatch on settled row, cancels in-flight create, bounds creating scan, scales currency_mismatch in PI currency, and filters acknowledged attention items', async () => {
    // 1. overpaid_cross_method preserved when dispute is opened and won.
    const invOver = await createInvoice(customerB);
    const coOver = await request(customerApp)
      .post(`/api/customer/invoices/${invOver}/stripe-checkout`)
      .set('Cookie', `customer_token=${customerBToken}`);
    const attOver = await db('invoice_stripe_payments').where({ attempt_key: coOver.body.attemptKey }).first();
    mockStripe.checkout.sessions.expire.mockImplementationOnce(async () => { throw new Error('Already complete'); });
    const paidOver = markSessionPaid(attOver.checkout_session_id);
    await require('../../src/services/invoice/payments').markPaid(invOver, { amountMinor: 11900, paymentMethod: 'bank_transfer' }, adminId);
    expect((await db('invoice_stripe_payments').where({ id: attOver.id }).first()).review_reason).toBe('overpaid_cross_method');

    const dpOver = 'dp_overpaid_win';
    disputes.set(dpOver, { id: dpOver, status: 'needs_response', payment_intent: paidOver.piId });
    await sendSignedWebhook('charge.dispute.created', { id: dpOver, status: 'needs_response', payment_intent: paidOver.piId });
    expect((await db('invoice_stripe_payments').where({ id: attOver.id }).first()).review_reason).toBe('overpaid_cross_method');

    disputes.set(dpOver, { id: dpOver, status: 'won', payment_intent: paidOver.piId });
    await sendSignedWebhook('charge.dispute.closed', { id: dpOver, status: 'won', payment_intent: paidOver.piId });
    const afterOverWin = await db('invoice_stripe_payments').where({ id: attOver.id }).first();
    expect(afterOverWin.status).toBe('needs_review');
    expect(afterOverWin.review_reason).toBe('overpaid_cross_method');
    expect(Boolean(afterOverWin.recovery_needs_attention)).toBe(true);

    // 2. account_mismatch must NOT overwrite already-settled row.
    const invSettled = await createInvoice(customerB);
    const coSettled = await request(customerApp)
      .post(`/api/customer/invoices/${invSettled}/stripe-checkout`)
      .set('Cookie', `customer_token=${customerBToken}`);
    const attSettled = await db('invoice_stripe_payments').where({ attempt_key: coSettled.body.attemptKey }).first();
    await db('invoice_stripe_payments').where({ id: attSettled.id }).update({ stripe_account_id: 'acct_expected' });
    markSessionPaid(attSettled.checkout_session_id);
    await sendSignedWebhook('checkout.session.completed', { id: attSettled.checkout_session_id, metadata: sessions.get(attSettled.checkout_session_id).metadata });
    const settledRow = await db('invoice_stripe_payments').where({ id: attSettled.id }).first();
    expect(settledRow.status).toBe('settled');

    const afterMismatch = await require('../../src/services/invoice/stripePayments').reconcileSession(
      settledRow,
      await mockStripe.checkout.sessions.retrieve(attSettled.checkout_session_id),
      { client: mockStripe, eventAccount: 'acct_wrong' },
    );
    expect(afterMismatch.status).toBe('settled');

    // 3. In-flight sessions.create() cancelled by concurrent invoice cancel does not return payable URL.
    const invRace = await createInvoice(customerB);
    const origCreate = mockStripe.checkout.sessions.create.getMockImplementation();
    mockStripe.checkout.sessions.create.mockImplementationOnce(async (body, opts) => {
      const created = await origCreate(body, opts);
      await db('invoices').where({ id: invRace }).update({ status: 'cancelled' });
      return created;
    });
    const raceRes = await request(customerApp)
      .post(`/api/customer/invoices/${invRace}/stripe-checkout`)
      .set('Cookie', `customer_token=${customerBToken}`);
    expect(raceRes.status).toBe(409);
    expect(raceRes.body.url).toBeUndefined();

    // 4. Stranded creating attempt scan uses created filter and runs only ONCE per click.
    const invScan = await createInvoice(customerB);
    const scanKey = crypto.randomBytes(24).toString('hex');
    const oldTs = new Date(Date.now() - 2 * 60 * 1000).toISOString();
    await db('invoice_stripe_payments').insert({
      invoice_id: invScan,
      customer_account_id: customerB,
      attempt_key: scanKey,
      idempotency_key: `picpeak-invoice-pay:${scanKey}`,
      invoice_number_snapshot: 'TEST-SCAN',
      invoice_balance_revision: 'rev',
      amount_minor: 11900,
      currency: 'EUR',
      test_mode: true,
      status: 'creating',
      open_invoice_lock: invScan,
      checkout_session_id: null,
      initiated_by_type: 'customer',
      created_at: oldTs,
      updated_at: oldTs,
    });
    mockStripe.checkout.sessions.list.mockClear();
    const scanRes = await request(customerApp)
      .post(`/api/customer/invoices/${invScan}/stripe-checkout`)
      .set('Cookie', `customer_token=${customerBToken}`);
    expect(scanRes.status).toBe(409);
    expect(mockStripe.checkout.sessions.list).toHaveBeenCalledTimes(1);
    expect(mockStripe.checkout.sessions.list.mock.calls[0][0].created).toEqual(
      expect.objectContaining({ gte: expect.any(Number), lte: expect.any(Number) }),
    );

    // 5. currency_mismatch EUR expected vs JPY received scales with JPY (×100).
    const invJpy = await createInvoice(customerB);
    const coJpy = await request(customerApp)
      .post(`/api/customer/invoices/${invJpy}/stripe-checkout`)
      .set('Cookie', `customer_token=${customerBToken}`);
    const attJpy = await db('invoice_stripe_payments').where({ attempt_key: coJpy.body.attemptKey }).first();
    markSessionPaid(attJpy.checkout_session_id, { amountReceived: 500, currency: 'JPY' });
    await sendSignedWebhook('checkout.session.completed', { id: attJpy.checkout_session_id, metadata: sessions.get(attJpy.checkout_session_id).metadata });
    const rowJpy = await db('invoice_stripe_payments').where({ id: attJpy.id }).first();
    expect(rowJpy.review_reason).toBe('currency_mismatch');
    expect(Number(rowJpy.received_amount_minor)).toBe(50000);

    // 6. GET /invoice-attention hides acknowledged items and omits attempt_key.
    const paymentsApp = buildRouteApp('/api/admin/settings/payments', require('../../src/routes/adminPayments'));
    const beforeAck = await request(paymentsApp)
      .get('/api/admin/settings/payments/invoice-attention')
      .set('Authorization', `Bearer ${adminToken}`);
    expect(beforeAck.status).toBe(200);
    const jpyItem = beforeAck.body.payments.find((p) => p.id === attJpy.id);
    expect(jpyItem).toBeTruthy();
    expect(jpyItem.attempt_key).toBeUndefined();

    await request(adminInvoicesApp)
      .post(`/api/admin/invoices/${invJpy}/stripe-payments/${attJpy.id}/acknowledge`)
      .set('Authorization', `Bearer ${adminToken}`);
    const afterAck = await request(paymentsApp)
      .get('/api/admin/settings/payments/invoice-attention')
      .set('Authorization', `Bearer ${adminToken}`);
    expect(afterAck.body.payments.find((p) => p.id === attJpy.id)).toBeUndefined();
  });

  test('code-auditor regressions: preserves processing lock on expiry/cancel, scales refunds by charge.currency, preserves hold reasons, matches refund.failed by charge_id, backfills charge_id, rejects bad prod URLs, keeps paid metadata on overpay, and preserves expired status on cancel return', async () => {
    const invoiceStripePayments = require('../../src/services/invoice/stripePayments');
    const invoicePayments = require('../../src/services/invoice/payments');

    // Finding #1 & #3: complete + payment_status='paid' with PI status='processing'
    // moves attempt to 'processing' and expireOpenAttemptsForInvoice MUST NOT clear open_invoice_lock.
    const invProc = await createInvoice(customerB);
    const coProc = await request(customerApp)
      .post(`/api/customer/invoices/${invProc}/stripe-checkout`)
      .set('Cookie', `customer_token=${customerBToken}`);
    const attProc = await db('invoice_stripe_payments').where({ attempt_key: coProc.body.attemptKey }).first();
    const sProc = sessions.get(attProc.checkout_session_id);
    const piProcId = sProc.__piId;
    paymentIntents.set(piProcId, {
      id: piProcId,
      status: 'processing',
      currency: 'eur',
      amount_received: 0,
      created: Math.floor(Date.now() / 1000),
      latest_charge: null,
    });
    sProc.status = 'complete';
    sProc.payment_status = 'paid';
    sProc.payment_intent = piProcId;

    await invoiceStripePayments.expireOpenAttemptsForInvoice(invProc, 'manual_payment_recorded');
    const procRow = await db('invoice_stripe_payments').where({ id: attProc.id }).first();
    expect(procRow.status).toBe('processing');
    expect(procRow.open_invoice_lock).toBe(invProc);

    // Also verify createOrReuseCheckout returns processing when post-create recheck sees processing.
    const invProc2 = await createInvoice(customerB);
    mockStripe.checkout.sessions.create.mockImplementationOnce(async (body, opts) => {
      const id = `cs_inv_proc_${crypto.randomUUID().replace(/-/g, '')}`;
      const piId = `pi_inv_proc_${crypto.randomUUID().replace(/-/g, '')}`;
      paymentIntents.set(piId, { id: piId, status: 'processing', currency: 'eur', amount_received: 0, created: Math.floor(Date.now() / 1000), latest_charge: null });
      const s = { id, status: 'complete', payment_status: 'paid', payment_intent: piId, livemode: false, mode: 'payment', currency: 'eur', amount_total: 11900, metadata: body.metadata, expires_at: body.expires_at, created: Math.floor(Date.now() / 1000), url: `https://checkout.stripe.com/c/pay/${id}`, __piId: piId, __idempotencyKey: opts?.idempotencyKey };
      sessions.set(id, s);
      await db('invoices').where({ id: invProc2 }).update({ status: 'cancelled' });
      return { ...s };
    });
    const procCreateRes = await request(customerApp)
      .post(`/api/customer/invoices/${invProc2}/stripe-checkout`)
      .set('Cookie', `customer_token=${customerBToken}`);
    expect(procCreateRes.status).toBe(200);
    expect(procCreateRes.body.status).toBe('processing');
    const procRow2 = await db('invoice_stripe_payments').where({ invoice_id: invProc2 }).first();
    expect(procRow2.status).toBe('processing');
    expect(procRow2.open_invoice_lock).toBe(invProc2);

    // Finding #2: zero-decimal currency_mismatch full refund scales by charge.currency (JPY),
    // and partial refund preserves hold reasons like currency_mismatch.
    const invJpyRef = await createInvoice(customerB);
    const coJpyRef = await request(customerApp)
      .post(`/api/customer/invoices/${invJpyRef}/stripe-checkout`)
      .set('Cookie', `customer_token=${customerBToken}`);
    const attJpyRef = await db('invoice_stripe_payments').where({ attempt_key: coJpyRef.body.attemptKey }).first();
    const { chId: chJpyId } = markSessionPaid(attJpyRef.checkout_session_id, { amountReceived: 500, currency: 'JPY' });
    await sendSignedWebhook('checkout.session.completed', { id: attJpyRef.checkout_session_id, metadata: sessions.get(attJpyRef.checkout_session_id).metadata });
    charges.get(chJpyId).currency = 'jpy';
    charges.get(chJpyId).amount_refunded = 200;
    await sendSignedWebhook('charge.refunded', { id: chJpyId, payment_intent: sessions.get(attJpyRef.checkout_session_id).payment_intent });
    let jpyRefRow = await db('invoice_stripe_payments').where({ id: attJpyRef.id }).first();
    expect(jpyRefRow.status).toBe('partially_refunded');
    expect(jpyRefRow.review_reason).toBe('currency_mismatch');
    expect(Number(jpyRefRow.refunded_amount_minor)).toBe(20000);

    charges.get(chJpyId).amount_refunded = 500;
    await sendSignedWebhook('charge.refunded', { id: chJpyId, payment_intent: sessions.get(attJpyRef.checkout_session_id).payment_intent });
    jpyRefRow = await db('invoice_stripe_payments').where({ id: attJpyRef.id }).first();
    expect(jpyRefRow.status).toBe('refunded');
    expect(jpyRefRow.review_reason).toBe('full_refund_logged');
    expect(Number(jpyRefRow.refunded_amount_minor)).toBe(50000);

    // Finding #5: refund.failed without payment_intent matches via charge_id.
    const invChOnly = await createInvoice(customerB);
    const coChOnly = await request(customerApp)
      .post(`/api/customer/invoices/${invChOnly}/stripe-checkout`)
      .set('Cookie', `customer_token=${customerBToken}`);
    const attChOnly = await db('invoice_stripe_payments').where({ attempt_key: coChOnly.body.attemptKey }).first();
    const { chId: chOnlyId } = markSessionPaid(attChOnly.checkout_session_id);
    await sendSignedWebhook('checkout.session.completed', { id: attChOnly.checkout_session_id, metadata: sessions.get(attChOnly.checkout_session_id).metadata });
    const rfRes = await sendSignedWebhook('refund.failed', { id: 're_fail_1', status: 'failed', charge: chOnlyId, payment_intent: null });
    expect(rfRes.status).toBe(200);
    const rfRow = await db('invoice_stripe_payments').where({ id: attChOnly.id }).first();
    expect(rfRow.review_reason).toBe('refund_failed');
    expect(Boolean(rfRow.recovery_needs_attention)).toBe(true);

    // Finding #6: reconcileAttemptByAdmin backfills missing charge_id and picks up refund.
    const invBackfill = await createInvoice(customerB);
    const coBackfill = await request(customerApp)
      .post(`/api/customer/invoices/${invBackfill}/stripe-checkout`)
      .set('Cookie', `customer_token=${customerBToken}`);
    const attBackfill = await db('invoice_stripe_payments').where({ attempt_key: coBackfill.body.attemptKey }).first();
    const { chId: chBackfill } = markSessionPaid(attBackfill.checkout_session_id);
    await sendSignedWebhook('checkout.session.completed', { id: attBackfill.checkout_session_id, metadata: sessions.get(attBackfill.checkout_session_id).metadata });
    await db('invoice_stripe_payments').where({ id: attBackfill.id }).update({ charge_id: null });
    charges.get(chBackfill).amount_refunded = 11900;
    const recRes = await request(adminInvoicesApp)
      .post(`/api/admin/invoices/${invBackfill}/stripe-payments/${attBackfill.id}/reconcile`)
      .set('Authorization', `Bearer ${adminToken}`);
    expect(recRes.status).toBe(200);
    const recBody = recRes.body.data || recRes.body;
    expect(recBody.attempt.chargeId).toBe(chBackfill);
    expect(recBody.attempt.status).toBe('refunded');

    // Finding #9: production base URL with query/hash/userinfo is rejected.
    const prevNodeEnv = process.env.NODE_ENV;
    const frontendUrl = require('../../src/utils/frontendUrl');
    process.env.NODE_ENV = 'production';
    try {
      frontendUrl.getFrontendBaseUrl.mockResolvedValueOnce('https://photos.example.test/?bad=1');
      expect(await invoiceStripePayments.isStripeAvailableForInvoices()).toBe(false);
      frontendUrl.getFrontendBaseUrl.mockResolvedValueOnce('https://user:pass@photos.example.test');
      expect(await invoiceStripePayments.isStripeAvailableForInvoices()).toBe(false);
      frontendUrl.getFrontendBaseUrl.mockResolvedValueOnce('https://photos.example.test/#frag');
      expect(await invoiceStripePayments.isStripeAvailableForInvoices()).toBe(false);
    } finally {
      process.env.NODE_ENV = prevNodeEnv;
    }

    // Finding #10: cross-method overpayment preserves original paid metadata on invoices row.
    const invKeepMeta = await createInvoice(customerB);
    const coKeepMeta = await request(customerApp)
      .post(`/api/customer/invoices/${invKeepMeta}/stripe-checkout`)
      .set('Cookie', `customer_token=${customerBToken}`);
    const attKeepMeta = await db('invoice_stripe_payments').where({ attempt_key: coKeepMeta.body.attemptKey }).first();
    const originalPaidAt = '2026-10-05T09:00:00.000Z';
    await invoicePayments.markPaid(invKeepMeta, {
      amountMinor: 11900,
      paidAt: originalPaidAt,
      paymentMethod: 'bank_transfer',
      reference: 'BANK-ORIG-1',
    }, adminId);
    markSessionPaid(attKeepMeta.checkout_session_id);
    await sendSignedWebhook('checkout.session.completed', { id: attKeepMeta.checkout_session_id, metadata: sessions.get(attKeepMeta.checkout_session_id).metadata });
    const invAfterOverpay = await db('invoices').where({ id: invKeepMeta }).first();
    expect(invAfterOverpay.payment_method).toBe('bank_transfer');
    expect(invAfterOverpay.payment_reference).toBe('BANK-ORIG-1');
    expect(Number(invAfterOverpay.paid_amount_minor)).toBe(23800);

    // Finding #12: cancel return on an already-expired session keeps status='expired'.
    const invExp = await createInvoice(customerB);
    const coExp = await request(customerApp)
      .post(`/api/customer/invoices/${invExp}/stripe-checkout`)
      .set('Cookie', `customer_token=${customerBToken}`);
    const attExp = await db('invoice_stripe_payments').where({ attempt_key: coExp.body.attemptKey }).first();
    sessions.get(attExp.checkout_session_id).status = 'expired';
    const expRefresh = await request(customerApp)
      .post(`/api/customer/invoices/${invExp}/stripe-checkout/${coExp.body.attemptKey}/refresh`)
      .set('Cookie', `customer_token=${customerBToken}`)
      .send({ cancelled: true });
    expect(expRefresh.status).toBe(200);
    expect(expRefresh.body.attemptStatus).toBe('expired');
  });
});
