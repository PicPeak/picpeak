'use strict';
/**
 * Issue 2760 — the output VAT code of a CRM catalogue service, and the print
 * variant price check that needs it.
 *
 *   - a service created and updated with `vatCode` keeps it (and can clear it);
 *   - a verified print variant takes a valid fixed-price item;
 *   - each reason an item does not fit gives its own message, naming the item
 *     and what to change on it, instead of one combined sentence.
 */
const crypto = require('crypto');
const request = require('supertest');
const {
  bootCrmDb, seedMinimal, assignAdminRole, mintAdminToken, buildRouteApp,
} = require('./helpers/crmDb');

jest.setTimeout(120000);

let db;
let cleanup;
let token;
let quoteApp;
let P;
let vat;
const productId = crypto.randomUUID();
const auth = { get Authorization() { return `Bearer ${token}`; } };

beforeAll(async () => {
  ({ db, cleanup } = await bootCrmDb());
  const { adminId } = await seedMinimal(db);
  await assignAdminRole(db, adminId, 'super_admin');
  token = mintAdminToken(adminId);
  for (const key of ['quotes', 'bills']) {
    await db('feature_flags').insert({ key, value: true }).onConflict('key').merge({ value: true });
  }
  require('../../src/middleware/requireFeatureFlag').invalidateFeatureFlagCache();
  quoteApp = buildRouteApp('/api/admin/quotes', require('../../src/routes/adminQuotes'));
  P = require('../../src/services/printSales/profiles');
  vat = await db('vat_codes').where({ direction: 'output', active: true }).first();
});

afterAll(async () => { if (cleanup) await cleanup(); });

async function createPreset(body) {
  const res = await request(quoteApp).post('/api/admin/quotes/presets/line-items').set(auth).send(body);
  if (res.status !== 201) throw new Error(`preset create failed: ${res.status} ${JSON.stringify(res.body)}`);
  return res.body.preset;
}

// The product link is written directly: the route checks it against a real
// catalogue product, which these price checks do not need.
async function printItem({ productId: linked = productId, ...over } = {}) {
  const item = await createPreset({
    name: 'Print 10x15', currency: 'EUR', priceMode: 'fixed', unitPriceMinor: 450, vatCode: vat.code, ...over,
  });
  await db('quote_line_item_presets').where({ id: item.id }).update({ product_id: linked });
  return item;
}

describe('catalogue service output VAT code', () => {
  test('is kept on create, changed and cleared on update, and listed', async () => {
    const other = await db('vat_codes').where({ direction: 'output', active: true }).whereNot({ code: vat.code }).first();
    const created = await createPreset({ name: 'Service with VAT', unitPriceMinor: 1000, vatCode: vat.code });
    expect(created.vatCode).toBe(vat.code);

    const changed = await request(quoteApp).put(`/api/admin/quotes/presets/line-items/${created.id}`).set(auth)
      .send({ vatCode: other.code });
    expect(changed.status).toBe(200);
    expect(changed.body.preset.vatCode).toBe(other.code);

    const list = await request(quoteApp).get('/api/admin/quotes/presets/line-items').set(auth);
    expect(list.body.presets.find((p) => p.id === created.id).vatCode).toBe(other.code);

    const cleared = await request(quoteApp).put(`/api/admin/quotes/presets/line-items/${created.id}`).set(auth)
      .send({ vatCode: null });
    expect(cleared.status).toBe(200);
    expect(cleared.body.preset.vatCode).toBeNull();
  });
});

describe('print variant price item', () => {
  test('a fixed-price item of the product with an output VAT code passes', async () => {
    const item = await printItem();
    const priced = await P.priceItem(db, item.id, productId);
    expect(priced.vat_code).toBe(vat.code);
    expect(priced.vatRate).toBe(Number(vat.rate));
  });

  test('an item without an output VAT code says to choose one on the catalogue item', async () => {
    const item = await printItem({ name: 'Print without VAT', vatCode: null });
    await expect(P.priceItem(db, item.id, productId)).rejects.toThrow(
      'Choose an output VAT code on the CRM catalogue item "Print without VAT" (Quotes → Catalogue & templates)',
    );
  });

  test('an archived or missing item', async () => {
    const item = await printItem({ name: 'Old print' });
    await db('quote_line_item_presets').where({ id: item.id }).update({ is_active: false });
    await expect(P.priceItem(db, item.id, productId)).rejects.toThrow(
      'The CRM catalogue item "Old print" is archived; restore it or choose an active one',
    );
    // No item chosen in the picker (it sends 0), or one deleted since.
    await expect(P.priceItem(db, 0, productId)).rejects.toThrow('Choose a CRM price item');
    await expect(P.priceItem(db, 999999, productId)).rejects.toThrow('Choose a CRM price item');
  });

  test('an item priced by the hour', async () => {
    const item = await printItem({ name: 'Hourly', priceMode: 'hour', productId: null });
    await expect(P.priceItem(db, item.id, productId)).rejects.toThrow(
      'The CRM catalogue item "Hourly" must have a fixed price',
    );
  });

  test('an item of another product, or of none', async () => {
    const other = await printItem({ name: 'Album item', productId: crypto.randomUUID() });
    await expect(P.priceItem(db, other.id, productId)).rejects.toThrow(
      'The CRM catalogue item "Album item" is not linked to the catalogue product of this print variant',
    );
    const plain = await printItem({ name: 'Plain item', productId: null });
    await expect(P.priceItem(db, plain.id, productId)).rejects.toThrow('is not linked to the catalogue product');
  });

  test('a delivery price linked to a product', async () => {
    const item = await printItem({ name: 'Product delivery' });
    await expect(P.priceItem(db, item.id)).rejects.toThrow(
      'The CRM catalogue item "Product delivery" is linked to a configurable product; a delivery price needs an item without one',
    );
  });

  test('an item with an invalid unit price', async () => {
    const item = await printItem({ name: 'Broken price' });
    await db('quote_line_item_presets').where({ id: item.id }).update({ unit_price_minor: -1 });
    await expect(P.priceItem(db, item.id, productId)).rejects.toThrow(
      'The CRM catalogue item "Broken price" needs a unit price of zero or more',
    );
  });

  test('an item whose output VAT code is inactive or unknown', async () => {
    const item = await printItem({ name: 'Stale VAT', vatCode: 'GONE' });
    await expect(P.priceItem(db, item.id, productId)).rejects.toThrow(
      'The output VAT code "GONE" on the CRM catalogue item "Stale VAT" is inactive or no longer exists',
    );
  });
});
