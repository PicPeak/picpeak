/**
 * Photo sales — per-gallery purchase orders (admin).
 *
 * Follows the adminEvents sub-router shape (see ./index.js for the
 * registration-order contract). Read-only overview + manual resend of the
 * purchase access email.
 */

const { db, logActivity } = require('../../database/db');
const { adminAuth } = require('../../middleware/auth');
const { requirePermission } = require('../../middleware/permissions');
const { errorResponse } = require('../../utils/routeHelpers');
const { requireEventOwner, scopeEventsListQuery } = require('../../middleware/ownership');
const { buildPurchasedDownloadUrl, pauseAdjustedExpiry } = require('../../modules/photoSales/purchaseAccess');
const { summarisePurchaseOrder } = require('../../modules/photoSales/adminOrders');
const { purchaseEmailVariables } = require('../../modules/photoSales/fulfilment');
const { queueEmail, getSupportEmail } = require('../../services/emailProcessor');
const { getFrontendBaseUrl } = require('../../utils/frontendUrl');
const { stripeConfiguration } = require('../../modules/photoSales/stripeClient');
const { configuration } = require('../../modules/photoSales/providers');
const invoiceCheckout = require('../../modules/photoSales/invoiceCheckout');

/** A refusal the photographer can act on is answered as such, not as a 500. */
function actionFailure(res, error, publicMessage) {
  if (error?.isOperational && error.statusCode >= 400 && error.statusCode < 500) {
    return res.status(error.statusCode).json({ error: error.message, code: error.code });
  }
  return errorResponse(res, error, 500, publicMessage);
}

async function loadOwnedEvent(req) {
  // Defence in depth — requireEventOwner already ran on write routes.
  return scopeEventsListQuery(db('events').where('id', req.params.id), req.admin).first();
}

module.exports = (router) => {
  // Read with the event details' visibility (GET /:id), so a role that sees
  // every event reads the orders of one it does not own; resending stays
  // with the owner.
  router.get('/:id/photo-orders', adminAuth, requirePermission('events.view'), async (req, res) => {
    try {
      const event = await loadOwnedEvent(req);
      if (!event) return res.status(404).json({ error: 'Event not found' });

      const orders = await db('photo_purchase_orders')
        .where({ gallery_id: event.id })
        .modify((q) => { if (req.query.include_abandoned !== 'true') q.whereNotIn('status', ['expired', 'cancelled', 'failed']); })
        .orderBy('purchased_at', 'desc');

      const invoices = await invoiceCheckout.invoicesFor(orders);
      const customerIds = [...new Set(orders.map((o) => o.customer_account_id).filter(Boolean))];
      const customers = customerIds.length
        ? new Map((await db('customer_accounts').whereIn('id', customerIds).select('id', 'display_name', 'first_name', 'last_name', 'company_name'))
          .map((c) => [Number(c.id), c]))
        : new Map();
      const summaries = [];
      for (const order of orders) {
        const rows = await db('photo_purchases')
          .where({ order_id: order.order_id })
          .select('*');
        const summary = summarisePurchaseOrder(order, rows, event);
        if (order.payment_provider === invoiceCheckout.PROVIDER) {
          const invoice = invoices.get(Number(order.invoice_id));
          const customer = customers.get(Number(order.customer_account_id));
          Object.assign(summary, {
            // Ordered, not yet delivered: the photo count of the quote.
            photo_count: summary.photo_count || JSON.parse(order.checkout_quote).lines.length,
            invoice: invoice ? { id: Number(invoice.id), number: invoice.invoice_number, status: invoice.status } : null,
            customer: customer ? {
              id: Number(customer.id),
              name: customer.display_name || [customer.first_name, customer.last_name].filter(Boolean).join(' ') || customer.company_name || null,
            } : null,
          });
        }
        summaries.push(summary);
      }

      res.json({
        orders: summaries,
        // Presence only; this does not claim that credentials or webhook
        // delivery have been verified with the provider.
        store: { ...await configuration(), stripe: await stripeConfiguration(),
          invoice: { enabled: (await invoiceCheckout.invoiceSettings()).ready } },
      });
    } catch (error) {
      errorResponse(res, error, 500, 'Failed to load photo orders');
    }
  });

  // The buyer's purchase link, for the owner only: neither a role that may
  // read every event's orders nor an assigned admin gets a buyer's download
  // link (credentials on a gallery are owner-only, see requireEventOwner).
  router.post('/:id/photo-orders/:orderId/access-link', adminAuth, requirePermission('events.edit'), requireEventOwner, async (req, res) => {
    try {
      const event = await loadOwnedEvent(req);
      if (!event) return res.status(404).json({ error: 'Event not found' });

      const order = await db('photo_purchase_orders')
        .where({ gallery_id: event.id, order_id: String(req.params.orderId), status: 'completed' })
        .first('access_token');
      if (!order) return res.status(404).json({ error: 'Order not found' });

      res.json({
        access_link: buildPurchasedDownloadUrl({ baseUrl: await getFrontendBaseUrl(), accessToken: order.access_token }),
      });
    } catch (error) {
      errorResponse(res, error, 500, 'Failed to load the purchase link');
    }
  });

  // Manual resend of the purchase access email (admin requirement: the
  // buyer lost the mail and asks for the link again). Owner-only like the
  // link itself: the email carries it.
  router.post('/:id/photo-orders/:orderId/resend-email', adminAuth, requirePermission('events.edit'), requireEventOwner, async (req, res) => {
    try {
      const event = await loadOwnedEvent(req);
      if (!event) return res.status(404).json({ error: 'Event not found' });

      const order = await db('photo_purchase_orders')
        .where({ gallery_id: event.id, order_id: String(req.params.orderId), status: 'completed' })
        .first();
      if (!order) return res.status(404).json({ error: 'Order not found' });

      const photoCount = Number(
        (await db('photo_purchases').where({ order_id: order.order_id }).count('* as c').first())?.c || 0
      );

      const accessLink = buildPurchasedDownloadUrl({
        baseUrl: await getFrontendBaseUrl(),
        accessToken: order.access_token,
      });
      const variables = purchaseEmailVariables({
        order,
        galleryName: event.event_name || event.slug,
        accessLink,
        expiresAt: pauseAdjustedExpiry(order, event),
        photoCount,
        paused: event.temporarily_disabled
          ? { supportEmail: await getSupportEmail(), expiryDate: event.expires_at } : null,
      });
      await queueEmail(event.id, order.buyer_email, event.temporarily_disabled ? 'photo_purchase_paused' : 'photo_purchase_access', variables);
      await db('photo_purchase_orders')
        .where({ id: order.id })
        .update({ email_sent: true, updated_at: new Date().toISOString() });
      await logActivity('photo_purchase_email_resent', {
        order_id: order.order_id,
        buyer_email: order.buyer_email,
      }, event.id, { type: 'admin', id: req.admin.id, name: req.admin.username });

      res.json({ ok: true });
    } catch (error) {
      errorResponse(res, error, 500, 'Failed to resend purchase email');
    }
  });

  // Bank transfer (invoiceCheckout.js). Confirming creates and sends a native
  // invoice, so it also takes bills.manage; the gallery's owner decides, as
  // for the purchase link.
  router.post('/:id/photo-orders/:orderId/confirm', adminAuth, requirePermission(['events.edit', 'bills.manage'], { requireAll: true }), requireEventOwner, async (req, res) => {
    try {
      const event = await loadOwnedEvent(req);
      if (!event) return res.status(404).json({ error: 'Event not found' });
      const order = await invoiceCheckout.confirmOrder(event.id, req.params.orderId, req.admin);
      // completed: a fully discounted order released without an invoice.
      res.json({ ok: true, status: order.status, gbp_rate_pending: order.gbp_rate_pending === true });
    } catch (error) {
      actionFailure(res, error, 'Failed to confirm the order');
    }
  });

  router.post('/:id/photo-orders/:orderId/decline', adminAuth, requirePermission('events.edit'), requireEventOwner, async (req, res) => {
    try {
      const event = await loadOwnedEvent(req);
      if (!event) return res.status(404).json({ error: 'Event not found' });
      const order = await invoiceCheckout.declineOrder(event.id, req.params.orderId, req.admin);
      res.json({ ok: true, status: order.status });
    } catch (error) {
      actionFailure(res, error, 'Failed to decline the order');
    }
  });

  // Release a paid order whose photos could not be released when its
  // invoice was paid (the gallery was closed then, say).
  router.post('/:id/photo-orders/:orderId/release', adminAuth, requirePermission('events.edit'), requireEventOwner, async (req, res) => {
    try {
      const event = await loadOwnedEvent(req);
      if (!event) return res.status(404).json({ error: 'Event not found' });
      const order = await invoiceCheckout.retryRelease(event.id, req.params.orderId, req.admin);
      res.json({ ok: true, status: order.status });
    } catch (error) {
      actionFailure(res, error, 'Failed to release the photos');
    }
  });
};
