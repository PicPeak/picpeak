/**
 * A gallery made from a quote or a standalone contract writes its dates as
 * ISO strings, like the create form does (eventCreationService). The
 * conversions wrote Date objects, which SQLite stores as epoch-ms integers;
 * /gallery/:slug/info then returned expires_at as a number and the gallery
 * page crashed in parseISO (issue 2707). Under Jest a Date lands as
 * "[object Object]" instead, which the ISO check catches just the same.
 */
const crypto = require('crypto');
const { bootCrmDb, seedMinimal } = require('./helpers/crmDb');

jest.setTimeout(120000);

const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

describe('dates written by a quote or contract conversion', () => {
  let db; let cleanup; let adminId; let customerId;
  let quoteService; let contractConversions;

  beforeAll(async () => {
    ({ db, cleanup } = await bootCrmDb());
    ({ adminId, customerId } = await seedMinimal(db));
    quoteService = require('../../src/services/quoteService');
    contractConversions = require('../../src/services/contract/conversions');
  }, 120000);

  afterAll(async () => { if (cleanup) await cleanup(); });

  async function acceptedQuote() {
    const dealUuid = crypto.randomUUID();
    const [row] = await db('quotes').insert({
      quote_number: `Q-${dealUuid.slice(0, 8)}`,
      customer_account_id: customerId,
      status: 'accepted',
      currency: 'CHF',
      issue_date: '2026-01-01',
      event_date: '2026-12-24',
      net_amount_minor: 100000, vat_amount_minor: 0, shipping_amount_minor: 0, total_amount_minor: 100000,
      deal_uuid: dealUuid,
      created_by_admin_id: adminId,
    }).returning('id');
    return row?.id ?? row;
  }

  async function signedContract() {
    const [row] = await db('contracts').insert({
      customer_account_id: customerId,
      contract_number: `C-${crypto.randomBytes(4).toString('hex')}`,
      status: 'fully_signed',
      issue_date: '2026-01-01',
      created_at: new Date().toISOString(),
    }).returning('id');
    return row?.id ?? row;
  }

  const expectIsoDates = async (eventId) => {
    const ev = await db('events').where({ id: eventId }).first('expires_at', 'created_at', 'updated_at');
    expect(ev).toEqual({
      expires_at: expect.stringMatching(ISO),
      created_at: expect.stringMatching(ISO),
      updated_at: expect.stringMatching(ISO),
    });
    const assignment = await db('event_customer_assignments').where({ event_id: eventId }).first('assigned_at');
    expect(assignment.assigned_at).toMatch(ISO);
  };

  it('a quote conversion stores ISO dates, and expiry one year after the event', async () => {
    const quoteId = await acceptedQuote();
    const res = await quoteService.convertToEvent(quoteId, adminId, { hold: true, skipInvoices: true });
    await expectIsoDates(res.eventId);
    const ev = await db('events').where({ id: res.eventId }).first('expires_at');
    // The end of 2027-12-24 in the instance zone, as an instant.
    expect(ev.expires_at).toMatch(/^2027-12-2[45]T/);
    const plan = await db('event_payment_plans').where({ event_id: res.eventId }).first('created_at', 'updated_at');
    expect(plan).toEqual({ created_at: expect.stringMatching(ISO), updated_at: expect.stringMatching(ISO) });
    const quote = await db('quotes').where({ id: quoteId }).first('updated_at');
    expect(quote.updated_at).toMatch(ISO);
  });

  it('a standalone contract conversion stores ISO dates', async () => {
    const contractId = await signedContract();
    const res = await contractConversions.convertToEvent(contractId, adminId);
    await expectIsoDates(res.eventId);
    const contract = await db('contracts').where({ id: contractId }).first('updated_at');
    expect(contract.updated_at).toMatch(ISO);
  });
});
