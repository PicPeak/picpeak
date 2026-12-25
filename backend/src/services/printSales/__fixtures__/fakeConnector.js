'use strict';

const crypto = require('crypto');
const http = require('http');
const https = require('https');
const {
  CONTRACT_VERSION,
  SIGNATURE_HEADER,
  IDEMPOTENCY_HEADER,
  WEBHOOK_EVENT_TYPES,
  validateIdempotencyKey,
  validateQuoteRequest,
  validateSubmissionRequest,
  validateCancelRequest,
  validateCapabilitiesResponse,
  validateQuoteResponse,
  validateSubmissionResponse,
  validateSubmissionStatusResponse,
  validateCancelResponse,
  validateArtworkLinksRequest,
  validateArtworkLinksResponse,
  validateWebhookEvent,
  signConnectorPayload,
  verifyConnectorSignature
} = require('../connectorContract');

const DEFAULT_KNOWN_SKUS = Object.freeze([
  'PRINT-10X15-LUSTRE',
  'PRINT-13X18-LUSTRE',
  'PRINT-20X30-MATTE',
  'PRINT-30X45-FINEART',
  'FRAME-30X40-OAK'
]);

const DEFAULT_SUPPORTED_COUNTRIES = Object.freeze([
  'IE', 'DE', 'GB', 'FR', 'NL', 'BE', 'ES', 'IT', 'AT', 'US'
]);

const SKU_UNIT_PRICE_MINOR = Object.freeze({
  'PRINT-10X15-LUSTRE': 120,
  'PRINT-13X18-LUSTRE': 185,
  'PRINT-20X30-MATTE': 490,
  'PRINT-30X45-FINEART': 1450,
  'FRAME-30X40-OAK': 3800
});

function sha256Hex(value) {
  return crypto.createHash('sha256').update(value).digest('hex');
}

function readRawBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function httpGetBuffer(urlString, headers = {}) {
  return new Promise((resolve, reject) => {
    const parsed = new URL(urlString);
    const transport = parsed.protocol === 'https:' ? https : http;
    const req = transport.request(
      {
        hostname: parsed.hostname,
        port: parsed.port || (parsed.protocol === 'https:' ? 443 : 80),
        path: `${parsed.pathname}${parsed.search}`,
        method: 'GET',
        headers
      },
      (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => {
          resolve({
            statusCode: res.statusCode,
            headers: res.headers,
            body: Buffer.concat(chunks)
          });
        });
      }
    );
    req.on('error', reject);
    req.end();
  });
}

function httpPostJson(urlString, rawBody, headers = {}) {
  return new Promise((resolve, reject) => {
    const parsed = new URL(urlString);
    const transport = parsed.protocol === 'https:' ? https : http;
    const req = transport.request(
      {
        hostname: parsed.hostname,
        port: parsed.port || (parsed.protocol === 'https:' ? 443 : 80),
        path: `${parsed.pathname}${parsed.search}`,
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'content-length': Buffer.byteLength(rawBody),
          ...headers
        }
      },
      (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => {
          resolve({
            statusCode: res.statusCode,
            body: Buffer.concat(chunks).toString('utf8')
          });
        });
      }
    );
    req.on('error', reject);
    req.write(rawBody);
    req.end();
  });
}

/**
 * In-process deterministic print lab connector speaking `print-lab-connector/v1`.
 * Supports all #2341 conformance scenarios without any real provider SDKs or credentials.
 */
function createFakeConnector(options = {}) {
  const config = {
    mode: options.mode || 'test',
    providerLabel: options.providerLabel || 'Fake Reference Print Lab',
    connectorVersion: options.connectorVersion || '1.0.0-fixture',
    outboundSecret: options.outboundSecret || 'fake-outbound-secret-0123456789abcdef',
    webhookSecret: options.webhookSecret || 'fake-webhook-secret-fedcba9876543210',
    connectionId: options.connectionId || '11111111-1111-4111-8111-111111111111',
    requireSignedArtworkFetch: Boolean(options.requireSignedArtworkFetch),
    artworkPush: options.artworkPush !== undefined ? Boolean(options.artworkPush) : true,
    verifyArtworkUrl: Boolean(options.verifyArtworkUrl),
    knownSkus: new Set(options.knownSkus || DEFAULT_KNOWN_SKUS),
    supportedCountries: new Set(options.supportedCountries || DEFAULT_SUPPORTED_COUNTRIES),
    webhookUrl: options.webhookUrl || null,
    signatureToleranceSeconds: options.signatureToleranceSeconds ?? 300
  };

  let scenario = { name: options.scenario || 'clean_accept', params: {} };
  let server = null;
  let baseUrl = null;
  let orderCounter = 0;
  let quoteCounter = 0;
  let eventCounter = 0;

  const state = {
    requests: [],
    quotes: new Map(),
    submissions: new Map(),
    idempotency: new Map(),
    webhooks: [],
    externalOrderCreateCount: 0
  };

  function effectiveMode() {
    if (scenario.name === 'mode_mismatch') {
      return config.mode === 'test' ? 'live' : 'test';
    }
    return config.mode;
  }

  function sendJson(res, statusCode, payload) {
    const body = JSON.stringify(payload);
    res.writeHead(statusCode, {
      'content-type': 'application/json',
      'content-length': Buffer.byteLength(body)
    });
    res.end(body);
  }

  function sendError(res, statusCode, code, message) {
    sendJson(res, statusCode, {
      code,
      message,
      mode: effectiveMode()
    });
  }

  function createSignedWebhook(envelope, timestampSeconds = Math.floor(Date.now() / 1000)) {
    const validated = validateWebhookEvent(envelope);
    const rawBody = JSON.stringify(validated);
    const signature = signConnectorPayload(rawBody, config.webhookSecret, timestampSeconds);
    const record = { envelope: validated, rawBody, signature, timestampSeconds };
    state.webhooks.push(record);
    return record;
  }

  async function deliverWebhookRecord(record, targetUrl = config.webhookUrl) {
    if (!targetUrl) return null;
    return httpPostJson(targetUrl, record.rawBody, {
      [SIGNATURE_HEADER]: record.signature
    });
  }

  async function maybeVerifyArtwork(items) {
    for (const item of items) {
      const expiresMs = Date.parse(item.artwork.expiresAt);
      if (expiresMs <= Date.now()) {
        return {
          ok: false,
          code: 'ARTWORK_URL_EXPIRED',
          message: `Artwork URL for item ${item.orderItemIndex} has expired`
        };
      }
      if (config.verifyArtworkUrl || scenario.name === 'expired_artwork_url') {
        const headers = {};
        if (config.requireSignedArtworkFetch) {
          const artworkPath = new URL(item.artwork.url).pathname;
          headers[SIGNATURE_HEADER] = signConnectorPayload(`GET ${artworkPath}`, config.webhookSecret);
        }
        const fetched = await httpGetBuffer(item.artwork.url, headers);
        if (fetched.statusCode === 410 || fetched.statusCode === 403 || fetched.statusCode === 404) {
          return {
            ok: false,
            code: 'ARTWORK_URL_EXPIRED',
            message: `Artwork download failed with HTTP ${fetched.statusCode} for item ${item.orderItemIndex}`
          };
        }
        if (fetched.statusCode !== 200) {
          return {
            ok: false,
            code: 'ARTWORK_UNREACHABLE',
            message: `Artwork download returned unexpected HTTP ${fetched.statusCode}`
          };
        }
        const actualSha = sha256Hex(fetched.body);
        if (fetched.body.length !== item.artwork.sizeBytes || actualSha !== item.artwork.sha256) {
          return {
            ok: false,
            code: 'ARTWORK_HASH_MISMATCH',
            message: `Artwork bytes did not match declared sha256 for item ${item.orderItemIndex}`
          };
        }
      }
    }
    return { ok: true };
  }

  function validateCatalogAndAddress(items, recipient) {
    if (scenario.name === 'invalid_address' || !config.supportedCountries.has(recipient.country)) {
      return {
        ok: false,
        code: 'INVALID_ADDRESS',
        message: `Destination country "${recipient.country}" or address is not supported by this lab`
      };
    }
    if (scenario.name === 'unknown_sku') {
      return {
        ok: false,
        code: 'UNKNOWN_SKU',
        message: `Unknown external product code "${items[0].externalProductCode}"`
      };
    }
    for (const item of items) {
      if (!config.knownSkus.has(item.externalProductCode)) {
        return {
          ok: false,
          code: 'UNKNOWN_SKU',
          message: `Unknown external product code "${item.externalProductCode}"`
        };
      }
    }
    return { ok: true };
  }

  function buildCleanExternalOrders(submissionRequest, orderStatus, allocationStatus, rawStatus) {
    orderCounter += 1;
    state.externalOrderCreateCount += 1;
    const extId = `ext-ord-${String(orderCounter).padStart(4, '0')}`;
    return [
      {
        externalOrderId: extId,
        status: orderStatus,
        rawProviderStatus: rawStatus,
        lineAllocations: submissionRequest.items.map((item) => ({
          orderItemIndex: item.orderItemIndex,
          quantity: item.quantity,
          status: allocationStatus,
          rawStatus
        }))
      }
    ];
  }

  function buildMultiOrderPartialState(submissionRequest) {
    let firstItems;
    let restItems;
    if (submissionRequest.items.length > 1) {
      firstItems = submissionRequest.items.slice(0, 1);
      restItems = submissionRequest.items.slice(1);
    } else {
      const only = submissionRequest.items[0];
      if (only.quantity < 2) {
        orderCounter += 1;
        state.externalOrderCreateCount += 1;
        const singleOrdId = `ext-ord-${String(orderCounter).padStart(4, '0')}`;
        return {
          externalOrders: [
            {
              externalOrderId: singleOrdId,
              status: 'failed',
              rawProviderStatus: 'LAB_MEDIA_OUT_OF_STOCK',
              lineAllocations: [
                {
                  orderItemIndex: only.orderItemIndex,
                  quantity: only.quantity,
                  status: 'failed',
                  rawStatus: 'PAPER_STOCK_OUT'
                }
              ]
            }
          ],
          shipments: []
        };
      }
      const dispatchedQty = Math.floor(only.quantity / 2);
      firstItems = [{ ...only, quantity: dispatchedQty }];
      restItems = [{ ...only, quantity: only.quantity - dispatchedQty }];
    }

    orderCounter += 1;
    state.externalOrderCreateCount += 1;
    const ord1Id = `ext-ord-${String(orderCounter).padStart(4, '0')}`;

    orderCounter += 1;
    state.externalOrderCreateCount += 1;
    const ord2Id = `ext-ord-${String(orderCounter).padStart(4, '0')}`;

    const externalOrders = [
      {
        externalOrderId: ord1Id,
        status: 'dispatched',
        rawProviderStatus: 'LAB_SHIPPED_PARCEL_1',
        lineAllocations: firstItems.map((item) => ({
          orderItemIndex: item.orderItemIndex,
          quantity: item.quantity,
          status: 'dispatched',
          rawStatus: 'SHIPPED'
        }))
      },
      {
        externalOrderId: ord2Id,
        status: 'failed',
        rawProviderStatus: 'LAB_MEDIA_OUT_OF_STOCK',
        lineAllocations: restItems.map((item) => ({
          orderItemIndex: item.orderItemIndex,
          quantity: item.quantity,
          status: 'failed',
          rawStatus: 'PAPER_STOCK_OUT'
        }))
      }
    ];

    const shipments = [
      {
        externalShipmentId: `ship-${ord1Id}-1`,
        externalOrderId: ord1Id,
        carrier: 'Reference Post',
        trackingNumber: `RP-${ord1Id.toUpperCase()}-001`,
        trackingUrl: `https://tracking.carrier.example/track/${ord1Id}`,
        status: 'in_transit',
        shippedAt: new Date().toISOString(),
        items: firstItems.map((item) => ({
          orderItemIndex: item.orderItemIndex,
          quantity: item.quantity
        }))
      }
    ];

    return { externalOrders, shipments };
  }

  async function handleRequest(req, res) {
    const rawBody = await readRawBody(req);
    const parsedUrl = new URL(req.url, 'http://127.0.0.1');
    const pathname = parsedUrl.pathname;

    state.requests.push({
      method: req.method,
      path: pathname,
      headers: { ...req.headers },
      rawBody
    });

    const sigCheck = verifyConnectorSignature({
      rawBody,
      signatureHeader: req.headers[SIGNATURE_HEADER],
      secret: config.outboundSecret,
      toleranceSeconds: config.signatureToleranceSeconds
    });
    if (!sigCheck.valid) {
      return sendError(res, 401, 'INVALID_SIGNATURE', `Signature rejected (${sigCheck.reason})`);
    }

    // GET /v1/capabilities
    if (req.method === 'GET' && pathname === '/v1/capabilities') {
      const payload = validateCapabilitiesResponse({
        contractVersion: CONTRACT_VERSION,
        mode: effectiveMode(),
        providerLabel: config.providerLabel,
        connectorVersion: config.connectorVersion,
        capabilities: {
          quote: true,
          cancel: true,
          statusPoll: true,
          requireSignedArtworkFetch: config.requireSignedArtworkFetch,
          artworkPush: config.artworkPush,
          maxArtworkBytes: 268435456,
          formats: ['jpeg', 'png', 'tiff'],
          colourSpaces: ['srgb', 'adobe-rgb-1998', 'display-p3'],
          addressFields: ['name', 'line1', 'line2', 'city', 'region', 'postalCode', 'country', 'email']
        },
        webhookEvents: [...WEBHOOK_EVENT_TYPES]
      });
      return sendJson(res, 200, payload);
    }

    // POST /v1/quotes
    if (req.method === 'POST' && pathname === '/v1/quotes') {
      let body;
      try {
        body = JSON.parse(rawBody || '{}');
      } catch {
        return sendError(res, 400, 'INVALID_JSON', 'Request body must be valid JSON');
      }
      let validated;
      try {
        validated = validateQuoteRequest(body);
      } catch (err) {
        return sendError(res, 400, 'VALIDATION_ERROR', err.message);
      }
      if (validated.mode !== config.mode && scenario.name !== 'mode_mismatch') {
        return sendError(res, 422, 'MODE_MISMATCH', `Connector is configured for ${config.mode} mode`);
      }
      const domainCheck = validateCatalogAndAddress(validated.items, validated.recipient);
      if (!domainCheck.ok) {
        return sendError(res, 422, domainCheck.code, domainCheck.message);
      }
      quoteCounter += 1;
      const itemsTotalMinor = validated.items.reduce(
        (sum, item) => sum + (SKU_UNIT_PRICE_MINOR[item.externalProductCode] || 500) * item.quantity,
        0
      );
      const shippingMinor = validated.recipient.country === 'IE' ? 495 : 895;
      const taxMinor = Math.round((itemsTotalMinor + shippingMinor) * 0.23);
      const totalMinor = itemsTotalMinor + shippingMinor + taxMinor;
      const response = validateQuoteResponse({
        contractVersion: CONTRACT_VERSION,
        mode: effectiveMode(),
        quoteId: `quote-${String(quoteCounter).padStart(4, '0')}`,
        currency: validated.currencyHint || 'EUR',
        itemsTotalMinor,
        shippingMinor,
        taxMinor,
        totalMinor,
        taxIncluded: false,
        isEstimate: false,
        expiresAt: new Date(Date.now() + 15 * 60 * 1000).toISOString(),
        warnings: []
      });
      state.quotes.set(response.quoteId, response);
      return sendJson(res, 200, response);
    }

    // POST /v1/submissions
    if (req.method === 'POST' && pathname === '/v1/submissions') {
      let idempotencyKey;
      try {
        idempotencyKey = validateIdempotencyKey(req.headers[IDEMPOTENCY_HEADER]);
      } catch (err) {
        return sendError(res, 400, 'INVALID_IDEMPOTENCY_KEY', err.message);
      }
      let body;
      try {
        body = JSON.parse(rawBody || '{}');
      } catch {
        return sendError(res, 400, 'INVALID_JSON', 'Request body must be valid JSON');
      }
      let validated;
      try {
        validated = validateSubmissionRequest(body);
      } catch (err) {
        return sendError(res, 400, 'VALIDATION_ERROR', err.message);
      }
      const requestHash = sha256Hex(JSON.stringify(validated));
      const existing = state.idempotency.get(idempotencyKey);
      if (existing) {
        if (existing.requestHash !== requestHash) {
          return sendError(
            res,
            409,
            'IDEMPOTENCY_CONFLICT',
            'Idempotency-Key was already used with a different payload'
          );
        }
        return sendJson(res, existing.replayStatusCode, existing.response);
      }

      if (validated.mode !== config.mode && scenario.name !== 'mode_mismatch') {
        const rejected = validateSubmissionResponse({
          contractVersion: CONTRACT_VERSION,
          mode: effectiveMode(),
          submissionId: validated.submissionId,
          status: 'rejected',
          externalOrders: [],
          rejectionCode: 'MODE_MISMATCH',
          rejectionMessage: `Connector runs in ${config.mode} mode`
        });
        return sendJson(res, 422, rejected);
      }

      const domainCheck = validateCatalogAndAddress(validated.items, validated.recipient);
      if (!domainCheck.ok) {
        const rejected = validateSubmissionResponse({
          contractVersion: CONTRACT_VERSION,
          mode: effectiveMode(),
          submissionId: validated.submissionId,
          status: 'rejected',
          externalOrders: [],
          rejectionCode: domainCheck.code,
          rejectionMessage: domainCheck.message
        });
        state.idempotency.set(idempotencyKey, { requestHash, replayStatusCode: 422, response: rejected });
        return sendJson(res, 422, rejected);
      }

      if (scenario.name === 'lab_payment_failure') {
        const rejected = validateSubmissionResponse({
          contractVersion: CONTRACT_VERSION,
          mode: effectiveMode(),
          submissionId: validated.submissionId,
          status: 'rejected',
          externalOrders: [],
          rejectionCode: 'PAYMENT_FAILED',
          rejectionMessage: 'Studio lab account payment method declined'
        });
        state.idempotency.set(idempotencyKey, { requestHash, replayStatusCode: 422, response: rejected });
        return sendJson(res, 422, rejected);
      }

      const artworkCheck = await maybeVerifyArtwork(validated.items);
      if (!artworkCheck.ok) {
        const rejected = validateSubmissionResponse({
          contractVersion: CONTRACT_VERSION,
          mode: effectiveMode(),
          submissionId: validated.submissionId,
          status: 'rejected',
          externalOrders: [],
          rejectionCode: artworkCheck.code,
          rejectionMessage: artworkCheck.message
        });
        state.idempotency.set(idempotencyKey, { requestHash, replayStatusCode: 422, response: rejected });
        return sendJson(res, 422, rejected);
      }

      // Async queued scenario
      if (scenario.name === 'async_queued') {
        const externalOrders = buildCleanExternalOrders(validated, 'queued', 'allocated', 'LAB_QUEUED');
        const response = validateSubmissionResponse({
          contractVersion: CONTRACT_VERSION,
          mode: effectiveMode(),
          submissionId: validated.submissionId,
          status: 'queued',
          providerSubmissionRef: `ref-${validated.submissionId.slice(0, 8)}`,
          externalOrders
        });
        const record = {
          submissionId: validated.submissionId,
          request: validated,
          status: 'queued',
          providerSubmissionRef: response.providerSubmissionRef,
          externalOrders,
          shipments: [],
          rawProviderStatus: 'LAB_QUEUED',
          updatedAt: new Date().toISOString()
        };
        state.submissions.set(validated.submissionId, record);
        state.idempotency.set(idempotencyKey, { requestHash, replayStatusCode: 200, response });
        return sendJson(res, 202, response);
      }

      // Multi-order split + partial dispatch + partial failure
      if (scenario.name === 'multi_order_partial_dispatch_failure') {
        const { externalOrders, shipments } = buildMultiOrderPartialState(validated);
        const response = validateSubmissionResponse({
          contractVersion: CONTRACT_VERSION,
          mode: effectiveMode(),
          submissionId: validated.submissionId,
          status: 'accepted',
          providerSubmissionRef: `ref-${validated.submissionId.slice(0, 8)}`,
          externalOrders
        });
        const record = {
          submissionId: validated.submissionId,
          request: validated,
          status: 'partially_dispatched',
          providerSubmissionRef: response.providerSubmissionRef,
          externalOrders,
          shipments,
          rawProviderStatus: 'PARTIAL_DISPATCH_WITH_LINE_FAILURE',
          updatedAt: new Date().toISOString()
        };
        state.submissions.set(validated.submissionId, record);
        state.idempotency.set(idempotencyKey, { requestHash, replayStatusCode: 200, response });
        return sendJson(res, 201, response);
      }

      // Default accepted (also used for timeout_after_create, cancel_confirmed, cancel_refused, mode_mismatch, duplicate_and_out_of_order_webhooks)
      const inProduction = scenario.name === 'cancel_refused';
      const externalOrders = buildCleanExternalOrders(
        validated,
        inProduction ? 'in_production' : 'accepted',
        inProduction ? 'in_production' : 'allocated',
        inProduction ? 'LAB_PRINTING_LOCKED' : 'LAB_ACCEPTED'
      );
      const response = validateSubmissionResponse({
        contractVersion: CONTRACT_VERSION,
        mode: effectiveMode(),
        submissionId: validated.submissionId,
        status: 'accepted',
        providerSubmissionRef: `ref-${validated.submissionId.slice(0, 8)}`,
        externalOrders
      });
      const record = {
        submissionId: validated.submissionId,
        request: validated,
        status: 'accepted',
        providerSubmissionRef: response.providerSubmissionRef,
        externalOrders,
        shipments: [],
        rawProviderStatus: inProduction ? 'LAB_PRINTING_LOCKED' : 'LAB_ACCEPTED',
        updatedAt: new Date().toISOString()
      };
      state.submissions.set(validated.submissionId, record);
      state.idempotency.set(idempotencyKey, { requestHash, replayStatusCode: 200, response });

      // Persist-before-abort: simulates an ambiguous timeout AFTER the lab accepted the order.
      if (scenario.name === 'timeout_after_create') {
        req.socket.destroy();
        return;
      }

      return sendJson(res, 201, response);
    }

    // GET /v1/submissions/:submissionId
    const getMatch = pathname.match(/^\/v1\/submissions\/([a-f0-9-]+)$/);
    if (req.method === 'GET' && getMatch) {
      const submissionId = getMatch[1];
      const record = state.submissions.get(submissionId);
      if (!record) {
        return sendError(res, 404, 'NOT_FOUND', `Submission "${submissionId}" not found`);
      }
      const response = validateSubmissionStatusResponse({
        contractVersion: CONTRACT_VERSION,
        mode: effectiveMode(),
        submissionId: record.submissionId,
        status: record.status,
        providerSubmissionRef: record.providerSubmissionRef,
        externalOrders: record.externalOrders,
        shipments: record.shipments,
        rawProviderStatus: record.rawProviderStatus,
        updatedAt: record.updatedAt
      });
      return sendJson(res, 200, response);
    }

    // POST /v1/submissions/:submissionId/cancel
    const cancelMatch = pathname.match(/^\/v1\/submissions\/([a-f0-9-]+)\/cancel$/);
    if (req.method === 'POST' && cancelMatch) {
      const submissionId = cancelMatch[1];
      const record = state.submissions.get(submissionId);
      if (!record) {
        return sendError(res, 404, 'NOT_FOUND', `Submission "${submissionId}" not found`);
      }
      let body;
      try {
        body = JSON.parse(rawBody || '{}');
      } catch {
        return sendError(res, 400, 'INVALID_JSON', 'Request body must be valid JSON');
      }
      let validated;
      try {
        validated = validateCancelRequest(body);
      } catch (err) {
        return sendError(res, 400, 'VALIDATION_ERROR', err.message);
      }
      if (validated.mode !== config.mode && scenario.name !== 'mode_mismatch') {
        return sendError(res, 422, 'MODE_MISMATCH', `Connector is configured for ${config.mode} mode`);
      }

      const cannotCancel = scenario.name === 'cancel_refused' ||
        record.externalOrders.some((o) => ['in_production', 'dispatched', 'partially_dispatched'].includes(o.status));

      if (cannotCancel) {
        const refusalReason = 'Production has already started and cannot be cancelled';
        const response = validateCancelResponse({
          contractVersion: CONTRACT_VERSION,
          mode: effectiveMode(),
          submissionId,
          status: 'refused',
          reason: refusalReason,
          affectedExternalOrders: []
        });
        eventCounter += 1;
        const webhook = createSignedWebhook({
          contractVersion: CONTRACT_VERSION,
          eventId: `evt-cancel-refused-${eventCounter}`,
          occurredAt: new Date().toISOString(),
          mode: effectiveMode(),
          connectionId: config.connectionId,
          submissionId,
          type: 'cancellation.refused',
          externalOrders: record.externalOrders,
          rawProviderStatus: 'LAB_CANCEL_REFUSED',
          reason: refusalReason
        });
        await deliverWebhookRecord(webhook);
        return sendJson(res, 200, response);
      }

      record.status = 'cancelled';
      record.rawProviderStatus = 'LAB_CANCELLED';
      record.updatedAt = new Date().toISOString();
      record.externalOrders = record.externalOrders.map((order) => ({
        ...order,
        status: 'cancelled',
        rawProviderStatus: 'LAB_CANCELLED',
        lineAllocations: order.lineAllocations.map((line) => ({
          ...line,
          status: 'cancelled',
          rawStatus: 'CANCELLED'
        }))
      }));

      const affectedExternalOrders = record.externalOrders.map((o) => o.externalOrderId);
      const response = validateCancelResponse({
        contractVersion: CONTRACT_VERSION,
        mode: effectiveMode(),
        submissionId,
        status: 'cancelled',
        affectedExternalOrders
      });
      eventCounter += 1;
      const webhook = createSignedWebhook({
        contractVersion: CONTRACT_VERSION,
        eventId: `evt-cancel-confirmed-${eventCounter}`,
        occurredAt: new Date().toISOString(),
        mode: effectiveMode(),
        connectionId: config.connectionId,
        submissionId,
        type: 'cancellation.confirmed',
        externalOrders: record.externalOrders,
        rawProviderStatus: 'LAB_CANCELLED'
      });
      await deliverWebhookRecord(webhook);
      return sendJson(res, 200, response);
    }

    // POST /v1/submissions/:submissionId/artwork
    const artworkMatch = pathname.match(/^\/v1\/submissions\/([a-f0-9-]+)\/artwork$/);
    if (req.method === 'POST' && artworkMatch) {
      if (!config.artworkPush) {
        return sendError(res, 404, 'NOT_FOUND', `Unknown route ${req.method} ${pathname}`);
      }
      const submissionId = artworkMatch[1];
      const record = state.submissions.get(submissionId);
      if (!record) {
        return sendError(res, 404, 'SUBMISSION_NOT_FOUND', `Unknown submission "${submissionId}"`);
      }
      let artworkBody;
      try {
        artworkBody = JSON.parse(rawBody || '{}');
      } catch {
        return sendError(res, 400, 'INVALID_JSON', 'Request body must be valid JSON');
      }
      let validated;
      try {
        validated = validateArtworkLinksRequest(artworkBody);
      } catch (err) {
        return sendError(res, 400, 'CONTRACT_VIOLATION', err.message);
      }
      if (validated.mode !== effectiveMode()) {
        return sendError(res, 400, 'MODE_MISMATCH', `Expected mode "${effectiveMode()}"`);
      }
      if (validated.submissionId !== submissionId) {
        return sendError(res, 400, 'SUBMISSION_ID_MISMATCH', 'Payload submissionId must match path parameter');
      }
      const frozenArtworkVersion = record.request.artworkVersion;
      if (validated.artworkVersion !== frozenArtworkVersion) {
        return sendError(res, 409, 'ARTWORK_VERSION_MISMATCH', 'Artwork version does not match frozen submission');
      }
      if (scenario.name === 'artwork_push_error') {
        return sendError(res, 502, 'UPSTREAM_ERROR', 'Simulated artwork push failure');
      }
      record.artworkUrls = validated.grants;
      record.updatedAt = new Date().toISOString();
      const response = validateArtworkLinksResponse({
        contractVersion: CONTRACT_VERSION,
        mode: effectiveMode(),
        submissionId,
        artworkVersion: frozenArtworkVersion,
        accepted: true,
        count: record.artworkUrls.length,
      });
      return sendJson(res, 200, response);
    }

    return sendError(res, 404, 'NOT_FOUND', `Unknown route ${req.method} ${pathname}`);
  }

  async function advanceQueuedSubmission(submissionId) {
    const record = state.submissions.get(submissionId);
    if (!record) throw new Error(`Unknown submission ${submissionId}`);
    record.status = 'accepted';
    record.rawProviderStatus = 'LAB_ACCEPTED_ASYNC';
    record.updatedAt = new Date().toISOString();
    record.externalOrders = record.externalOrders.map((order) => ({
      ...order,
      status: 'accepted',
      rawProviderStatus: 'LAB_ACCEPTED_ASYNC',
      lineAllocations: order.lineAllocations.map((line) => ({
        ...line,
        status: 'allocated',
        rawStatus: 'ACCEPTED'
      }))
    }));
    eventCounter += 1;
    const webhook = createSignedWebhook({
      contractVersion: CONTRACT_VERSION,
      eventId: `evt-accepted-${eventCounter}`,
      occurredAt: record.updatedAt,
      mode: effectiveMode(),
      connectionId: config.connectionId,
      submissionId,
      type: 'submission.accepted',
      externalOrders: record.externalOrders,
      rawProviderStatus: 'LAB_ACCEPTED_ASYNC'
    });
    await deliverWebhookRecord(webhook);
    return webhook;
  }

  /**
   * Emits a deterministic duplicate + out-of-order webhook sequence:
   * 1. `shipment.created` (newer occurredAt, delivered FIRST)
   * 2. exact duplicate of #1 (identical eventId & rawBody)
   * 3. `submission.accepted` (older occurredAt, delivered AFTER shipment)
   */
  async function emitDuplicateAndOutOfOrderWebhooks(submissionId, targetUrl = config.webhookUrl) {
    const record = state.submissions.get(submissionId);
    if (!record) throw new Error(`Unknown submission ${submissionId}`);
    const tAccept = new Date(Date.now() - 10_000).toISOString();
    const tShip = new Date().toISOString();
    const firstOrder = record.externalOrders[0];
    const shipment = {
      externalShipmentId: `ship-${firstOrder.externalOrderId}-ooo`,
      externalOrderId: firstOrder.externalOrderId,
      carrier: 'Reference Post',
      trackingNumber: `RP-OOO-${firstOrder.externalOrderId}`,
      trackingUrl: `https://tracking.carrier.example/ooo/${firstOrder.externalOrderId}`,
      status: 'in_transit',
      shippedAt: tShip,
      items: firstOrder.lineAllocations.map((l) => ({
        orderItemIndex: l.orderItemIndex,
        quantity: l.quantity
      }))
    };

    eventCounter += 1;
    const shipmentEventId = `evt-ship-ooo-${eventCounter}`;
    const shipRecord = createSignedWebhook({
      contractVersion: CONTRACT_VERSION,
      eventId: shipmentEventId,
      occurredAt: tShip,
      mode: effectiveMode(),
      connectionId: config.connectionId,
      submissionId,
      type: 'shipment.created',
      externalOrders: record.externalOrders,
      shipments: [shipment],
      rawProviderStatus: 'LAB_SHIPPED'
    });

    // Exact duplicate delivery (same eventId and payload).
    const duplicateRecord = { ...shipRecord };
    state.webhooks.push(duplicateRecord);

    eventCounter += 1;
    const lateAcceptRecord = createSignedWebhook({
      contractVersion: CONTRACT_VERSION,
      eventId: `evt-accept-late-${eventCounter}`,
      occurredAt: tAccept,
      mode: effectiveMode(),
      connectionId: config.connectionId,
      submissionId,
      type: 'submission.accepted',
      externalOrders: record.externalOrders,
      rawProviderStatus: 'LAB_ACCEPTED_LATE'
    });

    const sequence = [shipRecord, duplicateRecord, lateAcceptRecord];
    if (targetUrl) {
      for (const item of sequence) {
        await deliverWebhookRecord(item, targetUrl);
      }
    }
    return sequence;
  }

  return {
    config,
    state,
    setScenario(name, params = {}) {
      scenario = { name, params };
    },
    resetScenario() {
      scenario = { name: 'clean_accept', params: {} };
    },
    setRequireSignedArtworkFetch(enabled) {
      config.requireSignedArtworkFetch = Boolean(enabled);
    },
    advanceQueuedSubmission,
    emitDuplicateAndOutOfOrderWebhooks,
    async start() {
      if (server) return baseUrl;
      server = http.createServer((req, res) => {
        handleRequest(req, res).catch((err) => {
          if (!res.headersSent) {
            sendError(res, 500, 'INTERNAL_ERROR', err.message);
          }
        });
      });
      await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
      const { port } = server.address();
      baseUrl = `http://127.0.0.1:${port}`;
      return baseUrl;
    },
    async stop() {
      if (!server) return;
      const closing = server;
      server = null;
      baseUrl = null;
      await new Promise((resolve, reject) => closing.close((err) => (err ? reject(err) : resolve())));
    },
    get url() {
      return baseUrl;
    }
  };
}

module.exports = {
  createFakeConnector,
  DEFAULT_KNOWN_SKUS,
  DEFAULT_SUPPORTED_COUNTRIES
};
