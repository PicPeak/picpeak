const crypto = require('crypto');
const { toTimestamp } = require('../../utils/dateNormalize');
const { isTrue } = require('../../utils/galleryLifecycle');

/** Earn only time that overlaps a still-valid purchase. */
function pauseCompensatedExpiry(record, gallery, now = Date.now()) {
  let end = toTimestamp(record?.expires_at);
  if (!Number.isFinite(end)) return null;
  if (isTrue(gallery?.temporarily_disabled)) {
    const start = Math.max(toTimestamp(gallery.temporarily_disabled_at), toTimestamp(record.purchased_at));
    // An expired/revoked row is never revived by a later pause.
    if (Number.isFinite(start) && end > start) end += Math.max(0, now - start);
  }
  return new Date(end).toISOString();
}

/** Gallery expiry limits access, without permanently shortening earned time. */
function pauseAdjustedExpiry(record, gallery, now = Date.now()) {
  const expiry = pauseCompensatedExpiry(record, gallery, now);
  if (!expiry) return null;
  const cutoff = toTimestamp(gallery?.expires_at);
  return Number.isFinite(cutoff) ? new Date(Math.min(Date.parse(expiry), cutoff)).toISOString() : expiry;
}

function createPurchaseAccessToken() {
  return crypto.randomBytes(24).toString('hex');
}

function isPurchaseAccessActive(record, gallery) {
  if (!record || !record.expires_at) return false;
  const expiresAt = new Date(gallery ? pauseAdjustedExpiry(record, gallery) : record.expires_at);
  if (!Number.isFinite(expiresAt.getTime())) return false;
  return expiresAt.getTime() > Date.now();
}

function verifyPurchaseAccess(record, gallery) {
  return !!record && isPurchaseAccessActive(record, gallery);
}

function findValidPhotoPurchaseAccess({ galleryId, photoId, accessToken, rows = [] } = {}) {
  if (!galleryId || !photoId || !accessToken || !Array.isArray(rows)) return null;

  const targetGalleryId = Number(galleryId);
  const targetPhotoId = Number(photoId);
  const token = String(accessToken);

  for (const row of rows) {
    if (!row) continue;
    if (Number(row.gallery_id ?? row.galleryId) !== targetGalleryId) continue;
    if (Number(row.photo_id ?? row.photoId) !== targetPhotoId) continue;
    if (String(row.access_token ?? row.accessToken ?? '') !== token) continue;
    if (!verifyPurchaseAccess(row)) continue;
    return row;
  }

  return null;
}

function isGalleryAvailableForPurchaseAccess(gallery) {
  if (!gallery) return false;
  const active = gallery.is_active === undefined ? true : isTrue(gallery.is_active);
  return active && !isTrue(gallery.is_archived) && !isTrue(gallery.temporarily_disabled);
}

/**
 * Set of photo IDs actively owned by an authenticated customer account in a
 * given gallery (completed, unexpired orders + unexpired photo_purchases rows,
 * respecting gallery pause/archive/active state).
 */
async function customerPurchasedPhotoIds(galleryId, customerAccountId, gallery) {
  const gId = Number(galleryId);
  const cId = Number(customerAccountId);
  if (!Number.isSafeInteger(gId) || gId <= 0 || !Number.isSafeInteger(cId) || cId <= 0) {
    return new Set();
  }
  if (gallery && !isGalleryAvailableForPurchaseAccess(gallery)) {
    return new Set();
  }
  const { db } = require('../../database/db');
  const orders = await db('photo_purchase_orders')
    .where({ gallery_id: gId, customer_account_id: cId, status: 'completed' })
    .select('order_id', 'purchased_at', 'expires_at');
  const activeOrderIds = orders
    .filter((order) => verifyPurchaseAccess(order, gallery))
    .map((order) => order.order_id);
  if (!activeOrderIds.length) return new Set();

  const rows = await db('photo_purchases')
    .where({ gallery_id: gId })
    .whereIn('order_id', activeOrderIds)
    .select('photo_id', 'purchased_at', 'expires_at');

  const owned = new Set();
  for (const row of rows) {
    if (verifyPurchaseAccess(row, gallery)) {
      owned.add(Number(row.photo_id));
    }
  }
  return owned;
}

/**
 * The valid purchase access this gallery request holds for one photo: first
 * checks the `access_token` (or `accessToken`) query parameter, then falls
 * back to an authenticated customer session that owns an active completed
 * order containing this photo. Null without valid purchase access.
 */
async function requestPhotoPurchaseAccess(req, photo) {
  const { db } = require('../../database/db');
  const accessToken = req.query?.access_token || req.query?.accessToken || null;
  if (accessToken) {
    const byToken = findValidPhotoPurchaseAccess({
      galleryId: req.event.id,
      photoId: photo.id,
      accessToken,
      rows: await db('photo_purchases')
        .where({ access_token: accessToken, gallery_id: req.event.id, photo_id: photo.id })
        .select('id', 'gallery_id', 'photo_id', 'access_token', 'expires_at'),
    });
    if (byToken) return byToken;
  }

  if (!isGalleryAvailableForPurchaseAccess(req.event)) return null;

  const { optionalCustomerAccountId } = require('../../middleware/customerAuth');
  const customerAccountId = await optionalCustomerAccountId(req);
  if (!customerAccountId) return null;

  const rows = await db('photo_purchases')
    .join('photo_purchase_orders', 'photo_purchase_orders.order_id', 'photo_purchases.order_id')
    .where({
      'photo_purchase_orders.customer_account_id': customerAccountId,
      'photo_purchase_orders.gallery_id': req.event.id,
      'photo_purchase_orders.status': 'completed',
      'photo_purchases.gallery_id': req.event.id,
      'photo_purchases.photo_id': photo.id,
    })
    .select(
      'photo_purchases.id',
      'photo_purchases.gallery_id',
      'photo_purchases.photo_id',
      'photo_purchases.expires_at',
      'photo_purchases.purchased_at',
      'photo_purchase_orders.expires_at as order_expires_at',
      'photo_purchase_orders.purchased_at as order_purchased_at'
    );

  for (const row of rows) {
    const orderWindow = { expires_at: row.order_expires_at, purchased_at: row.order_purchased_at };
    if (verifyPurchaseAccess(orderWindow, req.event) && verifyPurchaseAccess(row, req.event)) {
      return row;
    }
  }
  return null;
}

function buildPurchasedDownloadUrl({ baseUrl = '', accessToken } = {}) {
  const normalized = String(baseUrl || '').replace(/\/$/, '');
  const path = `/purchased-downloads/${accessToken}`;
  return normalized ? `${normalized}${path}` : path;
}

module.exports = {
  pauseCompensatedExpiry,
  pauseAdjustedExpiry,
  createPurchaseAccessToken,
  isPurchaseAccessActive,
  verifyPurchaseAccess,
  findValidPhotoPurchaseAccess,
  customerPurchasedPhotoIds,
  requestPhotoPurchaseAccess,
  buildPurchasedDownloadUrl,
};
