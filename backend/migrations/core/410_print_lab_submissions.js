'use strict';

exports.up = async function (db) {
  if (!(await db.schema.hasTable('print_lab_quotes'))) {
    await db.schema.createTable('print_lab_quotes', (t) => {
      t.string('id', 36).primary();
      t.string('order_id', 36).notNullable()
        .references('id').inTable('print_sales_orders').onDelete('CASCADE');
      t.string('connection_id', 36).notNullable()
        .references('id').inTable('print_lab_connections').onDelete('RESTRICT');
      t.string('mode', 16).notNullable(); // 'test' | 'live'
      t.string('snapshot_hash', 64).notNullable();
      t.string('artwork_version', 64).notNullable();
      t.string('mapping_hash', 64).notNullable();
      t.string('recipient_hash', 64).notNullable();
      t.string('provider_quote_id', 128).notNullable();
      t.string('currency', 3).notNullable();
      t.bigInteger('items_total_minor').notNullable();
      t.bigInteger('shipping_minor').notNullable();
      t.bigInteger('tax_minor').notNullable();
      t.bigInteger('total_minor').notNullable();
      t.boolean('is_estimate').notNullable().defaultTo(false);
      t.text('warnings_json').notNullable().defaultTo('[]');
      t.timestamp('expires_at').notNullable();
      t.integer('created_by_admin_id').nullable()
        .references('id').inTable('admin_users').onDelete('SET NULL');
      t.timestamp('created_at').notNullable();
      t.index(['order_id', 'created_at']);
    });
  }

  if (!(await db.schema.hasTable('print_lab_submissions'))) {
    await db.schema.createTable('print_lab_submissions', (t) => {
      t.string('id', 36).primary();
      t.string('order_id', 36).notNullable()
        .references('id').inTable('print_sales_orders').onDelete('CASCADE');
      t.string('connection_id', 36).notNullable()
        .references('id').inTable('print_lab_connections').onDelete('RESTRICT');
      t.string('mode', 16).notNullable(); // 'test' | 'live'
      t.string('idempotency_key', 64).notNullable().unique();
      t.string('status', 32).notNullable();
      t.string('snapshot_hash', 64).notNullable();
      t.string('artwork_version', 64).notNullable();
      t.string('reviewed_version', 64).notNullable();
      t.text('mapping_snapshot_json').notNullable();
      t.string('mapping_hash', 64).notNullable();
      t.string('quote_id', 36).nullable()
        .references('id').inTable('print_lab_quotes').onDelete('SET NULL');
      t.string('quote_currency', 3).notNullable();
      t.bigInteger('quote_total_minor').notNullable();
      t.string('recipient_hash', 64).notNullable();
      t.string('request_payload_hash', 64).notNullable();
      t.string('provider_submission_ref', 200).nullable();
      t.string('last_error', 500).nullable();
      t.integer('reconcile_attempts').notNullable().defaultTo(0);
      t.timestamp('next_reconcile_at').nullable();
      t.string('claim', 36).nullable();
      t.timestamp('heartbeat').nullable();
      t.integer('submitted_by_admin_id').nullable()
        .references('id').inTable('admin_users').onDelete('SET NULL');
      t.timestamp('created_at').notNullable();
      t.timestamp('submitted_at').nullable();
      t.timestamp('accepted_at').nullable();
      t.timestamp('closed_at').nullable();
      t.index(['order_id', 'status']);
      t.index(['status', 'next_reconcile_at']);
    });
  }

  // Defence in depth alongside row-level FOR UPDATE locking in labSubmissions.js:
  // allow at most one blocking/active submission per order.
  await db.raw(
    'CREATE UNIQUE INDEX IF NOT EXISTS uq_print_lab_active_submission_per_order ' +
    'ON print_lab_submissions (order_id) ' +
    'WHERE status IN (\'submitting\', \'queued\', \'accepted\', \'uncertain\', \'partially_dispatched\', \'dispatched\', \'cancel_requested\', \'cancel_refused\')'
  );

  if (!(await db.schema.hasTable('print_lab_artwork_grants'))) {
    await db.schema.createTable('print_lab_artwork_grants', (t) => {
      t.string('id', 36).primary();
      t.string('token_digest', 64).notNullable().unique();
      t.string('order_id', 36).notNullable()
        .references('id').inTable('print_sales_orders').onDelete('CASCADE');
      t.string('submission_id', 36).notNullable()
        .references('id').inTable('print_lab_submissions').onDelete('CASCADE');
      t.string('asset_id', 36).notNullable()
        .references('id').inTable('print_sales_assets').onDelete('CASCADE');
      t.string('connection_id', 36).notNullable()
        .references('id').inTable('print_lab_connections').onDelete('RESTRICT');
      t.integer('order_item_index').notNullable();
      t.integer('quantity').notNullable();
      t.string('artwork_version', 64).notNullable();
      t.string('sha256', 64).notNullable();
      t.bigInteger('size').notNullable();
      t.string('mime_type', 64).notNullable();
      t.timestamp('expires_at').notNullable();
      t.timestamp('revoked_at').nullable();
      t.integer('download_count').notNullable().defaultTo(0);
      t.timestamp('last_downloaded_at').nullable();
      t.timestamp('created_at').notNullable();
      t.index(['expires_at']);
      t.index(['submission_id']);
    });
  }
};

exports.down = async function (db) {
  if (
    (await db.schema.hasTable('print_lab_submissions') && await db('print_lab_submissions').first()) ||
    (await db.schema.hasTable('print_lab_quotes') && await db('print_lab_quotes').first())
  ) {
    throw new Error('Retained print lab submissions or quotes prevent destructive rollback');
  }
  await db.raw('DROP INDEX IF EXISTS uq_print_lab_active_submission_per_order');
  await db.schema.dropTableIfExists('print_lab_artwork_grants');
  await db.schema.dropTableIfExists('print_lab_submissions');
  await db.schema.dropTableIfExists('print_lab_quotes');
};
