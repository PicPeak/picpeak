/**
 * Polish contract clause text (migration 403), and nothing that changes a
 * non-Polish contract's frozen content or the hash its signatures are bound to.
 */
const { bootCrmDb } = require('./helpers/crmDb');

jest.setTimeout(120000);

let db; let cleanup;
let content; let blocks;

beforeAll(async () => {
  ({ db, cleanup } = await bootCrmDb());
  content = require('../../src/services/contract/content');
  blocks = require('../../src/services/contractBlocksService');
});
afterAll(async () => { if (cleanup) await cleanup(); });

describe('clause text', () => {
  it('migration 403 adds the Polish block and snapshot columns', async () => {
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
