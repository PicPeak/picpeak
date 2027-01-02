/**
 * financialStatisticsService — revenue by source, spending, profit and the
 * yearly goals, per month and per year.
 *
 * Accrual basis. Invoices and costs come from taxReportService.getTaxReport,
 * so invoice revenue here is the tax report's net income by construction:
 * issued invoices by issue date, cancelled ones and their Storno left out,
 * late fees included.
 *
 * Sources (each amount counts in exactly one):
 *   services      the rest of the invoices, net
 *   prints        invoices of print orders, net. A print order always has an
 *                 invoice, so this only splits invoice revenue
 *   rebilledCosts what a supplier or an own expense cost and was passed on
 *   rebillMarkup  what was charged on top of it
 *   photoSales    photo orders paid by card. They have no invoice and no VAT
 *                 amount, so they are gross, on the day of purchase; a
 *                 refunded order no longer counts
 * Booking deposits are no source: they are booked as a payment on an invoice,
 * which already counts. What was received and is not booked yet is reported
 * on its own.
 *
 * A cost that was passed on counts on the issue date of the invoice it is
 * billed on, not on its own date: otherwise a December bill passed on in
 * January reads as a loss in one year and as profit in the next. This is
 * where the costs of a period can differ from the tax report.
 *
 * Goals: the revenue goal counts everything but rebilledCosts (passing on a
 * large supplier bill does not reach a goal). The profit goal is revenue
 * minus all costs.
 *
 * The figures cover the whole studio, so like the tax report they need the
 * complete CRM view.
 */

const { db, logActivity } = require('../database/db');
const { assertCompleteCrmView } = require('../database/crmAccess');
const { getTaxReport, listCountedInvoices, loadCosts } = require('./taxReportService');
const { listCardPhotoSales, cardSaleCurrencies } = require('./cardPhotoSales');
const { listPendingRebillSummary } = require('./expenseService');
const { depositReceivedMinor } = require('./bookingService');
const { ensureInt } = require('../utils/numericHelpers');
const { toDateOnly } = require('../utils/dateOnly');
const { getInstanceTimeZone, dateInZone } = require('../utils/galleryExpiry');
const { AppError } = require('../utils/errors');
const goalMath = require('../utils/financialGoals');

const REVENUE_SOURCES = ['services', 'prints', 'photoSales', 'rebillMarkup', 'rebilledCosts'];
const COST_SOURCES = ['incoming', 'expenses'];
const FIRST_DAY = '1900-01-01';
const LAST_DAY = '9999-12-31';

const pad = (n) => String(n).padStart(2, '0');

function emptyBucket() {
  return {
    revenue: Object.fromEntries(REVENUE_SOURCES.map((k) => [k, 0])),
    costs: Object.fromEntries(COST_SOURCES.map((k) => [k, 0])),
  };
}

/** A bucket with its totals. */
function summarise(bucket) {
  const add = (o) => Object.values(o).reduce((a, b) => a + b, 0);
  const revenueMinor = add(bucket.revenue);
  const costMinor = add(bucket.costs);
  return {
    ...bucket,
    revenueMinor,
    costMinor,
    profitMinor: revenueMinor - costMinor,
    // What the revenue goal counts.
    goalRevenueMinor: revenueMinor - bucket.revenue.rebilledCosts,
  };
}

async function defaultCurrency() {
  const profile = await db('business_profile').where({ id: 1 }).first('default_currency');
  return String(profile?.default_currency || 'CHF').toUpperCase();
}

/** Ids of print-order invoices, including every reissue of one. */
async function printInvoiceIds() {
  const orders = await db('print_sales_orders').whereNotNull('invoice_id').select('invoice_id');
  const ids = new Set(orders.map((o) => Number(o.invoice_id)));
  if (!ids.size) return ids;
  const reissues = await db('invoices').whereNotNull('replaces_invoice_id').orderBy('id', 'asc')
    .select('id', 'replaces_invoice_id');
  // A replacement is always newer than what it replaces, so one pass in id
  // order follows a chain of any length.
  for (const r of reissues) if (ids.has(Number(r.replaces_invoice_id))) ids.add(Number(r.id));
  return ids;
}

/**
 * byInvoice: the passed-on cost and the markup in an invoice's re-billed lines.
 * invoiceOf: 'incoming:<id>' / 'expense:<id>' → the invoice it is billed on.
 * Older documents can point at a line that an edit of the invoice replaced.
 * Their amount cannot be told apart then, but the invoice is still known.
 */
async function loadRebills() {
  const byInvoice = new Map();
  const invoiceOf = new Map();
  const add = (source, rows, baseOf) => {
    for (const r of rows) {
      invoiceOf.set(`${source}:${r.id}`, Number(r.invoice_id ?? r.billed_invoice_id));
      if (r.invoice_id == null) continue;
      const line = ensureInt(r.line_total_minor);
      // An edited line can be below cost: then all of it is passed-on cost.
      const cost = Math.min(line, baseOf(r));
      const entry = byInvoice.get(Number(r.invoice_id)) || { cost: 0, markup: 0 };
      entry.cost += cost;
      entry.markup += line - cost;
      byInvoice.set(Number(r.invoice_id), entry);
    }
  };
  // The base is the one the line was built from (expenseService).
  add('incoming', await db('inbound_documents as d')
    .leftJoin('invoice_line_items as l', 'l.id', 'd.billed_invoice_line_item_id')
    .whereNotNull('d.billed_invoice_id')
    .whereIn('d.disposition', ['rebill', 'durchlaufend'])
    .select('d.id', 'd.billed_invoice_id', 'l.invoice_id', 'l.line_total_minor', 'd.total_amount_minor', 'd.net_amount_minor'),
  (r) => ensureInt(r.total_amount_minor != null ? r.total_amount_minor : r.net_amount_minor));
  add('expense', await db('expenses as e')
    .leftJoin('invoice_line_items as l', 'l.id', 'e.billed_invoice_line_item_id')
    .whereNotNull('e.billed_invoice_id')
    .select('e.id', 'e.billed_invoice_id', 'l.invoice_id', 'l.line_total_minor', 'e.chf_amount_minor'),
  (r) => ensureInt(r.chf_amount_minor));
  return { byInvoice, invoiceOf };
}

/**
 * The costs of [from, to], each with the day it counts on. Costs on an invoice
 * that counts as revenue follow its issue date, which can lie in another
 * period than their own; all others keep the day the tax report uses.
 */
async function costsOfPeriod({ from, to, currency, ownDated, invoiceOf }) {
  const issued = new Map((await listCountedInvoices(currency)).map((r) => [Number(r.id), toDateOnly(r.issue_date)]));
  const issueDay = (cost) => issued.get(invoiceOf.get(`${cost.source}:${cost.id}`));
  const costs = ownDated.filter((c) => !issueDay(c)).map((cost) => ({ cost, day: cost.date }));
  const inPeriod = (day) => Boolean(day) && day >= from && day <= to;
  if (![...invoiceOf.values()].some((id) => inPeriod(issued.get(id)))) return costs;
  // A cost's own date can be any time before its invoice, so look through all
  // of them. Over all years this reads the report's costs a second time.
  const { rows } = await loadCosts({ from: FIRST_DAY, to: LAST_DAY, cur: currency });
  for (const cost of rows) {
    const day = issueDay(cost);
    if (inPeriod(day)) costs.push({ cost, day });
  }
  return costs;
}

/**
 * Everything of [from, to] in one currency, as a Map 'YYYY-MM' → bucket.
 */
async function monthlyBuckets({ from, to, currency }) {
  const report = await getTaxReport({ from, to, currency });
  // The tax report shows revenue without its costs then; a profit from half
  // the numbers would be wrong, so this page says it could not load.
  if (report.costsError) throw new AppError('The costs could not be loaded', 500, 'COSTS_UNAVAILABLE');

  const buckets = new Map();
  const bucketOf = (value) => {
    // An entry day (a timestamp) can read as the day before or after in the
    // server's zone; the query already decided that it is in the period.
    let day = typeof value === 'number' ? new Date(value).toISOString().slice(0, 10) : toDateOnly(value);
    if (!day || day < from) day = from;
    if (day > to) day = to;
    const month = day.slice(0, 7);
    if (!buckets.has(month)) buckets.set(month, emptyBucket());
    return buckets.get(month);
  };

  const [prints, rebills] = await Promise.all([printInvoiceIds(), loadRebills()]);
  for (const row of report.rows) {
    if (row.isCancelled || row.kind === 'storno') continue;
    const { revenue } = bucketOf(row.issueDate);
    if (prints.has(Number(row.id))) {
      revenue.prints += row.netMinor;
      continue;
    }
    const rebill = rebills.byInvoice.get(Number(row.id)) || { cost: 0, markup: 0 };
    revenue.rebilledCosts += rebill.cost;
    revenue.rebillMarkup += rebill.markup;
    revenue.services += row.netMinor - rebill.cost - rebill.markup;
  }
  for (const sale of await listCardPhotoSales({ from, to, currency })) {
    bucketOf(sale.day).revenue.photoSales += sale.amountMinor;
  }

  // A studio that is not VAT registered gets no input VAT back, so its costs
  // are gross. The setting starts out as "not registered", so a studio that
  // ever charged VAT is taken as registered whatever it says. Asked over all
  // invoices: the year page and the year comparison must agree on a month.
  const { summary } = report;
  const vatIsCost = summary.vatRegistrationConfigured && !summary.vatRegistered
    && !(await db('invoices').where('vat_amount_minor', '>', 0).first('id'));
  const costs = await costsOfPeriod({ from, to, currency, ownDated: report.costs.rows, invoiceOf: rebills.invoiceOf });
  for (const { cost, day } of costs) {
    const gross = vatIsCost || cost.taxTreatment === 'foreign_vat_non_reclaimable';
    bucketOf(day).costs[cost.source === 'incoming' ? 'incoming' : 'expenses'] += gross ? cost.totalMinor : cost.netMinor;
  }
  return buckets;
}

/** Deposits that came in and are not booked on an invoice yet. */
async function openDeposits(currency) {
  const rows = await db('booking_requests').whereIn('deposit_status', ['paid', 'review'])
    .select('currency', 'deposit_minor', 'deposit_received_minor', 'deposit_applied_minor');
  return rows.filter((r) => String(r.currency || '').toUpperCase() === currency)
    .reduce((sum, r) => sum + Math.max(0, depositReceivedMinor(r) - ensureInt(r.deposit_applied_minor)), 0);
}

/** Currencies with revenue, the business currency first. */
async function revenueCurrencies(base) {
  const [invoices, orders] = await Promise.all([
    db('invoices').distinct('currency'),
    cardSaleCurrencies(),
  ]);
  const codes = [...invoices, ...orders].map((r) => String(r.currency || '').toUpperCase()).filter((c) => /^[A-Z]{3}$/.test(c));
  return [base, ...[...new Set(codes)].filter((c) => c !== base).sort()];
}

/** Own expenses are kept in CHF; elsewhere the page has to say they are missing. */
async function expensesLeftOut(currency) {
  if (currency === 'CHF') return false;
  return Boolean(await db('expenses').whereNull('original_currency').whereNot('status', 'declined').first('id'));
}

function transformGoal(row) {
  if (!row) return null;
  return {
    year: Number(row.year),
    currency: row.currency,
    revenueGoalMinor: row.revenue_goal_minor == null ? null : Number(row.revenue_goal_minor),
    profitGoalMinor: row.profit_goal_minor == null ? null : Number(row.profit_goal_minor),
    holidays: goalMath.parseHolidays(row.holidays) || [],
  };
}

async function getGoal(year) {
  return transformGoal(await db('financial_goals').where({ year }).first());
}

/** Progress of one goal over the year; null when there is none. */
function progress(goalMinor, actuals, weights, currentIndex) {
  if (goalMinor == null) return null;
  const targets = goalMath.spread(goalMinor, weights);
  const actualMinor = actuals.reduce((a, b) => a + b, 0);
  return {
    goalMinor,
    targets,
    actualMinor,
    remainingMinor: Math.max(0, goalMinor - actualMinor),
    // Only the running year has a "this month".
    thisMonth: currentIndex == null ? null : {
      targetMinor: targets[currentIndex],
      actualMinor: actuals[currentIndex],
      missingMinor: goalMath.missingThisMonth(targets, actuals, currentIndex),
      catchUpMinor: goalMath.catchUpTarget(goalMinor, actuals, weights, currentIndex),
    },
  };
}

/** Today in the instance's zone, 'YYYY-MM-DD'. */
async function today(now = new Date()) {
  return dateInZone(now, await getInstanceTimeZone());
}

/** One year by month, with the year before beside it. */
async function getYear({ year, currency, now } = {}) {
  assertCompleteCrmView();
  const day = await today(now);
  const base = await defaultCurrency();
  const cur = String(currency || base).toUpperCase();
  const y = Number(year) || Number(day.slice(0, 4));

  const buckets = await monthlyBuckets({ from: `${y - 1}-01-01`, to: `${y}-12-31`, currency: cur });
  const list = (yr) => Array.from({ length: 12 }, (_, i) =>
    summarise(buckets.get(`${yr}-${pad(i + 1)}`) || emptyBucket()));
  const months = list(y);
  const previous = list(y - 1);

  const goal = await getGoal(y);
  const holidays = goal ? goal.holidays : [];
  const weights = goalMath.monthWeights(y, holidays);
  const currentIndex = day.startsWith(`${y}-`) ? Number(day.slice(5, 7)) - 1 : null;
  // A goal is an amount in one currency; it says nothing about another.
  const applies = goal && goal.currency === cur;

  const [currencies, depositsMinor, pending, chfExpensesLeftOut] = await Promise.all([
    revenueCurrencies(base), openDeposits(cur), listPendingRebillSummary({ currency: cur }), expensesLeftOut(cur),
  ]);

  return {
    year: y,
    currency: cur,
    defaultCurrency: base,
    currencies,
    currentMonth: currentIndex == null ? null : currentIndex + 1,
    months: months.map((m, i) => ({
      month: i + 1,
      ...m,
      previousRevenueMinor: previous[i].revenueMinor,
      previousProfitMinor: previous[i].profitMinor,
      holidayDays: goalMath.holidayDays(y, i + 1, holidays),
      weight: weights[i],
    })),
    goal,
    revenueProgress: applies ? progress(goal.revenueGoalMinor, months.map((m) => m.goalRevenueMinor), weights, currentIndex) : null,
    profitProgress: applies ? progress(goal.profitGoalMinor, months.map((m) => m.profitMinor), weights, currentIndex) : null,
    openDepositsMinor: depositsMinor,
    pendingRebillMinor: pending.reduce((sum, p) => sum + p.openAmountMinor, 0),
    chfExpensesLeftOut,
  };
}

/** Every year with any figure, oldest first, with its goals. */
async function getYears({ currency, now } = {}) {
  assertCompleteCrmView();
  const day = await today(now);
  const base = await defaultCurrency();
  const cur = String(currency || base).toUpperCase();
  const buckets = await monthlyBuckets({ from: FIRST_DAY, to: `${day.slice(0, 4)}-12-31`, currency: cur });
  const byYear = new Map();
  for (const [month, bucket] of buckets) {
    const y = Number(month.slice(0, 4));
    const sum = byYear.get(y) || emptyBucket();
    for (const k of REVENUE_SOURCES) sum.revenue[k] += bucket.revenue[k];
    for (const k of COST_SOURCES) sum.costs[k] += bucket.costs[k];
    byYear.set(y, sum);
  }
  const goals = new Map((await db('financial_goals').where({ currency: cur })).map((r) => [Number(r.year), transformGoal(r)]));
  return {
    currency: cur,
    chfExpensesLeftOut: await expensesLeftOut(cur),
    years: [...byYear.keys()].sort((a, b) => a - b).map((y) => ({
      year: y,
      ...summarise(byYear.get(y)),
      revenueGoalMinor: goals.get(y)?.revenueGoalMinor ?? null,
      profitGoalMinor: goals.get(y)?.profitGoalMinor ?? null,
    })),
  };
}

/** Save the goals and holidays of a year, in the business currency. */
async function saveGoal(year, { revenueGoalMinor, profitGoalMinor, holidays }, admin) {
  assertCompleteCrmView();
  const list = goalMath.parseHolidays(holidays ?? []);
  if (!list) throw new AppError('A holiday needs a first and a last day, in that order', 400, 'INVALID_HOLIDAYS');
  if (list.some((h) => h.to < `${year}-01-01` || h.from > `${year}-12-31`)) {
    throw new AppError(`Every holiday must fall in ${year}`, 400, 'HOLIDAY_OUTSIDE_YEAR');
  }
  if (goalMath.monthWeights(year, list).every((w) => w === 0)) {
    throw new AppError('The holidays leave no working day in this year', 400, 'NO_WORKING_DAYS');
  }
  const values = {
    currency: await defaultCurrency(),
    revenue_goal_minor: revenueGoalMinor ?? null,
    profit_goal_minor: profitGoalMinor ?? null,
    holidays: JSON.stringify(list),
    updated_at: new Date().toISOString(),
  };
  await db('financial_goals').insert({ year, ...values, created_at: values.updated_at })
    .onConflict('year').merge(values);
  await logActivity('financial_goal_updated', { year }, null, { type: 'admin', id: admin.id, name: admin.username });
  return getGoal(year);
}

module.exports = {
  getYear, getYears, getGoal, saveGoal, today, REVENUE_SOURCES, COST_SOURCES,
};
