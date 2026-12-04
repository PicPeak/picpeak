'use strict';
/**
 * The website builder (issue 2618) through a .picpeak export and its import
 * onto an install that lost it: the published site renders the same pages
 * with the same images and fonts, and everything else the builder stores
 * comes back (the draft, the contact form settings, page views, the gallery
 * opt-in, the notices and the imported-landing-page marker, the feature
 * flag, the contact mail templates). The
 * Friendly Captcha key travels encrypted, as the other stored secrets do:
 * readable with the same server secret, flagged for re-entry under another.
 * The contact confirmation reservations stay out of the archive.
 *
 * importFromPicpeak runs the coordinated portable restore, which needs a
 * Linux host (portableRestoreCapability); elsewhere the round trip skips.
 */
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-secret-at-least-32-characters-long!!';
const fs = require('fs');
const path = require('path');
const express = require('express');
const request = require('supertest');
const sharp = require('sharp');
const {
  bootCrmDb, seedMinimal, assignAdminRole, mintAdminToken, setFeatureFlags,
} = require('./helpers/crmDb');

jest.setTimeout(240000);
const linuxTest = process.platform === 'linux' ? test : test.skip;

let db; let cleanup; let app; let adminId;
let service; let cache; let fonts; let contactSettings; let pageViews;
const auth = () => ({ Authorization: `Bearer ${mintAdminToken(adminId)}` });
const storageFile = (key) => path.join(process.env.STORAGE_PATH, ...key.split('/'));
const API_KEY = 'A1-friendly-captcha-api-key';
const MAIL_TEMPLATES = ['website_contact_admin', 'website_contact_confirmation'];

beforeAll(async () => {
  ({ db, cleanup } = await bootCrmDb());
  ({ adminId } = await seedMinimal(db));
  await assignAdminRole(db, adminId, 'super_admin');
  require('../../src/middleware/permissions').clearPermissionCache();
  await setFeatureFlags(db, { websiteBuilder: true });
  service = require('../../src/services/website/service');
  cache = require('../../src/services/website/cache');
  fonts = require('../../src/services/fontsService');
  contactSettings = require('../../src/services/website/contactSettings');
  pageViews = require('../../src/services/website/pageViews');

  app = express();
  app.use(express.json({ limit: '2mb' }));
  app.use('/api/admin/website', require('../../src/routes/adminWebsite'));
  app.use('/site-media', require('../../src/routes/publicWebsiteMedia'));
  // As server.js serves the uploaded fonts.
  const { fontStaticOpts } = require('../../src/middleware/fontReadThrough');
  app.use('/fonts', require('../../src/middleware/secureStatic')(path.join(process.env.STORAGE_PATH, 'fonts'), fontStaticOpts));
  // eslint-disable-next-line no-unused-vars
  app.use((err, req, res, next) => res.status(err.statusCode || err.status || 500).json({ error: err.message, code: err.code }));
});

afterAll(async () => { if (cleanup) await cleanup(); });

// What a visitor gets for each address: the home page, a page, a legal page
// and the not-found page. A font's address carries its file's time (a
// restored file is a new one to browsers), so the version is left out here
// and the font itself fetched instead.
async function publicSite() {
  cache.clearWebsiteCache();
  fonts.clearFontsCache();
  require('../../src/middleware/requireFeatureFlag').invalidateFeatureFlagCache();
  const pages = {};
  for (const slug of ['', 'about', 'impressum', 'no-such-page']) {
    const page = await service.resolvePublicPage(slug);
    pages[slug] = page && { status: page.status, html: page.html.replace(/(\/fonts\/[^"')?]+)\?v=[a-z0-9]+/g, '$1?v=') };
  }
  return pages;
}

const fetchBytes = async (url) => {
  const res = await request(app).get(url).buffer(true).parse((r, done) => {
    const chunks = [];
    r.on('data', (c) => chunks.push(c));
    r.on('end', () => done(null, Buffer.concat(chunks)));
  });
  return { status: res.status, body: res.body };
};

// Everything the builder keeps besides the pages, as the admin API and the
// services read it.
async function builderState() {
  const settings = await contactSettings.readContactSettings();
  const editor = (await request(app).get('/api/admin/website').set(auth())).body;
  const event = await db('events').where({ slug: 'on-the-website' }).first('show_on_website');
  const templates = await db('email_templates').whereIn('template_key', MAIL_TEMPLATES).orderBy('template_key').pluck('template_key');
  const marker = await db('app_settings').where({ setting_key: 'website_legacy_landing_migrated' }).first('setting_value');
  return {
    settings,
    draft: editor.document,
    hasUnpublishedChanges: editor.hasUnpublishedChanges,
    stats: await pageViews.pageViewStats(30),
    dismissed: await db('admin_notice_dismissals').where({ admin_id: adminId }).pluck('notice_key'),
    onWebsite: Boolean(Number(event.show_on_website)),
    templates,
    legacyLandingMarker: marker && marker.setting_value,
  };
}

async function seedWebsite() {
  await fonts.saveUploadedFont({ family: 'Studio Serif', weight: 400, generic: 'serif', buffer: Buffer.concat([Buffer.from('wOF2'), Buffer.alloc(120, 7)]) });
  const png = await sharp({ create: { width: 1600, height: 900, channels: 3, background: { r: 20, g: 120, b: 80 } } }).png().toBuffer();
  const asset = (await request(app).post('/api/admin/website/assets').set(auth()).attach('file', png, 'hero.png').expect(201)).body.asset;
  await db('events').insert({
    slug: 'on-the-website', event_type: 'wedding', event_name: 'On the website', event_date: '2026-06-01',
    host_email: 'h@example.com', admin_email: 'a@example.com', password_hash: 'x', require_password: 0,
    share_link: '/gallery/on-the-website/tok', share_token: 'secret-share-token-website',
    expires_at: new Date(Date.now() + 30 * 86400000).toISOString(),
    is_active: 1, is_archived: 0, is_draft: 0, show_on_website: 1, created_at: new Date().toISOString(),
  });

  const document = (aboutText) => ({
    theme: { headingFont: 'Studio Serif' },
    pages: [
      { id: 'home', title: 'Home', slug: 'home', isHome: true, blocks: [
        { id: 'h1', type: 'hero', variant: 'overlay', heading: 'Light and honest stories', image: { source: 'asset', id: asset.id } },
        { id: 'c1', type: 'contact', heading: 'Write to us' },
      ] },
      { id: 'about', title: 'About', slug: 'about', blocks: [{ id: 't1', type: 'text', heading: 'About us', body: `<p>${aboutText}</p>` }] },
    ],
  });
  let revision = (await request(app).get('/api/admin/website').set(auth())).body.draft.revision;
  revision = (await request(app).put('/api/admin/website/draft').set(auth()).send({ document: document('Since 2010.'), revision }).expect(200)).body.draft.revision;
  await request(app).post('/api/admin/website/publish').set(auth()).send({ revision }).expect(200);
  await request(app).put('/api/admin/website/visibility').set(auth()).send({ enabled: true }).expect(200);
  // A later draft, not published.
  await request(app).put('/api/admin/website/draft').set(auth()).send({ document: document('Since 2010, in the Alps.'), revision }).expect(200);

  await request(app).put('/api/admin/website/contact-settings').set(auth()).send({
    revision: 0,
    contact: { recipients: ['studio@example.com'], confirmation: true },
    captcha: { provider: 'friendly', friendly: { siteKey: 'FCMSITEKEY12345', apiKey: API_KEY, endpoint: 'eu' } },
  }).expect(200);
  await db('website_page_views').insert([
    { day: new Date().toISOString().slice(0, 10), page: 'home', referrer: 'example.org', device: 'desktop', views: 12 },
    { day: new Date().toISOString().slice(0, 10), page: 'about', referrer: '', device: 'mobile', views: 3 },
  ]);
  // An install whose landing page moved into the builder (migration 381), and
  // an admin who dismissed the notice about it.
  await db('app_settings').insert({ setting_key: 'website_legacy_landing_migrated', setting_value: JSON.stringify(true), setting_type: 'website', updated_at: new Date().toISOString() });
  await request(app).post('/api/admin/website/notice/dismiss').set(auth()).expect((res) => expect(res.status).toBeLessThan(300));
  await db('website_contact_confirmations').insert({
    address_key: 'visitor@example.com', window_start: new Date().toISOString().slice(0, 10), claim: 'c'.repeat(36), created_at: new Date().toISOString(),
  });
  return asset;
}

// What a restore onto another (or a reset) install starts from: none of it.
async function loseWebsite(asset) {
  await db('website_documents').del();
  await db('website_assets').del();
  await db('website_page_views').del();
  await db('admin_notice_dismissals').del();
  await db('website_contact_confirmations').del();
  // This install's own reservation, which the restore leaves alone.
  await db('website_contact_confirmations').insert({
    address_key: 'local@example.com', window_start: new Date().toISOString().slice(0, 10), claim: 'l'.repeat(36), created_at: new Date().toISOString(),
  });
  await db('app_settings').where('setting_key', 'like', 'website_%').del();
  await db('events').where({ slug: 'on-the-website' }).update({ show_on_website: 0 });
  await db('email_templates').whereIn('template_key', MAIL_TEMPLATES).del();
  await setFeatureFlags(db, { websiteBuilder: false });
  fs.rmSync(storageFile(`website/${asset.id}`), { recursive: true, force: true });
  fs.rmSync(storageFile('fonts'), { recursive: true, force: true });
}

linuxTest('an export and its import bring the website back as visitors and the editor saw it', async () => {
  const asset = await seedWebsite();
  const before = await publicSite();
  expect(before[''].html).toContain('Light and honest stories');
  expect(before.about.html).toContain('Since 2010.');
  const assetKeys = Object.values(JSON.parse((await db('website_assets').where({ public_id: asset.id }).first()).rendition_keys));
  const assetBytes = assetKeys.map((key) => fs.readFileSync(storageFile(key)));
  const fontBytes = fs.readFileSync(storageFile('fonts/Studio-Serif/400.woff2'));
  const state = await builderState();
  expect(state.settings.captcha.friendly).toMatchObject({ siteKey: 'FCMSITEKEY12345', apiKeySet: true, apiKeyUnreadable: false });
  expect(state.hasUnpublishedChanges).toBe(true);
  expect(state).toMatchObject({ onWebsite: true, dismissed: ['website_legacy_landing'], templates: MAIL_TEMPLATES, legacyLandingMarker: 'true' });
  expect(state.stats.totals.views).toBe(15);

  const { createPicpeak } = require('../../src/services/picpeakExportService');
  const { importFromPicpeak } = require('../../src/services/picpeakImportService');
  const { filePath, manifest } = await createPicpeak({ includePhotos: false });
  try {
    expect(Object.keys(manifest.tables)).toEqual(expect.arrayContaining(['website_documents', 'website_assets', 'website_page_views', 'admin_notice_dismissals']));
    // A day's throttle with a visitor's address: not data worth carrying.
    expect(Object.keys(manifest.tables)).not.toContain('website_contact_confirmations');
    expect(manifest.files.map((f) => f.path)).toEqual(expect.arrayContaining([...assetKeys, 'fonts/Studio-Serif/400.woff2', 'fonts/Studio-Serif/meta.json']));

    await loseWebsite(asset);
    expect((await publicSite())['']).toBeNull();

    const result = await importFromPicpeak({ picpeakPath: filePath, currentAdminId: adminId });
    expect(result.restored).toBe(true);
  } finally {
    fs.rmSync(path.dirname(filePath), { recursive: true, force: true });
  }
  require('../../src/middleware/permissions').clearPermissionCache();

  // The same pages, images and fonts.
  const after = await publicSite();
  expect(after).toEqual(before);
  assetKeys.forEach((key, i) => expect(fs.readFileSync(storageFile(key)).equals(assetBytes[i])).toBe(true));
  const heroUrl = after[''].html.match(/\/site-media\/a[^"' ,]+/)[0];
  const hero = await fetchBytes(heroUrl);
  expect(hero.status).toBe(200);
  expect(assetBytes.some((bytes) => bytes.equals(hero.body))).toBe(true);
  const fontUrl = (await service.resolvePublicPage('')).html.match(/\/fonts\/Studio-Serif\/400\.woff2\?v=[a-z0-9]+/)[0];
  const font = await fetchBytes(fontUrl);
  expect(font.status).toBe(200);
  expect(font.body.equals(fontBytes)).toBe(true);

  // Everything else the builder keeps, the contact settings' key included.
  expect(await builderState()).toEqual(state);
  expect((await contactSettings.activeCaptcha()).secret).toBe(API_KEY);
  // The reservations: this install's own stay, the archive brought none.
  expect(await db('website_contact_confirmations').pluck('address_key')).toEqual(['local@example.com']);

  // The key is stored encrypted under the server's secret, like the other
  // stored secrets: an install with another one asks for it again, and the
  // form refuses messages until it is entered.
  process.env.WEBSITE_SECRET_KEY = 'another-install-with-another-secret-key';
  try {
    expect((await contactSettings.readContactSettings()).captcha.friendly).toMatchObject({ apiKeySet: true, apiKeyUnreadable: true });
    expect(await contactSettings.activeCaptcha()).toEqual({ provider: 'friendly', unusable: true });
  } finally {
    delete process.env.WEBSITE_SECRET_KEY;
  }
});
