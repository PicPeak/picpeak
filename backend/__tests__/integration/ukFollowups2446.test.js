'use strict';

const request = require('supertest');
const {
  bootCrmDb, seedMinimal, assignAdminRole, mintAdminToken, buildRouteApp,
} = require('./helpers/crmDb');

describe('UK/IE follow-ups (#2446): customer_kind on create, email disclosures, VAT presets', () => {
  let db;
  let cleanup;
  let adminToken;
  let customersApp;
  let ledgerApp;
  let businessProfileService;
  let emailProcessor;

  beforeAll(async () => {
    ({ db, cleanup } = await bootCrmDb());
    const { adminId } = await seedMinimal(db);
    await assignAdminRole(db, adminId, 'super_admin');
    require('../../src/middleware/permissions').clearPermissionCache();
    adminToken = mintAdminToken(adminId);

    await db('feature_flags').insert({ key: 'accounting', value: 1 }).onConflict('key').merge({ value: 1 });

    customersApp = buildRouteApp('/api/admin/customers', require('../../src/routes/adminCustomers'));
    ledgerApp = buildRouteApp('/api/admin/ledger', require('../../src/routes/adminLedger'));
    businessProfileService = require('../../src/services/businessProfileService');
    emailProcessor = require('../../src/services/emailProcessor');
  }, 120000);

  afterAll(async () => {
    if (cleanup) await cleanup();
  });

  test('POST /api/admin/customers persists prefill.customer_kind on create', async () => {
    const res = await request(customersApp)
      .post('/api/admin/customers')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        email: 'soletrader@example.test',
        prefill: {
          first_name: 'Sam',
          last_name: 'Taylor',
          customer_kind: 'business',
        },
      });
    expect(res.status).toBe(201);
    const createdId = res.body?.customer?.id || res.body?.id;
    expect(createdId).toBeTruthy();

    const row = await db('customer_accounts').where({ id: createdId }).first();
    expect(row.customer_kind).toBe('business');
  });

  test('email signature expands {{company_disclosures}} for UK business profiles', async () => {
    await db('business_profile').where({ id: 1 }).update({
      country_code: 'GB',
      company_name: 'North Light Studio',
      legal_form: 'ltd',
      registered_name: 'North Light Studio Ltd',
      company_number: '12345678',
      jurisdiction: 'england_wales',
      registered_office: '10 High Street, London SW1A 1AA',
      email_signature_enabled: true,
      email_signature_extra: 'Thank you.\n{{company_disclosures}}',
    });
    businessProfileService.invalidateEmailSignatureCache();

    const sig = await businessProfileService.getEmailSignature();
    const html = await emailProcessor.wrapEmailHtml('<p>Hi</p>', 'Subject', 'en');
    const text = emailProcessor.renderEmailSignatureText(sig, {
      brandingCompanyName: 'North Light Studio',
      language: 'en',
    });

    expect(html).not.toContain('{{company_disclosures}}');
    expect(html).toContain('North Light Studio Ltd');
    expect(html).toContain('12345678');
    expect(html).toContain('10 High Street, London SW1A 1AA');
    expect(text).toContain('North Light Studio Ltd');
    expect(text).toContain('12345678');
  });

  test('POST /api/admin/ledger/vat-codes/presets adds GB and IE codes non-destructively', async () => {
    const gbRes = await request(ledgerApp)
      .post('/api/admin/ledger/vat-codes/presets')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ country: 'GB' });
    expect(gbRes.status).toBe(200);
    expect(gbRes.body.country).toBe('GB');
    expect(gbRes.body.added).toEqual(expect.arrayContaining(['GB20', 'GB05', 'GB00', 'GBEX', 'GBOS']));

    // Re-applying is idempotent and skips already-existing codes.
    const gbAgain = await request(ledgerApp)
      .post('/api/admin/ledger/vat-codes/presets')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ country: 'GB' });
    expect(gbAgain.status).toBe(200);
    expect(gbAgain.body.added).toEqual([]);
    expect(gbAgain.body.skipped).toEqual(expect.arrayContaining(['GB20', 'GB05']));

    const ieRes = await request(ledgerApp)
      .post('/api/admin/ledger/vat-codes/presets')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ country: 'IE' });
    expect(ieRes.status).toBe(200);
    expect(ieRes.body.country).toBe('IE');
    expect(ieRes.body.added).toEqual(expect.arrayContaining(['IE23', 'IE135', 'IE00', 'IEEX', 'IERC']));
  });
});
