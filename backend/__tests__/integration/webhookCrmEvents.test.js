/**
 * Outbound webhooks for the CRM side: customer.created, contract.updated and
 * reminder.sent, through the real services on the migrated SQLite template
 * (album.ready_for_design lives in guidedAlbumOrder.test.js, next to the
 * album fixtures). Each event is enqueued once per transition, never for a
 * step that changed nothing, and a webhook with exclude_pii gets the
 * customer's name, email and phone as null.
 */
process.env.JWT_SECRET = process.env.JWT_SECRET || 'webhook-crm-events-test-secret';

const crypto = require('crypto');
const { bootCrmDb, seedMinimal, assignAdminRole } = require('./helpers/crmDb');
const { capabilityTokenColumns } = require('../../src/utils/capabilityToken');

jest.setTimeout(120000);

const PASSWORD = 'Sicher12345';
const DAY = 86400000;

let db; let cleanup; let adminId; let customerId;
let accounts; let contractService; let signers; let signingV2;

async function subscribe(events) {
  await db('webhooks').insert([
    { name: 'full', url: 'https://example.com/full', secret: 'whsec_full', secret_preview: 'full0000', events: JSON.stringify(events), active: true, exclude_pii: false, created_by: adminId },
    { name: 'nopii', url: 'https://example.com/nopii', secret: 'whsec_nopii', secret_preview: 'nopii000', events: JSON.stringify(events), active: true, exclude_pii: true, created_by: adminId },
  ]);
  const hooks = await db('webhooks').select('id', 'name');
  return Object.fromEntries(hooks.map((h) => [h.name, h.id]));
}

/** The payloads enqueued for `type`, for the full webhook and the PII-free one. */
async function delivered(type, hooks) {
  const rows = await db('webhook_deliveries').where({ event_type: type }).orderBy('id');
  const of = (id) => rows.filter((r) => r.webhook_id === id).map((r) => (typeof r.payload === 'string' ? JSON.parse(r.payload) : r.payload));
  return { full: of(hooks.full), nopii: of(hooks.nopii) };
}

const expectNoPii = (person) => {
  expect(person.customer_name).toBeNull();
  expect(person.customer_email).toBeNull();
  expect(person.customer_phone).toBeNull();
};

beforeAll(async () => {
  ({ db, cleanup } = await bootCrmDb());
  ({ adminId, customerId } = await seedMinimal(db));
  await assignAdminRole(db, adminId, 'super_admin');
  await db('customer_accounts').where({ id: customerId }).update({ phone: '+41791112233' });
  accounts = require('../../src/services/customerAccountsService');
  contractService = require('../../src/services/contractService');
  signers = require('../../src/services/contract/signers');
  signingV2 = require('../../src/services/contract/signingV2');
});
afterAll(async () => { if (cleanup) await cleanup(); });
beforeEach(async () => {
  await db('webhook_deliveries').del();
  await db('webhooks').del();
});

describe('customer.created', () => {
  it('fires once for a customer the admin adds, with contact data only where PII is allowed', async () => {
    const hooks = await subscribe(['customer.created']);
    const { id } = await accounts.createDirect({
      email: 'new.customer@example.test',
      prefill: { first_name: 'Nora', last_name: 'Neu', phone: '+41790000001' },
      createdByAdminId: adminId,
    });

    const { full, nopii } = await delivered('customer.created', hooks);
    expect(full).toHaveLength(1);
    expect(full[0].type).toBe('customer.created');
    expect(full[0].data).toEqual({
      source: 'admin',
      customer: {
        id,
        customer_name: 'Nora Neu',
        customer_email: 'new.customer@example.test',
        customer_phone: '+41790000001',
        customer_kind: null,
        preferred_language: expect.any(String),
        admin_url: expect.stringMatching(new RegExp(`/admin/clients/accounts/${id}$`)),
      },
    });
    expect(nopii).toHaveLength(1);
    expectNoPii(nopii[0].data.customer);
    expect(nopii[0].data.customer.id).toBe(id);
  });

  it('does not fire when the email is already taken', async () => {
    const hooks = await subscribe(['customer.created']);
    await expect(accounts.createDirect({ email: 'customer@example.com', createdByAdminId: adminId }))
      .rejects.toMatchObject({ statusCode: 409 });
    expect((await delivered('customer.created', hooks)).full).toHaveLength(0);
  });

  it('fires for an accepted invitation, but not when it promotes an existing passive customer', async () => {
    const { id: passiveId } = await accounts.createDirect({ email: 'passive@example.test', createdByAdminId: adminId });
    const hooks = await subscribe(['customer.created']);

    // Under Jest the sqlite3 binding misses sandbox-created Dates, so the
    // invitation's `expires_at > new Date()` never matches. Bind them as
    // epoch ms, as production does (same shim as customerContacts.test.js).
    const proto = db.client.constructor.prototype;
    const { prepBindings } = proto;
    if (db.client.config.client !== 'pg') {
      proto.prepBindings = function bindDates(bindings) {
        const prepared = prepBindings.call(this, bindings);
        if (!Array.isArray(prepared)) return prepared;
        return prepared.map((v) => (Object.prototype.toString.call(v) === '[object Date]' ? v.getTime() : v));
      };
    }
    const invite = (email) => accounts.createInvitation({ email, invitedById: adminId });
    let accepted;
    try {
      const fresh = await invite('invitee@example.test');
      accepted = await accounts.acceptInvitation({ token: fresh.token, name: 'Ivy Invitee', password: PASSWORD });
      const promote = await invite('passive@example.test');
      const promoted = await accounts.acceptInvitation({ token: promote.token, password: PASSWORD });
      expect(promoted.customerId).toBe(passiveId);
    } finally {
      proto.prepBindings = prepBindings;
    }

    const { full } = await delivered('customer.created', hooks);
    expect(full).toHaveLength(1);
    expect(full[0].data.source).toBe('invitation');
    expect(full[0].data.customer).toMatchObject({ id: accepted.customerId, customer_email: 'invitee@example.test', customer_name: 'Ivy Invitee' });
  });
});

describe('contract.updated', () => {
  const mkQuote = async () => {
    const [row] = await db('quotes').insert({
      quote_number: `Q-${crypto.randomBytes(4).toString('hex')}`,
      customer_account_id: customerId,
      deal_uuid: crypto.randomUUID(),
      status: 'accepted',
      currency: 'EUR',
      issue_date: '2026-08-01',
      total_amount_minor: 1000,
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    }).returning('id');
    return row.id ?? row;
  };
  const changes = async (hooks) => (await delivered('contract.updated', hooks)).full.map((p) => [p.data.change, p.data.status]);

  it('fires on send and decline with change and status, not for the draft', async () => {
    const hooks = await subscribe(['contract.updated']);
    const { contractId } = await contractService.createFromQuote(await mkQuote(), adminId);
    expect(await changes(hooks)).toEqual([]);

    await contractService.sendContract(contractId, adminId);
    const customerSigner = (await signers.listSigners(contractId)).find((s) => s.role === 'customer');
    const { token } = await signers.createSession(customerSigner.id, 'otp');
    await signingV2.decline(token, { reason: 'schedule conflict' });

    expect(await changes(hooks)).toEqual([['sent', 'sent'], ['declined', 'declined']]);
    const { full, nopii } = await delivered('contract.updated', hooks);
    const contract = await db('contracts').where({ id: contractId }).first();
    expect(full[0].data.contract).toEqual({
      id: contractId,
      contract_number: contract.contract_number,
      title: contract.title || null,
      status: 'sent',
      event_name: contract.event_name || null,
      event_date: contract.event_date || null,
      customer_account_id: customerId,
      admin_url: expect.stringMatching(new RegExp(`/admin/clients/contracts/${contractId}$`)),
    });
    expect(full[0].data.customer).toMatchObject({ id: customerId, customer_email: 'customer@example.com', customer_phone: '+41791112233' });
    expectNoPii(nopii[0].data.customer);
    // No signing link or token anywhere in the payload.
    expect(JSON.stringify(full)).not.toMatch(/\/contract\/[A-Za-z0-9_-]{16,}/);
  });

  it('fires once on cancel, and not for a cancel that is refused', async () => {
    const hooks = await subscribe(['contract.updated']);
    const { contractId } = await contractService.createFromQuote(await mkQuote(), adminId);
    await contractService.cancelContract(contractId, adminId);
    await expect(contractService.cancelContract(contractId, adminId)).rejects.toMatchObject({ statusCode: 409 });
    expect(await changes(hooks)).toEqual([['cancelled', 'cancelled']]);
  });

  it('fires once when the signing sweep expires it', async () => {
    const { expireContract } = require('../../src/services/contract/expiry');
    const { contractId } = await contractService.createFromQuote(await mkQuote(), adminId);
    await contractService.sendContract(contractId, adminId);
    const hooks = await subscribe(['contract.updated']);
    const contract = await db('contracts').where({ id: contractId }).first();
    const far = Date.now() + 10 * 365 * DAY;
    expect(await expireContract(contract, far)).toBe(true);
    expect(await expireContract(contract, far)).toBe(false);
    expect(await changes(hooks)).toEqual([['expired', 'expired']]);
  });
});

describe('reminder.sent', () => {
  const reminders = async (hooks) => delivered('reminder.sent', hooks);

  async function insertEvent(slug, extra = {}) {
    const [row] = await db('events').insert({
      slug, event_type: 'wedding', event_name: `Event ${slug}`, event_date: new Date(Date.now() + DAY).toISOString().slice(0, 10),
      customer_name: 'Gina Guest', customer_email: `${slug}@example.test`, customer_phone: '+41795550000',
      host_email: `${slug}@example.test`, admin_email: 'admin@example.com', password_hash: 'x',
      share_link: `/gallery/${slug}/tok-${slug}`, share_token: `tok-${slug}`,
      expires_at: new Date(Date.now() + 3 * DAY).toISOString(), is_active: true, is_archived: false,
      created_at: new Date().toISOString(), ...extra,
    }).returning('id');
    return db('events').where({ id: row.id ?? row }).first();
  }

  it('fires once for the pre-event reminder, not again for the pass that finds it sent', async () => {
    const hooks = await subscribe(['reminder.sent']);
    const event = await insertEvent('remind-upcoming');
    const service = require('../../src/services/eventReminderService');
    expect((await service.sendReminderForEvent(event.id)).sent).toBe(1);
    expect((await service.sendReminderForEvent(event.id)).reason).toBe('already_sent');

    const { full, nopii } = await reminders(hooks);
    expect(full).toHaveLength(1);
    expect(full[0].data).toMatchObject({
      reminder_type: 'event_upcoming',
      channel: 'email',
      template_key: expect.stringMatching(/^event_reminder/),
      recipient: { customer_id: null, customer_name: 'Gina Guest', customer_email: 'remind-upcoming@example.test', customer_phone: '+41795550000' },
      subject: { type: 'event', id: event.id },
      event: { id: event.id, slug: 'remind-upcoming', event_name: 'Event remind-upcoming' },
    });
    expectNoPii(nopii[0].data.recipient);
    expect(nopii[0].data.event.share_token).toBeNull();
    expect(nopii[0].data.event.share_url).toBeNull();
  });

  it('fires once for the gallery expiry warning', async () => {
    const hooks = await subscribe(['reminder.sent']);
    const event = await insertEvent('remind-expiry');
    const { queueExpirationWarning } = require('../../src/services/expirationChecker');
    await queueExpirationWarning(event);
    await queueExpirationWarning(event); // dedupes on the queued mail
    const { full } = await reminders(hooks);
    expect(full).toHaveLength(1);
    expect(full[0].data).toMatchObject({
      reminder_type: 'gallery_expiry',
      template_key: 'expiration_warning',
      subject: { type: 'event', id: event.id },
      recipient: { customer_email: 'remind-expiry@example.test' },
      days_remaining: expect.any(Number),
    });
  });

  it('fires for an invoice payment reminder with the level and the customer', async () => {
    const hooks = await subscribe(['reminder.sent']);
    const invoiceService = require('../../src/services/invoiceService');
    require('../../src/services/pdfService').renderInvoiceToBuffer = async () => Buffer.from('%PDF-stub');
    const res = await invoiceService.createInvoice({
      customerAccountId: customerId, currency: 'CHF', vatRate: 0,
      lineItems: [{ description: 'Service', quantity: 1, unit_price_minor: 100000 }],
    }, adminId);
    const invoiceId = res.invoiceIds[0];
    await db('invoices').where({ id: invoiceId }).update({ status: 'sent' });
    const data = await invoiceService.getInvoiceById(invoiceId);
    await invoiceService.applyReminder(data.invoice, data.lineItems, 1, adminId);

    const { full, nopii } = await reminders(hooks);
    expect(full).toHaveLength(1);
    expect(full[0].data).toMatchObject({
      reminder_type: 'invoice_payment',
      template_key: 'invoice_reminder_first',
      recipient: { customer_id: customerId, customer_email: 'customer@example.com', customer_phone: '+41791112233' },
      subject: { type: 'invoice', id: invoiceId },
      invoice: { id: invoiceId, invoice_number: data.invoice.invoice_number, reminder_level: 1, currency: 'CHF' },
    });
    expectNoPii(nopii[0].data.recipient);
  });

  it('fires for a portal invitation reminder without the invitation link', async () => {
    const hooks = await subscribe(['reminder.sent']);
    await db('feature_flags').where({ key: 'customerPortal' }).del();
    await db('feature_flags').insert({ key: 'customerPortal', value: true });
    require('../../src/middleware/requireFeatureFlag').invalidateFeatureFlagCache();
    await db('app_settings')
      .insert({ setting_key: 'crm_portal_invitation_reminder_days', setting_value: '2', setting_type: 'crm' })
      .onConflict('setting_key').merge();
    const [row] = await db('customer_invitations').insert({
      email: 'late.invitee@example.test',
      ...capabilityTokenColumns(crypto.randomBytes(32).toString('hex')),
      invited_by: adminId,
      created_at: new Date(Date.now() - 3 * DAY).toISOString(),
      expires_at: new Date(Date.now() + 4 * DAY).toISOString(),
    }).returning('id');
    const invitationId = row.id ?? row;
    const service = require('../../src/services/portalInvitationReminderService');
    await service.runPortalInvitationReminderPass();
    await service.runPortalInvitationReminderPass();

    const { full } = await reminders(hooks);
    const mine = full.filter((p) => p.data.subject.id === invitationId);
    expect(mine).toHaveLength(1);
    expect(mine[0].data).toMatchObject({
      reminder_type: 'portal_invitation',
      subject: { type: 'customer_invitation', id: invitationId },
      recipient: { customer_email: 'late.invitee@example.test' },
    });
    expect(JSON.stringify(mine[0])).not.toContain('/customer/invite/');
  });
});

describe('only what went out, and the seal always', () => {
  const emailProcessor = () => require('../../src/services/emailProcessor');
  const mkQuote = async () => {
    const [row] = await db('quotes').insert({
      quote_number: `Q-${crypto.randomBytes(4).toString('hex')}`,
      customer_account_id: customerId,
      deal_uuid: crypto.randomUUID(),
      status: 'accepted',
      currency: 'EUR',
      issue_date: '2026-08-01',
      total_amount_minor: 1000,
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    }).returning('id');
    return row.id ?? row;
  };
  const sentContract = async () => {
    const { contractId } = await contractService.createFromQuote(await mkQuote(), adminId);
    await contractService.sendContract(contractId, adminId);
    const customerSigner = (await signers.listSigners(contractId)).find((s) => s.role === 'customer');
    return { contractId, customerSigner };
  };
  afterEach(() => jest.restoreAllMocks());

  it('no reminder.sent for an invoice reminder held back for a customer who takes no administrative emails', async () => {
    const hooks = await subscribe(['reminder.sent']);
    const invoiceService = require('../../src/services/invoiceService');
    require('../../src/services/pdfService').renderInvoiceToBuffer = async () => Buffer.from('%PDF-stub');
    const res = await invoiceService.createInvoice({
      customerAccountId: customerId, currency: 'CHF', vatRate: 0,
      lineItems: [{ description: 'Service', quantity: 1, unit_price_minor: 100000 }],
    }, adminId);
    const invoiceId = res.invoiceIds[0];
    await db('invoices').where({ id: invoiceId }).update({ status: 'sent' });
    await db('customer_accounts').where({ id: customerId }).update({ no_admin_emails: true });
    try {
      const data = await invoiceService.getInvoiceById(invoiceId);
      await invoiceService.applyReminder(data.invoice, data.lineItems, 1, adminId);
    } finally {
      await db('customer_accounts').where({ id: customerId }).update({ no_admin_emails: false });
    }
    const held = await db('email_queue').where({ email_type: 'invoice_reminder_first', status: 'suppressed' });
    expect(held.length).toBeGreaterThan(0);
    expect((await delivered('reminder.sent', hooks)).full).toHaveLength(0);
  });

  it('a contract reminder fires reminder.sent once it is queued, never when it is held back', async () => {
    const { contractId, customerSigner } = await sentContract();
    const hooks = await subscribe(['reminder.sent']);
    await signingV2.sendReminder(contractId, customerSigner.id, { adminId });
    const { full } = await delivered('reminder.sent', hooks);
    expect(full).toHaveLength(1);
    expect(full[0].data).toMatchObject({ reminder_type: 'contract_signature', subject: { type: 'contract', id: contractId } });

    const real = emailProcessor().queueEmail;
    jest.spyOn(emailProcessor(), 'queueEmail').mockImplementation(async (...args) => (
      args[2] === 'contract_signature_reminder' ? 'suppressed' : real(...args)));
    await signingV2.sendReminder(contractId, customerSigner.id, { adminId });
    expect((await delivered('reminder.sent', hooks)).full).toHaveLength(1);
  });

  it('a sealed contract reports fully_signed exactly once when the completion mail fails', async () => {
    const { contractId, customerSigner } = await sentContract();
    const { token } = await signers.createSession(customerSigner.id, 'otp');
    await signingV2.sign(token, { name: 'Anna Muster', mode: 'typed', consents: [{ key: 'acceptance', accepted: true }] });
    const hooks = await subscribe(['contract.updated']);

    const real = emailProcessor().queueEmail;
    jest.spyOn(emailProcessor(), 'queueEmail').mockImplementation(async (...args) => {
      if (args[2] === 'contract_fully_signed') throw new Error('smtp down');
      return real(...args);
    });
    await signingV2.countersign(contractId, { name: 'Studio Admin', mode: 'typed' }, { adminId });
    const sealed = await db('contracts').where({ id: contractId }).first();
    expect(sealed.status).toBe('fully_signed');
    expect(sealed.follow_up_error).toMatch(/^completion:/);

    // The admin's resend repairs the completion without a second fully_signed.
    jest.restoreAllMocks();
    await contractService.rerenderAndResend(contractId, adminId);
    const changes = (await delivered('contract.updated', hooks)).full.map((p) => p.data.change);
    expect(changes.filter((c) => c === 'fully_signed')).toHaveLength(1);
  });
});
