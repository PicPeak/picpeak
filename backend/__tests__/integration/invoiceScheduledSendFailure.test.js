'use strict';

/**
 * Scheduled invoice send failure persistence, fair scheduling, and clearing
 * semantics (issue #2446, migration 399).
 */
const request = require('supertest');
const {
  bootCrmDb, seedMinimal, assignAdminRole, mintAdminToken, buildRouteApp,
} = require('./helpers/crmDb');

describe('Scheduled invoice send failure marker and batch starvation (#2446)', () => {
  let db;
  let cleanup;
  let adminId;
  let adminToken;
  let invoicesApp;
  let invoiceService;
  let scheduler;
  let healthyCustomerId;
  let blockedCustomerId;

  const dueIso = (minutesAgo) => new Date(Date.now() - minutesAgo * 60000).toISOString();

  async function createScheduledInvoice(customerAccountId, minutesAgo = 60) {
    const { invoiceIds } = await invoiceService.createInvoice({
      customerAccountId,
      currency: 'CHF',
      vatRate: 0,
      scheduledSendAt: dueIso(minutesAgo),
      lineItems: [
        { position: 1, quantity: 1, description: 'Session', unit_price_minor: 10000, discount_percent: 0 },
      ],
    }, adminId);
    return invoiceIds[0];
  }

  beforeAll(async () => {
    ({ db, cleanup } = await bootCrmDb());
    if (db.client.config.client !== 'pg') {
      const proto = db.client.constructor.prototype;
      const { prepBindings } = proto;
      proto.prepBindings = function bindDates(bindings) {
        const prepared = prepBindings.call(this, bindings);
        if (!Array.isArray(prepared)) return prepared;
        return prepared.map((v) => (Object.prototype.toString.call(v) === '[object Date]' ? v.getTime() : v));
      };
    }

    ({ adminId } = await seedMinimal(db));
    await assignAdminRole(db, adminId, 'super_admin');
    require('../../src/middleware/permissions').clearPermissionCache();
    adminToken = mintAdminToken(adminId);

    await db('feature_flags').insert({ key: 'bills', value: 1 }).onConflict('key').merge({ value: 1 });

    const [healthy] = await db('customer_accounts').insert({
      email: 'healthy-client@example.test',
      display_name: 'Healthy Client',
      first_name: 'Healthy',
      last_name: 'Client',
      is_active: true,
      feature_bills: true,
      created_at: new Date(),
      updated_at: new Date(),
    }).returning('id');
    healthyCustomerId = typeof healthy === 'object' ? healthy.id : healthy;

    const [blocked] = await db('customer_accounts').insert({
      email: 'blocked-client@example.test',
      display_name: 'Blocked Client',
      first_name: 'Blocked',
      last_name: 'Client',
      is_active: true,
      feature_bills: true,
      created_at: new Date(),
      updated_at: new Date(),
    }).returning('id');
    blockedCustomerId = typeof blocked === 'object' ? blocked.id : blocked;

    invoicesApp = buildRouteApp('/api/admin/invoices', require('../../src/routes/adminInvoices'));
    invoiceService = require('../../src/services/invoiceService');
    scheduler = require('../../src/services/invoice/scheduler');
  }, 120000);

  afterAll(async () => {
    if (cleanup) await cleanup();
  });

  afterEach(async () => {
    await db('customer_accounts').where({ id: blockedCustomerId }).update({ is_active: true, feature_bills: true });
    await db('invoices').where({ status: 'scheduled' }).update({ status: 'cancelled', last_send_error: null, last_send_failed_at: null });
  });

  test('persists failure marker on scheduler error, exposes it via list/detail APIs, and clears it on edit/send/cancel', async () => {
    const id = await createScheduledInvoice(blockedCustomerId, 60);
    // Deactivate customer after invoice creation so scheduled send fails cleanly.
    await db('customer_accounts').where({ id: blockedCustomerId }).update({ is_active: false });

    await scheduler.runScheduledTasks();

    const row = await db('invoices').where({ id }).first();
    expect(row.status).toBe('scheduled');
    expect(row.last_send_error).toContain('Customer is deactivated');
    expect(row.last_send_failed_at).toBeTruthy();

    // Surfaced by GET /api/admin/invoices and GET /api/admin/invoices/:id.
    const listRes = await request(invoicesApp)
      .get('/api/admin/invoices?status=scheduled')
      .set('Authorization', `Bearer ${adminToken}`);
    expect(listRes.status).toBe(200);
    const listed = listRes.body.invoices.find((inv) => inv.id === id);
    expect(listed.lastSendError).toContain('Customer is deactivated');
    expect(listed.lastSendFailedAt).toBeTruthy();

    const detailRes = await request(invoicesApp)
      .get(`/api/admin/invoices/${id}`)
      .set('Authorization', `Bearer ${adminToken}`);
    expect(detailRes.status).toBe(200);
    expect(detailRes.body.invoice.lastSendError).toContain('Customer is deactivated');
    expect(detailRes.body.invoice.lastSendFailedAt).toBeTruthy();

    // Editing the invoice clears the failure marker.
    const editRes = await request(invoicesApp)
      .put(`/api/admin/invoices/${id}`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ eventName: 'Updated event' });
    expect(editRes.status).toBe(200);
    expect(editRes.body.invoice.lastSendError).toBeNull();
    expect(editRes.body.invoice.lastSendFailedAt).toBeNull();

    // Re-trigger failure, then re-activate customer and verify successful send clears it.
    await scheduler.runScheduledTasks();
    expect((await db('invoices').where({ id }).first()).last_send_error).toContain('Customer is deactivated');

    await db('customer_accounts').where({ id: blockedCustomerId }).update({ is_active: true });
    await scheduler.runScheduledTasks();
    const sentRow = await db('invoices').where({ id }).first();
    expect(sentRow.status).toBe('sent');
    expect(sentRow.last_send_error).toBeNull();
    expect(sentRow.last_send_failed_at).toBeNull();

    // Cancelling a failed unissued invoice also clears its marker.
    const cancelId = await createScheduledInvoice(blockedCustomerId, 60);
    await db('customer_accounts').where({ id: blockedCustomerId }).update({ is_active: false });
    await scheduler.runScheduledTasks();
    expect((await db('invoices').where({ id: cancelId }).first()).last_send_error).toBeTruthy();

    await invoiceService.cancelInvoice(cancelId, adminId);
    const cancelledRow = await db('invoices').where({ id: cancelId }).first();
    expect(cancelledRow.status).toBe('cancelled');
    expect(cancelledRow.last_send_error).toBeNull();
    expect(cancelledRow.last_send_failed_at).toBeNull();
  });

  test('20 persistently failing invoices do not starve newly due invoices or older-failed rows', async () => {
    const failingIds = [];
    for (let i = 0; i < 20; i += 1) {
      failingIds.push(await createScheduledInvoice(blockedCustomerId, 180 - i));
    }
    const healthyId = await createScheduledInvoice(healthyCustomerId, 10);

    // Block the 20 older invoices so they fail on tick 1.
    await db('customer_accounts').where({ id: blockedCustomerId }).update({ is_active: false });

    // Tick 1: the 20 older failing invoices are attempted and marked failed.
    await scheduler.runScheduledTasks();
    const failedRows = await db('invoices').whereIn('id', failingIds).select('id', 'status', 'last_send_error', 'last_send_failed_at');
    expect(failedRows.every((r) => r.status === 'scheduled' && r.last_send_error && r.last_send_failed_at)).toBe(true);

    // Tick 2: the never-failed healthy invoice jumps ahead of all 20 failing
    // rows even though its scheduled_send_at is newer.
    await scheduler.runScheduledTasks();
    const healthyRow = await db('invoices').where({ id: healthyId }).first();
    expect(healthyRow.status).toBe('sent');
    expect(healthyRow.last_send_error).toBeNull();

    // Also verify least-recently-failed ordering: stamp one new invoice with an
    // earlier last_send_failed_at than the 20 blocked ones and verify it gets
    // picked up ahead of them on the next tick.
    const recoveredId = await createScheduledInvoice(healthyCustomerId, 5);
    await db('invoices').where({ id: recoveredId }).update({
      last_send_error: 'Temporary failure',
      last_send_failed_at: dueIso(120),
    });
    await scheduler.runScheduledTasks();
    const recoveredRow = await db('invoices').where({ id: recoveredId }).first();
    expect(recoveredRow.status).toBe('sent');
    expect(recoveredRow.last_send_error).toBeNull();
    expect(recoveredRow.last_send_failed_at).toBeNull();
  });

  test('repeated identical failures do not add duplicate accounting_change_history rows while advancing last_send_failed_at', async () => {
    const id = await createScheduledInvoice(blockedCustomerId, 60);
    await db('customer_accounts').where({ id: blockedCustomerId }).update({ is_active: false });

    await scheduler.runScheduledTasks();
    const afterFirst = await db('invoices').where({ id }).first('last_send_error', 'last_send_failed_at');
    const historyCount1 = Number((await db('accounting_change_history')
      .where({ document_type: 'invoice', document_id: id, source: 'invoice.scheduledSendFailed' })
      .count('* as n').first()).n);
    expect(historyCount1).toBe(1);

    // Ensure clock ticks at least 2ms so last_send_failed_at advances.
    await new Promise((r) => setTimeout(r, 5));
    await scheduler.runScheduledTasks();
    const afterSecond = await db('invoices').where({ id }).first('last_send_error', 'last_send_failed_at');
    const historyCount2 = Number((await db('accounting_change_history')
      .where({ document_type: 'invoice', document_id: id, source: 'invoice.scheduledSendFailed' })
      .count('* as n').first()).n);

    expect(afterSecond.last_send_error).toBe(afterFirst.last_send_error);
    expect(afterSecond.last_send_failed_at > afterFirst.last_send_failed_at).toBe(true);
    expect(historyCount2).toBe(1);
  });

  test('formatScheduledSendError keeps AppError messages and hides non-operational hostnames', () => {
    const { AppError } = require('../../src/utils/errors');
    const { formatScheduledSendError } = scheduler._internal;

    expect(formatScheduledSendError(new AppError('Customer is deactivated', 409)))
      .toBe('Customer is deactivated');
    expect(formatScheduledSendError(new Error('connect ECONNREFUSED smtp.internal.lan:587')))
      .not.toContain('smtp.internal.lan');
    expect(formatScheduledSendError(new Error('connect ECONNREFUSED smtp.internal.lan:587')))
      .toBe('Scheduled send failed due to a server error. Check server logs for details.');
  });
});
