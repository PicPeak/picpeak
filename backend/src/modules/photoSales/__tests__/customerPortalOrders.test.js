'use strict';

const crypto = require('crypto');
const jwt = require('jsonwebtoken');

jest.mock('../../../services/sessionAccessService', () => ({
  customer: jest.fn(),
}));

jest.mock('../../../database/db', () => {
  const fn = jest.fn();
  fn.transaction = jest.fn(async (cb) => cb(fn));
  return { db: fn };
});

jest.mock('../providers', () => ({
  configuration: jest.fn(),
}));

jest.mock('../stripeClient', () => ({
  stripeConfiguration: jest.fn(),
}));

jest.mock('../paymentSettings', () => ({
  lock: jest.fn(),
  credentials: jest.fn(),
  configurationOf: jest.fn(),
}));

jest.mock('../sellable', () => ({
  SALES_CURRENCY: 'EUR',
  isGalleryOnSale: jest.fn(() => true),
  sellablePhotos: jest.fn(),
}));

jest.mock('../../../utils/frontendUrl', () => ({
  getFrontendBaseUrl: jest.fn(async () => 'https://studio.example.com'),
  getApiBaseUrl: jest.fn(async () => 'https://studio.example.com/api'),
}));

const sessionAccess = require('../../../services/sessionAccessService');
const { db } = require('../../../database/db');
const providers = require('../providers');
const stripeClient = require('../stripeClient');
const paymentSettings = require('../paymentSettings');
const sellable = require('../sellable');
const { optionalCustomerAccountId } = require('../../../middleware/customerAuth');
const { reserveCheckout } = require('../checkoutReservation');
const { requestPhotoPurchaseAccess, customerPurchasedPhotoIds } = require('../purchaseAccess');
const { summarisePurchaseOrder } = require('../adminOrders');

describe('customer portal photo orders (#2348)', () => {
  const ORIGINAL_SECRET = process.env.JWT_SECRET;

  beforeAll(() => {
    process.env.JWT_SECRET = 'test-secret-for-customer-portal-orders';
  });

  afterAll(() => {
    process.env.JWT_SECRET = ORIGINAL_SECRET;
  });

  beforeEach(() => {
    jest.clearAllMocks();
  });

  describe('optionalCustomerAccountId', () => {
    it('returns null without a token and never trusts req.body', async () => {
      const req = { cookies: {}, headers: {}, body: { customer_account_id: 99 } };
      await expect(optionalCustomerAccountId(req)).resolves.toBeNull();
      expect(sessionAccess.customer).not.toHaveBeenCalled();
    });

    it('returns null for an invalid or expired token without throwing', async () => {
      const expired = jwt.sign({ sub: 7, type: 'customer' }, process.env.JWT_SECRET, {
        algorithm: 'HS256',
        issuer: 'picpeak-auth',
        expiresIn: -10,
      });
      await expect(optionalCustomerAccountId({ cookies: { customer_token: expired }, headers: {} })).resolves.toBeNull();
      await expect(optionalCustomerAccountId({ cookies: { customer_token: 'not-a-jwt' }, headers: {} })).resolves.toBeNull();
    });

    it('returns verified customer account id for a valid signed customer JWT', async () => {
      const token = jwt.sign({ sub: 42, type: 'customer' }, process.env.JWT_SECRET, {
        algorithm: 'HS256',
        issuer: 'picpeak-auth',
        expiresIn: '1h',
      });
      sessionAccess.customer.mockResolvedValue({ id: 42, email: 'alice@example.com' });

      const id = await optionalCustomerAccountId({ cookies: { customer_token: token }, headers: {} });
      expect(id).toBe(42);
      expect(sessionAccess.customer).toHaveBeenCalledTimes(1);
    });
  });

  describe('reserveCheckout customer attribution & tamper protection', () => {
    const gallery = {
      id: 10,
      slug: 'wedding-2026',
      event_name: 'Wedding 2026',
      is_priced: true,
      is_active: true,
      photo_price: 5,
      purchase_access_days: 30,
      free_photo_count: 0,
      promo_code: null,
      expires_at: new Date(Date.now() + 30 * 864e5).toISOString(),
    };
    const browserKey = 'a'.repeat(64);
    const checkoutKey = '11111111-1111-4111-8111-111111111111';

    function setupStripeMocks(insertedOrders) {
      providers.configuration.mockResolvedValue({ available: ['stripe'], preferred: 'stripe' });
      stripeClient.stripeConfiguration.mockResolvedValue({
        checkout_configured: true,
        webhook_configured: true,
        test_mode: true,
      });
      paymentSettings.lock.mockResolvedValue();
      paymentSettings.credentials.mockResolvedValue({});
      paymentSettings.configurationOf.mockReturnValue({
        checkout_configured: true,
        webhook_configured: true,
        test_mode: true,
      });
      sellable.sellablePhotos.mockReturnValue({
        whereIn: () => ({
          select: async () => [{ id: 101, photo_price: null, filename: 'p1.jpg', original_filename: 'p1.jpg' }],
        }),
      });
      db.mockImplementation((table) => {
        if (table === 'photo_purchase_orders') {
          return {
            where: (cond) => ({
              first: async () => insertedOrders.find((o) => o.checkout_key === cond.checkout_key) || null,
            }),
            insert: (row) => {
              const created = { ...row, id: insertedOrders.length + 1 };
              insertedOrders.push(created);
              return { returning: async () => [{ id: created.id }] };
            },
          };
        }
        throw new Error(`Unexpected table ${table}`);
      });
    }

    it('stores customer_account_id on reservation and allows idempotent retry for same customer', async () => {
      const orders = [];
      setupStripeMocks(orders);

      const first = await reserveCheckout(
        gallery,
        { photoIds: [101], checkoutKey, browserKey, provider: 'stripe' },
        { customerAccountId: 42 },
      );
      expect(first.customer_account_id).toBe(42);

      const retry = await reserveCheckout(
        gallery,
        { photoIds: [101], checkoutKey, browserKey, provider: 'stripe' },
        { customerAccountId: 42 },
      );
      expect(retry.id).toBe(first.id);
      expect(orders).toHaveLength(1);
    });

    it('rejects idempotent retry when customer_account_id does not match (tamper protection)', async () => {
      const orders = [];
      setupStripeMocks(orders);

      await reserveCheckout(
        gallery,
        { photoIds: [101], checkoutKey, browserKey, provider: 'stripe' },
        { customerAccountId: 42 },
      );

      await expect(
        reserveCheckout(
          gallery,
          { photoIds: [101], checkoutKey, browserKey, provider: 'stripe' },
          { customerAccountId: 99 },
        ),
      ).rejects.toMatchObject({ statusCode: 409 });

      await expect(
        reserveCheckout(
          gallery,
          { photoIds: [101], checkoutKey, browserKey, provider: 'stripe' },
          { customerAccountId: null },
        ),
      ).rejects.toMatchObject({ statusCode: 409 });
    });

    it('leaves customer_account_id null for guest checkout', async () => {
      const orders = [];
      setupStripeMocks(orders);

      const guestOrder = await reserveCheckout(
        gallery,
        { photoIds: [101], checkoutKey, browserKey, provider: 'stripe' },
      );
      expect(guestOrder.customer_account_id).toBeNull();
    });
  });

  describe('requestPhotoPurchaseAccess & customerPurchasedPhotoIds', () => {
    const future = new Date(Date.now() + 7 * 864e5).toISOString();
    const past = new Date(Date.now() - 864e5).toISOString();
    const nowIso = new Date().toISOString();

    function makeCustomerReq(event, customerId) {
      const token = customerId
        ? jwt.sign({ sub: customerId, type: 'customer' }, process.env.JWT_SECRET, {
          algorithm: 'HS256',
          issuer: 'picpeak-auth',
          expiresIn: '1h',
        })
        : null;
      if (customerId) {
        sessionAccess.customer.mockResolvedValue({ id: customerId, email: `c${customerId}@example.com` });
      }
      return {
        event,
        query: {},
        cookies: token ? { customer_token: token } : {},
        headers: {},
      };
    }

    function mockPurchaseJoin(rows) {
      db.mockImplementation((table) => {
        if (table === 'photo_purchases') {
          return {
            join: () => ({
              where: (cond) => ({
                select: async () => rows.filter((r) => (
                  r.customer_account_id === cond['photo_purchase_orders.customer_account_id']
                  && r.gallery_id === cond['photo_purchases.gallery_id']
                  && r.photo_id === cond['photo_purchases.photo_id']
                  && r.status === cond['photo_purchase_orders.status']
                )),
              }),
            }),
          };
        }
        throw new Error(`Unexpected table ${table}`);
      });
    }

    it('grants access for an active completed customer order and denies wrong customer / expired / paused', async () => {
      const activeEvent = { id: 10, is_active: true, is_archived: false, temporarily_disabled: false, expires_at: future };
      const pausedEvent = { ...activeEvent, temporarily_disabled: true, temporarily_disabled_at: nowIso };
      const photo = { id: 55 };

      mockPurchaseJoin([{
        id: 1,
        customer_account_id: 42,
        gallery_id: 10,
        photo_id: 55,
        status: 'completed',
        purchased_at: nowIso,
        expires_at: future,
        order_purchased_at: nowIso,
        order_expires_at: future,
      }]);

      // Active owner -> granted
      const granted = await requestPhotoPurchaseAccess(makeCustomerReq(activeEvent, 42), photo);
      expect(granted).toBeTruthy();
      expect(granted.photo_id).toBe(55);

      // Different customer -> denied
      const wrongCustomer = await requestPhotoPurchaseAccess(makeCustomerReq(activeEvent, 99), photo);
      expect(wrongCustomer).toBeNull();

      // Paused gallery -> denied
      const paused = await requestPhotoPurchaseAccess(makeCustomerReq(pausedEvent, 42), photo);
      expect(paused).toBeNull();

      // Expired order -> denied
      mockPurchaseJoin([{
        id: 2,
        customer_account_id: 42,
        gallery_id: 10,
        photo_id: 55,
        status: 'completed',
        purchased_at: past,
        expires_at: past,
        order_purchased_at: past,
        order_expires_at: past,
      }]);
      const expired = await requestPhotoPurchaseAccess(makeCustomerReq(activeEvent, 42), photo);
      expect(expired).toBeNull();
    });

    it('customerPurchasedPhotoIds returns only unexpired completed photo ids', async () => {
      const event = { id: 10, is_active: true, is_archived: false, temporarily_disabled: false, expires_at: future };
      db.mockImplementation((table) => {
        if (table === 'photo_purchase_orders') {
          return {
            where: () => ({
              select: async () => [
                { order_id: 'ord-active', purchased_at: nowIso, expires_at: future },
                { order_id: 'ord-expired', purchased_at: past, expires_at: past },
              ],
            }),
          };
        }
        if (table === 'photo_purchases') {
          return {
            where: () => ({
              whereIn: (_col, orderIds) => ({
                select: async () => (orderIds.includes('ord-active')
                  ? [
                    { photo_id: 101, purchased_at: nowIso, expires_at: future },
                    { photo_id: 102, purchased_at: past, expires_at: past },
                  ]
                  : []),
              }),
            }),
          };
        }
        throw new Error(`Unexpected table ${table}`);
      });

      const owned = await customerPurchasedPhotoIds(10, 42, event);
      expect([...owned]).toEqual([101]);

      const pausedOwned = await customerPurchasedPhotoIds(10, 42, { ...event, temporarily_disabled: true });
      expect(pausedOwned.size).toBe(0);
    });
  });

  describe('summarisePurchaseOrder with linked customer', () => {
    it('includes customer_account_id, customer_name, and customer_email without leaking access_token', () => {
      const summary = summarisePurchaseOrder({
        order_id: `stripe:${crypto.randomUUID()}`,
        payment_provider: 'stripe',
        buyer_email: 'buyer@example.com',
        customer_account_id: 42,
        customer_name: 'Alice Example',
        customer_email: 'alice@example.com',
        total_cents: 1500,
        currency: 'EUR',
        status: 'completed',
        purchased_at: '2026-01-01T00:00:00.000Z',
        expires_at: '2026-02-01T00:00:00.000Z',
        access_token: 'secret-token',
      }, [{ id: 1, photo_id: 10 }]);

      expect(summary.customer_account_id).toBe(42);
      expect(summary.customer_name).toBe('Alice Example');
      expect(summary.customer_email).toBe('alice@example.com');
      expect(summary).not.toHaveProperty('access_token');
    });
  });
});
