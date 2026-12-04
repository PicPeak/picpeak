/**
 * Website builder (issue 2618) through the real server.js routing, without
 * nginx: `/` and `/<slug>` belong to the builder only while it is live, and
 * every other path, and every path while it is not, behaves as before.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const request = require('supertest');
const { bootCrmDb, setFeatureFlags } = require('./integration/helpers/crmDb');

let app; let db; let cleanup;

async function setSetting(key, value, type = 'general') {
  await db('app_settings').where({ setting_key: key }).del();
  await db('app_settings').insert({ setting_key: key, setting_value: JSON.stringify(value), setting_type: type, updated_at: new Date().toISOString() });
}

async function publish(document) {
  const now = new Date().toISOString();
  for (const state of ['draft', 'published']) {
    // eslint-disable-next-line no-await-in-loop
    await db('website_documents').where({ state }).del();
    // eslint-disable-next-line no-await-in-loop
    await db('website_documents').insert({ state, document: JSON.stringify(document), revision: 1, updated_at: now, published_at: now });
  }
  require('../src/services/website/cache').clearWebsiteCache();
}

beforeAll(async () => {
  ({ db, cleanup } = await bootCrmDb());
  const dist = fs.mkdtempSync(path.join(os.tmpdir(), 'picpeak-website-dist-'));
  fs.writeFileSync(path.join(dist, 'index.html'), '<!doctype html><title>${BRAND_TITLE}</title><div id="root">SPA</div>');
  process.env.SERVE_FRONTEND = 'true';
  process.env.FRONTEND_DIR = dist;
  process.env.JWT_SECRET = 'website-builder-server-test-secret-0123456789';
  process.env.PICPEAK_EVIDENCE_KEY = 'a'.repeat(64);
  await setSetting('general_public_site_enabled', true);
  await setSetting('general_public_site_html', '<h1>Legacy landing</h1>');
  app = require('../server');
}, 120000);

afterAll(async () => { if (cleanup) await cleanup(); });

test('with the flag off, / is the single-page site and slugs reach the SPA', async () => {
  await setFeatureFlags(db, { websiteBuilder: false });
  await publish({ pages: [{ id: 'home', slug: 'home', title: 'Home', isHome: true, blocks: [{ type: 'hero', heading: 'Builder home' }] }, { id: 'about', slug: 'about', title: 'About', blocks: [] }] });
  const root = await request(app).get('/');
  expect(root.status).toBe(200);
  expect(root.text).toContain('Legacy landing');
  expect(root.text).not.toContain('Builder home');
  const about = await request(app).get('/about');
  expect(about.text).toContain('<div id="root">SPA</div>');
  expect((await request(app).get('/sitemap.xml')).text).toContain('<div id="root">SPA</div>');
});

test('with the flag on and a published site, / and /<slug> are server-rendered pages', async () => {
  await setFeatureFlags(db, { websiteBuilder: true });
  require('../src/services/website/cache').clearWebsiteCache();
  const root = await request(app).get('/');
  expect(root.status).toBe(200);
  expect(root.text).toContain('Builder home');
  expect(root.text).not.toContain('<div id="root">');
  expect(root.headers['content-security-policy']).toContain('script-src \'none\'');
  expect(root.headers['cache-control']).toBe('public, max-age=30, must-revalidate');
  // Indexing is off by default.
  expect(root.headers['x-robots-tag']).toBe('noindex');

  const again = await request(app).get('/').set('If-None-Match', root.headers.etag);
  expect(again.status).toBe(304);
  // A revalidation carries the page's own headers, or the browser merges
  // Helmet's generic policy into its cached copy.
  for (const header of ['content-security-policy', 'cache-control', 'etag', 'x-robots-tag', 'vary']) {
    expect(again.headers[header]).toBe(root.headers[header]);
  }

  const about = await request(app).get('/about');
  expect(about.status).toBe(200);
  expect(about.text).toContain('<title>About');

  const home = await request(app).get('/home');
  // Which page is home can change: a temporary, unstored redirect.
  expect(home.status).toBe(302);
  expect(home.headers['cache-control']).toBe('no-store');
  expect(home.headers.location).toBe('/');
});

test('website subpages and the sitemap are compressed like the home page', async () => {
  await setSetting('seo_allow_indexing', true, 'seo');
  const about = await request(app).get('/about').set('Accept-Encoding', 'gzip');
  expect(about.status).toBe(200);
  expect(about.headers['content-encoding']).toBe('gzip');
  const sitemap = await request(app).get('/sitemap.xml').set('Accept-Encoding', 'gzip');
  // Below compression's 1 KB threshold it is sent plain, but it went through it.
  expect(sitemap.headers.vary).toMatch(/Accept-Encoding/);
  // The API keeps its behaviour.
  const api = await request(app).get('/api/public/settings').set('Accept-Encoding', 'gzip');
  expect(api.headers['content-encoding']).toBeUndefined();
  const health = await request(app).get('/health').set('Accept-Encoding', 'gzip');
  expect(health.headers.vary || '').not.toMatch(/Accept-Encoding/);
});

test('paths the app owns still reach the SPA; legal pages and unknown slugs take the website design', async () => {
  for (const p of ['/admin', '/setup', '/book', '/not-found']) {
    // eslint-disable-next-line no-await-in-loop
    const res = await request(app).get(p);
    expect(res.text).toContain('<div id="root">SPA</div>');
  }
  const now = new Date().toISOString();
  for (const [slug, title] of [['impressum', 'Legal Notice'], ['not-found', 'Page Not Found']]) {
    // eslint-disable-next-line no-await-in-loop
    await db('cms_pages').where({ slug }).del();
    // eslint-disable-next-line no-await-in-loop
    await db('cms_pages').insert({ slug, title_en: title, title_de: title, content_en: `<p>${title} text</p>`, content_de: '', updated_at: now });
  }
  require('../src/services/website/cache').clearWebsiteCache();
  const legal = await request(app).get('/impressum');
  expect(legal.status).toBe(200);
  expect(legal.text).toContain('Legal Notice text');
  expect(legal.text).toContain('class="pp-header"');
  expect(legal.headers['content-security-policy']).toContain('script-src \'none\'');
  const missing = await request(app).get('/no-such-page');
  // A real 404, in the website's design.
  expect(missing.status).toBe(404);
  expect(missing.text).toContain('Page Not Found text');
  expect(missing.headers['x-robots-tag']).toBe('noindex');
});

test('behind nginx, a path the website does not answer is handed back for the SPA shell', async () => {
  // nginx marks the requests of its website location (frontend/nginx.conf).
  const viaNginx = (path) => request(app).get(path).set('X-PicPeak-Spa-Fallback', '1');
  await setFeatureFlags(db, { websiteBuilder: false });
  require('../src/services/website/cache').clearWebsiteCache();
  const off = await viaNginx('/about');
  expect(off.status).toBe(200);
  expect(off.headers['x-accel-redirect']).toBe('/__spa');
  expect(off.text).toBe('');
  // Without nginx (the backend serves the app itself): the SPA, as before.
  expect((await request(app).get('/about')).text).toContain('<div id="root">SPA</div>');
  await setFeatureFlags(db, { websiteBuilder: true });
  require('../src/services/website/cache').clearWebsiteCache();
  // The website's own pages are answered directly.
  expect((await viaNginx('/about')).headers['x-accel-redirect']).toBeUndefined();
  // Its not-found page is handed to nginx's /__website/ location, which asks
  // again without the mark and lets the 404 through (nginx turns any plain
  // 404 from this location into the SPA shell, as for an older backend).
  const missing = await viaNginx('/no-such-page');
  expect(missing.status).toBe(200);
  expect(missing.headers['x-accel-redirect']).toBe('/__website/no-such-page');
  expect(missing.text).toBe('');
  const asked = await request(app).get('/no-such-page');
  expect(asked.status).toBe(404);
  expect(asked.text).toContain('class="pp-header"');
});

test('the public site switch still turns the website off', async () => {
  await setSetting('general_public_site_enabled', false);
  require('../src/services/website/cache').clearWebsiteCache();
  require('../src/services/publicSiteService').clearPublicSiteCache();
  const root = await request(app).get('/');
  expect(root.status).toBe(302);
  expect((await request(app).get('/about')).text).toContain('<div id="root">SPA</div>');
  await setSetting('general_public_site_enabled', true);
});

describe('with the builder switched off after the landing page moved into it', () => {
  // The old landing page keeps serving `/` as before this feature; the
  // website's switch is the one way to take it offline, so that much of it
  // stays reachable without the builder (off only, with the same permissions).
  let admin;
  beforeAll(async () => {
    const { seedMinimal, assignAdminRole, mintAdminToken } = require('./integration/helpers/crmDb');
    const { adminId } = await seedMinimal(db);
    await assignAdminRole(db, adminId, 'super_admin');
    require('../src/middleware/permissions').clearPermissionCache();
    admin = { Authorization: `Bearer ${mintAdminToken(adminId)}` };
  });
  const visibility = (enabled, headers = admin) => request(app).put('/api/admin/website/visibility').set(headers).send({ enabled });
  const clearCaches = () => {
    require('../src/services/website/cache').clearWebsiteCache();
    require('../src/services/publicSiteService').clearPublicSiteCache();
  };

  test('an admin can take the old landing page offline, and only offline', async () => {
    await setFeatureFlags(db, { websiteBuilder: false });
    await setSetting('general_public_site_enabled', true);
    clearCaches();
    expect((await request(app).get('/')).text).toContain('Legacy landing');
    // Settings › CMS reads whether it is live, to offer the switch.
    expect((await request(app).get('/api/admin/website/visibility').set(admin)).body).toEqual({ enabled: true });

    const on = await visibility(true);
    expect(on.status).toBe(403);
    expect(on.body.code).toBe('WEBSITE_BUILDER_DISABLED');
    expect((await visibility(false, {})).status).toBe(401);

    expect((await visibility(false)).status).toBe(200);
    clearCaches();
    expect((await request(app).get('/')).status).toBe(302);
    expect((await request(app).get('/api/admin/website/visibility').set(admin)).body).toEqual({ enabled: false });
    const logged = await db('activity_logs').where({ activity_type: 'website_visibility_changed' }).orderBy('id', 'desc').first();
    expect(JSON.parse(logged.metadata)).toEqual({ enabled: false });
    // The rest of the builder's API stays closed.
    expect((await request(app).get('/api/admin/website').set(admin)).status).toBe(403);
    await setSetting('general_public_site_enabled', true);
    clearCaches();
  });

  test('whoever may switch it off may read it: settings.edit without settings.view', async () => {
    const { mintAdminToken } = require('./integration/helpers/crmDb');
    const idOf = (rows) => rows[0]?.id ?? rows[0];
    const roleId = idOf(await db('roles').insert({ name: 'site_switcher', display_name: 'Site switcher' }).returning('id'));
    const permissions = await db('permissions').whereIn('name', ['cms.view', 'cms.edit', 'settings.edit']);
    expect(permissions).toHaveLength(3);
    await db('role_permissions').insert(permissions.map((p) => ({ role_id: roleId, permission_id: p.id })));
    const switcherId = idOf(await db('admin_users').insert({ username: 'site-switcher', email: 'site-switcher@example.com', password_hash: 'x', role_id: roleId, is_active: true, must_change_password: false, created_at: new Date().toISOString() }).returning('id'));
    require('../src/middleware/permissions').clearPermissionCache();
    const switcher = { Authorization: `Bearer ${mintAdminToken(switcherId)}` };
    await setFeatureFlags(db, { websiteBuilder: false });
    await setSetting('general_public_site_enabled', true);
    const read = await request(app).get('/api/admin/website/visibility').set(switcher);
    expect(read.status).toBe(200);
    expect(read.body).toEqual({ enabled: true });
  });

  test('with the builder on, the switch works both ways as before', async () => {
    await setFeatureFlags(db, { websiteBuilder: true });
    expect((await visibility(false)).status).toBe(200);
    expect((await visibility(true)).status).toBe(200);
    clearCaches();
    expect((await request(app).get('/')).text).toContain('Builder home');
  });
});

test('the image endpoint is mounted and refuses an unsigned path', async () => {
  const res = await request(app).get('/site-media/p1.00000000000000000000000000000000/640');
  expect(res.status).toBe(404);
  // Loadable from the admin's origin in a split-origin install, like /fonts.
  expect(res.headers['cross-origin-resource-policy']).toBe('cross-origin');
});

describe('website page views', () => {
  const BROWSER = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 14_4) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36';
  const PHONE = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Mobile/15E148 Safari/604.1';
  const rows = () => db('website_page_views').select('page', 'referrer', 'device', 'views');
  const settle = () => new Promise((resolve) => setTimeout(resolve, 150));

  beforeAll(async () => {
    await setFeatureFlags(db, { websiteBuilder: true });
    await publish({ pages: [{ id: 'home', slug: 'home', title: 'Home', isHome: true, blocks: [] }, { id: 'about', slug: 'about', title: 'About', blocks: [] }] });
    await db('website_page_views').del();
  });

  test('a visit counts per page, referrer domain and device class, with nothing about the visitor', async () => {
    await request(app).get('/').set('User-Agent', BROWSER).set('Referer', 'https://www.instagram.com/studio/p/xyz?igsh=abc');
    await request(app).get('/').set('User-Agent', BROWSER).set('Referer', 'https://instagram.com/other');
    await request(app).get('/about').set('User-Agent', PHONE).set('X-Forwarded-For', '203.0.113.9');
    // Moving between the site's own pages has no outside referrer.
    await request(app).get('/about').set('Host', 'studio.example').set('User-Agent', BROWSER).set('Referer', 'https://studio.example/');
    await settle();
    const counted = await rows();
    expect(counted).toEqual(expect.arrayContaining([
      { page: '', referrer: 'instagram.com', device: 'desktop', views: 2 },
      { page: 'about', referrer: '', device: 'mobile', views: 1 },
      { page: 'about', referrer: '', device: 'desktop', views: 1 },
    ]));
    // No column could hold an address, an agent string or a cookie.
    const columns = Object.keys(await db('website_page_views').columnInfo());
    expect(columns.sort()).toEqual(['day', 'device', 'id', 'page', 'referrer', 'views'].sort());
    const set = (await request(app).get('/').set('User-Agent', BROWSER)).headers['set-cookie'];
    expect(set).toBeUndefined();
  });

  test('crawlers, HEAD requests and pages nobody can see are not counted', async () => {
    await db('website_page_views').del();
    await request(app).get('/').set('User-Agent', 'Mozilla/5.0 (compatible; Googlebot/2.1)');
    await request(app).head('/').set('User-Agent', BROWSER);
    await request(app).get('/impressum').set('User-Agent', BROWSER);
    await settle();
    expect(await rows()).toEqual([]);
  });

  test('every address with no page counts in one bucket, so made-up addresses add no rows', async () => {
    await db('website_page_views').del();
    for (const slug of ['nope', 'random-a1', 'random-b2', 'random-c3']) {
      // eslint-disable-next-line no-await-in-loop
      await request(app).get(`/${slug}`).set('User-Agent', BROWSER);
    }
    await settle();
    expect(await rows()).toEqual([{ page: '(not found)', referrer: '', device: 'desktop', views: 4 }]);
  });
});

describe('website page views sent to the configured analytics, when chosen', () => {
  const BROWSER = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 14_4) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36';
  let collector; let received = [];
  const settle = () => new Promise((resolve) => setTimeout(resolve, 300));

  beforeAll(async () => {
    process.env.ANALYTICS_ALLOW_INSECURE_HTTP = 'true';
    const http = require('http');
    collector = http.createServer((req, res) => {
      let body = '';
      req.on('data', (chunk) => { body += chunk; });
      req.on('end', () => { received.push({ path: req.url, headers: req.headers, body: JSON.parse(body || '{}') }); res.end('{}'); });
    });
    await new Promise((resolve) => collector.listen(0, '127.0.0.1', resolve));
    // A collector on a private address is an explicit opt-in.
    process.env.INTEGRATION_PRIVATE_ORIGINS = `http://127.0.0.1:${collector.address().port}`;
    await setSetting('analytics_tracker_provider', 'umami', 'analytics');
    await setSetting('analytics_umami_url', `http://127.0.0.1:${collector.address().port}`, 'analytics');
    await setSetting('analytics_umami_website_id', 'site-123', 'analytics');
    await setFeatureFlags(db, { websiteBuilder: true });
    await publish({ pages: [{ id: 'home', slug: 'home', title: 'Home', isHome: true, blocks: [] }, { id: 'about', slug: 'about', title: 'About', blocks: [] }] });
  });
  afterAll(async () => {
    delete process.env.ANALYTICS_ALLOW_INSECURE_HTTP;
    delete process.env.INTEGRATION_PRIVATE_ORIGINS;
    await new Promise((resolve) => collector.close(resolve));
  });

  test('off by default: nothing leaves the server', async () => {
    await request(app).get('/about').set('User-Agent', BROWSER);
    await settle();
    expect(received).toEqual([]);
  });

  test('on: a page view goes to the tracker from the server, never for crawlers or Do Not Track', async () => {
    await setSetting('analytics_website_forward', true, 'analytics');
    await request(app).get('/about').set('User-Agent', BROWSER).set('X-Forwarded-For', '198.51.100.7');
    await request(app).get('/about').set('User-Agent', 'Mozilla/5.0 (compatible; Googlebot/2.1)');
    await request(app).get('/about').set('User-Agent', BROWSER).set('DNT', '1');
    await request(app).get('/about').set('User-Agent', BROWSER).set('Sec-GPC', '1');
    await settle();
    expect(received).toHaveLength(1);
    expect(received[0].path).toBe('/api/send');
    expect(received[0].body.payload).toMatchObject({ website: 'site-123', url: '/about' });
    expect(received[0].headers['user-agent']).toBe(BROWSER);
    await setSetting('analytics_website_forward', false, 'analytics');
  });

  test('the global "Enable Analytics" switch off: nothing is forwarded and nothing is counted', async () => {
    await setSetting('analytics_website_forward', true, 'analytics');
    await setSetting('general_enable_analytics', false);
    received = [];
    await db('website_page_views').del();
    try {
      await request(app).get('/about').set('User-Agent', BROWSER).set('X-Forwarded-For', '198.51.100.8');
      await settle();
      expect(received).toEqual([]);
      expect(await db('website_page_views').count({ c: '*' }).first()).toMatchObject({ c: 0 });
    } finally {
      await setSetting('general_enable_analytics', true);
      await setSetting('analytics_website_forward', false, 'analytics');
    }
  });
});

describe('on a stable build (the website builder is beta-only)', () => {
  // A stable install upgrading with a landing page in use: migration 381
  // switches the flag on and imports the page as a draft. Stable must still
  // serve `/` exactly as with the builder off, even once something is
  // published from an earlier beta run.
  const { setBuildChannelOverride } = require('../src/utils/releaseChannel');
  const clearCaches = () => {
    require('../src/middleware/requireFeatureFlag').invalidateFeatureFlagCache();
    require('../src/services/website/cache').clearWebsiteCache();
    require('../src/services/publicSiteService').clearPublicSiteCache();
  };
  const robots = async () => (await request(app).get('/robots.txt')).text;

  beforeAll(async () => {
    await setSetting('general_public_site_enabled', true);
    await setSetting('general_public_site_html', '<h1>Legacy landing</h1>');
    // As migration 379 left the flag: off, untouched since it was seeded.
    const seededAt = new Date('2026-12-01T00:00:00.000Z').toISOString();
    await setSetting('website_builder_flag_seeded_at', seededAt);
    await db('feature_flags').where({ key: 'websiteBuilder' }).update({ value: false, updated_by: null, updated_at: seededAt });
    await db('website_documents').del();
    await db('app_settings').where({ setting_key: 'website_legacy_landing_migrated' }).del();
    await require('../migrations/core/381_website_legacy_landing').up(db);
    const flag = await db('feature_flags').where({ key: 'websiteBuilder' }).first();
    expect([true, 1, '1']).toContain(flag.value);
    expect(await db('website_documents').where({ state: 'draft' }).first()).toBeTruthy();
  });

  afterEach(() => { setBuildChannelOverride('beta'); clearCaches(); });

  test('after migration 381, / is still the legacy landing page and slugs reach the SPA', async () => {
    setBuildChannelOverride('stable');
    clearCaches();
    const root = await request(app).get('/');
    expect(root.status).toBe(200);
    expect(root.text).toContain('Legacy landing');
    expect((await request(app).get('/about')).text).toContain('<div id="root">SPA</div>');
  });

  test('a published website stays dark: /, sitemap, robots.txt and /site-media answer as with the flag off', async () => {
    await publish({ pages: [{ id: 'home', slug: 'home', title: 'Home', isHome: true, blocks: [{ type: 'hero', heading: 'Builder home' }] }, { id: 'about', slug: 'about', title: 'About', blocks: [] }] });
    await setFeatureFlags(db, { websiteBuilder: false });
    clearCaches();
    const offRobots = await robots();

    await setFeatureFlags(db, { websiteBuilder: true });
    setBuildChannelOverride('stable');
    clearCaches();
    const root = await request(app).get('/');
    expect(root.text).toContain('Legacy landing');
    expect(root.text).not.toContain('Builder home');
    expect((await request(app).get('/about')).text).toContain('<div id="root">SPA</div>');
    expect((await request(app).get('/sitemap.xml')).text).toContain('<div id="root">SPA</div>');
    expect(await robots()).toBe(offRobots);
    expect((await request(app).get('/site-media/p1.00000000000000000000000000000000/640')).status).toBe(404);
  });

  test('on beta the same install serves the published website', async () => {
    await setFeatureFlags(db, { websiteBuilder: true });
    clearCaches();
    expect((await request(app).get('/')).text).toContain('Builder home');
  });
});

describe('the single-page landing page editor on a stable build', () => {
  // Without the website builder (stable), the landing page is edited and
  // switched through the general settings and the public-site default/reset
  // routes, as before the builder (issue 2618 kept for beta only).
  const { setBuildChannelOverride } = require('../src/utils/releaseChannel');
  const { decodeSettingValue } = require('./helpers/settingValue');
  let admin;
  const clearCaches = () => {
    require('../src/middleware/requireFeatureFlag').invalidateFeatureFlagCache();
    require('../src/services/website/cache').clearWebsiteCache();
    require('../src/services/publicSiteService').clearPublicSiteCache();
  };
  const stored = async (key) => {
    const row = await db('app_settings').where({ setting_key: key }).first();
    return row ? decodeSettingValue(db, row.setting_value) : undefined;
  };
  const writeGeneral = (settings) => request(app).put('/api/admin/settings/general').set(admin).send(settings);

  beforeAll(async () => {
    // The super admin an earlier block seeded.
    const { mintAdminToken } = require('./integration/helpers/crmDb');
    const { id } = await db('admin_users').where({ email: 'tester@example.com' }).first('id');
    admin = { Authorization: `Bearer ${mintAdminToken(id)}` };
  });
  beforeEach(async () => {
    // Stored on, as migration 381 may have left it: stable ignores it.
    await setFeatureFlags(db, { websiteBuilder: true });
    await setSetting('general_public_site_enabled', true);
    await setSetting('general_public_site_html', '<h1>Legacy landing</h1>');
    await setSetting('general_public_site_custom_css', '');
    setBuildChannelOverride('stable');
    clearCaches();
  });
  afterEach(() => { setBuildChannelOverride('beta'); clearCaches(); });

  test('edits the HTML and CSS through the general settings, sanitised, and / serves them', async () => {
    const res = await writeGeneral({
      general_public_site_html: '  <h1>Edited on stable</h1>  ',
      general_public_site_custom_css: '@import url(x.css); .hero{color:teal}',
    });
    expect(res.status).toBe(200);
    expect(await stored('general_public_site_html')).toBe('<h1>Edited on stable</h1>');
    const css = await stored('general_public_site_custom_css');
    expect(css).toContain('.hero{color:teal}');
    expect(css).not.toContain('@import');
    const root = await request(app).get('/');
    expect(root.status).toBe(200);
    expect(root.text).toContain('Edited on stable');
  });

  test('takes the landing page offline and puts it back online', async () => {
    expect((await writeGeneral({ general_public_site_enabled: false })).status).toBe(200);
    expect((await request(app).get('/')).status).toBe(302);
    expect((await writeGeneral({ general_public_site_enabled: true })).status).toBe(200);
    const root = await request(app).get('/');
    expect(root.status).toBe(200);
    expect(root.text).toContain('Legacy landing');
  });

  test('refuses to switch it on without HTML', async () => {
    const res = await writeGeneral({ general_public_site_enabled: true, general_public_site_html: '   ' });
    expect(res.status).toBe(400);
    expect(await stored('general_public_site_html')).toBe('<h1>Legacy landing</h1>');
  });

  test('offers the default template and resets to it, logged', async () => {
    const defaults = await request(app).get('/api/admin/settings/public-site/default').set(admin);
    expect(defaults.status).toBe(200);
    expect(defaults.body.html.length).toBeGreaterThan(0);
    expect(typeof defaults.body.baseCss).toBe('string');
    const reset = await request(app).post('/api/admin/settings/public-site/reset').set(admin);
    expect(reset.status).toBe(200);
    expect(await stored('general_public_site_html')).toBe(defaults.body.html);
    expect(await db('activity_logs').where({ activity_type: 'public_site_reset_to_default' }).first()).toBeTruthy();
  });

  test('previews a draft exactly as the public page renders it, without storing it', async () => {
    const draft = { html: '<h1>Draft only</h1><script>alert(1)</script>', css: '.draft{color:teal}' };
    const preview = await request(app).post('/api/admin/settings/public-site/preview').set(admin).send(draft);
    expect(preview.status).toBe(200);
    const doc = preview.body.html;
    expect(doc).toContain('Draft only');
    expect(doc).not.toContain('<script>alert(1)');
    expect(doc).toContain('.draft{color:teal}');
    // The public page's own header and footer (legal links), not a copy of them.
    expect(doc).toContain('class="footer-links"');
    expect(doc).toContain('href="/datenschutz"');
    expect(doc).toContain('href="/impressum"');
    const live = (await request(app).get('/')).text;
    const footerOf = (html) => html.slice(html.indexOf('<footer'), html.indexOf('</footer>'));
    expect(footerOf(doc)).toBe(footerOf(live));
    expect(await stored('general_public_site_html')).toBe('<h1>Legacy landing</h1>');
    setBuildChannelOverride('beta');
    expect((await request(app).post('/api/admin/settings/public-site/preview').set(admin).send(draft)).status).toBe(404);
  });

  test('PUT /general answers with what it stored, sanitised', async () => {
    const res = await writeGeneral({ general_public_site_html: '  <h1>Stored</h1>  ', general_public_site_custom_css: '@import url(x.css); .a{color:red}' });
    expect(res.status).toBe(200);
    expect(res.body.publicSite).toEqual({
      enabled: true,
      html: '<h1>Stored</h1>',
      css: await stored('general_public_site_custom_css'),
    });
    expect(res.body.publicSite.css).not.toContain('@import');
  });

  describe('the draft migration 381 imported, then the page is edited on stable', () => {
    const website = (headers = admin) => request(app).get('/api/admin/website').set(headers);
    const customHtml = (body) => body.document.pages[0].blocks.find((b) => b.type === 'customHtml');
    beforeEach(async () => {
      await db('website_documents').del();
      await db('app_settings').where({ setting_key: 'website_legacy_landing_migrated' }).del();
      await db('feature_flags').where({ key: 'websiteBuilder' }).del();
      await setSetting('general_public_site_html', '<h1>Imported by 381</h1>');
      await setSetting('general_public_site_custom_css', '.imported{}');
      await require('../migrations/core/381_website_legacy_landing').up(db);
      clearCaches();
    });

    test('the builder opened later on beta shows the page as edited on stable', async () => {
      expect((await writeGeneral({ general_public_site_html: '<h1>Edited on stable</h1>', general_public_site_custom_css: '.edited{}' })).status).toBe(200);
      setBuildChannelOverride('beta');
      clearCaches();
      const opened = await website();
      expect(opened.status).toBe(200);
      expect(customHtml(opened.body).html).toContain('Edited on stable');
      expect(opened.body.document.customCss).toContain('.edited{}');
      // Opening again changes nothing more.
      const again = await website();
      expect(again.body.draft.revision).toBe(opened.body.draft.revision);
    });

    test('a landing page no longer in use leaves the untouched import as a fresh first open would start', async () => {
      // On stable: switched off and reset to the template (no longer in use).
      expect((await writeGeneral({ general_public_site_enabled: false })).status).toBe(200);
      expect((await request(app).post('/api/admin/settings/public-site/reset').set(admin)).status).toBe(200);
      setBuildChannelOverride('beta');
      clearCaches();
      const opened = await website();
      expect(opened.status).toBe(200);
      expect(opened.body.document.pages.flatMap((p) => p.blocks).some((b) => b.type === 'customHtml')).toBe(false);
      expect(JSON.stringify(opened.body.document)).not.toContain('Imported by 381');
      expect(await db('app_settings').where({ setting_key: 'website_draft_legacy_import' }).first()).toBeUndefined();
    });

    test('a draft edited in the builder is never overwritten', async () => {
      setBuildChannelOverride('beta');
      clearCaches();
      const opened = await website();
      const document = opened.body.document;
      customHtml({ document }).html = '<h1>Edited in the builder</h1>';
      const saved = await request(app).put('/api/admin/website/draft').set(admin).send({ document, revision: opened.body.draft.revision });
      expect(saved.status).toBe(200);
      setBuildChannelOverride('stable');
      clearCaches();
      expect((await writeGeneral({ general_public_site_html: '<h1>Edited on stable later</h1>' })).status).toBe(200);
      setBuildChannelOverride('beta');
      clearCaches();
      const reopened = await website();
      expect(customHtml(reopened.body).html).toContain('Edited in the builder');
    });
  });

  test('every admin session says which features this build does not offer', async () => {
    const session = await request(app).get('/api/auth/session').set(admin);
    expect(session.body.valid).toBe(true);
    expect(session.body.unavailableFeatures).toEqual(['photoEditor', 'websiteBuilder']);
    setBuildChannelOverride('beta');
    expect((await request(app).get('/api/auth/session').set(admin)).body.unavailableFeatures).toEqual([]);
  });

  test('a role with cms and settings.edit but no settings.view reads, previews, edits and takes it offline', async () => {
    const { mintAdminToken } = require('./integration/helpers/crmDb');
    const idOf = (rows) => rows[0]?.id ?? rows[0];
    if (!(await db('roles').where({ name: 'landing_editor' }).first())) {
      const roleId = idOf(await db('roles').insert({ name: 'landing_editor', display_name: 'Landing editor' }).returning('id'));
      const permissions = await db('permissions').whereIn('name', ['cms.view', 'cms.edit', 'settings.edit', 'settings.features']);
      expect(permissions).toHaveLength(4);
      await db('role_permissions').insert(permissions.map((p) => ({ role_id: roleId, permission_id: p.id })));
      await db('admin_users').insert({ username: 'landing-editor', email: 'landing-editor@example.com', password_hash: 'x', role_id: roleId, is_active: true, must_change_password: false, created_at: new Date().toISOString() });
    }
    require('../src/middleware/permissions').clearPermissionCache();
    const editor = { Authorization: `Bearer ${mintAdminToken((await db('admin_users').where({ username: 'landing-editor' }).first('id')).id)}` };

    expect((await request(app).get('/api/admin/settings').set(editor)).status).toBe(403);
    const read = await request(app).get('/api/admin/settings/public-site').set(editor);
    expect(read.status).toBe(200);
    expect(read.body).toEqual({ enabled: true, html: '<h1>Legacy landing</h1>', css: '' });
    expect((await request(app).post('/api/admin/settings/public-site/preview').set(editor).send({ html: '<h1>P</h1>', css: '' })).status).toBe(200);
    expect((await request(app).put('/api/admin/settings/general').set(editor).send({ general_public_site_html: '<h1>By the editor</h1>' })).status).toBe(200);
    expect((await request(app).put('/api/admin/settings/general').set(editor).send({ general_public_site_enabled: false })).status).toBe(200);
    clearCaches();
    expect((await request(app).get('/')).status).toBe(302);
    expect((await request(app).get('/api/admin/settings/public-site').set(editor)).body).toEqual({ enabled: false, html: '<h1>By the editor</h1>', css: '' });
    // cms.view without a settings permission is not enough.
    if (!(await db('roles').where({ name: 'cms_viewer' }).first())) {
      const roleId = idOf(await db('roles').insert({ name: 'cms_viewer', display_name: 'CMS viewer' }).returning('id'));
      const permission = await db('permissions').where({ name: 'cms.view' }).first();
      await db('role_permissions').insert({ role_id: roleId, permission_id: permission.id });
      await db('admin_users').insert({ username: 'cms-viewer', email: 'cms-viewer@example.com', password_hash: 'x', role_id: roleId, is_active: true, must_change_password: false, created_at: new Date().toISOString() });
    }
    require('../src/middleware/permissions').clearPermissionCache();
    const viewer = { Authorization: `Bearer ${mintAdminToken((await db('admin_users').where({ username: 'cms-viewer' }).first('id')).id)}` };
    expect((await request(app).get('/api/admin/settings/public-site').set(viewer)).status).toBe(403);
    setBuildChannelOverride('beta');
    expect((await request(app).get('/api/admin/settings/public-site').set(admin)).status).toBe(404);
  });

  test('only PUT /general writes it: the other generic writers ignore the keys', async () => {
    // A role holding settings.security alone (and the super admin on the
    // other writers) cannot change or publish the landing page.
    const { mintAdminToken } = require('./integration/helpers/crmDb');
    const idOf = (rows) => rows[0]?.id ?? rows[0];
    let role = await db('roles').where({ name: 'security_only' }).first();
    if (!role) {
      const roleId = idOf(await db('roles').insert({ name: 'security_only', display_name: 'Security only' }).returning('id'));
      const permission = await db('permissions').where({ name: 'settings.security' }).first();
      expect(permission).toBeTruthy();
      await db('role_permissions').insert({ role_id: roleId, permission_id: permission.id });
      await db('admin_users').insert({ username: 'security-only', email: 'security-only@example.com', password_hash: 'x', role_id: roleId, is_active: true, must_change_password: false, created_at: new Date().toISOString() });
      role = { id: roleId };
    }
    require('../src/middleware/permissions').clearPermissionCache();
    const securityOnly = { Authorization: `Bearer ${mintAdminToken((await db('admin_users').where({ username: 'security-only' }).first('id')).id)}` };
    const body = { general_public_site_html: '<h1>Hijacked</h1>', general_public_site_custom_css: '@import url(x.css);', general_public_site_enabled: false };

    expect((await request(app).put('/api/admin/settings/general').set(securityOnly).send(body)).status).toBe(403);
    expect((await request(app).put('/api/admin/settings/security').set(securityOnly).send(body)).status).toBe(200);
    for (const writer of ['security', 'analytics', 'seo']) {
      // eslint-disable-next-line no-await-in-loop
      expect((await request(app).put(`/api/admin/settings/${writer}`).set(admin).send(body)).status).toBe(200);
    }
    expect(await stored('general_public_site_html')).toBe('<h1>Legacy landing</h1>');
    expect(await stored('general_public_site_custom_css')).toBe('');
    expect(await stored('general_public_site_enabled')).toBe(true);
    clearCaches();
    expect((await request(app).get('/')).text).toContain('Legacy landing');
    // The settings reads still return them, for the editor.
    const read = await request(app).get('/api/admin/settings').set(admin);
    expect(read.body.general_public_site_html).toBe('<h1>Legacy landing</h1>');
  });

  test('on beta the builder owns the landing page: the general settings ignore it, default/reset are gone', async () => {
    setBuildChannelOverride('beta');
    clearCaches();
    expect((await writeGeneral({ general_public_site_html: '<h1>Overwritten</h1>', general_public_site_enabled: false })).status).toBe(200);
    expect(await stored('general_public_site_html')).toBe('<h1>Legacy landing</h1>');
    expect(await stored('general_public_site_enabled')).toBe(true);
    expect((await request(app).get('/api/admin/settings/public-site/default').set(admin)).status).toBe(404);
    expect((await request(app).post('/api/admin/settings/public-site/reset').set(admin)).status).toBe(404);
  });
});
