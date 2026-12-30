/**
 * A portal login acts for the whole customer: it sees every assigned gallery
 * and every quote, invoice, contract and document of the customer, whoever on
 * the studio side made them. So handing one out — adding a contact, moving a
 * login to another address, widening a contact's rights, inviting, resetting
 * a password — is for a Super Admin, or for the admin who created the
 * customer while nothing of the customer belongs to another admin.
 */

const path = require('path');
const fs = require('fs');
const os = require('os');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'picpeak-portal-grant-'));
process.env.NODE_ENV = 'test';
process.env.TEST_DATABASE_PATH = path.join(tmpDir, 'db.sqlite');
process.env.STORAGE_PATH = path.join(tmpDir, 'storage');
fs.mkdirSync(process.env.STORAGE_PATH, { recursive: true });
process.env.JWT_SECRET = process.env.JWT_SECRET || 'crm-route-test-secret';

const bcrypt = require('bcrypt');
const request = require('supertest');
const {
  bootCrmDb, seedMinimal, assignAdminRole, mintAdminToken, buildRouteApp,
} = require('./helpers/crmDb');

const now = () => new Date().toISOString();

describe('portal grant guard', () => {
  let db; let cleanup; let app;
  const tok = {};
  const id = {};

  const insertId = async (table, row) => {
    const inserted = await db(table).insert(row).returning('id');
    return inserted[0]?.id ?? inserted[0];
  };

  async function mkAdmin(name, roleName) {
    const adminId = await insertId('admin_users', {
      username: `grant-${name}`, email: `grant-${name}@example.test`,
      password_hash: 'x', must_change_password: false, created_at: now(),
    });
    await assignAdminRole(db, adminId, roleName);
    tok[name] = mintAdminToken(adminId);
    return adminId;
  }

  async function mkEvent(slug, createdBy) {
    return insertId('events', {
      slug, event_type: 'wedding', event_name: slug, event_date: '2026-08-01',
      host_email: 'h@example.test', admin_email: 'a@example.test', password_hash: 'x',
      share_token: `st-${slug}`, share_link: `/gallery/${slug}/st-${slug}`, created_by: createdBy,
      expires_at: new Date(Date.now() + 30 * 864e5).toISOString(),
      is_active: 1, is_archived: 0, is_draft: 0, created_at: now(),
    });
  }

  const contract = (customerId, createdBy) => insertId('contracts', {
    contract_number: `K-${customerId}-${createdBy}-${Date.now()}`, customer_account_id: customerId, title: 'Shoot',
    status: 'draft', language: 'de', issue_date: now().slice(0, 10), created_by_admin_id: createdBy, created_at: now(),
  });

  let seq = 0;
  const mkCustomer = async (createdBy, { passive = false } = {}) => {
    seq += 1;
    return insertId('customer_accounts', {
      email: `customer${seq}@example.test`, display_name: `Customer ${seq}`,
      password_hash: passive ? null : await bcrypt.hash('Sicher12345', 4),
      preferred_language: 'de', is_active: 1, created_by_admin_id: createdBy, created_at: now(),
    });
  };
  const mkContact = (customerId, email) => insertId('customer_contacts', {
    customer_account_id: customerId, email, first_name: 'Mia',
    right_galleries: 'view', right_documents: 'none',
    receives_mail: 1, is_active: 1, created_at: now(), updated_at: now(),
  });
  // A second contact whose invitation was accepted: it has a login to reset.
  const mkLoginContact = async (customerId, email) => {
    const contactId = await mkContact(customerId, email);
    await db('customer_logins').insert({ email, password_hash: await bcrypt.hash('Sicher12345', 4) });
    return contactId;
  };

  /** The seven ways to create or redirect a portal login, against one customer. */
  const paths = (customerId, contactId, loginContactId = contactId) => ({
    addContact: (who) => as(request(app).post(`/api/admin/customers/${customerId}/contacts`), who)
      .send({ email: `${who}-own-${seq}@example.test`, rights: { galleries: 'act', bills: 'view' } }),
    moveContact: (who) => as(request(app).put(`/api/admin/customers/${customerId}/contacts/${contactId}`), who)
      .send({ email: `${who}-moved-${seq}@example.test` }),
    contactInvite: (who) => as(request(app).post(`/api/admin/customers/${customerId}/contacts/${contactId}/send-invite`), who),
    contactReset: (who) => as(request(app).post(`/api/admin/customers/${customerId}/contacts/${loginContactId}/password-reset`), who),
    moveCustomer: (who) => as(request(app).put(`/api/admin/customers/${customerId}`), who)
      .send({ email: `${who}-holder-${seq}@example.test` }),
    customerInvite: (who) => as(request(app).post(`/api/admin/customers/${customerId}/send-invite`), who),
    customerReset: (who) => as(request(app).post(`/api/admin/customers/${customerId}/password-reset`), who),
  });
  const as = (req, who) => req.set('Authorization', `Bearer ${tok[who]}`);

  beforeAll(async () => {
    ({ db, cleanup } = await bootCrmDb());
    // Under Jest the sqlite3 binding stores sandbox Dates as "[object Object]";
    // bind them as epoch milliseconds, as production does.
    if (db.client.config.client !== 'pg') {
      const proto = db.client.constructor.prototype;
      const { prepBindings } = proto;
      proto.prepBindings = function bindDates(bindings) {
        const prepared = prepBindings.call(this, bindings);
        if (!Array.isArray(prepared)) return prepared;
        return prepared.map((v) => (Object.prototype.toString.call(v) === '[object Date]' ? v.getTime() : v));
      };
    }
    const { adminId } = await seedMinimal(db);
    await assignAdminRole(db, adminId, 'super_admin');
    tok.super = mintAdminToken(adminId);
    id.alice = await mkAdmin('alice', 'admin');
    id.mallory = await mkAdmin('mallory', 'admin');
    for (const key of ['contracts', 'documents', 'customerPortal', 'quotes', 'bills']) {
      const flag = await db('feature_flags').where({ key }).first();
      if (flag) await db('feature_flags').where({ key }).update({ value: true });
      else await db('feature_flags').insert({ key, value: true });
    }
    require('../../src/middleware/requireFeatureFlag').invalidateFeatureFlagCache();
    app = buildRouteApp('/api/admin/customers', require('../../src/routes/adminCustomers'));
  }, 120000);

  afterAll(async () => {
    await cleanup();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  /** Alice's customer with her gallery and contract, plus one contact. */
  async function aliceCustomer(opts) {
    const customerId = await mkCustomer(id.alice, opts);
    const eventId = await mkEvent(`alice-gallery-${customerId}`, id.alice);
    await db('event_customer_assignments').insert({ event_id: eventId, customer_account_id: customerId, assigned_by_admin_id: id.alice });
    await contract(customerId, id.alice);
    const contactId = await mkContact(customerId, `contact-${customerId}@example.test`);
    const loginContactId = await mkLoginContact(customerId, `login-${customerId}@example.test`);
    return { customerId, contactId, loginContactId };
  }

  const ALL = ['addContact', 'moveContact', 'contactInvite', 'contactReset', 'moveCustomer', 'customerInvite', 'customerReset'];

  it('refuses every path to an admin who did not create the customer', async () => {
    const { customerId, contactId, loginContactId } = await aliceCustomer();
    const passive = await aliceCustomer({ passive: true });
    const p = paths(customerId, contactId, loginContactId);
    for (const name of ALL) {
      const res = name === 'customerInvite'
        ? await paths(passive.customerId, passive.contactId).customerInvite('mallory')
        : await p[name]('mallory');
      expect({ name, status: res.status, code: res.body.code }).toEqual({ name, status: 403, code: 'PORTAL_GRANT_FORBIDDEN' });
    }
    // Nothing moved.
    expect(Number((await db('customer_contacts').where({ customer_account_id: customerId }).count('* as n').first()).n)).toBe(2);
    expect((await db('customer_contacts').where({ id: contactId }).first()).email).toBe(`contact-${customerId}@example.test`);
    expect((await db('customer_accounts').where({ id: customerId }).first()).email).not.toMatch(/mallory/);
  });

  it('lets the creator use every path while nothing of the customer is foreign', async () => {
    const { customerId, contactId, loginContactId } = await aliceCustomer();
    const p = paths(customerId, contactId, loginContactId);
    for (const name of ['addContact', 'contactInvite', 'contactReset', 'customerReset', 'moveContact', 'moveCustomer']) {
      const res = await p[name]('alice');
      expect({ name, ok: res.status < 400, body: res.status >= 400 ? res.body : undefined }).toEqual({ name, ok: true, body: undefined });
    }
    const passive = await aliceCustomer({ passive: true });
    const invite = await paths(passive.customerId, passive.contactId).customerInvite('alice');
    expect(invite.status).toBe(201);
  });

  it('still lets anyone with the permission edit names, lower rights and deactivate', async () => {
    const { customerId, contactId } = await aliceCustomer();
    const renamed = await as(request(app).put(`/api/admin/customers/${customerId}/contacts/${contactId}`), 'mallory')
      .send({ first_name: 'Renamed', email: `contact-${customerId}@example.test`, rights: { galleries: 'view', documents: 'none' } });
    expect(renamed.status).toBe(200);
    const lowered = await as(request(app).put(`/api/admin/customers/${customerId}/contacts/${contactId}`), 'mallory')
      .send({ rights: { galleries: 'none' }, isActive: false });
    expect(lowered.status).toBe(200);
    const customer = await db('customer_accounts').where({ id: customerId }).first();
    const holder = await as(request(app).put(`/api/admin/customers/${customerId}`), 'mallory')
      .send({ email: customer.email.toUpperCase(), phone: '+41 00 000' });
    expect(holder.status).toBe(200);
  });

  it('refuses a contact rights raise to a non-creator', async () => {
    const { customerId, contactId } = await aliceCustomer();
    const res = await as(request(app).put(`/api/admin/customers/${customerId}/contacts/${contactId}`), 'mallory')
      .send({ rights: { bills: 'view' } });
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('PORTAL_GRANT_FORBIDDEN');
  });

  it('refuses the creator once another admin has a gallery, a document or a record there', async () => {
    const cases = {
      gallery: async (customerId) => {
        const eventId = await mkEvent(`mallory-gallery-${customerId}`, id.mallory);
        await db('event_customer_assignments').insert({ event_id: eventId, customer_account_id: customerId, assigned_by_admin_id: id.mallory });
      },
      document: (customerId) => insertId('customer_documents', {
        customer_account_id: customerId, uploader_type: 'admin', uploader_id: id.mallory,
        original_name: 'm.pdf', storage_key: `m-${customerId}.pdf`, mime_type: 'application/pdf',
        size_bytes: 1, sha256: 'a'.repeat(64), status: 'clean', created_at: now(),
      }),
      contract: (customerId) => contract(customerId, id.mallory),
    };
    for (const [what, add] of Object.entries(cases)) {
      const { customerId, contactId, loginContactId } = await aliceCustomer();
      await add(customerId);
      const p = paths(customerId, contactId, loginContactId);
      for (const name of ['addContact', 'contactReset', 'customerReset', 'moveCustomer']) {
        const res = await p[name]('alice');
        expect({ what, name, status: res.status, code: res.body.code })
          .toEqual({ what, name, status: 403, code: 'PORTAL_GRANT_FORBIDDEN' });
      }
      // A Super Admin still may.
      const res = await p.addContact('super');
      expect({ what, status: res.status }).toEqual({ what, status: 201 });
    }
  });

  it('lets a Super Admin use every path on any customer', async () => {
    const { customerId, contactId, loginContactId } = await aliceCustomer();
    await contract(customerId, id.mallory);
    const p = paths(customerId, contactId, loginContactId);
    for (const name of ['addContact', 'contactInvite', 'contactReset', 'customerReset', 'moveContact', 'moveCustomer']) {
      const res = await p[name]('super');
      expect({ name, ok: res.status < 400, body: res.status >= 400 ? res.body : undefined }).toEqual({ name, ok: true, body: undefined });
    }
    const passive = await aliceCustomer({ passive: true });
    expect((await paths(passive.customerId, passive.contactId).customerInvite('super')).status).toBe(201);
  });
});
