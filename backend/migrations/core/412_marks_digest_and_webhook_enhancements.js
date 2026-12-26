'use strict';

/**
 * Migration 412: Marks-changed debounced digest, upload batch notification dedup,
 * and webhook PII exclusion + preset metadata (#2893).
 */

exports.up = async function up(knex) {
  if (await knex.schema.hasTable('event_feedback_settings')) {
    const hasNotifyMarksChanged = await knex.schema.hasColumn('event_feedback_settings', 'notify_marks_changed');
    const hasNotifyMarksDelay = await knex.schema.hasColumn('event_feedback_settings', 'notify_marks_delay_seconds');
    if (!hasNotifyMarksChanged || !hasNotifyMarksDelay) {
      await knex.schema.alterTable('event_feedback_settings', (table) => {
        if (!hasNotifyMarksChanged) {
          table.boolean('notify_marks_changed').notNullable().defaultTo(false);
        }
        if (!hasNotifyMarksDelay) {
          table.integer('notify_marks_delay_seconds').notNullable().defaultTo(120);
        }
      });
    }
  }

  if (!(await knex.schema.hasTable('guest_mark_snapshots'))) {
    await knex.schema.createTable('guest_mark_snapshots', (table) => {
      table.increments('id').primary();
      table.integer('event_id').unsigned().notNullable()
        .references('id').inTable('events').onDelete('CASCADE').index();
      table.integer('guest_id').unsigned().nullable()
        .references('id').inTable('gallery_guests').onDelete('SET NULL').index();
      table.string('guest_identifier', 128).notNullable();
      table.string('guest_name', 255).nullable();
      table.text('marked_photo_ids').notNullable().defaultTo('[]');
      table.string('last_changed_at', 64).nullable().index();
      table.string('last_notified_at', 64).nullable();
      table.string('claim_token', 64).nullable();
      table.string('claimed_at', 64).nullable();
      table.string('created_at', 64).notNullable();
      table.string('updated_at', 64).notNullable();

      table.unique(['event_id', 'guest_identifier'], 'uq_guest_mark_snapshots_event_viewer');
    });
  }

  if (!(await knex.schema.hasTable('upload_batch_notifications'))) {
    await knex.schema.createTable('upload_batch_notifications', (table) => {
      table.string('upload_id', 128).primary();
      table.integer('event_id').unsigned().notNullable()
        .references('id').inTable('events').onDelete('CASCADE').index();
      table.string('notified_at', 64).notNullable();
    });
  }

  if (await knex.schema.hasTable('webhooks')) {
    const hasExcludePii = await knex.schema.hasColumn('webhooks', 'exclude_pii');
    const hasPreset = await knex.schema.hasColumn('webhooks', 'preset');
    if (!hasExcludePii || !hasPreset) {
      await knex.schema.alterTable('webhooks', (table) => {
        if (!hasExcludePii) {
          table.boolean('exclude_pii').notNullable().defaultTo(false);
        }
        if (!hasPreset) {
          table.string('preset', 32).nullable();
        }
      });
    }
  }
};

exports.down = async function down(knex) {
  await knex.schema.dropTableIfExists('upload_batch_notifications');
  await knex.schema.dropTableIfExists('guest_mark_snapshots');

  if (await knex.schema.hasTable('webhooks')) {
    const hasExcludePii = await knex.schema.hasColumn('webhooks', 'exclude_pii');
    const hasPreset = await knex.schema.hasColumn('webhooks', 'preset');
    if (hasExcludePii || hasPreset) {
      await knex.schema.alterTable('webhooks', (table) => {
        if (hasExcludePii) table.dropColumn('exclude_pii');
        if (hasPreset) table.dropColumn('preset');
      });
    }
  }

  if (await knex.schema.hasTable('event_feedback_settings')) {
    const hasNotifyMarksChanged = await knex.schema.hasColumn('event_feedback_settings', 'notify_marks_changed');
    const hasNotifyMarksDelay = await knex.schema.hasColumn('event_feedback_settings', 'notify_marks_delay_seconds');
    if (hasNotifyMarksChanged || hasNotifyMarksDelay) {
      await knex.schema.alterTable('event_feedback_settings', (table) => {
        if (hasNotifyMarksChanged) table.dropColumn('notify_marks_changed');
        if (hasNotifyMarksDelay) table.dropColumn('notify_marks_delay_seconds');
      });
    }
  }
};
