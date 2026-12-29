/**
 * Admin → Statistics Routes, mounted at /api/admin/statistics.
 *
 *   GET /years         every year with figures, for the year comparison
 *   GET /reminder      goal reminder settings and the admins that can get it
 *   PUT /reminder      save them
 *   PUT /goals/:year   revenue goal, profit goal and holidays of a year
 *   GET /              one year by month, with the year before beside it
 *
 * Behind the Accounting master flag and its `financialStatistics` sub-flag.
 * Reading needs bills.view AND accounting.view (revenue and costs in one
 * answer), changing goals accounting.manage. The service also asks for the
 * complete CRM view, as the tax report does: a scoped admin gets 403
 * CRM_COMPLETE_VIEW_REQUIRED instead of a partial total.
 */

const express = require('express');
const { query, param, body } = require('express-validator');
const { adminAuth } = require('../middleware/auth');
const { requirePermission } = require('../middleware/permissions');
const { requireFeatureFlag } = require('../middleware/requireFeatureFlag');
const { handleAsync, validateRequest, successResponse } = require('../utils/routeHelpers');
const statistics = require('../services/financialStatisticsService');
const goalReminder = require('../services/goalReminderService');

const router = express.Router();
router.use(adminAuth);
router.use(requireFeatureFlag('accounting', 'ACCOUNTING_DISABLED'));
router.use(requireFeatureFlag('financialStatistics', 'STATISTICS_DISABLED'));
router.use(requirePermission('bills.view'));
router.use(requirePermission('accounting.view'));

const currencyRule = query('currency').optional({ values: 'falsy' }).matches(/^[A-Za-z]{3}$/);
const yearRange = { min: 2000, max: 2100 };
const amountRule = (field) => body(field).optional({ values: 'null' }).isInt({ min: 0, max: 1e13 }).toInt();

router.get('/years', [currencyRule], handleAsync(async (req, res) => {
  validateRequest(req);
  return successResponse(res, await statistics.getYears({ currency: req.query.currency }));
}));

router.get('/reminder', handleAsync(async (_req, res) =>
  successResponse(res, await goalReminder.getReminderSettings())));

router.put('/reminder', requirePermission('accounting.manage'),
  [body('enabled').isBoolean({ strict: true }), body('adminIds').isArray({ max: 200 }), body('adminIds.*').isInt({ min: 1 }).toInt()],
  handleAsync(async (req, res) => {
    validateRequest(req);
    return successResponse(res, await goalReminder.saveReminderSettings(req.body, req.admin));
  }));

router.put('/goals/:year', requirePermission('accounting.manage'),
  [param('year').isInt(yearRange).toInt(), amountRule('revenueGoalMinor'), amountRule('profitGoalMinor'),
    // A goal is saved whole: a field left out would otherwise clear it.
    body(['revenueGoalMinor', 'profitGoalMinor', 'holidays']).exists(), body('holidays').isArray({ max: 100 })],
  handleAsync(async (req, res) => {
    validateRequest(req);
    return successResponse(res, { goal: await statistics.saveGoal(Number(req.params.year), req.body, req.admin) });
  }));

router.get('/', [query('year').optional({ values: 'falsy' }).isInt(yearRange), currencyRule],
  handleAsync(async (req, res) => {
    validateRequest(req);
    return successResponse(res, await statistics.getYear({ year: req.query.year, currency: req.query.currency }));
  }));

module.exports = router;
