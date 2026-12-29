/**
 * Issue #1451 enhancements (items 1–5):
 *   1. Template PDF preview via the real quote PDF pipeline
 *   2. Audit logging for catalogue price changes (presets, promotions, packages)
 *   3. Fixed-price-per-package mode (service, template line, website packageOffer)
 *   4. Template picker filters & snapshot summaries
 *   5. Atomic catalogue reordering endpoints
 */

const request = require('supertest');
const {
  bootCrmDb, seedMinimal, assignAdminRole, mintAdminToken, buildRouteApp,
} = require('./helpers/crmDb');

jest.setTimeout(120000);

let db;
let cleanup;
let tmpDir;
let adminId;
let customerId;
let viewerId;
let manageToken;
let viewerToken;
let catalogApp;
let quotesApp;
let templateService;
let websiteContext;

const prevCwd = process.cwd();
const manageAuth = { get Authorization() { return `Bearer ${manageToken}`; } };
const viewerAuth = { get Authorization() { return `Bearer ${viewerToken}`; } };

async function setFlag(key, value) {
  const updated = await db('feature_flags').where({ key }).update({ value });
  if (!updated) await db('feature_flags').insert({ key, value });
  require('../../src/middleware/requireFeatureFlag').invalidateFeatureFlagCache();
}

beforeAll(async () => {
  ({ db, cleanup, tmpDir } = await bootCrmDb());
  process.chdir(tmpDir);
  db.client.pool.acquireTimeoutMillis = 2000;
  ({ adminId, customerId } = await seedMinimal(db));
  await assignAdminRole(db, adminId, 'super_admin');
  manageToken = mintAdminToken(adminId);

  // Create a second admin with only quotes.view to test read-only preview permission.
  const [viewerRow] = await db('admin_users').insert({
    username: 'viewer_1451',
    email: 'viewer1451@example.com',
    password_hash: 'unused',
    is_active: true,
    created_at: new Date(),
    updated_at: new Date(),
  }).returning('id');
  viewerId = typeof viewerRow === 'object' ? viewerRow.id : viewerRow;
  const roleRow = await db('roles').insert({
    name: 'quote_viewer_1451',
    display_name: 'Quote Viewer',
    is_system: false,
    created_at: new Date(),
    updated_at: new Date(),
  }).returning('id');
  const roleId = typeof roleRow[0] === 'object' ? roleRow[0].id : roleRow[0];
  let perm = await db('permissions').where({ name: 'quotes.view' }).first();
  if (!perm) {
    const pRow = await db('permissions').insert({ name: 'quotes.view', category: 'quotes' }).returning('id');
    perm = { id: typeof pRow[0] === 'object' ? pRow[0].id : pRow[0] };
  }
  await db('role_permissions').insert({ role_id: roleId, permission_id: perm.id });
  await db('admin_users').where({ id: viewerId }).update({ role_id: roleId });
  viewerToken = mintAdminToken(viewerId);

  await setFlag('quotes', true);
  templateService = require('../../src/services/quoteTemplateService');
  websiteContext = require('../../src/services/website/context');
  catalogApp = buildRouteApp('/api/admin/quote-catalog', require('../../src/routes/adminQuoteCatalog'));
  quotesApp = buildRouteApp('/api/admin/quotes', require('../../src/routes/adminQuotes'));
}, 120000);

afterAll(async () => {
  process.chdir(prevCwd);
  if (cleanup) await cleanup();
});

const parseDetails = (raw) => (typeof raw === 'string' ? JSON.parse(raw) : raw);

async function createPreset(name, unitPriceMinor, extra = {}) {
  const res = await request(quotesApp).post('/api/admin/quotes/presets/line-items').set(manageAuth).send({
    name,
    unitPriceMinor,
    currency: 'CHF',
    ...extra,
  });
  expect(res.status).toBe(201);
  return res.body.preset;
}

describe('Item 3 — fixed-price-per-package mode', () => {
  test('saves fixed-price package, validates price, renders parent line with unpriced children', async () => {
    const p1 = await createPreset('Main Coverage', 120000);
    const p2 = await createPreset('Online Gallery', 30000);

    const invalid = await request(catalogApp).post('/api/admin/quote-catalog/packages').set(manageAuth).send({
      name: 'Bad Fixed',
      currency: 'CHF',
      pricingMode: 'fixed',
      items: [{ presetId: p1.id }, { presetId: p2.id }],
    });
    expect(invalid.status).toBe(400);
    expect(invalid.body.code).toBe('PACKAGE_PRICE_INVALID');

    const created = await request(catalogApp).post('/api/admin/quote-catalog/packages').set(manageAuth).send({
      name: 'Wedding Bundle',
      description: 'All-inclusive bundle',
      currency: 'CHF',
      pricingMode: 'fixed',
      fixedPriceMinor: 100000,
      items: [{ presetId: p1.id }, { presetId: p2.id }],
    });
    expect(created.status).toBe(201);
    expect(created.body.package).toMatchObject({
      pricingMode: 'fixed',
      fixedPriceMinor: 100000,
    });

    const pkg = await require('../../src/services/quoteCatalogService').getPackage(created.body.package.id);
    const line = templateService.packageLine(pkg, false);
    expect(line.unitPriceMinor).toBe(100000);
    expect(line.quantity).toBe(1);
    expect(line.children).toHaveLength(2);
    expect(line.children.every((c) => c.unitPriceMinor === 0)).toBe(true);

    // Website packageOffer returns the single priced parent line for fixed packages.
    const offer = websiteContext.packageOffer(pkg);
    expect(offer.unavailable).toBeNull();
    expect(offer.lines).toHaveLength(1);
    expect(offer.lines[0].unitPriceMinor).toBe(100000);

    // Switching back to 'sum' clears fixed_price_minor.
    const switched = await request(catalogApp)
      .put(`/api/admin/quote-catalog/packages/${created.body.package.id}`)
      .set(manageAuth)
      .send({ pricingMode: 'sum', fixedPriceMinor: 99999 });
    expect(switched.status).toBe(200);
    expect(switched.body.package.pricingMode).toBe('sum');
    expect(switched.body.package.fixedPriceMinor).toBeNull();
  });
});

describe('Item 2 — audit logging for catalogue price changes', () => {
  test('logs before/after price changes and skips non-price edits', async () => {
    const preset = await createPreset('Audit Service', 50000);
    await db('activity_logs').del();

    // Non-price edit should NOT emit quote_preset_price_changed.
    const nonPrice = await request(quotesApp)
      .put(`/api/admin/quotes/presets/line-items/${preset.id}`)
      .set(manageAuth)
      .send({ description: 'Updated text only' });
    expect(nonPrice.status).toBe(200);
    expect(await db('activity_logs').where({ activity_type: 'quote_preset_price_changed' })).toHaveLength(0);

    // Price edit SHOULD emit quote_preset_price_changed.
    const priceEdit = await request(quotesApp)
      .put(`/api/admin/quotes/presets/line-items/${preset.id}`)
      .set(manageAuth)
      .send({ unitPriceMinor: 65000 });
    expect(priceEdit.status).toBe(200);
    const presetLogs = await db('activity_logs').where({ activity_type: 'quote_preset_price_changed' });
    expect(presetLogs).toHaveLength(1);
    expect(presetLogs[0].actor_type).toBe('admin');
    expect(Number(presetLogs[0].actor_id)).toBe(adminId);
    expect(parseDetails(presetLogs[0].metadata)).toMatchObject({
      presetId: preset.id,
      name: 'Audit Service',
      before: { unitPriceMinor: 50000, currency: 'CHF', priceMode: 'fixed' },
      after: { unitPriceMinor: 65000, currency: 'CHF', priceMode: 'fixed' },
    });

    // Promotion price change logging.
    const promoRes = await request(catalogApp).post('/api/admin/quote-catalog/promotions').set(manageAuth).send({
      name: 'Early Bird',
      type: 'percent',
      percent: 10,
    });
    expect(promoRes.status).toBe(201);
    const promoId = promoRes.body.promotion.id;
    await request(catalogApp).put(`/api/admin/quote-catalog/promotions/${promoId}`).set(manageAuth)
      .send({ description: 'No price change' });
    expect(await db('activity_logs').where({ activity_type: 'quote_promotion_price_changed' })).toHaveLength(0);

    await request(catalogApp).put(`/api/admin/quote-catalog/promotions/${promoId}`).set(manageAuth)
      .send({ percent: 15 });
    const promoLogs = await db('activity_logs').where({ activity_type: 'quote_promotion_price_changed' });
    expect(promoLogs).toHaveLength(1);
    expect(promoLogs[0].actor_type).toBe('admin');
    expect(Number(promoLogs[0].actor_id)).toBe(adminId);
    expect(parseDetails(promoLogs[0].metadata)).toMatchObject({
      promotionId: promoId,
      before: { type: 'percent', percent: 10 },
      after: { type: 'percent', percent: 15 },
    });

    // Package price change logging.
    const pkgRes = await request(catalogApp).post('/api/admin/quote-catalog/packages').set(manageAuth).send({
      name: 'Audit Package',
      currency: 'CHF',
      pricingMode: 'fixed',
      fixedPriceMinor: 80000,
      items: [{ presetId: preset.id }],
    });
    expect(pkgRes.status).toBe(201);
    const pkgId = pkgRes.body.package.id;
    await request(catalogApp).put(`/api/admin/quote-catalog/packages/${pkgId}`).set(manageAuth)
      .send({ description: 'Still same price' });
    expect(await db('activity_logs').where({ activity_type: 'quote_package_price_changed' })).toHaveLength(0);

    await request(catalogApp).put(`/api/admin/quote-catalog/packages/${pkgId}`).set(manageAuth)
      .send({ fixedPriceMinor: 95000 });
    const pkgLogs = await db('activity_logs').where({ activity_type: 'quote_package_price_changed' });
    expect(pkgLogs).toHaveLength(1);
    expect(pkgLogs[0].actor_type).toBe('admin');
    expect(Number(pkgLogs[0].actor_id)).toBe(adminId);
    expect(parseDetails(pkgLogs[0].metadata)).toMatchObject({
      packageId: pkgId,
      before: { pricingMode: 'fixed', fixedPriceMinor: 80000, currency: 'CHF' },
      after: { pricingMode: 'fixed', fixedPriceMinor: 95000, currency: 'CHF' },
    });
  });
});

describe('Item 1 — template PDF preview', () => {
  test('returns a PDF buffer for saved and unsaved drafts with quotes.view and rejects empty templates', async () => {
    const emptyRes = await request(catalogApp).post('/api/admin/quote-catalog/templates').set(manageAuth).send({
      name: 'Empty Preview Template',
      currency: 'CHF',
      language: 'en',
    });
    expect(emptyRes.status).toBe(201);
    const tplId = emptyRes.body.template.id;

    const emptyPreview = await request(catalogApp)
      .post(`/api/admin/quote-catalog/templates/${tplId}/preview`)
      .set(viewerAuth)
      .send({});
    expect(emptyPreview.status).toBe(400);
    expect(emptyPreview.body.code).toBe('TEMPLATE_EMPTY');

    const unsavedDraft = {
      sections: [
        {
          type: 'line',
          isOptional: false,
          line: { description: 'Draft Preview Item', quantity: 1, unitPriceMinor: 42000 },
          children: [],
        },
      ],
      introText: 'Hello preview',
    };
    const previewRes = await request(catalogApp)
      .post(`/api/admin/quote-catalog/templates/${tplId}/preview`)
      .set(viewerAuth)
      .buffer(true)
      .parse((res, cb) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => cb(null, Buffer.concat(chunks)));
      })
      .send({ draft: unsavedDraft });
    expect(previewRes.status).toBe(200);
    expect(previewRes.headers['content-type']).toContain('application/pdf');
    expect(previewRes.body.slice(0, 5).toString('ascii')).toBe('%PDF-');

    // Also works with saved draft (no override sent).
    await request(catalogApp).put(`/api/admin/quote-catalog/templates/${tplId}`).set(manageAuth)
      .send({ draft: unsavedDraft });
    const savedPreview = await request(catalogApp)
      .post(`/api/admin/quote-catalog/templates/${tplId}/preview`)
      .set(viewerAuth)
      .buffer(true)
      .parse((res, cb) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => cb(null, Buffer.concat(chunks)));
      })
      .send({});
    expect(savedPreview.status).toBe(200);
    expect(savedPreview.body.slice(0, 5).toString('ascii')).toBe('%PDF-');
  });

  test('mixed fixed-price and sum-of-items packages combine accurately in one template and quote', async () => {
    const photo = await createPreset('Mixed Photo', 100000);
    const prints = await createPreset('Mixed Prints', 25000);
    const fixedPkg = (await request(catalogApp).post('/api/admin/quote-catalog/packages').set(manageAuth).send({
      name: 'Mixed Fixed Bundle',
      currency: 'CHF',
      pricingMode: 'fixed',
      fixedPriceMinor: 90000,
      items: [{ presetId: photo.id }, { presetId: prints.id }],
    })).body.package;
    const sumPkg = (await request(catalogApp).post('/api/admin/quote-catalog/packages').set(manageAuth).send({
      name: 'Mixed Sum Bundle',
      currency: 'CHF',
      pricingMode: 'sum',
      items: [{ presetId: photo.id }, { presetId: prints.id }],
    })).body.package;

    const tpl = (await request(catalogApp).post('/api/admin/quote-catalog/templates').set(manageAuth).send({
      name: 'Mixed Packages Template',
      currency: 'CHF',
      draft: {
        sections: [
          { type: 'package', packageId: fixedPkg.id, isOptional: false },
          { type: 'package', packageId: sumPkg.id, isOptional: false },
        ],
      },
    })).body.template;
    expect((await request(catalogApp).post(`/api/admin/quote-catalog/templates/${tpl.id}/publish`).set(manageAuth)).status).toBe(200);

    const created = await request(catalogApp)
      .post(`/api/admin/quote-catalog/templates/${tpl.id}/quotes`)
      .set(manageAuth)
      .send({ customerAccountId: customerId });
    expect(created.status).toBe(201);
    const quoteRes = await request(quotesApp).get(`/api/admin/quotes/${created.body.quoteId}`).set(manageAuth);
    // Fixed bundle (90000) + Sum bundle (100000 + 25000 = 125000) = 215000
    expect(Number(quoteRes.body.quote.netAmountMinor)).toBe(215000);
  });

  test('reorderCatalogRows rejects non-allowlisted table names', async () => {
    const catalogService = require('../../src/services/quoteCatalogService');
    await expect(catalogService.reorderCatalogRows('admin_users', [1])).rejects.toMatchObject({
      code: 'INVALID_CATALOG_TABLE',
    });
  });
});

describe('Item 4 — template picker filters & summaries', () => {
  test('filters published templates by eventType, price range, and contents', async () => {
    const drone = await createPreset('Drone Footage', 40000);
    const album = await createPreset('Leather Album', 30000);
    const pkgRes = await request(catalogApp).post('/api/admin/quote-catalog/packages').set(manageAuth).send({
      name: 'Fixed Wedding Pack',
      currency: 'CHF',
      pricingMode: 'fixed',
      fixedPriceMinor: 150000,
      items: [{ presetId: drone.id }, { presetId: album.id }],
    });
    const fixedPkgId = pkgRes.body.package.id;

    const createAndPublish = async (payload) => {
      const created = await request(catalogApp).post('/api/admin/quote-catalog/templates').set(manageAuth).send(payload);
      expect(created.status).toBe(201);
      const id = created.body.template.id;
      const pub = await request(catalogApp).post(`/api/admin/quote-catalog/templates/${id}/publish`).set(manageAuth);
      expect(pub.status).toBe(200);
      return id;
    };

    const weddingId = await createAndPublish({
      name: 'Gold Wedding',
      eventType: 'wedding',
      currency: 'CHF',
      draft: {
        sections: [{ type: 'package', packageId: fixedPkgId, isOptional: false }],
      },
    });
    const portraitId = await createAndPublish({
      name: 'Mini Portrait',
      eventType: 'portrait',
      currency: 'CHF',
      draft: {
        sections: [{
          type: 'line',
          isOptional: false,
          line: { description: 'Studio Session', quantity: 1, unitPriceMinor: 25000 },
          children: [],
        }],
      },
    });

    const byEvent = await request(catalogApp)
      .get('/api/admin/quote-catalog/templates?publishedOnly=true&eventType=wedding')
      .set(viewerAuth);
    expect(byEvent.status).toBe(200);
    expect(byEvent.body.templates.map((t) => t.id)).toContain(weddingId);
    expect(byEvent.body.templates.map((t) => t.id)).not.toContain(portraitId);
    const weddingTpl = byEvent.body.templates.find((t) => t.id === weddingId);
    expect(weddingTpl.summary.estimatedTotalMinor).toBe(150000);
    expect(weddingTpl.summary.contentItems).toEqual(expect.arrayContaining(['Fixed Wedding Pack', 'Drone Footage', 'Leather Album']));

    const byPrice = await request(catalogApp)
      .get('/api/admin/quote-catalog/templates?publishedOnly=true&minPriceMinor=100000&maxPriceMinor=200000')
      .set(viewerAuth);
    expect(byPrice.body.templates.map((t) => t.id)).toContain(weddingId);
    expect(byPrice.body.templates.map((t) => t.id)).not.toContain(portraitId);

    const byContains = await request(catalogApp)
      .get('/api/admin/quote-catalog/templates?publishedOnly=true&contains=drone')
      .set(viewerAuth);
    expect(byContains.body.templates.map((t) => t.id)).toContain(weddingId);
    expect(byContains.body.templates.map((t) => t.id)).not.toContain(portraitId);
  });
});

describe('Item 5 — catalogue reordering endpoints', () => {
  test('reorders presets, packages, promotions, text blocks, and factors atomically', async () => {
    const s1 = await createPreset('Reorder S1', 1000);
    const s2 = await createPreset('Reorder S2', 2000);
    expect((await request(quotesApp).post('/api/admin/quotes/presets/line-items/reorder')
      .set(manageAuth).send({ ids: [s2.id, s1.id] })).status).toBe(200);
    const sRows = await db('quote_line_item_presets').whereIn('id', [s1.id, s2.id]).orderBy('display_order', 'asc');
    expect(sRows.map((r) => r.id)).toEqual([s2.id, s1.id]);

    const p1 = (await request(catalogApp).post('/api/admin/quote-catalog/packages').set(manageAuth)
      .send({ name: 'RP1', currency: 'CHF', items: [{ presetId: s1.id }] })).body.package;
    const p2 = (await request(catalogApp).post('/api/admin/quote-catalog/packages').set(manageAuth)
      .send({ name: 'RP2', currency: 'CHF', items: [{ presetId: s1.id }] })).body.package;
    expect((await request(catalogApp).post('/api/admin/quote-catalog/packages/reorder')
      .set(manageAuth).send({ ids: [p2.id, p1.id] })).status).toBe(200);
    const pRows = await db('quote_packages').whereIn('id', [p1.id, p2.id]).orderBy('display_order', 'asc');
    expect(pRows.map((r) => r.id)).toEqual([p2.id, p1.id]);

    const pr1 = (await request(catalogApp).post('/api/admin/quote-catalog/promotions').set(manageAuth)
      .send({ name: 'RPR1', type: 'percent', percent: 5 })).body.promotion;
    const pr2 = (await request(catalogApp).post('/api/admin/quote-catalog/promotions').set(manageAuth)
      .send({ name: 'RPR2', type: 'percent', percent: 10 })).body.promotion;
    expect((await request(catalogApp).post('/api/admin/quote-catalog/promotions/reorder')
      .set(manageAuth).send({ ids: [pr2.id, pr1.id] })).status).toBe(200);
    const prRows = await db('quote_promotions').whereIn('id', [pr1.id, pr2.id]).orderBy('display_order', 'asc');
    expect(prRows.map((r) => r.id)).toEqual([pr2.id, pr1.id]);

    const tb1 = (await request(catalogApp).post('/api/admin/quote-catalog/text-blocks').set(manageAuth)
      .send({ kind: 'intro', name: 'RTB1', body: 'Hello 1' })).body.textBlock;
    const tb2 = (await request(catalogApp).post('/api/admin/quote-catalog/text-blocks').set(manageAuth)
      .send({ kind: 'intro', name: 'RTB2', body: 'Hello 2' })).body.textBlock;
    expect((await request(catalogApp).post('/api/admin/quote-catalog/text-blocks/reorder')
      .set(manageAuth).send({ ids: [tb2.id, tb1.id] })).status).toBe(200);
    const tbRows = await db('quote_text_blocks').whereIn('id', [tb1.id, tb2.id]).orderBy('display_order', 'asc');
    expect(tbRows.map((r) => r.id)).toEqual([tb2.id, tb1.id]);

    const f1 = (await request(catalogApp).post('/api/admin/quote-catalog/factors').set(manageAuth)
      .send({ name: 'RF1', inputType: 'toggle', effect: 'fixed', amountMinor: 1000, currency: 'CHF' })).body.factor;
    const f2 = (await request(catalogApp).post('/api/admin/quote-catalog/factors').set(manageAuth)
      .send({ name: 'RF2', inputType: 'toggle', effect: 'fixed', amountMinor: 2000, currency: 'CHF' })).body.factor;
    expect((await request(catalogApp).post('/api/admin/quote-catalog/factors/reorder')
      .set(manageAuth).send({ ids: [f2.id, f1.id] })).status).toBe(200);
    const fRows = await db('pricing_factors').whereIn('id', [f1.id, f2.id]).orderBy('display_order', 'asc');
    expect(fRows.map((r) => r.id)).toEqual([f2.id, f1.id]);

    // Requires quotes.manage.
    expect((await request(catalogApp).post('/api/admin/quote-catalog/packages/reorder')
      .set(viewerAuth).send({ ids: [p1.id, p2.id] })).status).toBe(403);
  });
});
