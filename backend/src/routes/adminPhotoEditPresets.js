/**
 * The studio's photo editor presets (issue 2619): named edits every admin
 * with photos.edit can apply, behind the photoEditor feature flag. The params
 * are validated as strictly as a saved edit (photoEditMath).
 *
 *   GET    /settings   the editor's studio settings (photoEditorSettings.js)
 *   PUT    /settings   any of them: { auto_develop_raw, offer_duplicate, raw_notice, filmstrip, compare, shortcuts }
 *   GET    /        the presets, by name
 *   POST   /        { name, params }
 *   PUT    /:id     { name?, params? }
 *   DELETE /:id
 */

const express = require('express');
const { db, logActivity } = require('../database/db');
const { adminAuth } = require('../middleware/auth');
const { requirePermission } = require('../middleware/permissions');
const { requireFeatureFlag } = require('../middleware/requireFeatureFlag');
const { parsePositiveInt32 } = require('../utils/parsers');
const { errorResponse } = require('../utils/routeHelpers');
const math = require('../utils/photoEditMath');

const router = express.Router();
const MAX_PRESETS = 200;
const NAME_MAX = math.LIMITS.presetName;

router.use(adminAuth, requireFeatureFlag('photoEditor'));

const actor = (req) => ({ type: 'admin', id: req.admin.id, name: req.admin.username });

/** A name as stored: trimmed, control characters out, at most NAME_MAX; null when nothing is left. */
function cleanName(raw) {
  if (typeof raw !== 'string') return null;
  // eslint-disable-next-line no-control-regex
  const name = raw.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, NAME_MAX);
  return name || null;
}

const toPayload = (row, canManage) => ({
  id: row.id,
  name: row.name,
  params: math.parseStoredParams(row.params) || { ...math.DEFAULT_PARAMS },
  created_by: row.created_by_admin_id == null ? null : Number(row.created_by_admin_id),
  // Its creator or settings.edit may rename, change and delete it; everyone with photos.edit applies it.
  can_manage: Boolean(canManage),
});
const filters = () => require('../services/photoEditFilters');
// The preset of the URL that `req.admin` may change, or null once answered (404, 403).
async function managedPreset(req, res) {
  const id = parsePositiveInt32(req.params.id);
  const row = id ? await db('photo_edit_presets').where({ id }).first() : null;
  if (!row) {
    res.status(404).json({ error: 'Preset not found' });
    return null;
  }
  if (!(await filters().mayManage(req.admin, row.created_by_admin_id))) {
    res.status(403).json({ error: 'Only the admin who made this preset, or one who may change the settings, can change it' });
    return null;
  }
  return row;
}

// The settings are read by the editor (its keys, what saving offers) and by
// Settings › Editor, so either right opens them; the presets below are photo
// editing and take photos.edit.
router.get('/settings', requirePermission(['photos.edit', 'settings.view']), async (req, res) => {
  try {
    res.json(await require('../services/photoEditorSettings').readSettings());
  } catch (error) {
    errorResponse(res, error, 500, 'Failed to load the editor settings');
  }
});

// The studio's editor settings: the keys, what saving offers, developing
// every RAW upload (server CPU). Global, so they take settings.edit.
router.put('/settings', requirePermission('settings.edit'), async (req, res) => {
  try {
    const settings = require('../services/photoEditorSettings');
    const { changes, error, conflict, reserved } = settings.validateChange(req.body);
    if (error) return res.status(400).json({ error, ...(conflict ? { conflict } : {}), ...(reserved ? { reserved } : {}) });
    const saved = await settings.writeSettings(changes);
    await logActivity('photo_editor_settings_updated', { changed: Object.keys(changes) }, null, actor(req));
    res.json(saved);
  } catch (error) {
    errorResponse(res, error, 500, 'Failed to save the editor settings');
  }
});

router.use(requirePermission('photos.edit'));

router.get('/', async (req, res) => {
  try {
    const rows = await db('photo_edit_presets').orderBy('name', 'asc').orderBy('id', 'asc');
    const all = await require('../middleware/permissions').userHasAnyPermission(req.admin.id, ['settings.edit']);
    res.json({ presets: rows.map((row) => toPayload(row, all || Number(row.created_by_admin_id) === Number(req.admin.id))) });
  } catch (error) {
    errorResponse(res, error, 500, 'Failed to load the presets');
  }
});

router.post('/', async (req, res) => {
  try {
    const name = cleanName(req.body?.name);
    if (!name) return res.status(400).json({ error: 'A preset needs a name' });
    const { params, error } = math.validateEditParams(req.body?.params);
    if (error) return res.status(400).json({ error });
    const filterRefused = await require('../services/photoEditFilters').filterRefusal(params);
    if (filterRefused) return res.status(400).json({ error: filterRefused });
    const now = new Date().toISOString();
    // Counted and inserted under one lock: requests at once cannot go past the cap.
    const id = await db.transaction(async (trx) => {
      await filters().lockTable(trx, 'photo_edit_presets');
      const count = Number((await trx('photo_edit_presets').count('id as count').first()).count);
      if (count >= MAX_PRESETS) return null;
      const inserted = await trx('photo_edit_presets').insert({
        name, params: math.canonicalJson(math.presetParams(params)), created_by_admin_id: req.admin.id, created_at: now, updated_at: now,
      }).returning('id');
      return typeof inserted[0] === 'object' ? inserted[0].id : inserted[0];
    });
    if (id === null) return res.status(409).json({ error: `At most ${MAX_PRESETS} presets` });
    await logActivity('photo_edit_preset_created', { preset_id: id }, null, actor(req));
    res.status(201).json(toPayload(await db('photo_edit_presets').where({ id }).first(), true));
  } catch (error) {
    errorResponse(res, error, 500, 'Failed to save the preset');
  }
});

router.put('/:id', async (req, res) => {
  try {
    const row = await managedPreset(req, res);
    if (!row) return;
    const { id } = row;
    const update = { updated_at: new Date().toISOString() };
    if (req.body?.name !== undefined) {
      const name = cleanName(req.body.name);
      if (!name) return res.status(400).json({ error: 'A preset needs a name' });
      update.name = name;
    }
    if (req.body?.params !== undefined) {
      const { params, error } = math.validateEditParams(req.body.params);
      if (error) return res.status(400).json({ error });
      const filterRefused = await require('../services/photoEditFilters').filterRefusal(params);
      if (filterRefused) return res.status(400).json({ error: filterRefused });
      update.params = math.canonicalJson(math.presetParams(params));
    }
    await db('photo_edit_presets').where({ id }).update(update);
    const changed = ['name', 'params'].filter((key) => update[key] !== undefined);
    if (changed.length) await logActivity('photo_edit_preset_updated', { preset_id: id, changed }, null, actor(req));
    res.json(toPayload(await db('photo_edit_presets').where({ id }).first(), true));
  } catch (error) {
    errorResponse(res, error, 500, 'Failed to update the preset');
  }
});

router.delete('/:id', async (req, res) => {
  try {
    const row = await managedPreset(req, res);
    if (!row) return;
    const { id } = row;
    const deleted = await db('photo_edit_presets').where({ id }).del();
    if (!deleted) return res.status(404).json({ error: 'Preset not found' });
    await logActivity('photo_edit_preset_deleted', { preset_id: id }, null, actor(req));
    res.status(204).end();
  } catch (error) {
    errorResponse(res, error, 500, 'Failed to delete the preset');
  }
});

module.exports = router;
