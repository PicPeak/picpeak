'use strict';

const crypto = require('crypto');
const fs = require('fs').promises;
const http = require('http');
const os = require('os');
const path = require('path');
const archiver = require('archiver');
const request = require('supertest');
const {
  bootCrmDb,
  seedMinimal,
  assignAdminRole,
  mintAdminToken,
  buildRouteApp,
} = require('./helpers/crmDb');
const { createFakeConnector } = require('../../src/services/printSales/__fixtures__/fakeConnector');
const G = require('../../src/services/albumProducts/library');
const V = require('../../src/services/albumProducts/validation');

const uuid = () => crypto.randomUUID();
const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');

const OUTBOUND_SECRET = 'release-test-outbound-secret-0123456789';
const WEBHOOK_SECRET = 'release-test-webhook-secret-fedcba987654';

/**
 * Simple HTTP transport wired to the fake connector for integration tests,
 * bypassing external DNS/public-origin filtering (production uses integrationRelay).
 */
function localHttpTransport(urlString, { method, headers, body, signal }) {
  return new Promise((resolve, reject) => {
    const parsed = new URL(urlString);
    const req = http.request(
      {
        hostname: parsed.hostname,
        port: parsed.port || 80,
        path: `${parsed.pathname}${parsed.search}`,
        method,
        headers,
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          resolve({
            status: res.statusCode,
            headers: res.headers,
            body: Buffer.concat(chunks),
          });
        });
      }
    );
    const onAbort = () => req.destroy(signal.reason || new Error('aborted'));
    if (signal) {
      if (signal.aborted) return onAbort();
      signal.addEventListener('abort', onAbort, { once: true });
    }
    req.on('error', (err) => {
      if (signal) signal.removeEventListener('abort', onAbort);
      reject(err);
    });
    req.on('close', () => {
      if (signal) signal.removeEventListener('abort', onAbort);
    });
    if (body) req.write(body);
    req.end();
  });
}

function buildZipBuffer(entries, manifestBuffer) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    const archive = archiver('zip', { store: true });
    archive.on('data', (c) => chunks.push(c));
    archive.on('end', () => resolve(Buffer.concat(chunks)));
    archive.on('error', reject);
    for (const entry of entries) {
      archive.append(entry.bytes, { name: entry.name });
    }
    archive.append(manifestBuffer, { name: 'manifest.json' });
    archive.finalize();
  });
}

let db;
let cleanup;
let storage;
let seeded;
let superAdmin;
let superToken;
let adminApp;
let publicServer;
let publicApiBaseUrl;
let fakeConnector;
let fakeUrl;
let labSubmissionsMod;
let fulfilmentMod;
let LC;
let P;
let defineProfile;
let invoiceIdentity;
let profile1;
let profile2;
let connA;
let connB;
let tmpExportDir;

beforeAll(async () => {
  process.env.PRINT_LAB_ENCRYPTION_KEY = 'print-lab-release-test-enc-key-v1';
  ({ db, cleanup } = await bootCrmDb());

  labSubmissionsMod = require('../../src/services/printSales/labSubmissions');
  fulfilmentMod = require('../../src/services/printSales/fulfilment');
  LC = require('../../src/services/printSales/labConnections');
  P = require('../../src/services/printSales/profiles');
  ({ defineProfile } = require('../../src/services/printSales/manufacturingProfiles'));
  ({ invoiceIdentity } = require('../../src/services/printSales/orders'));

  const Local = require('../../src/services/storage/LocalFsStorage');
  storage = new Local({ root: process.env.STORAGE_PATH });
  await storage.init();
  require('../../src/services/storage').setStorageForTesting(storage);

  seeded = await seedMinimal(db);
  await assignAdminRole(db, seeded.adminId, 'super_admin');
  superAdmin = { id: seeded.adminId, roleName: 'super_admin' };
  superToken = mintAdminToken(superAdmin.id);

  await db('feature_flags').where({ key: 'printSales' }).update({ value: true });
  await db('feature_flags').where({ key: 'printLabApi' }).update({ value: true });
  await db('feature_flags').where({ key: 'albumProducts' }).update({ value: true });
  await db('feature_flags').where({ key: 'bills' }).update({ value: true });

  // Mount real public artwork endpoint on an ephemeral port so fakeConnector can fetch real bytes!
  const publicApp = buildRouteApp('/api/print-sales/artwork', require('../../src/routes/publicPrintArtwork'));
  await new Promise((resolve) => {
    publicServer = publicApp.listen(0, '127.0.0.1', () => {
      const addr = publicServer.address();
      publicApiBaseUrl = `http://127.0.0.1:${addr.port}/api`;
      resolve();
    });
  });

  adminApp = buildRouteApp('/api/admin/print-sales', require('../../src/routes/adminPrintSales'));

  fakeConnector = createFakeConnector({
    mode: 'test',
    outboundSecret: OUTBOUND_SECRET,
    webhookSecret: WEBHOOK_SECRET,
    verifyArtworkUrl: true,
    requireSignedArtworkFetch: false,
  });
  fakeUrl = await fakeConnector.start();

  // Seed shared catalogue library, types, and two products + manufacturing profiles
  const sizeGroup = {
    id: uuid(),
    name: 'Size',
    kind: 'size',
    options: [
      { id: uuid(), name: '10x15', width: 10, height: 15, unit: 'cm', active: true },
      { id: uuid(), name: '20x30', width: 20, height: 30, unit: 'cm', active: true },
    ],
  };
  const type = {
    id: uuid(),
    name: 'Photo print',
    active: true,
    attributes: [{
      id: uuid(),
      name: 'Size',
      groupId: sizeGroup.id,
      optionIds: sizeGroup.options.map((o) => o.id),
      required: true,
      multiple: false,
      dependsOn: [],
    }],
  };
  const prod1 = { id: uuid(), name: 'Test Lustre Print', active: true, typeId: type.id };
  const prod2 = { id: uuid(), name: 'Test Matte Print', active: true, typeId: type.id };
  const cleanedLib = G.cleanLibrary([sizeGroup]);
  const cleanedTypes = G.cleanTypes([type], cleanedLib);
  await db('album_product_catalogue').where({ id: 1 }).update({
    revision: 1,
    products: JSON.stringify([prod1, prod2]),
    library: JSON.stringify(cleanedLib),
    types: JSON.stringify(cleanedTypes),
  });

  const updatedCat = await P.catalogue(db);
  const resolved1 = G.resolve(prod1, updatedCat);
  const resolved2 = G.resolve(prod2, updatedCat);
  const def1 = {
    id: uuid(),
    revision: 1,
    enabled: true,
    selection: {
      productId: prod1.id,
      productVersion: resolved1.version,
      values: { [type.attributes[0].id]: [sizeGroup.options[0].id] },
    },
    manufacturing: {
      capability: 'single-photo-rectangle',
      trimMm: { width: 100, height: 150 },
      bleedMm: { top: 0, right: 0, bottom: 0, left: 0 },
      safeInsetMm: { top: 2, right: 2, bottom: 2, left: 2 },
      resolution: { targetDpi: 300, minimumDpi: 150 },
      output: { format: 'jpeg', colourSpace: 'srgb', quality: 92, chromaSubsampling: '4:4:4' },
      fitModes: ['cover'],
      background: '#ffffff',
    },
    labReference: 'TEST-10x15',
    supplierName: 'Fake Lab',
    instructions: '',
  };
  const def2 = {
    ...def1,
    id: uuid(),
    selection: {
      productId: prod2.id,
      productVersion: resolved2.version,
      values: { [type.attributes[0].id]: [sizeGroup.options[1].id] },
    },
    manufacturing: {
      ...def1.manufacturing,
      trimMm: { width: 200, height: 300 },
    },
    labReference: 'TEST-20x30',
  };
  profile1 = defineProfile(updatedCat, def1);
  profile2 = defineProfile(updatedCat, def2);

  await db('print_sales_settings')
    .where({ id: 1 })
    .update({
      revision: 1,
      configuration: JSON.stringify({
        profiles: [
          { definition: def1, cataloguePresetId: null },
          { definition: def2, cataloguePresetId: null },
        ],
        countries: ['DE', 'IE', 'US'],
        policy: 'Test policy',
        shippingPresetId: null,
        shippingZones: [],
      }),
      updated_at: new Date().toISOString(),
    });

  // Two distinct test connections
  connA = await LC.createConnection(db, {
    name: 'Lab Connection A',
    mode: 'test',
    baseUrl: fakeUrl,
    secretSource: 'encrypted_db',
    outboundSecret: OUTBOUND_SECRET,
    webhookSecret: WEBHOOK_SECRET,
  }, superAdmin);
  connB = await LC.createConnection(db, {
    name: 'Lab Connection B',
    mode: 'test',
    baseUrl: fakeUrl,
    secretSource: 'encrypted_db',
    outboundSecret: OUTBOUND_SECRET,
    webhookSecret: WEBHOOK_SECRET,
  }, superAdmin);

  await LC.upsertMapping(db, connA.id, {
    profileId: profile1.id,
    profileRevision: profile1.revision,
    profileVersionHash: profile1.version,
    externalProductCode: 'PRINT-10X15-LUSTRE',
    externalOptions: { finish: 'lustre' },
    shippingZoneKey: null,
    shippingServiceCode: 'STD-EU',
  });
  await LC.upsertMapping(db, connB.id, {
    profileId: profile2.id,
    profileRevision: profile2.revision,
    profileVersionHash: profile2.version,
    externalProductCode: 'PRINT-20X30-MATTE',
    externalOptions: { finish: 'matte' },
    shippingZoneKey: null,
    shippingServiceCode: 'STD-EU',
  });

  tmpExportDir = await fs.mkdtemp(path.join(os.tmpdir(), 'picpeak-print-lab-export-'));
});

afterAll(async () => {
  await fakeConnector?.stop();
  await new Promise((resolve) => (publicServer ? publicServer.close(resolve) : resolve()));
  await fs.rm(tmpExportDir, { recursive: true, force: true });
  if (cleanup) await cleanup();
});

beforeEach(async () => {
  fakeConnector.resetScenario();
  fakeConnector.state.requests.length = 0;
  fakeConnector.state.quotes.clear();
  fakeConnector.state.submissions.clear();
  fakeConnector.state.idempotency.clear();
  fakeConnector.state.externalOrderCreateCount = 0;
  await db('print_lab_artwork_grants').del();
  await db('print_lab_submissions').del();
  await db('print_lab_quotes').del();
  await db('print_sales_assets').del();
  await db('print_sales_orders').del();
  await db('invoices').del();
  await db('feature_flags').where({ key: 'printSales' }).update({ value: true });
  await db('feature_flags').where({ key: 'printLabApi' }).update({ value: true });
  require('../../src/middleware/requireFeatureFlag').invalidateFeatureFlagCache();
  await db('print_lab_connections').update({ status: 'active', disabled_at: null });
});

async function seedSettledOrder({
  profiles = [profile1],
  country = 'IE',
  paid = true,
  reviewed = true,
} = {}) {
  const now = new Date().toISOString();
  const orderId = uuid();
  const claim = uuid();

  // Create native paid invoice
  const [invInsert] = await db('invoices')
    .insert({
      invoice_number: `INV-${orderId.slice(0, 8)}`,
      customer_account_id: seeded.customerId,
      event_id: seeded.eventId,
      status: paid ? 'paid' : 'sent',
      currency: 'EUR',
      net_amount_minor: 2000,
      vat_amount_minor: 460,
      vat_rate: 23,
      vat_code: 'IE_STD',
      shipping_amount_minor: 0,
      total_amount_minor: 2460,
      paid_amount_minor: paid ? 2460 : 0,
      issue_date: '2026-12-01',
      due_date: '2026-12-15',
      created_at: now,
      updated_at: now,
    })
    .returning('id');
  const invoiceId = invInsert?.id ?? invInsert;

  await db('invoice_line_items').insert({
    invoice_id: invoiceId,
    position: 1,
    description: 'Print Order',
    quantity: profiles.length,
    unit_price_minor: 1000,
    line_total_minor: 2000,
    discount_percent: 0,
    line_kind: 'item',
  });
  const invoice = await db('invoices').where({ id: invoiceId }).first();
  const invHash = await invoiceIdentity(db, invoice);

  const contact = {
    delivery: {
      name: 'Alice Buyer',
      line1: '12 Main Street',
      city: 'Dublin',
      postalCode: 'D02 XY01',
      country,
    },
    buyerEmail: 'alice@example.test',
    buyerName: 'Alice Buyer',
  };

  const items = [];
  const artworkAssets = [];
  const manifestEntries = [];
  const zipEntries = [];

  for (let i = 0; i < profiles.length; i += 1) {
    const profile = profiles[i];
    const artBytes = Buffer.from(`artwork-bytes-item-${i}-${orderId}`);
    const artId = uuid();
    const artRow = {
      id: artId,
      order_id: orderId,
      storage_key: `.print-sales/${orderId}/${artId}.jpg`,
      sha256: sha256(artBytes),
      size: artBytes.length,
      kind: 'artwork',
      claim,
      created_at: now, // Intentionally identical timestamp to test deterministic manifest mapping!
    };
    await storage.put(artRow.storage_key, artBytes);
    artworkAssets.push(artRow);
    const filename = `${String(i + 1).padStart(3, '0')}.jpg`;
    zipEntries.push({ name: filename, bytes: artBytes });
    manifestEntries.push({ file: filename, sha256: artRow.sha256 });

    items.push({
      profile,
      photoId: i + 1,
      quantity: i === 0 ? 2 : 1,
      crop: { x: 0, y: 0, width: 1, height: 1 },
      fit: 'cover',
      unitPriceMinor: 1000,
      linePosition: i + 1,
      source: {
        assetId: uuid(),
        sha256: sha256(`src-${i}`),
        filename: `photo-${i + 1}.jpg`,
        width: 3000,
        height: 2000,
        orientation: 1,
      },
    });
  }

  const manifestBuf = Buffer.from(JSON.stringify({ schemaVersion: 2, orderId, items: manifestEntries }));
  const packBytes = await buildZipBuffer(zipEntries, manifestBuf);
  const sheetBytes = Buffer.from(`sheet-${orderId}`);

  const packId = uuid();
  const sheetId = uuid();
  const packRow = {
    id: packId,
    order_id: orderId,
    storage_key: `.print-sales/${orderId}/${packId}.zip`,
    sha256: sha256(packBytes),
    size: packBytes.length,
    kind: 'pack',
    claim,
    created_at: now,
  };
  const sheetRow = {
    id: sheetId,
    order_id: orderId,
    storage_key: `.print-sales/${orderId}/${sheetId}.pdf`,
    sha256: sha256(sheetBytes),
    size: sheetBytes.length,
    kind: 'sheet',
    claim,
    created_at: now,
  };
  await storage.put(packRow.storage_key, packBytes);
  await storage.put(sheetRow.storage_key, sheetBytes);

  const allAssets = [...artworkAssets, packRow, sheetRow].sort((a, b) => a.id.localeCompare(b.id));
  const artworkVersion = V.hash(allAssets.map((a) => ({ id: a.id, sha256: a.sha256, size: a.size })));

  const snapshot = {
    currency: 'EUR',
    vatCode: 'IE_STD',
    vatRate: 23,
    netMinor: 2000,
    vatMinor: 460,
    totalMinor: 2460,
    contactHash: V.hash(contact),
    shipping: { country, zoneId: null, zoneName: null, cataloguePresetId: null },
    items,
  };
  const serial = JSON.stringify(snapshot);

  await db('print_sales_orders').insert({
    id: orderId,
    request_hash: sha256(orderId),
    event_id: seeded.eventId,
    customer_account_id: seeded.customerId,
    created_by_admin_id: superAdmin.id,
    invoice_id: invoiceId,
    invoice_hash: invHash,
    snapshot: serial,
    snapshot_hash: V.hash(serial),
    contact: JSON.stringify(contact),
    status: 'accepted',
    render_status: 'ready',
    claim,
    artwork_version: artworkVersion,
    reviewed_version: reviewed ? artworkVersion : null,
    reviewed_at: reviewed ? now : null,
    reviewed_by: reviewed ? superAdmin.id : null,
    accepted_at: now,
    created_at: now,
    expires_at: new Date(Date.now() + 3600_000).toISOString(),
  });
  await db('print_sales_assets').insert([...artworkAssets, packRow, sheetRow]);

  return { orderId, invoiceId, artworkVersion, artworkAssets, snapshot };
}

function makeSvc() {
  return labSubmissionsMod.createService({
    db,
    storage,
    transport: localHttpTransport,
    timeoutMs: 5000,
  });
}

describe('Phase 3 Print Lab Release & Reconciliation', () => {
  test('feature flag coupling blocks quote and release when either printSales or printLabApi is disabled', async () => {
    const { orderId, artworkVersion } = await seedSettledOrder();

    // printLabApi off
    await db('feature_flags').where({ key: 'printLabApi' }).update({ value: false });
    require('../../src/middleware/requireFeatureFlag').invalidateFeatureFlagCache();
    await request(adminApp)
      .post(`/api/admin/print-sales/orders/${orderId}/lab-quote`)
      .set('Authorization', `Bearer ${superToken}`)
      .send({ connectionId: connA.id })
      .expect(403);
    await request(adminApp)
      .post(`/api/admin/print-sales/orders/${orderId}/lab-release`)
      .set('Authorization', `Bearer ${superToken}`)
      .send({
        connectionId: connA.id,
        mode: 'test',
        quoteId: uuid(),
        approvedTotalMinor: 100,
        approvedCurrency: 'EUR',
        artworkVersion,
      })
      .expect(403);

    // printSales off, printLabApi on
    await db('feature_flags').where({ key: 'printLabApi' }).update({ value: true });
    await db('feature_flags').where({ key: 'printSales' }).update({ value: false });
    require('../../src/middleware/requireFeatureFlag').invalidateFeatureFlagCache();
    await request(adminApp)
      .post(`/api/admin/print-sales/orders/${orderId}/lab-quote`)
      .set('Authorization', `Bearer ${superToken}`)
      .send({ connectionId: connA.id })
      .expect(403);
    await request(adminApp)
      .post(`/api/admin/print-sales/orders/${orderId}/lab-release`)
      .set('Authorization', `Bearer ${superToken}`)
      .send({
        connectionId: connA.id,
        mode: 'test',
        quoteId: uuid(),
        approvedTotalMinor: 100,
        approvedCurrency: 'EUR',
        artworkVersion,
      })
      .expect(403);
  });

  test('happy path: quote -> explicit release with persist-before-call, live artwork fetch, ledger isolation, manual block', async () => {
    const { orderId, invoiceId, artworkVersion } = await seedSettledOrder();
    const invoiceBefore = await db('invoices').where({ id: invoiceId }).first();
    const svc = makeSvc();

    const quote = await svc.requestQuote(orderId, superAdmin, { connectionId: connA.id });
    expect(quote.mode).toBe('test');
    expect(quote.currency).toBe('EUR');
    expect(quote.totalMinor).toBeGreaterThan(0);

    // Observe persist-before-call via custom transport wrapper
    let sawSubmittingRowBeforeHttp = false;
    let sawGrantsBeforeHttp = false;
    const observingSvc = labSubmissionsMod.createService({
      db,
      storage,
      timeoutMs: 5000,
      transport: async (urlString, opts) => {
        if (opts.method === 'POST' && urlString.endsWith('/v1/submissions')) {
          const row = await db('print_lab_submissions').where({ order_id: orderId }).first();
          const grantRows = await db('print_lab_artwork_grants').where({ order_id: orderId });
          sawSubmittingRowBeforeHttp = row?.status === 'submitting' && row?.idempotency_key?.length === 64;
          sawGrantsBeforeHttp = grantRows.length === 1;
        }
        return localHttpTransport(urlString, opts);
      },
    });

    const submission = await observingSvc.releaseOrder(orderId, superAdmin, {
      connectionId: connA.id,
      mode: 'test',
      quoteId: quote.id,
      approvedTotalMinor: quote.totalMinor,
      approvedCurrency: quote.currency,
      artworkVersion,
      baseApiUrl: publicApiBaseUrl,
    });

    expect(sawSubmittingRowBeforeHttp).toBe(true);
    expect(sawGrantsBeforeHttp).toBe(true);
    expect(submission.status).toBe('accepted');
    expect(submission.providerSubmissionRef).toBeTruthy();

    // Fake connector actually downloaded and SHA-256 verified the artwork from publicPrintArtwork!
    const grantRow = await db('print_lab_artwork_grants').where({ submission_id: submission.id }).first();
    expect(grantRow.download_count).toBe(1);

    // Ledger isolation: invoice untouched, no automatic admin_expenses created
    const invoiceAfter = await db('invoices').where({ id: invoiceId }).first();
    expect(invoiceAfter).toEqual(invoiceBefore);
    if (await db.schema.hasTable('admin_expenses')) {
      expect(await db('admin_expenses').count({ c: '*' }).first()).toEqual({ c: 0 });
    }

    // Manual submit, repair, and cancel refuse (409) when active API submission exists
    const fulfilment = fulfilmentMod.createService({ db, storage });
    await expect(
      fulfilment.action(orderId, superAdmin, { action: 'submit', artworkVersion, supplierReference: 'MANUAL-1' })
    ).rejects.toMatchObject({ statusCode: 409 });
    await expect(
      fulfilment.action(orderId, superAdmin, { action: 'repair' })
    ).rejects.toMatchObject({ statusCode: 409 });
    await expect(
      fulfilment.action(orderId, superAdmin, { action: 'cancel' })
    ).rejects.toMatchObject({ statusCode: 409 });

    // Customer erasure held while API submission is non-terminal
    await expect(
      db.transaction((tx) => fulfilmentMod.eraseCustomer(tx, seeded.customerId))
    ).rejects.toMatchObject({ statusCode: 409 });
  });

  test('single-lab constraint rejects unmapped, mixed-lab, disabled connection, unsettled invoice, and unreviewed artwork', async () => {
    const svc = makeSvc();

    // Mixed-lab order (profile1 -> connA, profile2 -> connB)
    const mixed = await seedSettledOrder({ profiles: [profile1, profile2] });
    await expect(svc.requestQuote(mixed.orderId, superAdmin, { connectionId: connA.id }))
      .rejects.toMatchObject({ statusCode: 409 });
    await expect(svc.requestQuote(mixed.orderId, superAdmin, { connectionId: connB.id }))
      .rejects.toMatchObject({ statusCode: 409 });

    // Unsettled invoice
    const unpaid = await seedSettledOrder({ paid: false });
    await expect(svc.requestQuote(unpaid.orderId, superAdmin, { connectionId: connA.id }))
      .rejects.toMatchObject({ statusCode: 409 });

    // Unreviewed artwork
    const unreviewed = await seedSettledOrder({ reviewed: false });
    await expect(svc.requestQuote(unreviewed.orderId, superAdmin, { connectionId: connA.id }))
      .rejects.toMatchObject({ statusCode: 409 });

    // Disabled connection
    const okOrder = await seedSettledOrder();
    await LC.disableConnection(db, connA.id);
    await expect(svc.requestQuote(okOrder.orderId, superAdmin, { connectionId: connA.id }))
      .rejects.toMatchObject({ statusCode: 409 });
  });

  test('timeout_after_create transitions to uncertain (no blind retry), blocks fallback, and reconciles via GET', async () => {
    const { orderId, artworkVersion } = await seedSettledOrder();
    const svc = makeSvc();
    const quote = await svc.requestQuote(orderId, superAdmin, { connectionId: connA.id });

    fakeConnector.setScenario('timeout_after_create');
    const submission = await svc.releaseOrder(orderId, superAdmin, {
      connectionId: connA.id,
      mode: 'test',
      quoteId: quote.id,
      approvedTotalMinor: quote.totalMinor,
      approvedCurrency: quote.currency,
      artworkVersion,
      baseApiUrl: publicApiBaseUrl,
    });

    expect(submission.status).toBe('uncertain');
    expect(submission.needsAttention).toBe(true);
    expect(submission.nextReconcileAt).toBeTruthy();
    // Exactly one external order created — never blindly retried!
    expect(fakeConnector.state.externalOrderCreateCount).toBe(1);

    // Blocks new API release AND manual fallback while uncertain
    await expect(
      svc.releaseOrder(orderId, superAdmin, {
        connectionId: connA.id,
        mode: 'test',
        quoteId: quote.id,
        approvedTotalMinor: quote.totalMinor,
        approvedCurrency: quote.currency,
        artworkVersion,
        baseApiUrl: publicApiBaseUrl,
      })
    ).rejects.toMatchObject({ statusCode: 409 });

    const fulfilment = fulfilmentMod.createService({ db, storage });
    await expect(
      fulfilment.action(orderId, superAdmin, { action: 'submit', artworkVersion, supplierReference: 'FALLBACK' })
    ).rejects.toMatchObject({ statusCode: 409 });

    // Reconcile recovers authoritative accepted status via GET /v1/submissions/:id
    await db('print_lab_submissions')
      .where({ id: submission.id })
      .update({ next_reconcile_at: new Date(Date.now() - 1000).toISOString() });

    const reconciled = await svc.reconcileOne();
    expect(reconciled.status).toBe('accepted');
    expect(reconciled.providerSubmissionRef).toBeTruthy();
    expect(reconciled.reconcileAttempts).toBe(1);
    expect(fakeConnector.state.externalOrderCreateCount).toBe(1);
  });

  test('explicit lab rejection revokes grants and allows re-submission; confirmed cancelled also allows re-submission', async () => {
    const { orderId, artworkVersion } = await seedSettledOrder();
    const svc = makeSvc();
    const quote = await svc.requestQuote(orderId, superAdmin, { connectionId: connA.id });

    // 1. Explicit rejection (unknown SKU)
    fakeConnector.setScenario('unknown_sku');
    const rejected = await svc.releaseOrder(orderId, superAdmin, {
      connectionId: connA.id,
      mode: 'test',
      quoteId: quote.id,
      approvedTotalMinor: quote.totalMinor,
      approvedCurrency: quote.currency,
      artworkVersion,
      baseApiUrl: publicApiBaseUrl,
    });
    expect(rejected.status).toBe('rejected');
    const rejectedGrant = await db('print_lab_artwork_grants').where({ submission_id: rejected.id }).first();
    expect(rejectedGrant.revoked_at).toBeTruthy();

    // 2. Fresh release succeeds, preserving rejected row for audit
    fakeConnector.setScenario('clean_accept');
    const accepted = await svc.releaseOrder(orderId, superAdmin, {
      connectionId: connA.id,
      mode: 'test',
      quoteId: quote.id,
      approvedTotalMinor: quote.totalMinor,
      approvedCurrency: quote.currency,
      artworkVersion,
      baseApiUrl: publicApiBaseUrl,
    });
    expect(accepted.status).toBe('accepted');

    // Cannot re-submit while accepted
    await expect(
      svc.releaseOrder(orderId, superAdmin, {
        connectionId: connA.id,
        mode: 'test',
        quoteId: quote.id,
        approvedTotalMinor: quote.totalMinor,
        approvedCurrency: quote.currency,
        artworkVersion,
        baseApiUrl: publicApiBaseUrl,
      })
    ).rejects.toMatchObject({ statusCode: 409 });

    // 3. Simulate confirmed lab cancellation -> fresh release now allowed while keeping old rows
    await db('print_lab_submissions').where({ id: accepted.id }).update({
      status: 'cancelled',
      closed_at: new Date().toISOString(),
    });
    const resubmitted = await svc.releaseOrder(orderId, superAdmin, {
      connectionId: connA.id,
      mode: 'test',
      quoteId: quote.id,
      approvedTotalMinor: quote.totalMinor,
      approvedCurrency: quote.currency,
      artworkVersion,
      baseApiUrl: publicApiBaseUrl,
    });
    expect(resubmitted.status).toBe('accepted');

    const allSubs = await db('print_lab_submissions').where({ order_id: orderId });
    expect(allSubs).toHaveLength(3);
  });

  test('rejects mismatched quote total/currency/expiry/mode and maps multi-item orders deterministically via pack manifest', async () => {
    const svc = makeSvc();
    const { orderId, artworkVersion } = await seedSettledOrder();
    const quote = await svc.requestQuote(orderId, superAdmin, { connectionId: connA.id });

    // Wrong approvedTotalMinor
    await expect(
      svc.releaseOrder(orderId, superAdmin, {
        connectionId: connA.id,
        mode: 'test',
        quoteId: quote.id,
        approvedTotalMinor: quote.totalMinor + 1,
        approvedCurrency: quote.currency,
        artworkVersion,
        baseApiUrl: publicApiBaseUrl,
      })
    ).rejects.toMatchObject({ statusCode: 409 });

    // Wrong mode
    await expect(
      svc.releaseOrder(orderId, superAdmin, {
        connectionId: connA.id,
        mode: 'live',
        quoteId: quote.id,
        approvedTotalMinor: quote.totalMinor,
        approvedCurrency: quote.currency,
        artworkVersion,
        baseApiUrl: publicApiBaseUrl,
      })
    ).rejects.toMatchObject({ statusCode: 409 });

    // Expired quote
    await db('print_lab_quotes')
      .where({ id: quote.id })
      .update({ expires_at: new Date(Date.now() - 1000).toISOString() });
    await expect(
      svc.releaseOrder(orderId, superAdmin, {
        connectionId: connA.id,
        mode: 'test',
        quoteId: quote.id,
        approvedTotalMinor: quote.totalMinor,
        approvedCurrency: quote.currency,
        artworkVersion,
        baseApiUrl: publicApiBaseUrl,
      })
    ).rejects.toMatchObject({ statusCode: 409 });

    // Multi-item mapping on same connection via pack.zip manifest.json
    await LC.upsertMapping(db, connA.id, {
      profileId: profile2.id,
      profileRevision: profile2.revision,
      profileVersionHash: profile2.version,
      externalProductCode: 'PRINT-20X30-MATTE',
      externalOptions: { finish: 'matte' },
      shippingZoneKey: null,
      shippingServiceCode: 'STD-EU',
    });
    const multi = await seedSettledOrder({ profiles: [profile1, profile2] });
    const resolved = await labSubmissionsMod.resolveItemArtworkAssets(
      db,
      storage,
      await db('print_sales_orders').where({ id: multi.orderId }).first(),
      multi.snapshot
    );
    expect(resolved).toHaveLength(2);
    expect(resolved[0].asset.id).toBe(multi.artworkAssets[0].id);
    expect(resolved[1].asset.id).toBe(multi.artworkAssets[1].id);
  });

  test('portable export excludes print_lab_artwork_grants while retaining quotes and submissions', async () => {
    const { orderId, artworkVersion } = await seedSettledOrder();
    const svc = makeSvc();
    const quote = await svc.requestQuote(orderId, superAdmin, { connectionId: connA.id });
    await svc.releaseOrder(orderId, superAdmin, {
      connectionId: connA.id,
      mode: 'test',
      quoteId: quote.id,
      approvedTotalMinor: quote.totalMinor,
      approvedCurrency: quote.currency,
      artworkVersion,
      baseApiUrl: publicApiBaseUrl,
    });

    const exported = await require('../../src/services/picpeakExportService').createPicpeak({ includePhotos: false });
    try {
      const tables = Object.keys(exported.manifest.tables);
      expect(tables).not.toContain('print_lab_artwork_grants');
      expect(tables).toContain('print_lab_quotes');
      expect(tables).toContain('print_lab_submissions');
      expect(exported.manifest.tables.print_lab_quotes.rowCount).toBe(1);
      expect(exported.manifest.tables.print_lab_submissions.rowCount).toBe(1);
    } finally {
      await fs.rm(path.dirname(exported.filePath), { recursive: true, force: true });
    }
  });

  test('reconcileOne() and reconcileOrder() refuse to regress dispatched status to queued or cancelled', async () => {
    const { orderId, artworkVersion } = await seedSettledOrder();
    const svc = makeSvc();
    const quote = await svc.requestQuote(orderId, superAdmin, { connectionId: connA.id });
    const sub = await svc.releaseOrder(orderId, superAdmin, {
      connectionId: connA.id,
      mode: 'test',
      quoteId: quote.id,
      approvedTotalMinor: quote.totalMinor,
      approvedCurrency: quote.currency,
      artworkVersion,
      baseApiUrl: publicApiBaseUrl,
    });

    // Advance submission to dispatched locally while connector still reports stale queued/cancelled
    await db('print_lab_submissions').where({ id: sub.id }).update({
      status: 'dispatched',
      closed_at: new Date().toISOString(),
    });

    // reconcileOrder() excludes dispatched (non-reconcilable)
    await expect(svc.reconcileOrder(orderId, superAdmin)).rejects.toMatchObject({ statusCode: 404 });

    // Even direct reconcileOne({ force: true }) must refuse stale regression to queued or cancelled
    for (const staleStatus of ['queued', 'cancelled']) {
      const regSvc = labSubmissionsMod.createService({
        db,
        storage,
        timeoutMs: 5000,
        transport: async (urlString, opts) => {
          if (opts.method === 'GET' && urlString.includes(`/v1/submissions/${sub.id}`)) {
            return {
              status: 200,
              headers: { 'content-type': 'application/json' },
              body: Buffer.from(JSON.stringify({
                contractVersion: '1.0',
                mode: 'test',
                submissionId: sub.id,
                status: staleStatus,
                externalOrders: [],
                shipments: [],
                updatedAt: new Date().toISOString(),
              })),
            };
          }
          return localHttpTransport(urlString, opts);
        },
      });
      const result = await regSvc.reconcileOne({ submissionId: sub.id, force: true });
      expect(result.status).toBe('dispatched');
      expect(result.lastError).toMatch(/Ignored stale connector status regression/);
    }

    const row = await db('print_lab_submissions').where({ id: sub.id }).first();
    expect(row.status).toBe('dispatched');
    const regLogs = await db('activity_logs').where({ activity_type: 'print_lab_submission_regression_ignored' });
    expect(regLogs.length).toBeGreaterThanOrEqual(2);
  });

  test('releaseOrder() Phase B skips misleading activity log when reconcileOne() already transitioned out of submitting', async () => {
    const { orderId, artworkVersion } = await seedSettledOrder();
    const svc = makeSvc();
    const quote = await svc.requestQuote(orderId, superAdmin, { connectionId: connA.id });
    await db('activity_logs').del();

    let racedSubmissionId;
    const racingSvc = labSubmissionsMod.createService({
      db,
      storage,
      timeoutMs: 5000,
      transport: async (urlString, opts) => {
        if (opts.method === 'POST' && urlString.endsWith('/v1/submissions')) {
          const parsed = JSON.parse(opts.body.toString('utf8'));
          racedSubmissionId = parsed.submissionId;
          // Forward POST so fakeConnector stores it, then simulate worker reconciling before Phase B updates row
          await localHttpTransport(urlString, opts);
          await db('print_lab_submissions')
            .where({ id: racedSubmissionId })
            .update({ next_reconcile_at: new Date(Date.now() - 1000).toISOString() });
          await makeSvc().reconcileOne({ submissionId: racedSubmissionId });
          // Now return a late ambiguous 500 to Phase B
          return {
            status: 500,
            headers: { 'content-type': 'application/json' },
            body: Buffer.from(JSON.stringify({ code: 'LATE_FAIL', message: 'late timeout', mode: 'test' })),
          };
        }
        return localHttpTransport(urlString, opts);
      },
    });

    const result = await racingSvc.releaseOrder(orderId, superAdmin, {
      connectionId: connA.id,
      mode: 'test',
      quoteId: quote.id,
      approvedTotalMinor: quote.totalMinor,
      approvedCurrency: quote.currency,
      artworkVersion,
      baseApiUrl: publicApiBaseUrl,
    });

    expect(result.status).toBe('accepted');
    const uncertainLogs = await db('activity_logs').where({ activity_type: 'print_lab_submission_uncertain' });
    expect(uncertainLogs).toHaveLength(0);
    const reconciledLogs = await db('activity_logs').where({ activity_type: 'print_lab_submission_reconciled' });
    expect(reconciledLogs).toHaveLength(1);
  });

  test('reissueArtwork pushes validated links when artworkPush=true, rolls back new grants on failure, and falls back when false', async () => {
    const { orderId, artworkVersion } = await seedSettledOrder();
    const svc = makeSvc();
    const quote = await svc.requestQuote(orderId, superAdmin, { connectionId: connA.id });
    const sub = await svc.releaseOrder(orderId, superAdmin, {
      connectionId: connA.id,
      mode: 'test',
      quoteId: quote.id,
      approvedTotalMinor: quote.totalMinor,
      approvedCurrency: quote.currency,
      artworkVersion,
      baseApiUrl: publicApiBaseUrl,
    });
    expect(sub.status).toBe('accepted');

    // 1. Run LC.testConnection() against the fake connector so capabilities_json holds the
    //    real nested CapabilitiesResponse shape ({ ..., capabilities: { artworkPush: true, ... } }).
    const tested = await LC.testConnection(db, connA.id, { transport: localHttpTransport });
    expect(tested.ok).toBe(true);
    expect(tested.capabilities.capabilities.artworkPush).toBe(true);
    const storedRow = await db('print_lab_connections').where({ id: connA.id }).first();
    const storedCapabilities = JSON.parse(storedRow.capabilities_json);
    expect(storedCapabilities.capabilities.artworkPush).toBe(true);

    const oldGrants = await db('print_lab_artwork_grants').where({ submission_id: sub.id, revoked_at: null });
    expect(oldGrants.length).toBeGreaterThan(0);

    const pushed = await svc.reissueArtwork(orderId, superAdmin, {
      submissionId: sub.id,
      baseApiUrl: publicApiBaseUrl,
    });
    expect(pushed.pushedToLab).toBe(true);
    expect(pushed.grants.length).toBe(oldGrants.length);
    const pushRequests = fakeConnector.state.requests.filter(
      (r) => r.method === 'POST' && r.path === `/v1/submissions/${sub.id}/artwork`
    );
    expect(pushRequests.length).toBeGreaterThanOrEqual(1);
    const revokedOld = await db('print_lab_artwork_grants')
      .whereIn('id', oldGrants.map((g) => g.id))
      .whereNotNull('revoked_at');
    expect(revokedOld).toHaveLength(oldGrants.length);
    const activeAfterPush = await db('print_lab_artwork_grants').where({ submission_id: sub.id, revoked_at: null });
    expect(activeAfterPush).toHaveLength(oldGrants.length);

    // 2. Push failure rolls back only newly minted grants, keeping active grants intact.
    fakeConnector.setScenario('artwork_push_error');
    await expect(
      svc.reissueArtwork(orderId, superAdmin, { submissionId: sub.id, baseApiUrl: publicApiBaseUrl })
    ).rejects.toMatchObject({ code: 'ARTWORK_PUSH_FAILED' });
    const stillActive = await db('print_lab_artwork_grants').where({ submission_id: sub.id, revoked_at: null });
    expect(stillActive.map((g) => g.id).sort()).toEqual(activeAfterPush.map((g) => g.id).sort());
    fakeConnector.setScenario('clean_accept');

    // 3. Nested capabilities.artworkPush: false -> skips connector push, revokes previous grants,
    //    and returns links for manual forwarding.
    await db('print_lab_connections').where({ id: connA.id }).update({
      capabilities_json: JSON.stringify({
        ...storedCapabilities,
        capabilities: {
          ...storedCapabilities.capabilities,
          artworkPush: false,
        },
      }),
    });
    const pushCountBeforeFallback = fakeConnector.state.requests.filter(
      (r) => r.method === 'POST' && r.path === `/v1/submissions/${sub.id}/artwork`
    ).length;
    const fallback = await svc.reissueArtwork(orderId, superAdmin, {
      submissionId: sub.id,
      baseApiUrl: publicApiBaseUrl,
    });
    expect(fallback.pushedToLab).toBe(false);
    expect(fallback.grants.length).toBe(oldGrants.length);
    expect(fallback.grants[0].url).toContain('/api/print-sales/artwork/');
    const pushCountAfterFallback = fakeConnector.state.requests.filter(
      (r) => r.method === 'POST' && r.path === `/v1/submissions/${sub.id}/artwork`
    ).length;
    expect(pushCountAfterFallback).toBe(pushCountBeforeFallback);
    const revokedAfterFallback = await db('print_lab_artwork_grants')
      .whereIn('id', activeAfterPush.map((g) => g.id))
      .whereNotNull('revoked_at');
    expect(revokedAfterFallback).toHaveLength(activeAfterPush.length);
  });

  test('resolveSubmission rejects in-flight statuses, resolves uncertain submission, and unblocks eraseCustomer', async () => {
    const orderInfo = await seedSettledOrder();
    const svc = makeSvc();
    const quote = await svc.requestQuote(orderInfo.orderId, superAdmin, { connectionId: connA.id });
    const sub = await svc.releaseOrder(orderInfo.orderId, superAdmin, {
      connectionId: connA.id,
      mode: 'test',
      quoteId: quote.id,
      approvedTotalMinor: quote.totalMinor,
      approvedCurrency: quote.currency,
      artworkVersion: orderInfo.artworkVersion,
      baseApiUrl: publicApiBaseUrl,
    });
    expect(sub.status).toBe('accepted');

    // In-flight accepted and submitting submissions must be refused.
    await expect(
      svc.resolveSubmission(orderInfo.orderId, superAdmin, { submissionId: sub.id, note: 'Too early' })
    ).rejects.toMatchObject({ statusCode: 409 });

    await db('print_lab_submissions').where({ id: sub.id }).update({ status: 'submitting' });
    await expect(
      svc.resolveSubmission(orderInfo.orderId, superAdmin, { submissionId: sub.id, note: 'Still submitting' })
    ).rejects.toMatchObject({ statusCode: 409 });

    // Close prior test orders/submissions on seeded.customerId so only this
    // uncertain submission blocks eraseCustomer.
    await db('print_sales_orders')
      .where({ customer_account_id: seeded.customerId })
      .whereNotIn('status', ['cancelled', 'dispatched', 'resolved'])
      .update({ status: 'resolved' });
    await db('print_lab_submissions')
      .whereNot({ id: sub.id })
      .whereIn('status', labSubmissionsMod.NON_TERMINAL_SUBMISSION_STATUSES)
      .update({ status: 'resolved', closed_at: new Date().toISOString() });

    // Move to uncertain: erasure is blocked specifically by the uncertain API submission.
    await db('print_lab_submissions').where({ id: sub.id }).update({
      status: 'uncertain',
      next_reconcile_at: null,
    });
    await expect(
      db.transaction((tx) => fulfilmentMod.eraseCustomer(tx, seeded.customerId))
    ).rejects.toThrow(/Resolve active or uncertain print lab API submissions/i);

    const resolved = await svc.resolveSubmission(orderInfo.orderId, superAdmin, {
      submissionId: sub.id,
      note: 'Lab confirmed order was never received and will not ship.',
    });
    expect(resolved.status).toBe('resolved');
    expect(resolved.closedAt).toBeTruthy();

    const activeGrants = await db('print_lab_artwork_grants').where({ submission_id: sub.id, revoked_at: null });
    expect(activeGrants).toHaveLength(0);

    const resolveLog = await db('activity_logs')
      .where({ activity_type: 'print_lab_submission_resolved' })
      .orderBy('id', 'desc')
      .first();
    expect(resolveLog).toBeTruthy();

    // Now GDPR customer erasure succeeds.
    await expect(
      db.transaction((tx) => fulfilmentMod.eraseCustomer(tx, seeded.customerId))
    ).resolves.toBeUndefined();
    const erasedOrder = await db('print_sales_orders').where({ id: orderInfo.orderId }).first();
    expect(erasedOrder.contact).toBeNull();
  });
});
