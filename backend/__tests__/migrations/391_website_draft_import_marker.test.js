/**
 * Migration 391: installs that ran migration 381 before it recorded the hash
 * of the draft it imported get that marker now, but only for a draft that is
 * demonstrably 381's import, untouched: revision 1, written by no admin,
 * nothing published, and exactly the shape 381 writes (one home page holding
 * the landing page as one legacy custom HTML block, 381's menu, footer and
 * theme). An edited draft is never marked.
 */
const crypto = require('crypto');
const { bootCrmDb } = require('../integration/helpers/crmDb');
const { decodeSettingValue } = require('../helpers/settingValue');
const m381 = require('../../migrations/core/381_website_legacy_landing');
const m391 = require('../../migrations/core/391_website_draft_import_marker');

jest.setTimeout(120000);

let db; let cleanup;
beforeAll(async () => { ({ db, cleanup } = await bootCrmDb()); });
afterAll(async () => { if (cleanup) await cleanup(); });

const MARKER = 'website_draft_legacy_import';
const setSetting = async (key, value) => {
  await db('app_settings').where({ setting_key: key }).del();
  await db('app_settings').insert({ setting_key: key, setting_value: JSON.stringify(value), setting_type: 'general', updated_at: new Date().toISOString() });
};
const marker = async () => {
  const row = await db('app_settings').where({ setting_key: MARKER }).first();
  return row ? decodeSettingValue(db, row.setting_value) : undefined;
};
const draft = () => db('website_documents').where({ state: 'draft' }).first();
const sha = (text) => crypto.createHash('sha256').update(text).digest('hex');

// An install as the first 381 left it: the draft imported, no marker.
async function ranOld381() {
  await db('website_documents').del();
  await db('app_settings').whereIn('setting_key', [MARKER, 'website_legacy_landing_migrated']).del();
  await setSetting('general_public_site_enabled', true);
  await setSetting('general_public_site_html', '<h1>Imported by the old 381</h1>');
  await setSetting('general_public_site_custom_css', '.old{}');
  await m381.up(db);
  await db('app_settings').where({ setting_key: MARKER }).del();
  expect(await draft()).toBeTruthy();
}

test('marks an untouched import; the builder then takes a landing page edited later', async () => {
  await ranOld381();
  await m391.up(db);
  expect(await marker()).toBe(sha((await draft()).document));

  // A stable build edits the landing page; the builder opens on beta.
  await setSetting('general_public_site_html', '<h1>Edited on stable</h1>');
  const { refreshUntouchedImport } = require('../../src/services/website/legacyLanding');
  const { normalizeDocument } = require('../../src/services/website/document');
  expect(await refreshUntouchedImport((raw) => normalizeDocument(raw).document)).toBe(true);
  expect(JSON.parse((await draft()).document).pages[0].blocks[0].html).toContain('Edited on stable');
});

test('marks an untouched import also when the landing page changed since 381', async () => {
  await ranOld381();
  await setSetting('general_public_site_html', '<h1>Changed before 391</h1>');
  await m391.up(db);
  expect(await marker()).toBe(sha((await draft()).document));
});

test.each([
  ['saved in the builder (a later revision)', async (row) => db('website_documents').where({ id: row.id }).update({ revision: 2 })],
  ['written by an admin', async (row) => db('website_documents').where({ id: row.id }).update({ updated_by: 1 })],
  ['with a block added', async (row) => {
    const doc = JSON.parse(row.document);
    doc.pages[0].blocks.push({ id: 'x', type: 'text', body: '<p>Mine</p>' });
    await db('website_documents').where({ id: row.id }).update({ document: JSON.stringify(doc) });
  }],
  ['with a second page', async (row) => {
    const doc = JSON.parse(row.document);
    doc.pages.push({ ...doc.pages[0], id: 'p2', slug: 'about', isHome: false });
    await db('website_documents').where({ id: row.id }).update({ document: JSON.stringify(doc) });
  }],
  ['with the menu changed', async (row) => {
    const doc = JSON.parse(row.document);
    doc.menu.sticky = false;
    await db('website_documents').where({ id: row.id }).update({ document: JSON.stringify(doc) });
  }],
  ['with something published', async (row) => db('website_documents').insert({ state: 'published', document: row.document, revision: 1, updated_at: new Date().toISOString() })],
])('never marks a draft %s', async (_name, change) => {
  await ranOld381();
  await change(await draft());
  await m391.up(db);
  expect(await marker()).toBeUndefined();
});

test('is idempotent and keeps a marker 381 wrote', async () => {
  await ranOld381();
  await m391.up(db);
  const first = await marker();
  await m391.up(db);
  expect(await marker()).toBe(first);
  await setSetting(MARKER, 'from-381');
  await m391.up(db);
  expect(await marker()).toBe('from-381');
});

test('does nothing without a draft or the tables', async () => {
  await db('website_documents').del();
  await db('app_settings').where({ setting_key: MARKER }).del();
  await m391.up(db);
  expect(await marker()).toBeUndefined();
});
