'use strict';

/**
 * PostgreSQL concurrency test for invoice Stripe card payments (#2252).
 *
 * Gated: runs only when PICPEAK_PG_TEST_URL points at a throwaway Postgres DB:
 *   PICPEAK_PG_TEST_URL="postgres://picpeak:picpeak_secure_pass_2024@127.0.0.1:7102/picpeak_test_isp" \
 *     npx jest __tests__/integration/invoiceStripePaymentsPg.test.js
 *
 * Verifies the branches SQLite cannot exercise:
 *   - UNIQUE(open_invoice_lock) across two pools
 *   - forNoKeyUpdate() / forUpdate() lock order freedom from deadlocks on
 *     concurrent webhook + return-URL settlement and manual bank + Stripe races
 */

const crypto = require('crypto');
const knex = require('knex');

const PG_URL = process.env.PICPEAK_PG_TEST_URL;
const maybe = PG_URL ? describe : describe.skip;

maybe('invoice Stripe payments concurrency on Postgres (#2252)', () => {
  let poolA;
  let poolB;

  beforeAll(async () => {
    poolA = knex({ client: 'pg', connection: PG_URL, pool: { min: 0, max: 4 } });
    poolB = knex({ client: 'pg', connection: PG_URL, pool: { min: 0, max: 4 } });

    await poolA.schema.dropTableIfExists('invoice_stripe_payments');
    await poolA.schema.dropTableIfExists('invoice_payment_log');
    await poolA.schema.dropTableIfExists('invoices');
    await poolA.schema.dropTableIfExists('customer_accounts');
    await poolA.schema.dropTableIfExists('admin_users');

    await poolA.schema.createTable('admin_users', (t) => {
      t.increments('id').primary();
    });
    await poolA.schema.createTable('customer_accounts', (t) => {
      t.increments('id').primary();
      t.string('email', 255).notNullable();
    });
    await poolA.schema.createTable('invoices', (t) => {
      t.increments('id').primary();
      t.integer('customer_account_id').unsigned().references('id').inTable('customer_accounts');
      t.string('invoice_number', 64).notNullable();
      t.string('status', 32).notNullable().defaultTo('sent');
      t.string('kind', 16).notNullable().defaultTo('invoice');
      t.string('currency', 8).notNullable().defaultTo('EUR');
      t.bigInteger('total_amount_minor').notNullable();
      t.bigInteger('paid_amount_minor').notNullable().defaultTo(0);
      t.string('payment_method', 64).nullable();
      t.string('payment_reference', 191).nullable();
      t.timestamp('paid_at').nullable();
      t.timestamp('updated_at').nullable();
    });
    await poolA.schema.createTable('invoice_payment_log', (t) => {
      t.increments('id').primary();
      t.integer('invoice_id').unsigned().notNullable().references('id').inTable('invoices');
      t.bigInteger('amount_minor').notNullable();
      t.string('payment_method', 64).nullable();
      t.string('reference', 191).nullable();
    });
    await require('../../migrations/core/407_invoice_stripe_payments').up(poolA);
  });

  afterAll(async () => {
    await poolA.schema.dropTableIfExists('invoice_stripe_payments');
    await poolA.schema.dropTableIfExists('invoice_payment_log');
    await poolA.schema.dropTableIfExists('invoices');
    await poolA.schema.dropTableIfExists('customer_accounts');
    await poolA.schema.dropTableIfExists('admin_users');
    await poolB.destroy();
    await poolA.destroy();
  });

  async function seedInvoice() {
    const [cust] = await poolA('customer_accounts').insert({ email: 'pg@example.test' }).returning('id');
    const customerId = Number(cust.id ?? cust);
    const [inv] = await poolA('invoices').insert({
      customer_account_id: customerId,
      invoice_number: `PG-${crypto.randomUUID().slice(0, 8)}`,
      status: 'sent',
      total_amount_minor: 11900,
      paid_amount_minor: 0,
    }).returning('id');
    return { customerId, invoiceId: Number(inv.id ?? inv) };
  }

  test('enforces single open_invoice_lock across concurrent connections', async () => {
    const { customerId, invoiceId } = await seedInvoice();
    const row = (tag) => ({
      invoice_id: invoiceId,
      customer_account_id: customerId,
      attempt_key: `${tag}_${crypto.randomBytes(12).toString('hex')}`,
      idempotency_key: `idem_${tag}_${crypto.randomBytes(12).toString('hex')}`,
      invoice_number_snapshot: 'PG-LOCK',
      invoice_balance_revision: 'rev',
      amount_minor: 11900,
      currency: 'EUR',
      test_mode: true,
      status: 'creating',
      open_invoice_lock: invoiceId,
      initiated_by_type: 'customer',
    });

    const results = await Promise.allSettled([
      poolA('invoice_stripe_payments').insert(row('a')),
      poolB('invoice_stripe_payments').insert(row('b')),
    ]);

    const fulfilled = results.filter((r) => r.status === 'fulfilled');
    const rejected = results.filter((r) => r.status === 'rejected');
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect(rejected[0].reason.code).toBe('23505');
  });

  test('concurrent settlement and manual payment preserve lock order with zero deadlocks', async () => {
    const { customerId, invoiceId } = await seedInvoice();
    const [att] = await poolA('invoice_stripe_payments').insert({
      invoice_id: invoiceId,
      customer_account_id: customerId,
      attempt_key: crypto.randomBytes(24).toString('hex'),
      idempotency_key: `idem_${crypto.randomBytes(16).toString('hex')}`,
      invoice_number_snapshot: 'PG-RACE',
      invoice_balance_revision: 'rev',
      amount_minor: 11900,
      currency: 'EUR',
      test_mode: true,
      status: 'open',
      open_invoice_lock: invoiceId,
      initiated_by_type: 'customer',
    }).returning('id');
    const attemptId = Number(att.id ?? att);

    const stripeSettle = (conn) => conn.transaction(async (trx) => {
      const inv = await trx('invoices').where({ id: invoiceId }).forNoKeyUpdate().first();
      const fresh = await trx('invoice_stripe_payments').where({ id: attemptId }).forUpdate().first();
      if (fresh.payment_log_id) return 'already_settled';
      const overpaid = inv.status === 'paid';
      const [log] = await trx('invoice_payment_log').insert({
        invoice_id: invoiceId,
        amount_minor: 11900,
        payment_method: 'stripe',
        reference: 'pi_pg_race',
      }).returning('id');
      await trx('invoices').where({ id: invoiceId }).update({
        paid_amount_minor: Number(inv.paid_amount_minor) + 11900,
        ...(inv.status !== 'paid' ? { status: 'paid', payment_method: 'stripe', payment_reference: 'pi_pg_race' } : {}),
      });
      await trx('invoice_stripe_payments').where({ id: attemptId }).update({
        payment_log_id: Number(log.id ?? log),
        status: overpaid ? 'needs_review' : 'settled',
        review_reason: overpaid ? 'overpaid_cross_method' : null,
        open_invoice_lock: null,
      });
      return overpaid ? 'overpaid' : 'settled';
    });

    const manualPay = (conn) => conn.transaction(async (trx) => {
      const inv = await trx('invoices').where({ id: invoiceId }).forNoKeyUpdate().first();
      await trx('invoice_payment_log').insert({
        invoice_id: invoiceId,
        amount_minor: 11900,
        payment_method: 'bank_transfer',
        reference: 'bank_pg_race',
      });
      await trx('invoices').where({ id: invoiceId }).update({
        paid_amount_minor: Number(inv.paid_amount_minor) + 11900,
        ...(inv.status !== 'paid' ? { status: 'paid', payment_method: 'bank_transfer', payment_reference: 'bank_pg_race' } : {}),
      });
      return 'manual_paid';
    });

    const outcomes = await Promise.all([
      stripeSettle(poolA),
      stripeSettle(poolB),
      manualPay(poolB),
    ]);
    expect(outcomes.filter((o) => o === 'already_settled')).toHaveLength(1);
    const logs = await poolA('invoice_payment_log').where({ invoice_id: invoiceId });
    expect(logs).toHaveLength(2);
    const finalInv = await poolA('invoices').where({ id: invoiceId }).first();
    expect(Number(finalInv.paid_amount_minor)).toBe(23800);
    expect(finalInv.status).toBe('paid');
  });
});
