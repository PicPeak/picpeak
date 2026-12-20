/**
 * A customer's account status changes only through the dedicated
 * deactivate / reactivate actions (customers.delete), never through the
 * generic profile update (customers.edit). The generic path skipped the
 * password_changed_at bump and the contact-session end that deactivation
 * performs. Customer counterpart of adminUserStatus.test.js.
 */
const request = require('supertest');
const {
  bootCrmDb, seedMinimal, assignAdminRole, mintAdminToken, buildRouteApp,
} = require('./helpers/crmDb');

jest.setTimeout(120000);

let db;
let cleanup;
let app;
let superToken;
let editorToken;
let customerId;

const auth = (token) => ({ Authorization: `Bearer ${token}` });
const idOf = (inserted) => (typeof inserted[0] === 'object' ? inserted[0].id : inserted[0]);
const loadCustomer = () => db('customer_accounts').where({ id: customerId }).first();

beforeAll(async () => {
  ({ db, cleanup } = await bootCrmDb());
  const { adminId } = await seedMinimal(db);
  await assignAdminRole(db, adminId, 'super_admin');
  superToken = mintAdminToken(adminId);

  // An editor: customers.view + customers.edit, without customers.delete.
  const roleId = idOf(await db('roles').insert({
    name: 'customer-editor', display_name: 'Customer editor', is_system: false,
  }).returning('id'));
  const permissions = await db('permissions').whereIn('name', ['customers.view', 'customers.edit']);
  expect(permissions).toHaveLength(2);
  await db('role_permissions').insert(permissions.map((p) => ({ role_id: roleId, permission_id: p.id })));
  const editorId = idOf(await db('admin_users').insert({
    username: 'customer-editor',
    email: 'customer-editor@example.com',
    password_hash: 'x',
    must_change_password: false,
    is_active: true,
    role_id: roleId,
    created_at: new Date().toISOString(),
  }).returning('id'));
  editorToken = mintAdminToken(editorId);

  customerId = idOf(await db('customer_accounts').insert({
    email: 'status-customer@example.com',
    first_name: 'Original',
    display_name: 'Status Customer',
    is_active: true,
    created_at: new Date().toISOString(),
  }).returning('id'));

  require('../../src/middleware/permissions').clearPermissionCache();
  app = buildRouteApp('/api/admin/customers', require('../../src/routes/adminCustomers'));
});

afterAll(async () => { if (cleanup) await cleanup(); });

test.each([false, true, 'false', 0, null])(
  'the profile update rejects is_active (%p) without writing any field',
  async (status) => {
    await request(app).put(`/api/admin/customers/${customerId}`)
      .set(auth(editorToken))
      .send({ is_active: status, first_name: 'Changed' })
      .expect(400);
    const customer = await loadCustomer();
    expect(Boolean(customer.is_active)).toBe(true);
    expect(customer.first_name).toBe('Original');
  }
);

test('a super admin cannot change status through the profile update either', async () => {
  await request(app).put(`/api/admin/customers/${customerId}`)
    .set(auth(superToken))
    .send({ is_active: false })
    .expect(400);
  expect(Boolean((await loadCustomer()).is_active)).toBe(true);
});

test('profile edits without status still work for customers.edit', async () => {
  await request(app).put(`/api/admin/customers/${customerId}`)
    .set(auth(editorToken))
    .send({ first_name: 'Renamed' })
    .expect(200);
  expect((await loadCustomer()).first_name).toBe('Renamed');
});

test('customers.edit alone cannot call either status action', async () => {
  for (const action of ['deactivate', 'reactivate']) {
    await request(app).post(`/api/admin/customers/${customerId}/${action}`)
      .set(auth(editorToken))
      .expect(403);
  }
  expect(Boolean((await loadCustomer()).is_active)).toBe(true);
});

test('the dedicated deactivation still revokes tokens, and reactivation keeps them revoked', async () => {
  await request(app).post(`/api/admin/customers/${customerId}/deactivate`)
    .set(auth(superToken))
    .expect(200);
  const deactivated = await loadCustomer();
  expect(Boolean(deactivated.is_active)).toBe(false);
  expect(deactivated.password_changed_at).not.toBeNull();

  await request(app).post(`/api/admin/customers/${customerId}/reactivate`)
    .set(auth(superToken))
    .expect(200);
  const reactivated = await loadCustomer();
  expect(Boolean(reactivated.is_active)).toBe(true);
  expect(reactivated.password_changed_at).toEqual(deactivated.password_changed_at);
});
