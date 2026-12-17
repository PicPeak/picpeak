'use strict';
/**
 * Migration 400: Two-way external calendar sync for client booking (#2405).
 *
 * Adds a provider-agnostic schema (`booking_calendar_connections` and
 * `booking_external_calendars`) starting with the open-standard CalDAV driver
 * (Apple iCloud, Fastmail, Nextcloud, Radicale, etc.) and ready for Google /
 * Microsoft drivers in follow-up PRs, plus write-back tracking columns on
 * `booking_requests` for loop prevention and event updates/deletions.
 *
 * Additive and idempotent on both SQLite and PostgreSQL.
 */

exports.up = async function up(knex) {
  if (!(await knex.schema.hasTable('booking_calendar_connections'))) {
    await knex.schema.createTable('booking_calendar_connections', (t) => {
      t.increments('id').primary();
      t.string('provider', 32).notNullable().defaultTo('caldav');
      t.string('name', 120).notNullable();
      t.text('server_url').nullable();
      t.string('username', 255).nullable();
      t.text('credentials_encrypted').nullable();
      t.boolean('allow_private_network').notNullable().defaultTo(false);
      t.boolean('enabled').notNullable().defaultTo(true);
      t.boolean('fail_closed').notNullable().defaultTo(true);
      t.string('write_back_mode', 24).notNullable().defaultTo('accepted');
      t.timestamp('last_check_at').nullable();
      t.text('last_error').nullable();
      t.integer('created_by').nullable();
      t.timestamp('created_at').notNullable();
      t.timestamp('updated_at').notNullable();
    });
  }

  if (!(await knex.schema.hasTable('booking_external_calendars'))) {
    await knex.schema.createTable('booking_external_calendars', (t) => {
      t.increments('id').primary();
      t.integer('connection_id')
        .notNullable()
        .references('id')
        .inTable('booking_calendar_connections')
        .onDelete('CASCADE');
      t.text('external_id').notNullable();
      t.string('display_name', 255).notNullable();
      t.string('color', 32).nullable();
      t.boolean('check_conflicts').notNullable().defaultTo(true);
      t.boolean('write_target').notNullable().defaultTo(false);
      t.boolean('read_only').notNullable().defaultTo(false);
      t.string('ctag', 255).nullable();
      t.timestamp('created_at').notNullable();
      t.timestamp('updated_at').notNullable();
      t.unique(['connection_id', 'external_id']);
      t.index(['connection_id'], 'idx_booking_ext_cal_conn');
    });
  }

  if (await knex.schema.hasTable('booking_requests')) {
    const cols = [
      ['external_calendar_id', (t) => t.integer('external_calendar_id').nullable()],
      ['external_event_uid', (t) => t.string('external_event_uid', 255).nullable()],
      ['external_event_href', (t) => t.text('external_event_href').nullable()],
      ['external_event_etag', (t) => t.string('external_event_etag', 255).nullable()],
      ['external_sync_error', (t) => t.text('external_sync_error').nullable()],
    ];
    for (const [name, add] of cols) {
      if (!(await knex.schema.hasColumn('booking_requests', name))) {
        await knex.schema.alterTable('booking_requests', add);
      }
    }
  }
};

exports.down = async function down(knex) {
  if (await knex.schema.hasTable('booking_requests')) {
    const cols = [
      'external_calendar_id',
      'external_event_uid',
      'external_event_href',
      'external_event_etag',
      'external_sync_error',
    ];
    for (const name of cols) {
      if (await knex.schema.hasColumn('booking_requests', name)) {
        await knex.schema.alterTable('booking_requests', (t) => t.dropColumn(name));
      }
    }
  }
  if (await knex.schema.hasTable('booking_external_calendars')) {
    await knex.schema.dropTable('booking_external_calendars');
  }
  if (await knex.schema.hasTable('booking_calendar_connections')) {
    await knex.schema.dropTable('booking_calendar_connections');
  }
};
