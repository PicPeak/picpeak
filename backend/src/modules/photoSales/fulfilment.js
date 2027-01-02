'use strict';

const { db } = require('../../database/db');
const { queueEmail, getSupportEmail } = require('../../services/emailProcessor');
const { getFrontendBaseUrl } = require('../../utils/frontendUrl');
const { buildPurchasedDownloadUrl, pauseAdjustedExpiry } = require('./purchaseAccess');
const { lockGallery } = require('../../services/galleryPauseService');
const { isTrue } = require('../../utils/galleryLifecycle');
const { isGalleryOnSale, sellablePhotos } = require('./sellable');
const { OPEN } = require('./orderStatus');

function purchaseExpiry(gallery, now = Date.now()) {
  const days = Number(gallery.purchase_access_days || 30);
  const end = now + (Number.isFinite(days) ? days : 30) * 864e5;
  const galleryEnd = gallery.expires_at ? new Date(gallery.expires_at).getTime() : NaN;
  return new Date(Number.isFinite(galleryEnd) ? Math.min(end, galleryEnd) : end).toISOString();
}

/** Preserve the quoted window plus pause credit, still capped by gallery expiry. */
function reservationExpiry(order, gallery, now = Date.now()) {
  const end = pauseAdjustedExpiry(order, gallery, now);
  return end ? new Date(Math.min(Date.parse(end), Date.parse(purchaseExpiry(gallery, now)))).toISOString() : null;
}

// photo_filename and gallery_name are snapshots (migration 425): the line
// item outlives its photo and gallery as a bookkeeping record.
function purchaseRows({ orderId, galleryId, galleryName = null, photoNames = new Map(), buyerEmail, purchasedAt, expiresAt, accessToken, currency, lines }) {
  return lines.map((line) => ({
    order_id: orderId,
    gallery_id: galleryId,
    photo_id: Number(line.photoId),
    photo_filename: photoNames.get(Number(line.photoId)) || null,
    gallery_name: galleryName,
    buyer_email: buyerEmail,
    purchased_at: purchasedAt,
    expires_at: expiresAt,
    access_token: accessToken,
    currency,
    amount_cents: line.amountCents,
  }));
}

/**
 * Variables of the photo_purchase_access / photo_purchase_paused templates.
 * The names are template contracts. `paused` carries what the paused
 * template adds ({ supportEmail, expiryDate }), or is null.
 */
function purchaseEmailVariables({ order, galleryName, accessLink, expiresAt, photoCount, paused = null }) {
  return {
    buyer_email: order.buyer_email,
    gallery_name: galleryName,
    access_link: accessLink,
    purchased_at: order.purchased_at,
    expires_at: expiresAt,
    download_count: photoCount,
    photo_count: photoCount,
    ...(paused && { support_email: paused.supportEmail, expiry_date: paused.expiryDate }),
  };
}

// A failed queue operation remains retryable: payment acknowledgement must
// not permanently lose the buyer's email after the purchase was committed.
async function sendPurchaseEmail(order, galleryName, photoCount) {
  if (!order.buyer_email || order.email_sent || order.status !== 'completed') return;
  // Read configuration before taking the SQLite connection / event lock.
  const baseUrl = await getFrontendBaseUrl();
  const supportEmail = await getSupportEmail();
  await db.transaction(async (trx) => {
    // Match grant and pause/resume ordering. The template and effective
    // deadline must describe one locked availability snapshot, not a stale
    // read made while another transaction resumes and compensates the order.
    const gallery = order.gallery_id ? await lockGallery(trx, order.gallery_id) : null;
    const query = trx('photo_purchase_orders').where({ id: order.id });
    if (trx.client.config.client === 'pg') query.forUpdate();
    const current = await query.first();
    if (!current || current.status !== 'completed' || current.email_sent || !current.buyer_email) return;
    const paused = isTrue(gallery?.temporarily_disabled);
    const variables = purchaseEmailVariables({
      order: current,
      galleryName: gallery?.event_name || galleryName,
      accessLink: buildPurchasedDownloadUrl({ baseUrl, accessToken: current.access_token }),
      expiresAt: pauseAdjustedExpiry(current, gallery),
      photoCount,
      paused: paused ? { supportEmail, expiryDate: gallery.expires_at } : null,
    });
    const claimed = await trx('photo_purchase_orders').where({ id: order.id, status: 'completed', email_sent: false })
      .update({ email_sent: true });
    if (!claimed) return;
    const queued = await queueEmail(null, current.buyer_email, paused ? 'photo_purchase_paused' : 'photo_purchase_access', variables, { trx });
    if (queued === false) throw new Error('Purchase email could not be queued');
  });
}

/**
 * Atomically mark a paid order completed (or insert a pre-reservation order)
 * and create its `photo_purchases` grant rows under the shared event-first
 * lock order (#2296).
 *
 * Callbacks (`onOrderUnavailable`, `onSaleClosed`, `onUpdateConflict`) run
 * inside the open transaction while row locks are held, so keep them
 * synchronous and side-effect free. `extraOrderFields` only applies when
 * updating an existing order (ignored when `insertOrder` is supplied).
 *
 * Returns `{ granted: boolean }`.
 */
async function grantOrderPurchase({
  galleryId,
  orderId = null,
  orderRef,
  buyerEmail,
  currency,
  lines,
  accessToken,
  promoCode = false,
  openStatuses = OPEN,
  extraOrderFields = {},
  recheckSellable = true,
  onOrderUnavailable = () => false,
  onUpdateConflict = null,
  insertOrder = null,
  onSaleClosed = null,
}) {
  const result = await db.transaction(async (trx) => {
    // Match #2296's event-first lock order. A purchase committed after a
    // resume starts after that pause, rather than missing its compensation.
    const currentEvent = await lockGallery(trx, galleryId || -1);

    let currentOrder = null;
    if (orderId != null) {
      const orderQuery = trx('photo_purchase_orders').where({ id: orderId });
      if (trx.client.config.client === 'pg') orderQuery.forUpdate();
      currentOrder = await orderQuery.first();
      if (!currentOrder || !openStatuses.includes(currentOrder.status)) {
        return { granted: Boolean(onOrderUnavailable(currentOrder)) };
      }
    }

    if (!isGalleryOnSale(currentEvent, { allowTemporarilyDisabled: true })) {
      if (onSaleClosed) onSaleClosed();
      return { granted: false };
    }

    const grantedAt = Date.now();
    const now = new Date(grantedAt).toISOString();
    const expiresAt = insertOrder
      ? purchaseExpiry(currentEvent, grantedAt)
      : reservationExpiry(currentOrder, currentEvent, grantedAt);
    if (!insertOrder && (!expiresAt || Date.parse(expiresAt) <= grantedAt)) {
      return { granted: false };
    }

    if (recheckSellable) {
      const photoIds = lines.map((line) => line.photoId);
      const currentPhotos = await sellablePhotos(trx, currentEvent.id)
        .whereIn('photos.id', photoIds)
        .select('photos.id');
      if (currentPhotos.length !== photoIds.length) {
        return { granted: false };
      }
    }

    if (insertOrder) {
      await trx('photo_purchase_orders').insert({
        ...insertOrder,
        gallery_id: currentEvent.id,
        buyer_email: buyerEmail,
        currency,
        status: 'completed',
        purchased_at: now,
        expires_at: expiresAt,
        access_token: accessToken,
        email_sent: false,
      });
    } else {
      const changed = await trx('photo_purchase_orders')
        .where({ id: orderId })
        .whereIn('status', openStatuses)
        .modify((q) => {
          if (promoCode) q.where({ promo_gallery_id: currentEvent.id });
        })
        .update({
          ...extraOrderFields,
          status: 'completed',
          buyer_email: buyerEmail,
          purchased_at: now,
          expires_at: expiresAt,
          promo_used: Boolean(promoCode),
          updated_at: now,
        });
      if (!changed) {
        if (!onUpdateConflict) return { granted: false };
        const latestStatus = (await trx('photo_purchase_orders').where({ id: orderId }).first('status'))?.status;
        return { granted: Boolean(onUpdateConflict(latestStatus)) };
      }
    }

    const photos = await trx('photos').whereIn('id', lines.map((line) => Number(line.photoId)))
      .select('id', 'filename', 'original_filename');
    await trx('photo_purchases').insert(purchaseRows({
      orderId: orderRef,
      galleryId: currentEvent.id,
      galleryName: currentEvent.event_name || null,
      photoNames: new Map(photos.map((p) => [Number(p.id), p.original_filename || p.filename || null])),
      buyerEmail,
      purchasedAt: now,
      expiresAt,
      accessToken,
      currency,
      lines,
    }));

    return { granted: true };
  });
  if (result?.granted) {
    require('./purchaseAccess').clearPurchaseAccessCache(null, galleryId);
  }
  return result;
}

module.exports = {
  purchaseExpiry,
  reservationExpiry,
  purchaseRows,
  purchaseEmailVariables,
  grantOrderPurchase,
  sendPurchaseEmail,
};
