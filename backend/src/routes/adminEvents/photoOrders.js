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

      const orders = await db('photo_purchase_orders as ppo')
        .leftJoin('customer_accounts as ca', 'ca.id', 'ppo.customer_account_id')
        .where({ 'ppo.gallery_id': event.id })
        .modify((q) => { if (req.query.include_abandoned !== 'true') q.whereNotIn('ppo.status', ['expired', 'cancelled', 'failed']); })
        .orderBy('ppo.purchased_at', 'desc')
        .select(
          'ppo.*',
          'ca.display_name as ca_display_name',
          'ca.first_name as ca_first_name',
          'ca.last_name as ca_last_name',
          'ca.email as customer_email'
        );

      const summaries = [];
      for (const order of orders) {
        const rows = await db('photo_purchases')
          .where({ order_id: order.order_id })
          .select('*');
        const fullName = [order.ca_first_name, order.ca_last_name].filter(Boolean).join(' ').trim();
        const customerName = order.ca_display_name || fullName || null;
        summaries.push(summarisePurchaseOrder({ ...order, customer_name: customerName }, rows, event));
      }

      res.json({
        orders: summaries,
        // Presence only; this does not claim that credentials or webhook
        // delivery have been verified with the provider.
        store: { ...await configuration(), stripe: await stripeConfiguration() },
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
};
