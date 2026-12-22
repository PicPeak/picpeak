'use strict';

const { bootCrmDb, seedMinimal } = require('./helpers/crmDb');

describe('Ireland (IE) jurisdiction: VAT validation, contracts, disclosures, and invoices', () => {
  let db;
  let cleanup;
  let businessProfileService;
  let contractBlocksService;
  let regionalClauses;
  let contractRenderContext;

  beforeAll(async () => {
    ({ db, cleanup } = await bootCrmDb());
    await seedMinimal(db);
    businessProfileService = require('../../src/services/businessProfileService');
    contractBlocksService = require('../../src/services/contractBlocksService');
    regionalClauses = require('../../src/services/contract/regionalClauses');
    contractRenderContext = require('../../src/services/contract/renderContext');
    await contractBlocksService.listBlocks();
  }, 120000);

  afterAll(async () => {
    if (cleanup) await cleanup();
  });

  test('validates Irish VAT numbers on business profile save and accepts DAC/CLG legal forms + director_names', async () => {
    await expect(businessProfileService.updateProfile({
      country_code: 'IE',
      vat_id: 'IE6388047A', // bad check letter
    })).rejects.toMatchObject({ code: 'INVALID_IE_VAT_NUMBER', statusCode: 400 });

    const { profile } = await businessProfileService.updateProfile({
      country_code: 'IE',
      company_name: 'Atlantic Light Photography',
      vat_id: 'IE6388047V',
      legal_form: 'dac',
      registered_name: 'Atlantic Light Photography DAC',
      company_number: '654321',
      registered_office: '12 Quay Street, Galway, H91 AB12',
      director_names: 'Aoife Murphy, Liam O\'Connor',
    });
    expect(profile.country_code).toBe('IE');
    expect(profile.vat_id).toBe('IE6388047V');
    expect(profile.legal_form).toBe('dac');
    expect(profile.director_names).toBe('Aoife Murphy, Liam O\'Connor');
  });

  test('fits standard contract template to Ireland for consumers vs businesses', async () => {
    const baseItems = [
      { kind: 'block', section: 'scope', block_slug: 'scope_services', position: 1 },
      { kind: 'block', section: 'commercial', block_slug: 'cancellation_tiered', position: 2 },
      { kind: 'block', section: 'privacy', block_slug: 'dsgvo_data_protection', position: 3 },
      { kind: 'block', section: 'closing', block_slug: 'closing_jurisdiction_ch', position: 4 },
    ];

    const consumerVersion = { template_is_system: true, items: baseItems.map((i) => ({ ...i })) };
    await regionalClauses.fitVersionToBusiness(consumerVersion, 'IE', { company_name: null, vat_id: null });
    const consumerSlugs = consumerVersion.items.map((i) => i.block_slug);
    expect(consumerSlugs).toEqual([
      'scope_services',
      'moral_rights_ie',
      'portfolio_consent_ie',
      'deposit_cancellation_ie',
      'consumer_cancellation_ie',
      'data_protection_ie',
      'closing_jurisdiction_ie',
    ]);

    const businessVersion = { template_is_system: true, items: baseItems.map((i) => ({ ...i })) };
    await regionalClauses.fitVersionToBusiness(businessVersion, 'IE', { company_name: 'Acme Ltd', customer_kind: 'business' });
    const businessSlugs = businessVersion.items.map((i) => i.block_slug);
    expect(businessSlugs).not.toContain('consumer_cancellation_ie');
    expect(businessSlugs).toContain('closing_jurisdiction_ie');
  });

  test('resolves {{governing_law}} to Ireland / Irland for an Irish business', async () => {
    const enCtx = await contractRenderContext.buildPlaceholderContext({ language: 'en' }, {});
    const deCtx = await contractRenderContext.buildPlaceholderContext({ language: 'de' }, {});
    expect(enCtx.governing_law).toBe('Ireland');
    expect(deCtx.governing_law).toBe('Irland');
  });

  test('keeps VAT round-down strictly GB-only (Ireland uses nearest-cent rounding)', async () => {
    const { roundsVatDown } = require('../../src/utils/vatAmount');
    expect(await roundsVatDown(db)).toBe(false);
  });

  test('validates legal_form per country (accepts plc/uc for IE, rejects llp on IE and dac on GB)', async () => {
    await expect(
      businessProfileService.updateProfile({ country_code: 'IE', legal_form: 'plc' }, 1)
    ).resolves.toBeDefined();
    await expect(
      businessProfileService.updateProfile({ country_code: 'IE', legal_form: 'uc' }, 1)
    ).resolves.toBeDefined();
    await expect(
      businessProfileService.updateProfile({ country_code: 'IE', legal_form: 'llp' }, 1)
    ).rejects.toThrow(/Invalid legal_form/);
    await expect(
      businessProfileService.updateProfile({ country_code: 'GB', vat_id: '', legal_form: 'dac' }, 1)
    ).rejects.toThrow(/Invalid legal_form/);
  });

  test('expands {{company_disclosures}} in email signatures for Irish companies including CRO and directors', async () => {
    const emailProcessor = require('../../src/services/emailProcessor');
    await businessProfileService.updateProfile({
      country_code: 'IE',
      company_name: 'Emerald Light Studio',
      legal_form: 'ltd',
      registered_name: 'Emerald Light Studio Limited',
      company_number: '654321',
      registered_office: '14 Grafton Street, Dublin 2, D02 R598',
      director_names: 'Aoife Murphy, Liam O\'Connor (British)',
      email_signature_enabled: true,
      email_signature_extra: 'Kind regards,\n{{company_disclosures}}',
    }, 1);
    businessProfileService.invalidateEmailSignatureCache();

    const sig = await businessProfileService.getEmailSignature();
    const html = await emailProcessor.wrapEmailHtml('<p>Hello</p>', 'Subject', 'en');
    const text = emailProcessor.renderEmailSignatureText(sig, {
      brandingCompanyName: 'Emerald Light Studio',
      language: 'en',
    });

    expect(html).not.toContain('{{company_disclosures}}');
    expect(html).toContain('Emerald Light Studio Limited');
    expect(html).toContain('CRO no. 654321');
    expect(html).toContain('14 Grafton Street, Dublin 2, D02 R598');
    expect(html).toContain('Aoife Murphy');
    expect(text).toContain('CRO no. 654321');
    expect(text).toContain('Aoife Murphy');
  });

  test('seeds all Ireland contract blocks inside ALLOWED_SECTIONS and self-heals legacy payment section', async () => {
    const ieSlugs = [
      'closing_jurisdiction_ie',
      'data_protection_ie',
      'moral_rights_ie',
      'portfolio_consent_ie',
      'deposit_cancellation_ie',
      'consumer_cancellation_ie',
    ];
    const rows = await db('contract_blocks').whereIn('slug', ieSlugs);
    expect(rows).toHaveLength(ieSlugs.length);
    for (const row of rows) {
      expect(contractBlocksService.ALLOWED_SECTIONS).toContain(row.section);
    }
    expect(rows.find((r) => r.slug === 'deposit_cancellation_ie').section).toBe('commercial');
    expect(rows.find((r) => r.slug === 'consumer_cancellation_ie').section).toBe('commercial');

    // Simulate an install that seeded both IE deposit/cancellation blocks with the legacy invalid 'payment' section.
    await db('contract_blocks')
      .whereIn('slug', ['deposit_cancellation_ie', 'consumer_cancellation_ie'])
      .update({ section: 'payment' });
    const depositId = rows.find((r) => r.slug === 'deposit_cancellation_ie').id;
    const [cust] = await db('customer_accounts').insert({
      email: 'ie-heal@example.com',
      password_hash: 'x',
      display_name: 'IE Heal Customer',
      is_active: true,
      created_at: new Date(),
      updated_at: new Date(),
    }).returning('id');
    const customerId = typeof cust === 'object' ? cust.id : cust;
    const [draftContract] = await db('contracts').insert({
      contract_number: 'IE-HEAL-DRAFT',
      customer_account_id: customerId,
      title: 'Draft IE heal test',
      status: 'draft',
      issue_date: '2026-12-22',
      created_at: new Date(),
      updated_at: new Date(),
    }).returning('id');
    const draftContractId = typeof draftContract === 'object' ? draftContract.id : draftContract;
    const [sentContract] = await db('contracts').insert({
      contract_number: 'IE-HEAL-SENT',
      customer_account_id: customerId,
      title: 'Sent IE heal test',
      status: 'sent',
      issue_date: '2026-12-22',
      created_at: new Date(),
      updated_at: new Date(),
    }).returning('id');
    const sentContractId = typeof sentContract === 'object' ? sentContract.id : sentContract;
    await db('contract_block_inclusions').insert([
      { contract_id: draftContractId, block_id: depositId, section: 'payment', position: 1, included: true },
      { contract_id: sentContractId, block_id: depositId, section: 'payment', position: 1, included: true },
    ]);

    contractBlocksService._resetSystemBlocksSeededForTest();
    await contractBlocksService.ensureSystemBlocksSeeded();
    const healed = await db('contract_blocks').whereIn('slug', ['deposit_cancellation_ie', 'consumer_cancellation_ie']);
    for (const row of healed) expect(row.section).toBe('commercial');
    expect((await db('contract_block_inclusions').where({ contract_id: draftContractId, block_id: depositId }).first()).section).toBe('commercial');
    // Frozen/sent contracts must remain untouched for evidentiary integrity.
    expect((await db('contract_block_inclusions').where({ contract_id: sentContractId, block_id: depositId }).first()).section).toBe('payment');
  });
});
