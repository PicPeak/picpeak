'use strict';

/**
 * Sending a reminder kind of WhatsApp to a CRM customer (migration 394).
 *
 * One place decides whether a message may go out, so the event reminder, the
 * portal-invitation reminder and the workflow block agree:
 *
 *   - the `whatsapp` feature flag is on,
 *   - whatsapp_configs is enabled with credentials (the processor's own gate),
 *   - the kind has an enabled template (whatsapp_message_templates) — a kind
 *     without one is never queued, rather than queued and failed later,
 *   - the customer is active, opted in (customer_accounts.whatsapp_opt_in)
 *     and has a phone number that normalises.
 *
 * A "no" comes back as `{ skipped: true, reason }`, never as a throw, so the
 * callers (hourly passes, workflow steps) carry on and can record it.
 */

const { db } = require('../database/db');
const { isFeatureEnabled } = require('../middleware/requireFeatureFlag');
const { normalizePhone } = require('./whatsappService');
const whatsappProcessor = require('./whatsappProcessor');
const { formatBoolean } = require('../utils/dbCompat');
const { getFrontendBaseUrl } = require('../utils/frontendUrl');

const truthy = (v) => v === true || v === 1 || v === '1' || v === 'true';

/** Whether a message of this kind can be sent at all right now. */
async function channelStatus(messageType) {
  if (!(await isFeatureEnabled('whatsapp'))) return { ready: false, reason: 'whatsapp feature is off' };
  const config = await whatsappProcessor.getWhatsAppConfig();
  if (!config || !truthy(config.enabled) || !config.phone_number_id || !config.access_token) {
    return { ready: false, reason: 'whatsapp is not configured or not enabled' };
  }
  const template = await whatsappProcessor.getMessageTemplate(messageType);
  if (!whatsappProcessor.isTemplateEnabled(template)) {
    return { ready: false, reason: `no enabled whatsapp template for ${messageType}` };
  }
  return { ready: true };
}

/** The customer's phone when it may receive WhatsApp, else the reason not. */
function customerPhone(customer) {
  if (!customer) return { reason: 'no customer' };
  if (!truthy(customer.is_active)) return { reason: 'customer inactive' };
  if (!truthy(customer.whatsapp_opt_in)) return { reason: 'customer has not opted in to whatsapp' };
  if (!customer.phone) return { reason: 'customer has no phone number' };
  try {
    return { phone: normalizePhone(customer.phone) };
  } catch (_) {
    return { reason: 'customer phone number is not usable' };
  }
}

function customerDisplayName(customer) {
  if (!customer) return '';
  const full = [customer.first_name, customer.last_name].filter(Boolean).join(' ').trim();
  return customer.display_name || full || customer.company_name || '';
}

async function frontendBase() {
  return (await getFrontendBaseUrl()) || 'http://localhost:3000';
}

/** The portal's address for a customer who can log in, '' for a passive one. */
async function portalLinkFor(customer) {
  return customer && customer.password_hash ? `${await frontendBase()}/customer` : '';
}

async function businessName() {
  const profile = await db('business_profile').where({ id: 1 }).first('company_name').catch(() => null);
  return profile?.company_name || '';
}

/** Whole days from today (UTC) until a date-only string; never negative. */
function daysUntil(dateOnly, now = Date.now()) {
  if (!dateOnly || !/^\d{4}-\d{2}-\d{2}/.test(dateOnly)) return null;
  const target = Date.parse(`${String(dateOnly).slice(0, 10)}T00:00:00.000Z`);
  const today = Date.parse(`${new Date(now).toISOString().slice(0, 10)}T00:00:00.000Z`);
  if (!Number.isFinite(target)) return null;
  return Math.max(0, Math.round((target - today) / 86_400_000));
}

/**
 * The customer accounts an event's messages go to — the same people its
 * email reminder reaches (eventReminderService.resolveReminderRecipients):
 * the account whose address is the event's inline customer/host address, or,
 * without one, the event's active assigned accounts.
 */
async function eventCustomers(eventRow) {
  const inline = eventRow.customer_email || eventRow.host_email;
  if (inline) {
    const account = await db('customer_accounts')
      .whereRaw('LOWER(email) = ?', [String(inline).trim().toLowerCase()])
      .first();
    return account ? [account] : [];
  }
  return db('event_customer_assignments as a')
    .join('customer_accounts as c', 'c.id', 'a.customer_account_id')
    .where('a.event_id', eventRow.id)
    .where('c.is_active', formatBoolean(true))
    .select('c.*');
}

/**
 * Queue one message of `messageType` to a customer. `data` holds the kind's
 * values (whatsappTemplates.MESSAGE_TYPE_PARAMS); the customer's language and
 * name are filled in when the caller leaves them out. Checks the channel
 * unless the caller already did (`channelChecked`).
 */
async function queueForCustomer({ customer, messageType, eventId = null, data = {}, channelChecked = false, trx = null }) {
  if (!channelChecked) {
    const status = await channelStatus(messageType);
    if (!status.ready) return { skipped: true, reason: status.reason };
  }
  const target = customerPhone(customer);
  if (!target.phone) return { skipped: true, reason: target.reason };
  await whatsappProcessor.queueWhatsapp(eventId, target.phone, messageType, {
    customer_name: customerDisplayName(customer),
    language: customer.preferred_language || null,
    ...data,
  }, { customerAccountId: customer.id, trx });
  return { queued: true };
}

/** The values an event-based kind sends (event_reminder, custom_N). */
async function eventMessageData(eventRow, customer, extra = {}) {
  const { toDateOnly } = require('../utils/dateOnly');
  const eventDate = eventRow ? toDateOnly(eventRow.event_date) : null;
  return {
    customer_name: customerDisplayName(customer) || eventRow?.customer_name || eventRow?.host_name || '',
    event_name: eventRow?.event_name || '',
    event_date: eventDate || '',
    days_until: daysUntil(eventDate),
    portal_link: await portalLinkFor(customer),
    business_name: await businessName(),
    ...extra,
  };
}

module.exports = {
  channelStatus,
  customerPhone,
  customerDisplayName,
  eventCustomers,
  eventMessageData,
  queueForCustomer,
  businessName,
  frontendBase,
  daysUntil,
};
