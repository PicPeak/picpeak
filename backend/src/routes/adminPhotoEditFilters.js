/**
 * The photo editor's filters (issue 2619): film looks as 3D LUTs, shared by
 * every admin with photos.edit, behind the photoEditor feature flag
 * (photoEditFilters.js says how they are stored and why an edit keeps its
 * look whatever happens to its filter later).
 *
 *   GET    /                 the filters: built in (hidden ones marked) and the studio's
 *   GET    /luts/:hash       a LUT by its hash ({ size, data }: base64 16-bit RGB), what the editor previews with
 *   POST   /                 { name, params }: the light and colour of an edit saved as a filter
 *   POST   /import           { cube, name? }: an Adobe/Resolve .cube file (3D)
 *   GET    /:id/cube         the filter as a .cube file
 *   GET    /:id/usage        how many photos and presets use it now
 *   PUT    /:id              { name?, default_amount? } (the studio's filters)
 *   PUT    /:id/lut          { cube }: another LUT for the filter; photos saved with the old one keep it
 *   DELETE /:id              the studio's filters; built-ins are hidden in the editor settings instead
 */

const express = require('express');
const { logActivity } = require('../database/db');
const { adminAuth } = require('../middleware/auth');
const { requirePermission } = require('../middleware/permissions');
const { requireFeatureFlag } = require('../middleware/requireFeatureFlag');
const { errorResponse } = require('../utils/routeHelpers');
const math = require('../utils/photoEditMath');
const filters = require('../services/photoEditFilters');

const router = express.Router();
router.use(adminAuth, requireFeatureFlag('photoEditor'), requirePermission('photos.edit'));

const actor = (req) => ({ type: 'admin', id: req.admin.id, name: req.admin.username });

/**
 * The studio's filter of the URL that `req.admin` may change, or null once
 * answered (404; 400 for a built-in; 403 unless its creator or settings.edit).
 */
async function ownFilter(req, res) {
  const filter = await filters.findFilter(req.params.id);
  if (!filter) {
    res.status(404).json({ error: 'Filter not found' });
    return null;
  }
  if (filter.builtin) {
    res.status(400).json({ error: 'A built-in filter cannot be changed or deleted; it can be hidden' });
    return null;
  }
  if (!(await filters.mayManage(req.admin, filter.created_by))) {
    res.status(403).json({ error: 'Only the admin who made this filter, or one who may change the settings, can change it' });
    return null;
  }
  return filter;
}

router.get('/', async (req, res) => {
  try {
    // What each admin may change: their own filters, or all of the studio's with settings.edit; built-ins none (they are hidden in the settings).
    const all = await require('../middleware/permissions').userHasAnyPermission(req.admin.id, ['settings.edit']);
    const list = await filters.listFilters();
    res.json({ filters: list.map((filter) => ({ ...filter, can_manage: !filter.builtin && (all || filter.created_by === Number(req.admin.id)) })) });
  } catch (error) {
    errorResponse(res, error, 500, 'Failed to load the filters');
  }
});

router.get('/luts/:hash', async (req, res) => {
  try {
    const lut = await filters.lutForHash(req.params.hash);
    if (!lut) return res.status(404).json({ error: 'LUT not found' });
    const bytes = Buffer.alloc(lut.data.length * 2);
    for (let i = 0; i < lut.data.length; i++) bytes.writeUInt16LE(Math.round(lut.data[i] * 65535), i * 2);
    // Named by its content: it never changes.
    res.set('Cache-Control', 'private, max-age=31536000, immutable');
    res.json({ hash: req.params.hash, size: lut.size, data: bytes.toString('base64') });
  } catch (error) {
    errorResponse(res, error, 500, 'Failed to load the LUT');
  }
});

router.post('/', async (req, res) => {
  try {
    const name = filters.cleanName(req.body?.name);
    if (!name) return res.status(400).json({ error: 'A filter needs a name' });
    const { params, error } = math.validateEditParams(req.body?.params);
    if (error) return res.status(400).json({ error });
    const refused = await filters.filterRefusal(params);
    if (refused) return res.status(400).json({ error: refused });
    const baked = await filters.bakeLook(params);
    const filter = await filters.createFilter({ name, ...baked, source: 'look', adminId: req.admin.id });
    await logActivity('photo_edit_filter_created', { filter_id: filter.id, source: 'look' }, null, actor(req));
    res.status(201).json(filter);
  } catch (error) {
    if (error.status === 409) return res.status(409).json({ error: error.message });
    errorResponse(res, error, 500, 'Failed to save the filter');
  }
});

router.post('/import', async (req, res) => {
  try {
    const parsed = filters.parseCube(req.body?.cube);
    if (parsed.error) return res.status(400).json({ error: parsed.error });
    const name = filters.cleanName(req.body?.name) || parsed.title;
    if (!name) return res.status(400).json({ error: 'A filter needs a name: the file has no TITLE' });
    const filter = await filters.createFilter({ name, size: parsed.size, values: parsed.values, source: 'cube', adminId: req.admin.id });
    await logActivity('photo_edit_filter_created', { filter_id: filter.id, source: 'cube', size: parsed.size }, null, actor(req));
    res.status(201).json(filter);
  } catch (error) {
    if (error.status === 409) return res.status(409).json({ error: error.message });
    errorResponse(res, error, 500, 'Failed to import the filter');
  }
});

router.get('/:id/cube', async (req, res) => {
  try {
    const filter = await filters.findFilter(req.params.id);
    if (!filter) return res.status(404).json({ error: 'Filter not found' });
    const lut = await filters.lutForHash(filter.lut);
    if (!lut) return res.status(404).json({ error: 'LUT not found' });
    const base = filter.name.replace(/[^\p{L}\p{N} _-]+/gu, '').trim().replace(/\s+/g, '-') || 'filter';
    res.set({
      'Content-Type': 'text/plain; charset=utf-8',
      'Content-Disposition': `attachment; filename="${base.replace(/[^\x20-\x7e]/g, '_')}.cube"; filename*=UTF-8''${encodeURIComponent(base)}.cube`,
      'X-Content-Type-Options': 'nosniff',
    });
    res.send(filters.cubeText(filter.name, lut));
  } catch (error) {
    errorResponse(res, error, 500, 'Failed to export the filter');
  }
});

router.get('/:id/usage', async (req, res) => {
  try {
    const filter = await filters.findFilter(req.params.id);
    if (!filter) return res.status(404).json({ error: 'Filter not found' });
    res.json(await filters.usageOf(filter, req.admin));
  } catch (error) {
    errorResponse(res, error, 500, 'Failed to count the filter’s uses');
  }
});

router.put('/:id', async (req, res) => {
  try {
    const filter = await ownFilter(req, res);
    if (!filter) return;
    const change = {};
    if (req.body?.name !== undefined) {
      change.name = filters.cleanName(req.body.name);
      if (!change.name) return res.status(400).json({ error: 'A filter needs a name' });
    }
    if (req.body?.default_amount !== undefined) {
      change.defaultAmount = filters.cleanAmount(req.body.default_amount);
      if (!change.defaultAmount) return res.status(400).json({ error: 'default_amount must be a whole number from 1 to 100' });
    }
    const updated = await filters.updateFilter(filter.id, change);
    const changed = [['name', 'name'], ['defaultAmount', 'default_amount']].filter(([key]) => change[key] !== undefined).map(([, name]) => name);
    if (changed.length) await logActivity('photo_edit_filter_updated', { filter_id: filter.id, changed }, null, actor(req));
    res.json(updated);
  } catch (error) {
    errorResponse(res, error, 500, 'Failed to update the filter');
  }
});

router.put('/:id/lut', async (req, res) => {
  try {
    const filter = await ownFilter(req, res);
    if (!filter) return;
    const parsed = filters.parseCube(req.body?.cube);
    if (parsed.error) return res.status(400).json({ error: parsed.error });
    const updated = await filters.replaceLut(filter.id, parsed);
    await logActivity('photo_edit_filter_replaced', { filter_id: filter.id, size: parsed.size }, null, actor(req));
    res.json(updated);
  } catch (error) {
    if (error.status === 409) return res.status(409).json({ error: error.message });
    errorResponse(res, error, 500, 'Failed to replace the filter’s LUT');
  }
});

router.delete('/:id', async (req, res) => {
  try {
    const filter = await ownFilter(req, res);
    if (!filter) return;
    await filters.deleteFilter(filter.id);
    await logActivity('photo_edit_filter_deleted', { filter_id: filter.id }, null, actor(req));
    res.status(204).end();
  } catch (error) {
    errorResponse(res, error, 500, 'Failed to delete the filter');
  }
});

module.exports = router;
