'use strict';

// Child process for calendarDays.test.js. node-pg turns a `date` into a Date
// at local midnight of the process that reads it, and a jest worker cannot
// change its own time zone (process.env there is a copy), so each zone runs
// here with TZ set by the parent. Writes what the API and the stored rows say
// about one fixed set of rows to the file named on the command line.
//
//   TZ=Europe/Berlin node calendarDaysProbe.js out.json          (SQLite)
//   TZ=Europe/Berlin PROBE_PG_URL=postgres://… node calendarDaysProbe.js out.json

const crypto = require('crypto');
const fs = require('fs');
const knex = require('knex');

const outFile = process.argv[2];
const PG_URL = process.env.PROBE_PG_URL;
// A database of its own: dropping a fully migrated schema takes a lock per
// table, and a few at once run the server out of them.
const database = `calendar_days_${crypto.randomBytes(5).toString('hex')}`;
process.env.NODE_ENV = 'test';
process.env.JWT_SECRET = 'calendar-days-secret';
process.env.PDF_RENDER_ISOLATION = 'off';
process.env.BACKUP_MANIFEST_KEY = '91'.repeat(32);
process.env.DATABASE_CLIENT = PG_URL ? 'pg' : 'sqlite3';

if (PG_URL) {
  const url = new URL(PG_URL);
  Object.assign(process.env, {
    DB_HOST: url.hostname, DB_PORT: url.port || '5432', DB_NAME: database,
    DB_USER: decodeURIComponent(url.username), DB_PASSWORD: decodeURIComponent(url.password),
  });
}

const request = require('supertest');
const express = require('express');
const {
  bootCrmDb, seedMinimal, assignAdminRole, mintAdminToken, setFeatureFlags,
} = require('./crmDb');

const EVENT_DAY = '2026-06-13';
const DAY_MS = 24 * 60 * 60 * 1000;

async function main() {
  const owner = PG_URL ? knex({ client: 'pg', connection: PG_URL }) : null;
  if (owner) await owner.raw('CREATE DATABASE ??', [database]);
  let cleanup = async () => {};
  try {
    const booted = await bootCrmDb();
    const { db } = booted;
    cleanup = booted.cleanup;
    const { adminId, customerId } = await seedMinimal(db);
    await assignAdminRole(db, adminId, 'super_admin');
    await setFeatureFlags(db, {
      calendar: true, quotes: true, contracts: true, bills: true, hoursLogging: true, projects: true,
    });
    await db('customer_accounts').where({ id: customerId }).update({ hourly_rate_minor: 10000 });
    const insert = async (table, row) => {
      const rows = await db(table).insert(row).returning('id');
      return Number(rows[0]?.id ?? rows[0]);
    };
    // The stored day as text, so the driver's own parsing plays no part.
    const stored = async (table, id, columns) => {
      const as = PG_URL ? '??::text as ??' : '?? as ??';
      return db(table).where({ id }).first(columns.map((c) => db.raw(as, [c, c])));
    };

    const projectId = await insert('projects', { name: 'Mock project', customer_account_id: customerId, created_by: adminId });
    const event = (slug, more) => insert('events', {
      slug, event_type: 'wedding', event_name: slug, event_date: EVENT_DAY,
      host_email: 'host@example.com', admin_email: 'admin@example.com', password_hash: 'x',
      share_token: `st-${slug}`, share_link: `/gallery/${slug}/st-${slug}`, created_by: adminId,
      expires_at: '2036-01-01T00:00:00.000Z', is_active: true, is_archived: false, is_draft: false, ...more,
    });
    const eventId = await event('live', { project_id: projectId });
    const archiveId = await event('archived', { is_active: false, is_archived: true, archived_at: '2026-07-01T10:00:00.000Z' });
    await db('event_customer_assignments').insert({ event_id: eventId, customer_account_id: customerId });
    await insert('quotes', {
      quote_number: 'Q-1', customer_account_id: customerId, status: 'sent', issue_date: '2026-05-01',
      event_date: '2026-06-14', event_name: 'Quoted', created_by_admin_id: adminId,
    });
    const contractId = await insert('contracts', {
      contract_number: 'C-1', customer_account_id: customerId, status: 'signed_by_customer', title: 'Mock',
      issue_date: '2026-05-02', valid_until: '2026-05-30', event_date: '2026-06-15', event_name: 'Contracted',
      created_by_admin_id: adminId,
    });
    await insert('customer_hour_entries', {
      customer_account_id: customerId, project_id: projectId, entry_date: '2026-06-16',
      start_time: '09:00', end_time: '11:00', duration_minutes: 120, status: 'unbilled',
    });
    const inboundId = await insert('inbound_documents', {
      source: 'upload', supplier_name: 'Mock supplier', invoice_date: '2026-06-17', due_date: '2026-07-17',
      total_amount_minor: 1000, currency: 'CHF', status: 'categorized', disposition: 'rebill',
      customer_account_id: customerId, created_by_admin_id: adminId,
    });
    await insert('expenses', {
      kind: 'amount', expense_date: '2026-06-18', description: 'Mock expense', disposition: 'eigener_aufwand',
      original_currency: 'CHF', original_amount_minor: 500, chf_amount_minor: 500, status: 'categorized',
      created_by_admin_id: adminId,
    });
    const invoice = (number, more) => insert('invoices', {
      invoice_number: number, customer_account_id: customerId, status: 'sent', currency: 'CHF', language: 'de',
      issue_date: '2026-06-19', due_date: '2026-07-19', net_amount_minor: 1000, total_amount_minor: 1000,
      created_by_admin_id: adminId, ...more,
    });
    await invoice('I-SENT', {});

    // Yesterday noon UTC, one view: it belongs in yesterday's bar.
    const viewDay = new Date(Date.now() - DAY_MS).toISOString().slice(0, 10);
    await db('access_logs').insert({ event_id: eventId, action: 'view', ip_address: '10.0.0.1', timestamp: `${viewDay} 12:00:00${PG_URL ? '+00' : ''}` });

    const app = express();
    app.use(express.json());
    app.use('/calendar', require('../../../src/routes/adminCalendar'));
    app.use('/dashboard', require('../../../src/routes/adminDashboard'));
    app.use('/events', require('../../../src/routes/adminEvents'));
    app.use('/archives', require('../../../src/routes/adminArchives'));
    app.use('/customers', require('../../../src/routes/adminCustomers'));
    app.use('/projects', require('../../../src/routes/adminProjects'));
    app.use('/v1', require('../../../src/routes/v1/events'));
    const token = mintAdminToken(adminId);
    const get = async (url, bearer = token) => {
      const res = await request(app).get(url).set('Authorization', `Bearer ${bearer}`);
      if (res.status !== 200) throw new Error(`GET ${url}: ${res.status} ${res.text}`);
      return res.body.data || res.body;
    };

    const out = { zone: process.env.TZ, engine: db.client.config.client };
    out.calendar = Object.fromEntries((await get('/calendar/items?from=2026-06-01&to=2026-06-30'))
      .items.map((i) => [i.kind, i.eventDate || i.entryDate]));
    const bars = (await get('/dashboard/analytics?days=7')).chartData.filter((d) => d.views || d.uniqueVisitors);
    out.chart = bars.map((d) => Math.round((Date.parse(d.date) - Date.parse(viewDay)) / DAY_MS));
    out.eventList = (await get('/events')).events.map((e) => e.event_date);
    out.event = (await get(`/events/${eventId}`)).event_date;
    // The same day written as a Date, as some writers do. SQLite keeps it as
    // epoch milliseconds; pg stores the writer's local day, so text there.
    await db('events').where({ id: archiveId }).update({ event_date: PG_URL ? '2026-06-12' : new Date('2026-06-12') });
    if (!PG_URL && typeof (await db('events').where({ id: archiveId }).first()).event_date !== 'number') {
      throw new Error('SQLite did not store the Date as a number');
    }
    out.boundDate = (await get(`/events/${archiveId}`)).event_date;
    await db('events').where({ id: archiveId }).update({ event_date: EVENT_DAY });
    out.archiveList = (await get('/archives')).archives.map((a) => a.eventDate);
    out.archive = (await get(`/archives/${archiveId}`)).eventDate;
    out.customerEvents = (await get(`/customers/${customerId}`)).customer.events.map((e) => e.eventDate);
    out.hourEntries = (await get(`/customers/${customerId}/hour-entries`)).entries.map((e) => e.entryDate);
    const overview = await get(`/projects/${projectId}/overview`);
    out.overview = {
      events: overview.events.map((e) => e.event_date),
      hours: overview.hours.entries.map((h) => h.entry_date),
    };

    const apiToken = `pp_live_${crypto.randomBytes(24).toString('base64url')}`;
    await db('api_tokens').insert({
      name: 'probe', hashed_token: crypto.createHash('sha256').update(apiToken).digest('hex'),
      scopes: 'read', created_by: adminId,
    });
    out.v1List = (await get('/v1/events', apiToken)).events.map((e) => e.event_date);
    out.v1 = (await get(`/v1/events/${eventId}`, apiToken)).event_date;

    require('../../../src/database/crmAccess').enterTrustedCrmFixtureContext();
    const expenses = require('../../../src/services/expenseService');
    const inbound = await expenses.getInbound(inboundId);
    out.inbound = [inbound.invoiceDate, inbound.dueDate];
    out.rebills = (await expenses.listCustomerRebills(customerId)).map((r) => r.date);
    const report = await require('../../../src/services/taxReportService')
      .getTaxReport({ from: '2026-06-01', to: '2026-06-30', currency: 'CHF' });
    out.taxReport = report.ledger.map((r) => [r.type, r.date]);
    const view = await require('../../../src/services/contract/publicView').buildPublicView(contractId);
    out.contractView = [view.issueDate, view.validUntil];

    // Billed hours: the day is baked into the invoice line's text.
    const { invoiceId: hoursInvoice } = await require('../../../src/services/customerHoursService')
      .billUnbilledEntries(customerId, adminId);
    out.hoursLine = (await db('invoice_line_items').where({ invoice_id: hoursInvoice }).first()).description;

    // First send of a scheduled invoice whose due date the system had set:
    // it slides with the issue date. One an admin set by hand stays.
    const invoices = require('../../../src/services/invoiceService');
    const sendDue = async (number, dueDate, scheduledSendAt) => {
      const id = await invoice(number, {
        status: 'scheduled', issue_date: '2026-03-01', due_date: dueDate, scheduled_send_at: scheduledSendAt,
        payment_term_snapshot: JSON.stringify({ net_days: 30 }),
      });
      await db('invoice_line_items').insert({
        invoice_id: id, position: 1, quantity: 1, description: 'Mock', unit_price_minor: 1000, line_total_minor: 1000,
      });
      await invoices.sendInvoice(id, adminId);
      const row = await stored('invoices', id, ['issue_date', 'due_date']);
      return row.due_date === dueDate ? 'kept' : Math.round((Date.parse(row.due_date) - Date.parse(row.issue_date)) / DAY_MS);
    };
    out.sent = {
      auto: await sendDue('I-AUTO', '2026-04-04', '2026-03-05T09:00:00.000Z'),
      autoNoSchedule: await sendDue('I-AUTO-2', '2026-03-31', null),
      manual: await sendDue('I-MANUAL', '2026-04-20', '2026-03-05T09:00:00.000Z'),
      // One day off the formula is a hand-set date too.
      manualNextDay: await sendDue('I-MANUAL-2', '2026-04-05', '2026-03-05T09:00:00.000Z'),
    };

    // Instalments counted from the event day.
    const deal = '11111111-2222-4333-8444-555555555555';
    const slices = [];
    for (const index of [0, 1]) {
      slices.push(await invoice(`I-PLAN-${index}`, {
        status: 'scheduled', deal_uuid: deal, installment_index: index, installment_total: 2,
        event_date: '2036-06-13', issue_date: '2036-01-01', due_date: '2036-01-31',
      }));
    }
    await db.transaction((trx) => invoices.updateInstallmentPlan({
      trx, dealUuid: deal, adminId,
      installments: [
        { percent: 50, trigger: 'before_event', offset_days: -10, label: 'A' },
        { percent: 50, trigger: 'after_event', offset_days: 5, label: 'B' },
      ],
    }));
    out.plan = [];
    for (const id of slices) out.plan.push(Object.values(await stored('invoices', id, ['issue_date', 'due_date', 'event_date'])));
    // A customer billed monthly on the 1st: an event on 1 August is billed on
    // 1 September, not on the 31st and not on 1 August.
    await db('customer_accounts').where({ id: customerId }).update({ billing_cadence: 'monthly', billing_cycle_day: 1 });
    const monthlyDeal = '11111111-2222-4333-8444-666666666666';
    const monthly = [];
    for (const index of [0, 1]) {
      monthly.push(await invoice(`I-MONTHLY-${index}`, {
        status: 'scheduled', deal_uuid: monthlyDeal, installment_index: index, installment_total: 2,
        event_date: '2036-08-01', issue_date: '2036-01-01', due_date: '2036-01-31',
      }));
    }
    await db.transaction((trx) => invoices.updateInstallmentPlan({
      trx, dealUuid: monthlyDeal, adminId,
      installments: [
        { percent: 50, trigger: 'after_event', offset_days: 0, label: 'A' },
        { percent: 50, trigger: 'after_event', offset_days: 31, label: 'B' },
      ],
    }));
    out.monthlyPlan = [];
    for (const id of monthly) out.monthlyPlan.push((await stored('invoices', id, ['issue_date'])).issue_date);
    out.planOffsets = (await require('../../../src/services/dealsService').getDealDocuments(deal))
      .invoices.sort((a, b) => a.id - b.id).map((i) => i.installmentOffsetDays);

    fs.writeFileSync(outFile, JSON.stringify(out));
  } finally {
    await cleanup();
    if (owner) {
      await owner.raw('DROP DATABASE IF EXISTS ??', [database]);
      await owner.destroy();
    }
  }
}

main().then(() => process.exit(0), (err) => {
  process.stderr.write(`${err.stack || err}\n`);
  process.exit(1);
});
