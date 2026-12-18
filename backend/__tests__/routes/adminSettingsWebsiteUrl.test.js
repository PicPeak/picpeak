/**
 * Studio website (branding_website_url): the gallery's logo and studio name
 * link to it. PUT /branding stores only an absolute http(s) address (or empty,
 * which clears the link), and the public settings hand it to the gallery.
 */
const path = require('path');
const fs = require('fs');
const os = require('os');

process.env.NODE_ENV = 'test';
process.env.TEST_DATABASE_PATH = path.join(
  fs.mkdtempSync(path.join(os.tmpdir(), 'picpeak-websiteurl-')), 'db.sqlite',
);
process.env.JWT_SECRET = process.env.JWT_SECRET || 'websiteurl-test-secret';
process.env.STORAGE_PATH = fs.mkdtempSync(path.join(os.tmpdir(), 'picpeak-websiteurl-storage-'));

const request = require('supertest');
const express = require('express');
const cookieParser = require('cookie-parser');
const { bootCrmDb, seedMinimal, assignAdminRole, mintAdminToken } = require('../integration/helpers/crmDb');
const { clearPermissionCache } = require('../../src/middleware/permissions');
const { decodeSettingValue } = require('../helpers/settingValue');

describe('branding website URL', () => {
  let db; let cleanup; let app; let tok;
  const auth = (req) => req.set('Authorization', `Bearer ${tok}`);
  const stored = async (key) => {
    const row = await db('app_settings').where({ setting_key: key }).first();
    return row ? decodeSettingValue(db, row.setting_value) : undefined;
  };
  const putBranding = (body) => auth(request(app).put('/api/admin/settings/branding')).send({ company_name: 'Studio', ...body });

  beforeAll(async () => {
    ({ db, cleanup } = await bootCrmDb());
    const { adminId } = await seedMinimal(db);
    // solo_photographer: settings.edit, not a Super Admin.
    await assignAdminRole(db, adminId, 'solo_photographer');
    tok = mintAdminToken(adminId);
    clearPermissionCache();
    app = express();
    app.use(express.json());
    app.use(cookieParser());
    app.use('/api/admin/settings', require('../../src/routes/adminSettings'));
    app.use('/api/public/settings', require('../../src/routes/publicSettings'));
  }, 120000);
  afterAll(async () => { if (cleanup) await cleanup(); });

  it('refuses a website that is not an http(s) address', async () => {
    for (const website_url of ['javascript:alert(1)', 'studio.example', 'http:studio.example', '/about', 'mailto:hi@studio.example', 'https://']) {
      const res = await putBranding({ website_url });
      expect(res.status).toBe(400);
    }
    const tooLong = `https://studio.example/${'a'.repeat(2048)}`;
    expect((await putBranding({ website_url: tooLong })).status).toBe(400);
    expect(await stored('branding_website_url')).toBeUndefined();
  });

  it('leaves the website to PUT /branding: the generic writer drops the key', async () => {
    const res = await auth(request(app).put('/api/admin/settings/general'))
      .send({ branding_website_url: 'javascript:alert(1)' });
    expect(res.status).toBe(200);
    expect(await stored('branding_website_url')).toBeUndefined();
  });

  it('never sends a stored value that is not an http(s) address to the gallery', async () => {
    // As an older build, a restore or a hand edit could have left it.
    await db('app_settings')
      .insert({ setting_key: 'branding_website_url', setting_value: JSON.stringify('javascript:alert(1)'), setting_type: 'branding', updated_at: new Date() })
      .onConflict('setting_key').merge();
    const pub = await request(app).get('/api/public/settings');
    expect(pub.status).toBe(200);
    expect(pub.body.branding_website_url).toBe('');
    await db('app_settings').where({ setting_key: 'branding_website_url' }).del();
  });

  it('stores an http(s) address trimmed and hands it to the gallery', async () => {
    const res = await putBranding({ website_url: '  https://studio.example/about  ' });
    expect(res.status).toBe(200);
    expect(await stored('branding_website_url')).toBe('https://studio.example/about');

    const pub = await request(app).get('/api/public/settings');
    expect(pub.status).toBe(200);
    expect(pub.body.branding_website_url).toBe('https://studio.example/about');
  });

  it('clears the link with an empty value and leaves it alone when the key is absent', async () => {
    await putBranding({ website_url: 'https://studio.example' });
    let res = await putBranding({});
    expect(res.status).toBe(200);
    expect(await stored('branding_website_url')).toBe('https://studio.example');

    res = await putBranding({ website_url: '' });
    expect(res.status).toBe(200);
    expect(await stored('branding_website_url')).toBe('');
    expect((await request(app).get('/api/public/settings')).body.branding_website_url).toBe('');
  });
});
