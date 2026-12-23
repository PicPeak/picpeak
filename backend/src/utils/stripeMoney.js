'use strict';

/**
 * Shared Stripe currency conversion and minimum-charge rules.
 *
 * The application keeps all monetary amounts in hundredths (minor units),
 * including zero-decimal currencies like JPY. Stripe expects whole units for
 * zero-decimal currencies and whole units encoded as two-decimal integers for
 * ISK/UGX.
 */

const STRIPE_MINIMUM_MINOR = {
  AED: 200, AUD: 50, CAD: 50, CHF: 50, CZK: 1500, DKK: 250, EUR: 50, GBP: 30, HKD: 400, HUF: 17500, INR: 50,
  JPY: 5000, KRW: 5000, MXN: 1000, MYR: 200, NOK: 300, NZD: 50, PLN: 200, RON: 200, SEK: 300, SGD: 50,
  THB: 1000, USD: 50,
};

// Currencies Stripe counts in whole units.
const STRIPE_ZERO_DECIMAL = new Set([
  'BIF', 'CLP', 'DJF', 'GNF', 'JPY', 'KMF', 'KRW', 'MGA', 'PYG', 'RWF', 'VND', 'VUV', 'XAF', 'XOF', 'XPF',
]);

// Whole units too, but Stripe still takes them with two decimals for
// backwards compatibility (Stripe's special cases).
const STRIPE_WHOLE_TWO_DECIMAL = new Set(['ISK', 'UGX']);

const upper = (currency) => String(currency || '').toUpperCase();
const stripeMinimumMinor = (currency) => STRIPE_MINIMUM_MINOR[upper(currency)] || 0;
const isZeroDecimal = (currency) => STRIPE_ZERO_DECIMAL.has(upper(currency));
const requiresWholeUnits = (currency) => isZeroDecimal(currency) || STRIPE_WHOLE_TWO_DECIMAL.has(upper(currency));
const toStripeAmount = (minor, currency) => (isZeroDecimal(currency) ? Math.round(Number(minor) / 100) : Number(minor));
const fromStripeAmount = (amount, currency) => (isZeroDecimal(currency) ? Number(amount) * 100 : Number(amount));

/**
 * Validate whether an app minor-unit amount can be charged via Stripe in the
 * given currency without rounding or violating published minimums.
 */
function validateStripeChargeAmount(minor, currency) {
  const value = Number(minor);
  if (!Number.isSafeInteger(value) || value <= 0) {
    return { ok: false, reason: 'NON_POSITIVE', minimumMinor: stripeMinimumMinor(currency) };
  }
  const minimumMinor = stripeMinimumMinor(currency);
  if (minimumMinor > 0 && value < minimumMinor) {
    return { ok: false, reason: 'BELOW_MINIMUM', minimumMinor };
  }
  if (requiresWholeUnits(currency) && value % 100 !== 0) {
    return { ok: false, reason: 'NON_WHOLE_UNIT', minimumMinor };
  }
  return { ok: true, stripeAmount: toStripeAmount(value, currency) };
}

module.exports = {
  STRIPE_MINIMUM_MINOR,
  STRIPE_ZERO_DECIMAL,
  STRIPE_WHOLE_TWO_DECIMAL,
  stripeMinimumMinor,
  isZeroDecimal,
  requiresWholeUnits,
  toStripeAmount,
  fromStripeAmount,
  validateStripeChargeAmount,
};
