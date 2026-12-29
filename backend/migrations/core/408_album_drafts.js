'use strict';

/**
 * Migration 408: optional timestamp-first album drafts (#2251).
 *
 * Uses 408 so PR #2879 (#2252) can land cleanly with 407_invoice_stripe_payments.js.
 * Seeds `feature_flags.albumDrafts = false` (strictly opt-in).
 *
 * Tables:
 *   - album_drafts           parent draft per gallery (optional read-only link to event_album_products)
 *   - album_draft_revisions  append-only / immutable-when-frozen versioned spread snapshots
 *   - album_draft_jobs       dedicated DB-leased bounded generation job queue
 *   - album_draft_approvals  append-only exact-version client approval history
 *   - album_draft_comments   per-spread client/admin review notes
 */

const { formatBoolean } = require('../../src/utils/dbCompat');

exports.up = async function up(knex) {
  if (!(await knex.schema.hasTable('album_drafts'))) {
    await knex.schema.createTable('album_drafts', (table) => {
      table.string('id', 36).primary();
      table.integer('event_id').unsigned().notNullable()
        .references('id').inTable('events').onDelete('CASCADE');
      table.string('title', 120).notNullable();
      table.string('linked_offer_id', 36).nullable()
        .references('id').inTable('event_album_products').onDelete('SET NULL');
      table.string('current_revision_id', 36).nullable();
      table.string('published_revision_id', 36).nullable();
      table.timestamp('published_at').nullable();
      table.integer('published_by_admin_id').unsigned().nullable()
        .references('id').inTable('admin_users').onDelete('SET NULL');
      table.text('must_use_photo_ids').notNullable().defaultTo('[]');
      table.text('excluded_photo_ids').notNullable().defaultTo('[]');
      table.integer('created_by_admin_id').unsigned().nullable()
        .references('id').inTable('admin_users').onDelete('SET NULL');
      table.timestamp('created_at').notNullable().defaultTo(knex.fn.now());
      table.timestamp('updated_at').notNullable().defaultTo(knex.fn.now());

      table.index(['event_id', 'updated_at'], 'idx_album_drafts_event_updated');
      table.index(['linked_offer_id'], 'idx_album_drafts_linked_offer');
    });
  }

  if (!(await knex.schema.hasTable('album_draft_revisions'))) {
    await knex.schema.createTable('album_draft_revisions', (table) => {
      table.string('id', 36).primary();
      table.string('draft_id', 36).notNullable()
        .references('id').inTable('album_drafts').onDelete('CASCADE');
      table.integer('revision_number').notNullable();
      table.string('parent_revision_id', 36).nullable();
      table.string('source_kind', 24).notNullable();
      table.string('strategy', 32).notNullable().defaultTo('timestamp_v1');
      table.string('title', 120).nullable();
      table.text('format_spec_json').notNullable();
      table.text('spreads_json').notNullable();
      table.integer('cover_photo_id').unsigned().nullable();
      table.text('cover_crop_json').nullable();
      table.text('source_manifest_json').notNullable();
      table.string('source_manifest_sha256', 64).notNullable();
      table.string('design_sha256', 64).notNullable();
      table.text('generator_report_json').nullable();
      table.string('mutation_id', 64).nullable();
      table.boolean('is_frozen').notNullable().defaultTo(false);
      table.integer('created_by_admin_id').unsigned().nullable()
        .references('id').inTable('admin_users').onDelete('SET NULL');
      table.timestamp('created_at').notNullable().defaultTo(knex.fn.now());

      table.unique(['draft_id', 'revision_number'], 'uq_adr_draft_rev');
      table.unique(['draft_id', 'mutation_id'], 'uq_adr_draft_mutation');
      table.index(['draft_id', 'created_at'], 'idx_adr_draft_created');
    });
  }

  if (!(await knex.schema.hasTable('album_draft_jobs'))) {
    await knex.schema.createTable('album_draft_jobs', (table) => {
      table.string('id', 36).primary();
      table.string('draft_id', 36).notNullable()
        .references('id').inTable('album_drafts').onDelete('CASCADE');
      table.integer('event_id').unsigned().notNullable()
        .references('id').inTable('events').onDelete('CASCADE');
      table.string('status', 24).notNullable();
      table.string('strategy', 32).notNullable().defaultTo('timestamp_v1');
      table.string('dedup_key', 64).notNullable();
      table.string('active_dedup_key', 64).nullable().unique();
      table.text('params_json').notNullable();
      table.string('claim', 36).nullable();
      table.timestamp('heartbeat').nullable();
      table.integer('attempts').notNullable().defaultTo(0);
      table.string('result_revision_id', 36).nullable()
        .references('id').inTable('album_draft_revisions').onDelete('SET NULL');
      table.integer('duration_ms').nullable();
      table.text('error').nullable();
      table.integer('requested_by_admin_id').unsigned().nullable()
        .references('id').inTable('admin_users').onDelete('SET NULL');
      table.timestamp('created_at').notNullable().defaultTo(knex.fn.now());
      table.timestamp('started_at').nullable();
      table.timestamp('finished_at').nullable();

      table.index(['status', 'created_at'], 'idx_adj_status_created');
      table.index(['draft_id', 'created_at'], 'idx_adj_draft_created');
      table.index(['event_id', 'status'], 'idx_adj_event_status');
    });
  }

  if (!(await knex.schema.hasTable('album_draft_approvals'))) {
    await knex.schema.createTable('album_draft_approvals', (table) => {
      table.string('id', 36).primary();
      table.string('draft_id', 36).notNullable()
        .references('id').inTable('album_drafts').onDelete('CASCADE');
      table.string('revision_id', 36).notNullable()
        .references('id').inTable('album_draft_revisions').onDelete('CASCADE');
      table.string('design_sha256', 64).notNullable();
      table.string('source_manifest_sha256', 64).notNullable();
      table.string('approval_sha256', 64).notNullable().unique();
      table.string('actor_type', 24).notNullable();
      table.integer('customer_account_id').unsigned().nullable()
        .references('id').inTable('customer_accounts').onDelete('SET NULL');
      table.string('actor_name', 100).nullable();
      table.string('session_digest', 64).nullable();
      table.text('notes').nullable();
      table.timestamp('approved_at').notNullable();

      table.index(['draft_id', 'approved_at'], 'idx_ada_draft_approved');
      table.index(['revision_id'], 'idx_ada_revision');
      table.index(['customer_account_id'], 'idx_ada_customer');
    });
  }

  if (!(await knex.schema.hasTable('album_draft_comments'))) {
    await knex.schema.createTable('album_draft_comments', (table) => {
      table.string('id', 36).primary();
      table.string('draft_id', 36).notNullable()
        .references('id').inTable('album_drafts').onDelete('CASCADE');
      table.string('revision_id', 36).notNullable()
        .references('id').inTable('album_draft_revisions').onDelete('CASCADE');
      table.string('spread_id', 64).nullable();
      table.string('author_type', 24).notNullable();
      table.integer('customer_account_id').unsigned().nullable()
        .references('id').inTable('customer_accounts').onDelete('SET NULL');
      table.string('author_name', 100).nullable();
      table.text('body').notNullable();
      table.timestamp('resolved_at').nullable();
      table.timestamp('created_at').notNullable().defaultTo(knex.fn.now());

      table.index(['draft_id', 'revision_id', 'created_at'], 'idx_adc_draft_rev_created');
    });
  }

  if (await knex.schema.hasTable('feature_flags')) {
    const existing = await knex('feature_flags').where({ key: 'albumDrafts' }).first();
    if (!existing) {
      await knex('feature_flags').insert({ key: 'albumDrafts', value: formatBoolean(false) });
    }
  }
};

exports.down = async function down(knex) {
  await knex.schema.dropTableIfExists('album_draft_comments');
  await knex.schema.dropTableIfExists('album_draft_approvals');
  await knex.schema.dropTableIfExists('album_draft_jobs');
  await knex.schema.dropTableIfExists('album_draft_revisions');
  await knex.schema.dropTableIfExists('album_drafts');
  if (await knex.schema.hasTable('feature_flags')) {
    await knex('feature_flags').where({ key: 'albumDrafts' }).del();
  }
};
