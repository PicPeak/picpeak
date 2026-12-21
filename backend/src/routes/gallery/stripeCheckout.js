'use strict';

const express = require('express');
const rateLimit = require('express-rate-limit');
const { verifyGalleryAccess, denySlideshowToken } = require('../../middleware/gallery');
const { noStoreCache } = require('../../middleware/noStoreCache');
const { blockHiddenGallery } = require('../../utils/revealMode');
const { rateLimitKey } = require('../../utils/rateLimitKey');
const { reserveCheckout } = require('../../modules/photoSales/checkoutReservation');
const { checkoutSession, reconcileSession } = require('../../modules/photoSales/stripeCheckout');
const snipcart = require('../../modules/photoSales/snipcartCheckout');
const promoIdentity = require('../../modules/photoSales/promoIdentity');
const { isGalleryOnSale } = require('../../modules/photoSales/sellable');
const { configuration: providerConfiguration } = require('../../modules/photoSales/providers');
const logger = require('../../utils/logger');
const { db, logActivity } = require('../../database/db');
const invoiceCheckout = require('../../modules/photoSales/invoiceCheckout');

/** The customer of a portal session, for ordering on invoice. */
function sessionCustomerId(req) {
  const id = req.viaCustomer ? req.galleryAccess?.session?.customerId : null;
  return Number.isSafeInteger(id) ? id : null;
}

const router = express.Router();
const checkoutLimiter = rateLimit({ windowMs: 60000, max: 20, keyGenerator: rateLimitKey, standardHeaders: true, legacyHeaders: false });
const verificationLimiter = rateLimit({ windowMs: 60 * 60e3, max: 20, keyGenerator: rateLimitKey, standardHeaders: true, legacyHeaders: false });

function verificationHandler(action) {
  return async (req, res) => {
    if (req.isAdminPreview) return res.status(403).json({ error: 'Purchases are unavailable in preview mode' });
    const body = req.body || {};
    const promoCode = typeof body.promoCode === 'string' ? body.promoCode.trim().toUpperCase() : '';
    if (!isGalleryOnSale(req.event) || !req.event.promo_code || Number(req.event.free_photo_count) <= 0
        || promoCode !== req.event.promo_code) {
      return res.status(409).json({ error: 'This promo is not available.', code: 'PROMO_UNAVAILABLE' });
    }
    try {
      if (await db('photo_purchase_orders').where({ gallery_id: req.event.id, promo_used: true }).first('id')) {
        return res.status(409).json({ error: 'This promo is not available.', code: 'PROMO_UNAVAILABLE' });
      }
      if (!(await providerConfiguration()).available.length
          && !(await invoiceCheckout.invoiceAvailableFor(req.event, sessionCustomerId(req)))) {
        return res.status(503).json({ error: 'Photo purchases are unavailable.', code: 'CHECKOUT_UNAVAILABLE' });
      }
      const result = await promoIdentity[action](req.event.id, body);
      return res.status(action === 'sendCode' ? 202 : 200).json(result);
    } catch (error) {
      if (error.code?.startsWith('CHECKOUT_PROMO_')) {
        if (error.retryAfterSeconds) res.set('Retry-After', String(error.retryAfterSeconds));
        return res.status(error.statusCode).json({ error: error.message, code: error.code, retryAfterSeconds: error.retryAfterSeconds });
      }
      logger.error('Photo promo verification failed', { type: error.name });
      return res.status(503).json({ error: 'Verification is temporarily unavailable.', code: 'CHECKOUT_PROMO_EMAIL_UNAVAILABLE' });
    }
  };
}
// A gallery hidden until its reveal sells nothing to the guests it is hidden
// from, as print sales and album products already refuse.
const checkoutGuards = [verifyGalleryAccess, denySlideshowToken, blockHiddenGallery];
router.post('/:slug/checkout/promo-verification', noStoreCache, verificationLimiter, ...checkoutGuards, verificationHandler('sendCode'));
router.post('/:slug/checkout/promo-verification/confirm', noStoreCache, verificationLimiter, ...checkoutGuards, verificationHandler('confirmCode'));

router.post('/:slug/checkout', noStoreCache, checkoutLimiter, ...checkoutGuards, async (req, res) => {
  try {
    // A preview session is an editing tool, never a buyer's payment flow.
    if (req.isAdminPreview) return res.status(403).json({ error: 'Purchases are unavailable in preview mode' });
    // Ordering on invoice commits the customer: a contact who may only view
    // the customer's galleries cannot (as print orders, requireContactAct).
    if (req.body?.provider === invoiceCheckout.PROVIDER && req.viaCustomer
        && !(await require('../../services/customerContactsService').sessionMayAct(req.galleryAccess?.session, 'galleries'))) {
      return res.status(403).json({ error: 'Your login may not order on invoice', code: 'CHECKOUT_INVOICE_CUSTOMER_REQUIRED' });
    }
    const order = await reserveCheckout(req.event, req.body, { customerId: sessionCustomerId(req) });
    if (order.payment_provider === 'snipcart') return res.json({ snipcart: snipcart.handoff(order) });
    // Bank transfer: nothing to pay yet. The status page says what happens next.
    if (order.payment_provider === invoiceCheckout.PROVIDER) {
      // A declined order is over: the cart starts a new one (new checkout key).
      if (order.status === 'cancelled') {
        return res.status(409).json({ error: 'This order has ended. Please start again.', code: 'CHECKOUT_ENDED' });
      }
      if (order.status === 'awaiting_confirmation' && order.created_now) {
        await logActivity('photo_order_requested', { orderId: order.order_id, photoCount: JSON.parse(order.checkout_quote).lines.length },
          req.event.id, { type: 'customer', id: order.customer_account_id });
      }
      return res.json({ return_url: `/photo-checkout/${order.checkout_token}` });
    }
    const session = await checkoutSession(order);
    if (session.status !== 'open') {
      await reconcileSession(order, session);
      return res.json({ return_url: `/photo-checkout/${order.checkout_token}` });
    }
    return res.json({ checkout_url: session.url });
  } catch (error) {
    if ((error.statusCode && error.code?.startsWith('CHECKOUT')) || ['PHOTOS_UNAVAILABLE', 'GALLERY_CLOSING', 'PROMO_UNAVAILABLE'].includes(error.code)) {
      return res.status(error.statusCode).json({ error: error.message, code: error.code });
    }
    // Provider errors can contain API keys or customer data. Log only their
    // classification; never forward the SDK message to the browser.
    logger.error('Photo checkout could not be created', { type: error.type || error.name });
    return res.status(503).json({ error: 'Checkout is temporarily unavailable. Please try again.', code: 'CHECKOUT_RETRY' });
  }
});

module.exports = router;
