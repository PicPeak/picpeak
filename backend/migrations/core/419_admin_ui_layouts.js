'use strict';

/**
 * Migration 419: each admin's own side menu and dashboard.
 *
 * One row per admin who saved a layout; no row means the installation's
 * default, and no default means the built-in order. The rows are part of the
 * portable .picpeak export like every other table.
 *
 * The installation-wide default is the `admin_ui_default_layout` setting. The
 * four "Dashboard CRM overview" switches of Settings > CRM become part of it
 * here: a tile somebody switched off starts out hidden, so no dashboard
 * changes on upgrade. The old switch rows stay where they are, unread, so
 * down() leaves the previous version exactly what it had.
 *
 * Also runs again on the next start after a restore of an archive older than
 * this migration: the archive's settings replaced the default, and its
 * switches are carried over then.
 *
 * The FK cascades on PostgreSQL; SQLite runs without PRAGMA foreign_keys, so
 * the admin hard delete (userManagementService.js) removes the row itself.
 */

const DEFAULT_KEY = 'admin_ui_default_layout';

// Old switch -> the dashboard items it showed (frontend dashboardItems.ts).
const SWITCHES = [
  ['crm_overview_show_revenue', ['crm-revenue-month', 'crm-revenue-quarter', 'crm-revenue-year']],
  ['crm_overview_show_outstanding', ['crm-outstanding']],
  ['crm_overview_show_quotes', ['crm-quotes']],
  ['crm_overview_show_invoices', ['crm-invoices']],
];

// As GET /public/settings read them: only an explicit false hid a tile.
function isOff(value) {
  if (typeof value !== 'string') return value === false;
  try {
    return JSON.parse(value) === false;
  } catch (_) {
    return false;
  }
}

async function carryOverSwitches(knex) {
  if (!(await knex.schema.hasTable('app_settings'))) return;
  if (await knex('app_settings').where({ setting_key: DEFAULT_KEY }).first()) return;
  const rows = await knex('app_settings').whereIn('setting_key', SWITCHES.map(([key]) => key));
  const off = new Set(rows.filter((row) => isOff(row.setting_value)).map((row) => row.setting_key));
  if (!off.size) return;
  // Only the hidden tiles: an item a layout does not name keeps its built-in
  // place and stays visible.
  const dashboard = SWITCHES.filter(([key]) => off.has(key))
    .flatMap(([, ids]) => ids.map((id) => ({ id, hidden: true })));
  await knex('app_settings').insert({
    setting_key: DEFAULT_KEY,
    setting_value: JSON.stringify({ dashboard }),
    setting_type: 'admin_ui',
    updated_at: knex.fn.now(),
  });
}

exports.up = async function up(knex) {
  if (await knex.schema.hasTable('admin_users') && !(await knex.schema.hasTable('admin_ui_layouts'))) {
    await knex.schema.createTable('admin_ui_layouts', (t) => {
      t.increments('id').primary();
      t.integer('admin_user_id').notNullable().unique()
        .references('id').inTable('admin_users').onDelete('CASCADE');
      // JSON, shape checked by adminLayoutService.
      t.text('layout').notNullable();
      t.timestamp('updated_at').defaultTo(knex.fn.now());
    });
  }
  await carryOverSwitches(knex);
};

exports.down = async function down(knex) {
  await knex.schema.dropTableIfExists('admin_ui_layouts');
  if (await knex.schema.hasTable('app_settings')) {
    await knex('app_settings').where({ setting_key: DEFAULT_KEY }).del();
  }
};
