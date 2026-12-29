'use strict';
const router = require('express').Router();
const { adminAuth } = require('../middleware/auth');
const { requirePermission, requireSuperAdmin, userHasAllPermissions } = require('../middleware/permissions');
const { requireFeatureFlag } = require('../middleware/requireFeatureFlag');
const { requireEventOwner, canLinkCrmToEvent } = require('../middleware/ownership');
const { handleAsync } = require('../utils/routeHelpers');
const { db } = require('../database/db');
const { AppError, ConflictError, ForbiddenError, NotFoundError } = require('../utils/errors');
const P = require('../services/printSales/profiles');
const O = require('../services/printSales/orders');
const LC = require('../services/printSales/labConnections');
const LE = require('../services/printSales/labEvents');
const G = require('../services/albumProducts/library');
const V = require('../services/albumProducts/validation');
const { pipeline } = require('stream/promises');
const { formatBoolean } = require('../utils/dbCompat');
const fulfilment = () => require('../services/printSales/fulfilment').createService({ db, storage: require('../services/storage').getStorage() });
const labSubmissions = () => require('../services/printSales/labSubmissions').createService({ db, storage: require('../services/storage').getStorage() });
const permissions = (...names) => requirePermission(names, { requireAll: true });
const downloadStatus = () => require('../services/printSales/downloadStatus').createService(db);
const requirePrintSales = requireFeatureFlag('printSales');
const requirePrintLabApi = requireFeatureFlag('printLabApi');
const { requirePrintSalesFlags } = require('../services/printSales/flags');
router.use(adminAuth, (req, res, next) => { res.set('Cache-Control', 'private, no-store'); next(); });
router.get('/settings', permissions('products.view'), handleAsync(async (_req, res) => {
  const cat = await P.catalogue(db);
  res.json({ ...await P.settings(db), products: cat.products.filter(p => p.typeId).map(p => G.resolve(p, cat)),
    presets: await db('quote_line_item_presets').where({ is_active: formatBoolean(true), price_mode: 'fixed' })
      .select('id', 'name', 'product_id', 'currency', 'vat_code') });
}));
router.put('/settings', ...requirePrintSalesFlags(),
  permissions('products.manage', 'bills.manage'), handleAsync(async (req, res) => {
    const result = await P.save(db, req.body);
    await require('../database/db').logActivity('print_settings_updated', { revision: result.revision }, null, { type: 'admin', id: req.admin.id });
    res.json(result);
  }));
router.get('/events/:eventId', requireEventOwner, permissions('products.view'), handleAsync(async (req, res) => {
  const e = Number.isSafeInteger(Number(req.params.eventId)) && await db('events').where({ id: Number(req.params.eventId) }).first();
  if (!e) throw new NotFoundError('Gallery');
  res.json({ enabled: require('../utils/galleryLifecycle').isTrue(e.print_sales_enabled) });
}));
router.put('/events/:eventId', requireEventOwner, ...requirePrintSalesFlags(),
  permissions('products.configure', 'bills.manage', 'customers.edit'), handleAsync(async (req, res) => {
    if (typeof req.body?.enabled !== 'boolean') throw new AppError('Choose whether gallery ordering is enabled', 400);
    const event = Number.isSafeInteger(Number(req.params.eventId)) && await db('events').where({ id: Number(req.params.eventId) }).first('id', 'created_by');
    if (!event) throw new NotFoundError('Gallery');
    // Orders invoice under the event, so the CRM rule applies, not event access.
    if (!canLinkCrmToEvent(req.admin, event)) throw new ForbiddenError('Only the gallery owner can run print ordering for this gallery');
    const update = { print_sales_enabled: formatBoolean(req.body.enabled) };
    if (req.body.enabled) {
      // Billing stays with the gallery's owner, whoever flips the switch.
      update.print_sales_admin_id = event.created_by ?? req.admin.id;
      if (!await userHasAllPermissions(update.print_sales_admin_id, ['bills.manage', 'customers.edit']))
        throw new ConflictError('The gallery owner needs billing and customer permissions to take print orders');
    }
    await db('events').where({ id: event.id }).update(update);
    res.json({ enabled: req.body.enabled });
  }));
router.get('/orders', permissions('products.view', 'bills.view', 'customers.view'), handleAsync(async (req, res) => {
  const query = db('print_sales_orders').orderBy('created_at', 'desc');
  if (req.admin.roleName !== 'super_admin') query.where({ created_by_admin_id: req.admin.id });
  const offset = Math.max(0, Math.min(100000, Number(req.query.offset) || 0));
  const rows = await query.limit(50).offset(offset);
  const summaries = await LE.loadOrderLabSummaries(db, rows);
  const ordersService = O.application();
  res.json({ orders: rows.map(row => ordersService.shape(row, summaries.get(row.id) || null)) });
}));
router.get('/orders/:id', permissions('products.view', 'bills.view', 'customers.view'), handleAsync(async (req, res) => {
  const row = await fulfilment().order(req.params.id, req.admin);
  const summaries = await LE.loadOrderLabSummaries(db, [row]);
  res.json(O.application().shape(row, summaries.get(row.id) || null));
}));
router.post('/orders/:id/actions', permissions('products.configure', 'bills.manage', 'customers.edit'), (req, res, next) => {
  // Closing retained orders must remain possible for customer erasure when
  // sales are off. Fulfilment still enforces ownership and native billing.
  if (req.body?.action === 'cancel' || req.body?.action === 'resolve') return next();
  return requirePrintSales(req, res, next);
}, handleAsync(async (req, res) => {
  const result = await require('../services/activeApplicationWork').track('manual print fulfilment', () => fulfilment().action(req.params.id, req.admin, req.body));
  const row = await fulfilment().order(req.params.id, req.admin);
  const summaries = await LE.loadOrderLabSummaries(db, [row]);
  res.json({ ...O.application().shape(row, summaries.get(row.id) || null), ...(result?.repair ? { repair: result.repair } : {}) });
}));
router.post('/orders/:id/files/:kind/downloads', requirePrintSales, permissions('products.configure', 'bills.manage', 'customers.view'), handleAsync(async (req, res) => {
  const result = await require('../services/activeApplicationWork').track('print download status preparation', async () => {
    await fulfilment().downloadMetadata(req.params.id, req.admin, req.params.kind);
    return downloadStatus().create(req.params.id, req.admin, req.params.kind);
  });
  res.status(201).json(result);
}));
router.get('/orders/:id/files/:kind/downloads/:downloadId', requirePrintSales, permissions('products.configure', 'bills.manage', 'customers.view'), handleAsync(async (req, res) => {
  await fulfilment().order(req.params.id, req.admin);
  res.json(await downloadStatus().read(req.params.downloadId, req.params.id, req.admin, req.params.kind));
}));
router.get('/orders/:id/files/:kind', requirePrintSales, permissions('products.configure', 'bills.manage', 'customers.view'), handleAsync(async (req, res) => {
  V.uuid(req.params.id);
  if (req.method === 'HEAD') {
    const { asset } = await fulfilment().downloadMetadata(req.params.id, req.admin, req.params.kind);
    res.type(req.params.kind === 'pack' ? 'application/zip' : 'application/pdf')
      .attachment(`print-${req.params.id}.${req.params.kind === 'pack' ? 'zip' : 'pdf'}`);
    res.set('Content-Length', String(asset.size)); return res.end();
  }
  const controller = new AbortController();
  const status = downloadStatus(), downloadId = req.query.downloadId;
  const abort = () => { if (!res.writableFinished) controller.abort(); };
  res.once('close', abort);
  try {
    await require('../services/activeApplicationWork').track('print supplier file download', async () => {
      if (downloadId !== undefined) await status.start(downloadId, req.params.id, req.admin, req.params.kind);
      try {
        await fulfilment().download(req.params.id, req.admin, req.params.kind, async (stream, size) => {
          await status.update(downloadId, 'downloading');
          const pack = req.params.kind === 'pack';
          res.type(pack ? 'application/zip' : 'application/pdf').attachment(`print-${req.params.id}.${pack ? 'zip' : 'pdf'}`);
          res.set('Content-Length', String(size));
          await pipeline(stream, res, { signal: controller.signal });
        }, { signal: controller.signal });
        await status.update(downloadId, 'complete');
      } catch (error) {
        await status.update(downloadId, 'failed', error);
        throw error;
      }
    });
  } finally { res.removeListener('close', abort); }
}));

// ---- Print Lab API Connections (Phase 2, gated by printLabApi flag) ----
router.get('/connection-options', requirePrintLabApi,
  permissions('products.configure', 'bills.manage', 'customers.edit'), handleAsync(async (_req, res) => {
    res.json({ connections: await LC.listConnectionOptions(db) });
  }));
router.get('/connections', requirePrintLabApi, requireSuperAdmin(), handleAsync(async (_req, res) => {
  res.json({ connections: await LC.listConnections(db) });
}));
router.get('/connections/:id', requirePrintLabApi, requireSuperAdmin(), handleAsync(async (req, res) => {
  res.json(await LC.getConnection(db, req.params.id));
}));
router.post('/connections', requirePrintLabApi, requireSuperAdmin(), handleAsync(async (req, res) => {
  const connection = await LC.createConnection(db, req.body, req.admin);
  await require('../database/db').logActivity('print_lab_connection_created',
    { connectionId: connection.id, mode: connection.mode, secretSource: connection.secretSource },
    null, { type: 'admin', id: req.admin.id });
  res.status(201).json(connection);
}));
router.put('/connections/:id', requirePrintLabApi, requireSuperAdmin(), handleAsync(async (req, res) => {
  const connection = await LC.updateConnection(db, req.params.id, req.body);
  await require('../database/db').logActivity('print_lab_connection_updated',
    { connectionId: connection.id, mode: connection.mode, status: connection.status },
    null, { type: 'admin', id: req.admin.id });
  res.json(connection);
}));
router.post('/connections/:id/disable', requirePrintLabApi, requireSuperAdmin(), handleAsync(async (req, res) => {
  const connection = await LC.disableConnection(db, req.params.id);
  await require('../database/db').logActivity('print_lab_connection_disabled',
    { connectionId: connection.id, mode: connection.mode },
    null, { type: 'admin', id: req.admin.id });
  res.json(connection);
}));
router.post('/connections/:id/reactivate', requirePrintLabApi, requireSuperAdmin(), handleAsync(async (req, res) => {
  const connection = await LC.reactivateConnection(db, req.params.id);
  await require('../database/db').logActivity('print_lab_connection_reactivated',
    { connectionId: connection.id, mode: connection.mode },
    null, { type: 'admin', id: req.admin.id });
  res.json(connection);
}));
router.post('/connections/:id/test', requirePrintLabApi, requireSuperAdmin(), handleAsync(async (req, res) => {
  const result = await LC.testConnection(db, req.params.id);
  await require('../database/db').logActivity('print_lab_connection_tested',
    { connectionId: req.params.id, ok: result.ok },
    null, { type: 'admin', id: req.admin.id });
  res.json(result);
}));
router.get('/connections/:id/mappings', requirePrintLabApi, permissions('products.view'), handleAsync(async (req, res) => {
  res.json({ mappings: await LC.listMappings(db, req.params.id) });
}));
router.put('/connections/:id/mappings', requirePrintLabApi, permissions('products.manage', 'bills.manage'), handleAsync(async (req, res) => {
  const mapping = await LC.upsertMapping(db, req.params.id, req.body);
  await require('../database/db').logActivity('print_lab_mapping_saved',
    { connectionId: req.params.id, mappingId: mapping.id, profileId: mapping.profileId, profileRevision: mapping.profileRevision },
    null, { type: 'admin', id: req.admin.id });
  res.json(mapping);
}));
router.delete('/connections/:id/mappings/:mappingId', requirePrintLabApi, permissions('products.manage', 'bills.manage'), handleAsync(async (req, res) => {
  const result = await LC.deleteMapping(db, req.params.id, req.params.mappingId);
  await require('../database/db').logActivity('print_lab_mapping_deleted',
    { connectionId: req.params.id, mappingId: req.params.mappingId },
    null, { type: 'admin', id: req.admin.id });
  res.json(result);
}));
router.delete('/connections/:id/mappings', requirePrintLabApi, permissions('products.manage', 'bills.manage'), handleAsync(async (req, res) => {
  const mappingId = req.body?.id || req.query?.id;
  if (!mappingId) throw new AppError('Mapping id is required', 400);
  const result = await LC.deleteMapping(db, req.params.id, mappingId);
  await require('../database/db').logActivity('print_lab_mapping_deleted',
    { connectionId: req.params.id, mappingId },
    null, { type: 'admin', id: req.admin.id });
  res.json(result);
}));

// ---- Print Lab API Submissions (Phase 3) ----
router.get('/orders/:id/lab', requirePrintLabApi, permissions('products.view', 'bills.view', 'customers.view'), handleAsync(async (req, res) => {
  res.json(await labSubmissions().listForOrder(req.params.id, req.admin));
}));
router.post('/orders/:id/lab-quote', requirePrintSales, requirePrintLabApi,
  permissions('products.configure', 'bills.manage', 'customers.edit'), handleAsync(async (req, res) => {
    const quote = await require('../services/activeApplicationWork').track('print lab quote', () =>
      labSubmissions().requestQuote(req.params.id, req.admin, { connectionId: req.body?.connectionId }));
    res.status(201).json(quote);
  }));
router.post('/orders/:id/lab-release', requirePrintSales, requirePrintLabApi,
  permissions('products.configure', 'bills.manage', 'customers.edit'), handleAsync(async (req, res) => {
    const submission = await require('../services/activeApplicationWork').track('print lab release', () =>
      labSubmissions().releaseOrder(req.params.id, req.admin, {
        connectionId: req.body?.connectionId,
        mode: req.body?.mode,
        quoteId: req.body?.quoteId,
        approvedTotalMinor: req.body?.approvedTotalMinor,
        approvedCurrency: req.body?.approvedCurrency,
        artworkVersion: req.body?.artworkVersion,
        ttlMs: req.body?.ttlMs,
        req,
      }));
    res.status(201).json(submission);
  }));
router.post('/orders/:id/lab-reconcile', requirePrintLabApi,
  permissions('products.configure', 'bills.manage', 'customers.edit'), handleAsync(async (req, res) => {
    const submission = await require('../services/activeApplicationWork').track('print lab reconcile', () =>
      labSubmissions().reconcileOrder(req.params.id, req.admin));
    res.json(submission);
  }));
router.post('/orders/:id/lab-artwork-reissue', requirePrintLabApi,
  permissions('products.configure', 'bills.manage', 'customers.edit'), handleAsync(async (req, res) => {
    const result = await require('../services/activeApplicationWork').track('print lab artwork reissue', () =>
      labSubmissions().reissueArtwork(req.params.id, req.admin, {
        submissionId: req.body?.submissionId,
        ttlMs: req.body?.ttlMs,
        req,
      }));
    res.json(result);
  }));
router.post('/orders/:id/lab-cancel', requirePrintLabApi,
  permissions('products.configure', 'bills.manage', 'customers.edit'), handleAsync(async (req, res) => {
    const result = await require('../services/activeApplicationWork').track('print lab cancel', () =>
      labSubmissions().cancelOrder(req.params.id, req.admin, {
        submissionId: req.body?.submissionId,
        reason: req.body?.reason,
      }));
    res.json(result);
  }));
router.post('/orders/:id/lab-resolve', requirePrintLabApi, requireSuperAdmin(),
  handleAsync(async (req, res) => {
    const submission = await require('../services/activeApplicationWork').track('print lab resolve', () =>
      labSubmissions().resolveSubmission(req.params.id, req.admin, {
        submissionId: req.body?.submissionId,
        note: req.body?.note,
      }));
    res.json(submission);
  }));

module.exports = router;
