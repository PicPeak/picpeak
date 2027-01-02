/**
 * Statistics and yearly goals (migration 418) against a migrated database:
 * each amount counts in exactly one source, invoice revenue equals the tax
 * report, and the reminder goes out once, only to admins who may see it.
 */
process.env.JWT_SECRET = process.env.JWT_SECRET || 'crm-route-test-secret';
const request = require('supertest');
const {
  bootCrmDb, seedMinimal, setFeatureFlags, assignAdminRole, mintAdminToken, buildRouteApp,
} = require('./helpers/crmDb');

jest.setTimeout(120000);

let db; let cleanup; let adminId; let customerId; let statistics; let reminder; let taxReport; let expenses;
let app; let token;
let seq = 0;
const NOW = new Date('2026-05-26T10:00:00Z');
const iso = (d) => new Date(d).toISOString();
const idOf = (r) => (typeof r[0] === 'object' ? r[0].id : r[0]);
const month = (stats, m) => stats.months[m - 1];

async function invoice(day, netMinor, extra = {}) {
  seq += 1;
  return idOf(await db('invoices').insert({
    invoice_number: `S-${seq}`, customer_account_id: customerId, status: 'sent', currency: 'CHF',
    issue_date: day, due_date: day, vat_rate: 0, net_amount_minor: netMinor, vat_amount_minor: 0,
    total_amount_minor: netMinor, ...extra,
  }).returning('id'));
}
async function line(invoiceId, totalMinor) {
  return idOf(await db('invoice_line_items').insert({
    invoice_id: invoiceId, position: 1, quantity: 1, description: 'x', unit_price_minor: totalMinor, line_total_minor: totalMinor,
  }).returning('id'));
}
async function photoOrder(at, cents, extra = {}) {
  seq += 1;
  await db('photo_purchase_orders').insert({
    order_id: `o-${seq}`, gallery_id: extra.gallery_id, buyer_email: 'buyer@example.com', total_cents: cents, currency: 'CHF',
    status: 'completed', purchased_at: at, expires_at: at, access_token: `t-${seq}`, payment_provider: 'stripe', ...extra,
  });
}
async function goal(revenue, profit = null, holidays = []) {
  await db('financial_goals').del();
  await statistics.saveGoal(2026, { revenueGoalMinor: revenue, profitGoalMinor: profit, holidays }, { id: adminId });
}

beforeAll(async () => {
  ({ db, cleanup } = await bootCrmDb());
  ({ adminId, customerId } = await seedMinimal(db));
  await db('business_profile').where({ id: 1 }).update({ default_currency: 'CHF' });
  await assignAdminRole(db, adminId);
  await setFeatureFlags(db, { accounting: true, financialStatistics: true });
  statistics = require('../../src/services/financialStatisticsService');
  reminder = require('../../src/services/goalReminderService');
  taxReport = require('../../src/services/taxReportService');
  expenses = require('../../src/services/expenseService');
  app = buildRouteApp('/api/admin/statistics', require('../../src/routes/adminStatistics'));
  token = mintAdminToken(adminId);
});
afterAll(async () => { if (cleanup) await cleanup(); });

beforeEach(async () => {
  for (const t of ['print_sales_orders', 'photo_purchase_orders', 'expenses', 'inbound_documents', 'invoice_line_items', 'booking_requests', 'email_queue', 'financial_goals']) await db(t).del();
  await db('invoices').update({ replaces_invoice_id: null, cancels_invoice_id: null });
  await db('invoices').del();
});

async function gallery() {
  seq += 1;
  return idOf(await db('events').insert({
    slug: `g-${seq}`, event_type: 'wedding', event_name: `G ${seq}`, event_date: '2026-03-01', host_email: 'h@example.com',
    admin_email: 'a@example.com', password_hash: 'x', share_link: `l-${seq}`, share_token: `st-${seq}`, expires_at: iso('2027-01-01'),
  }).returning('id'));
}

test('every amount counts in one source, and invoice revenue is the tax report', async () => {
  await invoice('2026-03-31', 100000);
  // Cancelled, its Storno, and the reissue: only the reissue counts.
  const old = await invoice('2026-03-02', 40000, { status: 'cancelled' });
  await invoice('2026-03-03', -40000, { kind: 'storno', cancels_invoice_id: old });
  const print = await invoice('2026-03-04', 7000, { status: 'cancelled' });
  await invoice('2026-04-05', 8000, { replaces_invoice_id: print });
  await db('print_sales_orders').insert({
    id: '11111111-1111-4111-8111-111111111111', request_hash: 'h', customer_account_id: customerId, invoice_id: print,
    status: 'ordered', created_at: iso(NOW), expires_at: iso(NOW),
  });
  // A supplier bill of 500.00 passed on with 20 % on top, on an invoice with other work.
  const cover = await invoice('2026-04-10', 90000);
  await line(cover, 30000);
  const passed = await line(cover, 60000);
  await db('inbound_documents').insert({
    source: 'upload', status: 'billed', parse_status: 'pending', parse_method: 'none', currency: 'CHF', disposition: 'rebill',
    total_amount_minor: 50000, invoice_date: '2026-03-15', billed_invoice_id: cover, billed_invoice_line_item_id: passed,
    created_at: iso(NOW), updated_at: iso(NOW),
  });
  const g = await gallery();
  await photoOrder('2026-04-15T12:00:00.000Z', 2500, { gallery_id: g });
  await photoOrder('2026-04-16T12:00:00.000Z', 9999, { gallery_id: g, status: 'refunded' });
  await photoOrder('2026-04-16T12:00:00.000Z', 700, { gallery_id: g, currency: 'EUR' });

  const s = await statistics.getYear({ year: 2026, now: NOW });
  expect(month(s, 3).revenue).toEqual({ services: 100000, prints: 0, photoSales: 0, rebillMarkup: 0, rebilledCosts: 0 });
  expect(month(s, 4).revenue).toEqual({ services: 30000, prints: 8000, photoSales: 2500, rebillMarkup: 10000, rebilledCosts: 50000 });
  expect(month(s, 4).goalRevenueMinor).toBe(50500);
  // The March bill counts with the April invoice it was passed on with.
  expect(month(s, 3).costs).toEqual({ incoming: 0, expenses: 0 });
  expect(month(s, 4).costs).toEqual({ incoming: 50000, expenses: 0 });
  expect(month(s, 4).profitMinor).toBe(50500);
  expect(s.currencies).toEqual(['CHF', 'EUR']);

  const report = await taxReport.getTaxReport({ from: '2026-01-01', to: '2026-12-31', currency: 'CHF' });
  const invoiced = s.months.reduce((sum, m) => sum + m.revenueMinor - m.revenue.photoSales, 0);
  expect(invoiced).toBe(report.grandTotalNet);
  expect(report.photoSales).toEqual({ count: 1, totalMinor: 2500 });
  expect(report.summary.incomeNetMinor).toBe(198000);

  const { years } = await statistics.getYears({ now: NOW });
  expect(years.map((y) => [y.year, y.revenueMinor])).toEqual([[2026, 200500]]);
});

test('a cost passed on in the next year is no profit there, and no loss in the year before', async () => {
  const passOn = async (invoiceId, amount) => {
    const at = iso('2025-12-29T12:00:00Z');
    return idOf(await db('inbound_documents').insert({
      source: 'upload', status: 'billed', parse_status: 'pending', parse_method: 'none', currency: 'CHF', disposition: 'durchlaufend',
      total_amount_minor: amount, invoice_date: '2025-12-29', billed_invoice_id: invoiceId, billed_invoice_line_item_id: await line(invoiceId, amount),
      created_at: at, updated_at: at,
    }).returning('id'));
  };
  const cover = await invoice('2026-01-02', 10040);
  const bill = await passOn(cover, 8840);
  const own = await expenses.createExpense({ kind: 'amount', chfAmountMinor: 1200, expenseDate: '2025-12-30' }, adminId);
  await db('expenses').where({ id: own.id }).update({ billed_invoice_id: cover, billed_invoice_line_item_id: await line(cover, 1200), status: 'invoiced' });
  await goal(1200000, 700000);

  const now = new Date('2026-01-03T10:00:00Z');
  const s = await statistics.getYear({ year: 2026, now });
  expect(month(s, 1).costs).toEqual({ incoming: 8840, expenses: 1200 });
  expect([s.revenueProgress.actualMinor, s.profitProgress.actualMinor]).toEqual([0, 0]);
  expect(month(s, 12).previousProfitMinor).toBe(0);
  // The year before alone: its invoice lies outside the loaded period.
  expect((await statistics.getYear({ year: 2025, now })).months.map((m) => m.costMinor)).toEqual(Array(12).fill(0));
  expect((await statistics.getYears({ now })).years.map((y) => [y.year, y.revenueMinor, y.profitMinor])).toEqual([[2026, 10040, 0]]);
  // The tax report keeps the supplier's date.
  expect((await taxReport.getTaxReport({ from: '2025-12-01', to: '2025-12-31', currency: 'CHF' })).costs.totalGross).toBe(10040);

  // A link to a line that an old edit replaced: the invoice still says when.
  const doc = await db('inbound_documents').where({ id: bill }).first('billed_invoice_line_item_id');
  await db('inbound_documents').where({ id: bill }).update({ billed_invoice_line_item_id: 999999 });
  expect((await statistics.getYear({ year: 2026, now })).profitProgress.actualMinor).toBe(0);
  await db('inbound_documents').where({ id: bill }).update(doc);

  // On a draft, or on a cancelled invoice, there is no revenue to go with it.
  for (const status of ['scheduled', 'cancelled']) {
    await db('invoices').where({ id: cover }).update({ status });
    const open = await statistics.getYear({ year: 2026, now });
    expect([month(open, 1).costMinor, month(open, 12).previousProfitMinor]).toEqual([0, -10040]);
  }
});

test('a bill passed on in another currency stays on its own date', async () => {
  const cover = await invoice('2026-05-04', 90000, { currency: 'EUR' });
  const passOn = async (currency, amount) => db('inbound_documents').insert({
    source: 'upload', status: 'billed', parse_status: 'pending', parse_method: 'none', currency, disposition: 'rebill',
    total_amount_minor: amount, invoice_date: '2026-04-01', billed_invoice_id: cover,
    billed_invoice_line_item_id: await line(cover, amount), created_at: iso(NOW), updated_at: iso(NOW),
  });
  const costs = async (currency) => {
    const s = await statistics.getYear({ year: 2026, currency, now: NOW });
    return [month(s, 4).costMinor, month(s, 5).costMinor];
  };
  await passOn('CHF', 50000);
  expect(await costs('CHF')).toEqual([50000, 0]);
  expect(await costs('EUR')).toEqual([0, 0]);
  // A bill without a currency counts in every view, and moves only where its invoice counts.
  await passOn(null, 700);
  expect(await costs('CHF')).toEqual([50700, 0]);
  expect(await costs('EUR')).toEqual([0, 700]);
});

test('cancel & reissue keeps passed-on costs apart from earned revenue', async () => {
  const cover = await invoice('2026-04-10', 101200);
  const at = (position, totalMinor) => db('invoice_line_items').insert({
    invoice_id: cover, position, quantity: 1, description: `L${position}`, unit_price_minor: totalMinor, line_total_minor: totalMinor,
  }).returning('id').then(idOf);
  await at(1, 40000);
  const passed = await at(2, 60000);
  const mileage = await at(3, 1200);
  await db('inbound_documents').insert({
    source: 'upload', status: 'billed', parse_status: 'pending', parse_method: 'none', currency: 'CHF', disposition: 'rebill',
    total_amount_minor: 50000, invoice_date: '2026-04-01', customer_account_id: customerId, billed_invoice_id: cover,
    billed_invoice_line_item_id: passed, created_at: iso(NOW), updated_at: iso(NOW),
  });
  const own = await expenses.createExpense({ kind: 'amount', chfAmountMinor: 1000, expenseDate: '2026-04-02' }, adminId);
  await db('expenses').where({ id: own.id }).update({ billed_invoice_id: cover, billed_invoice_line_item_id: mileage, status: 'invoiced' });

  const { id } = await require('../../src/services/invoiceService').reissueInvoice(cover, adminId);
  await db('invoices').where({ id }).update({ status: 'sent', issue_date: '2026-05-04' });

  const lines = await db('invoice_line_items').where({ invoice_id: id }).orderBy('position');
  const doc = await db('inbound_documents').first();
  expect([Number(doc.billed_invoice_id), Number(doc.billed_invoice_line_item_id)]).toEqual([Number(id), Number(lines[1].id)]);
  const s = await statistics.getYear({ year: 2026, now: NOW });
  expect(month(s, 5).revenue).toEqual({ services: 40000, prints: 0, photoSales: 0, rebillMarkup: 10200, rebilledCosts: 51000 });
  // The April bill and expense follow the replacement.
  expect(month(s, 5).costs).toEqual({ incoming: 50000, expenses: 1000 });
  expect(month(s, 4).costMinor).toBe(0);
  // It is on the replacement, so it is not offered for billing a second time.
  expect(s.pendingRebillMinor).toBe(0);
});

test('an invoice cancelled first and reissued later gets its released costs back', async () => {
  const invoices = require('../../src/services/invoiceService');
  const other = idOf(await db('customer_accounts').insert({ email: 'other@example.com', password_hash: 'x' }).returning('id'));
  const cover = await invoice('2026-04-10', 100000);
  const lineIds = [];
  for (const position of [1, 2, 3]) {
    lineIds.push(idOf(await db('invoice_line_items').insert({
      invoice_id: cover, position, quantity: 1, description: `L${position}`, unit_price_minor: 30000, line_total_minor: 30000,
    }).returning('id')));
  }
  const doc = async (lineId) => idOf(await db('inbound_documents').insert({
    source: 'upload', status: 'billed', parse_status: 'pending', parse_method: 'none', currency: 'CHF', disposition: 'rebill',
    total_amount_minor: 20000, invoice_date: '2026-04-01', customer_account_id: customerId, billed_invoice_id: cover,
    billed_invoice_line_item_id: lineId, created_at: iso(NOW), updated_at: iso(NOW),
  }).returning('id'));
  const [kept, moved, elsewhere] = [await doc(lineIds[0]), await doc(lineIds[1]), await doc(lineIds[2])];
  await invoices.cancelInvoice(cover, adminId);
  expect(await db('inbound_documents').whereNotNull('billed_invoice_id')).toHaveLength(0);
  // Since then: one given to another customer, one billed on another invoice.
  await db('inbound_documents').where({ id: moved }).update({ customer_account_id: other });
  const next = await invoice('2026-04-20', 20000);
  await db('inbound_documents').where({ id: elsewhere }).update({ billed_invoice_id: next, billed_invoice_line_item_id: await line(next, 20000) });

  const { id } = await invoices.reissueInvoice(cover, adminId);
  const [first] = await db('invoice_line_items').where({ invoice_id: id }).orderBy('position');
  const on = async (docId) => db('inbound_documents').where({ id: docId }).first();
  expect([Number((await on(kept)).billed_invoice_id), Number((await on(kept)).billed_invoice_line_item_id)]).toEqual([Number(id), Number(first.id)]);
  expect((await on(moved)).billed_invoice_id).toBeNull();
  expect(Number((await on(elsewhere)).billed_invoice_id)).toBe(Number(next));
});

test.each(['cancelled', 'edited off'])('a released cost billed on a second invoice and %s there does not go back to the first', async (how) => {
  const invoices = require('../../src/services/invoiceService');
  const { auditedUpdate } = require('../../src/services/accountingHistory');
  const a = await invoice('2026-04-10', 30000);
  const lineA = await line(a, 30000);
  const docId = idOf(await db('inbound_documents').insert({
    source: 'upload', status: 'billed', parse_status: 'pending', parse_method: 'none', currency: 'CHF', disposition: 'rebill',
    total_amount_minor: 20000, invoice_date: '2026-04-01', customer_account_id: customerId, billed_invoice_id: a,
    billed_invoice_line_item_id: lineA, created_at: iso(NOW), updated_at: iso(NOW),
  }).returning('id'));
  const billedOn = async () => Number((await db('inbound_documents').where({ id: docId }).first()).billed_invoice_id);
  await invoices.cancelInvoice(a, adminId);
  const b = await invoice('2026-04-20', 30000);
  const lineB = await line(b, 30000);
  const move = (values, source) => auditedUpdate(db, 'inbound_documents', { id: docId }, values, { source });
  await move({ billed_invoice_id: b, billed_invoice_line_item_id: lineB }, 'inbound.billPending');
  if (how === 'cancelled') await invoices.cancelInvoice(b, adminId);
  else await move({ billed_invoice_id: null, billed_invoice_line_item_id: null }, 'invoice.update');

  await invoices.reissueInvoice(a, adminId);
  expect(await billedOn()).toBe(0);
  if (how === 'edited off') return;
  const { id } = await invoices.reissueInvoice(b, adminId);
  expect(await billedOn()).toBe(Number(id));
});

test('card sales that cannot be read do not take down the tax report', async () => {
  await invoice('2026-03-31', 100000);
  await db.schema.renameTable('photo_purchase_orders', 'photo_purchase_orders_away');
  try {
    const report = await taxReport.getTaxReport({ from: '2026-01-01', to: '2026-12-31', currency: 'CHF' });
    expect(report.grandTotalNet).toBe(100000);
    expect(report.photoSales).toBeNull();
    // The statistics count them as revenue, so they say it failed instead.
    await expect(statistics.getYear({ year: 2026, now: NOW })).rejects.toThrow();
  } finally {
    await db.schema.renameTable('photo_purchase_orders_away', 'photo_purchase_orders');
  }
});

test('an own expense counts on its date, an old one on the day it was entered', async () => {
  const dated = await expenses.createExpense({ kind: 'amount', chfAmountMinor: 1200, expenseDate: '2026-02-28' }, adminId);
  expect(dated.expenseDate).toBe('2026-02-28');
  await db('expenses').where({ id: dated.id }).update({ created_at: iso('2026-05-10T12:00:00Z') });
  const old = await expenses.createExpense({ kind: 'amount', chfAmountMinor: 300 }, adminId);
  await db('expenses').where({ id: old.id }).update({ created_at: iso('2026-05-31T12:00:00Z') });

  const s = await statistics.getYear({ year: 2026, now: NOW });
  expect(month(s, 2).costs.expenses).toBe(1200);
  expect(month(s, 5).costs.expenses).toBe(300);
  const feb = await taxReport.getTaxReport({ from: '2026-02-01', to: '2026-02-28', currency: 'CHF' });
  expect(feb.costs.totalGross).toBe(1200);
  const cleared = await expenses.updateExpense(dated.id, { expenseDate: '' }, adminId);
  expect(cleared.expenseDate).toBeNull();
});

test('goals: holidays move the target, catch-up beside it, last year beside each month', async () => {
  await invoice('2025-04-10', 5000);
  await invoice('2026-02-10', 40000);
  await goal(1000000, 500000, [{ from: '2026-01-01', to: '2026-01-31' }, { from: '2026-08-01', to: '2026-08-31' }]);
  const s = await statistics.getYear({ now: NOW });
  expect(s.year).toBe(2026);
  expect(s.revenueProgress.targets[0]).toBe(0);
  expect(s.revenueProgress.targets[4]).toBe(100000);
  // 960000 left over May to December without August: 7 months.
  expect(s.revenueProgress.thisMonth).toEqual({ targetMinor: 100000, actualMinor: 0, missingMinor: 100000, catchUpMinor: Math.round(960000 / 7) });
  expect(s.profitProgress.goalMinor).toBe(500000);
  expect(month(s, 4).previousRevenueMinor).toBe(5000);
  expect(month(s, 1).holidayDays).toBe(31);
  expect((await statistics.getYear({ year: 2026, currency: 'EUR', now: NOW })).revenueProgress).toBeNull();
});

test('deposits not booked on an invoice are reported, not counted', async () => {
  const at = iso(NOW);
  const base = { service_name: 's', starts_at: at, ends_at: at, hold_expires_at: at, name: 'n', email: 'n@example.com', currency: 'CHF' };
  await db('booking_requests').insert([
    { ...base, reference: 'A', deposit_status: 'paid', deposit_minor: 20000, deposit_received_minor: 20000, deposit_applied_minor: 5000 },
    { ...base, reference: 'B', deposit_status: 'refunded', deposit_minor: 9000, deposit_received_minor: 9000, deposit_applied_minor: 0 },
  ]);
  const s = await statistics.getYear({ year: 2026, now: NOW });
  expect(s.openDepositsMinor).toBe(15000);
  expect(s.months.every((m) => m.revenueMinor === 0)).toBe(true);
});

describe('goal reminder', () => {
  const mails = () => db('email_queue').where({ email_type: 'goal_reminder' });
  const on = (enabled = true) => reminder.saveReminderSettings({ enabled, adminIds: [adminId] }, { id: adminId });

  it('is sent once, in the last week, with what is missing', async () => {
    await goal(1200000);
    for (const m of ['01', '02', '03', '04']) await invoice(`2026-${m}-10`, 100000);
    await invoice('2026-05-10', 90000);
    await on(false);
    expect(await reminder.runGoalReminderPass({ now: NOW })).toEqual({ sent: 0 });
    await on();
    expect(await reminder.runGoalReminderPass({ now: new Date('2026-05-23T12:00:00Z') })).toEqual({ sent: 0 });
    expect(await reminder.runGoalReminderPass({ now: NOW })).toEqual({ sent: 1 });
    expect(await reminder.runGoalReminderPass({ now: NOW })).toEqual({ sent: 0 });
    const [mail] = await mails();
    expect(mail.recipient_email).toBe('tester@example.com');
    const data = typeof mail.email_data === 'string' ? JSON.parse(mail.email_data) : mail.email_data;
    expect(data.missing_revenue).toMatch(/100\.00/);
    expect(data.missing_profit).toBe('');
  });

  it('is not sent when on plan, with the feature off, or to an admin who lost the role', async () => {
    await on();
    await goal(1200000);
    await invoice('2026-01-10', 900000);
    expect(await reminder.runGoalReminderPass({ now: NOW })).toEqual({ sent: 0 });
    await db('invoices').del();
    await setFeatureFlags(db, { financialStatistics: false });
    expect(await reminder.runGoalReminderPass({ now: NOW })).toEqual({ sent: 0 });
    await setFeatureFlags(db, { financialStatistics: true });
    await assignAdminRole(db, adminId, 'editor');
    expect(await reminder.runGoalReminderPass({ now: NOW })).toEqual({ sent: 0 });
    await assignAdminRole(db, adminId);
    expect(await mails()).toHaveLength(0);
    expect(await reminder.runGoalReminderPass({ now: NOW })).toEqual({ sent: 1 });
  });

  it('waits for a new goal after the business currency changed', async () => {
    await on();
    await goal(1200000);
    await db('financial_goals').update({ currency: 'EUR' });
    expect(await reminder.runGoalReminderPass({ now: NOW })).toEqual({ sent: 0 });
  });

  it('keeps no stamp when the mail cannot be queued', async () => {
    await on();
    await goal(1200000);
    await db.schema.renameTable('email_queue', 'email_queue_off');
    try {
      await expect(reminder.runGoalReminderPass({ now: NOW })).rejects.toThrow();
    } finally { await db.schema.renameTable('email_queue_off', 'email_queue'); }
    expect((await db('financial_goals').first()).reminder_month).toBeNull();
  });
});

describe('routes', () => {
  const as = (req) => req.set('Authorization', `Bearer ${token}`);

  it('saves a goal and rejects bad holidays', async () => {
    const put = (body) => as(request(app).put('/api/admin/statistics/goals/2026')).send(body);
    const ok = await put({ revenueGoalMinor: 100, profitGoalMinor: null, holidays: [{ from: '2026-07-01', to: '2026-07-07', label: 'Sea' }] });
    expect(ok.status).toBe(200);
    expect(ok.body.goal).toEqual({ year: 2026, currency: 'CHF', revenueGoalMinor: 100, profitGoalMinor: null, holidays: [{ from: '2026-07-01', to: '2026-07-07', label: 'Sea' }] });
    // Saved whole: leaving a field out must not clear it.
    expect((await put({ revenueGoalMinor: 200 })).status).toBe(400);
    expect((await statistics.getGoal(2026)).revenueGoalMinor).toBe(100);
    const goals = { revenueGoalMinor: 100, profitGoalMinor: null };
    expect((await put({ ...goals, holidays: [{ from: '2026-07-09', to: '2026-07-07' }] })).status).toBe(400);
    expect((await put({ ...goals, holidays: [{ from: '2025-07-01', to: '2025-07-07' }] })).status).toBe(400);
    expect((await put({ ...goals, holidays: [{ from: '2026-01-01', to: '2026-12-31' }] })).status).toBe(400);
    expect((await put({ revenueGoalMinor: -5 })).status).toBe(400);
  });

  it('needs the flags, the permission and the complete view', async () => {
    const get = () => as(request(app).get('/api/admin/statistics?year=2026'));
    expect((await request(app).get('/api/admin/statistics')).status).toBe(401);
    expect((await get()).status).toBe(200);
    for (const key of ['accounting', 'financialStatistics']) {
      await setFeatureFlags(db, { [key]: false });
      expect((await get()).status).toBe(403);
      await setFeatureFlags(db, { [key]: true });
    }
    await assignAdminRole(db, adminId, 'admin');
    require('../../src/middleware/permissions').clearPermissionCache?.();
    const scoped = await get();
    await assignAdminRole(db, adminId);
    expect(scoped.status).toBe(403);
  });
});

test('migration 418 can be taken back and applied again', async () => {
  const migration = require('../../migrations/core/418_financial_statistics');
  await migration.down(db);
  expect(await db.schema.hasTable('financial_goals')).toBe(false);
  expect(await db.schema.hasColumn('expenses', 'expense_date')).toBe(false);
  await migration.up(db);
  await migration.up(db);
  expect(await db.schema.hasColumn('expenses', 'expense_date')).toBe(true);
  expect(await db('app_settings').where('setting_key', 'like', 'accounting_goal_reminder%')).toHaveLength(2);
});
