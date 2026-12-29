/**
 * Photo orders paid by card (Stripe, Snipcart). They have no invoice and no
 * recorded VAT, so the tax report lists them apart from its totals and the
 * statistics count them as their own source, gross.
 *
 * Only `completed` orders: a refunded, charged back or cancelled one leaves
 * the figures of the month it was bought in.
 */

const { db } = require('../database/db');
const { ensureInt } = require('../utils/numericHelpers');
const { toTimestamp } = require('../utils/dateNormalize');
const { getInstanceTimeZone, dateInZone, addDaysToDate } = require('../utils/galleryExpiry');

// An order billed by a PicPeak invoice instead counts through that invoice.
const CARD_PROVIDERS = ['stripe', 'snipcart'];

const paidCardOrders = () => db('photo_purchase_orders')
  .where('status', 'completed').whereIn('payment_provider', CARD_PROVIDERS)
  // A free order (promo code, free photos) is no sale.
  .where('total_cents', '>', 0);

/** Orders bought on [from, to] in the instance's zone: { day, amountMinor }. */
async function listCardPhotoSales({ from, to, currency }) {
  const zone = await getInstanceTimeZone();
  const rows = await paidCardOrders()
    // ISO text. A day of margin on both sides; the instance's day decides.
    .where('purchased_at', '>=', addDaysToDate(from, -1))
    .where('purchased_at', '<', addDaysToDate(to, 2))
    .select('purchased_at', 'currency', 'total_cents');
  return rows
    .filter((r) => String(r.currency || '').toUpperCase() === currency)
    .map((r) => {
      const at = toTimestamp(r.purchased_at);
      return { day: Number.isFinite(at) ? dateInZone(new Date(at), zone) : '', amountMinor: ensureInt(r.total_cents) };
    })
    .filter((o) => o.day >= from && o.day <= to);
}

const cardSaleCurrencies = () => paidCardOrders().distinct('currency');

module.exports = { listCardPhotoSales, cardSaleCurrencies };
