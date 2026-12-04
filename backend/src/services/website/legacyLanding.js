/**
 * The single-page landing page and the website builder (issue 2618): what a
 * website starts from (the imported landing page, else the starter site),
 * and telling the admins of an install that migration 381 moved into the
 * builder where their page went.
 */
const crypto = require('crypto');
const { db } = require('../../database/db');
const { getAppSettings } = require('../../utils/appSettings');
const { legacyImport, newPageId } = require('./document');
const { flag } = require('./validators');
const { parseDocument, readRow } = require('./rows');

function starterDocument() {
  const home = newPageId();
  return {
    pages: [{
      id: home,
      slug: 'home',
      title: 'Home',
      isHome: true,
      blocks: [
        // The block ids here are fixed so the hero's button finds the
        // contact form.
        { id: 'hero', type: 'hero', variant: 'minimal', heading: 'Photography for the moments that matter', subheading: 'Weddings, portraits and events, told honestly and beautifully.', buttonLabel: 'Get in touch', buttonTarget: { kind: 'anchor', pageId: home, blockId: 'contact' } },
        { id: 'about', type: 'text', variant: 'center', heading: 'About', body: '<p>Tell your visitors who you are and how you work.</p>' },
        { id: 'contact', type: 'contact', variant: 'simple', heading: 'Let’s talk', intro: 'Tell me about your plans.' },
      ],
    }],
  };
}

/** The single-page landing page as a first draft (document.js legacyImport). */
async function legacySite() {
  const settings = await getAppSettings(['general_public_site_enabled', 'general_public_site_html', 'general_public_site_custom_css']);
  return legacyImport({
    enabled: flag(settings.general_public_site_enabled),
    html: settings.general_public_site_html,
    css: settings.general_public_site_custom_css,
  });
}

/**
 * The document a site starts from the first time the builder opens: the
 * imported landing page, else the starter. Nothing anyone published changes
 * until they publish the builder's version.
 */
async function initialDocument() {
  const legacy = await legacySite();
  if (legacy.document) return { document: legacy.document, imported: true };
  return { document: starterDocument(), imported: false, ...(legacy.refused ? { refused: legacy.refused } : {}) };
}

// The SHA-256 of the draft as migration 381's landing page import stored
// it. Until the builder first opens, the draft is that import, untouched,
// while its text still hashes to this.
const IMPORT_MARKER = 'website_draft_legacy_import';
const hashOf = (text) => crypto.createHash('sha256').update(String(text)).digest('hex');

// What an import carries over from the landing page: the page and its CSS.
// The ids differ on every import, so they are not compared.
function importedContent(document) {
  const block = document?.pages?.[0]?.blocks?.find((b) => b.type === 'customHtml' && b.legacy === true);
  return block ? JSON.stringify([block.html, document.customCss || '']) : null;
}

/**
 * The builder's first open after migration 381 imported the landing page:
 * a draft still untouched (nobody saved it, nothing published) is refreshed
 * to what a first open would start from now: the landing page as it is
 * (which a build without the builder may have edited), or the starter site
 * when it is no longer in use. Once, then the marker goes: a draft anyone edited, and
 * any later open, keep the draft as it is. Returns whether it was refreshed.
 */
async function refreshUntouchedImport(normalize) {
  const marker = (await getAppSettings([IMPORT_MARKER]))[IMPORT_MARKER];
  if (typeof marker !== 'string' || !marker) return false;
  let refreshed = false;
  const draft = await readRow('draft');
  if (draft && hashOf(draft.document) === marker && !(await readRow('published'))) {
    // What a first open would start from now: the landing page as it is, or,
    // when it is no longer in use (switched off at the template), the
    // starter site; the import's old content must not outlive it.
    const { document: raw } = await initialDocument();
    if (importedContent(parseDocument(draft)) !== importedContent(raw)) {
      refreshed = !!(await db('website_documents')
        .where({ state: 'draft', revision: draft.revision, document: draft.document })
        .update({ document: JSON.stringify(normalize(raw)), revision: Number(draft.revision) + 1, updated_at: new Date().toISOString() }));
    }
  }
  await db('app_settings').where({ setting_key: IMPORT_MARKER }).del();
  return refreshed;
}

const LEGACY_NOTICE = 'website_legacy_landing';

/** An install migration 381 moved into the builder, whose old page `/` still serves. */
async function legacyLandingLive(published) {
  if (published) return false;
  const settings = await getAppSettings(['website_legacy_landing_migrated']);
  return flag(settings.website_legacy_landing_migrated);
}

/**
 * Whether the landing page was in use once, though it may be switched off
 * now (switched off, the untouched template no longer counts as used):
 * migration 381 marked the install, or the draft holds the page the builder
 * imported from it.
 */
async function legacyLandingWasShown() {
  if (flag((await getAppSettings(['website_legacy_landing_migrated'])).website_legacy_landing_migrated)) return true;
  const draft = parseDocument(await readRow('draft'));
  return !!draft?.pages?.some((page) => (page.blocks || []).some((block) => block.type === 'customHtml' && block.legacy === true));
}

/** Whether this admin is still to be told where the landing page went. */
async function legacyLandingNotice(adminId) {
  if (!(await legacyLandingLive(await readRow('published')))) return false;
  return !(await db('admin_notice_dismissals').where({ admin_id: adminId, notice_key: LEGACY_NOTICE }).first('id'));
}

async function dismissLegacyLandingNotice(adminId) {
  await db('admin_notice_dismissals')
    .insert({ admin_id: adminId, notice_key: LEGACY_NOTICE, dismissed_at: new Date().toISOString() })
    .onConflict(['admin_id', 'notice_key']).ignore();
}

/** The import refusal the editor shows while the old page is still what / serves. */
async function importRefusal({ published }) {
  if (published) return null;
  return (await legacySite()).refused || null;
}

module.exports = {
  refreshUntouchedImport,
  legacySite, initialDocument, legacyLandingLive, legacyLandingWasShown, legacyLandingNotice, dismissLegacyLandingNotice, importRefusal };
