/**
 * Admin → the caller's own side menu and dashboard layout, and the
 * installation's default for everyone without one. Mounted at
 * /api/admin/ui-layout.
 *
 * Every admin arranges their own (always the caller's, no id in the path);
 * the default is an installation setting and takes settings.edit.
 */

const express = require('express');
const { adminAuth } = require('../middleware/auth');
const { requirePermission } = require('../middleware/permissions');
const { handleAsync, successResponse } = require('../utils/routeHelpers');
const adminLayoutService = require('../services/adminLayoutService');

const router = express.Router();
router.use(adminAuth);

router.get('/', handleAsync(async (req, res) => {
  successResponse(res, await adminLayoutService.getLayouts(req.admin.id));
}));

// PATCH: the lists in the body replace the stored ones, the rest stays.
router.patch('/', handleAsync(async (req, res) => {
  successResponse(res, await adminLayoutService.saveOwn(req.admin.id, req.body));
}));

router.delete('/', handleAsync(async (req, res) => {
  successResponse(res, await adminLayoutService.resetOwn(req.admin.id));
}));

router.patch('/default', requirePermission('settings.edit'), handleAsync(async (req, res) => {
  successResponse(res, await adminLayoutService.saveDefault(req.admin, req.body));
}));

router.delete('/default', requirePermission('settings.edit'), handleAsync(async (req, res) => {
  successResponse(res, await adminLayoutService.resetDefault(req.admin));
}));

module.exports = router;
