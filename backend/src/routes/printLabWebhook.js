'use strict';

const crypto = require('crypto');
const express = require('express');
const rateLimit = require('express-rate-limit');
const { rateLimitKey } = require('../utils/rateLimitKey');
const { db } = require('../database/db');
const contract = require('../services/printSales/connectorContract');
const labSecrets = require('../services/printSales/labSecrets');
const labEvents = require('../services/printSales/labEvents');
const logger = require('../utils/logger');

const router = express.Router();
const UUID_RE = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;

const webhookLimiter = rateLimit({
  windowMs: 60_000,
  max: 300,
  keyGenerator: rateLimitKey,
  standardHeaders: true,
  legacyHeaders: false,
});

/**
 * Inbound print lab connector callback endpoint.
 * Mounted in server.js BEFORE the global JSON parser so HMAC verification runs
 * against the exact raw request bytes.
 *
 * Strictly billing-isolated: never imports or mutates invoices, payments, or
 * retail totals. Never returns secrets, artwork tokens, or buyer PII.
 */
router.post(
  '/:connectionId/events',
  webhookLimiter,
  express.raw({ type: 'application/json', limit: '512kb' }),
  async (req, res) => {
    const connectionId = req.params.connectionId;
    if (!UUID_RE.test(connectionId)) {
      return res.status(400).json({ error: 'Invalid connection identifier' });
    }
    if (!Buffer.isBuffer(req.body)) {
      return res.status(400).json({ error: 'Expected raw JSON payload' });
    }

    try {
      // Intentionally do NOT filter by status === 'active': disabled connections
      // continue authenticating callbacks so in-flight orders finish cleanly.
      const connection = await db('print_lab_connections').where({ id: connectionId }).first();
      if (!connection) {
        return res.status(404).json({ error: 'Print lab connection not found' });
      }

      const secrets = labSecrets.resolveConnectionSecrets(connection, { purpose: 'webhook' });
      if (secrets.unreadable || !secrets.webhookSecret) {
        return res.status(503).json({ error: 'Webhook authentication is not configured' });
      }

      const sigCheck = contract.verifyConnectorSignature({
        rawBody: req.body,
        signatureHeader: req.get(contract.SIGNATURE_HEADER),
        secret: secrets.webhookSecret,
      });
      if (!sigCheck.valid) {
        return res.status(401).json({ error: 'Invalid connector webhook signature' });
      }

      let parsed;
      try {
        parsed = JSON.parse(req.body.toString('utf8'));
      } catch {
        return res.status(400).json({ error: 'Invalid JSON payload' });
      }

      let event;
      try {
        event = contract.validateWebhookEvent(parsed);
      } catch (err) {
        return res.status(400).json({ error: 'Webhook payload failed contract validation' });
      }

      if (event.connectionId !== connection.id || event.mode !== connection.mode) {
        return res.status(403).json({ error: 'Webhook connection or mode mismatch' });
      }

      const payloadSha256 = crypto.createHash('sha256').update(req.body).digest('hex');

      const result = await db.transaction(async (tx) => {
        const submission = await tx('print_lab_submissions')
          .where({ id: event.submissionId })
          .forUpdate()
          .first();

        if (!submission || submission.connection_id !== connection.id) {
          // Record rejected event without exposing or mutating another connection's submission.
          // ON CONFLICT DO NOTHING avoids PostgreSQL 25P02 on concurrent duplicate deliveries.
          await tx('print_lab_webhook_events')
            .insert({
              id: crypto.randomUUID(),
              connection_id: connection.id,
              event_id: event.eventId,
              submission_id: null,
              event_type: event.type,
              occurred_at: event.occurredAt,
              received_at: new Date().toISOString(),
              payload_sha256: payloadSha256,
              outcome: 'rejected',
            })
            .onConflict(['connection_id', 'event_id'])
            .ignore();
          return { notFoundOrMismatch: true };
        }

        const order = await tx('print_sales_orders')
          .where({ id: submission.order_id })
          .forUpdate()
          .first();

        return labEvents.projectSubmissionState(tx, {
          submission,
          order,
          connection,
          source: 'webhook',
          eventId: event.eventId,
          eventType: event.type,
          occurredAt: event.occurredAt,
          payloadSha256,
          externalOrders: event.externalOrders || [],
          shipments: event.shipments || [],
          rawProviderStatus: event.rawProviderStatus,
          reason: event.reason || null,
        });
      });

      if (result.notFoundOrMismatch) {
        return res.status(404).json({ error: 'Submission not found for connection' });
      }

      // Never return secrets, artwork tokens, provider refs, or buyer PII.
      return res.json({ ok: true });
    } catch (error) {
      logger.error('Print lab webhook processing failed', {
        connectionId,
        type: error?.code || error?.name || 'Error',
      });
      return res.status(500).json({ error: 'Webhook could not be processed' });
    }
  }
);

module.exports = router;
