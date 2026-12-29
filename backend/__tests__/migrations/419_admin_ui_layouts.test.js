'use strict';

process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-secret-at-least-32-characters-long!!';

const { bootCrmDb } = require('../integration/helpers/crmDb');
const { decodeSettingValue } = require('../helpers/settingValue');
const migration = require('../../migrations/core/419_admin_ui_layouts');

const KEY = 'admin_ui_default_layout';
let db; let cleanup;

beforeAll(async () => { ({ db, cleanup } = await bootCrmDb()); });
afterAll(async () => { await cleanup(); });

const store = (key, value) => db('app_settings').insert({ setting_key: key, setting_value: JSON.stringify(value), setting_type: 'general' });
const defaultLayout = async () => {
  const row = await db('app_settings').where({ setting_key: KEY }).first();
  return row ? decodeSettingValue(db, row.setting_value) : null;
};

describe('migration 419_admin_ui_layouts', () => {
  beforeEach(async () => {
    await migration.down(db);
    await db('app_settings').where('setting_key', 'like', 'crm_overview_show_%').del();
  });

  it('stores no default when no tile was switched off', async () => {
    await store('crm_overview_show_revenue', true);
    await migration.up(db);
    expect(await db.schema.hasTable('admin_ui_layouts')).toBe(true);
    expect(await defaultLayout()).toBeNull();
  });

  it('hides exactly the tiles that were switched off', async () => {
    await store('crm_overview_show_revenue', false);
    await store('crm_overview_show_outstanding', true);
    await store('crm_overview_show_invoices', false);
    await migration.up(db);
    expect(await defaultLayout()).toEqual({ dashboard: [
      { id: 'crm-revenue-month', hidden: true }, { id: 'crm-revenue-quarter', hidden: true },
      { id: 'crm-revenue-year', hidden: true }, { id: 'crm-invoices', hidden: true },
    ] });
  });

  it('runs twice without touching a default saved since', async () => {
    await store('crm_overview_show_quotes', false);
    await migration.up(db);
    await db('app_settings').where({ setting_key: KEY }).update({ setting_value: JSON.stringify({ dashboard: [] }) });
    await migration.up(db);
    expect(await defaultLayout()).toEqual({ dashboard: [] });
  });

  it('down removes the table and the default and leaves the old switches', async () => {
    await store('crm_overview_show_quotes', false);
    await migration.up(db);
    await migration.down(db);
    await migration.down(db);
    expect(await db.schema.hasTable('admin_ui_layouts')).toBe(false);
    expect(await defaultLayout()).toBeNull();
    const old = await db('app_settings').where({ setting_key: 'crm_overview_show_quotes' }).first();
    expect(decodeSettingValue(db, old.setting_value)).toBe(false);
    await migration.up(db);
  });
});
