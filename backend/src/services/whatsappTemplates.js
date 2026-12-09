'use strict';

/**
 * WhatsApp message kinds and the parameters each may send (migration 394).
 *
 * Meta delivers a business-initiated message only through a template it
 * approved, so each kind of message is configured with its own template
 * (whatsapp_message_templates). The admin picks which of the kind's known
 * values fill the template's positional {{1}}, {{2}}… body parameters, and in
 * which order. Anything not listed for the kind is dropped, so a stored
 * config can never pull an arbitrary field out of a message's data.
 *
 * `gallery_created` keeps its single template on whatsapp_configs (the
 * original #640/#647 shape) and is not listed here.
 */

// Kinds with a row in whatsapp_message_templates, and the parameter keys each
// may use. The first list entry order is the default when none is chosen.
const COMMON_EVENT_PARAMS = ['customer_name', 'event_name', 'event_date', 'days_until', 'portal_link', 'business_name'];

const MESSAGE_TYPE_PARAMS = {
  event_reminder: COMMON_EVENT_PARAMS,
  portal_invitation_reminder: ['customer_name', 'invitation_link', 'expiry_date', 'business_name'],
  custom_1: COMMON_EVENT_PARAMS,
  custom_2: COMMON_EVENT_PARAMS,
  custom_3: COMMON_EVENT_PARAMS,
};

const DEFAULT_MESSAGE_TYPE_PARAMS = {
  event_reminder: ['customer_name', 'event_name', 'event_date'],
  portal_invitation_reminder: ['customer_name', 'invitation_link', 'expiry_date'],
  custom_1: ['customer_name', 'event_name'],
  custom_2: ['customer_name', 'event_name'],
  custom_3: ['customer_name', 'event_name'],
};

const MESSAGE_TYPES = Object.keys(MESSAGE_TYPE_PARAMS);

// The kinds a workflow's "Send WhatsApp" block may send. The invitation
// reminder is not one: its link is minted by the reminder pass itself.
const WORKFLOW_MESSAGE_TYPES = ['event_reminder', 'custom_1', 'custom_2', 'custom_3'];

// Meta template names: lowercase letters, digits and underscores.
// whatsapp_message_templates.template_name is 255 wide, like the gallery
// template on whatsapp_configs.
const TEMPLATE_NAME_RE = /^[a-z0-9_]{1,255}$/;

function isMessageType(type) {
  return Object.prototype.hasOwnProperty.call(MESSAGE_TYPE_PARAMS, type);
}

/**
 * The stored parameter list for a kind: unknown, duplicate and non-string
 * keys dropped; empty or unreadable input falls back to the kind's default.
 */
function parseMessageTypeParams(raw, messageType) {
  const allowed = new Set(MESSAGE_TYPE_PARAMS[messageType] || []);
  const fallback = DEFAULT_MESSAGE_TYPE_PARAMS[messageType] || [];
  if (!raw) return [...fallback];
  let parsed = raw;
  if (typeof raw === 'string') {
    try { parsed = JSON.parse(raw); } catch (_) { return [...fallback]; }
  }
  if (!Array.isArray(parsed)) return [...fallback];
  const out = [];
  for (const key of parsed) {
    if (typeof key !== 'string' || !allowed.has(key) || out.includes(key)) continue;
    out.push(key);
  }
  return out.length > 0 ? out : [...fallback];
}

/** A stored template row as the admin API shows it. */
function presentTemplate(messageType, row) {
  return {
    message_type: messageType,
    template_name: row?.template_name || '',
    template_language: row?.template_language || '',
    template_params: parseMessageTypeParams(row?.template_params, messageType),
    enabled: Boolean(row && (row.enabled === true || row.enabled === 1 || row.enabled === '1')),
    allowed_params: [...MESSAGE_TYPE_PARAMS[messageType]],
  };
}

/**
 * Validate one entry of the PUT /config `templates` array. Returns
 * `{ row }` ready to store, or `{ error }`. Unknown parameter keys are
 * dropped, not rejected (the same rule as the gallery template's params).
 */
function sanitizeTemplateInput(input) {
  if (!input || typeof input !== 'object') return { error: 'Each template must be an object' };
  const messageType = input.message_type;
  if (!isMessageType(messageType)) return { error: `Unknown WhatsApp message type: ${String(messageType).slice(0, 50)}` };
  const name = typeof input.template_name === 'string' ? input.template_name.trim() : '';
  const enabled = input.enabled === true;
  if (name && !TEMPLATE_NAME_RE.test(name)) {
    return { error: `Template name for ${messageType} may only contain lowercase letters, digits and underscores` };
  }
  if (enabled && !name) return { error: `Template name is required to enable ${messageType}` };
  const language = typeof input.template_language === 'string' ? input.template_language.trim().slice(0, 20) : '';
  return {
    row: {
      message_type: messageType,
      template_name: name,
      template_language: language,
      template_params: JSON.stringify(parseMessageTypeParams(input.template_params, messageType)),
      enabled,
    },
  };
}

module.exports = {
  MESSAGE_TYPES,
  MESSAGE_TYPE_PARAMS,
  DEFAULT_MESSAGE_TYPE_PARAMS,
  WORKFLOW_MESSAGE_TYPES,
  TEMPLATE_NAME_RE,
  isMessageType,
  parseMessageTypeParams,
  presentTemplate,
  sanitizeTemplateInput,
};
