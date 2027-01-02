const path = require('path');
const fs = require('fs');
const os = require('os');

process.env.NODE_ENV = 'test';
process.env.TEST_DATABASE_PATH = path.join(
  fs.mkdtempSync(path.join(os.tmpdir(), 'picpeak-admin-language-')), 'db.sqlite',
);
process.env.JWT_SECRET = process.env.JWT_SECRET || 'admin-language-test-secret';
process.env.STORAGE_PATH = fs.mkdtempSync(path.join(os.tmpdir(), 'picpeak-admin-language-storage-'));

const request = require('supertest');
const {
  bootCrmDb, seedMinimal, assignAdminRole, mintAdminToken, buildRouteApp,
} = require('../integration/helpers/crmDb');

describe('admin UI language', () => {
  const url = '/api/admin/users/me/language';
  let app, cleanup, first, second;
  const as = (req, id) => req.set('Authorization', `Bearer ${mintAdminToken(id)}`);

  beforeAll(async () => {
    const fixture = await bootCrmDb();
    cleanup = fixture.cleanup;
    const { db } = fixture;
    first = (await seedMinimal(db)).adminId;
    const [row] = await db('admin_users').insert({
      username: 'second', email: 'second@example.com', password_hash: 'x',
      must_change_password: false, is_active: true,
    }).returning('id');
    second = row.id ?? row;
    await assignAdminRole(db, first, 'super_admin');
    await assignAdminRole(db, second, 'admin');
    app = buildRouteApp('/api/admin/users', require('../../src/routes/adminUsers'));
  }, 120000);

  afterAll(async () => { if (cleanup) await cleanup(); });

  it('isolates accounts and ignores a supplied target ID', async () => {
    await as(request(app).get(url), first).expect(200, { language: null });
    await as(request(app).put(url), first).send({ language: 'en' }).expect(200);
    await as(request(app).put(url), second).send({ language: 'ar', id: first }).expect(200);
    await as(request(app).get(url), first).expect(200, { language: 'en' });
    await as(request(app).get(url), second).expect(200, { language: 'ar' });
  });

  it('requires authentication and a supported UI language', async () => {
    await request(app).get(url).expect(401);
    await as(request(app).put(url), first).send({ language: 'xx' }).expect(400);
  });
});
