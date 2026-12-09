/**
 * Migration 394: reminders by WhatsApp.
 *
 * Meta only delivers business-initiated WhatsApp messages through templates
 * it approved, so every kind of message needs its own template name,
 * language and parameter order. The gallery-ready template keeps living on
 * `whatsapp_configs` (unchanged); every other kind gets a row here:
 *
 *   whatsapp_message_templates
 *     message_type      unique: event_reminder, portal_invitation_reminder,
 *                       custom_1..custom_3 (for the workflow block)
 *     template_name     the Meta template name
 *     template_language Meta language code; '' = message / system language
 *     template_params   JSON array of parameter keys, in {{1}}, {{2}}… order
 *     enabled           a type without an enabled row is never queued
 *
 * Consent, per customer: `customer_accounts.whatsapp_opt_in` (default off)
 * and `whatsapp_opt_in_at` (set when it is switched on). Nothing goes to a
 * customer by WhatsApp without both the opt-in and a phone number.
 *
 * Send-once stamps:
 *   events.event_reminder_whatsapp_sent_at   the reminder's WhatsApp copy
 *   customer_invitations.reminder_sent_at    the portal-invitation reminder
 *
 * Settings (all off by default):
 *   crm_event_reminders_whatsapp               also send the event reminder by WhatsApp
 *   crm_portal_invitation_reminder_days        remind N days after an unaccepted
 *                                              portal invitation; 0 = off
 *   crm_portal_invitation_reminder_email       the reminder by email (default on)
 *   crm_portal_invitation_reminder_whatsapp    the reminder by WhatsApp
 *
 * The reminder mail carries a live invitation link, so its type joins the
 * database guard that refuses unsealed account-recovery mail; the guards are
 * re-installed here so an existing install picks the new type up.
 *
 * hasTable/hasColumn-guarded and safe to re-run. down() drops what up() added;
 * the re-installed guards keep the type list of the running code.
 */

const SETTINGS = [
  { setting_key: 'crm_event_reminders_whatsapp', setting_value: JSON.stringify(false), setting_type: 'crm' },
  { setting_key: 'crm_portal_invitation_reminder_days', setting_value: JSON.stringify(0), setting_type: 'crm' },
  { setting_key: 'crm_portal_invitation_reminder_email', setting_value: JSON.stringify(true), setting_type: 'crm' },
  { setting_key: 'crm_portal_invitation_reminder_whatsapp', setting_value: JSON.stringify(false), setting_type: 'crm' },
];

const COLUMNS = [
  ['customer_accounts', 'whatsapp_opt_in', (t) => t.boolean('whatsapp_opt_in').notNullable().defaultTo(false)],
  ['customer_accounts', 'whatsapp_opt_in_at', (t) => t.timestamp('whatsapp_opt_in_at').nullable()],
  ['events', 'event_reminder_whatsapp_sent_at', (t) => t.timestamp('event_reminder_whatsapp_sent_at').nullable()],
  ['customer_invitations', 'reminder_sent_at', (t) => t.timestamp('reminder_sent_at').nullable()],
  // The customer a queued message belongs to, so erasure and a withdrawn
  // opt-in reach it by owner rather than by phone number (a number can change
  // or be shared). Null for the per-event gallery messages.
  ['whatsapp_queue', 'customer_account_id', (t) => { t.integer('customer_account_id').unsigned().nullable(); t.index(['customer_account_id']); }],
  // When a processor claimed the row ('sending'); a claim older than the
  // processor's lease is returned to 'pending' after a crash.
  ['whatsapp_queue', 'claimed_at', (t) => t.timestamp('claimed_at').nullable()],
];

async function refreshGuards(knex) {
  if (!(await knex.schema.hasTable('email_queue'))) return;
  const { installAccountRecoveryWriteGuards } = require('../../src/services/accountRecoveryStorageHardening');
  await installAccountRecoveryWriteGuards(knex);
}

exports.up = async function (knex) {
  if (!(await knex.schema.hasTable('whatsapp_message_templates'))) {
    await knex.schema.createTable('whatsapp_message_templates', (t) => {
      t.increments('id').primary();
      t.string('message_type', 50).notNullable().unique();
      t.string('template_name', 255).notNullable().defaultTo('');
      t.string('template_language', 20).notNullable().defaultTo('');
      t.text('template_params').notNullable().defaultTo('');
      t.boolean('enabled').notNullable().defaultTo(false);
      t.timestamp('updated_at').defaultTo(knex.fn.now());
    });
  }

  for (const [table, column, build] of COLUMNS) {
    if (await knex.schema.hasTable(table) && !(await knex.schema.hasColumn(table, column))) {
      await knex.schema.alterTable(table, build);
    }
  }

  if (await knex.schema.hasTable('app_settings')) {
    for (const s of SETTINGS) {
      const exists = await knex('app_settings').where('setting_key', s.setting_key).first();
      if (!exists) await knex('app_settings').insert({ ...s, updated_at: new Date().toISOString() });
    }
  }

  await refreshGuards(knex);
};

exports.down = async function (knex) {
  await knex.schema.dropTableIfExists('whatsapp_message_templates');
  for (const [table, column] of [...COLUMNS].reverse()) {
    if (await knex.schema.hasTable(table) && await knex.schema.hasColumn(table, column)) {
      await knex.schema.alterTable(table, (t) => { t.dropColumn(column); });
    }
  }
  if (await knex.schema.hasTable('app_settings')) {
    await knex('app_settings').whereIn('setting_key', SETTINGS.map((s) => s.setting_key)).del();
  }
  // SQLite rebuilds a table to drop a column, which drops its triggers.
  await refreshGuards(knex);
};
