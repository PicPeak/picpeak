/**
 * The photo editor's studio settings (issue 2619): one set for the whole
 * install, the same for every admin (Settings, Editor). Developing RAW
 * uploads keeps its own app setting (photoEdits.AUTO_DEVELOP_SETTING, read
 * on every upload); the rest is one JSON value:
 *
 *   offer_duplicate  the save button offers "Save as duplicate"     (true)
 *   raw_notice       an undeveloped RAW says so on the stage       (true)
 *   filmstrip        the filmstrip shows for an admin who has not
 *                    chosen yet (each admin's choice is their own)  (true)
 *   compare          how the editor opens: after only, or a before
 *                    and after mode                                ('after')
 *   shortcuts        the commands given other keys than the defaults
 *                    (utils/photoEditorKeys.js)                    ({})
 *                    (read with shortcut_notes: the commands that lost a
 *                    default key to a stored one, and to which)
 *   hidden_filters   built-in filters the studio does not offer
 *                    (photoEditFilters.js)                         ([])
 */

const { db } = require('../database/db');
const { getAppSetting, parseSettingValue, upsertAppSetting } = require('../utils/appSettings');
const { validateShortcuts, resolveStoredShortcuts } = require('../utils/photoEditorKeys');

const SETTINGS_KEY = 'photo_editor_settings';
const COMPARE_MODES = ['after', 'before', 'side-lr', 'split-lr', 'side-tb', 'split-tb'];
const DEFAULTS = Object.freeze({
  offer_duplicate: true, raw_notice: true, filmstrip: true, compare: 'after', shortcuts: Object.freeze({}), hidden_filters: Object.freeze([]),
});
const builtinIds = () => require('../constants/photoEditFilters.json').filters.map((filter) => filter.id);
const SWITCHES = ['offer_duplicate', 'raw_notice', 'filmstrip'];

/** The stored value read leniently: what no longer validates falls back to its default. */
function fromStored(raw) {
  const stored = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const settings = { ...DEFAULTS };
  for (const name of SWITCHES) if (typeof stored[name] === 'boolean') settings[name] = stored[name];
  if (COMPARE_MODES.includes(stored.compare)) settings.compare = stored.compare;
  // Command by command: a stored key that clashes with a default an upgrade
  // added keeps; the new command goes without it, said in shortcut_notes.
  const keys = resolveStoredShortcuts(stored.shortcuts ?? null);
  settings.shortcuts = keys.shortcuts;
  settings.shortcut_notes = keys.notes;
  settings.hidden_filters = Array.isArray(stored.hidden_filters) ? builtinIds().filter((id) => stored.hidden_filters.includes(id)) : [];
  return settings;
}

/** The settings of the JSON value (all but auto_develop_raw). */
async function storedSettings() {
  return fromStored(await getAppSetting(SETTINGS_KEY, null));
}

async function readSettings() {
  const { autoDevelopEnabled } = require('./photoEdits');
  return { ...(await storedSettings()), auto_develop_raw: await autoDevelopEnabled() };
}

/**
 * A change as a client sends it: any of the settings, each checked. Returns
 * `{ changes }` or `{ error, conflict? }`.
 */
function validateChange(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return { error: 'The settings must be an object' };
  const known = [...SWITCHES, 'compare', 'shortcuts', 'hidden_filters', 'auto_develop_raw'];
  const unknown = Object.keys(body).find((name) => !known.includes(name));
  if (unknown) return { error: `Unknown editor setting: ${unknown.slice(0, 40)}` };
  const changes = {};
  for (const name of [...SWITCHES, 'auto_develop_raw']) {
    if (body[name] === undefined) continue;
    if (typeof body[name] !== 'boolean') return { error: `${name} must be true or false` };
    changes[name] = body[name];
  }
  if (body.compare !== undefined) {
    if (!COMPARE_MODES.includes(body.compare)) return { error: `compare must be one of ${COMPARE_MODES.join(', ')}` };
    changes.compare = body.compare;
  }
  if (body.hidden_filters !== undefined) {
    const ids = builtinIds();
    if (!Array.isArray(body.hidden_filters) || body.hidden_filters.some((id) => !ids.includes(id))) {
      return { error: 'hidden_filters must list built-in filters' };
    }
    changes.hidden_filters = ids.filter((id) => body.hidden_filters.includes(id));
  }
  if (body.shortcuts !== undefined) {
    const keys = validateShortcuts(body.shortcuts);
    if (keys.error) return keys;
    changes.shortcuts = keys.shortcuts;
  }
  return { changes };
}

/**
 * Store a validated change; returns the settings as they now are. The JSON
 * value is read and written in one transaction: the row is made first if
 * it is missing, then locked (PostgreSQL; SQLite runs one writer at a time
 * on its single connection), so overlapping changes of different settings
 * all survive (the settings tab saves each switch as it is flipped).
 */
async function writeSettings(changes) {
  const { AUTO_DEVELOP_SETTING } = require('./photoEdits');
  const { auto_develop_raw: autoDevelop, ...rest } = changes;
  if (autoDevelop !== undefined) await upsertAppSetting(AUTO_DEVELOP_SETTING, JSON.stringify(autoDevelop), 'boolean');
  if (Object.keys(rest).length) {
    await db.transaction(async (trx) => {
      const updatedAt = new Date().toISOString();
      await trx('app_settings').insert({ setting_key: SETTINGS_KEY, setting_value: JSON.stringify({}), setting_type: 'json', updated_at: updatedAt })
        .onConflict('setting_key').ignore();
      const read = trx('app_settings').where({ setting_key: SETTINGS_KEY });
      if (trx.client.config.client === 'pg') read.forUpdate();
      const row = await read.first('setting_value');
      // The notes are worked out on each read, not stored.
      const { shortcut_notes: _notes, ...now } = fromStored(parseSettingValue(row?.setting_value ?? null));
      await trx('app_settings').where({ setting_key: SETTINGS_KEY })
        .update({ setting_value: JSON.stringify({ ...now, ...rest }), setting_type: 'json', updated_at: updatedAt });
    });
  }
  return readSettings();
}

module.exports = { SETTINGS_KEY, DEFAULTS, COMPARE_MODES, storedSettings, readSettings, validateChange, writeSettings };
