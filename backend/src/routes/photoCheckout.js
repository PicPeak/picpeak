'use strict';

const express = require('express');
const rateLimit = require('express-rate-limit');
const { db } = require('../database/db');
const { noStoreCache } = require('../middleware/noStoreCache');
const { rateLimitKey } = require('../utils/rateLimitKey');
const { checkoutSession, reconcileSession } = require('../modules/photoSales/stripeCheckout');
const { OPEN, quoteOf, verifyCheckoutBrowser } = require('../modules/photoSales/checkoutReservation');
const { stripeClient } = require('../modules/photoSales/stripeClient');
const logger = require('../utils/logger');

const router = express.Router();
const tokenLimiter = rateLimit({ windowMs: 60000, max: 120, keyGenerator: rateLimitKey, standardHeaders: true, legacyHeaders: false });
router.use(noStoreCache, tokenLimiter);

async function findCheckout(req) {
  if (!/^[0-9a-f]{48}$/.test(req.params.token || '')) return null;
  const order = await db('photo_purchase_orders').where({ checkout_token: req.params.token }).first();
  return verifyCheckoutBrowser(order, req.get('X-Photo-Checkout-Key')) ? order : null;
}

// The provider receives the return URL, so its token alone grants nothing.
// The browser proof stays in session storage and never travels to Stripe.
router.get('/:token', async (req, res) => {
  try {
    const order = await findCheckout(req);
    if (!order) return res.status(404).json({ error: 'Checkout not found' });
    const quote = quoteOf(order);
    // Bank transfer: the buyer pays the invoice the photographer sends.
    const invoice = order.invoice_id
      ? await require('../modules/photoSales/invoiceCheckout').liveInvoice(db, order.invoice_id)
      : null;
    // An invoice not sent yet may still change: only its state is shown.
    const issued = invoice && !['scheduled', 'pending_delivery', 'draft'].includes(invoice.status);
    return res.json({
      status: order.status,
      payment_provider: order.payment_provider,
      // The photos of a bank-transfer order: the cart drops them once ordered.
      ...(order.payment_provider === 'invoice' ? { ordered_photo_ids: quote.lines.map((line) => line.photoId) } : {}),
      ...(invoice && !issued ? { invoice: { status: invoice.status } } : {}),
      ...(issued ? { invoice: {
        number: invoice.invoice_number, total_cents: Number(invoice.total_amount_minor),
        // What is still to pay after partial transfers, and whether the
        // invoice was cancelled (the buyer must not pay that one).
        outstanding_cents: Math.max(0, Number(invoice.total_amount_minor) - Number(invoice.paid_amount_minor || 0)),
        status: invoice.status,
        currency: invoice.currency, due_date: invoice.due_date || null,
      } } : {}),
      gallery_url: `/gallery/${encodeURIComponent(quote.gallerySlug)}`,
      gallery_slug: quote.gallerySlug,
      purchased_photo_ids: order.status === 'completed' ? quote.lines.map((line) => line.photoId) : [],
      download_url: order.status === 'completed' ? `/purchased-downloads/${order.access_token}` : null,
    });
  } catch {
    return res.status(500).json({ error: 'Checkout status is temporarily unavailable' });
  }
});

// Returning through cancel_url is only navigation. Release a promo after
// Stripe confirms expiration, since another tab could still pay otherwise.
router.post('/:token/cancel', async (req, res) => {
  try {
    const order = await findCheckout(req);
    if (!order) return res.status(404).json({ error: 'Checkout not found' });
    if (OPEN.includes(order.status) && order.payment_provider !== 'stripe') return res.status(409).json({ error: 'Snipcart cannot confirm cancellation of an unpaid cart. Its reservation will expire automatically.' });
    if (OPEN.includes(order.status)) {
      const client = await stripeClient();
      let session = await checkoutSession(order, client);
      if (session.status === 'open') {
        try { session = await client.checkout.sessions.expire(session.id); }
        catch { session = await client.checkout.sessions.retrieve(session.id, { expand: ['payment_intent.latest_charge'] }); }
      }
      await reconcileSession(order, session, { client });
    }
    return res.json({ ok: true });
  } catch (error) {
    logger.warn('Stripe checkout cancellation could not be confirmed', { type: error.type || error.name });
    return res.status(503).json({ error: 'Cancellation could not be confirmed. Please try again.' });
  }
});

module.exports = router;
