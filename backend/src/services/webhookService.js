const crypto = require('crypto');
const { db } = require('../database/db');
const logger = require('../utils/logger');

const SECRET_PREFIX = 'whsec_';

/**
 * Event types PicPeak emits. Keep this in sync with the README catalog and
 * the receiver-side type unions in any SDK we publish later. Consumers of
 * `fire(eventType, ...)` MUST use one of these strings — the worker will
 * silently drop unknown types so a typo can't 500 a request handler.
 */
const EVENT_TYPES = Object.freeze([
  'event.created',
  'event.published',
  'event.archived',
  'event.expired',
  'photo.uploaded',
  'photo.deleted',
  'upload.completed',
  'upload.failed',
  // A guest finished their selection or approved the edited photos
  // (issue 1733, A1); data.submission.kind says which.
  'selection.submitted',
  // Debounced guest marks-changed digest (issue 2893).
  'selection.changed',
  // An external-media scan of a gallery finished and changed something
  // (issue 2357); fired from importExternalFolder.
  'external_scan.completed',
  // A customer account was created: added by an admin, from a booking
  // request, or by accepting a portal invitation (customerAccountsService).
  'customer.created',
  // An album offer became open for the customer to configure: released,
  // assigned already open, or reopened (albumProducts/service).
  'album.ready_for_design',
  // A contract moved in a way the customer notices; data.change says how
  // (contract/helpers.emitContractWebhook).
  'contract.updated',
  // A reminder email to a customer or guest was queued; data.reminder_type
  // says which (webhookService.fireReminderSent).
  'reminder.sent',
]);

const SENSITIVE_PII_KEYS = new Set([
  'customer_name',
  'customer_email',
  'customer_phone',
  'share_token',
  'share_url',
  'share_link',
  'client_share_token',
  'guest_email',
  'guest_name',
  'note',
]);

function isPiiExcluded(webhook) {
  const v = webhook?.exclude_pii;
  return v === true || v === 1 || v === 'true' || v === '1';
}

function stripSensitiveFields(value) {
  if (Array.isArray(value)) return value.map(stripSensitiveFields);
  if (!value || typeof value !== 'object') return value;
  const out = {};
  for (const [key, inner] of Object.entries(value)) {
    if (SENSITIVE_PII_KEYS.has(key)) {
      out[key] = null;
    } else {
      out[key] = stripSensitiveFields(inner);
    }
  }
  return out;
}

function generateSecret() {
  const random = crypto.randomBytes(24).toString('base64url'); // ~32 chars
  const plaintext = `${SECRET_PREFIX}${random}`;
  return {
    plaintext,
    preview: random.slice(0, 8),
  };
}

/**
 * Sign a payload with the webhook's secret. Used by the delivery worker;
 * exported for unit tests of receiver-side verification snippets.
 */
function signPayload(secret, rawBody) {
  return crypto.createHmac('sha256', secret).update(rawBody).digest('hex');
}

/**
 * Resolve a dot-path on an object (e.g. "data.event.event_type") with no
 * eval. Returns undefined for missing segments — never throws.
 */
function getByPath(obj, dotPath) {
  if (!dotPath || typeof dotPath !== 'string') return undefined;
  return dotPath.split('.').reduce((acc, key) => {
    if (acc == null || typeof acc !== 'object') return undefined;
    return acc[key];
  }, obj);
}

/**
 * Evaluate a webhook's filter against an outgoing payload. The filter is a
 * flat object of dot-path → expected value pairs:
 *   { "data.event.event_type": "wedding" }
 *   { "type": "event.published", "data.event.id": 42 }
 *
 * All keys must match (logical AND). Equality is `===` after JSON-style
 * coercion: numbers as numbers, booleans as booleans. Empty filter
 * matches everything (back-compat).
 */
function payloadMatchesFilter(filter, payload) {
  if (!filter || typeof filter !== 'object') return true;
  const keys = Object.keys(filter);
  if (keys.length === 0) return true;
  for (const key of keys) {
    const expected = filter[key];
    const actual = getByPath(payload, key);
    if (Array.isArray(expected)) {
      // Array means "any of"
      if (!expected.includes(actual)) return false;
    } else if (actual !== expected) {
      return false;
    }
  }
  return true;
}

function serializeJsonStringInterior(value) {
  if (value == null) return '';
  let str;
  if (typeof value === 'object') {
    try { str = JSON.stringify(value); } catch { str = ''; }
  } else {
    str = String(value);
  }
  return JSON.stringify(str).slice(1, -1);
}

function serializeJsonLiteral(value) {
  if (value === undefined || value === null) return 'null';
  try {
    const out = JSON.stringify(value);
    return out === undefined ? 'null' : out;
  } catch {
    return 'null';
  }
}

function serializeExplicitJsonPlaceholder(value, inJsonString, isJsonTemplate) {
  if (inJsonString) {
    return serializeJsonStringInterior(value);
  }
  if (isJsonTemplate) {
    return serializeJsonLiteral(value);
  }
  if (typeof value === 'string') {
    return JSON.stringify(value).slice(1, -1);
  }
  if (value == null) {
    return '';
  }
  return serializeJsonLiteral(value);
}

function serializePlainValue(value) {
  if (value == null) return '';
  if (typeof value === 'object') {
    try { return JSON.stringify(value); } catch { return ''; }
  }
  return String(value);
}

/**
 * Render a webhook template by substituting ${dot.path} expressions with
 * values from the payload. NO eval, NO logic — pure string substitution.
 *
 * When the template starts with `{` or `[`, JSON string-literal state is
 * tracked automatically so values inside double-quoted JSON strings are
 * JSON-escaped and values outside quotes are JSON-serialized.
 * Explicit `${json:dot.path}` works in any template.
 *
 * Caps output at 64KB; bails out and returns null if exceeded so the
 * delivery worker can fall back to the default envelope.
 */
function renderTemplate(template, payload) {
  if (template == null || template === '') return null;
  if (typeof template !== 'string') return null;
  const MAX_OUTPUT = 64 * 1024;
  const MAX_SUBSTITUTIONS = 64;
  const isJsonTemplate = /^\s*[[{]/.test(template);
  let count = 0;

  if (!isJsonTemplate) {
    const rendered = template.replace(/\$\{([^}]+)\}/g, (_match, rawExpr) => {
      count += 1;
      if (count > MAX_SUBSTITUTIONS) return '';
      const trimmed = rawExpr.trim();
      if (trimmed.startsWith('json:')) {
        const value = getByPath(payload, trimmed.slice(5).trim());
        return serializeExplicitJsonPlaceholder(value, false, false);
      }
      const value = getByPath(payload, trimmed);
      return serializePlainValue(value);
    });
    if (Buffer.byteLength(rendered, 'utf8') > MAX_OUTPUT) return null;
    return rendered;
  }

  let inString = false;
  let escaped = false;
  let out = '';

  for (let i = 0; i < template.length; i += 1) {
    const ch = template[i];

    if (inString) {
      if (!escaped && ch === '$' && template[i + 1] === '{') {
        const closeIdx = template.indexOf('}', i + 2);
        if (closeIdx !== -1) {
          count += 1;
          if (count <= MAX_SUBSTITUTIONS) {
            const expr = template.slice(i + 2, closeIdx).trim();
            const isExplicitJson = expr.startsWith('json:');
            const dotPath = isExplicitJson ? expr.slice(5).trim() : expr;
            const value = getByPath(payload, dotPath);
            out += serializeJsonStringInterior(value);
          }
          i = closeIdx;
          continue;
        }
      }
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      out += ch;
      continue;
    }

    if (ch === '"') {
      inString = true;
      out += ch;
      continue;
    }

    if (ch === '$' && template[i + 1] === '{') {
      const closeIdx = template.indexOf('}', i + 2);
      if (closeIdx !== -1) {
        count += 1;
        if (count > MAX_SUBSTITUTIONS) {
          out += 'null';
        } else {
          const expr = template.slice(i + 2, closeIdx).trim();
          if (expr.startsWith('json:')) {
            const value = getByPath(payload, expr.slice(5).trim());
            out += serializeExplicitJsonPlaceholder(value, false, true);
          } else {
            const value = getByPath(payload, expr);
            out += serializeJsonLiteral(value);
          }
        }
        i = closeIdx;
        continue;
      }
    }

    out += ch;
  }

  if (Buffer.byteLength(out, 'utf8') > MAX_OUTPUT) return null;
  return out;
}

/**
 * Validate a template at create-time so admins get immediate feedback
 * instead of silent delivery failures. Returns { valid, error? }.
 */
function validateTemplate(template) {
  if (template == null || template === '') return { valid: true };
  if (typeof template !== 'string') return { valid: false, error: 'template must be a string' };
  if (Buffer.byteLength(template, 'utf8') > 8192) return { valid: false, error: 'template exceeds 8KB' };
  // Reject unbalanced ${ that would silently swallow content at render.
  const opens = (template.match(/\$\{/g) || []).length;
  const closes = (template.match(/\}/g) || []).length;
  // Count is approximate (every } is counted, even non-matching ones).
  // We require at least as many } as ${, which is necessary but not sufficient.
  if (opens > closes) return { valid: false, error: 'template has unbalanced ${ — every ${ needs a matching }' };
  if (opens > 64) return { valid: false, error: 'template exceeds 64 substitutions' };
  return { valid: true };
}

/**
 * Constant-time signature comparison helper for receivers and tests.
 * Exposed so the same primitive backs verification examples in the README.
 */
function verifySignature(secret, rawBody, signature) {
  const expected = signPayload(secret, rawBody);
  const a = Buffer.from(expected, 'hex');
  let b;
  try {
    b = Buffer.from(signature || '', 'hex');
  } catch {
    return false;
  }
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

/**
 * Enrich `data.event` with `share_url` and `admin_url` when missing, without
 * mutating the caller's object or overwriting non-null values.
 */
async function enrichPayload(data) {
  if (!data || typeof data !== 'object' || !data.event || typeof data.event !== 'object') {
    return data;
  }
  const ev = data.event;
  if (!ev.id && !ev.slug) return data;

  const needsAdminUrl = ev.admin_url == null && ev.id != null;
  const needsShareUrl = ev.share_url == null;
  if (!needsAdminUrl && !needsShareUrl) return data;

  const nextEvent = { ...ev };

  try {
    if (needsAdminUrl) {
      const { getAbsoluteFrontendUrl } = require('../utils/frontendUrl');
      const adminBase = await getAbsoluteFrontendUrl(null, { override: process.env.ADMIN_URL });
      nextEvent.admin_url = `${adminBase}/admin/events/${nextEvent.id}`;
    }

    if (needsShareUrl) {
      let slug = nextEvent.slug;
      let shareToken = nextEvent.share_token;
      if (!slug || !shareToken) {
        const query = db('events');
        const row = await (nextEvent.id != null
          ? query.where({ id: nextEvent.id })
          : query.where({ slug }))
          .first('slug', 'share_token', 'share_link');
        if (row) {
          slug = slug || row.slug;
          if (!shareToken) {
            const { getEventShareToken } = require('./shareLinkService');
            shareToken = getEventShareToken(row);
          }
        }
      }
      if (slug && shareToken) {
        const { buildShareLinkVariants } = require('./shareLinkService');
        const { shareUrl } = await buildShareLinkVariants({ slug, shareToken });
        nextEvent.share_url = shareUrl;
      }
    }
  } catch (err) {
    logger.debug(`[webhookService.enrichPayload] partial enrichment skipped: ${err.message}`);
  }

  return { ...data, event: nextEvent };
}

/**
 * Enqueue a webhook delivery for every active webhook subscribed to
 * `eventType`. NEVER throws — webhook failures must not break the
 * lifecycle handler that emitted the event. Worker handles HTTP delivery.
 *
 * @param {string} eventType — one of EVENT_TYPES
 * @param {object} data — opaque payload that gets nested under .data in
 *                        the outbound JSON body
 */
async function fire(eventType, data) {
  if (!EVENT_TYPES.includes(eventType)) {
    logger.warn(`[webhookService] dropping unknown event type: ${eventType}`);
    return;
  }

  try {
    // jsonb @> ARRAY check across vendors: both pg and sqlite drivers we
    // support handle a simple WHERE on `active=true` then a runtime filter
    // on the events array; doing the array filter here keeps the query
    // portable.
    const candidates = await db('webhooks').where({ active: true });
    const subscribed = candidates.filter((w) => {
      const evts = Array.isArray(w.events)
        ? w.events
        : (() => { try { return JSON.parse(w.events) || []; } catch { return []; } })();
      return evts.includes(eventType);
    });

    if (subscribed.length === 0) return;

    const enrichedData = await enrichPayload(data);
    const sanitizedData = subscribed.some(isPiiExcluded)
      ? stripSensitiveFields(enrichedData)
      : null;

    const nowIso = new Date().toISOString();

    const rows = [];
    for (const w of subscribed) {
      const payloadData = isPiiExcluded(w) ? sanitizedData : enrichedData;
      const envelope = buildDeliveryEnvelope(eventType, payloadData, nowIso);

      // Filter (#327 follow-up): per-webhook predicate evaluated against
      // the payload. Skip insertion when it doesn't match.
      const filter = parseJsonField(w.filter, {});
      if (!payloadMatchesFilter(filter, envelope)) continue;

      rows.push(buildPendingDeliveryRow(w.id, eventType, envelope, nowIso));
    }

    if (rows.length === 0) return;
    await db('webhook_deliveries').insert(rows);
  } catch (err) {
    // Log but don't throw — caller's transaction has already committed
    // by the time we get here, and we don't want to mask the success.
    logger.error(`[webhookService.fire] failed to enqueue ${eventType}: ${err.message}`);
  }
}

function parseJsonField(value, fallback) {
  if (value == null) return fallback;
  if (typeof value === 'object') return value;
  try { return JSON.parse(value) ?? fallback; } catch { return fallback; }
}

function buildDeliveryEnvelope(eventType, data, nowIso) {
  return {
    id: crypto.randomUUID(),
    type: eventType,
    created_at: nowIso,
    data,
  };
}

function buildPendingDeliveryRow(webhookId, eventType, envelope, nowIso) {
  return {
    webhook_id: webhookId,
    event_type: String(eventType).slice(0, 64),
    payload: JSON.stringify(envelope),
    attempt_count: 0,
    status: 'pending',
    next_retry_at: nowIso,
    created_at: nowIso,
  };
}

/**
 * Enqueue a delivery for ONE specific active webhook subscription, bypassing the
 * event-type subscription matching that `fire` does. Used by the workflow engine
 * `webhook` action and the admin test-delivery endpoint: the delivery rides the
 * SAME worker pipeline as every other webhook — per-delivery SSRF re-validation,
 * HMAC signing, retries/backoff and the audit log, all for free.
 * Never throws. Returns { enqueued, reason?, deliveryId? }.
 */
async function enqueueForWebhook(webhookId, eventType, data) {
  try {
    const w = await db('webhooks').where({ id: webhookId, active: true }).first();
    if (!w) return { enqueued: false, reason: 'webhook not found or inactive' };
    const enrichedData = await enrichPayload(data);
    const payloadData = isPiiExcluded(w) ? stripSensitiveFields(enrichedData) : enrichedData;
    const nowIso = new Date().toISOString();
    const envelope = buildDeliveryEnvelope(eventType, payloadData, nowIso);
    await db('webhook_deliveries').insert(buildPendingDeliveryRow(w.id, eventType, envelope, nowIso));
    return { enqueued: true, webhookId: w.id, deliveryId: envelope.id };
  } catch (err) {
    logger.error(`[webhookService.enqueueForWebhook] failed for #${webhookId}: ${err.message}`);
    return { enqueued: false, reason: err.message };
  }
}

/**
 * Canonical event sub-object for outbound webhooks (#341). Always returns
 * the full key set so receivers don't have to handle "field missing vs
 * field null" — pass whatever the caller has in scope, missing fields
 * become null. Adding a new field here propagates to every event.* type
 * payload at once.
 */
function buildEventSubject(input = {}) {
  const e = input || {};
  return {
    id: e.id ?? null,
    slug: e.slug ?? null,
    event_name: e.event_name ?? null,
    event_type: e.event_type ?? null,
    event_date: e.event_date ?? null,
    share_url: e.share_url ?? null,
    admin_url: e.admin_url ?? null,
    share_token: e.share_token ?? null,
    customer_name: e.customer_name ?? null,
    customer_email: e.customer_email ?? null,
    customer_phone: e.customer_phone ?? null,
  };
}

async function adminLink(pathname) {
  try {
    const { getAbsoluteFrontendUrl } = require('../utils/frontendUrl');
    const base = await getAbsoluteFrontendUrl(null, { override: process.env.ADMIN_URL });
    return `${base}${pathname}`;
  } catch {
    return null;
  }
}

function customerDisplayName(c) {
  const full = [c.first_name, c.last_name].filter(Boolean).join(' ').trim();
  return c.display_name || full || c.company_name || null;
}

/**
 * Customer sub-object for the CRM events. Name, email and phone use the
 * customer_* keys so `exclude_pii` strips them like on event.* payloads.
 * Takes a customer_accounts row or its id; null when there is none or the
 * read fails — never throws.
 */
async function buildCustomerSubject(customerOrId) {
  try {
    if (customerOrId == null) return null;
    const c = typeof customerOrId === 'object'
      ? customerOrId
      : await db('customer_accounts').where({ id: customerOrId }).first();
    if (!c) return null;
    return {
      id: c.id ?? null,
      customer_name: customerDisplayName(c),
      customer_email: c.email ?? null,
      customer_phone: c.phone ?? null,
      customer_kind: c.customer_kind ?? null,
      preferred_language: c.preferred_language ?? null,
      admin_url: c.id != null ? await adminLink(`/admin/clients/accounts/${c.id}`) : null,
    };
  } catch (err) {
    logger.debug(`[webhookService.buildCustomerSubject] skipped: ${err.message}`);
    return null;
  }
}

/**
 * Fire reminder.sent once a reminder email is committed to the email queue
 * (the queue may hold it for business hours before SMTP sends it). The
 * recipient is who the email went to: `customer` (row or id) fills the gaps
 * in `recipient` ({ name, email, phone }). `subject` names the record the
 * reminder is about ({ type, id }). Never throws.
 */
async function fireReminderSent({
  reminderType, templateKey = null, customer = null, recipient = {}, subject = null, event = null, details = {},
}) {
  try {
    const c = await buildCustomerSubject(customer);
    await fire('reminder.sent', {
      reminder_type: reminderType,
      channel: 'email',
      template_key: templateKey,
      recipient: {
        customer_id: c?.id ?? null,
        customer_name: recipient.name ?? c?.customer_name ?? null,
        customer_email: recipient.email ?? c?.customer_email ?? null,
        customer_phone: recipient.phone ?? c?.customer_phone ?? null,
        preferred_language: c?.preferred_language ?? null,
      },
      subject: subject ? { type: subject.type, id: subject.id ?? null } : null,
      ...(event ? { event: buildEventSubject(event) } : {}),
      ...details,
    });
  } catch (err) {
    logger.error(`[webhookService.fireReminderSent] ${reminderType}: ${err.message}`);
  }
}

module.exports = {
  fire,
  fireReminderSent,
  buildCustomerSubject,
  enqueueForWebhook,
  generateSecret,
  signPayload,
  verifySignature,
  renderTemplate,
  validateTemplate,
  buildEventSubject,
  stripSensitiveFields,
  EVENT_TYPES,
};
