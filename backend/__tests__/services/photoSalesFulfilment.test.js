'use strict';

const path = require('path');
const fs = require('fs');
const os = require('os');
const crypto = require('crypto');

process.env.NODE_ENV = 'test';
process.env.TEST_DATABASE_PATH = path.join(
  fs.mkdtempSync(path.join(os.tmpdir(), 'picpeak-sales-fulfil-')), 'db.sqlite',
);
process.env.JWT_SECRET = process.env.JWT_SECRET || 'sales-fulfil-test-secret';
process.env.SNIPCART_API_KEY = 'pk_test_fulfil';
process.env.SNIPCART_SECRET_API_KEY = 'sk_test_fulfil';

const { bootCrmDb, seedMinimal } = require('../integration/helpers/crmDb');

describe('photoSales mark-paid-and-grant fulfilment paths', () => {
  let db;
  let cleanup;
  let stripeCheckout;
  let snipcartCheckout;
  let snipcartOrders;
  let sellable;

  let seq = 0;
  const uid = (prefix) => `${prefix}-${Date.now()}-${++seq}`;

  async function seedGalleryAndPhoto(overrides = {}) {
    const slug = uid('gallery');
    const [eventRow] = await db('events').insert({
      slug,
      event_type: 'wedding',
      event_name: `Gallery ${slug}`,
      event_date: '2026-10-01',
      host_email: 'host@example.com',
      admin_email: 'admin@example.com',
      password_hash: 'x',
      share_link: `/gallery/${slug}/s`,
      share_token: `${slug}-share`,
      expires_at: new Date(Date.now() + 30 * 864e5).toISOString(),
      is_active: 1,
      is_archived: 0,
      is_priced: 1,
      photo_price: 5,
      purchase_access_days: 30,
      free_photo_count: 0,
      created_at: new Date().toISOString(),
      ...overrides,
    }).returning('id');
    const galleryId = eventRow?.id ?? eventRow;

    const [photoRow] = await db('photos').insert({
      event_id: galleryId,
      filename: `${slug}.jpg`,
      path: `${slug}/${slug}.jpg`,
      size_bytes: 1024,
      mime_type: 'image/jpeg',
      type: 'photo',
      uploaded_at: new Date().toISOString(),
    }).returning('id');
    const photoId = photoRow?.id ?? photoRow;

    return { galleryId, slug, photoId };
  }

  async function seedReservedOrder({
    provider,
    galleryId,
    gallerySlug,
    photoId,
    amountCents = 500,
    promoCode = null,
    promoGalleryId = null,
    status = 'pending',
    providerOrderId = null,
    recoveryError = null,
    recoveryNeedsAttention = false,
  }) {
    const orderId = uid('ord');
    const checkoutToken = crypto.randomBytes(24).toString('hex');
    const accessToken = crypto.randomBytes(24).toString('hex');
    const now = new Date().toISOString();
    const quote = {
      testMode: true,
      locale: 'en',
      currency: 'EUR',
      totalCents: amountCents,
      galleryName: `Gallery ${gallerySlug}`,
      gallerySlug,
      apiBase: 'https://example.test/api',
      base: 'https://example.test',
      promoCode,
      expiresAt: new Date(Date.now() + 30 * 864e5).toISOString(),
      sessionExpiresAt: Math.floor(Date.now() / 1000) + 3600,
      lines: [{ photoId, name: 'Photo 1', amountCents, originalAmountCents: amountCents }],
    };

    const [row] = await db('photo_purchase_orders').insert({
      order_id: orderId,
      payment_provider: provider,
      provider_order_id: providerOrderId,
      checkout_token: checkoutToken,
      checkout_quote: JSON.stringify(quote),
      gallery_id: galleryId,
      buyer_email: '',
      total_cents: amountCents,
      currency: 'EUR',
      status,
      purchased_at: now,
      expires_at: quote.expiresAt,
      access_token: accessToken,
      email_sent: false,
      promo_used: false,
      promo_gallery_id: promoGalleryId,
      recovery_error: recoveryError,
      recovery_needs_attention: recoveryNeedsAttention,
    }).returning('id');

    return db('photo_purchase_orders').where({ id: row?.id ?? row }).first();
  }

  beforeAll(async () => {
    ({ db, cleanup } = await bootCrmDb());
    await seedMinimal(db);
    await db('email_configs').insert({
      smtp_host: 'localhost',
      smtp_port: 1025,
      from_email: 'noreply@example.com',
      from_name: 'PicPeak',
    }).onConflict().ignore();
    await db('email_templates').insert([
      {
        template_key: 'photo_purchase_access',
        subject_en: 'Your photos',
        body_html_en: '<p>{{access_link}}</p>',
        body_text_en: '{{access_link}}',
        subject_de: 'Ihre Fotos',
        body_html_de: '<p>{{access_link}}</p>',
        body_text_de: '{{access_link}}',
        updated_at: new Date().toISOString(),
      },
      {
        template_key: 'photo_purchase_paused',
        subject_en: 'Your photos (paused)',
        body_html_en: '<p>{{access_link}}</p>',
        body_text_en: '{{access_link}}',
        subject_de: 'Ihre Fotos (pausiert)',
        body_html_de: '<p>{{access_link}}</p>',
        body_text_de: '{{access_link}}',
        updated_at: new Date().toISOString(),
      },
    ]).onConflict().ignore();
    stripeCheckout = require('../../src/modules/photoSales/stripeCheckout');
    snipcartCheckout = require('../../src/modules/photoSales/snipcartCheckout');
    snipcartOrders = require('../../src/modules/photoSales/snipcartOrders');
    sellable = require('../../src/modules/photoSales/sellable');
  }, 120000);

  afterAll(async () => {
    if (cleanup) await cleanup();
  });

  function makeStripeSession(order, { email = 'buyer@example.com', amount = 500, currency = 'eur' } = {}) {
    const paymentIntentId = `pi_${order.order_id}`;
    return {
      id: `cs_${order.order_id}`,
      mode: 'payment',
      livemode: false,
      status: 'complete',
      payment_status: 'paid',
      amount_total: amount,
      currency,
      metadata: { picpeak_order_id: order.order_id },
      customer_details: { email },
      payment_intent: {
        id: paymentIntentId,
        status: 'succeeded',
        amount_received: amount,
        currency,
        metadata: { picpeak_order_id: order.order_id },
        latest_charge: {
          id: `ch_${order.order_id}`,
          disputed: false,
          amount_refunded: 0,
        },
      },
    };
  }

  function makeFakeStripeClient() {
    return {
      refunds: {
        create: jest.fn(async ({ payment_intent }) => ({
          id: `re_${payment_intent}`,
          status: 'succeeded',
          payment_intent,
        })),
        retrieve: jest.fn(),
        list: jest.fn(async () => ({ data: [], has_more: false })),
      },
    };
  }

  describe('Stripe reconcileSession', () => {
    it('grants an open order, creates photo_purchases, queues one email, and is idempotent on replay', async () => {
      const { galleryId, slug, photoId } = await seedGalleryAndPhoto();
      const order = await seedReservedOrder({
        provider: 'stripe',
        galleryId,
        gallerySlug: slug,
        photoId,
        amountCents: 500,
      });
      const session = makeStripeSession(order, { email: 'stripe-buyer@example.com', amount: 500 });
      const client = makeFakeStripeClient();

      await stripeCheckout.reconcileSession(order, session, { client });

      const completed = await db('photo_purchase_orders').where({ id: order.id }).first();
      expect(completed.status).toBe('completed');
      expect(completed.buyer_email).toBe('stripe-buyer@example.com');
      expect(completed.email_sent).toBeTruthy();
      expect(completed.promo_used).toBeFalsy();

      const purchases = await db('photo_purchases').where({ order_id: order.order_id });
      expect(purchases).toHaveLength(1);
      expect(purchases[0].photo_id).toBe(photoId);
      expect(purchases[0].amount_cents).toBe(500);
      // Snapshots that outlive the photo and gallery (migration 425).
      expect(purchases[0]).toMatchObject({ photo_filename: `${slug}.jpg`, gallery_name: `Gallery ${slug}` });

      const emails = await db('email_queue').where({ recipient_email: 'stripe-buyer@example.com' });
      expect(emails).toHaveLength(1);
      expect(emails[0].email_type).toBe('photo_purchase_access');

      // Replay must be idempotent
      await stripeCheckout.reconcileSession(completed, session, { client });
      expect(await db('photo_purchases').where({ order_id: order.order_id })).toHaveLength(1);
      expect(await db('email_queue').where({ recipient_email: 'stripe-buyer@example.com' })).toHaveLength(1);
      expect(client.refunds.create).not.toHaveBeenCalled();
    });

    it('handles concurrent reconcileSession calls without duplicate grants or emails', async () => {
      const { galleryId, slug, photoId } = await seedGalleryAndPhoto();
      const order = await seedReservedOrder({
        provider: 'stripe',
        galleryId,
        gallerySlug: slug,
        photoId,
        amountCents: 500,
      });
      const session = makeStripeSession(order, { email: 'stripe-race@example.com', amount: 500 });
      const client = makeFakeStripeClient();

      await Promise.all([
        stripeCheckout.reconcileSession(order, session, { client }),
        stripeCheckout.reconcileSession(order, session, { client }),
      ]);

      expect((await db('photo_purchase_orders').where({ id: order.id }).first()).status).toBe('completed');
      expect(await db('photo_purchases').where({ order_id: order.order_id })).toHaveLength(1);
      expect(await db('email_queue').where({ recipient_email: 'stripe-race@example.com' })).toHaveLength(1);
      expect(client.refunds.create).not.toHaveBeenCalled();
    });

    it('refuses and refunds when the gallery is closed or the promo claim is missing', async () => {
      const { galleryId, slug, photoId } = await seedGalleryAndPhoto({ is_priced: 0 });
      const order = await seedReservedOrder({
        provider: 'stripe',
        galleryId,
        gallerySlug: slug,
        photoId,
        amountCents: 500,
      });
      const client = makeFakeStripeClient();
      await stripeCheckout.reconcileSession(order, makeStripeSession(order, { email: 'closed@example.com' }), { client });

      expect((await db('photo_purchase_orders').where({ id: order.id }).first()).status).toBe('refunded');
      expect(await db('photo_purchases').where({ order_id: order.order_id })).toHaveLength(0);
      expect(client.refunds.create).toHaveBeenCalledTimes(1);

      const g2 = await seedGalleryAndPhoto({ promo_code: 'SAVE10', free_photo_count: 1 });
      const promoOrder = await seedReservedOrder({
        provider: 'stripe',
        galleryId: g2.galleryId,
        gallerySlug: g2.slug,
        photoId: g2.photoId,
        amountCents: 0,
        promoCode: 'SAVE10',
        promoGalleryId: null, // claim missing
      });
      const client2 = makeFakeStripeClient();
      await stripeCheckout.reconcileSession(
        promoOrder,
        makeStripeSession(promoOrder, { email: 'promo-lost@example.com', amount: 0 }),
        { client: client2 },
      );

      expect((await db('photo_purchase_orders').where({ id: promoOrder.id }).first()).status).toBe('refunded');
      expect(await db('photo_purchases').where({ order_id: promoOrder.order_id })).toHaveLength(0);
    });
  });

  describe('Snipcart grantReservation', () => {
    it('grants a reservation, clears recovery flags, queues one email, and handles replays', async () => {
      const { galleryId, slug, photoId } = await seedGalleryAndPhoto();
      const order = await seedReservedOrder({
        provider: 'snipcart',
        galleryId,
        gallerySlug: slug,
        photoId,
        amountCents: 500,
        status: 'processing',
        recoveryError: 'TEMP',
        recoveryNeedsAttention: true,
      });
      const token = uid('sn-tok');
      const remote = { token, email: 'snipcart-res@example.com', currency: 'EUR', total: 5, discounts: [] };

      expect(await snipcartCheckout.grantReservation(order, remote, { id: galleryId }, [photoId])).toBe(true);

      const completed = await db('photo_purchase_orders').where({ id: order.id }).first();
      expect(completed.status).toBe('completed');
      expect(completed.provider_order_id).toBe(token);
      expect(completed.recovery_error).toBeNull();
      expect(completed.recovery_needs_attention).toBeFalsy();
      expect(completed.email_sent).toBeTruthy();

      expect(await db('photo_purchases').where({ order_id: order.order_id })).toHaveLength(1);
      expect(await db('email_queue').where({ recipient_email: 'snipcart-res@example.com' })).toHaveLength(1);

      // Calling again with the completed snapshot is rejected by the outer OPEN guard
      expect(await snipcartCheckout.grantReservation(completed, remote, { id: galleryId }, [photoId])).toBe(false);
      // Calling with a stale OPEN snapshot that raced to completed returns true for same token, false for different token
      expect(await snipcartCheckout.grantReservation(order, remote, { id: galleryId }, [photoId])).toBe(true);
      expect(await snipcartCheckout.grantReservation(order, { ...remote, token: uid('other') }, { id: galleryId }, [photoId])).toBe(false);
      expect(await db('photo_purchases').where({ order_id: order.order_id })).toHaveLength(1);
      expect(await db('email_queue').where({ recipient_email: 'snipcart-res@example.com' })).toHaveLength(1);
    });

    it('returns false when gallery is no longer on sale or promo claim is missing', async () => {
      const { galleryId, slug, photoId } = await seedGalleryAndPhoto({ is_priced: 0 });
      const order = await seedReservedOrder({
        provider: 'snipcart',
        galleryId,
        gallerySlug: slug,
        photoId,
        amountCents: 500,
      });
      const remote = { token: uid('sn-closed'), email: 'sn-closed@example.com', currency: 'EUR', total: 5, discounts: [] };

      expect(await snipcartCheckout.grantReservation(order, remote, { id: galleryId }, [photoId])).toBe(false);
      expect((await db('photo_purchase_orders').where({ id: order.id }).first()).status).toBe('pending');
      expect(await db('photo_purchases').where({ order_id: order.order_id })).toHaveLength(0);

      const g2 = await seedGalleryAndPhoto({ promo_code: 'FREE1', free_photo_count: 1 });
      const promoOrder = await seedReservedOrder({
        provider: 'snipcart',
        galleryId: g2.galleryId,
        gallerySlug: g2.slug,
        photoId: g2.photoId,
        amountCents: 500,
        promoCode: 'FREE1',
        promoGalleryId: null,
      });
      const remote2 = {
        token: uid('sn-promo'),
        email: 'sn-promo@example.com',
        currency: 'EUR',
        total: 5,
        discounts: [{ code: 'FREE1' }],
      };

      expect(await snipcartCheckout.grantReservation(promoOrder, remote2, { id: g2.galleryId }, [g2.photoId])).toBe(false);
      expect(await db('photo_purchases').where({ order_id: promoOrder.order_id })).toHaveLength(0);
    });
  });

  describe('Snipcart pre-reservation reconcileOrder (grantOrder)', () => {
    it('inserts completed order and photo_purchases, queues one email, and is idempotent on replay', async () => {
      const { slug, photoId } = await seedGalleryAndPhoto();
      const orderToken = uid('sn-legacy');
      const sig = sellable.signPhotoSale(photoId);
      const order = {
        token: orderToken,
        paymentStatus: 'Paid',
        status: 'Processed',
        email: 'legacy-buyer@example.com',
        currency: 'EUR',
        total: 5,
        discounts: [],
        items: [{
          url: `https://example.test/api/gallery/${slug}/price-check?photoId=${photoId}&sig=${sig}`,
          quantity: 1,
        }],
      };

      await snipcartOrders.reconcileOrder(order);

      const completed = await db('photo_purchase_orders').where({ order_id: orderToken }).first();
      expect(completed).toBeTruthy();
      expect(completed.status).toBe('completed');
      expect(completed.provider_order_id).toBe(orderToken);
      expect(completed.total_cents).toBe(500);
      expect(completed.email_sent).toBeTruthy();

      expect(await db('photo_purchases').where({ order_id: orderToken })).toHaveLength(1);
      expect(await db('photo_purchases').where({ order_id: orderToken }).first())
        .toMatchObject({ photo_filename: `${slug}.jpg`, gallery_name: `Gallery ${slug}` });
      expect(await db('email_queue').where({ recipient_email: 'legacy-buyer@example.com' })).toHaveLength(1);

      // Replay must be idempotent
      await snipcartOrders.reconcileOrder(order);
      expect(await db('photo_purchases').where({ order_id: orderToken })).toHaveLength(1);
      expect(await db('email_queue').where({ recipient_email: 'legacy-buyer@example.com' })).toHaveLength(1);
    });

    it('rejects and refunds when gallery closes before pre-reservation grant', async () => {
      const { galleryId, slug, photoId } = await seedGalleryAndPhoto();
      const orderToken = uid('sn-closed-legacy');
      const sig = sellable.signPhotoSale(photoId);
      await db('events').where({ id: galleryId }).update({ is_priced: 0 });
      const prevFetch = global.fetch;
      global.fetch = jest.fn(async () => ({ ok: true, status: 200, json: async () => ({}) }));
      try {
        await snipcartOrders.reconcileOrder({
          token: orderToken,
          paymentStatus: 'Paid',
          status: 'Processed',
          email: 'legacy-closed@example.com',
          currency: 'EUR',
          total: 5,
          discounts: [],
          items: [{
            url: `https://example.test/api/gallery/${slug}/price-check?photoId=${photoId}&sig=${sig}`,
            quantity: 1,
          }],
        });
      } finally {
        global.fetch = prevFetch;
      }

      const rejected = await db('photo_purchase_orders').where({ order_id: orderToken }).first();
      expect(rejected.status).toBe('refunded');
      expect(await db('photo_purchases').where({ order_id: orderToken })).toHaveLength(0);
    });
  });

  describe('Shared fulfilment edge cases', () => {
    it('grants a paused gallery and queues photo_purchase_paused', async () => {
      const { galleryId, slug, photoId } = await seedGalleryAndPhoto({
        temporarily_disabled: 1,
      });
      const order = await seedReservedOrder({
        provider: 'stripe',
        galleryId,
        gallerySlug: slug,
        photoId,
        amountCents: 500,
      });
      const client = makeFakeStripeClient();

      await stripeCheckout.reconcileSession(order, makeStripeSession(order, { email: 'paused-buyer@example.com' }), { client });

      expect((await db('photo_purchase_orders').where({ id: order.id }).first()).status).toBe('completed');
      const emails = await db('email_queue').where({ recipient_email: 'paused-buyer@example.com' });
      expect(emails).toHaveLength(1);
      expect(emails[0].email_type).toBe('photo_purchase_paused');
    });

    it('returns false when the reservation window has expired or a photo is no longer sellable', async () => {
      const { galleryId, slug, photoId } = await seedGalleryAndPhoto({
        expires_at: new Date(Date.now() - 60 * 1000).toISOString(),
      });
      const expiredOrder = await seedReservedOrder({
        provider: 'snipcart',
        galleryId,
        gallerySlug: slug,
        photoId,
        amountCents: 500,
      });
      const remote = { token: uid('sn-exp'), email: 'exp@example.com', currency: 'EUR', total: 5, discounts: [] };
      expect(await snipcartCheckout.grantReservation(expiredOrder, remote, { id: galleryId }, [photoId])).toBe(false);
      expect(await db('photo_purchases').where({ order_id: expiredOrder.order_id })).toHaveLength(0);

      const g2 = await seedGalleryAndPhoto();
      const missingPhotoOrder = await seedReservedOrder({
        provider: 'snipcart',
        galleryId: g2.galleryId,
        gallerySlug: g2.slug,
        photoId: g2.photoId,
        amountCents: 500,
      });
      await db('photos').where({ id: g2.photoId }).delete();
      const remote2 = { token: uid('sn-miss'), email: 'miss@example.com', currency: 'EUR', total: 5, discounts: [] };
      expect(await snipcartCheckout.grantReservation(missingPhotoOrder, remote2, { id: g2.galleryId }, [g2.photoId])).toBe(false);
      expect(await db('photo_purchases').where({ order_id: missingPhotoOrder.order_id })).toHaveLength(0);
    });
  });
});
