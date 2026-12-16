/**
 * Polish CMS pages (migration 403) through the admin and public APIs:
 *   PUT /api/admin/cms/pages/:slug  →  GET /api/public/pages/:slug?lang=pl
 * A page without Polish content stays wholly English for Polish visitors.
 */
const path = require('path');
const fs = require('fs');
const os = require('os');

process.env.NODE_ENV = 'test';
process.env.TEST_DATABASE_PATH = path.join(
  fs.mkdtempSync(path.join(os.tmpdir(), 'picpeak-public-cms-pl-')), 'db.sqlite'
);
process.env.JWT_SECRET = process.env.JWT_SECRET || 'public-cms-pl-test-secret';

const express = require('express');
const cookieParser = require('cookie-parser');
const request = require('supertest');
const { bootCrmDb, seedMinimal, assignAdminRole, mintAdminToken } = require('../integration/helpers/crmDb');
const migration = require('../../migrations/core/403_cms_pages_polish');

describe('Polish CMS pages through the public API (SQLite)', () => {
  let db; let cleanup; let app; let token;

  beforeAll(async () => {
    ({ db, cleanup } = await bootCrmDb());
    const { adminId } = await seedMinimal(db);
    await assignAdminRole(db, adminId, 'super_admin');
    token = mintAdminToken(adminId);
    app = express();
    app.use(express.json());
    app.use(cookieParser());
    app.use('/api/admin/cms', require('../../src/routes/adminCMS'));
    app.use('/api/public', require('../../src/routes/publicCMS'));
  }, 120000);

  afterAll(async () => { await cleanup(); });

  const publicPage = async (slug, lang) => (await request(app).get(`/api/public/pages/${slug}`).query({ lang })).body;
  const save = (slug, body) => request(app).put(`/api/admin/cms/pages/${slug}`)
    .set('Authorization', `Bearer ${token}`).send(body);

  it('ships the not-found pages in Polish', async () => {
    const page = await publicPage('gallery-not-found', 'pl');
    expect(page.title).toBe('Nie znaleziono galerii');
    expect(page.content).toContain('Nie udało się znaleźć tej galerii');
    expect((await publicPage('gallery-not-found', 'de')).title).toBe('Galerie nicht gefunden');
  });

  it('serves the whole English page until the studio writes a Polish one', async () => {
    const before = await publicPage('impressum', 'pl');
    const english = await publicPage('impressum', 'en');
    expect(before.title).toBe(english.title);
    expect(before.content).toBe(english.content);

    expect((await save('impressum', { title_pl: 'Nota prawna', content_pl: '<p>Dane firmy</p>' })).status).toBe(200);
    const after = await publicPage('impressum', 'pl');
    expect(after).toMatchObject({ title: 'Nota prawna', content: '<p>Dane firmy</p>' });
    expect((await publicPage('impressum', 'en')).content).toBe(english.content);
  });

  it('keeps the Polish version when a save sends only English and German', async () => {
    await save('impressum', { title_en: 'Legal Notice', content_en: '<p>Company</p>' });
    expect((await publicPage('impressum', 'pl')).content).toBe('<p>Dane firmy</p>');
  });

  it('does not put generic Polish text on an error page the studio rewrote', async () => {
    await db('cms_pages').where({ slug: 'not-found' })
      .update({ title_pl: null, content_pl: null, content_en: '<p>Lost? Call us on 123.</p>' });
    await migration.up(db);
    const page = await publicPage('not-found', 'pl');
    expect(page.content).toBe('<p>Lost? Call us on 123.</p>');
  });
});
