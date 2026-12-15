/**
 * A line that re-bills an incoming invoice (re-bill or pass-through) names
 * that supplier document on the invoice detail, so the admin can get from the
 * line to the proof. Saving an unissued invoice re-inserts its lines with new
 * ids; the document (and a re-billed expense) must follow its line, or the
 * link is lost after the first edit. A line the save removes bills nothing
 * any more: its document goes back to the pending pool (and a re-billed
 * expense back to open), or the cost would stay marked billed and never be
 * charged; a monthly customer's released item goes back onto their running
 * draft with "Bill these". A save from an editor that missed a save in
 * between is refused while re-billed costs sit on the lines. The line tag is
 * behind the incoming-invoices flag; keeping the links true is not.
 */

const request = require('supertest');
const {
  bootCrmDb, seedMinimal, assignAdminRole, mintAdminToken, buildRouteApp,
} = require('./helpers/crmDb');

jest.setTimeout(120000);

let db;
let cleanup;
let tmpDir;
let customerId;
let token;
let adminId;
let invoiceApp;

const prevCwd = process.cwd();
const id = (rows) => (typeof rows[0] === 'object' ? rows[0].id : rows[0]);

async function setFlag(key, value) {
  const updated = await db('feature_flags').where({ key }).update({ value });
  if (!updated) await db('feature_flags').insert({ key, value });
  require('../../src/middleware/requireFeatureFlag').invalidateFeatureFlagCache();
}

beforeAll(async () => {
  ({ db, cleanup, tmpDir } = await bootCrmDb());
  process.chdir(tmpDir);
  ({ adminId, customerId } = await seedMinimal(db));
  await assignAdminRole(db, adminId, 'super_admin');
  token = mintAdminToken(adminId);
  await setFlag('bills', true);
  await setFlag('incomingInvoices', true);
  invoiceApp = buildRouteApp('/api/admin/invoices', require('../../src/routes/adminInvoices'));
}, 120000);

afterAll(async () => {
  process.chdir(prevCwd);
  if (cleanup) await cleanup();
});

const as = (req) => req.set('Authorization', `Bearer ${token}`);

// An unissued invoice with a normal line and a pass-through line, and the
// supplier document + an expense stamped onto their lines, as the re-bill
// paths do.
async function invoiceWithPassthrough() {
  const created = await as(request(invoiceApp).post('/api/admin/invoices')).send({
    customerAccountId: customerId, currency: 'CHF', vatRate: 0,
    lineItems: [
      { position: 1, quantity: 1, description: 'Shooting', unitPriceMinor: 100000, discountPercent: 0 },
      { position: 2, quantity: 1, description: 'Druckerei AG (Durchlaufende Position)', unitPriceMinor: 5000, discountPercent: 0 },
    ],
  });
  expect(created.status).toBe(201);
  const invoiceId = created.body.invoice.id;
  const lines = await db('invoice_line_items').where({ invoice_id: invoiceId }).orderBy('position');
  const docId = id(await db('inbound_documents').insert({
    source: 'upload', status: 'categorized', parse_status: 'parsed', parse_method: 'none',
    supplier_name: 'Druckerei AG', invoice_number: 'D-77', currency: 'CHF', total_amount_minor: 5000,
    invoice_date: '2026-12-01', disposition: 'durchlaufend', customer_account_id: customerId,
    billed_invoice_id: invoiceId, billed_invoice_line_item_id: lines[1].id,
    created_at: new Date().toISOString(), updated_at: new Date().toISOString(),
  }).returning('id'));
  return { invoiceId, lines, docId };
}

test('the pass-through line names its incoming invoice', async () => {
  const { invoiceId, docId } = await invoiceWithPassthrough();
  const res = await as(request(invoiceApp).get(`/api/admin/invoices/${invoiceId}`));
  expect(res.status).toBe(200);
  const [plain, passthrough] = res.body.lineItems;
  expect(plain.sourceIncomingInvoice).toBeNull();
  expect(passthrough.sourceIncomingInvoice).toEqual({
    id: docId, supplierName: 'Druckerei AG', supplierInvoiceNumber: 'D-77', mode: 'passthrough', openable: true,
  });
});

test('editing the invoice keeps the line linked to its incoming invoice', async () => {
  const { invoiceId, lines, docId } = await invoiceWithPassthrough();
  // Reordered and re-priced, the way the editor sends it back: each kept line
  // carries its old id.
  const saved = await as(request(invoiceApp).put(`/api/admin/invoices/${invoiceId}`)).send({
    customerAccountId: customerId,
    lineItems: [
      { id: lines[1].id, position: 1, quantity: 1, description: 'Druckerei AG (Durchlaufende Position)', unitPriceMinor: 5000, discountPercent: 0 },
      { id: lines[0].id, position: 2, quantity: 1, description: 'Shooting', unitPriceMinor: 120000, discountPercent: 0 },
    ],
  });
  expect(saved.status).toBe(200);

  const newLines = await db('invoice_line_items').where({ invoice_id: invoiceId }).orderBy('position');
  const doc = await db('inbound_documents').where({ id: docId }).first();
  expect(Number(doc.billed_invoice_line_item_id)).toBe(Number(newLines[0].id));
  expect(saved.body.lineItems[0].sourceIncomingInvoice.id).toBe(docId);
  expect(saved.body.lineItems[1].sourceIncomingInvoice).toBeNull();
});

test('a new line inserted in front keeps the pass-through link on its line', async () => {
  const { invoiceId, lines, docId } = await invoiceWithPassthrough();
  const saved = await as(request(invoiceApp).put(`/api/admin/invoices/${invoiceId}`)).send({
    customerAccountId: customerId,
    loadedLineIds: [lines[0].id, lines[1].id],
    lineItems: [
      { position: 1, quantity: 1, description: 'Travel', unitPriceMinor: 8000, discountPercent: 0 },
      { id: lines[0].id, position: 2, quantity: 1, description: 'Shooting', unitPriceMinor: 100000, discountPercent: 0 },
      { id: lines[1].id, position: 3, quantity: 1, description: 'Druckerei AG (Durchlaufende Position)', unitPriceMinor: 5000, discountPercent: 0 },
    ],
  });
  expect(saved.status).toBe(200);
  const newLines = await db('invoice_line_items').where({ invoice_id: invoiceId }).orderBy('position');
  const doc = await db('inbound_documents').where({ id: docId }).first();
  expect(Number(doc.billed_invoice_line_item_id)).toBe(Number(newLines[2].id));
  expect(saved.body.lineItems.map((li) => (li.sourceIncomingInvoice ? li.sourceIncomingInvoice.id : null))).toEqual([null, null, docId]);
});

test('a re-billed sub-item keeps its link through a save', async () => {
  const { invoiceId, lines, docId } = await invoiceWithPassthrough();
  // The pass-through line becomes a sub-item of the shooting line.
  const saved = await as(request(invoiceApp).put(`/api/admin/invoices/${invoiceId}`)).send({
    customerAccountId: customerId,
    loadedLineIds: [lines[0].id, lines[1].id],
    lineItems: [
      { id: lines[0].id, position: 1, quantity: 1, description: 'Shooting', unitPriceMinor: 100000, discountPercent: 0 },
      { id: lines[1].id, position: 2, parentPosition: 1, quantity: 1, description: 'Druckerei AG (Durchlaufende Position)', unitPriceMinor: 5000, discountPercent: 0 },
    ],
  });
  expect(saved.status).toBe(200);
  const sub = await db('invoice_line_items').where({ invoice_id: invoiceId }).whereNotNull('parent_line_item_id').first();
  expect(sub).toBeTruthy();
  const doc = await db('inbound_documents').where({ id: docId }).first();
  expect(Number(doc.billed_invoice_line_item_id)).toBe(Number(sub.id));
});

test('an id from another invoice is refused and moves nothing', async () => {
  const first = await invoiceWithPassthrough();
  const second = await invoiceWithPassthrough();
  const saved = await as(request(invoiceApp).put(`/api/admin/invoices/${second.invoiceId}`)).send({
    customerAccountId: customerId,
    lineItems: [{ id: first.lines[1].id, position: 1, quantity: 1, description: 'Other', unitPriceMinor: 100, discountPercent: 0 }],
  });
  expect(saved.status).toBe(409);
  expect(saved.body.code).toBe('INVOICE_LINES_CHANGED');
  const doc = await db('inbound_documents').where({ id: first.docId }).first();
  expect(Number(doc.billed_invoice_line_item_id)).toBe(Number(first.lines[1].id));
  // Refused as a whole: the second invoice keeps its lines and its item.
  expect(await db('invoice_line_items').where({ invoice_id: second.invoiceId })).toHaveLength(2);
  const own = await db('inbound_documents').where({ id: second.docId }).first();
  expect(Number(own.billed_invoice_line_item_id)).toBe(Number(second.lines[1].id));
});

test('a second save from a stale editor is refused', async () => {
  const { invoiceId, lines, docId } = await invoiceWithPassthrough();
  const body = {
    customerAccountId: customerId,
    lineItems: [
      { id: lines[0].id, position: 1, quantity: 1, description: 'Shooting', unitPriceMinor: 100000, discountPercent: 0 },
      { id: lines[1].id, position: 2, quantity: 1, description: 'Druckerei AG (Durchlaufende Position)', unitPriceMinor: 5000, discountPercent: 0 },
    ],
  };
  // Two tabs: both hold the original line ids. The first save re-creates the
  // lines, the second still sends the old ids.
  expect((await as(request(invoiceApp).put(`/api/admin/invoices/${invoiceId}`)).send(body)).status).toBe(200);
  const second = await as(request(invoiceApp).put(`/api/admin/invoices/${invoiceId}`)).send(body);
  expect(second.status).toBe(409);
  expect(second.body.code).toBe('INVOICE_LINES_CHANGED');
  const lineIds = (await db('invoice_line_items').where({ invoice_id: invoiceId }).orderBy('position')).map((l) => Number(l.id));
  const doc = await db('inbound_documents').where({ id: docId }).first();
  expect(Number(doc.billed_invoice_id)).toBe(Number(invoiceId));
  expect(Number(doc.billed_invoice_line_item_id)).toBe(lineIds[1]);
});

test('a stale save is still accepted when no re-billed cost sits on the invoice', async () => {
  const created = await as(request(invoiceApp).post('/api/admin/invoices')).send({
    customerAccountId: customerId, currency: 'CHF', vatRate: 0,
    lineItems: [{ position: 1, quantity: 1, description: 'Shooting', unitPriceMinor: 100000, discountPercent: 0 }],
  });
  const invoiceId = created.body.invoice.id;
  const [line] = await db('invoice_line_items').where({ invoice_id: invoiceId });
  const body = { customerAccountId: customerId, lineItems: [{ id: line.id, position: 1, quantity: 1, description: 'Shooting', unitPriceMinor: 90000, discountPercent: 0 }] };
  expect((await as(request(invoiceApp).put(`/api/admin/invoices/${invoiceId}`)).send(body)).status).toBe(200);
  expect((await as(request(invoiceApp).put(`/api/admin/invoices/${invoiceId}`)).send(body)).status).toBe(200);
});

test('with incoming invoices off, lines carry no source', async () => {
  const { invoiceId } = await invoiceWithPassthrough();
  await setFlag('incomingInvoices', false);
  try {
    const res = await as(request(invoiceApp).get(`/api/admin/invoices/${invoiceId}`));
    expect(res.status).toBe(200);
    expect(res.body.lineItems[1].sourceIncomingInvoice).toBeUndefined();
  } finally {
    await setFlag('incomingInvoices', true);
  }
});

// A re-billed expense on the invoice's first line, as rebillExpense stamps it.
// Review round 1: a re-bill appended to the draft while the editor was open
// is in neither list the editor sends, so without loadedLineIds the save
// deleted it unseen.
test('a re-billed line added while the editor was open is refused', async () => {
  const { invoiceId, lines, docId } = await invoiceWithPassthrough();
  // The editor loaded only the first line; the pass-through line arrived later.
  const saved = await as(request(invoiceApp).put(`/api/admin/invoices/${invoiceId}`)).send({
    customerAccountId: customerId,
    loadedLineIds: [lines[0].id],
    lineItems: [{ id: lines[0].id, position: 1, quantity: 1, description: 'Shooting', unitPriceMinor: 90000, discountPercent: 0 }],
  });
  expect(saved.status).toBe(409);
  expect(saved.body.code).toBe('INVOICE_LINES_CHANGED');
  expect(await db('invoice_line_items').where({ invoice_id: invoiceId })).toHaveLength(2);
  const doc = await db('inbound_documents').where({ id: docId }).first();
  expect(Number(doc.billed_invoice_id)).toBe(Number(invoiceId));
  expect(Number(doc.billed_invoice_line_item_id)).toBe(Number(lines[1].id));
});

test('a re-billed line the editor loaded and removed is still released', async () => {
  const { invoiceId, lines, docId } = await invoiceWithPassthrough();
  const saved = await as(request(invoiceApp).put(`/api/admin/invoices/${invoiceId}`)).send({
    customerAccountId: customerId,
    loadedLineIds: [lines[0].id, lines[1].id],
    lineItems: [{ id: lines[0].id, position: 1, quantity: 1, description: 'Shooting', unitPriceMinor: 100000, discountPercent: 0 }],
  });
  expect(saved.status).toBe(200);
  const doc = await db('inbound_documents').where({ id: docId }).first();
  expect(doc.billed_invoice_id).toBeNull();
});

test('an unseen line without a re-billed cost does not block the save', async () => {
  const created = await as(request(invoiceApp).post('/api/admin/invoices')).send({
    customerAccountId: customerId, currency: 'CHF', vatRate: 0,
    lineItems: [
      { position: 1, quantity: 1, description: 'Shooting', unitPriceMinor: 100000, discountPercent: 0 },
      { position: 2, quantity: 1, description: 'Album', unitPriceMinor: 20000, discountPercent: 0 },
    ],
  });
  const invoiceId = created.body.invoice.id;
  const lines = await db('invoice_line_items').where({ invoice_id: invoiceId }).orderBy('position');
  const saved = await as(request(invoiceApp).put(`/api/admin/invoices/${invoiceId}`)).send({
    customerAccountId: customerId,
    loadedLineIds: [lines[0].id],
    lineItems: [{ id: lines[0].id, position: 1, quantity: 1, description: 'Shooting', unitPriceMinor: 100000, discountPercent: 0 }],
  });
  expect(saved.status).toBe(200);
});

// Review round 1: the inbox opens a document only for an admin the ownership
// rule lets reach it, so the line links only those (`openable`).
test('a document outside the viewer\'s ownership is named but not openable', async () => {
  const { formatBoolean } = require('../../src/utils/dbCompat');
  const roleId = id(await db('roles').insert({ name: 'line_source_scoped', display_name: 'Photographer' }).returning('id'));
  const permissions = await db('permissions').whereIn('name', ['accounting.view', 'bills.view', 'bills.manage']);
  await db('role_permissions').insert(permissions.map((p) => ({ role_id: roleId, permission_id: p.id })));
  const photographerId = id(await db('admin_users').insert({
    username: 'line-source-photographer', email: 'photographer@example.test', password_hash: 'unused',
    role_id: roleId, is_active: formatBoolean(true), must_change_password: formatBoolean(false),
  }).returning('id'));
  require('../../src/middleware/permissions').clearPermissionCache();
  const photographer = (req) => req.set('Authorization', `Bearer ${mintAdminToken(photographerId)}`);

  const created = await photographer(request(invoiceApp).post('/api/admin/invoices')).send({
    customerAccountId: customerId, currency: 'CHF', vatRate: 0,
    lineItems: [
      { position: 1, quantity: 1, description: 'Print (theirs)', unitPriceMinor: 5000, discountPercent: 0 },
      { position: 2, quantity: 1, description: 'Print (own)', unitPriceMinor: 3000, discountPercent: 0 },
    ],
  });
  expect(created.status).toBe(201);
  const invoiceId = created.body.invoice.id;
  const lines = await db('invoice_line_items').where({ invoice_id: invoiceId }).orderBy('position');
  const docOn = (lineId, createdBy, number) => db('inbound_documents').insert({
    source: 'upload', status: 'categorized', parse_status: 'parsed', parse_method: 'none',
    supplier_name: 'Druckerei AG', invoice_number: number, currency: 'CHF', total_amount_minor: 5000,
    invoice_date: '2026-12-01', disposition: 'rebill', customer_account_id: customerId, created_by_admin_id: createdBy,
    billed_invoice_id: invoiceId, billed_invoice_line_item_id: lineId,
    created_at: new Date().toISOString(), updated_at: new Date().toISOString(),
  }).returning('id');
  await docOn(lines[0].id, adminId, 'D-THEIRS');
  await docOn(lines[1].id, photographerId, 'D-OWN');

  const res = await photographer(request(invoiceApp).get(`/api/admin/invoices/${invoiceId}`));
  expect(res.status).toBe(200);
  const [theirs, own] = res.body.lineItems;
  expect(theirs.sourceIncomingInvoice).toMatchObject({ supplierInvoiceNumber: 'D-THEIRS', openable: false });
  expect(own.sourceIncomingInvoice).toMatchObject({ supplierInvoiceNumber: 'D-OWN', openable: true });

  // The super admin reaches both.
  const asSuper = await as(request(invoiceApp).get(`/api/admin/invoices/${invoiceId}`));
  expect(asSuper.body.lineItems.map((li) => li.sourceIncomingInvoice.openable)).toEqual([true, true]);
});

async function expenseOnLine(invoiceId, lineId) {
  return id(await db('expenses').insert({
    kind: 'amount', disposition: 'rebill', description: 'Parking', chf_amount_minor: 1500, gross_amount_minor: 1500,
    status: 'invoiced', customer_account_id: customerId, billed_invoice_id: invoiceId,
    billed_invoice_line_item_id: lineId, billed_at: new Date().toISOString(),
    created_at: new Date().toISOString(), updated_at: new Date().toISOString(),
  }).returning('id'));
}

test('removing the pass-through line returns its incoming invoice to the pending pool', async () => {
  const { invoiceId, lines, docId } = await invoiceWithPassthrough();
  const expenseId = await expenseOnLine(invoiceId, lines[0].id);
  // The pass-through line is dropped; the first line (with the expense) stays.
  const saved = await as(request(invoiceApp).put(`/api/admin/invoices/${invoiceId}`)).send({
    customerAccountId: customerId,
    lineItems: [{ id: lines[0].id, position: 1, quantity: 1, description: 'Shooting', unitPriceMinor: 100000, discountPercent: 0 }],
  });
  expect(saved.status).toBe(200);

  const doc = await db('inbound_documents').where({ id: docId }).first();
  expect(doc.billed_invoice_id).toBeNull();
  expect(doc.billed_invoice_line_item_id).toBeNull();
  const pending = await require('../../src/services/expenseService').listPendingRebillSummary();
  expect(pending.some((p) => Number(p.customerAccountId) === Number(customerId))).toBe(true);

  const [kept] = await db('invoice_line_items').where({ invoice_id: invoiceId });
  const expense = await db('expenses').where({ id: expenseId }).first();
  expect(Number(expense.billed_invoice_id)).toBe(Number(invoiceId));
  expect(Number(expense.billed_invoice_line_item_id)).toBe(Number(kept.id));
  expect(expense.status).toBe('invoiced');
});

test('removing a re-billed expense line opens the expense again', async () => {
  const { invoiceId, lines, docId } = await invoiceWithPassthrough();
  const expenseId = await expenseOnLine(invoiceId, lines[0].id);
  const saved = await as(request(invoiceApp).put(`/api/admin/invoices/${invoiceId}`)).send({
    customerAccountId: customerId,
    lineItems: [{ id: lines[1].id, position: 1, quantity: 1, description: 'Druckerei AG (Durchlaufende Position)', unitPriceMinor: 5000, discountPercent: 0 }],
  });
  expect(saved.status).toBe(200);

  const expense = await db('expenses').where({ id: expenseId }).first();
  expect(expense.billed_invoice_id).toBeNull();
  expect(expense.billed_at).toBeNull();
  expect(expense.status).toBe('open');
  // The pass-through line was kept, so its document follows it.
  const doc = await db('inbound_documents').where({ id: docId }).first();
  expect(Number(doc.billed_invoice_id)).toBe(Number(invoiceId));
});

test('a document pointing at an unknown line id is left alone', async () => {
  const { invoiceId, lines, docId } = await invoiceWithPassthrough();
  // Stale from a save before this fix: no line of the invoice has this id.
  await db('inbound_documents').where({ id: docId }).update({ billed_invoice_line_item_id: 999999 });
  const saved = await as(request(invoiceApp).put(`/api/admin/invoices/${invoiceId}`)).send({
    customerAccountId: customerId,
    lineItems: [{ id: lines[0].id, position: 1, quantity: 1, description: 'Shooting', unitPriceMinor: 100000, discountPercent: 0 }],
  });
  expect(saved.status).toBe(200);
  const doc = await db('inbound_documents').where({ id: docId }).first();
  expect(Number(doc.billed_invoice_id)).toBe(Number(invoiceId));
  expect(Number(doc.billed_invoice_line_item_id)).toBe(999999);
});

test('a monthly customer\'s removed item goes back onto their running draft with Bill these', async () => {
  const monthlyId = id(await db('customer_accounts').insert({
    email: 'monthly@example.com', display_name: 'Monthly Kunde', password_hash: 'x',
    preferred_language: 'de', is_active: 1, billing_cadence: 'monthly', created_at: new Date().toISOString(),
  }).returning('id'));
  const created = await as(request(invoiceApp).post('/api/admin/invoices')).send({
    customerAccountId: monthlyId, currency: 'CHF', vatRate: 0,
    lineItems: [
      { position: 1, quantity: 1, description: 'Shooting', unitPriceMinor: 100000, discountPercent: 0 },
      { position: 2, quantity: 1, description: 'Druckerei AG (Durchlaufende Position)', unitPriceMinor: 5000, discountPercent: 0 },
    ],
  });
  expect(created.status).toBe(201);
  const draftId = created.body.invoice.id;
  const lines = await db('invoice_line_items').where({ invoice_id: draftId }).orderBy('position');
  const docId = id(await db('inbound_documents').insert({
    source: 'upload', status: 'categorized', parse_status: 'parsed', parse_method: 'none',
    supplier_name: 'Druckerei AG', currency: 'CHF', total_amount_minor: 5000, invoice_date: '2026-12-01',
    disposition: 'durchlaufend', markup_type: 'none', customer_account_id: monthlyId,
    billed_invoice_id: draftId, billed_invoice_line_item_id: lines[1].id,
    created_at: new Date().toISOString(), updated_at: new Date().toISOString(),
  }).returning('id'));

  // Taken off the draft: pending again.
  const saved = await as(request(invoiceApp).put(`/api/admin/invoices/${draftId}`)).send({
    customerAccountId: monthlyId,
    lineItems: [{ id: lines[0].id, position: 1, quantity: 1, description: 'Shooting', unitPriceMinor: 100000, discountPercent: 0 }],
  });
  expect(saved.status).toBe(200);
  expect((await db('inbound_documents').where({ id: docId }).first()).billed_invoice_id).toBeNull();

  // Bill these: back onto the same running draft, on its own new line.
  const expenseService = require('../../src/services/expenseService');
  const billed = await expenseService.billPendingRebills(monthlyId, null);
  expect(billed).toEqual({ invoiceId: draftId, count: 1 });
  const doc = await db('inbound_documents').where({ id: docId }).first();
  const after = await db('invoice_line_items').where({ invoice_id: draftId }).orderBy('position');
  expect(after).toHaveLength(2);
  expect(Number(doc.billed_invoice_id)).toBe(Number(draftId));
  expect(Number(doc.billed_invoice_line_item_id)).toBe(Number(after[1].id));
  expect(after[1].description).toBe('Druckerei AG (Durchlaufende Position)');
});
