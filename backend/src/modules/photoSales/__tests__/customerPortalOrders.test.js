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
const { requestPhotoPurchaseAccess, customerPurchasedPhotoIds, clearPurchaseAccessCache } = require('../purchaseAccess');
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
    clearPurchaseAccessCache();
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

    it('returns null for a customer contact whose galleries right is none', async () => {
      const token = jwt.sign({ sub: 42, type: 'customer', contactId: 9 }, process.env.JWT_SECRET, {
        algorithm: 'HS256',
        issuer: 'picpeak-auth',
        expiresIn: '1h',
      });
      sessionAccess.customer.mockResolvedValue({
        id: 42,
        email: 'company@example.com',
        contact: { id: 9, email: 'billing@example.com', rights_json: JSON.stringify({ galleries: 'none', bills: 'view' }) },
      });

      const id = await optionalCustomerAccountId({ cookies: { customer_token: token }, headers: {} });
      expect(id).toBeNull();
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

    it('rejects idempotent retry when customer_account_id does not match with a clear sign-in change message', async () => {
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
      ).rejects.toMatchObject({ statusCode: 409, message: expect.stringMatching(/sign-in state changed/i) });

      await expect(
        reserveCheckout(
          gallery,
          { photoIds: [101], checkoutKey, browserKey, provider: 'stripe' },
          { customerAccountId: null },
        ),
      ).rejects.toMatchObject({ statusCode: 409, message: expect.stringMatching(/sign-in state changed/i) });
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

    function mockCustomerOrders(orders, purchases) {
      db.mockImplementation((table) => {
        if (table === 'photo_purchase_orders') {
          return {
            where: (cond) => ({
              select: async () => orders.filter((o) => (
                o.customer_account_id === cond.customer_account_id
                && o.gallery_id === cond.gallery_id
                && o.status === cond.status
              )),
            }),
          };
        }
        if (table === 'photo_purchases') {
          return {
            where: (cond) => ({
              whereIn: (_col, orderIds) => ({
                select: async () => purchases.filter((p) => (
                  p.gallery_id === cond.gallery_id && orderIds.includes(p.order_id)
                )),
              }),
            }),
          };
        }
        throw new Error(`Unexpected table ${table}`);
      });
    }

    it('grants access for an active completed customer order, caches repeated lookups, and denies wrong customer / expired / paused', async () => {
      const activeEvent = { id: 10, is_active: true, is_archived: false, temporarily_disabled: false, expires_at: future };
      const pausedEvent = { ...activeEvent, temporarily_disabled: true, temporarily_disabled_at: nowIso };
      const photo = { id: 55 };

      mockCustomerOrders(
        [{ order_id: 'ord-1', customer_account_id: 42, gallery_id: 10, status: 'completed', purchased_at: nowIso, expires_at: future }],
        [{ order_id: 'ord-1', gallery_id: 10, photo_id: 55, purchased_at: nowIso, expires_at: future }],
      );

      // Active owner -> granted
      const granted = await requestPhotoPurchaseAccess(makeCustomerReq(activeEvent, 42), photo);
      expect(granted).toBeTruthy();
      expect(granted.photo_id).toBe(55);

      // Second lookup hits short-TTL cache without additional DB queries
      const dbCallsBefore = db.mock.calls.length;
      const grantedCached = await requestPhotoPurchaseAccess(makeCustomerReq(activeEvent, 42), photo);
      expect(grantedCached).toBeTruthy();
      expect(db.mock.calls.length).toBe(dbCallsBefore);

      // Different customer -> denied
      const wrongCustomer = await requestPhotoPurchaseAccess(makeCustomerReq(activeEvent, 99), photo);
      expect(wrongCustomer).toBeNull();

      // Paused gallery -> denied
      const paused = await requestPhotoPurchaseAccess(makeCustomerReq(pausedEvent, 42), photo);
      expect(paused).toBeNull();

      // Expired order -> denied (after cache invalidation)
      clearPurchaseAccessCache();
      mockCustomerOrders(
        [{ order_id: 'ord-2', customer_account_id: 42, gallery_id: 10, status: 'completed', purchased_at: past, expires_at: past }],
        [{ order_id: 'ord-2', gallery_id: 10, photo_id: 55, purchased_at: past, expires_at: past }],
      );
      const expired = await requestPhotoPurchaseAccess(makeCustomerReq(activeEvent, 42), photo);
      expect(expired).toBeNull();
    });

    it('customerPurchasedPhotoIds returns only unexpired completed photo ids', async () => {
      const event = { id: 10, is_active: true, is_archived: false, temporarily_disabled: false, expires_at: future };
      mockCustomerOrders(
        [
          { order_id: 'ord-active', customer_account_id: 42, gallery_id: 10, status: 'completed', purchased_at: nowIso, expires_at: future },
          { order_id: 'ord-expired', customer_account_id: 42, gallery_id: 10, status: 'completed', purchased_at: past, expires_at: past },
        ],
        [
          { order_id: 'ord-active', gallery_id: 10, photo_id: 101, purchased_at: nowIso, expires_at: future },
          { order_id: 'ord-active', gallery_id: 10, photo_id: 102, purchased_at: past, expires_at: past },
        ],
      );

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

  describe('route-level authorization & download policy', () => {
    const future = new Date(Date.now() + 7 * 864e5).toISOString();
    const nowIso = new Date().toISOString();

    function buildCustomerApp({ customer, orders = [], events = [], purchases = [] }) {
      db.mockImplementation((table) => {
        if (table === 'photo_purchase_orders') {
          return {
            where: (cond) => ({
              first: async () => orders.find((o) => (
                o.order_id === cond.order_id && o.customer_account_id === cond.customer_account_id
              )) || null,
            }),
          };
        }
        if (table === 'events') {
          return {
            where: (cond) => ({
              first: async () => events.find((e) => e.id === cond.id) || null,
            }),
          };
        }
        if (table === 'photo_purchases') {
          return {
            where: (cond) => ({
              first: async () => purchases.find((p) => (
                p.order_id === cond.order_id && p.photo_id === cond.photo_id
              )) || null,
            }),
          };
        }
        return { where: () => ({ first: async () => null }) };
      });

      let app;
      jest.isolateModules(() => {
        jest.doMock('../../../middleware/customerAuth', () => ({
          customerAuth: (req, _res, next) => {
            req.customer = customer;
            next();
          },
          optionalCustomerAccountId: jest.fn(async () => customer?.id ?? null),
        }));

        const express = require('express');
        const customerRouter = require('../../../routes/customer');
        app = express();
        app.use(express.json());
        app.use('/api/customer', customerRouter);
      });
      return app;
    }

    it('customer portal photo download rejects wrong owner (404), refunded/archived (403), and galleries:none contact (403)', async () => {
      const request = require('supertest');
      const baseOrders = [
        { order_id: 'ord-42', customer_account_id: 42, gallery_id: 10, status: 'completed', purchased_at: nowIso, expires_at: future },
        { order_id: 'ord-refunded', customer_account_id: 42, gallery_id: 10, status: 'refunded', purchased_at: nowIso, expires_at: future },
        { order_id: 'ord-archived', customer_account_id: 42, gallery_id: 11, status: 'completed', purchased_at: nowIso, expires_at: future },
      ];
      const baseEvents = [
        { id: 10, is_active: true, is_archived: false, temporarily_disabled: false, expires_at: future },
        { id: 11, is_active: true, is_archived: true, temporarily_disabled: false, expires_at: future },
      ];

      // Wrong owner -> 404
      const otherOwnerApp = buildCustomerApp({
        customer: { id: 99, rights: { galleries: 'view' } },
        orders: baseOrders,
        events: baseEvents,
      });
      const wrongOwner = await request(otherOwnerApp).get('/api/customer/photo-orders/ord-42/photos/101');
      expect(wrongOwner.status).toBe(404);

      // Refunded order -> 403
      const ownerApp = buildCustomerApp({
        customer: { id: 42, rights: { galleries: 'view' } },
        orders: baseOrders,
        events: baseEvents,
      });
      const refunded = await request(ownerApp).get('/api/customer/photo-orders/ord-refunded/photos/101');
      expect(refunded.status).toBe(403);

      // Archived gallery -> 403
      const archived = await request(ownerApp).get('/api/customer/photo-orders/ord-archived/photos/101');
      expect(archived.status).toBe(403);

      // Contact with galleries: 'none' -> 403
      const restrictedContactApp = buildCustomerApp({
        customer: { id: 42, contactId: 9, rights: { galleries: 'none' } },
        orders: baseOrders,
        events: baseEvents,
      });
      const denied = await request(restrictedContactApp).get('/api/customer/photo-orders/ord-42/photos/101');
      expect(denied.status).toBe(403);
    });

    it('admin GET /api/admin/customers/:id/photo-orders scopes orders to events the admin can access', async () => {
      const request = require('supertest');
      db.mockImplementation((table) => {
        if (table === 'photo_purchase_orders as ppo') {
          return {
            leftJoin: () => ({
              where: () => ({
                whereNotIn: () => ({
                  orderBy: () => ({
                    select: async () => [
                      { order_id: 'ord-own', gallery_id: 1, event_id: 1, event_created_by: 7, status: 'completed', total_cents: 500, currency: 'EUR', purchased_at: nowIso, expires_at: future },
                      { order_id: 'ord-other', gallery_id: 2, event_id: 2, event_created_by: 99, status: 'completed', total_cents: 500, currency: 'EUR', purchased_at: nowIso, expires_at: future },
                    ],
                  }),
                }),
              }),
            }),
          };
        }
        if (table === 'photo_purchases') {
          return {
            whereIn: () => ({
              select: async () => [{ id: 1, order_id: 'ord-own', photo_id: 101 }],
            }),
          };
        }
        return { where: () => ({ first: async () => null }) };
      });

      let app;
      jest.isolateModules(() => {
        jest.doMock('../../../middleware/auth', () => ({
          adminAuth: (req, _res, next) => {
            req.admin = { id: 7, role: 'contributor', is_super_admin: false, permissions: ['customers.view'] };
            next();
          },
        }));
        jest.doMock('../../../middleware/permissions', () => ({
          requirePermission: () => (_req, _res, next) => next(),
        }));
        jest.doMock('../../../services/customerAccountsService', () => ({
          getCustomerById: jest.fn(async (id) => ({ id, email: 'alice@example.com' })),
        }));
        jest.doMock('../../../middleware/ownership', () => ({
          filterOwnedEventIds: (admin, ids) => ids,
          seesAllEvents: () => false,
          canAccessEvent: (_admin, ev) => ev.created_by === 7,
        }));

        const express = require('express');
        const adminCustomersRouter = require('../../../routes/adminCustomers');
        app = express();
        app.use(express.json());
        app.use('/api/admin/customers', adminCustomersRouter);
      });

      const res = await request(app).get('/api/admin/customers/42/photo-orders');
      expect(res.status).toBe(200);
      expect(res.body.orders).toHaveLength(1);
      expect(res.body.orders[0].order_id).toBe('ord-own');
    });

    it('admin customer orders name a deleted gallery from the line items\' snapshot (migration 425)', async () => {
      const request = require('supertest');
      db.mockImplementation((table) => {
        if (table === 'photo_purchase_orders as ppo') {
          return {
            leftJoin: () => ({
              where: () => ({
                whereNotIn: () => ({
                  orderBy: () => ({
                    select: async () => [
                      { order_id: 'ord-gone', gallery_id: null, event_id: null, gallery_name: null, status: 'completed', total_cents: 900, currency: 'EUR', purchased_at: nowIso, expires_at: future },
                    ],
                  }),
                }),
              }),
            }),
          };
        }
        if (table === 'photo_purchases') {
          return {
            whereIn: () => ({
              select: async () => [
                { id: 1, order_id: 'ord-gone', photo_id: null, gallery_name: 'Deleted wedding' },
                { id: 2, order_id: 'ord-gone', photo_id: null, gallery_name: 'Deleted wedding' },
              ],
            }),
          };
        }
        return { where: () => ({ first: async () => null }) };
      });

      let app;
      jest.isolateModules(() => {
        jest.doMock('../../../middleware/auth', () => ({
          adminAuth: (req, _res, next) => {
            req.admin = { id: 7, role: 'super_admin', is_super_admin: true, permissions: ['customers.view'] };
            next();
          },
        }));
        jest.doMock('../../../middleware/permissions', () => ({
          requirePermission: () => (_req, _res, next) => next(),
        }));
        jest.doMock('../../../services/customerAccountsService', () => ({
          getCustomerById: jest.fn(async (id) => ({ id, email: 'alice@example.com' })),
        }));
        jest.doMock('../../../middleware/ownership', () => ({
          filterOwnedEventIds: (admin, ids) => ids,
          seesAllEvents: () => true,
          canAccessEvent: () => true,
        }));

        const express = require('express');
        const adminCustomersRouter = require('../../../routes/adminCustomers');
        app = express();
        app.use(express.json());
        app.use('/api/admin/customers', adminCustomersRouter);
      });

      const res = await request(app).get('/api/admin/customers/42/photo-orders');
      expect(res.status).toBe(200);
      expect(res.body.orders).toEqual([expect.objectContaining({
        order_id: 'ord-gone', gallery_id: null, gallery_name: 'Deleted wedding', photo_count: 2, total_cents: 900,
      })]);
    });

    it('gallery single download lets verified purchasedAccess bypass originalAssetDenial when allow_downloads is false', async () => {
      const request = require('supertest');
      const originalAssetDenial = jest.fn(async () => ({ error: 'Downloads are disabled for this gallery' }));
      let app;
      jest.isolateModules(() => {
        jest.doMock('../../../middleware/gallery', () => ({
          verifyGalleryAccess: (req, _res, next) => {
            req.event = { id: 10, slug: 'priced-gallery', allow_downloads: false, is_priced: true };
            next();
          },
          denySlideshowToken: (_req, _res, next) => next(),
          blockHiddenGallery: (_req, _res, next) => next(),
        }));
        jest.doMock('../../../middleware/guestAuth', () => ({
          resolveGuest: (_req, _res, next) => next(),
          guestDownloadGate: (_req, _res, next) => next(),
          loggedGuestId: () => null,
          settleLoggedGuest: jest.fn(),
        }));
        jest.doMock('../../../services/galleryAssetPolicy', () => ({
          originalAssetDenial,
        }));
        jest.doMock('../../../modules/photoSales/purchaseAccess', () => ({
          requestPhotoPurchaseAccess: jest.fn(async () => ({ gallery_id: 10, photo_id: 55, customer_account_id: 42 })),
        }));
        jest.doMock('../../../utils/photoVisibility', () => ({
          livePhotos: () => ({
            where: () => ({
              first: async () => ({ id: 55, event_id: 10, filename: 'p55.jpg', media_type: 'photo' }),
            }),
          }),
          wherePhotoProcessed: (q) => q,
          isPhotoHiddenFromViewer: () => false,
          viewerOf: () => ({ kind: 'guest' }),
        }));
        jest.doMock('../../../utils/downloadResolutions', () => ({
          resolveEventDownloadPolicy: async () => ({ allowed: ['original'] }),
          pickRequestedResolution: () => null, // Stop right after the denial/purchase check cleanly
          parseResolution: () => null,
        }));

        const express = require('express');
        const downloadsRouter = require('../../../routes/gallery/downloads');
        app = express();
        app.use('/api/gallery', downloadsRouter);
      });

      const res = await request(app).get('/api/gallery/priced-gallery/download/55');
      // 400 from pickRequestedResolution === null proves we bypassed originalAssetDenial (which would have returned 403)
      expect(res.status).toBe(400);
      expect(originalAssetDenial).not.toHaveBeenCalled();
    });
  });
});
