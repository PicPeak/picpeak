'use strict';

/**
 * Statutory company / trader disclosure lines shared by PDF footers
 * (`pdfService.js`) and email signatures (`emailProcessor.js`).
 *
 * Returns plain unwrapped strings (one logical line per entry). PDF callers
 * wrap each line to the theme's footer width; email callers join them with
 * newlines / `<br />`.
 */

const { t } = require('../services/pdf-i18n');
const { cityLine, isUnitedKingdom } = require('./postalAddress');

function clean(v) {
  return typeof v === 'string' ? v.trim() : '';
}

/**
 * Build statutory disclosure lines for a business profile / PDF issuer object.
 * Accepts either camelCase (`countryCode`, `legalForm`, `companyNumber`, ...)
 * or snake_case (`country_code`, `legal_form`, `company_number`, ...) fields.
 */
function rawLegalDisclosureLines(issuer, locale = 'en') {
  if (!issuer) return [];
  const countryCode = issuer.countryCode ?? issuer.country_code;
  if (!isUnitedKingdom(countryCode)) return [];

  const companyName = clean(issuer.companyName ?? issuer.company_name);
  const companyNumber = clean(issuer.companyNumber ?? issuer.company_number);
  const legalForm = issuer.legalForm ?? issuer.legal_form;
  const registeredName = clean(issuer.registeredName ?? issuer.registered_name);
  const jurisdiction = issuer.jurisdiction;
  const registeredOffice = clean(issuer.registeredOffice ?? issuer.registered_office);
  const proprietorName = clean(issuer.proprietorName ?? issuer.proprietor_name);
  const addressLine1 = clean(issuer.addressLine1 ?? issuer.address_line1);
  const addressLine2 = clean(issuer.addressLine2 ?? issuer.address_line2);
  const postalCode = issuer.postalCode ?? issuer.postal_code;
  const city = issuer.city;
  const state = issuer.state;

  const form = legalForm || (companyNumber ? 'ltd' : null);
  if (form === 'ltd' || form === 'llp') {
    const first = [
      registeredName && registeredName !== companyName ? registeredName : null,
      jurisdiction ? t(locale, 'disclosure_registered_in', { place: t(locale, `jurisdiction_${jurisdiction}`) }) : null,
      companyNumber ? t(locale, 'disclosure_company_number', { number: companyNumber }) : null,
    ].filter(Boolean);
    // The registered office is required (SI 2015/17 reg 25). The field says
    // "if different from the address above", so left blank it is the
    // letterhead address.
    const office = registeredOffice.replace(/\s*\n\s*/g, ', ')
      || [addressLine1, addressLine2, cityLine({ postalCode, city, state, countryCode })].filter(Boolean).join(', ');
    const lines = [];
    if (first.length) lines.push(first.join(' · '));
    if (office) lines.push(t(locale, 'disclosure_registered_office', { address: office }));
    return lines;
  }
  if ((form === 'sole_trader' || form === 'partnership') && proprietorName) {
    return [t(locale, form === 'partnership' ? 'disclosure_partners' : 'disclosure_proprietor', { name: proprietorName })];
  }
  return [];
}

/**
 * Expand `{{company_disclosures}}` in an email signature's free-text `extra`
 * field using `disclosureLines`. Collapses leftover blank lines when the
 * placeholder expands to empty (e.g. a business outside the UK).
 */
function expandSignatureDisclosures(extra, disclosureLines) {
  if (!extra) return '';
  if (!extra.includes('{{company_disclosures}}')) return extra;
  const replacement = Array.isArray(disclosureLines) ? disclosureLines.filter(Boolean).join('\n') : '';
  return extra
    .replace(/\{\{company_disclosures\}\}/g, replacement)
    .replace(/\r\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

module.exports = {
  rawLegalDisclosureLines,
  expandSignatureDisclosures,
};
