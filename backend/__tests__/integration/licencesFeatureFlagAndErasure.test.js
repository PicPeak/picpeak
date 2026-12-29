/**
 * Real-DB integration test for PR #2902 (Image usage licences):
 * - Verifies migration 412 tables exist on the migrated database.
 * - Proves customer licence routes return 403 when the `licences` feature flag
 *   is off (default, no row in feature_flags) and 200 once enabled.
 * - Proves GDPR customer erasure clears requester_name, requester_company,
 *   requester_email, and free-text customer_note on licence_requests, as well
 *   as licensee PII on image_licences.
 */
'use strict';

const request = require('supertest');
const express = require('express');
const cookieParser = require('cookie-parser');
const jwt = require('jsonwebtoken');

const { bootCrmDb, seedMinimal, setFeatureFlags } = require('./helpers/crmDb');

process.env.JWT_SECRET = process.env.JWT_SECRET || 'licences-integration-test-secret';

function signCustomerJwt(customerId) {
  return jwt.sign(
    { customerId, type: 'customer' },
    process.env.JWT_SECRET,
    { expiresIn: '1h', issuer: 'picpeak-auth' },
  );
}

describe('image usage licences feature flag & GDPR erasure (real DB)', () => {
  let db;
  let cleanup;
  let app;
  let adminId;
  let customerId;
  let invalidateFeatureFlagCache;

  beforeAll(async () => {
    ({ db, cleanup } = await bootCrmDb());
    ({ adminId, customerId } = await seedMinimal(db));
    ({ invalidateFeatureFlagCache } = require('../../src/middleware/requireFeatureFlag'));

    app = express();
    app.use(express.json());
    app.use(cookieParser());
    app.use('/api/customer', require('../../src/routes/customer'));
  }, 120000);

  afterAll(async () => {
    if (cleanup) await cleanup();
  });

  beforeEach(async () => {
    await db('feature_flags').where({ key: 'licences' }).del();
    invalidateFeatureFlagCache();
  });

  test('migration 412 creates licence tables and customer routes are 403 while licences flag is off', async () => {
    expect(await db.schema.hasTable('licence_option_groups')).toBe(true);
    expect(await db.schema.hasTable('licence_requests')).toBe(true);
    expect(await db.schema.hasTable('image_licences')).toBe(true);

    const cookie = `customer_token=${signCustomerJwt(customerId)}`;

    const listOff = await request(app)
      .get('/api/customer/licences')
      .set('Cookie', cookie);
    expect(listOff.status).toBe(403);

    const pdfOff = await request(app)
      .get('/api/customer/licences/1/pdf')
      .set('Cookie', cookie);
    expect(pdfOff.status).toBe(403);

    // Enable the licences feature flag and verify the customer route opens up
    await setFeatureFlags(db, { licences: true });
    invalidateFeatureFlagCache();

    const listOn = await request(app)
      .get('/api/customer/licences')
      .set('Cookie', cookie);
    expect(listOn.status).toBe(200);
    expect(listOn.body).toEqual({ licences: [], requests: [] });
  });

  test('eraseCustomer clears requester PII and customer_note on licence_requests and licensee PII on image_licences', async () => {
    const customerAccountsService = require('../../src/services/customerAccountsService');
    const nowIso = new Date().toISOString();

    const insertedReq = await db('licence_requests').insert({
      customer_account_id: customerId,
      requester_name: 'Jane Client',
      requester_company: 'Acme Brand GmbH',
      requester_email: 'jane@acme.example',
      photo_ids_json: '[1,2]',
      selected_options_json: '[]',
      customer_note: 'Please call me at +49 170 5551234 regarding billboard use.',
      status: 'pending',
      created_at: nowIso,
      updated_at: nowIso,
    }).returning('id');
    const requestId = insertedReq[0]?.id ?? insertedReq[0];

    const insertedLic = await db('image_licences').insert({
      licence_number: 'LIC-2026-0001',
      licence_request_id: requestId,
      customer_account_id: customerId,
      licensee_name: 'Jane Client',
      licensee_company: 'Acme Brand GmbH',
      licensee_email: 'jane@acme.example',
      photo_snapshot_json: '[]',
      scope_snapshot_json: '[]',
      price_cents: 25000,
      currency: 'EUR',
      status: 'active',
      issued_at: nowIso,
      created_at: nowIso,
      updated_at: nowIso,
    }).returning('id');
    const licenceId = insertedLic[0]?.id ?? insertedLic[0];

    await customerAccountsService.eraseCustomer(customerId, adminId);

    const erasedReq = await db('licence_requests').where({ id: requestId }).first();
    expect(erasedReq.requester_name).toBeNull();
    expect(erasedReq.requester_company).toBeNull();
    expect(erasedReq.requester_email).toBeNull();
    expect(erasedReq.customer_note).toBeNull();

    const erasedLic = await db('image_licences').where({ id: licenceId }).first();
    expect(erasedLic.licensee_name).toBeNull();
    expect(erasedLic.licensee_company).toBeNull();
    expect(erasedLic.licensee_email).toBeNull();
  });
});
