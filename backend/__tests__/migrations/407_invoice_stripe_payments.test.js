'use strict';

const knex = require('knex');
const migration = require('../../migrations/core/407_invoice_stripe_payments');

describe('migration 407_invoice_stripe_payments', () => {
  let db;

  beforeEach(async () => {
    db = knex({
      client: 'sqlite3',
      connection: { filename: ':memory:' },
      useNullAsDefault: true,
    });
    await db.raw('PRAGMA foreign_keys = ON');
    await db.schema.createTable('admin_users', (t) => t.increments('id').primary());
    await db.schema.createTable('customer_accounts', (t) => t.increments('id').primary());
    await db.schema.createTable('invoices', (t) => t.increments('id').primary());
    await db.schema.createTable('invoice_payment_log', (t) => t.increments('id').primary());
    await db('invoices').insert({ id: 1 });
    await db('customer_accounts').insert({ id: 1 });
    await db('invoice_payment_log').insert({ id: 1 });
  });

  afterEach(async () => {
    await db.destroy();
  });

  test('up creates table with unique constraints and indexes, and is idempotent', async () => {
    await migration.up(db);
    await migration.up(db);

    expect(await db.schema.hasTable('invoice_stripe_payments')).toBe(true);

    const base = {
      invoice_id: 1,
      customer_account_id: 1,
      attempt_key: 'a'.repeat(48),
      idempotency_key: 'idem-1',
      invoice_number_snapshot: 'INV-1',
      invoice_balance_revision: 'rev-1',
      amount_minor: 5000,
      currency: 'EUR',
      test_mode: true,
      status: 'open',
      open_invoice_lock: 1,
      checkout_session_id: 'cs_1',
      payment_intent_id: 'pi_1',
      payment_log_id: null,
      initiated_by_type: 'customer',
    };

    await db('invoice_stripe_payments').insert(base);

    // Duplicate open_invoice_lock rejected.
    await expect(db('invoice_stripe_payments').insert({
      ...base,
      attempt_key: 'b'.repeat(48),
      idempotency_key: 'idem-2',
      checkout_session_id: 'cs_2',
      payment_intent_id: 'pi_2',
    })).rejects.toThrow();

    // Duplicate payment_log_id rejected.
    await db('invoice_stripe_payments').where({ attempt_key: 'a'.repeat(48) }).update({
      open_invoice_lock: null,
      payment_log_id: 1,
      status: 'settled',
    });
    await expect(db('invoice_stripe_payments').insert({
      ...base,
      attempt_key: 'c'.repeat(48),
      idempotency_key: 'idem-3',
      checkout_session_id: 'cs_3',
      payment_intent_id: 'pi_3',
      open_invoice_lock: null,
      payment_log_id: 1,
    })).rejects.toThrow();

    // Duplicate attempt_key / checkout_session_id / payment_intent_id rejected.
    await expect(db('invoice_stripe_payments').insert({
      ...base,
      idempotency_key: 'idem-4',
      checkout_session_id: 'cs_4',
      payment_intent_id: 'pi_4',
      open_invoice_lock: null,
      payment_log_id: null,
    })).rejects.toThrow();
    await expect(db('invoice_stripe_payments').insert({
      ...base,
      attempt_key: 'd'.repeat(48),
      idempotency_key: 'idem-5',
      checkout_session_id: 'cs_1',
      payment_intent_id: 'pi_5',
      open_invoice_lock: null,
      payment_log_id: null,
    })).rejects.toThrow();
    await expect(db('invoice_stripe_payments').insert({
      ...base,
      attempt_key: 'e'.repeat(48),
      idempotency_key: 'idem-6',
      checkout_session_id: 'cs_6',
      payment_intent_id: 'pi_1',
      open_invoice_lock: null,
      payment_log_id: null,
    })).rejects.toThrow();
  });

  test('down drops cleanly when empty or only expired/failed rows exist', async () => {
    await migration.up(db);
    await db('invoice_stripe_payments').insert({
      invoice_id: 1,
      attempt_key: 'x'.repeat(48),
      idempotency_key: 'idem-x',
      invoice_number_snapshot: 'INV-1',
      invoice_balance_revision: 'rev-1',
      amount_minor: 5000,
      currency: 'EUR',
      test_mode: true,
      status: 'expired',
      open_invoice_lock: null,
      initiated_by_type: 'customer',
    });
    await migration.down(db);
    expect(await db.schema.hasTable('invoice_stripe_payments')).toBe(false);
  });

  test('down refuses to drop when settled or reviewed rows exist', async () => {
    await migration.up(db);
    await db('invoice_stripe_payments').insert({
      invoice_id: 1,
      attempt_key: 's'.repeat(48),
      idempotency_key: 'idem-s',
      invoice_number_snapshot: 'INV-1',
      invoice_balance_revision: 'rev-1',
      amount_minor: 5000,
      currency: 'EUR',
      test_mode: true,
      status: 'settled',
      open_invoice_lock: null,
      initiated_by_type: 'customer',
    });
    await expect(migration.down(db)).rejects.toThrow(/Cannot remove invoice Stripe payment storage/);
    expect(await db.schema.hasTable('invoice_stripe_payments')).toBe(true);
  });
});
