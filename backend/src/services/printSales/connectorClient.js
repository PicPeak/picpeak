'use strict';

const { integrationRelay } = require('../../utils/integrationHttp');
const contract = require('./connectorContract');
const { AppError, ValidationError } = require('../../utils/errors');

const DEFAULT_TIMEOUT_MS = 10_000;
const MAX_TIMEOUT_MS = 30_000;
const DEFAULT_MAX_RESPONSE_BYTES = 256 * 1024;
const MAX_RESPONSE_BYTES = 1024 * 1024;

function validateBaseUrl(value, { mode } = {}) {
  if (typeof value !== 'string' || !value.trim() || value.length > 512) {
    throw new ValidationError('Connector base URL must be a valid HTTP(S) URL up to 512 characters');
  }
  const trimmed = value.trim();
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new ValidationError('Connector base URL must be a valid HTTP(S) URL');
  }
  if (!['http:', 'https:'].includes(parsed.protocol)) {
    throw new ValidationError('Connector base URL must use http:// or https://');
  }
  if (mode === 'live' && parsed.protocol !== 'https:') {
    throw new ValidationError('Live print lab connections must use https://');
  }
  if (parsed.username || parsed.password) {
    throw new ValidationError('Connector base URL must not contain embedded credentials');
  }
  if (parsed.search || parsed.hash) {
    throw new ValidationError('Connector base URL must not include query parameters or fragments');
  }
  return trimmed.replace(/\/+$/, '');
}

function safeExcerpt(value, maxLen = 250) {
  const str = String(value || '').replace(/[\r\n\t]+/g, ' ').trim();
  return str.length > maxLen ? `${str.slice(0, maxLen - 1)}…` : str;
}

function createConnectorClient({
  baseUrl,
  mode,
  outboundSecret,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  maxResponseBytes = DEFAULT_MAX_RESPONSE_BYTES,
  transport = integrationRelay,
}) {
  const normalizedBaseUrl = validateBaseUrl(baseUrl, { mode });
  if (typeof outboundSecret !== 'string' || !outboundSecret) {
    throw new ValidationError('Connector outbound secret is required');
  }
  const boundedTimeoutMs = Math.max(500, Math.min(MAX_TIMEOUT_MS, Number(timeoutMs) || DEFAULT_TIMEOUT_MS));
  const boundedMaxBytes = Math.max(1024, Math.min(MAX_RESPONSE_BYTES, Number(maxResponseBytes) || DEFAULT_MAX_RESPONSE_BYTES));

  async function request(method, pathname, { body = null, headers = {} } = {}) {
    const url = `${normalizedBaseUrl}${pathname}`;
    const rawBody = body === null ? '' : JSON.stringify(body);
    const sanitizedHeaders = {};
    for (const [key, val] of Object.entries(headers)) {
      if (key.toLowerCase() === contract.SIGNATURE_HEADER) continue;
      sanitizedHeaders[key] = val;
    }
    const reqHeaders = {
      ...sanitizedHeaders,
      accept: 'application/json',
      [contract.SIGNATURE_HEADER]: contract.signConnectorPayload(rawBody, outboundSecret),
    };
    if (body !== null) {
      reqHeaders['content-type'] = 'application/json';
    }

    const controller = new AbortController();
    const timer = setTimeout(() => {
      controller.abort(new AppError('Connector request timed out', 504, 'CONNECTOR_TIMEOUT'));
    }, boundedTimeoutMs);
    if (typeof timer.unref === 'function') timer.unref();

    let response;
    try {
      response = await transport(url, {
        method,
        headers: reqHeaders,
        body: body === null ? undefined : Buffer.from(rawBody, 'utf8'),
        signal: controller.signal,
        maxBytes: boundedMaxBytes,
        allowPrivate: false,
      });
    } catch (err) {
      if (controller.signal.aborted && controller.signal.reason instanceof AppError) {
        throw controller.signal.reason;
      }
      const message = safeExcerpt(err?.message || 'Connector request failed');
      throw new AppError(`Connector request failed: ${message}`, 502, 'CONNECTOR_TRANSPORT_ERROR');
    } finally {
      clearTimeout(timer);
    }

    const text = response.body ? response.body.toString('utf8') : '';
    let json = null;
    if (text) {
      try {
        json = JSON.parse(text);
      } catch {
        if (response.status >= 200 && response.status < 300) {
          throw new AppError('Connector returned invalid JSON', 502, 'CONNECTOR_INVALID_RESPONSE');
        }
      }
    }

    if (response.status < 200 || response.status >= 300) {
      let errMsg = `HTTP ${response.status}`;
      let errCode = 'CONNECTOR_HTTP_ERROR';
      if (json) {
        try {
          const validatedErr = contract.validateErrorResponse(json);
          errMsg = `HTTP ${response.status} (${validatedErr.code}): ${safeExcerpt(validatedErr.message, 200)}`;
          errCode = validatedErr.code;
        } catch {
          errMsg = `HTTP ${response.status}: ${safeExcerpt(json.message || json.error || 'Request rejected', 200)}`;
        }
      }
      const err = new AppError(safeExcerpt(errMsg, 300), 502, errCode);
      err.connectorStatus = response.status;
      throw err;
    }

    if (json === null) {
      throw new AppError('Connector returned an empty response body', 502, 'CONNECTOR_INVALID_RESPONSE');
    }

    return { status: response.status, headers: response.headers, json };
  }

  /**
   * Read-only capability check (GET /v1/capabilities). Never mutates lab state.
   */
  async function getCapabilities() {
    const { json } = await request('GET', '/v1/capabilities');
    try {
      return contract.validateCapabilitiesResponse(json);
    } catch (err) {
      throw new AppError(
        `Connector capabilities response failed contract validation: ${safeExcerpt(err.message, 220)}`,
        502,
        'CONNECTOR_CONTRACT_MISMATCH'
      );
    }
  }

  return {
    getCapabilities,
    request,
  };
}

module.exports = {
  DEFAULT_TIMEOUT_MS,
  MAX_TIMEOUT_MS,
  DEFAULT_MAX_RESPONSE_BYTES,
  MAX_RESPONSE_BYTES,
  validateBaseUrl,
  safeExcerpt,
  createConnectorClient,
};
