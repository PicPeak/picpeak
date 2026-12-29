/**
 * The admin side menu and dashboard as each admin arranged them.
 *
 * A layout is up to three parts, every one optional:
 *   { main:      [{ id, hidden? }],              main menu, pinned pages included
 *     sections:  { clients: [{ id, hidden? }] }, pages inside a menu section
 *     dashboard: [{ id, hidden? }] }
 *
 * What the ids mean is the frontend's business (components/admin/adminLayout):
 * it merges a stored layout with the items it knows, so an item a layout does
 * not name still shows and one it does not know is ignored. A layout decides
 * order and visibility only. It grants nothing: every page and tile stays
 * behind its own route's permission and feature flag.
 */

const { db, logActivity } = require('../database/db');
const { getAppSetting } = require('../utils/appSettings');
const { ValidationError } = require('../utils/errors');
const logger = require('../utils/logger');

const DEFAULT_KEY = 'admin_ui_default_layout';
const ALWAYS_VISIBLE = 'settings';
const MAX_ITEMS = 200;
const ITEM_ID = /^[a-z0-9][a-z0-9.:_-]{0,79}$/i;
// The menu sections whose pages can be arranged: PAGE_SECTIONS in the
// frontend's components/admin/adminLayout/layout.ts.
const SECTIONS = ['sharing', 'clients', 'accounting', 'automation'];

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

function parseList(list, name) {
  if (!Array.isArray(list)) throw new ValidationError(`${name} must be a list`);
  if (list.length > MAX_ITEMS) throw new ValidationError(`${name} has more than ${MAX_ITEMS} items`);
  const seen = new Set();
  return list.map((entry) => {
    if (!isObject(entry) || typeof entry.id !== 'string' || !ITEM_ID.test(entry.id)) {
      throw new ValidationError(`${name} has an item without a valid id`);
    }
    if (entry.hidden !== undefined && typeof entry.hidden !== 'boolean') {
      throw new ValidationError(`${name}: hidden must be true or false`);
    }
    if (seen.has(entry.id)) throw new ValidationError(`${name} lists ${entry.id} twice`);
    seen.add(entry.id);
    return entry.hidden ? { id: entry.id, hidden: true } : { id: entry.id };
  });
}

/** The layout with only its known parts, or a ValidationError. */
function parseLayout(input) {
  if (!isObject(input)) throw new ValidationError('A layout must be an object');
  const layout = {};
  if (input.main !== undefined) {
    layout.main = parseList(input.main, 'main');
    if (layout.main.some((entry) => entry.id === ALWAYS_VISIBLE && entry.hidden)) {
      throw new ValidationError('Settings cannot be hidden');
    }
  }
  if (input.sections !== undefined) {
    if (!isObject(input.sections)) throw new ValidationError('sections must be an object');
    // Others are dropped, not refused: a layout restored from a newer version
    // keeps the parts this one knows.
    const keys = SECTIONS.filter((key) => input.sections[key] !== undefined);
    layout.sections = Object.fromEntries(keys.map((key) => [key, parseList(input.sections[key], key)]));
  }
  if (input.dashboard !== undefined) layout.dashboard = parseList(input.dashboard, 'dashboard');
  return layout;
}

// A stored layout this version cannot read must not take the menu down with
// it: it counts as none, and the admin can save or reset over it.
function readStored(value, what) {
  if (value === null || value === undefined) return null;
  try {
    return parseLayout(typeof value === 'string' ? JSON.parse(value) : value);
  } catch (error) {
    logger.warn(`Ignoring the stored ${what} layout: ${error.message}`);
    return null;
  }
}

async function mergeStored(trx, { table, key, column, extra = {}, layout, what }) {
  // The row first, so that two first saves meet on it instead of one failing.
  await trx(table).insert({ ...key, ...extra, [column]: '{}', updated_at: new Date().toISOString() }).onConflict(Object.keys(key)).ignore();
  const query = trx(table).where(key).first();
  if (trx.client.config.client === 'pg') query.forUpdate();
  const stored = readStored((await query)[column], what) || {};
  const next = { ...stored, ...layout };
  if (stored.sections || layout.sections) next.sections = { ...stored.sections, ...layout.sections };
  await trx(table).where(key).update({ [column]: JSON.stringify(parseLayout(next)), updated_at: new Date().toISOString() });
}

class AdminLayoutService {
  async getLayouts(adminId) {
    const [row, stored] = await Promise.all([
      db('admin_ui_layouts').where({ admin_user_id: adminId }).first(),
      getAppSetting(DEFAULT_KEY),
    ]);
    return { own: readStored(row?.layout, `admin ${adminId}`), default: readStored(stored, 'default') };
  }

  /**
   * Save the lists `input` has and keep the others as stored, so another tab
   * or another admin who changed a different list is not overwritten.
   */
  async saveOwn(adminId, input) {
    const layout = parseLayout(input);
    await db.transaction((trx) => mergeStored(trx, {
      table: 'admin_ui_layouts', key: { admin_user_id: adminId }, column: 'layout', layout, what: `admin ${adminId}`,
    }));
    return this.getLayouts(adminId);
  }

  async resetOwn(adminId) {
    await db('admin_ui_layouts').where({ admin_user_id: adminId }).del();
    return this.getLayouts(adminId);
  }

  async saveDefault(admin, input) {
    const layout = parseLayout(input);
    await db.transaction((trx) => mergeStored(trx, {
      table: 'app_settings', key: { setting_key: DEFAULT_KEY }, column: 'setting_value', extra: { setting_type: 'admin_ui' }, layout, what: 'default',
    }));
    await this.logDefaultChange(admin, 'saved');
    return this.getLayouts(admin.id);
  }

  async resetDefault(admin) {
    await db('app_settings').where({ setting_key: DEFAULT_KEY }).del();
    await this.logDefaultChange(admin, 'reset');
    return this.getLayouts(admin.id);
  }

  // Everyone without a layout of their own sees the change, so it is logged
  // like the other installation settings.
  logDefaultChange(admin, action) {
    return logActivity('general_settings_updated', { setting: DEFAULT_KEY, action }, null,
      { type: 'admin', id: admin.id, name: admin.username });
  }
}

module.exports = new AdminLayoutService();
