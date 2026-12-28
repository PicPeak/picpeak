'use strict';

/**
 * Migration 412: Image usage licences (Issue #2349, v1).
 *
 * Adds:
 *  1. `events.allow_licence_requests` (boolean, default false) — per-gallery opt-in.
 *  2. `licence_option_groups` — admin-defined licence criteria & choices.
 *  3. `licence_requests` — gallery visitor / customer licence requests linked to quotes.
 *  4. `image_licences` — immutable frozen licence records issued on acceptance / renewal.
 *
 * Additive, hasTable/hasColumn guarded, SQLite + PostgreSQL compatible.
 */

exports.up = async function (knex) {
  if (
    await knex.schema.hasTable('events')
    && !(await knex.schema.hasColumn('events', 'allow_licence_requests'))
  ) {
    await knex.schema.alterTable('events', (t) => {
      t.boolean('allow_licence_requests').notNullable().defaultTo(false);
    });
  }

  if (!(await knex.schema.hasTable('licence_option_groups'))) {
    await knex.schema.createTable('licence_option_groups', (t) => {
      t.increments('id').primary();
      t.string('slug', 120).notNullable().unique();
      t.string('label', 200).notNullable();
      t.text('description').nullable();
      t.string('selection_mode', 20).notNullable().defaultTo('single');
      t.boolean('is_required').notNullable().defaultTo(false);
      t.integer('sort_order').notNullable().defaultTo(0);
      t.boolean('is_active').notNullable().defaultTo(true);
      t.text('options_json').notNullable().defaultTo('[]');
      t.timestamp('created_at').defaultTo(knex.fn.now());
      t.timestamp('updated_at').defaultTo(knex.fn.now());
    });
  }

  if (!(await knex.schema.hasTable('licence_requests'))) {
    await knex.schema.createTable('licence_requests', (t) => {
      t.increments('id').primary();
      t.integer('gallery_id').nullable()
        .references('id').inTable('events').onDelete('SET NULL');
      t.integer('customer_account_id').nullable()
        .references('id').inTable('customer_accounts').onDelete('SET NULL');
      t.string('requester_name', 200).nullable();
      t.string('requester_company', 200).nullable();
      t.string('requester_email', 255).nullable();
      t.text('photo_ids_json').notNullable().defaultTo('[]');
      t.text('selected_options_json').notNullable().defaultTo('[]');
      t.text('summary_text').nullable();
      t.text('customer_note').nullable();
      t.string('status', 32).notNullable().defaultTo('pending');
      t.integer('quote_id').nullable()
        .references('id').inTable('quotes').onDelete('SET NULL');
      t.text('admin_notes').nullable();
      t.text('declined_reason').nullable();
      t.timestamp('created_at').defaultTo(knex.fn.now());
      t.timestamp('updated_at').defaultTo(knex.fn.now());

      t.index(['gallery_id']);
      t.index(['customer_account_id']);
      t.index(['status']);
      t.index(['quote_id']);
    });
  }

  if (!(await knex.schema.hasTable('image_licences'))) {
    await knex.schema.createTable('image_licences', (t) => {
      t.increments('id').primary();
      t.string('licence_number', 64).notNullable().unique();
      t.integer('licence_request_id').nullable()
        .references('id').inTable('licence_requests').onDelete('SET NULL');
      t.integer('quote_id').nullable()
        .references('id').inTable('quotes').onDelete('SET NULL');
      t.integer('gallery_id').nullable()
        .references('id').inTable('events').onDelete('SET NULL');
      t.integer('customer_account_id').nullable()
        .references('id').inTable('customer_accounts').onDelete('SET NULL');
      t.integer('renewed_from_id').nullable()
        .references('id').inTable('image_licences').onDelete('SET NULL');
      t.string('licensee_name', 200).nullable();
      t.string('licensee_company', 200).nullable();
      t.string('licensee_email', 255).nullable();
      t.text('photo_snapshot_json').notNullable().defaultTo('[]');
      t.text('scope_snapshot_json').notNullable().defaultTo('[]');
      t.text('licence_text').nullable();
      t.integer('price_cents').notNullable().defaultTo(0);
      t.string('currency', 10).notNullable().defaultTo('EUR');
      t.timestamp('starts_at').nullable();
      t.timestamp('expires_at').nullable();
      t.string('status', 32).notNullable().defaultTo('active');
      t.timestamp('issued_at').defaultTo(knex.fn.now());
      t.timestamp('created_at').defaultTo(knex.fn.now());
      t.timestamp('updated_at').defaultTo(knex.fn.now());

      t.index(['customer_account_id']);
      t.index(['gallery_id']);
      t.index(['licence_request_id']);
      t.index(['quote_id']);
      t.index(['expires_at']);
      t.index(['status']);
    });
  }
};

exports.down = async function (knex) {
  await knex.schema.dropTableIfExists('image_licences');
  await knex.schema.dropTableIfExists('licence_requests');
  await knex.schema.dropTableIfExists('licence_option_groups');

  if (
    await knex.schema.hasTable('events')
    && await knex.schema.hasColumn('events', 'allow_licence_requests')
  ) {
    await knex.schema.alterTable('events', (t) => {
      t.dropColumn('allow_licence_requests');
    });
  }
};
