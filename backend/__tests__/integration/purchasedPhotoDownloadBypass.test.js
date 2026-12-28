/**
 * Real-DB integration test for PR #2901:
 * - Proves an unpurchased guest or non-buyer customer is still denied on a
 *   priced gallery with allow_downloads = 0 (originalAssetDenial).
 * - Proves a signed-in buyer with a completed, non-expired purchase order gets
 *   the clean full-resolution original, while another customer or a refunded
 *   order is denied.
 * - Proves GDPR customer erasure blanks buyer_email on both
 *   photo_purchase_orders and photo_purchases.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const request = require('supertest');
const express = require('express');
const cookieParser = require('cookie-parser');
const jwt = require('jsonwebtoken');
const sharp = require('sharp');

const { bootCrmDb, seedMinimal } = require('./helpers/crmDb');

process.env.JWT_SECRET = process.env.JWT_SECRET || 'purchased-bypass-test-secret';

function signCustomerJwt(customerId) {
  return jwt.sign(
    { customerId, type: 'customer' },
    process.env.JWT_SECRET,
    { expiresIn: '1h', issuer: 'picpeak-auth' },
  );
}

describe('purchased photo download bypass & erasure (real DB)', () => {
  let db;
  let cleanup;
  let app;
  let event;
  let photoId;
  let galleryToken;
  let buyerId;
  let otherCustomerId;
  let adminId;
  let purchaseAccess;

  beforeAll(async () => {
    ({ db, cleanup } = await bootCrmDb());
    const seeded = await seedMinimal(db);
    adminId = seeded.adminId;
    buyerId = seeded.customerId;
    purchaseAccess = require('../../src/modules/photoSales/purchaseAccess');

    const insertedOther = await db('customer_accounts').insert({
      email: 'other-buyer@example.com',
      display_name: 'Other Customer',
      first_name: 'Other',
      last_name: 'Customer',
      is_active: 1,
      created_at: new Date().toISOString(),
    }).returning('id');
    otherCustomerId = insertedOther[0]?.id ?? insertedOther[0];

    const jpeg = await sharp({
      create: { width: 2400, height: 1600, channels: 3, background: { r: 80, g: 140, b: 190 } },
    }).jpeg().toBuffer();

    const slug = 'purchased-bypass';
    const insertedEvent = await db('events').insert({
      slug,
      event_type: 'wedding',
      event_name: 'Purchased Bypass Gallery',
      event_date: '2026-08-01',
      host_email: 'host@example.com',
      admin_email: 'admin@example.com',
      password_hash: 'x',
      share_link: `/gallery/${slug}/share`,
      share_token: 'purchased-bypass-share',
      expires_at: new Date(Date.now() + 7 * 864e5).toISOString(),
      is_active: 1,
      is_archived: 0,
      is_draft: 0,
      allow_downloads: 0,
      is_priced: 1,
      photo_price: 10,
      created_at: new Date().toISOString(),
    }).returning('id');
    const eventId = insertedEvent[0]?.id ?? insertedEvent[0];

    const dir = path.join(process.env.STORAGE_PATH, 'events', 'active', slug);
    await fs.promises.mkdir(dir, { recursive: true });
    await fs.promises.writeFile(path.join(dir, 'photo.jpg'), jpeg);

    const insertedPhoto = await db('photos').insert({
      event_id: eventId,
      filename: 'photo.jpg',
      path: `${slug}/photo.jpg`,
      type: 'individual',
      media_type: 'image',
      mime_type: 'image/jpeg',
      size_bytes: jpeg.length,
      uploaded_at: new Date().toISOString(),
    }).returning('id');
    photoId = insertedPhoto[0]?.id ?? insertedPhoto[0];

    event = await db('events').where({ id: eventId }).first();
    galleryToken = jwt.sign(
      { eventId: event.id, eventSlug: event.slug, type: 'gallery', accessLevel: 'guest' },
      process.env.JWT_SECRET,
      { expiresIn: '1h', issuer: 'picpeak-auth' },
    );

    app = express();
    app.use(express.json());
    app.use(cookieParser());
    app.use('/api/gallery', require('../../src/routes/gallery'));
  }, 120000);

  afterAll(async () => {
    await require('../../src/services/isolatedSharp').shutdown();
    if (cleanup) await cleanup();
  });

  beforeEach(() => {
    purchaseAccess.clearPurchaseAccessCache();
  });

  test('denies unpurchased guest and non-buyer customer, allows verified buyer, and denies after refund', async () => {
    const downloadUrl = `/api/gallery/${event.slug}/download/${photoId}`;

    // 1. Guest without customer session is denied by originalAssetDenial
    const guestRes = await request(app)
      .get(downloadUrl)
      .set('Authorization', `Bearer ${galleryToken}`);
    expect(guestRes.status).toBe(403);

    // 2. Signed-in customer with no purchase is denied
    const buyerCookie = `customer_token=${signCustomerJwt(buyerId)}`;
    const preBuyRes = await request(app)
      .get(downloadUrl)
      .set('Authorization', `Bearer ${galleryToken}`)
      .set('Cookie', buyerCookie);
    expect(preBuyRes.status).toBe(403);

    // 3. Grant a completed, non-expired order for buyerId
    const nowIso = new Date().toISOString();
    const futureIso = new Date(Date.now() + 14 * 864e5).toISOString();
    const orderId = 'ord_real_db_bypass_1';
    const accessToken = 'tok_real_db_bypass_1';

    await db('photo_purchase_orders').insert({
      order_id: orderId,
      gallery_id: event.id,
      customer_account_id: buyerId,
      buyer_email: 'buyer@example.com',
      payment_provider: 'stripe',
      total_cents: 1000,
      currency: 'EUR',
      status: 'completed',
      purchased_at: nowIso,
      expires_at: futureIso,
      access_token: accessToken,
    });
    await db('photo_purchases').insert({
      order_id: orderId,
      gallery_id: event.id,
      photo_id: photoId,
      buyer_email: 'buyer@example.com',
      purchased_at: nowIso,
      expires_at: futureIso,
      access_token: accessToken,
      currency: 'EUR',
      amount_cents: 1000,
    });

    // Direct DB insert bypasses grantOrderPurchase(), so clear the 30s purchase cache populated by step 2.
    purchaseAccess.clearPurchaseAccessCache();

    // 4. Verified buyer gets the full-resolution original
    const buyerRes = await request(app)
      .get(downloadUrl)
      .set('Authorization', `Bearer ${galleryToken}`)
      .set('Cookie', buyerCookie)
      .buffer(true);
    expect(buyerRes.status).toBe(200);
    const meta = await sharp(buyerRes.body).metadata();
    expect(meta.width).toBe(2400);

    // 5. A different signed-in customer is still denied
    const otherCookie = `customer_token=${signCustomerJwt(otherCustomerId)}`;
    const otherRes = await request(app)
      .get(downloadUrl)
      .set('Authorization', `Bearer ${galleryToken}`)
      .set('Cookie', otherCookie);
    expect(otherRes.status).toBe(403);

    // 6. Refunded order revokes access
    await db('photo_purchase_orders').where({ order_id: orderId }).update({ status: 'refunded' });
    purchaseAccess.clearPurchaseAccessCache();
    const refundedRes = await request(app)
      .get(downloadUrl)
      .set('Authorization', `Bearer ${galleryToken}`)
      .set('Cookie', buyerCookie);
    expect(refundedRes.status).toBe(403);
  });

  test('eraseCustomer blanks buyer_email on both photo_purchase_orders and photo_purchases', async () => {
    const customerAccountsService = require('../../src/services/customerAccountsService');
    const nowIso = new Date().toISOString();
    const futureIso = new Date(Date.now() + 14 * 864e5).toISOString();
    const orderId = 'ord_real_db_erase_1';
    const accessToken = 'tok_real_db_erase_1';

    await db('photo_purchase_orders').insert({
      order_id: orderId,
      gallery_id: event.id,
      customer_account_id: otherCustomerId,
      buyer_email: 'other-buyer@example.com',
      payment_provider: 'stripe',
      total_cents: 1000,
      currency: 'EUR',
      status: 'completed',
      purchased_at: nowIso,
      expires_at: futureIso,
      access_token: accessToken,
    });
    await db('photo_purchases').insert({
      order_id: orderId,
      gallery_id: event.id,
      photo_id: photoId,
      buyer_email: 'other-buyer@example.com',
      purchased_at: nowIso,
      expires_at: futureIso,
      access_token: accessToken,
      currency: 'EUR',
      amount_cents: 1000,
    });

    await customerAccountsService.eraseCustomer(otherCustomerId, adminId);

    const orderRow = await db('photo_purchase_orders').where({ order_id: orderId }).first('buyer_email');
    const purchaseRow = await db('photo_purchases').where({ order_id: orderId, photo_id: photoId }).first('buyer_email');
    expect(orderRow.buyer_email).toBe('');
    expect(purchaseRow.buyer_email).toBe('');
  });
});
