'use strict';

exports.up = async function (db) {
  if (!(await db.schema.hasTable('print_lab_external_orders'))) {
    await db.schema.createTable('print_lab_external_orders', (t) => {
      t.string('id', 36).primary();
      t.string('submission_id', 36).notNullable()
        .references('id').inTable('print_lab_submissions').onDelete('CASCADE');
      t.string('connection_id', 36).notNullable()
        .references('id').inTable('print_lab_connections').onDelete('RESTRICT');
      t.string('external_order_id', 128).notNullable();
      t.string('status', 32).notNullable();
      t.string('raw_provider_status', 200).nullable();
      t.text('raw_payload_excerpt').nullable();
      t.timestamp('created_at').notNullable();
      t.timestamp('updated_at').notNullable();
      t.unique(['connection_id', 'external_order_id']);
      t.index(['submission_id']);
    });
  }

  if (!(await db.schema.hasTable('print_lab_line_allocations'))) {
    await db.schema.createTable('print_lab_line_allocations', (t) => {
      t.string('id', 36).primary();
      t.string('submission_id', 36).notNullable()
        .references('id').inTable('print_lab_submissions').onDelete('CASCADE');
      t.string('external_order_ref', 36).notNullable()
        .references('id').inTable('print_lab_external_orders').onDelete('CASCADE');
      t.integer('order_item_index').notNullable();
      t.integer('quantity').notNullable();
      t.string('status', 32).notNullable();
      t.string('raw_status', 128).nullable();
      t.timestamp('updated_at').notNullable();
      t.unique(['external_order_ref', 'order_item_index']);
      t.index(['submission_id', 'order_item_index']);
    });
  }

  if (!(await db.schema.hasTable('print_lab_shipments'))) {
    await db.schema.createTable('print_lab_shipments', (t) => {
      t.string('id', 36).primary();
      t.string('submission_id', 36).notNullable()
        .references('id').inTable('print_lab_submissions').onDelete('CASCADE');
      t.string('external_order_ref', 36).nullable()
        .references('id').inTable('print_lab_external_orders').onDelete('SET NULL');
      t.string('external_shipment_id', 128).notNullable();
      t.string('carrier', 120).notNullable();
      t.string('tracking_number', 200).notNullable();
      t.string('tracking_url', 512).nullable();
      t.string('status', 32).notNullable();
      t.timestamp('shipped_at').nullable();
      t.timestamp('delivered_at').nullable();
      t.text('items_json').notNullable().defaultTo('[]');
      t.timestamp('updated_at').notNullable();
      t.unique(['submission_id', 'external_shipment_id']);
      t.index(['submission_id']);
    });
  }

  if (!(await db.schema.hasTable('print_lab_webhook_events'))) {
    await db.schema.createTable('print_lab_webhook_events', (t) => {
      t.string('id', 36).primary();
      t.string('connection_id', 36).notNullable()
        .references('id').inTable('print_lab_connections').onDelete('RESTRICT');
      t.string('event_id', 128).notNullable();
      t.string('submission_id', 36).nullable()
        .references('id').inTable('print_lab_submissions').onDelete('SET NULL');
      t.string('event_type', 64).notNullable();
      t.timestamp('occurred_at').notNullable();
      t.timestamp('received_at').notNullable();
      t.string('payload_sha256', 64).notNullable();
      t.string('outcome', 32).notNullable(); // 'applied' | 'duplicate' | 'ignored' | 'rejected'
      t.unique(['connection_id', 'event_id']);
      t.index(['submission_id', 'occurred_at']);
    });
  }
};

exports.down = async function (db) {
  if (
    (await db.schema.hasTable('print_lab_external_orders') && await db('print_lab_external_orders').first()) ||
    (await db.schema.hasTable('print_lab_shipments') && await db('print_lab_shipments').first()) ||
    (await db.schema.hasTable('print_lab_webhook_events') && await db('print_lab_webhook_events').first())
  ) {
    throw new Error('Retained print lab tracking or webhook events prevent destructive rollback');
  }
  await db.schema.dropTableIfExists('print_lab_webhook_events');
  await db.schema.dropTableIfExists('print_lab_shipments');
  await db.schema.dropTableIfExists('print_lab_line_allocations');
  await db.schema.dropTableIfExists('print_lab_external_orders');
};
