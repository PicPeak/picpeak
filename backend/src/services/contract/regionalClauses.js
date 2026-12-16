'use strict';

/**
 * System clauses written for one legal system.
 *
 * The seeded closing provisions name Swiss or German law, and the
 * data-protection clause cites the GDPR and the Swiss FADP: none of them
 * belongs in a contract from a business in the United States or the United
 * Kingdom, and the US and UK clauses belong in no one else's. The standard
 * contract keeps the European clauses — it is shared by every install and
 * built before a country is set — and a new contract made from it, or from
 * the system blocks directly, is fitted to the business's legal system:
 *
 *   - United States: the US closing provisions take the place of the first
 *     European closing clause.
 *   - United Kingdom (issue 2439): UK closing provisions, UK data protection
 *     and a deposit/cancellation clause take the places of the European
 *     closing, data-protection and tiered-cancellation clauses; the moral
 *     rights assertion and the portfolio consent follow the image-rights
 *     clauses; and a consumer's contract adds the 14-day cancellation notice
 *     after the deposit clause (utils/customerKind).
 *
 * A template an admin built is taken as they built it.
 */

const { db } = require('../../database/db');
const { isUnitedStates, isUnitedKingdom, isIreland } = require('../../utils/postalAddress');
const { isBusinessCustomer } = require('../../utils/customerKind');
const content = require('./content');

const US_CLOSING = 'closing_jurisdiction_us';
const EUROPEAN_ONLY = new Set(['closing_jurisdiction_ch', 'closing_jurisdiction_de', 'dsgvo_data_protection']);

// Regional 6-clause specs (GB and IE share the exact same slot structure).
const REGIONAL_SPECS = {
  GB: {
    closing: 'closing_jurisdiction_gb',
    dataProtection: 'data_protection_uk',
    deposit: 'deposit_cancellation_gb',
    moralRights: 'moral_rights_gb',
    portfolio: 'portfolio_consent_gb',
    consumerCancellation: 'consumer_cancellation_gb',
  },
  IE: {
    closing: 'closing_jurisdiction_ie',
    dataProtection: 'data_protection_ie',
    deposit: 'deposit_cancellation_ie',
    moralRights: 'moral_rights_ie',
    portfolio: 'portfolio_consent_ie',
    consumerCancellation: 'consumer_cancellation_ie',
  },
};

function specFor(countryCode) {
  if (isUnitedKingdom(countryCode)) return REGIONAL_SPECS.GB;
  if (isIreland(countryCode)) return REGIONAL_SPECS.IE;
  return null;
}

const slugsOf = (spec) => new Set(Object.values(spec));
const replacesOf = (spec) => ({
  cancellation_tiered: spec.deposit,
  dsgvo_data_protection: spec.dataProtection,
});

const GB_ONLY = slugsOf(REGIONAL_SPECS.GB);
const IE_ONLY = slugsOf(REGIONAL_SPECS.IE);
const CONSUMER_ONLY = new Set([REGIONAL_SPECS.GB.consumerCancellation, REGIONAL_SPECS.IE.consumerCancellation]);

/** Is this the clause only a US business's contracts carry? */
function isUsOnlyClause(slug) {
  return slug === US_CLOSING;
}

/** Does this clause belong to one country's legal system only (US, UK, or IE)? */
function isRegionalOnlyClause(slug) {
  return isUsOnlyClause(slug) || GB_ONLY.has(slug) || IE_ONLY.has(slug);
}

/** Does this clause belong in a new contract from a business in `countryCode`? */
function appliesTo(slug, countryCode) {
  if (isUnitedStates(countryCode)) return !EUROPEAN_ONLY.has(slug) && !GB_ONLY.has(slug) && !IE_ONLY.has(slug);
  if (isUnitedKingdom(countryCode)) return !EUROPEAN_ONLY.has(slug) && !isUsOnlyClause(slug) && !IE_ONLY.has(slug);
  if (isIreland(countryCode)) return !EUROPEAN_ONLY.has(slug) && !isUsOnlyClause(slug) && !GB_ONLY.has(slug);
  return !isRegionalOnlyClause(slug);
}

/**
 * The consumer-only cancellation notice stays out of a contract for a known
 * business customer. Without a customer (the library list) it stays in.
 */
function fitsCustomer(slug, customer) {
  return !CONSUMER_ONLY.has(slug) || !customer || !isBusinessCustomer(customer);
}

/** The blocks of `blocks` a new contract without a template starts from. */
function systemBlocksFor(blocks, countryCode, customer = null) {
  const present = new Set(blocks.map((block) => block.slug));
  const spec = specFor(countryCode);
  const replaces = spec ? replacesOf(spec) : null;
  // A UK/IE business's replacement takes the clause's place — while it exists.
  const replaced = (slug) => Boolean(replaces)
    && Object.prototype.hasOwnProperty.call(replaces, slug) && present.has(replaces[slug]);
  return blocks.filter((block) => appliesTo(block.slug, countryCode)
    && !replaced(block.slug)
    && fitsCustomer(block.slug, customer));
}

/**
 * A template item standing for `block` in the place of `item`, or — `added` —
 * a new item next to it (no id of its own: it isn't a row of the version).
 */
function itemFor(item, block, slug, { added = false } = {}) {
  const base = { ...item };
  if (added) delete base.id;
  return {
    ...base,
    block_id: block.id,
    block_slug: slug,
    body_snapshot: content.serializeLocaleMap(content.blockBodies(block)),
    body_override: null,
  };
}

/**
 * The standard contract's items for a UK or Irish business (6-clause swap).
 * `regionalBlocks` maps a regional slug to its contract_blocks row; a clause
 * an admin retired is missing from it and simply left out.
 */
function regionalItemsFor(items, spec, regionalBlocks, customer) {
  const replaces = replacesOf(spec);
  const has = (slug) => items.some((item) => item.kind === 'block' && item.block_slug === slug);
  const out = [];
  let closingPlaced = has(spec.closing);
  const lastScope = items.reduce((at, item, i) => (item.kind === 'block' && item.section === 'scope' ? i : at), -1);
  items.forEach((item, i) => {
    const slug = item.kind === 'block' ? item.block_slug : null;
    if (slug && Object.prototype.hasOwnProperty.call(replaces, slug)) {
      const replacement = replaces[slug];
      if (regionalBlocks[replacement] && !has(replacement)) out.push(itemFor(item, regionalBlocks[replacement], replacement));
      // Without its replacement a European-only clause still goes; the
      // tiered cancellation clause stays rather than leave a gap.
      else if (!regionalBlocks[replacement] && !EUROPEAN_ONLY.has(slug)) out.push(item);
      if (replacement === spec.deposit && regionalBlocks[spec.consumerCancellation] && !has(spec.consumerCancellation)
        && fitsCustomer(spec.consumerCancellation, customer)) {
        out.push(itemFor(item, regionalBlocks[spec.consumerCancellation], spec.consumerCancellation, { added: true }));
      }
    } else if (slug && EUROPEAN_ONLY.has(slug)) {
      if (regionalBlocks[spec.closing] && !closingPlaced && item.section === 'closing') {
        out.push(itemFor(item, regionalBlocks[spec.closing], spec.closing));
        closingPlaced = true;
      }
    } else {
      out.push(item);
    }
    if (i === lastScope) {
      for (const added of [spec.moralRights, spec.portfolio]) {
        if (regionalBlocks[added] && !has(added)) out.push(itemFor(item, regionalBlocks[added], added, { added: true }));
      }
    }
  });
  // Positions run 1..n across the whole contract (templates.seedContractFromVersion).
  return out.map((item, i) => ({ ...item, position: i + 1 }));
}

/**
 * A standard-contract version's items (in order, with `block_slug`) for a
 * business in `countryCode`. A US business's lose the European clauses and
 * take `usClosingBlock`; a UK or Irish business's are fitted by
 * `regionalItemsFor`; everyone else's come back unchanged.
 */
function standardItemsFor(items, countryCode, usClosingBlock, { gbBlocks = {}, regionalBlocks = null, customer = null } = {}) {
  const spec = specFor(countryCode);
  if (spec) return regionalItemsFor(items, spec, regionalBlocks || gbBlocks, customer);
  if (!isUnitedStates(countryCode)) return items;
  let placed = items.some((item) => item.kind === 'block' && isUsOnlyClause(item.block_slug));
  const out = [];
  for (const item of items) {
    if (item.kind !== 'block' || !EUROPEAN_ONLY.has(item.block_slug)) {
      out.push(item);
    } else if (usClosingBlock && !placed && item.section === 'closing') {
      out.push(itemFor(item, usClosingBlock, US_CLOSING));
      placed = true;
    }
  }
  return out;
}

/**
 * Fit a resolved template version to the business, in place: the standard
 * template's items for its legal system, and for a UK/IE business its customer
 * (a consumer gets the cancellation notice). A template an admin built stays
 * as built. Every path that makes a contract from a version goes through
 * here, before its transaction (this reads through the global db).
 */
async function fitVersionToBusiness(version, countryCode, customer = null) {
  if (!version || !version.template_is_system) return version;
  const usClosing = await db('contract_blocks').where({ slug: US_CLOSING, is_active: true }).first();
  const spec = specFor(countryCode);
  let regionalBlocks = {};
  if (spec) {
    const rows = await db('contract_blocks').whereIn('slug', [...slugsOf(spec)]).where({ is_active: true });
    regionalBlocks = Object.fromEntries(rows.map((row) => [row.slug, row]));
  }
  version.items = standardItemsFor(version.items, countryCode, usClosing, { regionalBlocks, customer });
  return version;
}

module.exports = {
  isUsOnlyClause, isRegionalOnlyClause, appliesTo, fitsCustomer, systemBlocksFor, standardItemsFor, fitVersionToBusiness,
};
