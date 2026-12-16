/**
 * Polish contracts (migration 404): Polish clause text, legal notice and
 * declaration — and nothing that changes a non-Polish contract's frozen
 * content or the hash its signatures are bound to.
 */
const { bootCrmDb } = require('./helpers/crmDb');

jest.setTimeout(120000);

let db; let cleanup;
let content; let consents; let legalNotice; let blocks;

beforeAll(async () => {
  ({ db, cleanup } = await bootCrmDb());
  content = require('../../src/services/contract/content');
  consents = require('../../src/services/contract/consents');
  legalNotice = require('../../src/services/contract/legalNotice');
  blocks = require('../../src/services/contractBlocksService');
});
afterAll(async () => { if (cleanup) await cleanup(); });

describe('clause text', () => {
  it('migration 404 adds the Polish block and snapshot columns', async () => {
    expect(await db.schema.hasColumn('contract_blocks', 'body_text_pl')).toBe(true);
    expect(await db.schema.hasColumn('contract_block_inclusions', 'body_text_pl_snapshot')).toBe(true);
  });

  it('stores a library block\'s Polish body and reads it back as part of its locale map', async () => {
    const created = await blocks.createBlock({
      name: 'Polish test clause', section: 'basics', bodyText: 'English body', bodyTextPl: 'Polska treść',
    });
    expect(created.body_text_pl).toBe('Polska treść');
    expect(content.blockBodies(created)).toMatchObject({ en: 'English body', pl: 'Polska treść' });
    const updated = await blocks.updateBlock(created.id, { bodyTextPl: 'Nowa treść' });
    expect(updated.body_text_pl).toBe('Nowa treść');
  });

  it('picks Polish for a Polish contract and falls back to English without it', () => {
    expect(content.pickLocale({ en: 'E', de: 'D', pl: 'P' }, 'pl')).toBe('P');
    expect(content.pickLocale({ en: 'E', de: 'D' }, 'pl')).toBe('E');
    expect(content.sanitizeLocaleMap({ pl: 'P' }, 'Clause')).toEqual({ pl: 'P' });
  });

  it('leaves a map without Polish byte-identical', () => {
    const map = { en: 'E', de: 'D' };
    expect(content.serializeLocaleMap(map)).toBe(JSON.stringify(map));
    expect(content.snapshotColumns(map)).toMatchObject({ body_text_snapshot: 'E', body_text_pl_snapshot: null });
  });
});

describe('legal notice', () => {
  afterEach(async () => { await db('app_settings').where({ setting_key: 'crm_contracts_legal_notice' }).del(); });

  it('freezes the same English and German notice as before for every other contract', async () => {
    for (const language of [undefined, 'en', 'de', 'fr']) {
      // eslint-disable-next-line no-await-in-loop
      expect(await legalNotice.currentLegalNotice({ language })).toEqual(legalNotice.DEFAULT_LEGAL_NOTICE);
    }
  });

  it('adds the Polish notice to a Polish contract, the configured one when set', async () => {
    const frozen = await legalNotice.currentLegalNotice({ language: 'pl' });
    expect(frozen).toEqual({ ...legalNotice.DEFAULT_LEGAL_NOTICE, pl: legalNotice.POLISH_LEGAL_NOTICE });
    expect(legalNotice.pickNotice(frozen, 'pl')).toBe(legalNotice.POLISH_LEGAL_NOTICE);

    await db('app_settings').insert({
      setting_key: 'crm_contracts_legal_notice', setting_value: JSON.stringify({ pl: 'Własna informacja' }),
      setting_type: 'crm', updated_at: new Date().toISOString(),
    });
    expect((await legalNotice.currentLegalNotice({ language: 'pl' })).pl).toBe('Własna informacja');
  });
});

describe('declarations', () => {
  const shippedHash = () => consents.textSha256(consents.DEFAULT_CONSENTS[0]);

  it('gives every other contract the shipped declaration, hash unchanged', async () => {
    for (const language of ['en', 'de', 'fr', null]) {
      // eslint-disable-next-line no-await-in-loop
      const [declaration] = await consents.forContract({ language, template_version_id: null });
      expect(declaration.text).toEqual(consents.DEFAULT_CONSENTS[0].text);
      expect(consents.textSha256(declaration)).toBe(shippedHash());
    }
  });

  it('adds the Polish wording to a Polish contract\'s own copy only', async () => {
    const [declaration] = await consents.forContract({ language: 'pl', template_version_id: null });
    expect(declaration.text.pl).toBe(consents.POLISH_DEFAULT_ACCEPTANCE);
    expect(declaration.text.en).toBe(consents.DEFAULT_CONSENTS[0].text.en);
    expect(consents.pickText(declaration, 'pl')).toBe(consents.POLISH_DEFAULT_ACCEPTANCE);
    expect(consents.DEFAULT_CONSENTS[0].text.pl).toBeUndefined();
  });

  it('never rewrites a declaration the studio worded itself', () => {
    const own = [{ key: 'acceptance', required: true, version: 2, text: { en: 'Our own wording.' } }];
    const studioPolish = [{ ...consents.DEFAULT_CONSENTS[0], text: { ...consents.DEFAULT_CONSENTS[0].text, pl: 'Nasza treść.' } }];
    expect(consents._internal.withPolishDefault(own)).toEqual(own);
    expect(consents._internal.withPolishDefault(studioPolish)[0].text.pl).toBe('Nasza treść.');
  });

  it('lets a template carry Polish wording', () => {
    const [saved] = consents.sanitizeConsents([{ key: 'photos', required: false, text: { en: 'Photos ok', pl: 'Zgoda na zdjęcia' } }]);
    expect(saved.text).toEqual({ en: 'Photos ok', pl: 'Zgoda na zdjęcia' });
  });
});
