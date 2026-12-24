'use strict';

const crypto = require('crypto');
const http = require('http');
const https = require('https');
const { ValidationError } = require('../../src/utils/errors');
const contract = require('../../src/services/printSales/connectorContract');
const { createFakeConnector } = require('../../src/services/printSales/__fixtures__/fakeConnector');
const exampleMappings = require('../../src/services/printSales/__fixtures__/exampleMappings.json');

const EXTERNAL_URL = process.env.PRINT_LAB_CONFORMANCE_URL || '';
const EXTERNAL_SECRET = process.env.PRINT_LAB_CONFORMANCE_SECRET || '';
const EXPECTED_MODE = process.env.PRINT_LAB_CONFORMANCE_MODE || 'test';
const USING_EXTERNAL = Boolean(EXTERNAL_URL);

const SAMPLE_ARTWORK_BYTES = Buffer.from('picpeak-synthetic-print-artwork-bytes-v1');
const SAMPLE_ARTWORK_SHA256 = crypto.createHash('sha256').update(SAMPLE_ARTWORK_BYTES).digest('hex');

function httpRequest(baseUrl, method, pathname, { body = null, headers = {}, secret = null } = {}) {
  return new Promise((resolve, reject) => {
    const parsed = new URL(pathname, baseUrl);
    const rawBody = body === null ? '' : (typeof body === 'string' ? body : JSON.stringify(body));
    const reqHeaders = { ...headers };
    if (body !== null) {
      reqHeaders['content-type'] = 'application/json';
      reqHeaders['content-length'] = Buffer.byteLength(rawBody);
    }
    if (secret) {
      reqHeaders[contract.SIGNATURE_HEADER] = contract.signConnectorPayload(rawBody, secret);
    }
    const transport = parsed.protocol === 'https:' ? https : http;
    const req = transport.request(
      {
        hostname: parsed.hostname,
        port: parsed.port || (parsed.protocol === 'https:' ? 443 : 80),
        path: `${parsed.pathname}${parsed.search}`,
        method,
        headers: reqHeaders
      },
      (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let json = null;
          try {
            json = text ? JSON.parse(text) : null;
          } catch {
            json = null;
          }
          resolve({ statusCode: res.statusCode, headers: res.headers, rawBody: text, json });
        });
      }
    );
    req.on('error', reject);
    if (rawBody) req.write(rawBody);
    req.end();
  });
}

function makeRecipient(overrides = {}) {
  return {
    name: 'Studio Sample Recipient',
    line1: '10 Abbey Street',
    city: 'Dublin',
    postalCode: 'D01 F5P2',
    country: 'IE',
    email: 'buyer@example.test',
    ...overrides
  };
}

function makeArtworkDescriptor(url, overrides = {}) {
  return {
    url,
    expiresAt: new Date(Date.now() + 3600 * 1000).toISOString(),
    sha256: SAMPLE_ARTWORK_SHA256,
    sizeBytes: SAMPLE_ARTWORK_BYTES.length,
    mimeType: 'image/jpeg',
    widthPx: 1200,
    heightPx: 1800,
    widthMm: 102,
    heightMm: 152,
    dpi: 300,
    colourSpace: 'srgb',
    ...overrides
  };
}

function makeQuoteRequest(overrides = {}) {
  const firstMapping = exampleMappings.profileMappings[0];
  return {
    contractVersion: contract.CONTRACT_VERSION,
    mode: EXPECTED_MODE,
    currencyHint: 'EUR',
    recipient: makeRecipient(),
    shippingServiceCode: firstMapping.shippingServiceCode,
    items: [
      {
        orderItemIndex: 0,
        externalProductCode: firstMapping.externalProductCode,
        externalOptions: firstMapping.externalOptions,
        quantity: 2
      }
    ],
    ...overrides
  };
}

function makeSubmissionRequest(artworkUrl = 'https://studio.example/api/print-sales/artwork/tok-valid', overrides = {}) {
  const firstMapping = exampleMappings.profileMappings[0];
  return {
    contractVersion: contract.CONTRACT_VERSION,
    submissionId: crypto.randomUUID(),
    orderId: crypto.randomUUID(),
    mode: EXPECTED_MODE,
    snapshotHash: 'a'.repeat(64),
    artworkVersion: 'b'.repeat(64),
    recipient: makeRecipient(),
    shippingServiceCode: firstMapping.shippingServiceCode,
    items: [
      {
        orderItemIndex: 0,
        quantity: 2,
        externalProductCode: firstMapping.externalProductCode,
        externalOptions: firstMapping.externalOptions,
        artwork: makeArtworkDescriptor(artworkUrl)
      }
    ],
    ...overrides
  };
}

describe('print-lab-connector/v1 contract validators & HMAC signing', () => {
  test('signConnectorPayload and verifyConnectorSignature enforce secret separation and timestamp tolerance', () => {
    const outboundSecret = 'outbound-secret-alpha-123456';
    const webhookSecret = 'webhook-secret-beta-654321';
    const rawBody = JSON.stringify({ hello: 'world' });
    const now = 1760000000;

    const sig = contract.signConnectorPayload(rawBody, outboundSecret, now);
    expect(sig).toMatch(/^t=1760000000,v1=[a-f0-9]{64}$/);

    // Valid within tolerance (exact and boundary).
    expect(contract.verifyConnectorSignature({
      rawBody,
      signatureHeader: sig,
      secret: outboundSecret,
      nowSeconds: now + 300,
      toleranceSeconds: 300
    })).toEqual({ valid: true, timestamp: now });

    // Distinct secret must fail.
    expect(contract.verifyConnectorSignature({
      rawBody,
      signatureHeader: sig,
      secret: webhookSecret,
      nowSeconds: now
    })).toMatchObject({ valid: false, reason: 'signature_mismatch' });

    // Outside tolerance fails (past and future skew).
    expect(contract.verifyConnectorSignature({
      rawBody,
      signatureHeader: sig,
      secret: outboundSecret,
      nowSeconds: now + 301,
      toleranceSeconds: 300
    })).toMatchObject({ valid: false, reason: 'timestamp_out_of_range' });

    expect(contract.verifyConnectorSignature({
      rawBody,
      signatureHeader: sig,
      secret: outboundSecret,
      nowSeconds: now - 301,
      toleranceSeconds: 300
    })).toMatchObject({ valid: false, reason: 'timestamp_out_of_range' });

    // Invalid nowSeconds (NaN, 0, negative, float) must be rejected cleanly.
    for (const badNow of [NaN, 0, -10, 1760000000.5]) {
      expect(contract.verifyConnectorSignature({
        rawBody,
        signatureHeader: sig,
        secret: outboundSecret,
        nowSeconds: badNow,
        toleranceSeconds: 300
      })).toEqual({ valid: false, reason: 'invalid_now' });
    }

    // Tampered body fails.
    expect(contract.verifyConnectorSignature({
      rawBody: `${rawBody} `,
      signatureHeader: sig,
      secret: outboundSecret,
      nowSeconds: now
    })).toMatchObject({ valid: false, reason: 'signature_mismatch' });

    // Malformed / duplicate keys / missing header fail.
    expect(contract.verifyConnectorSignature({
      rawBody,
      signatureHeader: `${sig},v1=${'0'.repeat(64)}`,
      secret: outboundSecret,
      nowSeconds: now
    })).toMatchObject({ valid: false, reason: 'malformed_signature' });

    expect(contract.verifyConnectorSignature({
      rawBody,
      signatureHeader: '',
      secret: outboundSecret,
      nowSeconds: now
    })).toMatchObject({ valid: false, reason: 'missing_signature' });

    // Empty body (GET) signs cleanly.
    const getSig = contract.signConnectorPayload('', outboundSecret, now);
    expect(contract.verifyConnectorSignature({
      rawBody: Buffer.from(''),
      signatureHeader: getSig,
      secret: outboundSecret,
      nowSeconds: now
    })).toEqual({ valid: true, timestamp: now });
  });

  test('strictly rejects unknown fields on every contract schema', () => {
    const validCaps = {
      contractVersion: '1.0',
      mode: 'test',
      providerLabel: 'Ref Lab',
      capabilities: {
        quote: true,
        cancel: true,
        statusPoll: true,
        requireSignedArtworkFetch: false,
        maxArtworkBytes: 1000000,
        formats: ['jpeg'],
        colourSpaces: ['srgb'],
        addressFields: ['name', 'line1', 'city', 'postalCode', 'country']
      },
      webhookEvents: ['submission.accepted']
    };
    expect(contract.validateCapabilitiesResponse(validCaps).capabilities.requireSignedArtworkFetch).toBe(false);
    expect(() => contract.validateCapabilitiesResponse({ ...validCaps, extraField: true })).toThrow(ValidationError);
    expect(() => contract.validateCapabilitiesResponse({
      ...validCaps,
      capabilities: { ...validCaps.capabilities, undocumented: 1 }
    })).toThrow(ValidationError);

    expect(() => contract.validateQuoteRequest({ ...makeQuoteRequest(), unexpected: 'x' })).toThrow(ValidationError);
    expect(() => contract.validateQuoteResponse({
      contractVersion: '1.0',
      mode: 'test',
      quoteId: 'q-1',
      currency: 'EUR',
      itemsTotalMinor: 100,
      shippingMinor: 50,
      taxMinor: 30,
      totalMinor: 180,
      isEstimate: false,
      expiresAt: new Date().toISOString(),
      warnings: [],
      rogue: true
    })).toThrow(ValidationError);

    expect(() => contract.validateSubmissionRequest({
      ...makeSubmissionRequest(),
      extraTopLevel: 1
    })).toThrow(ValidationError);

    expect(() => contract.validateSubmissionResponse({
      contractVersion: '1.0',
      mode: 'test',
      submissionId: crypto.randomUUID(),
      status: 'accepted',
      externalOrders: [],
      extra: 'nope'
    })).toThrow(ValidationError);

    expect(() => contract.validateSubmissionStatusResponse({
      contractVersion: '1.0',
      mode: 'test',
      submissionId: crypto.randomUUID(),
      status: 'accepted',
      externalOrders: [],
      shipments: [],
      updatedAt: new Date().toISOString(),
      unknownFlag: 1
    })).toThrow(ValidationError);

    expect(() => contract.validateCancelRequest({
      contractVersion: '1.0',
      mode: 'test',
      extra: 1
    })).toThrow(ValidationError);

    expect(() => contract.validateCancelResponse({
      contractVersion: '1.0',
      mode: 'test',
      submissionId: crypto.randomUUID(),
      status: 'cancelled',
      affectedExternalOrders: [],
      extra: 1
    })).toThrow(ValidationError);

    expect(() => contract.validateWebhookEvent({
      contractVersion: '1.0',
      eventId: 'evt-1',
      occurredAt: new Date().toISOString(),
      mode: 'test',
      connectionId: crypto.randomUUID(),
      submissionId: crypto.randomUUID(),
      type: 'submission.accepted',
      rawProviderStatus: 'OK',
      injectedField: 'bad'
    })).toThrow(ValidationError);

    expect(() => contract.validateErrorResponse({
      code: 'ERR',
      message: 'msg',
      mode: 'test',
      secretLeak: 'no'
    })).toThrow(ValidationError);

    // Nested schemas reject unknown fields too.
    expect(() => contract.validateRecipient({
      ...makeRecipient(),
      extraAddressLine: 'nope'
    })).toThrow(ValidationError);

    expect(() => contract.validateArtworkDescriptor({
      ...makeArtworkDescriptor('https://studio.example/art/1'),
      storageKey: '.print-sales/secret'
    })).toThrow(ValidationError);

    expect(() => contract.validateShipment({
      externalShipmentId: 'ship-1',
      carrier: 'Ref Post',
      trackingNumber: 'TRK-1',
      status: 'in_transit',
      items: [{ orderItemIndex: 0, quantity: 1 }],
      unknownField: true
    })).toThrow(ValidationError);

    expect(() => contract.validateShipment({
      externalShipmentId: 'ship-1',
      carrier: 'Ref Post',
      trackingNumber: 'TRK-1',
      status: 'in_transit',
      items: [{ orderItemIndex: 0, quantity: 1, extraItemKey: 'bad' }]
    })).toThrow(ValidationError);
  });

  test('enforces mandatory mode on every response and callback envelope', () => {
    expect(() => contract.validateCapabilitiesResponse({
      contractVersion: '1.0',
      providerLabel: 'Ref Lab',
      capabilities: {
        quote: true,
        cancel: true,
        statusPoll: true,
        requireSignedArtworkFetch: false,
        maxArtworkBytes: 1000,
        formats: ['jpeg'],
        colourSpaces: ['srgb'],
        addressFields: ['country']
      },
      webhookEvents: ['submission.accepted']
    })).toThrow(ValidationError);

    expect(() => contract.validateQuoteResponse({
      contractVersion: '1.0',
      mode: 'sandbox',
      quoteId: 'q-1',
      currency: 'EUR',
      itemsTotalMinor: 100,
      shippingMinor: 0,
      taxMinor: 0,
      totalMinor: 100,
      isEstimate: false,
      expiresAt: new Date().toISOString(),
      warnings: []
    })).toThrow(ValidationError);

    expect(() => contract.validateSubmissionResponse({
      contractVersion: '1.0',
      submissionId: crypto.randomUUID(),
      status: 'accepted',
      externalOrders: []
    })).toThrow(ValidationError);

    expect(() => contract.validateCancelResponse({
      contractVersion: '1.0',
      submissionId: crypto.randomUUID(),
      status: 'cancelled',
      affectedExternalOrders: []
    })).toThrow(ValidationError);

    expect(() => contract.validateWebhookEvent({
      contractVersion: '1.0',
      eventId: 'evt-no-mode',
      occurredAt: new Date().toISOString(),
      connectionId: crypto.randomUUID(),
      submissionId: crypto.randomUUID(),
      type: 'submission.accepted',
      rawProviderStatus: 'OK'
    })).toThrow(ValidationError);
  });

  test('validateExternalOptions sorts keys deterministically', () => {
    const a = contract.validateExternalOptions({ z: 1, a: 'x', m: true });
    const b = contract.validateExternalOptions({ m: true, z: 1, a: 'x' });
    expect(Object.keys(a)).toEqual(['a', 'm', 'z']);
    expect(JSON.stringify(a)).toBe(JSON.stringify(b));
  });

  test('exampleMappings.json fixture maps cleanly into contract-valid requests', () => {
    expect(exampleMappings.contractVersion).toBe(contract.CONTRACT_VERSION);
    expect(exampleMappings.profileMappings.length).toBeGreaterThanOrEqual(3);
    for (const mapping of exampleMappings.profileMappings) {
      expect(() => contract.validateExternalOptions(mapping.externalOptions)).not.toThrow();
      const quoteReq = makeQuoteRequest({
        shippingServiceCode: mapping.shippingServiceCode,
        items: [
          {
            orderItemIndex: 0,
            externalProductCode: mapping.externalProductCode,
            externalOptions: mapping.externalOptions,
            quantity: 1
          }
        ]
      });
      expect(() => contract.validateQuoteRequest(quoteReq)).not.toThrow();
    }
  });
});

describe('print-lab-connector/v1 HTTP conformance', () => {
  let fake = null;
  let baseUrl = EXTERNAL_URL;
  let outboundSecret = EXTERNAL_SECRET;

  beforeAll(async () => {
    if (!USING_EXTERNAL) {
      fake = createFakeConnector({ mode: EXPECTED_MODE });
      baseUrl = await fake.start();
      outboundSecret = fake.config.outboundSecret;
    }
  });

  afterAll(async () => {
    if (fake) {
      await fake.stop();
    }
  });

  beforeEach(() => {
    if (fake) fake.resetScenario();
  });

  test('GET /v1/capabilities requires valid outbound signature and returns valid capabilities with mode', async () => {
    const unauth = await httpRequest(baseUrl, 'GET', '/v1/capabilities');
    expect(unauth.statusCode).toBe(401);

    const ok = await httpRequest(baseUrl, 'GET', '/v1/capabilities', { secret: outboundSecret });
    expect(ok.statusCode).toBe(200);
    const validated = contract.validateCapabilitiesResponse(ok.json);
    expect(validated.mode).toBe(EXPECTED_MODE);
    expect(typeof validated.capabilities.requireSignedArtworkFetch).toBe('boolean');
  });

  test('POST /v1/quotes returns valid supplier cost quote without placing an order', async () => {
    const quoteReq = makeQuoteRequest();
    const res = await httpRequest(baseUrl, 'POST', '/v1/quotes', {
      body: quoteReq,
      secret: outboundSecret
    });
    expect(res.statusCode).toBe(200);
    const validated = contract.validateQuoteResponse(res.json);
    expect(validated.mode).toBe(EXPECTED_MODE);
    expect(validated.totalMinor).toBeGreaterThanOrEqual(validated.itemsTotalMinor);
    if (fake) {
      expect(fake.state.submissions.size).toBe(0);
    }
  });

  test('POST /v1/submissions enforces Idempotency-Key, replay safety, and conflict detection', async () => {
    const subReq = makeSubmissionRequest();
    const missingKey = await httpRequest(baseUrl, 'POST', '/v1/submissions', {
      body: subReq,
      secret: outboundSecret
    });
    expect(missingKey.statusCode).toBe(400);

    const beforeCreateCount = fake ? fake.state.externalOrderCreateCount : null;
    const idemKey = `idem-${crypto.randomUUID()}`;
    const first = await httpRequest(baseUrl, 'POST', '/v1/submissions', {
      body: subReq,
      headers: { [contract.IDEMPOTENCY_HEADER]: idemKey },
      secret: outboundSecret
    });
    expect([200, 201, 202]).toContain(first.statusCode);
    const validatedFirst = contract.validateSubmissionResponse(first.json);
    expect(validatedFirst.mode).toBe(EXPECTED_MODE);
    expect(validatedFirst.submissionId).toBe(subReq.submissionId);

    // Exact replay (including reordered externalOptions keys) must return original response without duplicate creation.
    const reorderedOptions = Object.fromEntries(
      Object.entries(subReq.items[0].externalOptions).reverse()
    );
    const reorderedReq = {
      ...subReq,
      items: [{ ...subReq.items[0], externalOptions: reorderedOptions }]
    };
    const replay = await httpRequest(baseUrl, 'POST', '/v1/submissions', {
      body: reorderedReq,
      headers: { [contract.IDEMPOTENCY_HEADER]: idemKey },
      secret: outboundSecret
    });
    expect([200, 201, 202]).toContain(replay.statusCode);
    expect(replay.json).toEqual(first.json);
    if (fake) {
      expect(fake.state.externalOrderCreateCount).toBe(beforeCreateCount + 1);
    }

    // Same Idempotency-Key with mutated payload must fail with 409 and contract-valid ErrorResponse.
    const conflict = await httpRequest(baseUrl, 'POST', '/v1/submissions', {
      body: { ...subReq, orderId: crypto.randomUUID() },
      headers: { [contract.IDEMPOTENCY_HEADER]: idemKey },
      secret: outboundSecret
    });
    expect(conflict.statusCode).toBe(409);
    expect(contract.validateErrorResponse(conflict.json).mode).toBe(EXPECTED_MODE);

    // Reconcile via GET /v1/submissions/:submissionId.
    const poll = await httpRequest(baseUrl, 'GET', `/v1/submissions/${subReq.submissionId}`, {
      secret: outboundSecret
    });
    expect(poll.statusCode).toBe(200);
    const validatedPoll = contract.validateSubmissionStatusResponse(poll.json);
    expect(validatedPoll.mode).toBe(EXPECTED_MODE);
    expect(validatedPoll.submissionId).toBe(subReq.submissionId);
  });

  test('POST /v1/submissions/:submissionId/cancel returns contract-valid cancellation response', async () => {
    const subReq = makeSubmissionRequest();
    const created = await httpRequest(baseUrl, 'POST', '/v1/submissions', {
      body: subReq,
      headers: { [contract.IDEMPOTENCY_HEADER]: `idem-${crypto.randomUUID()}` },
      secret: outboundSecret
    });
    expect([200, 201, 202]).toContain(created.statusCode);

    const cancelled = await httpRequest(baseUrl, 'POST', `/v1/submissions/${subReq.submissionId}/cancel`, {
      body: { contractVersion: contract.CONTRACT_VERSION, mode: EXPECTED_MODE, reason: 'Studio test cancel' },
      secret: outboundSecret
    });
    expect(cancelled.statusCode).toBe(200);
    const validated = contract.validateCancelResponse(cancelled.json);
    expect(validated.mode).toBe(EXPECTED_MODE);
    expect(validated.submissionId).toBe(subReq.submissionId);
  });
});

(USING_EXTERNAL ? describe.skip : describe)('fakeConnector deterministic #2341 conformance scenarios', () => {
  let fake;
  let baseUrl;
  let artworkServer;
  let artworkBaseUrl;
  let artworkPolicy;

  beforeAll(async () => {
    artworkPolicy = { expired: false, requireSignature: false, expectedSecret: '', fetchCount: 0 };
    artworkServer = http.createServer((req, res) => {
      artworkPolicy.fetchCount += 1;
      if (artworkPolicy.requireSignature) {
        const requestPath = (req.url || '/').split('?')[0];
        const check = contract.verifyConnectorSignature({
          rawBody: `${(req.method || 'GET').toUpperCase()} ${requestPath}`,
          signatureHeader: req.headers[contract.SIGNATURE_HEADER],
          secret: artworkPolicy.expectedSecret
        });
        if (!check.valid) {
          res.writeHead(401);
          res.end('unsigned artwork fetch');
          return;
        }
      }
      if (artworkPolicy.expired || req.url.includes('expired')) {
        res.writeHead(410);
        res.end('gone');
        return;
      }
      res.writeHead(200, {
        'content-type': 'image/jpeg',
        'content-length': SAMPLE_ARTWORK_BYTES.length,
        'x-content-sha256': SAMPLE_ARTWORK_SHA256
      });
      res.end(SAMPLE_ARTWORK_BYTES);
    });
    await new Promise((resolve) => artworkServer.listen(0, '127.0.0.1', resolve));
    artworkBaseUrl = `http://127.0.0.1:${artworkServer.address().port}`;

    fake = createFakeConnector({ mode: 'test' });
    baseUrl = await fake.start();
  });

  afterAll(async () => {
    await fake.stop();
    await new Promise((resolve, reject) => artworkServer.close((err) => (err ? reject(err) : resolve())));
  });

  beforeEach(() => {
    fake.resetScenario();
    fake.setRequireSignedArtworkFetch(false);
    artworkPolicy.expired = false;
    artworkPolicy.requireSignature = false;
    artworkPolicy.expectedSecret = fake.config.webhookSecret;
    artworkPolicy.fetchCount = 0;
  });

  test('clean_accept creates one external order covering all lines', async () => {
    const beforeCount = fake.state.externalOrderCreateCount;
    const req = makeSubmissionRequest(`${artworkBaseUrl}/tok-clean`);
    const res = await httpRequest(baseUrl, 'POST', '/v1/submissions', {
      body: req,
      headers: { [contract.IDEMPOTENCY_HEADER]: `idem-${crypto.randomUUID()}` },
      secret: fake.config.outboundSecret
    });
    expect(res.statusCode).toBe(201);
    const validated = contract.validateSubmissionResponse(res.json);
    expect(validated.status).toBe('accepted');
    expect(validated.externalOrders).toHaveLength(1);
    expect(fake.state.externalOrderCreateCount).toBe(beforeCount + 1);
  });

  test('async_queued returns 202 queued and transitions to accepted with webhook signed by webhookSecret', async () => {
    fake.setScenario('async_queued');
    const req = makeSubmissionRequest(`${artworkBaseUrl}/tok-async`);
    const res = await httpRequest(baseUrl, 'POST', '/v1/submissions', {
      body: req,
      headers: { [contract.IDEMPOTENCY_HEADER]: `idem-${crypto.randomUUID()}` },
      secret: fake.config.outboundSecret
    });
    expect(res.statusCode).toBe(202);
    expect(contract.validateSubmissionResponse(res.json).status).toBe('queued');

    const webhook = await fake.advanceQueuedSubmission(req.submissionId);
    expect(webhook.envelope.type).toBe('submission.accepted');
    expect(contract.verifyConnectorSignature({
      rawBody: webhook.rawBody,
      signatureHeader: webhook.signature,
      secret: fake.config.webhookSecret
    }).valid).toBe(true);
    // Outbound secret must NOT authenticate inbound webhooks.
    expect(contract.verifyConnectorSignature({
      rawBody: webhook.rawBody,
      signatureHeader: webhook.signature,
      secret: fake.config.outboundSecret
    }).valid).toBe(false);

    const poll = await httpRequest(baseUrl, 'GET', `/v1/submissions/${req.submissionId}`, {
      secret: fake.config.outboundSecret
    });
    expect(poll.statusCode).toBe(200);
    expect(contract.validateSubmissionStatusResponse(poll.json).status).toBe('accepted');
  });

  test('timeout_after_create persists submission so reconciliation and idempotent replay never double-order', async () => {
    fake.setScenario('timeout_after_create');
    const beforeCount = fake.state.externalOrderCreateCount;
    const req = makeSubmissionRequest(`${artworkBaseUrl}/tok-timeout`);
    const idemKey = `idem-${crypto.randomUUID()}`;

    await expect(httpRequest(baseUrl, 'POST', '/v1/submissions', {
      body: req,
      headers: { [contract.IDEMPOTENCY_HEADER]: idemKey },
      secret: fake.config.outboundSecret
    })).rejects.toThrow();

    // Order was created before socket dropped; GET reconciles it cleanly.
    fake.resetScenario();
    const poll = await httpRequest(baseUrl, 'GET', `/v1/submissions/${req.submissionId}`, {
      secret: fake.config.outboundSecret
    });
    expect(poll.statusCode).toBe(200);
    const reconciled = contract.validateSubmissionStatusResponse(poll.json);
    expect(reconciled.status).toBe('accepted');
    expect(fake.state.externalOrderCreateCount).toBe(beforeCount + 1);

    // Replaying with the original Idempotency-Key returns the same external order, never creating a second.
    const replay = await httpRequest(baseUrl, 'POST', '/v1/submissions', {
      body: req,
      headers: { [contract.IDEMPOTENCY_HEADER]: idemKey },
      secret: fake.config.outboundSecret
    });
    expect(replay.statusCode).toBe(200);
    expect(replay.json.externalOrders[0].externalOrderId).toBe(reconciled.externalOrders[0].externalOrderId);
    expect(fake.state.externalOrderCreateCount).toBe(beforeCount + 1);
  });

  test('unknown_sku, invalid_address, and lab_payment_failure produce deterministic rejections', async () => {
    // Unknown SKU
    const badSkuQuote = await httpRequest(baseUrl, 'POST', '/v1/quotes', {
      body: makeQuoteRequest({
        items: [{ orderItemIndex: 0, externalProductCode: 'SKU-DOES-NOT-EXIST', externalOptions: {}, quantity: 1 }]
      }),
      secret: fake.config.outboundSecret
    });
    expect(badSkuQuote.statusCode).toBe(422);
    expect(contract.validateErrorResponse(badSkuQuote.json).code).toBe('UNKNOWN_SKU');

    const badSkuSub = await httpRequest(baseUrl, 'POST', '/v1/submissions', {
      body: makeSubmissionRequest(`${artworkBaseUrl}/tok-sku`, {
        items: [{
          orderItemIndex: 0,
          quantity: 1,
          externalProductCode: 'SKU-DOES-NOT-EXIST',
          externalOptions: {},
          artwork: makeArtworkDescriptor(`${artworkBaseUrl}/tok-sku`)
        }]
      }),
      headers: { [contract.IDEMPOTENCY_HEADER]: `idem-${crypto.randomUUID()}` },
      secret: fake.config.outboundSecret
    });
    expect(badSkuSub.statusCode).toBe(422);
    expect(contract.validateSubmissionResponse(badSkuSub.json)).toMatchObject({
      status: 'rejected',
      rejectionCode: 'UNKNOWN_SKU',
      externalOrders: []
    });

    // Invalid country/address
    const badAddrQuote = await httpRequest(baseUrl, 'POST', '/v1/quotes', {
      body: makeQuoteRequest({ recipient: makeRecipient({ country: 'ZZ' }) }),
      secret: fake.config.outboundSecret
    });
    expect(badAddrQuote.statusCode).toBe(422);
    expect(contract.validateErrorResponse(badAddrQuote.json).code).toBe('INVALID_ADDRESS');

    // Lab payment failure
    fake.setScenario('lab_payment_failure');
    const payFail = await httpRequest(baseUrl, 'POST', '/v1/submissions', {
      body: makeSubmissionRequest(`${artworkBaseUrl}/tok-payfail`),
      headers: { [contract.IDEMPOTENCY_HEADER]: `idem-${crypto.randomUUID()}` },
      secret: fake.config.outboundSecret
    });
    expect(payFail.statusCode).toBe(422);
    expect(contract.validateSubmissionResponse(payFail.json)).toMatchObject({
      status: 'rejected',
      rejectionCode: 'PAYMENT_FAILED',
      externalOrders: []
    });
  });

  test('expired_artwork_url rejects expired link and recovers when retried with fresh capability URL and optional signed fetch', async () => {
    fake.setScenario('expired_artwork_url');
    const expiredReq = makeSubmissionRequest(`${artworkBaseUrl}/tok-expired`);
    const first = await httpRequest(baseUrl, 'POST', '/v1/submissions', {
      body: expiredReq,
      headers: { [contract.IDEMPOTENCY_HEADER]: `idem-${crypto.randomUUID()}` },
      secret: fake.config.outboundSecret
    });
    expect(first.statusCode).toBe(422);
    expect(contract.validateSubmissionResponse(first.json)).toMatchObject({
      status: 'rejected',
      rejectionCode: 'ARTWORK_URL_EXPIRED'
    });

    // Retry with refreshed URL retaining the exact same sha256 (capability token default).
    const refreshedReq = makeSubmissionRequest(`${artworkBaseUrl}/tok-refreshed`, {
      orderId: expiredReq.orderId,
      snapshotHash: expiredReq.snapshotHash,
      artworkVersion: expiredReq.artworkVersion
    });
    const recovered = await httpRequest(baseUrl, 'POST', '/v1/submissions', {
      body: refreshedReq,
      headers: { [contract.IDEMPOTENCY_HEADER]: `idem-${crypto.randomUUID()}` },
      secret: fake.config.outboundSecret
    });
    expect(recovered.statusCode).toBe(201);
    expect(contract.validateSubmissionResponse(recovered.json).status).toBe('accepted');

    // Negative check: unsigned fetch is rejected when artwork server requires signature.
    artworkPolicy.requireSignature = true;
    fake.setRequireSignedArtworkFetch(false);
    const unsignedFetchReq = makeSubmissionRequest(`${artworkBaseUrl}/tok-unsigned-fail`);
    const unsignedRes = await httpRequest(baseUrl, 'POST', '/v1/submissions', {
      body: unsignedFetchReq,
      headers: { [contract.IDEMPOTENCY_HEADER]: `idem-${crypto.randomUUID()}` },
      secret: fake.config.outboundSecret
    });
    expect(unsignedRes.statusCode).toBe(422);
    expect(contract.validateSubmissionResponse(unsignedRes.json)).toMatchObject({
      status: 'rejected',
      rejectionCode: 'ARTWORK_UNREACHABLE'
    });

    // Now test requireSignedArtworkFetch: true capability mode.
    fake.setRequireSignedArtworkFetch(true);
    const caps = await httpRequest(baseUrl, 'GET', '/v1/capabilities', { secret: fake.config.outboundSecret });
    expect(contract.validateCapabilitiesResponse(caps.json).capabilities.requireSignedArtworkFetch).toBe(true);

    const signedFetchReq = makeSubmissionRequest(`${artworkBaseUrl}/tok-signed`);
    const signedRes = await httpRequest(baseUrl, 'POST', '/v1/submissions', {
      body: signedFetchReq,
      headers: { [contract.IDEMPOTENCY_HEADER]: `idem-${crypto.randomUUID()}` },
      secret: fake.config.outboundSecret
    });
    expect(signedRes.statusCode).toBe(201);
    expect(contract.validateSubmissionResponse(signedRes.json).status).toBe('accepted');
    expect(artworkPolicy.fetchCount).toBe(4);
  });

  test('multi_order_partial_dispatch_failure tracks multiple external orders, shipments, and line failures', async () => {
    fake.setScenario('multi_order_partial_dispatch_failure');
    const [m1, m2] = exampleMappings.profileMappings;
    const req = makeSubmissionRequest(`${artworkBaseUrl}/tok-multi`, {
      items: [
        {
          orderItemIndex: 0,
          quantity: 1,
          externalProductCode: m1.externalProductCode,
          externalOptions: m1.externalOptions,
          artwork: makeArtworkDescriptor(`${artworkBaseUrl}/tok-multi-0`)
        },
        {
          orderItemIndex: 1,
          quantity: 2,
          externalProductCode: m2.externalProductCode,
          externalOptions: m2.externalOptions,
          artwork: makeArtworkDescriptor(`${artworkBaseUrl}/tok-multi-1`)
        }
      ]
    });

    const created = await httpRequest(baseUrl, 'POST', '/v1/submissions', {
      body: req,
      headers: { [contract.IDEMPOTENCY_HEADER]: `idem-${crypto.randomUUID()}` },
      secret: fake.config.outboundSecret
    });
    expect(created.statusCode).toBe(201);
    const subRes = contract.validateSubmissionResponse(created.json);
    expect(subRes.externalOrders).toHaveLength(2);

    const poll = await httpRequest(baseUrl, 'GET', `/v1/submissions/${req.submissionId}`, {
      secret: fake.config.outboundSecret
    });
    expect(poll.statusCode).toBe(200);
    const status = contract.validateSubmissionStatusResponse(poll.json);
    expect(status.status).toBe('partially_dispatched');
    expect(status.externalOrders.map((o) => o.status)).toEqual(['dispatched', 'failed']);
    expect(status.externalOrders[1].lineAllocations[0]).toMatchObject({
      orderItemIndex: 1,
      quantity: 2,
      status: 'failed',
      rawStatus: 'PAPER_STOCK_OUT'
    });
    expect(status.shipments).toHaveLength(1);
    expect(status.shipments[0].items).toEqual([{ orderItemIndex: 0, quantity: 1 }]);
  });

  test('duplicate_and_out_of_order_webhooks deliver validly signed raw HTTP callbacks', async () => {
    const req = makeSubmissionRequest(`${artworkBaseUrl}/tok-ooo`);
    const created = await httpRequest(baseUrl, 'POST', '/v1/submissions', {
      body: req,
      headers: { [contract.IDEMPOTENCY_HEADER]: `idem-${crypto.randomUUID()}` },
      secret: fake.config.outboundSecret
    });
    expect(created.statusCode).toBe(201);

    const receivedOverHttp = [];
    const sink = http.createServer((wReq, wRes) => {
      const chunks = [];
      wReq.on('data', (chunk) => chunks.push(chunk));
      wReq.on('end', () => {
        const rawBody = Buffer.concat(chunks).toString('utf8');
        receivedOverHttp.push({
          rawBody,
          signature: wReq.headers[contract.SIGNATURE_HEADER]
        });
        wRes.writeHead(200, { 'content-type': 'application/json' });
        wRes.end(JSON.stringify({ ok: true }));
      });
    });
    await new Promise((resolve) => sink.listen(0, '127.0.0.1', resolve));
    const sinkUrl = `http://127.0.0.1:${sink.address().port}/api/print-sales/connectors/${fake.config.connectionId}/events`;

    try {
      const delivered = await fake.emitDuplicateAndOutOfOrderWebhooks(req.submissionId, sinkUrl);
      expect(delivered).toHaveLength(3);
      expect(receivedOverHttp).toHaveLength(3);

      const seenEventIds = new Set();
      let duplicateCount = 0;
      for (const wire of receivedOverHttp) {
        expect(contract.verifyConnectorSignature({
          rawBody: wire.rawBody,
          signatureHeader: wire.signature,
          secret: fake.config.webhookSecret
        }).valid).toBe(true);
        expect(contract.verifyConnectorSignature({
          rawBody: wire.rawBody,
          signatureHeader: wire.signature,
          secret: fake.config.outboundSecret
        }).valid).toBe(false);
        const env = contract.validateWebhookEvent(JSON.parse(wire.rawBody));
        expect(env.mode).toBe('test');
        if (seenEventIds.has(env.eventId)) duplicateCount += 1;
        seenEventIds.add(env.eventId);
      }
      expect(duplicateCount).toBe(1);
      expect(delivered[0].envelope.type).toBe('shipment.created');
      expect(delivered[2].envelope.type).toBe('submission.accepted');
      expect(Date.parse(delivered[2].envelope.occurredAt)).toBeLessThan(Date.parse(delivered[0].envelope.occurredAt));
    } finally {
      await new Promise((resolve, reject) => sink.close((err) => (err ? reject(err) : resolve())));
    }
  });

  test('cancel_confirmed and cancel_refused enforce explicit cancellation outcomes', async () => {
    // Confirmed cancellation
    const req1 = makeSubmissionRequest(`${artworkBaseUrl}/tok-c1`);
    await httpRequest(baseUrl, 'POST', '/v1/submissions', {
      body: req1,
      headers: { [contract.IDEMPOTENCY_HEADER]: `idem-${crypto.randomUUID()}` },
      secret: fake.config.outboundSecret
    });
    const c1 = await httpRequest(baseUrl, 'POST', `/v1/submissions/${req1.submissionId}/cancel`, {
      body: { contractVersion: '1.0', mode: 'test', reason: 'Customer requested cancel' },
      secret: fake.config.outboundSecret
    });
    expect(c1.statusCode).toBe(200);
    expect(contract.validateCancelResponse(c1.json).status).toBe('cancelled');
    expect(fake.state.webhooks.at(-1).envelope.type).toBe('cancellation.confirmed');

    // Refused cancellation (already in production)
    fake.setScenario('cancel_refused');
    const req2 = makeSubmissionRequest(`${artworkBaseUrl}/tok-c2`);
    await httpRequest(baseUrl, 'POST', '/v1/submissions', {
      body: req2,
      headers: { [contract.IDEMPOTENCY_HEADER]: `idem-${crypto.randomUUID()}` },
      secret: fake.config.outboundSecret
    });
    const c2 = await httpRequest(baseUrl, 'POST', `/v1/submissions/${req2.submissionId}/cancel`, {
      body: { contractVersion: '1.0', mode: 'test', reason: 'Too late cancel' },
      secret: fake.config.outboundSecret
    });
    expect(c2.statusCode).toBe(200);
    const refused = contract.validateCancelResponse(c2.json);
    expect(refused.status).toBe('refused');
    expect(refused.reason).toBeTruthy();
    expect(fake.state.webhooks.at(-1).envelope.type).toBe('cancellation.refused');
  });

  test('mode_mismatch is rejected on requests (/quotes, /submissions, /cancel) and surfaced on response override', async () => {
    // Request-side mode mismatch against a test-mode connector returns 422 MODE_MISMATCH.
    const liveQuote = await httpRequest(baseUrl, 'POST', '/v1/quotes', {
      body: makeQuoteRequest({ mode: 'live' }),
      secret: fake.config.outboundSecret
    });
    expect(liveQuote.statusCode).toBe(422);
    expect(contract.validateErrorResponse(liveQuote.json)).toMatchObject({
      code: 'MODE_MISMATCH',
      mode: 'test'
    });

    const liveSub = await httpRequest(baseUrl, 'POST', '/v1/submissions', {
      body: makeSubmissionRequest(`${artworkBaseUrl}/tok-mode-sub`, { mode: 'live' }),
      headers: { [contract.IDEMPOTENCY_HEADER]: `idem-${crypto.randomUUID()}` },
      secret: fake.config.outboundSecret
    });
    expect(liveSub.statusCode).toBe(422);
    expect(contract.validateSubmissionResponse(liveSub.json)).toMatchObject({
      status: 'rejected',
      rejectionCode: 'MODE_MISMATCH',
      mode: 'test'
    });

    const validSub = makeSubmissionRequest(`${artworkBaseUrl}/tok-mode-cancel`);
    await httpRequest(baseUrl, 'POST', '/v1/submissions', {
      body: validSub,
      headers: { [contract.IDEMPOTENCY_HEADER]: `idem-${crypto.randomUUID()}` },
      secret: fake.config.outboundSecret
    });
    const liveCancel = await httpRequest(baseUrl, 'POST', `/v1/submissions/${validSub.submissionId}/cancel`, {
      body: { contractVersion: '1.0', mode: 'live', reason: 'Wrong mode cancel' },
      secret: fake.config.outboundSecret
    });
    expect(liveCancel.statusCode).toBe(422);
    expect(contract.validateErrorResponse(liveCancel.json)).toMatchObject({
      code: 'MODE_MISMATCH',
      mode: 'test'
    });

    // Response-side mode_mismatch scenario surfaces live mode against test config.
    fake.setScenario('mode_mismatch');
    const caps = await httpRequest(baseUrl, 'GET', '/v1/capabilities', { secret: fake.config.outboundSecret });
    expect(caps.statusCode).toBe(200);
    const validated = contract.validateCapabilitiesResponse(caps.json);
    expect(validated.mode).toBe('live');
    expect(validated.mode).not.toBe(fake.config.mode);
  });

  test('validates optional artworkPush capability and POST /v1/submissions/:id/artwork schemas', async () => {
    const baseCaps = {
      contractVersion: contract.CONTRACT_VERSION,
      mode: 'test',
      providerLabel: 'Older Connector',
      capabilities: {
        quote: true,
        cancel: true,
        statusPoll: true,
        requireSignedArtworkFetch: false,
        maxArtworkBytes: 1024 * 1024,
        formats: ['jpeg'],
        colourSpaces: ['srgb'],
        addressFields: ['name', 'line1', 'city', 'postalCode', 'country'],
      },
      webhookEvents: ['submission.accepted'],
    };
    expect(contract.validateCapabilitiesResponse(baseCaps).capabilities.artworkPush).toBe(false);
    expect(contract.validateCapabilitiesResponse({
      ...baseCaps,
      capabilities: { ...baseCaps.capabilities, artworkPush: true },
    }).capabilities.artworkPush).toBe(true);

    const subId = crypto.randomUUID();
    const artworkVersion = 'a'.repeat(64);
    const expiresAt = new Date(Date.now() + 3600_000).toISOString();
    const validReq = {
      contractVersion: contract.CONTRACT_VERSION,
      mode: 'test',
      submissionId: subId,
      artworkVersion,
      expiresAt,
      grants: [{
        orderItemIndex: 0,
        quantity: 1,
        url: 'https://picpeak.example/api/print-sales/artwork/tok-1',
        expiresAt,
        sha256: 'b'.repeat(64),
        sizeBytes: 1234,
        mimeType: 'image/jpeg',
      }],
    };
    expect(contract.validateArtworkLinksRequest(validReq)).toEqual(validReq);
    expect(() => contract.validateArtworkLinksRequest({ ...validReq, extra: true })).toThrow();
    expect(() => contract.validateArtworkLinksRequest({ ...validReq, submissionId: 'not-a-uuid' })).toThrow();

    const validRes = {
      contractVersion: contract.CONTRACT_VERSION,
      mode: 'test',
      submissionId: subId,
      artworkVersion,
      accepted: true,
      count: 1,
    };
    expect(contract.validateArtworkLinksResponse(validRes)).toEqual(validRes);
    expect(() => contract.validateArtworkLinksResponse({ ...validRes, extra: true })).toThrow();
    expect(() => contract.validateArtworkLinksResponse({ ...validRes, mode: 'invalid' })).toThrow();
  });
});
