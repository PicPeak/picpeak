'use strict';
const V = require('../albumProducts/validation');
const G = require('../albumProducts/library');
const { defineProfile } = require('./manufacturingProfiles');
const { AppError, ConflictError } = require('../../utils/errors');
const { isTruthyFlag } = require('../../utils/lineItemTotals');
const parse = value => typeof value === 'string' ? JSON.parse(value) : value;
const defaults = () => ({ profiles: [], countries: [], policy: '', shippingPresetId: null, manualLabs: [] });
const MAX_MANUAL_LABS = 50;

function validateManualLabs(input, previous) {
  const raw = input.manualLabs === undefined ? (previous.manualLabs ?? []) : input.manualLabs;
  if (!Array.isArray(raw) || raw.length > MAX_MANUAL_LABS) {
    throw new AppError(`Use at most ${MAX_MANUAL_LABS} manual print labs`, 400);
  }
  const seen = new Set();
  return raw.map((entry) => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry) ||
        Object.keys(entry).some((k) => !['id', 'name', 'instructions', 'active'].includes(k))) {
      throw new AppError('Invalid manual print lab entry', 400);
    }
    const id = V.uuid(entry.id);
    if (seen.has(id)) throw new AppError('Manual print lab identifiers must be unique', 400);
    seen.add(id);
    const name = V.text(entry.name ?? '', 120, true);
    const rawInstructions = entry.instructions ?? '';
    if (typeof rawInstructions !== 'string' || rawInstructions.length > 2000) {
      throw new AppError('Manual lab instructions support at most 2000 characters', 400);
    }
    const instructions = rawInstructions.replace(/\r\n?/g, '\n').split('\n').map((line) => V.text(line, 2000)).join('\n').trim();
    if (typeof entry.active !== 'boolean') {
      throw new AppError('Manual print lab active state must be a boolean', 400);
    }
    return { id, name, instructions, active: entry.active };
  });
}

async function catalogue(tx) {
  const row = await tx('album_product_catalogue').where({ id: 1 }).first();
  return { products: parse(row?.products || '[]'), library: parse(row?.library || '[]'), types: parse(row?.types || '[]') };
}
async function settings(tx) {
  const row = await tx('print_sales_settings').where({ id: 1 }).first();
  return { revision: row?.revision || 0, ...defaults(), ...(row ? parse(row.configuration) : {}) };
}
async function priceItem(tx, id, productId = null) {
  const query = tx('quote_line_item_presets').where({ id });
  if (tx.isTransaction) query.forUpdate();
  const p = await query.first();
  // One message per reason, naming the item and what to change on it.
  const refuse = message => { throw new AppError(message, 400); };
  if (!p) refuse('Choose a CRM price item');
  const item = `The CRM catalogue item "${p.name}"`;
  if (!isTruthyFlag(p.is_active)) refuse(`${item} is archived; restore it or choose an active one`);
  if (p.price_mode !== 'fixed') refuse(`${item} must have a fixed price, not an hourly or daily rate`);
  if (productId && p.product_id !== productId)
    refuse(`${item} is not linked to the catalogue product of this print variant; choose that product on the item`);
  if (!productId && p.product_id != null)
    refuse(`${item} is linked to a configurable product; a delivery price needs an item without one`);
  if (!Number.isSafeInteger(Number(p.unit_price_minor)) || Number(p.unit_price_minor) < 0)
    refuse(`${item} needs a unit price of zero or more`);
  if (!p.vat_code) refuse(`Choose an output VAT code on the CRM catalogue item "${p.name}" (Quotes → Catalogue & templates)`);
  const vat = await tx('vat_codes').where({ code: p.vat_code, direction: 'output' }).first();
  if (!vat || !isTruthyFlag(vat.active))
    refuse(`The output VAT code "${p.vat_code}" on the CRM catalogue item "${p.name}" is inactive or no longer exists; choose an active one`);
  return { ...p, vatRate: Number(vat.rate) };
}
/** One revision for the complete configuration; commercial prices remain CRM-owned. */
async function save(db, input) {
  if (!input || !Array.isArray(input.profiles) || input.profiles.length > 100)
    throw new AppError('Choose profiles and delivery countries', 400);
  V.revision(input.revision);
  // Policies are plain text paragraphs, like supplier instructions, not a single-line label.
  if (typeof input.policy !== 'string' || input.policy.length > 5000) throw new AppError('Invalid text', 400);
  const policy = input.policy.replace(/\r\n?/g, '\n').split('\n').map(line => V.text(line, 5000)).join('\n').trim();
  if (!policy) throw new AppError('A buyer policy is required', 400);
  return db.transaction(async tx => {
    await tx('album_product_catalogue').where({ id: 1 }).forUpdate().first();
    // An older portable backup has no singleton row for this new feature.
    await tx('print_sales_settings').insert({ id: 1, revision: 0, configuration: JSON.stringify(defaults()),
      updated_at: new Date().toISOString() }).onConflict('id').ignore();
    const current = await tx('print_sales_settings').where({ id: 1 }).forUpdate().first();
    if (current.revision !== input.revision) throw new ConflictError('Print settings changed; reload before saving');
    const previous = parse(current.configuration), cat = await catalogue(tx), seen = new Set(), variants = new Set();
    const manualLabs = validateManualLabs(input, previous);
    const manualLabsById = new Map(manualLabs.map((lab) => [lab.id, lab]));
    const profiles = [], prices = [], deliveries = [];
    for (const entry of input.profiles) {
      if (!entry?.definition || !Number.isSafeInteger(entry.cataloguePresetId)) throw new AppError('Choose a CRM price item', 400);
      const prior = previous.profiles.find(p => p.definition.id === entry.definition.id);
      const normalizeForHash = (def) => {
        const copy = { ...def, revision: 0 };
        if (copy.manualLabId === null || copy.manualLabId === undefined || copy.manualLabId === '') {
          delete copy.manualLabId;
        }
        return copy;
      };
      const definition = { ...entry.definition, revision: prior ? prior.definition.revision : 1 };
      if (prior && V.hash(normalizeForHash(prior.definition)) !== V.hash(normalizeForHash(definition))) definition.revision++;
      // A withdrawn stale profile can be retained without re-validating its old product.
      const withdrawn = prior && definition.enabled === false &&
        V.hash(normalizeForHash({ ...prior.definition, enabled: false })) === V.hash(normalizeForHash({ ...definition, enabled: false }));
      const snapshot = withdrawn ? null : defineProfile(cat, definition);
      if (!withdrawn && snapshot.manualLabId) {
        const lab = manualLabsById.get(snapshot.manualLabId);
        if (!lab) throw new AppError('Referenced manual print lab does not exist', 400);
        if (definition.enabled && !lab.active) throw new AppError('Cannot enable a print variant referencing an inactive manual print lab', 400);
      }
      if (seen.has(definition.id)) throw new AppError('Duplicate manufacturing profile', 400);
      seen.add(definition.id);
      if (definition.enabled) {
        const key = V.hash({ product: snapshot.selection.product.id, values: G.valuesOf(snapshot.selection) });
        if (variants.has(key)) throw new AppError('Two profiles enable the same product choices', 400);
        variants.add(key);
        prices.push(await priceItem(tx, entry.cataloguePresetId, definition.selection.productId));
      }
      profiles.push({ definition, cataloguePresetId: entry.cataloguePresetId });
    }
    const delivery = require('./delivery').configuration(input, previous);
    for (const id of new Set([delivery.shippingPresetId, ...delivery.shippingZones.map(z => z.cataloguePresetId)].filter(id => id !== null)))
      deliveries.push(await priceItem(tx, id));
    // A quotation prices delivery with the prints, on one invoice with one VAT code.
    if (deliveries.some(d => prices.some(p => p.currency !== d.currency || p.vat_code !== d.vat_code)))
      throw new AppError('Delivery prices must use the same currency and output VAT code as the enabled print variants', 400);
    const configuration = { profiles, policy, ...delivery, manualLabs };
    await tx('print_sales_settings').where({ id: 1, revision: input.revision }).update({
      revision: input.revision + 1, configuration: JSON.stringify(configuration), updated_at: new Date().toISOString(),
    });
    return { revision: input.revision + 1, ...configuration };
  });
}
module.exports = { catalogue, settings, priceItem, save, parse };
