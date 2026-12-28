'use strict';

const crypto = require('crypto');
const request = require('supertest');
const {
  bootCrmDb,
  seedMinimal,
  assignAdminRole,
  buildRouteApp,
} = require('../integration/helpers/crmDb');
const { digestCapabilityToken } = require('../../src/utils/capabilityToken');
const contract = require('../../src/services/printSales/connectorContract');

const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
const uuid = () => crypto.randomUUID();

let db;
let cleanup;
let storage;
let grants;
let labSecrets;
let publicApp;
let seeded;
let superAdmin;
let otherAdmin;
let connectionId;
let signedConnectionId;
let orderId;
let claim;
let artworkAsset;
let sourceAsset;
let packAsset;
let sheetAsset;
let artworkBytes;
let artworkVersion;
let submissionId;
const OUTBOUND_SECRET = 'test-artwork-outbound-secret-0123456789';
const WEBHOOK_SECRET = 'test-artwork-webhook-secret-9876543210';

beforeAll(async () => {
  process.env.PRINT_LAB_ENCRYPTION_KEY = 'print-lab-artwork-grants-test-key-v1';
  ({ db, cleanup } = await bootCrmDb());

  grants = require('../../src/services/printSales/artworkGrants');
  labSecrets = require('../../src/services/printSales/labSecrets');

  const Local = require('../../src/services/storage/LocalFsStorage');
  storage = new Local({ root: process.env.STORAGE_PATH });
  await storage.init();
  require('../../src/services/storage').setStorageForTesting(storage);

  seeded = await seedMinimal(db);
  await assignAdminRole(db, seeded.adminId, 'super_admin');
  superAdmin = { id: seeded.adminId, roleName: 'super_admin' };

  const [otherRow] = await db('admin_users')
    .insert({
      username: 'other-admin',
      email: 'other@example.test',
      password_hash: 'x',
      is_active: true,
    })
    .returning('id');
  otherAdmin = { id: otherRow?.id ?? otherRow, roleName: 'staff' };

  publicApp = buildRouteApp('/api/print-sales/artwork', require('../../src/routes/publicPrintArtwork'));
});

afterAll(async () => {
  if (cleanup) await cleanup();
});

async function seedOrderFixture({ requireSignedArtworkFetch = false } = {}) {
  const now = new Date().toISOString();
  const connId = uuid();
  await db('print_lab_connections').insert({
    id: connId,
    name: requireSignedArtworkFetch ? 'Signed Connector' : 'Direct Connector',
    mode: 'test',
    status: 'active',
    contract_version: '1.0',
    base_url: 'https://connector.example.test',
    secret_source: 'encrypted_db',
    secret_env_name: null,
    outbound_secret_enc: labSecrets.encryptForConnection({
      connectionId: connId,
      mode: 'test',
      purpose: 'outbound',
      secret: OUTBOUND_SECRET,
    }),
    webhook_secret_enc: labSecrets.encryptForConnection({
      connectionId: connId,
      mode: 'test',
      purpose: 'webhook',
      secret: WEBHOOK_SECRET,
    }),
    capabilities_json: JSON.stringify({
      contractVersion: '1.0',
      mode: 'test',
      providerLabel: 'Test Lab',
      capabilities: {
        quote: true,
        cancel: true,
        statusPoll: true,
        requireSignedArtworkFetch,
        maxArtworkBytes: 50 * 1024 * 1024,
        formats: ['jpeg', 'png', 'tiff'],
        colourSpaces: ['srgb'],
        addressFields: ['name', 'line1', 'city', 'postalCode', 'country'],
      },
      webhookEvents: ['submission.accepted'],
    }),
    created_by_admin_id: superAdmin.id,
    created_at: now,
    updated_at: now,
  });

  if (requireSignedArtworkFetch) {
    signedConnectionId = connId;
    return connId;
  }

  connectionId = connId;
  orderId = uuid();
  claim = uuid();
  artworkBytes = Buffer.from('fake-jpeg-production-artwork-bytes-for-grant-tests');
  const sourceBytes = Buffer.from('gallery-original-secret-bytes');
  const packBytes = Buffer.from('studio-pack-zip-bytes');
  const sheetBytes = Buffer.from('studio-sheet-pdf-bytes');

  const artId = uuid();
  const srcId = uuid();
  const pkId = uuid();
  const shId = uuid();

  artworkAsset = {
    id: artId,
    order_id: orderId,
    storage_key: `.print-sales/${orderId}/${artId}.jpg`,
    sha256: sha256(artworkBytes),
    size: artworkBytes.length,
    kind: 'artwork',
    claim,
    created_at: now,
  };
  sourceAsset = {
    id: srcId,
    order_id: orderId,
    storage_key: `.print-sales/${orderId}/${srcId}.bin`,
    sha256: sha256(sourceBytes),
    size: sourceBytes.length,
    kind: 'source',
    claim: null,
    created_at: now,
  };
  packAsset = {
    id: pkId,
    order_id: orderId,
    storage_key: `.print-sales/${orderId}/${pkId}.zip`,
    sha256: sha256(packBytes),
    size: packBytes.length,
    kind: 'pack',
    claim,
    created_at: now,
  };
  sheetAsset = {
    id: shId,
    order_id: orderId,
    storage_key: `.print-sales/${orderId}/${shId}.pdf`,
    sha256: sha256(sheetBytes),
    size: sheetBytes.length,
    kind: 'sheet',
    claim,
    created_at: now,
  };

  await storage.put(artworkAsset.storage_key, artworkBytes);
  await storage.put(sourceAsset.storage_key, sourceBytes);
  await storage.put(packAsset.storage_key, packBytes);
  await storage.put(sheetAsset.storage_key, sheetBytes);

  const orderedForVersion = [artworkAsset, packAsset, sheetAsset].sort((a, b) => a.id.localeCompare(b.id));
  const V = require('../../src/services/albumProducts/validation');
  artworkVersion = V.hash(orderedForVersion.map((a) => ({ id: a.id, sha256: a.sha256, size: a.size })));

  await db('print_sales_orders').insert({
    id: orderId,
    request_hash: sha256(orderId),
    event_id: seeded.eventId,
    customer_account_id: seeded.customerId,
    created_by_admin_id: superAdmin.id,
    status: 'accepted',
    render_status: 'ready',
    claim,
    artwork_version: artworkVersion,
    reviewed_version: artworkVersion,
    accepted_at: now,
    created_at: now,
    expires_at: new Date(Date.now() + 3600_000).toISOString(),
  });
  await db('print_sales_assets').insert([artworkAsset, sourceAsset, packAsset, sheetAsset]);

  submissionId = uuid();
  await db('print_lab_submissions').insert({
    id: submissionId,
    order_id: orderId,
    connection_id: connectionId,
    mode: 'test',
    idempotency_key: sha256(`idem:${submissionId}`),
    status: 'accepted',
    snapshot_hash: sha256('snap'),
    artwork_version: artworkVersion,
    reviewed_version: artworkVersion,
    mapping_snapshot_json: '[]',
    mapping_hash: sha256('map'),
    quote_currency: 'EUR',
    quote_total_minor: 1000,
    recipient_hash: sha256('rec'),
    request_payload_hash: sha256('req'),
    created_at: now,
    submitted_at: now,
    accepted_at: now,
  });

  return connId;
}

beforeEach(async () => {
  await db('print_lab_artwork_grants').del();
  await db('print_lab_submissions').del();
  await db('print_lab_quotes').del();
  await db('print_lab_profile_mappings').del();
  await db('print_lab_connections').del();
  await db('print_sales_assets').del();
  await db('print_sales_orders').del();
  await seedOrderFixture({ requireSignedArtworkFetch: false });
  await seedOrderFixture({ requireSignedArtworkFetch: true });
});

describe('printLabArtworkGrants', () => {
  test('stores only token_digest, bounds TTL (default 24h, max 72h), and serves verified bytes with headers', async () => {
    const issued = await db.transaction((tx) =>
      grants.issueGrantsInTx(tx, {
        orderId,
        submissionId,
        connectionId,
        artworkVersion,
        items: [{ orderItemIndex: 0, quantity: 2, asset: artworkAsset, mimeType: 'image/jpeg' }],
        baseApiUrl: 'https://studio.example.test/api',
      })
    );

    expect(issued.grants).toHaveLength(1);
    const { token, grantId } = issued.grants[0];
    expect(Buffer.from(token, 'base64url').length).toBe(32); // 256-bit

    const ttlMs = Date.parse(issued.expiresAt) - Date.now();
    expect(ttlMs).toBeGreaterThan(23 * 3600_000);
    expect(ttlMs).toBeLessThanOrEqual(24 * 3600_000 + 5000);

    const dbRow = await db('print_lab_artwork_grants').where({ id: grantId }).first();
    expect(dbRow.token_digest).toBe(digestCapabilityToken(token));
    expect(JSON.stringify(dbRow)).not.toContain(token);
    expect(dbRow.order_item_index).toBe(0);
    expect(dbRow.quantity).toBe(2);
    expect(dbRow.artwork_version).toBe(artworkVersion);
    expect(dbRow.sha256).toBe(artworkAsset.sha256);

    // HEAD returns metadata without incrementing download_count
    const headRes = await request(publicApp).head(`/api/print-sales/artwork/${token}`).expect(200);
    expect(headRes.headers['cache-control']).toContain('no-store');
    expect(headRes.headers['x-content-sha256']).toBe(artworkAsset.sha256);
    expect(headRes.headers.etag).toBe(`"${artworkAsset.sha256}"`);
    expect(headRes.headers['content-length']).toBe(String(artworkBytes.length));
    expect(headRes.headers['content-type']).toBe('image/jpeg');
    expect((await db('print_lab_artwork_grants').where({ id: grantId }).first()).download_count).toBe(0);

    // GET streams exact bytes and increments download_count
    const getRes = await request(publicApp)
      .get(`/api/print-sales/artwork/${token}`)
      .buffer(true)
      .parse((res, cb) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => cb(null, Buffer.concat(chunks)));
      })
      .expect(200);
    expect(getRes.body.equals(artworkBytes)).toBe(true);
    expect(getRes.headers['cache-control']).toContain('no-store');

    const afterGet = await db('print_lab_artwork_grants').where({ id: grantId }).first();
    expect(afterGet.download_count).toBe(1);
    expect(afterGet.last_downloaded_at).toBeTruthy();

    // TTL above 72h is clamped to 72h
    const clamped = await db.transaction((tx) =>
      grants.issueGrantsInTx(tx, {
        orderId,
        submissionId,
        connectionId,
        artworkVersion,
        items: [{ orderItemIndex: 0, quantity: 1, asset: artworkAsset, mimeType: 'image/jpeg' }],
        ttlMs: 200 * 3600_000,
        baseApiUrl: 'https://studio.example.test/api',
      })
    );
    const clampedMs = Date.parse(clamped.expiresAt) - Date.now();
    expect(clampedMs).toBeLessThanOrEqual(grants.MAX_TTL_MS + 1000);
    expect(clampedMs).toBeGreaterThan(71 * 3600_000);
  });

  test('rejects invalid, expired, revoked, non-artwork, and unready order grants', async () => {
    await request(publicApp).get('/api/print-sales/artwork/too-short').expect(404);
    await request(publicApp).get(`/api/print-sales/artwork/${grants.generateToken()}`).expect(404);

    // Cannot issue grants for source, pack, or sheet assets
    for (const badAsset of [sourceAsset, packAsset, sheetAsset]) {
      await expect(
        db.transaction((tx) =>
          grants.issueGrantsInTx(tx, {
            orderId,
            submissionId,
            connectionId,
            artworkVersion,
            items: [{ orderItemIndex: 0, quantity: 1, asset: badAsset, mimeType: 'application/octet-stream' }],
            baseApiUrl: 'https://studio.example.test/api',
          })
        )
      ).rejects.toMatchObject({ statusCode: 409 });
    }

    const issued = await db.transaction((tx) =>
      grants.issueGrantsInTx(tx, {
        orderId,
        submissionId,
        connectionId,
        artworkVersion,
        items: [{ orderItemIndex: 0, quantity: 1, asset: artworkAsset, mimeType: 'image/jpeg' }],
        baseApiUrl: 'https://studio.example.test/api',
      })
    );
    const { token, grantId } = issued.grants[0];

    // Non-ready order returns 404
    await db('print_sales_orders').where({ id: orderId }).update({ render_status: 'running' });
    await request(publicApp).get(`/api/print-sales/artwork/${token}`).expect(404);
    await db('print_sales_orders').where({ id: orderId }).update({ render_status: 'ready' });

    // Expired token returns 410
    await db('print_lab_artwork_grants')
      .where({ id: grantId })
      .update({ expires_at: new Date(Date.now() - 10_000).toISOString() });
    await request(publicApp).get(`/api/print-sales/artwork/${token}`).expect(410);

    // Revoked token returns 410
    await db('print_lab_artwork_grants')
      .where({ id: grantId })
      .update({
        expires_at: new Date(Date.now() + 3600_000).toISOString(),
        revoked_at: new Date().toISOString(),
      });
    await request(publicApp).get(`/api/print-sales/artwork/${token}`).expect(410);

    // Even if a DB row pointed directly at a source/sheet/pack asset, route refuses with 404
    for (const forbidden of [sourceAsset, packAsset, sheetAsset]) {
      const forgedToken = grants.generateToken();
      await db('print_lab_artwork_grants').insert({
        id: uuid(),
        token_digest: digestCapabilityToken(forgedToken),
        order_id: orderId,
        submission_id: submissionId,
        asset_id: forbidden.id,
        connection_id: connectionId,
        order_item_index: 0,
        quantity: 1,
        artwork_version: artworkVersion,
        sha256: forbidden.sha256,
        size: forbidden.size,
        mime_type: 'image/jpeg',
        expires_at: new Date(Date.now() + 3600_000).toISOString(),
        created_at: new Date().toISOString(),
      });
      await request(publicApp).get(`/api/print-sales/artwork/${forgedToken}`).expect(404);
    }
  });

  test('enforces HMAC header verification when requireSignedArtworkFetch is enabled on connection', async () => {
    const signedSubId = uuid();
    // Mark prior active submission as resolved so partial UNIQUE active-order index allows a new one.
    await db('print_lab_submissions').where({ id: submissionId }).update({ status: 'resolved', closed_at: new Date().toISOString() });
    await db('print_lab_submissions').insert({
      id: signedSubId,
      order_id: orderId,
      connection_id: signedConnectionId,
      mode: 'test',
      idempotency_key: sha256(`idem:${signedSubId}`),
      status: 'accepted',
      snapshot_hash: sha256('snap'),
      artwork_version: artworkVersion,
      reviewed_version: artworkVersion,
      mapping_snapshot_json: '[]',
      mapping_hash: sha256('map'),
      quote_currency: 'EUR',
      quote_total_minor: 1000,
      recipient_hash: sha256('rec'),
      request_payload_hash: sha256('req'),
      created_at: new Date().toISOString(),
    });

    const issued = await db.transaction((tx) =>
      grants.issueGrantsInTx(tx, {
        orderId,
        submissionId: signedSubId,
        connectionId: signedConnectionId,
        artworkVersion,
        items: [{ orderItemIndex: 0, quantity: 1, asset: artworkAsset, mimeType: 'image/jpeg' }],
        baseApiUrl: 'https://studio.example.test/api',
      })
    );
    const { token } = issued.grants[0];

    // Missing header -> 401
    await request(publicApp).get(`/api/print-sales/artwork/${token}`).expect(401);

    // Wrong secret -> 401
    await request(publicApp)
      .get(`/api/print-sales/artwork/${token}`)
      .set(contract.SIGNATURE_HEADER, contract.signConnectorPayload(`GET /api/print-sales/artwork/${token}`, 'wrong-secret-0123456789'))
      .expect(401);

    // Outbound secret over empty body must now be rejected -> 401
    await request(publicApp)
      .get(`/api/print-sales/artwork/${token}`)
      .set(contract.SIGNATURE_HEADER, contract.signConnectorPayload('', OUTBOUND_SECRET))
      .expect(401);

    // Stale timestamp -> 401
    const staleTs = Math.floor(Date.now() / 1000) - 900;
    await request(publicApp)
      .get(`/api/print-sales/artwork/${token}`)
      .set(contract.SIGNATURE_HEADER, contract.signConnectorPayload(`GET /api/print-sales/artwork/${token}`, WEBHOOK_SECRET, staleTs))
      .expect(401);

    // Valid webhookSecret signature bound to method + path -> 200
    const artworkPath = `/api/print-sales/artwork/${token}`;
    await request(publicApp)
      .head(artworkPath)
      .set(contract.SIGNATURE_HEADER, contract.signConnectorPayload(`HEAD ${artworkPath}`, WEBHOOK_SECRET))
      .expect(200);
    const res = await request(publicApp)
      .get(artworkPath)
      .set(contract.SIGNATURE_HEADER, contract.signConnectorPayload(`GET ${artworkPath}`, WEBHOOK_SECRET))
      .expect(200);
    expect(res.headers['x-content-sha256']).toBe(artworkAsset.sha256);

    // Restore prior submission to accepted for subsequent tests in this suite.
    await db('print_lab_submissions').where({ id: signedSubId }).update({ status: 'resolved', closed_at: new Date().toISOString() });
    await db('print_lab_submissions').where({ id: submissionId }).update({ status: 'accepted', closed_at: null });
  });

  test('reissueForSubmission revokes old tokens and issues fresh tokens for exact frozen artwork_version/sha256', async () => {
    const initial = await db.transaction((tx) =>
      grants.issueGrantsInTx(tx, {
        orderId,
        submissionId,
        connectionId,
        artworkVersion,
        items: [{ orderItemIndex: 0, quantity: 3, asset: artworkAsset, mimeType: 'image/jpeg' }],
        baseApiUrl: 'https://studio.example.test/api',
      })
    );
    const oldToken = initial.grants[0].token;

    // Expire old grant
    await db('print_lab_artwork_grants')
      .where({ id: initial.grants[0].grantId })
      .update({ expires_at: new Date(Date.now() - 1000).toISOString() });

    // Non-owner cannot reissue
    await expect(
      grants.reissueForSubmission(db, storage, submissionId, otherAdmin, {
        baseApiUrl: 'https://studio.example.test/api',
      })
    ).rejects.toMatchObject({ statusCode: 404 });

    const reissued = await grants.reissueForSubmission(db, storage, submissionId, superAdmin, {
      baseApiUrl: 'https://studio.example.test/api',
    });
    expect(reissued.artworkVersion).toBe(artworkVersion);
    expect(reissued.grants).toHaveLength(1);
    expect(reissued.grants[0].sha256).toBe(artworkAsset.sha256);
    expect(reissued.grants[0].quantity).toBe(3);

    const newToken = reissued.grants[0].url.split('/').pop();
    expect(newToken).not.toBe(oldToken);

    // Old grant revoked
    await request(publicApp).get(`/api/print-sales/artwork/${oldToken}`).expect(410);
    // New grant works
    await request(publicApp).head(`/api/print-sales/artwork/${newToken}`).expect(200);
  });

  test('connector download semaphore caps concurrency independently and releases slots cleanly', async () => {
    let release;
    const gate = new Promise((r) => { release = r; });
    const held = [];
    for (let i = 0; i < grants.MAX_CONCURRENT_CONNECTOR_DOWNLOADS; i += 1) {
      held.push(grants.withConnectorDownloadSlot(() => gate));
    }
    expect(grants.getActiveConnectorDownloads()).toBe(grants.MAX_CONCURRENT_CONNECTOR_DOWNLOADS);
    await expect(grants.withConnectorDownloadSlot(async () => 'overflow')).rejects.toMatchObject({ statusCode: 503 });
    release();
    await Promise.all(held);
    expect(grants.getActiveConnectorDownloads()).toBe(0);
  });

  test('cleanupExpired retains latest active grant while removing expired grants for closed submissions', async () => {
    const oldDate = new Date(Date.now() - 14 * 24 * 3600_000).toISOString();
    const activeIssued = await db.transaction((tx) =>
      grants.issueGrantsInTx(tx, {
        orderId,
        submissionId,
        connectionId,
        artworkVersion,
        items: [{ orderItemIndex: 0, quantity: 1, asset: artworkAsset, mimeType: 'image/jpeg' }],
        baseApiUrl: 'https://studio.example.test/api',
      })
    );
    await db('print_lab_artwork_grants')
      .where({ id: activeIssued.grants[0].grantId })
      .update({ expires_at: oldDate });

    const closedSubId = uuid();
    await db('print_lab_submissions').insert({
      id: closedSubId,
      order_id: orderId,
      connection_id: connectionId,
      mode: 'test',
      idempotency_key: sha256(`idem:${closedSubId}`),
      status: 'cancelled',
      snapshot_hash: sha256('snap'),
      artwork_version: artworkVersion,
      reviewed_version: artworkVersion,
      mapping_snapshot_json: '[]',
      mapping_hash: sha256('map'),
      quote_currency: 'EUR',
      quote_total_minor: 1000,
      recipient_hash: sha256('rec'),
      request_payload_hash: sha256('req'),
      created_at: oldDate,
      closed_at: oldDate,
    });
    const closedIssued = await db.transaction((tx) =>
      grants.issueGrantsInTx(tx, {
        orderId,
        submissionId: closedSubId,
        connectionId,
        artworkVersion,
        items: [{ orderItemIndex: 0, quantity: 1, asset: artworkAsset, mimeType: 'image/jpeg' }],
        baseApiUrl: 'https://studio.example.test/api',
      })
    );
    await db('print_lab_artwork_grants')
      .where({ id: closedIssued.grants[0].grantId })
      .update({ expires_at: oldDate });

    const deleted = await grants.cleanupExpired(db);
    expect(deleted).toBe(1);
    expect(await db('print_lab_artwork_grants').where({ id: activeIssued.grants[0].grantId }).first()).toBeTruthy();
    expect(await db('print_lab_artwork_grants').where({ id: closedIssued.grants[0].grantId }).first()).toBeFalsy();
  });

  test('connectionRequiresSignedFetch fails closed on corrupt capabilities_json', async () => {
    expect(grants.connectionRequiresSignedFetch({ capabilities_json: '{not-valid-json' })).toBe(true);
    expect(grants.connectionRequiresSignedFetch({ capabilities_json: null })).toBe(false);

    await db('print_lab_connections')
      .where({ id: connectionId })
      .update({ capabilities_json: '{corrupt-json' });

    const issued = await db.transaction((tx) =>
      grants.issueGrantsInTx(tx, {
        orderId,
        submissionId,
        connectionId,
        artworkVersion,
        items: [{ orderItemIndex: 0, quantity: 1, asset: artworkAsset, mimeType: 'image/jpeg' }],
        baseApiUrl: 'https://studio.example.test/api',
      })
    );
    await request(publicApp).get(`/api/print-sales/artwork/${issued.grants[0].token}`).expect(401);
  });

  test('public route strips artwork headers if storage read fails before streaming begins', async () => {
    const issued = await db.transaction((tx) =>
      grants.issueGrantsInTx(tx, {
        orderId,
        submissionId,
        connectionId,
        artworkVersion,
        items: [{ orderItemIndex: 0, quantity: 1, asset: artworkAsset, mimeType: 'image/jpeg' }],
        baseApiUrl: 'https://studio.example.test/api',
      })
    );
    await storage.delete(artworkAsset.storage_key);
    const res = await request(publicApp).get(`/api/print-sales/artwork/${issued.grants[0].token}`);
    expect(res.status).toBe(409);
    expect(res.headers['x-content-sha256']).toBeUndefined();
    expect(res.headers.etag).not.toBe(`"${artworkAsset.sha256}"`);
    expect(res.headers['x-content-type-options']).toBeUndefined();
  });

  test('cleanupExpired deletes via subquery without plucking closed IDs into JS memory', async () => {
    const oldDate = new Date(Date.now() - 14 * 24 * 3600_000).toISOString();
    const closedSubId = uuid();
    await db('print_lab_submissions').insert({
      id: closedSubId,
      order_id: orderId,
      connection_id: connectionId,
      mode: 'test',
      idempotency_key: sha256(`idem:${closedSubId}`),
      status: 'rejected',
      snapshot_hash: sha256('snap'),
      artwork_version: artworkVersion,
      reviewed_version: artworkVersion,
      mapping_snapshot_json: '[]',
      mapping_hash: sha256('map'),
      quote_currency: 'EUR',
      quote_total_minor: 1000,
      recipient_hash: sha256('rec'),
      request_payload_hash: sha256('req'),
      created_at: oldDate,
      closed_at: oldDate,
    });
    const issued = await db.transaction((tx) =>
      grants.issueGrantsInTx(tx, {
        orderId,
        submissionId: closedSubId,
        connectionId,
        artworkVersion,
        items: [{ orderItemIndex: 0, quantity: 1, asset: artworkAsset, mimeType: 'image/jpeg' }],
        baseApiUrl: 'https://studio.example.test/api',
      })
    );
    await db('print_lab_artwork_grants')
      .where({ id: issued.grants[0].grantId })
      .update({ expires_at: oldDate });

    let capturedBindings = [];
    const onQuery = (q) => {
      if (q.method === 'del' && q.sql.includes('print_lab_artwork_grants') && q.sql.includes('select')) {
        capturedBindings = q.bindings || [];
      }
    };
    db.on('query', onQuery);
    try {
      const deleted = await grants.cleanupExpired(db);
      expect(deleted).toBe(1);
    } finally {
      db.off('query', onQuery);
    }
    expect(capturedBindings).not.toContain(closedSubId);
  });

  test('commits download_count before final Content-Length byte is flushed even when recordDownload is slow', async () => {
    const issued = await db.transaction((tx) =>
      grants.issueGrantsInTx(tx, {
        orderId,
        submissionId,
        connectionId,
        artworkVersion,
        items: [{ orderItemIndex: 0, quantity: 1, asset: artworkAsset, mimeType: 'image/jpeg' }],
        baseApiUrl: 'https://studio.example.test/api',
      })
    );
    const { token, grantId } = issued.grants[0];

    const origRecordDownload = grants.recordDownload;
    const spy = jest.spyOn(grants, 'recordDownload').mockImplementation(async (knex, id) => {
      await new Promise((resolve) => setTimeout(resolve, 80));
      return origRecordDownload(knex, id);
    });
    try {
      const getRes = await request(publicApp)
        .get(`/api/print-sales/artwork/${token}`)
        .buffer(true)
        .parse((res, cb) => {
          const chunks = [];
          res.on('data', (c) => chunks.push(c));
          res.on('end', () => cb(null, Buffer.concat(chunks)));
        })
        .expect(200);
      expect(getRes.body.equals(artworkBytes)).toBe(true);

      const afterGet = await db('print_lab_artwork_grants').where({ id: grantId }).first();
      expect(afterGet.download_count).toBe(1);
      expect(afterGet.last_downloaded_at).toBeTruthy();
    } finally {
      spy.mockRestore();
    }
  });
});
