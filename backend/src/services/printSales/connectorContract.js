'use strict';

const crypto = require('crypto');
const { ValidationError } = require('../../utils/errors');
const { timingSafeEqualStr } = require('../../utils/timingSafe');

const CONTRACT_VERSION = '1.0';
const SIGNATURE_HEADER = 'x-picpeak-lab-signature';
const IDEMPOTENCY_HEADER = 'idempotency-key';
const DEFAULT_SIGNATURE_TOLERANCE_SECONDS = 300;

const MODES = Object.freeze(['test', 'live']);
const ARTWORK_FORMATS = Object.freeze(['jpeg', 'png', 'tiff']);
const COLOUR_SPACES = Object.freeze(['srgb', 'adobe-rgb-1998', 'display-p3', 'prophoto-rgb']);
const ARTWORK_MIME_TYPES = Object.freeze(['image/jpeg', 'image/png', 'image/tiff']);
const ADDRESS_FIELDS = Object.freeze([
  'name', 'line1', 'line2', 'city', 'region', 'postalCode', 'country', 'phone', 'email'
]);
const WEBHOOK_EVENT_TYPES = Object.freeze([
  'submission.accepted',
  'submission.rejected',
  'order.updated',
  'shipment.created',
  'shipment.updated',
  'cancellation.confirmed',
  'cancellation.refused'
]);
const SUBMISSION_RESULT_STATUSES = Object.freeze(['queued', 'accepted', 'rejected']);
const SUBMISSION_POLL_STATUSES = Object.freeze([
  'queued',
  'accepted',
  'rejected',
  'partially_dispatched',
  'dispatched',
  'cancel_pending',
  'cancelled',
  'failed'
]);
const EXTERNAL_ORDER_STATUSES = Object.freeze([
  'queued',
  'accepted',
  'in_production',
  'partially_dispatched',
  'dispatched',
  'failed',
  'cancelled'
]);
const LINE_ALLOCATION_STATUSES = Object.freeze([
  'allocated',
  'in_production',
  'dispatched',
  'failed',
  'cancelled'
]);
const SHIPMENT_STATUSES = Object.freeze(['created', 'in_transit', 'delivered', 'exception']);
const CANCEL_STATUSES = Object.freeze(['cancelled', 'cancel_pending', 'refused']);

const UUID_RE = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const SHA256_RE = /^[a-f0-9]{64}$/;
const CURRENCY_RE = /^[A-Z]{3}$/;
const COUNTRY_RE = /^[A-Z]{2}$/;
const ISO_DATETIME_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/;
const IDEMPOTENCY_KEY_RE = /^[!-~]{16,128}$/;

function fail(message, details = null) {
  throw new ValidationError(message, details);
}

function assertPlainObject(value, allowedKeys, label) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    fail(`${label} must be an object`);
  }
  const unknown = Object.keys(value).filter((key) => !allowedKeys.includes(key));
  if (unknown.length > 0) {
    fail(`${label} contains unknown field(s): ${unknown.join(', ')}`, { unknownFields: unknown });
  }
  return value;
}

function assertNoControlChars(str, label) {
  for (let i = 0; i < str.length; i += 1) {
    const code = str.charCodeAt(i);
    if (code < 32 || code === 127) {
      fail(`${label} contains invalid control characters`);
    }
  }
}

function requireString(value, min, max, label) {
  if (typeof value !== 'string') {
    fail(`${label} must be a string`);
  }
  assertNoControlChars(value, label);
  if (value.length < min || value.length > max) {
    fail(`${label} length must be between ${min} and ${max}`);
  }
  if (min > 0 && value.trim().length === 0) {
    fail(`${label} must not be blank`);
  }
  return value;
}

function requireInt(value, min, max, label) {
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    fail(`${label} must be an integer between ${min} and ${max}`);
  }
  return value;
}

function requireNumber(value, min, max, label, { exclusiveMin = false } = {}) {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    fail(`${label} must be a finite number`);
  }
  const belowMin = exclusiveMin ? value <= min : value < min;
  if (belowMin || value > max) {
    fail(`${label} is out of range`);
  }
  return value;
}

function requireBoolean(value, label) {
  if (typeof value !== 'boolean') {
    fail(`${label} must be a boolean`);
  }
  return value;
}

function requireEnum(value, allowed, label) {
  if (typeof value !== 'string' || !allowed.includes(value)) {
    fail(`${label} must be one of: ${allowed.join(', ')}`);
  }
  return value;
}

function requireRegex(value, regex, label) {
  if (typeof value !== 'string' || !regex.test(value)) {
    fail(`${label} has invalid format`);
  }
  return value;
}

function requireIsoTimestamp(value, label) {
  requireRegex(value, ISO_DATETIME_RE, label);
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed)) {
    fail(`${label} is not a valid ISO-8601 timestamp`);
  }
  return value;
}

function requireUrl(value, { httpsOnly = false, maxLength = 2048 } = {}, label = 'url') {
  requireString(value, 1, maxLength, label);
  let parsed;
  try {
    parsed = new URL(value);
  } catch {
    fail(`${label} must be a valid URL`);
  }
  const allowedProtocols = httpsOnly ? ['https:'] : ['http:', 'https:'];
  if (!allowedProtocols.includes(parsed.protocol)) {
    fail(`${label} must use ${allowedProtocols.join(' or ')}`);
  }
  if (parsed.username || parsed.password) {
    fail(`${label} must not contain embedded credentials`);
  }
  return value;
}

function requireContractVersion(value, label = 'contractVersion') {
  if (value !== CONTRACT_VERSION) {
    fail(`${label} must be "${CONTRACT_VERSION}"`);
  }
  return value;
}

function requireMode(value, label = 'mode') {
  return requireEnum(value, MODES, label);
}

function assertUniqueEnumArray(value, allowed, minItems, label) {
  if (!Array.isArray(value) || value.length < minItems) {
    fail(`${label} must be an array with at least ${minItems} item(s)`);
  }
  const seen = new Set();
  const out = [];
  for (let i = 0; i < value.length; i += 1) {
    const item = requireEnum(value[i], allowed, `${label}[${i}]`);
    if (seen.has(item)) {
      fail(`${label} contains duplicate entry "${item}"`);
    }
    seen.add(item);
    out.push(item);
  }
  return out;
}

function validateExternalOptions(value, label = 'externalOptions') {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    fail(`${label} must be an object`);
  }
  const keys = Object.keys(value).sort();
  if (keys.length > 25) {
    fail(`${label} supports at most 25 entries`);
  }
  const result = {};
  for (const key of keys) {
    const val = value[key];
    requireString(key, 1, 64, `${label} key`);
    if (typeof val === 'string') {
      requireString(val, 0, 200, `${label}.${key}`);
    } else if (typeof val === 'number') {
      if (!Number.isFinite(val)) {
        fail(`${label}.${key} must be a finite number`);
      }
    } else if (typeof val !== 'boolean') {
      fail(`${label}.${key} must be a string, number, or boolean`);
    }
    result[key] = val;
  }
  return result;
}

function validateRecipient(value, label = 'recipient') {
  assertPlainObject(
    value,
    ['name', 'line1', 'line2', 'city', 'region', 'postalCode', 'country', 'phone', 'email'],
    label
  );
  const out = {
    name: requireString(value.name, 1, 120, `${label}.name`),
    line1: requireString(value.line1, 1, 200, `${label}.line1`),
    city: requireString(value.city, 1, 100, `${label}.city`),
    postalCode: requireString(value.postalCode, 1, 30, `${label}.postalCode`),
    country: requireRegex(value.country, COUNTRY_RE, `${label}.country`)
  };
  if (value.line2 !== undefined) out.line2 = requireString(value.line2, 0, 200, `${label}.line2`);
  if (value.region !== undefined) out.region = requireString(value.region, 0, 100, `${label}.region`);
  if (value.phone !== undefined) out.phone = requireString(value.phone, 0, 40, `${label}.phone`);
  if (value.email !== undefined) out.email = requireString(value.email, 0, 254, `${label}.email`);
  return out;
}

function validateArtworkDescriptor(value, label = 'artwork') {
  assertPlainObject(
    value,
    [
      'url', 'expiresAt', 'sha256', 'sizeBytes', 'mimeType',
      'widthPx', 'heightPx', 'widthMm', 'heightMm', 'dpi', 'colourSpace'
    ],
    label
  );
  return {
    url: requireUrl(value.url, { httpsOnly: false, maxLength: 2048 }, `${label}.url`),
    expiresAt: requireIsoTimestamp(value.expiresAt, `${label}.expiresAt`),
    sha256: requireRegex(value.sha256, SHA256_RE, `${label}.sha256`),
    sizeBytes: requireInt(value.sizeBytes, 1, 268435456, `${label}.sizeBytes`),
    mimeType: requireEnum(value.mimeType, ARTWORK_MIME_TYPES, `${label}.mimeType`),
    widthPx: requireInt(value.widthPx, 1, 60000, `${label}.widthPx`),
    heightPx: requireInt(value.heightPx, 1, 60000, `${label}.heightPx`),
    widthMm: requireNumber(value.widthMm, 0, 5000, `${label}.widthMm`, { exclusiveMin: true }),
    heightMm: requireNumber(value.heightMm, 0, 5000, `${label}.heightMm`, { exclusiveMin: true }),
    dpi: requireNumber(value.dpi, 72, 600, `${label}.dpi`),
    colourSpace: requireEnum(value.colourSpace, COLOUR_SPACES, `${label}.colourSpace`)
  };
}

function validateLineAllocation(value, label = 'lineAllocation') {
  assertPlainObject(value, ['orderItemIndex', 'quantity', 'status', 'rawStatus'], label);
  const out = {
    orderItemIndex: requireInt(value.orderItemIndex, 0, 999, `${label}.orderItemIndex`),
    quantity: requireInt(value.quantity, 1, 100, `${label}.quantity`),
    status: requireEnum(value.status, LINE_ALLOCATION_STATUSES, `${label}.status`)
  };
  if (value.rawStatus !== undefined) {
    out.rawStatus = requireString(value.rawStatus, 1, 128, `${label}.rawStatus`);
  }
  return out;
}

function validateExternalOrder(value, label = 'externalOrder') {
  assertPlainObject(value, ['externalOrderId', 'status', 'rawProviderStatus', 'lineAllocations'], label);
  if (!Array.isArray(value.lineAllocations) || value.lineAllocations.length < 1 || value.lineAllocations.length > 100) {
    fail(`${label}.lineAllocations must contain between 1 and 100 entries`);
  }
  return {
    externalOrderId: requireString(value.externalOrderId, 1, 128, `${label}.externalOrderId`),
    status: requireEnum(value.status, EXTERNAL_ORDER_STATUSES, `${label}.status`),
    rawProviderStatus: requireString(value.rawProviderStatus, 1, 200, `${label}.rawProviderStatus`),
    lineAllocations: value.lineAllocations.map((entry, idx) =>
      validateLineAllocation(entry, `${label}.lineAllocations[${idx}]`)
    )
  };
}

function validateShipment(value, label = 'shipment') {
  assertPlainObject(
    value,
    [
      'externalShipmentId', 'externalOrderId', 'carrier', 'trackingNumber',
      'trackingUrl', 'status', 'shippedAt', 'deliveredAt', 'items'
    ],
    label
  );
  if (!Array.isArray(value.items) || value.items.length < 1 || value.items.length > 100) {
    fail(`${label}.items must contain between 1 and 100 entries`);
  }
  const out = {
    externalShipmentId: requireString(value.externalShipmentId, 1, 128, `${label}.externalShipmentId`),
    carrier: requireString(value.carrier, 1, 120, `${label}.carrier`),
    trackingNumber: requireString(value.trackingNumber, 1, 200, `${label}.trackingNumber`),
    status: requireEnum(value.status, SHIPMENT_STATUSES, `${label}.status`),
    items: value.items.map((item, idx) => {
      assertPlainObject(item, ['orderItemIndex', 'quantity'], `${label}.items[${idx}]`);
      return {
        orderItemIndex: requireInt(item.orderItemIndex, 0, 999, `${label}.items[${idx}].orderItemIndex`),
        quantity: requireInt(item.quantity, 1, 100, `${label}.items[${idx}].quantity`)
      };
    })
  };
  if (value.externalOrderId !== undefined) {
    out.externalOrderId = requireString(value.externalOrderId, 1, 128, `${label}.externalOrderId`);
  }
  if (value.trackingUrl !== undefined) {
    out.trackingUrl = requireUrl(value.trackingUrl, { httpsOnly: true, maxLength: 512 }, `${label}.trackingUrl`);
  }
  if (value.shippedAt !== undefined) {
    out.shippedAt = requireIsoTimestamp(value.shippedAt, `${label}.shippedAt`);
  }
  if (value.deliveredAt !== undefined) {
    out.deliveredAt = requireIsoTimestamp(value.deliveredAt, `${label}.deliveredAt`);
  }
  return out;
}

function validateIdempotencyKey(value) {
  return requireRegex(value, IDEMPOTENCY_KEY_RE, 'Idempotency-Key');
}

function validateCapabilitiesResponse(payload) {
  assertPlainObject(
    payload,
    ['contractVersion', 'mode', 'providerLabel', 'connectorVersion', 'capabilities', 'webhookEvents'],
    'CapabilitiesResponse'
  );
  const caps = assertPlainObject(
    payload.capabilities,
    [
      'quote', 'cancel', 'statusPoll', 'requireSignedArtworkFetch',
      'artworkPush',
      'maxArtworkBytes', 'formats', 'colourSpaces', 'addressFields'
    ],
    'CapabilitiesResponse.capabilities'
  );
  const out = {
    contractVersion: requireContractVersion(payload.contractVersion),
    mode: requireMode(payload.mode),
    providerLabel: requireString(payload.providerLabel, 1, 120, 'providerLabel'),
    capabilities: {
      quote: requireBoolean(caps.quote, 'capabilities.quote'),
      cancel: requireBoolean(caps.cancel, 'capabilities.cancel'),
      statusPoll: requireBoolean(caps.statusPoll, 'capabilities.statusPoll'),
      requireSignedArtworkFetch: requireBoolean(
        caps.requireSignedArtworkFetch,
        'capabilities.requireSignedArtworkFetch'
      ),
      artworkPush: caps.artworkPush === undefined
        ? false
        : requireBoolean(caps.artworkPush, 'capabilities.artworkPush'),
      maxArtworkBytes: requireInt(caps.maxArtworkBytes, 1, 1073741824, 'capabilities.maxArtworkBytes'),
      formats: assertUniqueEnumArray(caps.formats, ARTWORK_FORMATS, 1, 'capabilities.formats'),
      colourSpaces: assertUniqueEnumArray(caps.colourSpaces, COLOUR_SPACES, 1, 'capabilities.colourSpaces'),
      addressFields: assertUniqueEnumArray(caps.addressFields, ADDRESS_FIELDS, 0, 'capabilities.addressFields')
    },
    webhookEvents: assertUniqueEnumArray(payload.webhookEvents, WEBHOOK_EVENT_TYPES, 1, 'webhookEvents')
  };
  if (payload.connectorVersion !== undefined) {
    out.connectorVersion = requireString(payload.connectorVersion, 1, 64, 'connectorVersion');
  }
  return out;
}

function validateQuoteRequest(payload) {
  assertPlainObject(
    payload,
    ['contractVersion', 'mode', 'currencyHint', 'recipient', 'shippingServiceCode', 'items'],
    'QuoteRequest'
  );
  if (!Array.isArray(payload.items) || payload.items.length < 1 || payload.items.length > 20) {
    fail('QuoteRequest.items must contain between 1 and 20 items');
  }
  const seenIndices = new Set();
  const items = payload.items.map((item, idx) => {
    assertPlainObject(
      item,
      ['orderItemIndex', 'externalProductCode', 'externalOptions', 'quantity'],
      `QuoteRequest.items[${idx}]`
    );
    const orderItemIndex = requireInt(item.orderItemIndex, 0, 999, `QuoteRequest.items[${idx}].orderItemIndex`);
    if (seenIndices.has(orderItemIndex)) {
      fail(`Duplicate orderItemIndex ${orderItemIndex} in QuoteRequest.items`);
    }
    seenIndices.add(orderItemIndex);
    return {
      orderItemIndex,
      externalProductCode: requireString(
        item.externalProductCode,
        1,
        200,
        `QuoteRequest.items[${idx}].externalProductCode`
      ),
      externalOptions: validateExternalOptions(item.externalOptions, `QuoteRequest.items[${idx}].externalOptions`),
      quantity: requireInt(item.quantity, 1, 100, `QuoteRequest.items[${idx}].quantity`)
    };
  });
  const out = {
    contractVersion: requireContractVersion(payload.contractVersion),
    mode: requireMode(payload.mode),
    recipient: validateRecipient(payload.recipient, 'QuoteRequest.recipient'),
    shippingServiceCode: requireString(payload.shippingServiceCode, 1, 200, 'QuoteRequest.shippingServiceCode'),
    items
  };
  if (payload.currencyHint !== undefined) {
    out.currencyHint = requireRegex(payload.currencyHint, CURRENCY_RE, 'QuoteRequest.currencyHint');
  }
  return out;
}

function validateQuoteResponse(payload) {
  assertPlainObject(
    payload,
    [
      'contractVersion', 'mode', 'quoteId', 'currency',
      'itemsTotalMinor', 'shippingMinor', 'taxMinor', 'totalMinor',
      'taxIncluded', 'isEstimate', 'expiresAt', 'warnings'
    ],
    'QuoteResponse'
  );
  if (!Array.isArray(payload.warnings) || payload.warnings.length > 20) {
    fail('QuoteResponse.warnings must be an array of at most 20 strings');
  }
  const out = {
    contractVersion: requireContractVersion(payload.contractVersion),
    mode: requireMode(payload.mode),
    quoteId: requireString(payload.quoteId, 1, 128, 'QuoteResponse.quoteId'),
    currency: requireRegex(payload.currency, CURRENCY_RE, 'QuoteResponse.currency'),
    itemsTotalMinor: requireInt(payload.itemsTotalMinor, 0, Number.MAX_SAFE_INTEGER, 'QuoteResponse.itemsTotalMinor'),
    shippingMinor: requireInt(payload.shippingMinor, 0, Number.MAX_SAFE_INTEGER, 'QuoteResponse.shippingMinor'),
    taxMinor: requireInt(payload.taxMinor, 0, Number.MAX_SAFE_INTEGER, 'QuoteResponse.taxMinor'),
    totalMinor: requireInt(payload.totalMinor, 0, Number.MAX_SAFE_INTEGER, 'QuoteResponse.totalMinor'),
    isEstimate: requireBoolean(payload.isEstimate, 'QuoteResponse.isEstimate'),
    expiresAt: requireIsoTimestamp(payload.expiresAt, 'QuoteResponse.expiresAt'),
    warnings: payload.warnings.map((w, idx) => requireString(w, 1, 300, `QuoteResponse.warnings[${idx}]`))
  };
  if (payload.taxIncluded !== undefined) {
    out.taxIncluded = requireBoolean(payload.taxIncluded, 'QuoteResponse.taxIncluded');
  }
  return out;
}

function validateSubmissionRequest(payload) {
  assertPlainObject(
    payload,
    [
      'contractVersion', 'submissionId', 'orderId', 'mode',
      'snapshotHash', 'artworkVersion', 'quoteId',
      'recipient', 'shippingServiceCode', 'items'
    ],
    'SubmissionRequest'
  );
  if (!Array.isArray(payload.items) || payload.items.length < 1 || payload.items.length > 20) {
    fail('SubmissionRequest.items must contain between 1 and 20 items');
  }
  const seenIndices = new Set();
  const items = payload.items.map((item, idx) => {
    assertPlainObject(
      item,
      ['orderItemIndex', 'quantity', 'externalProductCode', 'externalOptions', 'artwork'],
      `SubmissionRequest.items[${idx}]`
    );
    const orderItemIndex = requireInt(item.orderItemIndex, 0, 999, `SubmissionRequest.items[${idx}].orderItemIndex`);
    if (seenIndices.has(orderItemIndex)) {
      fail(`Duplicate orderItemIndex ${orderItemIndex} in SubmissionRequest.items`);
    }
    seenIndices.add(orderItemIndex);
    return {
      orderItemIndex,
      quantity: requireInt(item.quantity, 1, 100, `SubmissionRequest.items[${idx}].quantity`),
      externalProductCode: requireString(
        item.externalProductCode,
        1,
        200,
        `SubmissionRequest.items[${idx}].externalProductCode`
      ),
      externalOptions: validateExternalOptions(
        item.externalOptions,
        `SubmissionRequest.items[${idx}].externalOptions`
      ),
      artwork: validateArtworkDescriptor(item.artwork, `SubmissionRequest.items[${idx}].artwork`)
    };
  });
  const out = {
    contractVersion: requireContractVersion(payload.contractVersion),
    submissionId: requireRegex(payload.submissionId, UUID_RE, 'SubmissionRequest.submissionId'),
    orderId: requireRegex(payload.orderId, UUID_RE, 'SubmissionRequest.orderId'),
    mode: requireMode(payload.mode),
    snapshotHash: requireRegex(payload.snapshotHash, SHA256_RE, 'SubmissionRequest.snapshotHash'),
    artworkVersion: requireRegex(payload.artworkVersion, SHA256_RE, 'SubmissionRequest.artworkVersion'),
    recipient: validateRecipient(payload.recipient, 'SubmissionRequest.recipient'),
    shippingServiceCode: requireString(payload.shippingServiceCode, 1, 200, 'SubmissionRequest.shippingServiceCode'),
    items
  };
  if (payload.quoteId !== undefined) {
    out.quoteId = requireString(payload.quoteId, 1, 128, 'SubmissionRequest.quoteId');
  }
  return out;
}

function validateSubmissionResponse(payload) {
  assertPlainObject(
    payload,
    [
      'contractVersion', 'mode', 'submissionId', 'status',
      'providerSubmissionRef', 'externalOrders', 'rejectionCode', 'rejectionMessage'
    ],
    'SubmissionResponse'
  );
  if (!Array.isArray(payload.externalOrders) || payload.externalOrders.length > 50) {
    fail('SubmissionResponse.externalOrders must be an array of at most 50 entries');
  }
  const status = requireEnum(payload.status, SUBMISSION_RESULT_STATUSES, 'SubmissionResponse.status');
  const out = {
    contractVersion: requireContractVersion(payload.contractVersion),
    mode: requireMode(payload.mode),
    submissionId: requireRegex(payload.submissionId, UUID_RE, 'SubmissionResponse.submissionId'),
    status,
    externalOrders: payload.externalOrders.map((entry, idx) =>
      validateExternalOrder(entry, `SubmissionResponse.externalOrders[${idx}]`)
    )
  };
  if (payload.providerSubmissionRef !== undefined) {
    out.providerSubmissionRef = requireString(
      payload.providerSubmissionRef,
      1,
      200,
      'SubmissionResponse.providerSubmissionRef'
    );
  }
  if (payload.rejectionCode !== undefined) {
    out.rejectionCode = requireString(payload.rejectionCode, 1, 64, 'SubmissionResponse.rejectionCode');
  }
  if (payload.rejectionMessage !== undefined) {
    out.rejectionMessage = requireString(payload.rejectionMessage, 1, 500, 'SubmissionResponse.rejectionMessage');
  }
  if (status === 'rejected' && (!out.rejectionCode || !out.rejectionMessage)) {
    fail('SubmissionResponse requires rejectionCode and rejectionMessage when status is rejected');
  }
  return out;
}

function validateSubmissionStatusResponse(payload) {
  assertPlainObject(
    payload,
    [
      'contractVersion', 'mode', 'submissionId', 'status',
      'providerSubmissionRef', 'externalOrders', 'shipments',
      'rawProviderStatus', 'rejectionCode', 'rejectionMessage', 'updatedAt'
    ],
    'SubmissionStatusResponse'
  );
  if (!Array.isArray(payload.externalOrders) || payload.externalOrders.length > 50) {
    fail('SubmissionStatusResponse.externalOrders must be an array of at most 50 entries');
  }
  if (!Array.isArray(payload.shipments) || payload.shipments.length > 100) {
    fail('SubmissionStatusResponse.shipments must be an array of at most 100 entries');
  }
  const out = {
    contractVersion: requireContractVersion(payload.contractVersion),
    mode: requireMode(payload.mode),
    submissionId: requireRegex(payload.submissionId, UUID_RE, 'SubmissionStatusResponse.submissionId'),
    status: requireEnum(payload.status, SUBMISSION_POLL_STATUSES, 'SubmissionStatusResponse.status'),
    externalOrders: payload.externalOrders.map((entry, idx) =>
      validateExternalOrder(entry, `SubmissionStatusResponse.externalOrders[${idx}]`)
    ),
    shipments: payload.shipments.map((entry, idx) =>
      validateShipment(entry, `SubmissionStatusResponse.shipments[${idx}]`)
    ),
    updatedAt: requireIsoTimestamp(payload.updatedAt, 'SubmissionStatusResponse.updatedAt')
  };
  if (payload.providerSubmissionRef !== undefined) {
    out.providerSubmissionRef = requireString(
      payload.providerSubmissionRef,
      1,
      200,
      'SubmissionStatusResponse.providerSubmissionRef'
    );
  }
  if (payload.rawProviderStatus !== undefined) {
    out.rawProviderStatus = requireString(
      payload.rawProviderStatus,
      1,
      200,
      'SubmissionStatusResponse.rawProviderStatus'
    );
  }
  if (payload.rejectionCode !== undefined) {
    out.rejectionCode = requireString(payload.rejectionCode, 1, 64, 'SubmissionStatusResponse.rejectionCode');
  }
  if (payload.rejectionMessage !== undefined) {
    out.rejectionMessage = requireString(payload.rejectionMessage, 1, 500, 'SubmissionStatusResponse.rejectionMessage');
  }
  return out;
}

function validateCancelRequest(payload) {
  assertPlainObject(payload, ['contractVersion', 'mode', 'reason'], 'CancelRequest');
  const out = {
    contractVersion: requireContractVersion(payload.contractVersion),
    mode: requireMode(payload.mode)
  };
  if (payload.reason !== undefined) {
    out.reason = requireString(payload.reason, 1, 500, 'CancelRequest.reason');
  }
  return out;
}

function validateCancelResponse(payload) {
  assertPlainObject(
    payload,
    ['contractVersion', 'mode', 'submissionId', 'status', 'reason', 'affectedExternalOrders'],
    'CancelResponse'
  );
  if (!Array.isArray(payload.affectedExternalOrders) || payload.affectedExternalOrders.length > 50) {
    fail('CancelResponse.affectedExternalOrders must be an array of at most 50 entries');
  }
  const status = requireEnum(payload.status, CANCEL_STATUSES, 'CancelResponse.status');
  const out = {
    contractVersion: requireContractVersion(payload.contractVersion),
    mode: requireMode(payload.mode),
    submissionId: requireRegex(payload.submissionId, UUID_RE, 'CancelResponse.submissionId'),
    status,
    affectedExternalOrders: payload.affectedExternalOrders.map((id, idx) =>
      requireString(id, 1, 128, `CancelResponse.affectedExternalOrders[${idx}]`)
    )
  };
  if (payload.reason !== undefined) {
    out.reason = requireString(payload.reason, 1, 500, 'CancelResponse.reason');
  }
  if (status === 'refused' && !out.reason) {
    fail('CancelResponse requires reason when status is refused');
  }
  return out;
}

function validateArtworkLinkGrant(value, label = 'ArtworkLinkGrant') {
  assertPlainObject(
    value,
    ['orderItemIndex', 'quantity', 'url', 'expiresAt', 'sha256', 'sizeBytes', 'mimeType'],
    label
  );
  return {
    orderItemIndex: requireInt(value.orderItemIndex, 0, 999, `${label}.orderItemIndex`),
    quantity: requireInt(value.quantity, 1, 100, `${label}.quantity`),
    url: requireUrl(value.url, { httpsOnly: false, maxLength: 2048 }, `${label}.url`),
    expiresAt: requireIsoTimestamp(value.expiresAt, `${label}.expiresAt`),
    sha256: requireRegex(value.sha256, SHA256_RE, `${label}.sha256`),
    sizeBytes: requireInt(value.sizeBytes, 1, 268435456, `${label}.sizeBytes`),
    mimeType: requireEnum(value.mimeType, ARTWORK_MIME_TYPES, `${label}.mimeType`),
  };
}

function validateArtworkLinksRequest(payload) {
  assertPlainObject(
    payload,
    ['contractVersion', 'mode', 'submissionId', 'artworkVersion', 'expiresAt', 'grants'],
    'ArtworkLinksRequest'
  );
  if (!Array.isArray(payload.grants) || payload.grants.length < 1 || payload.grants.length > 100) {
    fail('ArtworkLinksRequest.grants must contain between 1 and 100 entries');
  }
  return {
    contractVersion: requireContractVersion(payload.contractVersion),
    mode: requireMode(payload.mode),
    submissionId: requireRegex(payload.submissionId, UUID_RE, 'ArtworkLinksRequest.submissionId'),
    artworkVersion: requireRegex(payload.artworkVersion, SHA256_RE, 'ArtworkLinksRequest.artworkVersion'),
    expiresAt: requireIsoTimestamp(payload.expiresAt, 'ArtworkLinksRequest.expiresAt'),
    grants: payload.grants.map((grant, idx) =>
      validateArtworkLinkGrant(grant, `ArtworkLinksRequest.grants[${idx}]`)
    ),
  };
}

function validateArtworkLinksResponse(payload) {
  assertPlainObject(
    payload,
    ['contractVersion', 'mode', 'submissionId', 'artworkVersion', 'accepted', 'count'],
    'ArtworkLinksResponse'
  );
  return {
    contractVersion: requireContractVersion(payload.contractVersion),
    mode: requireMode(payload.mode),
    submissionId: requireRegex(payload.submissionId, UUID_RE, 'ArtworkLinksResponse.submissionId'),
    artworkVersion: requireRegex(payload.artworkVersion, SHA256_RE, 'ArtworkLinksResponse.artworkVersion'),
    accepted: requireBoolean(payload.accepted, 'ArtworkLinksResponse.accepted'),
    count: requireInt(payload.count, 0, 100, 'ArtworkLinksResponse.count'),
  };
}

function validateWebhookEvent(payload) {
  assertPlainObject(
    payload,
    [
      'contractVersion', 'eventId', 'occurredAt', 'mode',
      'connectionId', 'submissionId', 'type',
      'externalOrders', 'shipments', 'rawProviderStatus', 'reason'
    ],
    'WebhookEventEnvelope'
  );
  const out = {
    contractVersion: requireContractVersion(payload.contractVersion),
    eventId: requireString(payload.eventId, 1, 128, 'WebhookEventEnvelope.eventId'),
    occurredAt: requireIsoTimestamp(payload.occurredAt, 'WebhookEventEnvelope.occurredAt'),
    mode: requireMode(payload.mode),
    connectionId: requireRegex(payload.connectionId, UUID_RE, 'WebhookEventEnvelope.connectionId'),
    submissionId: requireRegex(payload.submissionId, UUID_RE, 'WebhookEventEnvelope.submissionId'),
    type: requireEnum(payload.type, WEBHOOK_EVENT_TYPES, 'WebhookEventEnvelope.type'),
    rawProviderStatus: requireString(payload.rawProviderStatus, 1, 200, 'WebhookEventEnvelope.rawProviderStatus')
  };
  if (payload.externalOrders !== undefined) {
    if (!Array.isArray(payload.externalOrders) || payload.externalOrders.length > 50) {
      fail('WebhookEventEnvelope.externalOrders must be an array of at most 50 entries');
    }
    out.externalOrders = payload.externalOrders.map((entry, idx) =>
      validateExternalOrder(entry, `WebhookEventEnvelope.externalOrders[${idx}]`)
    );
  }
  if (payload.shipments !== undefined) {
    if (!Array.isArray(payload.shipments) || payload.shipments.length > 100) {
      fail('WebhookEventEnvelope.shipments must be an array of at most 100 entries');
    }
    out.shipments = payload.shipments.map((entry, idx) =>
      validateShipment(entry, `WebhookEventEnvelope.shipments[${idx}]`)
    );
  }
  if (payload.reason !== undefined) {
    out.reason = requireString(payload.reason, 1, 500, 'WebhookEventEnvelope.reason');
  }
  return out;
}

function validateErrorResponse(payload) {
  assertPlainObject(payload, ['code', 'message', 'mode'], 'ErrorResponse');
  return {
    code: requireString(payload.code, 1, 64, 'ErrorResponse.code'),
    message: requireString(payload.message, 1, 500, 'ErrorResponse.message'),
    mode: requireMode(payload.mode)
  };
}

function normaliseRawBody(rawBody) {
  if (rawBody === undefined || rawBody === null) return '';
  if (Buffer.isBuffer(rawBody)) return rawBody.toString('utf8');
  if (typeof rawBody === 'string') return rawBody;
  fail('rawBody must be a Buffer or string');
}

/**
 * Signs a raw request or webhook body using timestamped HMAC-SHA256:
 * `t=<unix-seconds>,v1=<hex>` over `${t}.${rawBody}`.
 */
function signConnectorPayload(rawBody, secret, timestampSeconds = Math.floor(Date.now() / 1000)) {
  if (typeof secret !== 'string' || secret.length === 0) {
    fail('Signing secret must be a non-empty string');
  }
  if (!Number.isSafeInteger(timestampSeconds) || timestampSeconds <= 0) {
    fail('timestampSeconds must be a positive integer');
  }
  const body = normaliseRawBody(rawBody);
  const digest = crypto
    .createHmac('sha256', secret)
    .update(`${timestampSeconds}.${body}`, 'utf8')
    .digest('hex');
  return `t=${timestampSeconds},v1=${digest}`;
}

/**
 * Verifies a timestamped `X-PicPeak-Lab-Signature` header (`t=<unix>,v1=<hex>`)
 * using constant-time comparison and a configurable replay tolerance window.
 */
function verifyConnectorSignature({
  rawBody,
  signatureHeader,
  secret,
  nowSeconds = Math.floor(Date.now() / 1000),
  toleranceSeconds = DEFAULT_SIGNATURE_TOLERANCE_SECONDS
}) {
  if (typeof secret !== 'string' || secret.length === 0) {
    return { valid: false, reason: 'missing_secret' };
  }
  if (typeof signatureHeader !== 'string' || signatureHeader.trim().length === 0) {
    return { valid: false, reason: 'missing_signature' };
  }
  if (!Number.isSafeInteger(nowSeconds) || nowSeconds <= 0) {
    return { valid: false, reason: 'invalid_now' };
  }
  if (!Number.isSafeInteger(toleranceSeconds) || toleranceSeconds < 0) {
    return { valid: false, reason: 'invalid_tolerance' };
  }
  const parts = signatureHeader.split(',').map((part) => part.trim()).filter(Boolean);
  const parsed = {};
  for (const part of parts) {
    const eq = part.indexOf('=');
    if (eq <= 0) return { valid: false, reason: 'malformed_signature' };
    const key = part.slice(0, eq);
    const val = part.slice(eq + 1);
    if (!['t', 'v1'].includes(key) || Object.prototype.hasOwnProperty.call(parsed, key)) {
      return { valid: false, reason: 'malformed_signature' };
    }
    parsed[key] = val;
  }
  if (!parsed.t || !parsed.v1 || !/^\d{1,12}$/.test(parsed.t) || !SHA256_RE.test(parsed.v1)) {
    return { valid: false, reason: 'malformed_signature' };
  }
  const timestamp = Number(parsed.t);
  if (!Number.isSafeInteger(timestamp) || timestamp <= 0) {
    return { valid: false, reason: 'malformed_signature' };
  }
  if (Math.abs(nowSeconds - timestamp) > toleranceSeconds) {
    return { valid: false, reason: 'timestamp_out_of_range', timestamp };
  }
  let body;
  try {
    body = normaliseRawBody(rawBody);
  } catch {
    return { valid: false, reason: 'invalid_body', timestamp };
  }
  const expected = crypto
    .createHmac('sha256', secret)
    .update(`${timestamp}.${body}`, 'utf8')
    .digest('hex');
  if (!timingSafeEqualStr(parsed.v1, expected)) {
    return { valid: false, reason: 'signature_mismatch', timestamp };
  }
  return { valid: true, timestamp };
}

module.exports = {
  CONTRACT_VERSION,
  SIGNATURE_HEADER,
  IDEMPOTENCY_HEADER,
  DEFAULT_SIGNATURE_TOLERANCE_SECONDS,
  MODES,
  ARTWORK_FORMATS,
  COLOUR_SPACES,
  ARTWORK_MIME_TYPES,
  ADDRESS_FIELDS,
  WEBHOOK_EVENT_TYPES,
  SUBMISSION_RESULT_STATUSES,
  SUBMISSION_POLL_STATUSES,
  EXTERNAL_ORDER_STATUSES,
  LINE_ALLOCATION_STATUSES,
  SHIPMENT_STATUSES,
  CANCEL_STATUSES,
  validateIdempotencyKey,
  validateRecipient,
  validateArtworkDescriptor,
  validateExternalOptions,
  validateLineAllocation,
  validateExternalOrder,
  validateShipment,
  validateCapabilitiesResponse,
  validateQuoteRequest,
  validateQuoteResponse,
  validateSubmissionRequest,
  validateSubmissionResponse,
  validateSubmissionStatusResponse,
  validateCancelRequest,
  validateCancelResponse,
  validateArtworkLinksRequest,
  validateArtworkLinksResponse,
  validateWebhookEvent,
  validateErrorResponse,
  signConnectorPayload,
  verifyConnectorSignature
};
