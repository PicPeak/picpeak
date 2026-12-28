/**
 * Admin endpoints for managing outbound webhooks (#327). Mirrors
 * adminApiTokens.js — same permission gates, same "secret shown once"
 * pattern.
 *
 * Routes mounted under /api/admin/webhooks:
 *   GET    /                                — list
 *   POST   /                                — create (returns plaintext secret once)
 *   GET    /:id                             — detail (no secret)
 *   PUT    /:id                             — update name/url/events/active
 *   DELETE /:id                             — delete (cascades to deliveries)
 *   POST   /:id/test                        — fire a synthetic delivery now
 *   GET    /:id/deliveries                  — list deliveries (paginated, filter)
 *   GET    /:id/deliveries/:deliveryId      — delivery detail (payload+response)
 *   POST   /:id/deliveries/:deliveryId/replay — re-enqueue a delivery
 */

const express = require('express');
const { body, query, validationResult } = require('express-validator');
const { safeValidationErrors } = require('../utils/routeHelpers');
const { db, logActivity } = require('../database/db');
const { adminAuth } = require('../middleware/auth');
const { requirePermission, userHasAnyPermission } = require('../middleware/permissions');

// Delivery payloads carry the gallery share link of the event. settings.view
// can read the delivery log, but only settings.integrations — the permission
// that manages webhooks and can replay a delivery — sees those links.
const SHARE_LINK_KEYS = new Set(['share_token', 'share_url', 'share_link', 'client_share_token']);
function maskShareLinks(value) {
  if (Array.isArray(value)) return value.map(maskShareLinks);
  if (!value || typeof value !== 'object') return value;
  const out = {};
  for (const [key, inner] of Object.entries(value)) {
    out[key] = SHARE_LINK_KEYS.has(key) && inner != null ? '••••••' : maskShareLinks(inner);
  }
  return out;
}
// Migration 174: webhooks are an integration surface. Mutations require the
// dedicated `settings.integrations` perm (split out of the old catch-all
// `settings.edit`); reads allow either the general `settings.view` or the
// integration perm so a role scoped to integrations can still read them.
const { validateExternalUrlAsync } = require('../utils/networkValidation');
const webhookService = require('../services/webhookService');
const logger = require('../utils/logger');
const { redactAddresses } = require('../utils/recipientRedaction');
const { formatBoolean } = require('../utils/dbCompat');

const router = express.Router();

const ALLOW_PRIVATE_URLS = process.env.WEBHOOK_ALLOW_PRIVATE_URLS === 'true';
const WEBHOOK_PRESETS = ['custom', 'ntfy', 'telegram', 'whatsapp', 'slack', 'discord'];

function publicWebhook(row) {
  if (!row) return null;
  return {
    id: row.id,
    name: row.name,
    url: row.url,
    events: typeof row.events === 'string' ? safeJson(row.events, []) : (row.events || []),
    active: row.active,
    secret_preview: row.secret_preview,
    filter: typeof row.filter === 'string' ? safeJson(row.filter, {}) : (row.filter || {}),
    template: row.template || null,
    exclude_pii: row.exclude_pii === true || row.exclude_pii === 1,
    preset: row.preset || null,
    created_by: row.created_by,
    created_at: row.created_at,
    updated_at: row.updated_at,
    last_success_at: row.last_success_at,
    last_failure_at: row.last_failure_at,
  };
}

function safeJson(s, fallback) {
  try { return JSON.parse(s); } catch { return fallback; }
}

// ─── List ────────────────────────────────────────────────────────────────
router.get('/', adminAuth, requirePermission(['settings.view', 'settings.integrations']), async (req, res) => {
  try {
    const rows = await db('webhooks')
      .leftJoin('admin_users', 'admin_users.id', 'webhooks.created_by')
      .select(
        'webhooks.*',
        'admin_users.username as owner_username'
      )
      .orderBy('webhooks.created_at', 'desc');
    res.json(rows.map((r) => ({
      ...publicWebhook(r),
      owner_username: r.owner_username,
    })));
  } catch (err) {
    logger.error('webhooks list failed', { error: err.message });
    res.status(500).json({ error: 'Failed to list webhooks' });
  }
});

// ─── Create ──────────────────────────────────────────────────────────────
router.post(
  '/',
  adminAuth,
  requirePermission('settings.integrations'),
  [
    body('name').isString().trim().isLength({ min: 1, max: 100 }),
    body('url').isString().isLength({ max: 2048 }).custom(async (url) => {
      if (ALLOW_PRIVATE_URLS) return true;
      const check = await validateExternalUrlAsync(url);
      if (!check.valid) throw new Error(check.error);
      return true;
    }),
    body('events').isArray({ min: 1 }).custom((arr) => {
      const ok = arr.every((e) => webhookService.EVENT_TYPES.includes(e));
      if (!ok) throw new Error(`events must be a subset of: ${webhookService.EVENT_TYPES.join(', ')}`);
      return true;
    }),
    body('active').optional().isBoolean(),
    body('filter').optional().custom((v) => {
      if (v == null) return true;
      if (typeof v !== 'object' || Array.isArray(v)) {
        throw new Error('filter must be an object of dot-path → value pairs');
      }
      return true;
    }),
    body('template').optional({ nullable: true }).custom((v) => {
      const check = webhookService.validateTemplate(v);
      if (!check.valid) throw new Error(check.error);
      return true;
    }),
    body('exclude_pii').optional().isBoolean(),
    body('preset').optional({ nullable: true }).isIn(WEBHOOK_PRESETS),
  ],
  async (req, res) => {
    try {
      const errors = validationResult(req);
      if (!errors.isEmpty()) return res.status(400).json({ errors: safeValidationErrors(errors) });

      const { name, url, events, active = true, filter, template, exclude_pii = false, preset = null } = req.body;
      const { plaintext, preview } = webhookService.generateSecret();

      const insertResult = await db('webhooks').insert({
        name,
        url,
        secret: plaintext,
        secret_preview: preview,
        events: JSON.stringify(events),
        active,
        filter: JSON.stringify(filter || {}),
        template: template || null,
        exclude_pii: formatBoolean(Boolean(exclude_pii)),
        preset: preset || null,
        created_by: req.admin.id,
      }).returning('id');
      const id = insertResult[0]?.id || insertResult[0];
      require('../services/marksDigestService').clearSelectionChangedWebhookCache();

      await logActivity('webhook_created', { name, events }, null, {
        type: 'admin', id: req.admin.id, name: req.admin.username,
      });

      const row = await db('webhooks').where({ id }).first();
      res.status(201).json({
        ...publicWebhook(row),
        secret: plaintext,
        notice: 'Save this signing secret now — it will not be shown again.',
      });
    } catch (err) {
      logger.error('webhooks create failed', { error: err.message });
      res.status(500).json({ error: 'Failed to create webhook' });
    }
  }
);

// ─── Detail ──────────────────────────────────────────────────────────────
router.get('/:id', adminAuth, requirePermission(['settings.view', 'settings.integrations']), async (req, res) => {
  try {
    const row = await db('webhooks').where({ id: req.params.id }).first();
    if (!row) return res.status(404).json({ error: 'Webhook not found' });
    res.json(publicWebhook(row));
  } catch (err) {
    logger.error('webhooks detail failed', { error: err.message });
    res.status(500).json({ error: 'Failed to load webhook' });
  }
});

// ─── Update ──────────────────────────────────────────────────────────────
router.put(
  '/:id',
  adminAuth,
  requirePermission('settings.integrations'),
  [
    body('name').optional().isString().trim().isLength({ min: 1, max: 100 }),
    body('url').optional().isString().isLength({ max: 2048 }).custom(async (url) => {
      if (ALLOW_PRIVATE_URLS) return true;
      const check = await validateExternalUrlAsync(url);
      if (!check.valid) throw new Error(check.error);
      return true;
    }),
    body('events').optional().isArray({ min: 1 }).custom((arr) => {
      const ok = arr.every((e) => webhookService.EVENT_TYPES.includes(e));
      if (!ok) throw new Error(`events must be a subset of: ${webhookService.EVENT_TYPES.join(', ')}`);
      return true;
    }),
    body('active').optional().isBoolean(),
    body('filter').optional().custom((v) => {
      if (v == null) return true;
      if (typeof v !== 'object' || Array.isArray(v)) {
        throw new Error('filter must be an object of dot-path → value pairs');
      }
      return true;
    }),
    body('template').optional({ nullable: true }).custom((v) => {
      const check = webhookService.validateTemplate(v);
      if (!check.valid) throw new Error(check.error);
      return true;
    }),
    body('exclude_pii').optional().isBoolean(),
    body('preset').optional({ nullable: true }).isIn(WEBHOOK_PRESETS),
  ],
  async (req, res) => {
    try {
      const errors = validationResult(req);
      if (!errors.isEmpty()) return res.status(400).json({ errors: safeValidationErrors(errors) });

      const row = await db('webhooks').where({ id: req.params.id }).first();
      if (!row) return res.status(404).json({ error: 'Webhook not found' });

      const updates = { updated_at: new Date() };
      if ('name' in req.body) updates.name = req.body.name;
      if ('url' in req.body) updates.url = req.body.url;
      if ('events' in req.body) updates.events = JSON.stringify(req.body.events);
      if ('active' in req.body) updates.active = req.body.active;
      if ('filter' in req.body) updates.filter = JSON.stringify(req.body.filter || {});
      if ('template' in req.body) updates.template = req.body.template || null;
      if ('exclude_pii' in req.body) updates.exclude_pii = formatBoolean(Boolean(req.body.exclude_pii));
      if ('preset' in req.body) updates.preset = req.body.preset || null;

      await db('webhooks').where({ id: req.params.id }).update(updates);
      require('../services/marksDigestService').clearSelectionChangedWebhookCache();
      const updated = await db('webhooks').where({ id: req.params.id }).first();

      await logActivity('webhook_updated', { changes: Object.keys(updates) }, null, {
        type: 'admin', id: req.admin.id, name: req.admin.username,
      });

      res.json(publicWebhook(updated));
    } catch (err) {
      logger.error('webhooks update failed', { error: err.message });
      res.status(500).json({ error: 'Failed to update webhook' });
    }
  }
);

// ─── Delete ──────────────────────────────────────────────────────────────
router.delete('/:id', adminAuth, requirePermission('settings.integrations'), async (req, res) => {
  try {
    const row = await db('webhooks').where({ id: req.params.id }).first();
    if (!row) return res.status(404).json({ error: 'Webhook not found' });
    await db('webhooks').where({ id: req.params.id }).delete();
    require('../services/marksDigestService').clearSelectionChangedWebhookCache();
    await logActivity('webhook_deleted', { name: row.name }, null, {
      type: 'admin', id: req.admin.id, name: req.admin.username,
    });
    res.json({ id: Number(req.params.id), deleted: true });
  } catch (err) {
    logger.error('webhooks delete failed', { error: err.message });
    res.status(500).json({ error: 'Failed to delete webhook' });
  }
});

// ─── Send test event ─────────────────────────────────────────────────────
router.post(
  '/:id/test',
  adminAuth,
  requirePermission('settings.integrations'),
  [body('event_type').optional().isIn(webhookService.EVENT_TYPES)],
  async (req, res) => {
    try {
      const errors = validationResult(req);
      if (!errors.isEmpty()) return res.status(400).json({ errors: safeValidationErrors(errors) });

      const row = await db('webhooks').where({ id: req.params.id }).first();
      if (!row) return res.status(404).json({ error: 'Webhook not found' });
      if (!row.active) return res.status(400).json({ error: 'Webhook is disabled' });

      const eventType = req.body.event_type || (() => {
        const subscribed = typeof row.events === 'string' ? safeJson(row.events, []) : (row.events || []);
        return subscribed[0] || 'event.published';
      })();

      // Fire a synthetic event WITHOUT writing to webhooks table — the test
      // bypasses subscription matching by enqueueing a delivery directly.
      const result = await webhookService.enqueueForWebhook(row.id, eventType, {
        test: true,
        fired_by: req.admin.username,
        webhook_id: row.id,
      });
      if (!result.enqueued) {
        return res.status(500).json({ error: 'Failed to enqueue test event' });
      }

      res.status(202).json({ enqueued: true, event_type: eventType });
    } catch (err) {
      logger.error('webhook test failed', { error: err.message });
      res.status(500).json({ error: 'Failed to enqueue test event' });
    }
  }
);

// ─── List deliveries ─────────────────────────────────────────────────────
router.get(
  '/:id/deliveries',
  adminAuth,
  requirePermission(['settings.view', 'settings.integrations']),
  [
    query('status').optional().isIn(['pending', 'success', 'failed']),
    query('page').optional().isInt({ min: 1 }),
    query('limit').optional().isInt({ min: 1, max: 100 }),
  ],
  async (req, res) => {
    try {
      const errors = validationResult(req);
      if (!errors.isEmpty()) return res.status(400).json({ errors: safeValidationErrors(errors) });

      const webhookId = req.params.id;
      const exists = await db('webhooks').where({ id: webhookId }).first();
      if (!exists) return res.status(404).json({ error: 'Webhook not found' });

      const page = parseInt(req.query.page || '1', 10);
      const limit = parseInt(req.query.limit || '25', 10);
      const offset = (page - 1) * limit;

      let q = db('webhook_deliveries').where({ webhook_id: webhookId });
      if (req.query.status) q = q.where({ status: req.query.status });

      const totalRow = await q.clone().count('id as count').first();
      const total = parseInt(totalRow?.count || 0, 10);

      const rows = await q
        .select(
          'id', 'event_type', 'attempt_count', 'status', 'response_status',
          'latency_ms', 'next_retry_at', 'created_at', 'completed_at', 'last_error'
        )
        .orderBy('created_at', 'desc')
        .limit(limit)
        .offset(offset);
      // The error may quote a customer's address (customers.view data).
      const deliveries = (await userHasAnyPermission(req.admin.id, ['customers.view']))
        ? rows
        : rows.map((row) => ({ ...row, last_error: redactAddresses(row.last_error) }));

      res.json({ deliveries, pagination: { page, limit, total } });
    } catch (err) {
      logger.error('deliveries list failed', { error: err.message });
      res.status(500).json({ error: 'Failed to list deliveries' });
    }
  }
);

// ─── Delivery detail ─────────────────────────────────────────────────────
router.get(
  '/:id/deliveries/:deliveryId',
  adminAuth,
  requirePermission(['settings.view', 'settings.integrations']),
  async (req, res) => {
    try {
      const row = await db('webhook_deliveries')
        .where({ id: req.params.deliveryId, webhook_id: req.params.id })
        .first();
      if (!row) return res.status(404).json({ error: 'Delivery not found' });
      const payload = typeof row.payload === 'string' ? safeJson(row.payload, row.payload) : row.payload;
      const mayManage = req.admin?.roleName === 'super_admin'
        || await userHasAnyPermission(req.admin.id, ['settings.integrations']);
      const shown = { ...row, payload: mayManage ? payload : maskShareLinks(payload) };
      // A payload can carry a customer's address (event.customer_email), and
      // the receiver's answer or the error may quote it: customers.view data.
      if (await userHasAnyPermission(req.admin.id, ['customers.view'])) return res.json(shown);
      res.json({
        ...shown,
        payload: redactAddresses(shown.payload),
        response_body: redactAddresses(row.response_body),
        last_error: redactAddresses(row.last_error),
      });
    } catch (err) {
      logger.error('delivery detail failed', { error: err.message });
      res.status(500).json({ error: 'Failed to load delivery' });
    }
  }
);

// ─── Replay ──────────────────────────────────────────────────────────────
router.post(
  '/:id/deliveries/:deliveryId/replay',
  adminAuth,
  requirePermission('settings.integrations'),
  async (req, res) => {
    try {
      const row = await db('webhook_deliveries')
        .where({ id: req.params.deliveryId, webhook_id: req.params.id })
        .first();
      if (!row) return res.status(404).json({ error: 'Delivery not found' });

      const webhook = await db('webhooks').where({ id: row.webhook_id }).first('exclude_pii');
      const shouldStripPii = Boolean(
        webhook && (webhook.exclude_pii === true || webhook.exclude_pii === 1 || webhook.exclude_pii === 'true' || webhook.exclude_pii === '1'),
      );

      // Re-enqueue: copy the original payload + event_type into a new row
      // marked pending. Preserves the audit log of the original attempt.
      const crypto = require('crypto');
      const newPayload = (() => {
        const obj = typeof row.payload === 'string' ? safeJson(row.payload, {}) : row.payload || {};
        const sanitized = shouldStripPii ? webhookService.stripSensitiveFields(obj) : obj;
        // Replays get a fresh delivery id but keep the event payload data.
        return JSON.stringify({ ...sanitized, id: crypto.randomUUID(), replayed_from: row.id });
      })();
      const insertResult = await db('webhook_deliveries').insert({
        webhook_id: row.webhook_id,
        event_type: row.event_type,
        payload: newPayload,
        attempt_count: 0,
        status: 'pending',
        next_retry_at: new Date(),
        created_at: new Date(),
      }).returning('id');
      const newId = insertResult[0]?.id || insertResult[0];
      res.status(202).json({ enqueued: true, original_id: row.id, replay_id: newId });
    } catch (err) {
      logger.error('delivery replay failed', { error: err.message });
      res.status(500).json({ error: 'Failed to replay delivery' });
    }
  }
);

module.exports = router;
