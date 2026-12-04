'use strict';

/**
 * Migration 391: the marker of an untouched landing page import, for
 * installs that ran migration 381 before it recorded one.
 *
 * 381 imports the single-page landing page into the website's draft. A build
 * without the website builder (stable) keeps editing the landing page, so
 * the builder's first open refreshes a draft that is still that import
 * (website/legacyLanding.refreshUntouchedImport). It knows the draft by
 * `website_draft_legacy_import`, the SHA-256 of the draft's text, which 381
 * now writes but did not when it first shipped on the beta line.
 *
 * The marker is written here only for a draft that is demonstrably 381's
 * import, untouched:
 *   - revision 1 and no updated_by: 381 inserts it so; a save in the builder
 *     raises the revision, and a draft the builder created on first open
 *     records the admin;
 *   - nothing is published;
 *   - exactly the document 381 writes, apart from its generated ids, the
 *     page's HTML and the CSS after 381's default stylesheet (the landing
 *     page may have changed since, which is the point): one home page
 *     holding one legacy custom HTML block, 381's menu, footer and theme, no
 *     other field.
 * Anything else, an edited draft above all, is left unmarked: the builder
 * then keeps the draft as it is, as before this migration.
 *
 * Idempotent: a marker already there (381's own, or this one's) is kept.
 */
const crypto = require('crypto');
// A snapshot, as 381 uses: its default stylesheet when it imported.
const { DEFAULT_PUBLIC_SITE_CSS } = require('./snapshots/381_public_site_defaults');

const MARKER = 'website_draft_legacy_import';

// Keys in a fixed order, so two equal documents compare equal as text.
function canonical(value) {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonical(value[key])}`).join(',')}}`;
  }
  return JSON.stringify(value === undefined ? null : value);
}

/** The document 381 writes, with its variable parts as placeholders. */
const TEMPLATE = canonical({
  version: 1,
  pages: [{
    id: 'PAGE', slug: 'home', title: 'Home', navLabel: '', hidden: false, isHome: true,
    seo: { title: '', description: '', image: null },
    blocks: [{ id: 'BLOCK', type: 'customHtml', variant: 'default', background: 'default', html: 'HTML', legacy: true }],
  }],
  menu: {
    layout: 'left', style: 'plain', sticky: true, transparent: false, mobile: 'dropdown', background: null, text: null,
    items: [{ id: 'PAGE', label: '', hidden: false, target: { kind: 'page', pageId: 'PAGE' } }],
  },
  footer: {
    columns: [{ id: 'brand', kind: 'brand', heading: '' }, { id: 'pages', kind: 'pages', heading: '' }],
    legal: 'column', copyright: '', background: 'default',
  },
  theme: { headingFont: null, bodyFont: null, buttonStyle: null, accent: null, background: null, text: null },
  customCss: 'CSS',
});

function isUntouchedImport(text) {
  let doc;
  try { doc = JSON.parse(text); } catch { return false; }
  const page = doc?.pages?.[0];
  const block = page?.blocks?.[0];
  const item = doc?.menu?.items?.[0];
  if (!page || !block || !item || typeof page.id !== 'string' || typeof block.id !== 'string') return false;
  if (typeof block.html !== 'string' || typeof doc.customCss !== 'string') return false;
  if (!doc.customCss.startsWith(DEFAULT_PUBLIC_SITE_CSS.trim())) return false;
  // The ids 381 generated, and the content the landing page gave it, as
  // the template's placeholders: what is left must be 381's document.
  const copy = JSON.parse(text);
  copy.pages[0].id = 'PAGE';
  copy.pages[0].blocks[0].id = 'BLOCK';
  copy.pages[0].blocks[0].html = 'HTML';
  copy.customCss = 'CSS';
  if (item.id !== page.id || item.target?.pageId !== page.id) return false;
  copy.menu.items[0].id = 'PAGE';
  if (copy.menu.items[0].target) copy.menu.items[0].target.pageId = 'PAGE';
  return canonical(copy) === TEMPLATE;
}

exports.up = async function up(knex) {
  if (!(await knex.schema.hasTable('website_documents')) || !(await knex.schema.hasTable('app_settings'))) return;
  if (await knex('app_settings').where({ setting_key: MARKER }).first()) return;
  if (await knex('website_documents').where({ state: 'published' }).first('id')) return;
  const draft = await knex('website_documents').where({ state: 'draft' }).first();
  if (!draft || Number(draft.revision) !== 1 || draft.updated_by != null) return;
  if (!isUntouchedImport(draft.document)) return;
  const hash = crypto.createHash('sha256').update(String(draft.document)).digest('hex');
  await knex('app_settings').insert({
    setting_key: MARKER, setting_value: JSON.stringify(hash), setting_type: 'general', updated_at: new Date().toISOString(),
  });
};

// No-op by design: the marker cannot be told apart from the one 381 writes,
// and the builder drops it on its first open anyway; removing it would only
// make an untouched import look edited.
exports.down = async function down() {};
