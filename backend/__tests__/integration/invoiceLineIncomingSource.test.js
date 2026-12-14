/**
 * A line that re-bills an incoming invoice (re-bill or pass-through) names
 * that supplier document on the invoice detail, so the admin can get from the
 * line to the proof. Saving an unissued invoice re-inserts its lines with new
 * ids; the document (and a re-billed expense) must follow its line, or the
 * link is lost after the first edit. A line the save removes bills nothing
 * any more: its document goes back to the pending pool (and a re-billed
 * expense back to open), or the cost would stay marked billed and never be
 * charged. Behind the incoming-invoices flag.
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
  let adminId;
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
    created_at: new Date(), updated_at: new Date(),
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
    id: docId, supplierName: 'Druckerei AG', supplierInvoiceNumber: 'D-77', mode: 'passthrough',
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

test('an id from another invoice moves nothing', async () => {
  const first = await invoiceWithPassthrough();
  const second = await invoiceWithPassthrough();
  const saved = await as(request(invoiceApp).put(`/api/admin/invoices/${second.invoiceId}`)).send({
    customerAccountId: customerId,
    lineItems: [{ id: first.lines[1].id, position: 1, quantity: 1, description: 'Other', unitPriceMinor: 100, discountPercent: 0 }],
  });
  expect(saved.status).toBe(200);
  const doc = await db('inbound_documents').where({ id: first.docId }).first();
  expect(Number(doc.billed_invoice_line_item_id)).toBe(Number(first.lines[1].id));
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
