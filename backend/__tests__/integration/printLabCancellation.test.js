'use strict';

const crypto = require('crypto');
const fs = require('fs').promises;
const http = require('http');
const os = require('os');
const path = require('path');
const {
  bootCrmDb,
  seedMinimal,
  assignAdminRole,
} = require('./helpers/crmDb');
const contract = require('../../src/services/printSales/connectorContract');
const { createFakeConnector } = require('../../src/services/printSales/__fixtures__/fakeConnector');
const V = require('../../src/services/albumProducts/validation');

const uuid = () => crypto.randomUUID();
const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');

const OUTBOUND_SECRET = 'cancel-test-outbound-secret-0123456789';
const WEBHOOK_SECRET = 'cancel-test-webhook-secret-fedcba987654';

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
          resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) });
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

let db;
let cleanup;
let storage;
let seeded;
let superAdmin;
let labSubmissionsMod;
let LC;
let invoiceIdentity;
let conn;
let tmpDir;

beforeAll(async () => {
  process.env.PRINT_LAB_ENCRYPTION_KEY = 'print-lab-cancel-test-enc-key-v1';
  ({ db, cleanup } = await bootCrmDb());

  labSubmissionsMod = require('../../src/services/printSales/labSubmissions');
  LC = require('../../src/services/printSales/labConnections');
  ({ invoiceIdentity } = require('../../src/services/printSales/orders'));

  const Local = require('../../src/services/storage/LocalFsStorage');
  tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'picpeak-lab-cancel-'));
  storage = new Local({ root: tmpDir });
  await storage.init();
  require('../../src/services/storage').setStorageForTesting(storage);

  seeded = await seedMinimal(db);
  await assignAdminRole(db, seeded.adminId, 'super_admin');
  superAdmin = { id: seeded.adminId, roleName: 'super_admin' };
  const [evInsert] = await db('events').insert({
    slug: `cancel-ev-${uuid().slice(0, 8)}`,
    event_name: 'Cancel Test Gallery',
    event_type: 'wedding',
    event_date: '2026-12-01',
    host_email: 'host@example.com',
    admin_email: 'admin@example.com',
    password_hash: 'unused',
    share_link: `https://example.com/${uuid().slice(0, 8)}`,
    created_by: superAdmin.id,
    created_at: new Date().toISOString(),
  }).returning('id');
  seeded.eventId = evInsert?.id ?? evInsert;

  conn = await LC.createConnection(db, {
    name: 'Cancel Test Lab',
    mode: 'test',
    baseUrl: 'https://connector.invalid',
    secretSource: 'encrypted_db',
    outboundSecret: OUTBOUND_SECRET,
    webhookSecret: WEBHOOK_SECRET,
  }, superAdmin);
  await db('print_lab_connections').where({ id: conn.id }).update({
    capabilities_json: JSON.stringify({
      contractVersion: '1.0',
      mode: 'test',
      providerLabel: 'Cancel Test Lab',
      capabilities: {
        quote: true,
        cancel: true,
        statusPoll: true,
        requireSignedArtworkFetch: false,
        maxArtworkBytes: 50_000_000,
        formats: ['jpeg'],
        colourSpaces: ['srgb'],
        addressFields: ['name', 'line1', 'city', 'postalCode', 'country'],
      },
      webhookEvents: [...contract.WEBHOOK_EVENT_TYPES],
    }),
  });
});

afterAll(async () => {
  jest.restoreAllMocks();
  if (tmpDir) await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  if (cleanup) await cleanup();
});

async function seedOrderAndSubmission({ invoiceStatus = 'paid', submissionStatus = 'accepted' } = {}) {
  const orderId = uuid();
  const now = new Date().toISOString();
  const invIds = await db('invoices').insert({
    invoice_number: `INV-C-${orderId.slice(0, 6)}`,
    customer_account_id: seeded.customerId,
    event_id: seeded.eventId,
    currency: 'EUR',
    status: invoiceStatus,
    net_amount_minor: 2000,
    vat_amount_minor: 460,
    vat_rate: 23,
    vat_code: 'IE_STD',
    shipping_amount_minor: 500,
    total_amount_minor: 2960,
    paid_amount_minor: invoiceStatus === 'paid' ? 2960 : 0,
    issue_date: '2026-12-01',
    due_date: '2026-12-15',
    created_at: now,
    updated_at: now,
  }).returning('id');
  const invoiceId = invIds[0]?.id ?? invIds[0];
  const invoice = await db('invoices').where({ id: invoiceId }).first();
  const invHash = await invoiceIdentity(db, invoice);

  const contact = {
    delivery: { name: 'Buyer', line1: '1 Main St', city: 'Dublin', postalCode: 'D01', country: 'IE' },
    buyerEmail: 'buyer@example.com',
  };
  const snapshot = {
    currency: 'EUR',
    netMinor: 2000,
    vatMinor: 460,
    totalMinor: 2960,
    contactHash: V.hash(contact),
    items: [{ photoId: 1, quantity: 1 }],
  };
  const serial = JSON.stringify(snapshot);
  const artworkVersion = sha256(`art-${orderId}`);

  await db('print_sales_orders').insert({
    id: orderId,
    request_hash: sha256(`req-${orderId}`),
    event_id: seeded.eventId,
    customer_account_id: seeded.customerId,
    created_by_admin_id: superAdmin.id,
    status: 'accepted',
    render_status: 'ready',
    snapshot: serial,
    snapshot_hash: V.hash(serial),
    contact: JSON.stringify(contact),
    invoice_id: invoiceId,
    invoice_hash: invHash,
    artwork_version: artworkVersion,
    reviewed_version: artworkVersion,
    accepted_at: now,
    created_at: now,
    expires_at: new Date(Date.now() + 86400_000).toISOString(),
  });

  const subId = uuid();
  await db('print_lab_submissions').insert({
    id: subId,
    order_id: orderId,
    connection_id: conn.id,
    mode: 'test',
    idempotency_key: sha256(`idem-${subId}`),
    status: submissionStatus,
    snapshot_hash: V.hash(serial),
    artwork_version: artworkVersion,
    reviewed_version: artworkVersion,
    mapping_snapshot_json: '[]',
    mapping_hash: sha256(`map-${subId}`),
    quote_currency: 'EUR',
    quote_total_minor: 1500,
    recipient_hash: V.hash(contact.delivery),
    request_payload_hash: sha256(`p-${subId}`),
    created_at: now,
    submitted_at: now,
    accepted_at: now,
  });

  return { orderId, invoiceId, subId };
}

describe('print lab cancellation & strict billing separation', () => {
  test('confirmed cancellation revokes artwork grants and leaves customer invoice paid/untouched', async () => {
    const { orderId, invoiceId, subId } = await seedOrderAndSubmission();
    const extOrderId = `ext-cancel-${uuid().slice(0, 6)}`;
    const now = new Date().toISOString();
    const extRef = uuid();
    await db('print_lab_external_orders').insert({
      id: extRef,
      submission_id: subId,
      connection_id: conn.id,
      external_order_id: extOrderId,
      status: 'accepted',
      raw_provider_status: 'LAB_ACCEPTED',
      created_at: now,
      updated_at: now,
    });
    const assetId = uuid();
    await db('print_sales_assets').insert({
      id: assetId,
      order_id: orderId,
      storage_key: `.print-sales/${orderId}/${assetId}.jpg`,
      sha256: sha256('img'),
      size: 100,
      kind: 'artwork',
      created_at: now,
    });
    await db('print_lab_artwork_grants').insert({
      id: uuid(),
      token_digest: sha256(`tok-${subId}`),
      order_id: orderId,
      submission_id: subId,
      asset_id: assetId,
      connection_id: conn.id,
      order_item_index: 0,
      quantity: 1,
      artwork_version: sha256(`art-${orderId}`),
      sha256: sha256('img'),
      size: 100,
      mime_type: 'image/jpeg',
      expires_at: new Date(Date.now() + 3600_000).toISOString(),
      created_at: now,
    });

    const svc = labSubmissionsMod.createService({
      db,
      storage,
      transport: async () => ({
        status: 200,
        headers: {},
        body: Buffer.from(JSON.stringify({
          contractVersion: '1.0',
          mode: 'test',
          submissionId: subId,
          status: 'cancelled',
          affectedExternalOrders: [extOrderId],
        })),
      }),
    });

    const result = await svc.cancelOrder(orderId, superAdmin, { submissionId: subId, reason: 'Paper stockout' });
    expect(result.outcome).toBe('cancelled');
    expect(result.submission.status).toBe('cancelled');

    const grantRow = await db('print_lab_artwork_grants').where({ submission_id: subId }).first();
    expect(grantRow.revoked_at).toBeTruthy();

    const eoRow = await db('print_lab_external_orders').where({ id: extRef }).first();
    expect(eoRow.status).toBe('cancelled');

    // Invoice MUST remain paid and completely untouched!
    const invAfter = await db('invoices').where({ id: invoiceId }).first();
    expect(invAfter.status).toBe('paid');
    expect(Number(invAfter.paid_amount_minor)).toBe(2960);
    expect(Number(invAfter.total_amount_minor)).toBe(2960);
  });

  test('refused cancellation records cancel_refused with provider reason and leaves invoice untouched', async () => {
    const { orderId, invoiceId, subId } = await seedOrderAndSubmission();
    const svc = labSubmissionsMod.createService({
      db,
      storage,
      transport: async () => ({
        status: 200,
        headers: {},
        body: Buffer.from(JSON.stringify({
          contractVersion: '1.0',
          mode: 'test',
          submissionId: subId,
          status: 'refused',
          reason: 'Printing has already begun',
          affectedExternalOrders: [],
        })),
      }),
    });

    const result = await svc.cancelOrder(orderId, superAdmin, { submissionId: subId });
    expect(result.outcome).toBe('refused');
    expect(result.reason).toBe('Printing has already begun');
    expect(result.submission.status).toBe('cancel_refused');
    expect(result.submission.lastError).toContain('Printing has already begun');

    const invAfter = await db('invoices').where({ id: invoiceId }).first();
    expect(invAfter.status).toBe('paid');
  });

  test('native invoice Storno/cancellation does NOT mark lab submission cancelled', async () => {
    const { invoiceId, subId } = await seedOrderAndSubmission();
    await db('invoices').where({ id: invoiceId }).update({ status: 'cancelled' });

    const subAfter = await db('print_lab_submissions').where({ id: subId }).first();
    expect(subAfter.status).toBe('accepted');
    expect(subAfter.closed_at).toBeNull();
  });

  test('refuses cancellation when connection lacks cancel capability', async () => {
    const { orderId, subId } = await seedOrderAndSubmission();
    const prevCaps = (await db('print_lab_connections').where({ id: conn.id }).first()).capabilities_json;
    const parsed = JSON.parse(prevCaps);
    parsed.capabilities.cancel = false;
    await db('print_lab_connections').where({ id: conn.id }).update({ capabilities_json: JSON.stringify(parsed) });

    try {
      const svc = labSubmissionsMod.createService({ db, storage, transport: localHttpTransport });
      await expect(svc.cancelOrder(orderId, superAdmin, { submissionId: subId }))
        .rejects.toThrow(/does not support API cancellation/);
    } finally {
      await db('print_lab_connections').where({ id: conn.id }).update({ capabilities_json: prevCaps });
    }
  });

  test('cancel_pending records cancel_requested even when connection is disabled', async () => {
    const { orderId, subId } = await seedOrderAndSubmission();
    await LC.disableConnection(db, conn.id);
    try {
      const svc = labSubmissionsMod.createService({
        db,
        storage,
        transport: async () => ({
          status: 200,
          headers: {},
          body: Buffer.from(JSON.stringify({
            contractVersion: '1.0',
            mode: 'test',
            submissionId: subId,
            status: 'cancel_pending',
            affectedExternalOrders: [],
          })),
        }),
      });
      const result = await svc.cancelOrder(orderId, superAdmin, { submissionId: subId });
      expect(result.outcome).toBe('cancel_pending');
      expect(result.submission.status).toBe('cancel_requested');
      expect(result.submission.nextReconcileAt).toBeTruthy();
    } finally {
      await LC.reactivateConnection(db, conn.id);
    }
  });

  // Smoke-verify fakeConnector cancel endpoint compatibility too.
  test('works end-to-end against fakeConnector cancel_confirmed', async () => {
    const fake = createFakeConnector({
      mode: 'test',
      outboundSecret: OUTBOUND_SECRET,
      webhookSecret: WEBHOOK_SECRET,
    });
    const baseUrl = await fake.start();
    try {
      await db('print_lab_connections').where({ id: conn.id }).update({ base_url: baseUrl });
      const { orderId, subId } = await seedOrderAndSubmission();
      const client = require('../../src/services/printSales/connectorClient').createConnectorClient({
        baseUrl,
        mode: 'test',
        outboundSecret: OUTBOUND_SECRET,
        transport: localHttpTransport,
      });
      await client.submitOrder({
        contractVersion: '1.0',
        submissionId: subId,
        orderId,
        mode: 'test',
        snapshotHash: sha256('s'),
        artworkVersion: sha256('a'),
        recipient: { name: 'Buyer', line1: '1 St', city: 'Dublin', postalCode: 'D01', country: 'IE' },
        shippingServiceCode: 'STD',
        items: [{
          orderItemIndex: 0,
          quantity: 1,
          externalProductCode: 'PRINT-10X15-LUSTRE',
          externalOptions: {},
          artwork: {
            url: 'https://picpeak.example/api/print-sales/artwork/tok',
            expiresAt: new Date(Date.now() + 3600_000).toISOString(),
            sha256: sha256('bytes'),
            sizeBytes: 1024,
            mimeType: 'image/jpeg',
            widthPx: 1200,
            heightPx: 1800,
            widthMm: 100,
            heightMm: 150,
            dpi: 300,
            colourSpace: 'srgb',
          },
        }],
      }, { idempotencyKey: 'idem-cancel-fake-123456' });

      const svc = labSubmissionsMod.createService({ db, storage, transport: localHttpTransport });
      const res = await svc.cancelOrder(orderId, superAdmin, { submissionId: subId, reason: 'Changed mind' });
      expect(res.outcome).toBe('cancelled');
      expect(res.submission.status).toBe('cancelled');
    } finally {
      await fake.stop();
    }
  });

  test('split-order cancelOrder() only cancels line allocations for affectedExternalOrders', async () => {
    const { orderId, subId } = await seedOrderAndSubmission();
    const now = new Date().toISOString();
    const extAffectedId = `ext-aff-${uuid().slice(0, 6)}`;
    const extUnaffectedId = `ext-keep-${uuid().slice(0, 6)}`;
    const refAffected = uuid();
    const refUnaffected = uuid();

    await db('print_lab_external_orders').insert([
      {
        id: refAffected,
        submission_id: subId,
        connection_id: conn.id,
        external_order_id: extAffectedId,
        status: 'accepted',
        raw_provider_status: 'LAB_ACCEPTED',
        created_at: now,
        updated_at: now,
      },
      {
        id: refUnaffected,
        submission_id: subId,
        connection_id: conn.id,
        external_order_id: extUnaffectedId,
        status: 'in_production',
        raw_provider_status: 'LAB_PRINTING',
        created_at: now,
        updated_at: now,
      },
    ]);
    await db('print_lab_line_allocations').insert([
      {
        id: uuid(),
        submission_id: subId,
        external_order_ref: refAffected,
        order_item_index: 0,
        quantity: 1,
        status: 'allocated',
        raw_status: 'QUEUED',
        updated_at: now,
      },
      {
        id: uuid(),
        submission_id: subId,
        external_order_ref: refUnaffected,
        order_item_index: 1,
        quantity: 1,
        status: 'in_production',
        raw_status: 'PRINTING',
        updated_at: now,
      },
    ]);

    const svc = labSubmissionsMod.createService({
      db,
      storage,
      transport: async () => ({
        status: 200,
        headers: {},
        body: Buffer.from(JSON.stringify({
          contractVersion: '1.0',
          mode: 'test',
          submissionId: subId,
          status: 'cancelled',
          affectedExternalOrders: [extAffectedId],
        })),
      }),
    });

    const result = await svc.cancelOrder(orderId, superAdmin, { submissionId: subId, reason: 'Partial cancel' });
    expect(result.outcome).toBe('cancelled');

    const affectedAlloc = await db('print_lab_line_allocations').where({ external_order_ref: refAffected }).first();
    const unaffectedAlloc = await db('print_lab_line_allocations').where({ external_order_ref: refUnaffected }).first();
    const affectedEo = await db('print_lab_external_orders').where({ id: refAffected }).first();
    const unaffectedEo = await db('print_lab_external_orders').where({ id: refUnaffected }).first();

    expect(affectedEo.status).toBe('cancelled');
    expect(affectedAlloc.status).toBe('cancelled');
    expect(unaffectedEo.status).toBe('in_production');
    expect(unaffectedAlloc.status).toBe('in_production');
  });

  test('background reconcileOne() picks up cancel_requested submissions', async () => {
    const { subId } = await seedOrderAndSubmission({ submissionStatus: 'cancel_requested' });
    expect(labSubmissionsMod.RECONCILABLE_STATUSES).toContain('cancel_requested');

    // Clear any earlier due rows so background sweep deterministically claims subId.
    await db('print_lab_submissions').whereNot({ id: subId }).update({ next_reconcile_at: null, status: 'accepted' });
    await db('print_lab_submissions').where({ id: subId }).update({
      next_reconcile_at: new Date(Date.now() - 10_000).toISOString(),
    });

    const svc = labSubmissionsMod.createService({
      db,
      storage,
      transport: async () => ({
        status: 200,
        headers: {},
        body: Buffer.from(JSON.stringify({
          contractVersion: '1.0',
          mode: 'test',
          submissionId: subId,
          status: 'cancelled',
          externalOrders: [],
          shipments: [],
          rawProviderStatus: 'LAB_CANCELLED',
          updatedAt: new Date().toISOString(),
        })),
      }),
    });

    const reconciled = await svc.reconcileOne();
    expect(reconciled).not.toBeNull();
    expect(reconciled.id).toBe(subId);
    expect(reconciled.status).toBe('cancelled');
  });
});
