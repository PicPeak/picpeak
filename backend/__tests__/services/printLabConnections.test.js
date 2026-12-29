'use strict';

const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const request = require('supertest');
const {
  bootCrmDb,
  seedMinimal,
  assignAdminRole,
  mintAdminToken,
  buildRouteApp,
} = require('../integration/helpers/crmDb');
const G = require('../../src/services/albumProducts/library');
const { createFakeConnector } = require('../../src/services/printSales/__fixtures__/fakeConnector');
const { isTrue } = require('../../src/utils/galleryLifecycle');

const uuid = () => crypto.randomUUID();

let labSecrets;
let createConnectorClient;
let validateBaseUrl;
let LC;
let P;
let defineProfile;
let createPicpeak;
let writeTableNdjson;
let replaceAllTables;
let logger;

let db;
let cleanup;
let tmpDir;
let adminApp;
let superAdmin;
let superToken;
let managerToken;
let viewerToken;
let releaserToken;
let fakeConnector;
let fakeUrl;
let savedPrivateOrigins;
let savedPrintLabEncKey;
let product;
let definition;
let preset;
let baseSettings;

const OUTBOUND_SECRET = 'test-outbound-secret-0123456789abcdef';
const WEBHOOK_SECRET = 'test-webhook-secret-fedcba9876543210';

async function createRoleUser(roleName, permissionNames) {
  const username = `user-${uuid().slice(0, 8)}`;
  const [insertedRole] = await db('roles')
    .insert({ name: roleName, display_name: roleName, is_system: false })
    .onConflict('name')
    .ignore()
    .returning('id');
  const roleRow = await db('roles').where({ name: roleName }).first();
  const roleId = roleRow?.id ?? insertedRole?.id ?? insertedRole;

  for (const permName of permissionNames) {
    const perm = await db('permissions').where({ name: permName }).first();
    if (!perm) {
      throw new Error(`Permission ${permName} not found in seeded database`);
    }
    await db('role_permissions')
      .insert({ role_id: roleId, permission_id: perm.id })
      .onConflict(['role_id', 'permission_id'])
      .ignore();
  }

  const [insertedAdmin] = await db('admin_users')
    .insert({
      username,
      email: `${username}@example.test`,
      password_hash: 'x',
      role_id: roleId,
      is_active: true,
    })
    .returning('id');
  const id = insertedAdmin?.id ?? insertedAdmin;
  return { id, roleName, token: mintAdminToken(id) };
}

beforeAll(async () => {
  savedPrivateOrigins = process.env.INTEGRATION_PRIVATE_ORIGINS;
  savedPrintLabEncKey = process.env.PRINT_LAB_ENCRYPTION_KEY;
  process.env.PRINT_LAB_ENCRYPTION_KEY = 'print-lab-test-encryption-key-material-v1';

  ({ db, cleanup, tmpDir } = await bootCrmDb());
  // Require DB-backed services only after bootCrmDb() binds TEST_DATABASE_PATH.
  labSecrets = require('../../src/services/printSales/labSecrets');
  ({ createConnectorClient, validateBaseUrl } = require('../../src/services/printSales/connectorClient'));
  LC = require('../../src/services/printSales/labConnections');
  P = require('../../src/services/printSales/profiles');
  ({ defineProfile } = require('../../src/services/printSales/manufacturingProfiles'));
  ({ createPicpeak, writeTableNdjson } = require('../../src/services/picpeakExportService'));
  ({ replaceAllTables } = require('../../src/services/picpeakImportService'));
  logger = require('../../src/utils/logger');

  const seeded = await seedMinimal(db);
  await assignAdminRole(db, seeded.adminId, 'super_admin');
  superAdmin = { id: seeded.adminId, roleName: 'super_admin' };
  superToken = mintAdminToken(superAdmin.id);

  const manager = await createRoleUser('print_lab_mapper', ['products.view', 'products.manage', 'bills.manage']);
  managerToken = manager.token;

  const viewer = await createRoleUser('print_lab_viewer', ['products.view']);
  viewerToken = viewer.token;

  const releaser = await createRoleUser('print_lab_releaser', ['products.configure', 'bills.manage', 'customers.edit']);
  releaserToken = releaser.token;

  const Local = require('../../src/services/storage/LocalFsStorage');
  const storage = new Local({ root: process.env.STORAGE_PATH });
  await storage.init();
  require('../../src/services/storage').setStorageForTesting(storage);

  adminApp = buildRouteApp('/api/admin/print-sales', require('../../src/routes/adminPrintSales'));

  fakeConnector = createFakeConnector({
    mode: 'test',
    outboundSecret: OUTBOUND_SECRET,
    webhookSecret: WEBHOOK_SECRET,
  });
  fakeUrl = await fakeConnector.start();
  process.env.INTEGRATION_PRIVATE_ORIGINS = new URL(fakeUrl).origin;
}, 180000);

afterAll(async () => {
  if (fakeConnector) await fakeConnector.stop();
  if (savedPrivateOrigins === undefined) delete process.env.INTEGRATION_PRIVATE_ORIGINS;
  else process.env.INTEGRATION_PRIVATE_ORIGINS = savedPrivateOrigins;
  if (savedPrintLabEncKey === undefined) delete process.env.PRINT_LAB_ENCRYPTION_KEY;
  else process.env.PRINT_LAB_ENCRYPTION_KEY = savedPrintLabEncKey;
  if (cleanup) await cleanup();
});

beforeEach(async () => {
  fakeConnector.resetScenario();
  fakeConnector.state.requests.length = 0;
  fakeConnector.state.externalOrderCreateCount = 0;

  await db('print_lab_profile_mappings').del();
  await db('print_lab_connections').del();

  for (const key of ['printSales', 'albumProducts', 'bills', 'printLabApi']) {
    await db('feature_flags').insert({ key, value: true }).onConflict('key').merge({ value: true });
  }
  require('../../src/middleware/requireFeatureFlag').invalidateFeatureFlagCache();

  // Seed one catalogue product + manufacturing profile for mapping tests.
  const group = {
    id: uuid(),
    name: 'Size',
    kind: 'size',
    options: [{ id: uuid(), name: '10x15', width: 10, height: 15, unit: 'cm', active: true }],
  };
  const type = {
    id: uuid(),
    name: 'Photo print',
    active: true,
    attributes: [{
      id: uuid(),
      name: 'Size',
      groupId: group.id,
      optionIds: group.options.map((o) => o.id),
      required: true,
      multiple: false,
      dependsOn: [],
    }],
  };
  product = { id: uuid(), name: 'Rectangular print', active: true, typeId: type.id };
  await db('album_product_catalogue').where({ id: 1 }).update({
    revision: 1,
    products: JSON.stringify([product]),
    library: JSON.stringify(G.cleanLibrary([group])),
    types: JSON.stringify(G.cleanTypes([type], G.cleanLibrary([group]))),
  });
  const cat = await P.catalogue(db);
  const resolved = G.resolve(product, cat);
  const vat = await db('vat_codes').where({ direction: 'output', active: true }).where('rate', '>', 0).first();
  preset = await require('../../src/services/quoteService').createLineItemPreset({
    name: `Print ${uuid().slice(0, 6)}`,
    currency: 'EUR',
    price_mode: 'fixed',
    unit_price_minor: 500,
    product_id: product.id,
    vat_code: vat.code,
  });
  definition = {
    id: uuid(),
    revision: 1,
    enabled: true,
    labReference: 'Studio 10x15 Lustre',
    supplierName: 'Manual Supplier Free Text',
    instructions: 'Check margins before ordering.',
    selection: {
      productId: product.id,
      productVersion: resolved.version,
      values: { [type.attributes[0].id]: [group.options[0].id] },
    },
    manufacturing: {
      capability: 'single-photo-rectangle',
      trimMm: { width: 100, height: 150 },
      bleedMm: { top: 0, right: 0, bottom: 0, left: 0 },
      safeInsetMm: { top: 0, right: 0, bottom: 0, left: 0 },
      resolution: { targetDpi: 300, minimumDpi: 150 },
      output: { format: 'jpeg', colourSpace: 'srgb' },
      fitModes: ['cover', 'contain'],
    },
  };
  baseSettings = await P.save(db, {
    revision: (await P.settings(db)).revision,
    profiles: [{ definition, cataloguePresetId: preset.id }],
    countries: ['IE', 'DE'],
    policy: 'Test studio buyer policy.',
    shippingPresetId: null,
  });
});

describe('migration 409 and feature flag default', () => {
  test('creates print_lab_connections, print_lab_profile_mappings, and seeds printLabApi=false', async () => {
    expect(await db.schema.hasTable('print_lab_connections')).toBe(true);
    expect(await db.schema.hasTable('print_lab_profile_mappings')).toBe(true);

    // Re-run migration up() directly to verify idempotency and default flag seeding on clean row.
    await db('feature_flags').where({ key: 'printLabApi' }).del();
    const migration = require('../../migrations/core/409_print_lab_connections');
    await migration.up(db);
    const flag = await db('feature_flags').where({ key: 'printLabApi' }).first();
    expect(flag).toBeTruthy();
    expect(isTrue(flag.value)).toBe(false);
  });
});

describe('labSecrets (encrypted_db with AAD and env_ref)', () => {
  test('binds encrypted_db ciphertext to connectionId:mode:purpose via AES-256-GCM AAD', () => {
    const connectionId = uuid();
    const ciphertext = labSecrets.encryptForConnection({
      connectionId,
      mode: 'test',
      purpose: 'outbound',
      secret: OUTBOUND_SECRET,
    });
    expect(ciphertext).not.toContain(OUTBOUND_SECRET);

    const decrypted = labSecrets.decryptForConnection({
      connectionId,
      mode: 'test',
      purpose: 'outbound',
      ciphertext,
    });
    expect(decrypted).toBe(OUTBOUND_SECRET);

    const errorSpy = jest.spyOn(logger, 'error').mockImplementation(() => {});
    try {
      expect(() =>
        labSecrets.decryptForConnection({
          connectionId: uuid(),
          mode: 'test',
          purpose: 'outbound',
          ciphertext,
        })
      ).toThrow(/could not be decrypted/i);

      expect(() =>
        labSecrets.decryptForConnection({
          connectionId,
          mode: 'live',
          purpose: 'outbound',
          ciphertext,
        })
      ).toThrow(/could not be decrypted/i);

      expect(() =>
        labSecrets.decryptForConnection({
          connectionId,
          mode: 'test',
          purpose: 'webhook',
          ciphertext,
        })
      ).toThrow(/could not be decrypted/i);

      for (const call of errorSpy.mock.calls) {
        const serialized = JSON.stringify(call);
        expect(serialized).not.toContain(OUTBOUND_SECRET);
        expect(serialized).not.toContain(ciphertext);
      }
    } finally {
      errorSpy.mockRestore();
    }
  });

  test('validates and resolves env_ref PICPEAK_PRINT_LAB_* pairs', () => {
    expect(() => labSecrets.validateEnvRefName('OTHER_PREFIX_TEST')).toThrow(/PICPEAK_PRINT_LAB_/);
    expect(() => labSecrets.validateEnvRefName('PICPEAK_PRINT_LAB_bad-lowercase')).toThrow(/PICPEAK_PRINT_LAB_/);

    const ref = 'PICPEAK_PRINT_LAB_UNITTEST_REF';
    process.env[`${ref}_OUTBOUND`] = OUTBOUND_SECRET;
    process.env[`${ref}_WEBHOOK`] = WEBHOOK_SECRET;
    try {
      const resolved = labSecrets.resolveEnvSecrets(ref);
      expect(resolved.outboundSecret).toBe(OUTBOUND_SECRET);
      expect(resolved.webhookSecret).toBe(WEBHOOK_SECRET);
      expect(resolved.missingEnvVars).toEqual([]);
    } finally {
      delete process.env[`${ref}_OUTBOUND`];
      delete process.env[`${ref}_WEBHOOK`];
    }
  });
});

describe('connectorClient security guards', () => {
  test('blocks private loopback without INTEGRATION_PRIVATE_ORIGINS and always blocks metadata hosts', async () => {
    const saved = process.env.INTEGRATION_PRIVATE_ORIGINS;
    delete process.env.INTEGRATION_PRIVATE_ORIGINS;
    try {
      const client = createConnectorClient({ baseUrl: fakeUrl, outboundSecret: OUTBOUND_SECRET });
      await expect(client.getCapabilities()).rejects.toThrow(/not permitted|INTEGRATION_PRIVATE_ORIGINS/i);
    } finally {
      if (saved !== undefined) process.env.INTEGRATION_PRIVATE_ORIGINS = saved;
    }

    const metaClient = createConnectorClient({
      baseUrl: 'http://metadata.google.internal',
      outboundSecret: OUTBOUND_SECRET,
    });
    await expect(metaClient.getCapabilities()).rejects.toThrow(/Metadata/i);
    expect(() => validateBaseUrl('https://user:pass@connector.example')).toThrow(/credentials/i);
    expect(() => validateBaseUrl('http://connector.live.example', { mode: 'live' })).toThrow(/https/i);
    expect(validateBaseUrl('https://connector.live.example', { mode: 'live' })).toBe('https://connector.live.example');
  });

  test('prevents caller-supplied signature headers from overwriting computed HMAC', async () => {
    const capturedHeaders = [];
    const client = createConnectorClient({
      baseUrl: 'https://connector.example',
      mode: 'live',
      outboundSecret: OUTBOUND_SECRET,
      transport: async (_url, opts) => {
        capturedHeaders.push(opts.headers);
        return {
          status: 200,
          headers: {},
          body: Buffer.from(JSON.stringify({ ok: true })),
        };
      },
    });
    await client.request('POST', '/v1/quotes', {
      body: { test: true },
      headers: {
        'x-picpeak-lab-signature': 't=1,v1=forged',
        'X-PicPeak-Lab-Signature': 't=1,v1=forged-upper',
        'x-custom-header': 'kept',
      },
    });
    expect(capturedHeaders).toHaveLength(1);
    const sent = capturedHeaders[0];
    expect(sent['x-custom-header']).toBe('kept');
    expect(sent['x-picpeak-lab-signature']).toMatch(/^t=\d+,v1=[a-f0-9]{64}$/);
    expect(sent['x-picpeak-lab-signature']).not.toContain('forged');
    expect(sent['X-PicPeak-Lab-Signature']).toBeUndefined();
    const { verifyConnectorSignature } = require('../../src/services/printSales/connectorContract');
    expect(verifyConnectorSignature({
      rawBody: JSON.stringify({ test: true }),
      signatureHeader: sent['x-picpeak-lab-signature'],
      secret: OUTBOUND_SECRET,
    }).valid).toBe(true);
  });

  test('rejects redirects and enforces response size cap', async () => {
    const redirectServer = http.createServer((req, res) => {
      if (req.url === '/redirect/v1/capabilities') {
        res.writeHead(302, { Location: fakeUrl });
        res.end();
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ padding: 'x'.repeat(8192) }));
    });
    await new Promise((resolve) => redirectServer.listen(0, '127.0.0.1', resolve));
    const { port } = redirectServer.address();
    const serverUrl = `http://127.0.0.1:${port}`;
    const prev = process.env.INTEGRATION_PRIVATE_ORIGINS;
    process.env.INTEGRATION_PRIVATE_ORIGINS = serverUrl;
    try {
      const redirectClient = createConnectorClient({
        baseUrl: `${serverUrl}/redirect`,
        outboundSecret: OUTBOUND_SECRET,
      });
      await expect(redirectClient.getCapabilities()).rejects.toThrow(/redirects/i);

      const bigClient = createConnectorClient({
        baseUrl: serverUrl,
        outboundSecret: OUTBOUND_SECRET,
        maxResponseBytes: 1024,
      });
      await expect(bigClient.getCapabilities()).rejects.toThrow(/exceeded/i);
    } finally {
      process.env.INTEGRATION_PRIVATE_ORIGINS = prev;
      await new Promise((resolve) => redirectServer.close(resolve));
    }
  });
});

describe('labConnections CRUD, immutability, testConnection and RBAC', () => {
  test('supports encrypted_db vs env_ref, never exposes secrets, and enforces immutable mode', async () => {
    await expect(LC.createConnection(db, {
      name: 'Insecure Live',
      mode: 'live',
      baseUrl: 'http://connector.live.example',
      secretSource: 'encrypted_db',
      outboundSecret: OUTBOUND_SECRET,
      webhookSecret: WEBHOOK_SECRET,
    }, superAdmin)).rejects.toThrow(/https/i);

    const createdDb = await LC.createConnection(db, {
      name: 'Encrypted DB Sandbox',
      mode: 'test',
      baseUrl: fakeUrl,
      secretSource: 'encrypted_db',
      outboundSecret: OUTBOUND_SECRET,
      webhookSecret: WEBHOOK_SECRET,
    }, superAdmin);

    expect(createdDb.outbound_secret_enc).toBeUndefined();
    expect(createdDb.webhook_secret_enc).toBeUndefined();
    expect(JSON.stringify(createdDb)).not.toContain(OUTBOUND_SECRET);
    expect(JSON.stringify(createdDb)).not.toContain(WEBHOOK_SECRET);
    expect(createdDb.secretStatus).toEqual({
      outboundConfigured: true,
      webhookConfigured: true,
      unreadable: false,
      missingEnvVars: [],
    });

    // Mode cannot be mutated via service or raw DB update (trigger).
    await expect(LC.updateConnection(db, createdDb.id, { mode: 'live' })).rejects.toThrow(/immutable/i);
    await expect(db('print_lab_connections').where({ id: createdDb.id }).update({ mode: 'live' }))
      .rejects.toThrow(/immutable/i);

    // Optimistic concurrency guard.
    await expect(LC.updateConnection(db, createdDb.id, {
      name: 'Stale write',
      expectedUpdatedAt: '2000-01-01T00:00:00.000Z',
    })).rejects.toThrow(/changed/i);

    // Updating name preserves encrypted secrets without re-entering them.
    const rawBefore = await db('print_lab_connections').where({ id: createdDb.id }).first();
    const renamed = await LC.updateConnection(db, createdDb.id, {
      name: 'Encrypted DB Sandbox Renamed',
      expectedUpdatedAt: createdDb.updatedAt,
    });
    const rawAfter = await db('print_lab_connections').where({ id: createdDb.id }).first();
    expect(renamed.name).toBe('Encrypted DB Sandbox Renamed');
    expect(rawAfter.outbound_secret_enc).toBe(rawBefore.outbound_secret_enc);
    expect(rawAfter.webhook_secret_enc).toBe(rawBefore.webhook_secret_enc);

    // Updating an active connection must still reject missing/unconfigured credentials
    // even when input.status is omitted.
    await expect(LC.updateConnection(db, createdDb.id, {
      secretSource: 'env_ref',
      secretEnvName: 'PICPEAK_PRINT_LAB_UNSET_ACTIVE_CHECK',
    })).rejects.toThrow(/environment variables/i);

    // Optimistic locking accepts an ISO string expectedUpdatedAt when the DB returns a Date object (PostgreSQL).
    const pgDate = new Date('2026-12-23T12:00:00.000Z');
    const shapedFromDate = LC.shapeConnection({
      ...rawAfter,
      created_at: pgDate,
      updated_at: pgDate,
      last_tested_at: pgDate,
      disabled_at: null,
    });
    expect(shapedFromDate.createdAt).toBe(pgDate.toISOString());
    expect(shapedFromDate.updatedAt).toBe(pgDate.toISOString());
    expect(shapedFromDate.lastTestedAt).toBe(pgDate.toISOString());
    expect(shapedFromDate.disabledAt).toBeNull();

    const pgDb = {
      transaction: async (fn) => fn((table) => {
        expect(table).toBe('print_lab_connections');
        return {
          where: () => ({
            forUpdate: () => ({
              first: async () => ({ ...rawAfter, updated_at: pgDate, created_at: pgDate }),
            }),
            update: async () => 1,
            first: async () => ({ ...rawAfter, name: 'PG Date OK', updated_at: pgDate, created_at: pgDate }),
          }),
        };
      }),
    };
    const pgUpdated = await LC.updateConnection(pgDb, createdDb.id, {
      name: 'PG Date OK',
      expectedUpdatedAt: pgDate.toISOString(),
    });
    expect(pgUpdated.name).toBe('PG Date OK');
    await expect(LC.updateConnection(pgDb, createdDb.id, {
      name: 'PG Date Stale',
      expectedUpdatedAt: new Date('2026-12-23T11:59:59.000Z').toISOString(),
    })).rejects.toThrow(/changed/i);

    // env_ref connection
    const envRef = 'PICPEAK_PRINT_LAB_CONN_TEST';
    process.env[`${envRef}_OUTBOUND`] = OUTBOUND_SECRET;
    process.env[`${envRef}_WEBHOOK`] = WEBHOOK_SECRET;
    try {
      const createdEnv = await LC.createConnection(db, {
        name: 'Env Ref Sandbox',
        mode: 'test',
        baseUrl: fakeUrl,
        secretSource: 'env_ref',
        secretEnvName: envRef,
      }, superAdmin);
      expect(createdEnv.secretEnvName).toBe(envRef);
      expect(createdEnv.secretStatus.outboundConfigured).toBe(true);
      expect(createdEnv.secretStatus.webhookConfigured).toBe(true);
    } finally {
      delete process.env[`${envRef}_OUTBOUND`];
      delete process.env[`${envRef}_WEBHOOK`];
    }
  });

  test('testConnection() issues GET /v1/capabilities only and rejects mode mismatch', async () => {
    const conn = await LC.createConnection(db, {
      name: 'Mode Test Connector',
      mode: 'test',
      baseUrl: fakeUrl,
      secretSource: 'encrypted_db',
      outboundSecret: OUTBOUND_SECRET,
      webhookSecret: WEBHOOK_SECRET,
    }, superAdmin);

    const okResult = await LC.testConnection(db, conn.id);
    expect(okResult.ok).toBe(true);
    expect(okResult.capabilities.mode).toBe('test');
    expect(okResult.connection.lastTestStatus).toBe('ok');
    expect(fakeConnector.state.requests.every((r) => r.method === 'GET' && r.path === '/v1/capabilities')).toBe(true);
    expect(fakeConnector.state.externalOrderCreateCount).toBe(0);

    // Simulate connector reporting live mode while connection is configured as test.
    fakeConnector.setScenario('mode_mismatch');
    await expect(LC.testConnection(db, conn.id)).rejects.toThrow(/mode mismatch/i);
    const updated = await LC.getConnection(db, conn.id);
    expect(updated.lastTestStatus).toBe('mode_mismatch');
    expect(updated.lastTestError).toMatch(/mode mismatch/i);
    expect(fakeConnector.state.requests.every((r) => r.method === 'GET' && r.path === '/v1/capabilities')).toBe(true);
  });

  test('enforces printLabApi flag, super_admin mutations, products.view reads, and mapping permissions', async () => {
    // 1. Flag off -> 403
    await db('feature_flags').where({ key: 'printLabApi' }).update({ value: false });
    require('../../src/middleware/requireFeatureFlag').invalidateFeatureFlagCache();
    await request(adminApp)
      .get('/api/admin/print-sales/connections')
      .set('Authorization', `Bearer ${superToken}`)
      .expect(403);

    // Re-enable flag.
    await db('feature_flags').where({ key: 'printLabApi' }).update({ value: true });
    require('../../src/middleware/requireFeatureFlag').invalidateFeatureFlagCache();

    // 2. Non-super_admin cannot create connection.
    await request(adminApp)
      .post('/api/admin/print-sales/connections')
      .set('Authorization', `Bearer ${managerToken}`)
      .send({
        name: 'Forbidden',
        mode: 'test',
        baseUrl: fakeUrl,
        secretSource: 'encrypted_db',
        outboundSecret: OUTBOUND_SECRET,
        webhookSecret: WEBHOOK_SECRET,
      })
      .expect(403);

    // 3. super_admin creates connection.
    const createRes = await request(adminApp)
      .post('/api/admin/print-sales/connections')
      .set('Authorization', `Bearer ${superToken}`)
      .send({
        name: 'HTTP Sandbox',
        mode: 'test',
        baseUrl: fakeUrl,
        secretSource: 'encrypted_db',
        outboundSecret: OUTBOUND_SECRET,
        webhookSecret: WEBHOOK_SECRET,
      })
      .expect(201);
    const connId = createRes.body.id;
    expect(JSON.stringify(createRes.body)).not.toContain(OUTBOUND_SECRET);

    // 4. Non-super-admin (products.view) cannot list connection details (super_admin only);
    //    release-permitted admins can fetch slim secret-free connection-options;
    //    super_admin lists connections without leaking secrets.
    await request(adminApp)
      .get('/api/admin/print-sales/connections')
      .set('Authorization', `Bearer ${viewerToken}`)
      .expect(403);
    await request(adminApp)
      .get(`/api/admin/print-sales/connections/${connId}`)
      .set('Authorization', `Bearer ${viewerToken}`)
      .expect(403);
    await request(adminApp)
      .get('/api/admin/print-sales/connection-options')
      .set('Authorization', `Bearer ${viewerToken}`)
      .expect(403);
    const optionsRes = await request(adminApp)
      .get('/api/admin/print-sales/connection-options')
      .set('Authorization', `Bearer ${releaserToken}`)
      .expect(200);
    expect(optionsRes.body.connections).toEqual([
      { id: connId, name: 'HTTP Sandbox', mode: 'test', status: 'active' },
    ]);
    await request(adminApp)
      .get('/api/admin/print-sales/connections')
      .set('Authorization', `Bearer ${releaserToken}`)
      .expect(403);
    const listRes = await request(adminApp)
      .get('/api/admin/print-sales/connections')
      .set('Authorization', `Bearer ${superToken}`)
      .expect(200);
    expect(listRes.body.connections).toHaveLength(1);
    expect(listRes.body.connections[0].outbound_secret_enc).toBeUndefined();
    expect(JSON.stringify(listRes.body)).not.toContain(OUTBOUND_SECRET);

    // 5. viewer cannot test, disable, or mutate mappings.
    await request(adminApp)
      .post(`/api/admin/print-sales/connections/${connId}/test`)
      .set('Authorization', `Bearer ${viewerToken}`)
      .expect(403);
    await request(adminApp)
      .post(`/api/admin/print-sales/connections/${connId}/disable`)
      .set('Authorization', `Bearer ${managerToken}`)
      .expect(403);
    await request(adminApp)
      .put(`/api/admin/print-sales/connections/${connId}/mappings`)
      .set('Authorization', `Bearer ${viewerToken}`)
      .send({
        profileId: definition.id,
        profileRevision: 1,
        externalProductCode: 'PRINT-10X15-LUSTRE',
        externalOptions: { paperFinish: 'lustre' },
        shippingZoneKey: null,
        shippingServiceCode: 'SHIP-EU-TRACKED',
      })
      .expect(403);

    // 6. products.manage + bills.manage can upsert and delete mappings.
    const mapRes = await request(adminApp)
      .put(`/api/admin/print-sales/connections/${connId}/mappings`)
      .set('Authorization', `Bearer ${managerToken}`)
      .send({
        profileId: definition.id,
        profileRevision: 1,
        externalProductCode: 'PRINT-10X15-LUSTRE',
        externalOptions: { paperFinish: 'lustre' },
        shippingZoneKey: null,
        shippingServiceCode: 'SHIP-EU-TRACKED',
      })
      .expect(200);
    expect(mapRes.body.isStale).toBe(false);

    // 7. super_admin tests and disables connection (history preserved).
    await request(adminApp)
      .post(`/api/admin/print-sales/connections/${connId}/test`)
      .set('Authorization', `Bearer ${superToken}`)
      .expect(200);
    const disableRes = await request(adminApp)
      .post(`/api/admin/print-sales/connections/${connId}/disable`)
      .set('Authorization', `Bearer ${superToken}`)
      .expect(200);
    expect(disableRes.body.status).toBe('disabled');
    expect(disableRes.body.disabledAt).toBeTruthy();

    // ON DELETE RESTRICT prevents deleting connection referenced by mapping.
    const fkList = await db.raw('PRAGMA foreign_key_list(\'print_lab_profile_mappings\')');
    const connFk = fkList.find((row) => row.from === 'connection_id');
    expect(connFk).toMatchObject({ table: 'print_lab_connections', on_delete: 'RESTRICT' });
    await db.raw('PRAGMA foreign_keys = ON');
    try {
      await expect(db('print_lab_connections').where({ id: connId }).del()).rejects.toThrow();
    } finally {
      await db.raw('PRAGMA foreign_keys = OFF');
    }

    // Delete mapping with manager role succeeds.
    await request(adminApp)
      .delete(`/api/admin/print-sales/connections/${connId}/mappings/${mapRes.body.id}`)
      .set('Authorization', `Bearer ${managerToken}`)
      .expect(200);
  });
});

describe('profile-revision mappings, stale detection and manual labs registry', () => {
  test('flags existing mapping as stale when manufacturing profile revision increments', async () => {
    const conn = await LC.createConnection(db, {
      name: 'Mapping Test',
      mode: 'test',
      baseUrl: fakeUrl,
      secretSource: 'env_ref',
      secretEnvName: 'PICPEAK_PRINT_LAB_MAPPING_TEST',
    }, superAdmin);

    const mapping = await LC.upsertMapping(db, conn.id, {
      profileId: definition.id,
      profileRevision: 1,
      externalProductCode: 'PRINT-10X15-LUSTRE',
      externalOptions: { paperFinish: 'lustre' },
      shippingZoneKey: null,
      shippingServiceCode: 'SHIP-EU-TRACKED',
      active: true,
    });
    expect(mapping.isStale).toBe(false);
    expect(mapping.staleReason).toBeNull();

    // Default-zone uniqueness enforced on NULL shipping_zone_key.
    await expect(db('print_lab_profile_mappings').insert({
      id: uuid(),
      connection_id: conn.id,
      profile_id: definition.id,
      profile_revision: 1,
      profile_version_hash: mapping.profileVersionHash,
      external_product_code: 'DUP-SKU',
      external_options_json: '{}',
      shipping_zone_key: null,
      shipping_service_code: 'DUP-SHIP',
      active: true,
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    })).rejects.toThrow();

    // Edit manufacturing profile -> revision increments from 1 to 2.
    const edited = structuredClone(baseSettings);
    edited.profiles[0].definition.manufacturing.trimMm.width = 102;
    const saved = await P.save(db, edited);
    expect(saved.profiles[0].definition.revision).toBe(2);

    const listed = await LC.listMappings(db, conn.id);
    expect(listed).toHaveLength(1);
    expect(listed[0].isStale).toBe(true);
    expect(listed[0].staleReason).toBe('revision_changed');
    expect(listed[0].currentProfileRevision).toBe(2);

    const stale = await LC.detectStaleMappings(db, conn.id);
    expect(stale).toHaveLength(1);
  });

  test('supports optional manualLabs registry and manualLabId without altering legacy profile hashes', async () => {
    const cat = await P.catalogue(db);
    const hashWithout = defineProfile(cat, definition).version;
    expect(defineProfile(cat, { ...definition, manualLabId: null }).version).toBe(hashWithout);

    // Passing manualLabId: null when previously omitted does not bump definition.revision.
    const withNull = structuredClone(baseSettings);
    withNull.manualLabs = [];
    withNull.profiles[0].definition.manualLabId = null;
    const savedNull = await P.save(db, withNull);
    expect(savedNull.profiles[0].definition.revision).toBe(baseSettings.profiles[0].definition.revision);

    const manualLab = {
      id: uuid(),
      name: 'Local Darkroom Lab',
      instructions: 'Upload pack via studio SFTP.',
      active: true,
    };
    const next = structuredClone(savedNull);
    next.manualLabs = [manualLab];
    next.profiles[0].definition.manualLabId = manualLab.id;
    const saved = await P.save(db, next);
    expect(saved.manualLabs).toEqual([manualLab]);
    expect(saved.profiles[0].definition.manualLabId).toBe(manualLab.id);
    expect(saved.profiles[0].definition.supplierName).toBe('Manual Supplier Free Text');
    expect(saved.profiles[0].definition.labReference).toBe('Studio 10x15 Lustre');

    // Disabling a manual lab prevents enabling a profile linked to it.
    const deactivated = structuredClone(saved);
    deactivated.manualLabs[0].active = false;
    await expect(P.save(db, deactivated)).rejects.toThrow(/inactive manual print lab/i);
  });
});

describe('portable export secret stripping and disabled import', () => {
  test('strips encrypted secrets on export and imports connections as disabled', async () => {
    const conn = await LC.createConnection(db, {
      name: 'Live Export Test',
      mode: 'live',
      baseUrl: 'https://connector.live.example',
      secretSource: 'encrypted_db',
      outboundSecret: OUTBOUND_SECRET,
      webhookSecret: WEBHOOK_SECRET,
    }, superAdmin);
    await LC.upsertMapping(db, conn.id, {
      profileId: definition.id,
      profileRevision: 1,
      externalProductCode: 'PRINT-10X15-LUSTRE',
      externalOptions: {},
      shippingZoneKey: 'eu-standard',
      shippingServiceCode: 'SHIP-EU-TRACKED',
      active: true,
    });

    const rawBefore = await db('print_lab_connections').where({ id: conn.id }).first();
    expect(rawBefore.outbound_secret_enc).toBeTruthy();
    expect(rawBefore.webhook_secret_enc).toBeTruthy();

    // Verify writeTableNdjson strips encrypted columns directly.
    const ndjsonDir = await fs.promises.mkdtemp(path.join(tmpDir, 'ndjson-'));
    await writeTableNdjson('print_lab_connections', ndjsonDir);
    const ndjsonText = await fs.promises.readFile(path.join(ndjsonDir, 'print_lab_connections.ndjson'), 'utf8');
    const exportedRow = JSON.parse(ndjsonText.trim());
    expect(exportedRow.outbound_secret_enc).toBeNull();
    expect(exportedRow.webhook_secret_enc).toBeNull();
    expect(ndjsonText).not.toContain(rawBefore.outbound_secret_enc);
    expect(ndjsonText).not.toContain(rawBefore.webhook_secret_enc);

    // Full portable export archive verification + real replaceAllTables import path.
    const outDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'picpeak-print-lab-out-'));
    const extractDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'picpeak-print-lab-extract-'));
    let archivePath = null;
    const authSpy = jest
      .spyOn(require('../../src/services/portableRestoreWorker'), 'assertWorkerAuthority')
      .mockResolvedValue(undefined);
    try {
      const exported = await createPicpeak({ outDir, includePhotos: false, includeFiles: false });
      archivePath = exported.filePath;
      const boundedArchive = require('../../src/services/portableImportArchive');
      const { importFilePathProblem } = require('../../src/services/picpeakImportService');
      const zip = await boundedArchive.openBoundedArchive(archivePath, {
        validateFileKey: importFilePathProblem,
        allowedTables: new Set(Object.keys(exported.manifest.tables)),
      });
      let archivedText;
      let archivedMappingsText;
      try {
        archivedText = (await boundedArchive.readEntryWithin(
          zip,
          'data/print_lab_connections.ndjson',
          1024 * 1024,
          () => new Error('too large')
        )).toString('utf8');
        archivedMappingsText = (await boundedArchive.readEntryWithin(
          zip,
          'data/print_lab_profile_mappings.ndjson',
          1024 * 1024,
          () => new Error('too large')
        )).toString('utf8');
      } finally {
        await zip.close();
      }
      const dataDir = path.join(extractDir, 'data');
      await fs.promises.mkdir(dataDir, { recursive: true });
      const connNdjsonPath = path.join(dataDir, 'print_lab_connections.ndjson');
      await fs.promises.writeFile(
        path.join(dataDir, 'print_lab_profile_mappings.ndjson'),
        archivedMappingsText,
        'utf8'
      );

      // Confirm exported archive NDJSON itself has stripped secrets.
      const archivedConn = JSON.parse(archivedText.trim());
      expect(archivedConn.outbound_secret_enc).toBeNull();
      expect(archivedConn.webhook_secret_enc).toBeNull();
      expect(archivedText).not.toContain(rawBefore.outbound_secret_enc);
      expect(archivedText).not.toContain(rawBefore.webhook_secret_enc);

      // Even if an archive carries active status and ciphertext, replaceAllTables forces disabled + null secrets.
      await fs.promises.writeFile(
        connNdjsonPath,
        `${JSON.stringify({
          ...archivedConn,
          status: 'active',
          disabled_at: null,
          outbound_secret_enc: 'tampered.enc.value',
          webhook_secret_enc: 'tampered.wh.value',
        })}\n`,
        'utf8'
      );

      await replaceAllTables(
        ['print_lab_connections', 'print_lab_profile_mappings'],
        dataDir,
        null,
        null,
        { allTables: ['print_lab_profile_mappings', 'print_lab_connections'] }
      );

      const restored = await db('print_lab_connections').where({ id: conn.id }).first();
      expect(restored).toBeTruthy();
      expect(restored.status).toBe('disabled');
      expect(restored.disabled_at).toBeTruthy();
      expect(restored.outbound_secret_enc).toBeNull();
      expect(restored.webhook_secret_enc).toBeNull();
      await expect(LC.reactivateConnection(db, conn.id)).rejects.toThrow(/credentials are required/i);

      // Mapping history is preserved.
      const restoredMappings = await db('print_lab_profile_mappings').where({ connection_id: conn.id });
      expect(restoredMappings).toHaveLength(1);
    } finally {
      authSpy.mockRestore();
      await fs.promises.rm(outDir, { recursive: true, force: true });
      await fs.promises.rm(extractDir, { recursive: true, force: true });
      await fs.promises.rm(ndjsonDir, { recursive: true, force: true });
    }
  });
});
