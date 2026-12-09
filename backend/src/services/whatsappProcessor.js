'use strict';

/**
 * WhatsApp queue processor (#640 part D).
 *
 * Polls `whatsapp_queue` every 30s. For each pending row whose retry_count <
 * 3, builds the Meta template components from the stored message_data,
 * resolves the language code, and sends via whatsappService. Transient
 * failures bump retry_count; permanent failures mark the row 'failed'.
 *
 * Ported from filpgame/picpeak with the following changes:
 *   - Default language sourced from `app_settings.general_default_language`
 *     (matches our email-language resolution pattern) instead of a hardcoded
 *     `pt_BR`. Falls back to `en` then `en_US` if nothing is configured.
 *   - Cycle size + interval pulled from env vars so low-volume installs can
 *     dial back the poll frequency.
 *   - Idles while `whatsapp_configs` is not enabled (no queue queries). It
 *     reads the config row, not the `whatsapp` feature flag.
 */

const { db } = require('../database/db');
const logger = require('../utils/logger');
const { sendWhatsAppMessage } = require('./whatsappService');
const { getInstanceTimeZone, expiryCalendarDate } = require('../utils/galleryExpiry');
const {
  encryptEmailData, decryptEmailData, maskSecretFields, whatsappSealType, isProtectedEmailType,
} = require('../utils/emailQueueEncryption');
const { redactEmailData, redactRecoveryLinksInData, MASK } = require('../utils/emailSecretRedaction');
const { isMessageType, parseMessageTypeParams } = require('./whatsappTemplates');

// IETF language tag (with hyphen or underscore) → Meta template language code.
// Meta template languages: https://developers.facebook.com/docs/whatsapp/business-management-api/message-templates/supported-languages
const LANGUAGE_MAP = {
  en:    'en_US', 'en-us': 'en_US', 'en_us': 'en_US',
  de:    'de_DE', 'de-de': 'de_DE', 'de_de': 'de_DE',
  pt:    'pt_BR', ptbr: 'pt_BR', 'pt-br': 'pt_BR', 'pt_br': 'pt_BR',
  ru:    'ru_RU', 'ru-ru': 'ru_RU', 'ru_ru': 'ru_RU',
  nl:    'nl_NL', 'nl-nl': 'nl_NL', 'nl_nl': 'nl_NL',
  fr:    'fr_FR', 'fr-fr': 'fr_FR', 'fr_fr': 'fr_FR',
  es:    'es_ES', 'es-es': 'es_ES', 'es_es': 'es_ES',
  it:    'it_IT', 'it-it': 'it_IT', 'it_it': 'it_IT',
  // Meta lists Arabic as a single code `ar` (no region variant). The common
  // BCP-47 region variants land on the same Meta code (#647).
  ar:    'ar', 'ar-sa': 'ar', 'ar_sa': 'ar', 'ar-eg': 'ar', 'ar_eg': 'ar',
  'ar-ar': 'ar', 'ar_ar': 'ar',
};

// Per-locale label embedded in the {{4}} password line. Meta templates only
// accept positional parameters in the body, so the "Password:" prefix has to
// be baked into the parameter itself rather than living in the template body.
const PASSWORD_LABELS = {
  pt_BR: '🔒 Senha',
  en_US: '🔒 Password',
  de_DE: '🔒 Passwort',
  ru_RU: '🔒 Пароль',
  nl_NL: '🔒 Wachtwoord',
  fr_FR: '🔒 Mot de passe',
  es_ES: '🔒 Contraseña',
  it_IT: '🔒 Password',
  ar:    '🔒 كلمة المرور',
};

const INTL_LOCALE_MAP = {
  pt_BR: 'pt-BR', en_US: 'en-US', de_DE: 'de-DE',
  ru_RU: 'ru-RU', nl_NL: 'nl-NL', fr_FR: 'fr-FR',
  es_ES: 'es-ES', it_IT: 'it-IT',
  // Pick a representative region for Arabic date formatting. Meta has no
  // region variant on the template code, but JS Intl needs one.
  ar:    'ar-SA',
};

const POLL_INTERVAL_MS = parseInt(process.env.WHATSAPP_QUEUE_POLL_MS || '30000', 10);
const CYCLE_BATCH_SIZE = parseInt(process.env.WHATSAPP_QUEUE_BATCH || '10', 10);
const MAX_RETRIES = 3;
const CLAIM_LEASE_MS = 15 * 60 * 1000;

/**
 * Why a customer-owned row must not go out any more, or null. The customer
 * is reloaded at delivery: erased, deactivated, opted out, or on another
 * number than the one the row was queued for.
 */
async function customerWithdrawnReason(item) {
  const customer = await db('customer_accounts')
    .where('id', item.customer_account_id)
    .first('is_active', 'whatsapp_opt_in', 'phone');
  const on = (v) => v === true || v === 1 || v === '1' || v === 'true';
  if (!customer || !on(customer.is_active)) return 'Customer is no longer active';
  if (!on(customer.whatsapp_opt_in)) return 'Customer withdrew WhatsApp consent';
  let phone = null;
  try {
    phone = customer.phone ? require('./whatsappService').normalizePhone(customer.phone) : null;
  } catch (_) {
    phone = null;
  }
  if (phone !== item.recipient_phone) return 'Customer phone number changed';
  return null;
}

// The gallery password rides in message_data. It is sealed like a queued
// email's password (emailQueueEncryption) while the row waits, and replaced
// by the archive mask once the row is final; no queued WhatsApp is retried.
// A kind sealed whole (the portal-invitation reminder: its link is a live
// credential) is archived from its decrypted variables with the link masked.
const archivedData = (stored, item, data) => (
  isProtectedEmailType(whatsappSealType(item.message_type))
    ? JSON.stringify(data ? redactRecoveryLinksInData(redactEmailData(data)) : {})
    : JSON.stringify(redactEmailData(maskSecretFields(stored, MASK))));



/**
 * Resolve a Meta template language code from whatever's in the message_data
 * (admin-set per-event language) or the system default.
 *
 * Pass-through fallback (#647): if the admin types a code we don't have in
 * the map (e.g. `tr_TR` for Turkish, `zh_CN` for Chinese), but it matches
 * the Meta BCP-47 shape, we trust them and forward it as-is. Meta returns
 * template_not_found_in_language (132001) if the code doesn't match a
 * registered template, surfacing the typo back to the admin via the test
 * route's error response.
 */
function resolveLanguageCode(lang) {
  if (!lang) return null; // signal: caller should fall through to default
  const raw = String(lang).trim();
  if (!raw) return null;
  const normalised = raw.toLowerCase().replace(/-/g, '_');
  if (LANGUAGE_MAP[normalised]) return LANGUAGE_MAP[normalised];
  // Pass-through for valid-shape Meta codes the map doesn't enumerate.
  // Accept `xx` or `xx_YY` (case-insensitive on input); emit Meta's
  // canonical lowercase-language + uppercase-region form.
  const passthrough = /^([a-z]{2})(?:[_-]([a-z]{2}))?$/i.exec(raw);
  if (passthrough) {
    const [, langPart, regionPart] = passthrough;
    return regionPart ? `${langPart.toLowerCase()}_${regionPart.toUpperCase()}` : langPart.toLowerCase();
  }
  return null;
}

async function getSystemDefaultLanguageCode() {
  try {
    const row = await db('app_settings')
      .where('setting_key', 'general_default_language')
      .first();
    if (row && row.setting_value) {
      let lang = row.setting_value;
      try { lang = JSON.parse(lang); } catch (_) { /* not JSON, use raw */ }
      const resolved = resolveLanguageCode(typeof lang === 'string' ? lang.trim() : '');
      if (resolved) return resolved;
    }
  } catch (error) {
    logger.debug('whatsappProcessor: general_default_language read failed', { error: error.message });
  }
  return 'en_US';
}

function formatDate(raw, metaLangCode) {
  if (!raw) return '';
  try {
    // A bare date is that day wherever the server runs.
    const dateOnly = typeof raw === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(raw);
    const d = new Date(dateOnly ? `${raw}T00:00:00.000Z` : raw);
    if (Number.isNaN(d.getTime())) return '';
    const intlLocale = INTL_LOCALE_MAP[metaLangCode] || 'en-US';
    return d.toLocaleDateString(intlLocale, {
      day: '2-digit', month: '2-digit', year: 'numeric', ...(dateOnly ? { timeZone: 'UTC' } : {}),
    });
  } catch {
    return '';
  }
}

// Default slot order — matches the operator-registered `gallery_ready`
// template's 5-parameter shape and preserves pre-#647 behaviour for installs
// that haven't configured `template_params`.
const DEFAULT_TEMPLATE_PARAMS = ['customer_name', 'event_name', 'gallery_link', 'password_line', 'expiry_date'];
const KNOWN_TEMPLATE_PARAMS = new Set(DEFAULT_TEMPLATE_PARAMS);

/**
 * Parse `whatsapp_configs.template_params` (JSON array string) into a
 * sanitized slot list. Unknown / non-string / duplicated keys are dropped;
 * empty / malformed input falls back to the default 5-slot shape so the
 * legacy `gallery_ready` template keeps working.
 */
function parseTemplateParams(raw) {
  if (!raw) return DEFAULT_TEMPLATE_PARAMS;
  try {
    const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
    if (!Array.isArray(parsed)) return DEFAULT_TEMPLATE_PARAMS;
    const seen = new Set();
    const out = [];
    for (const k of parsed) {
      if (typeof k !== 'string') continue;
      if (!KNOWN_TEMPLATE_PARAMS.has(k)) continue;
      if (seen.has(k)) continue;
      seen.add(k);
      out.push(k);
    }
    return out.length > 0 ? out : DEFAULT_TEMPLATE_PARAMS;
  } catch (_) {
    return DEFAULT_TEMPLATE_PARAMS;
  }
}

/**
 * Build the positional body components for the configured template. The
 * `params` list controls which built-in values are emitted, and in what
 * order — so an admin who registered a 2-parameter Meta template with
 * `{{1}} = event_name, {{2}} = gallery_link` (e.g. #647) configures
 * `template_params: ["event_name","gallery_link"]` and gets exactly those
 * two positional values per send.
 *
 * Known slot keys: customer_name, event_name, gallery_link, password_line,
 * expiry_date. Anything else is filtered out by parseTemplateParams.
 */
function buildComponents(data, metaLang, params = DEFAULT_TEMPLATE_PARAMS) {
  const label = PASSWORD_LABELS[metaLang] || PASSWORD_LABELS.en_US;
  const hasRealPassword = data.gallery_password
    && data.gallery_password !== 'No password required'
    && data.gallery_password !== '(set at creation)';
  const passwordLine = hasRealPassword ? `${label}: ${data.gallery_password}` : '';
  const expiryLine = formatDate(data.expiry_date, metaLang);

  const valueFor = (key) => {
    switch (key) {
    case 'customer_name': return data.customer_name || '';
    case 'event_name':    return data.event_name || '';
    case 'gallery_link':  return data.gallery_link || '';
    case 'password_line': return passwordLine;
    case 'expiry_date':   return expiryLine;
    // Reminder kinds (migration 394, utils in whatsappTemplates.js).
    case 'event_date':    return formatDate(data.event_date, metaLang);
    case 'days_until':    return data.days_until == null ? '' : String(data.days_until);
    case 'portal_link':   return data.portal_link || '';
    case 'invitation_link': return data.invitation_link || '';
    case 'business_name': return data.business_name || '';
    default:              return '';
    }
  };

  return params.map(valueFor);
}

/**
 * The stored template of a message kind (whatsapp_message_templates), or
 * null when the kind has none. Callers decide what "not enabled" means.
 */
async function getMessageTemplate(messageType) {
  if (!isMessageType(messageType)) return null;
  try {
    return (await db('whatsapp_message_templates').where({ message_type: messageType }).first()) || null;
  } catch (error) {
    logger.debug('whatsappProcessor: failed to read whatsapp_message_templates', { error: error.message });
    return null;
  }
}

function isTemplateEnabled(row) {
  return Boolean(row && (row.enabled === true || row.enabled === 1 || row.enabled === '1') && row.template_name);
}

async function getWhatsAppConfig() {
  try {
    return await db('whatsapp_configs').first();
  } catch (error) {
    logger.debug('whatsappProcessor: failed to read whatsapp_configs', { error: error.message });
    return null;
  }
}

/**
 * Enqueue a WhatsApp message. The processor's poll loop checks
 * `whatsapp_configs.enabled`, not the feature flag, so routes SHOULD check the
 * flag before calling; that also keeps the customer-facing error path (silent
 * feature disabled vs. real queue failure) distinguishable.
 */
async function queueWhatsapp(eventId, recipientPhone, messageType, messageData, { customerAccountId = null, trx = null } = {}) {
  try {
    // trx: the caller's transaction, when the row must commit or roll back
    // with the caller's own write (the invitation reminder's token rotation).
    await (trx || db)('whatsapp_queue').insert({
      event_id: eventId,
      ...(customerAccountId ? { customer_account_id: customerAccountId } : {}),
      recipient_phone: recipientPhone,
      message_type: messageType,
      message_data: JSON.stringify(encryptEmailData(whatsappSealType(messageType), messageData || {}, recipientPhone)),
      status: 'pending',
      retry_count: 0,
      created_at: new Date(),
    });
    // Never the full number in the log: the last three digits identify a
    // send well enough for support.
    logger.info(`WhatsApp queued: ${messageType} → …${String(recipientPhone).slice(-3)}`);
  } catch (error) {
    logger.error('Error queueing WhatsApp message:', error);
    throw error;
  }
}

/**
 * One poll cycle. Reads up to CYCLE_BATCH_SIZE pending rows, sends each, and
 * updates retry/error/status fields. Wraps everything in defensive try/catch
 * so a single bad row can't stall the rest of the batch.
 */
async function processWhatsAppQueue() {
  // getWhatsAppConfig already turns a failed read into null.
  const config = await getWhatsAppConfig();
  if (!config || !config.enabled || !config.phone_number_id || !config.access_token) return;

  // Priority order for the *default* (when message_data.language is null):
  //   1. config.template_language — admin-pinned to match their Meta-registered
  //      template (#647). This is the only way to send Arabic/Chinese/etc.
  //      templates correctly, since general_default_language is the UI
  //      language not the template's.
  //   2. general_default_language — system fallback for installs that haven't
  //      pinned a template_language.
  //   3. en_US — hardcoded last resort.
  const configLanguage = resolveLanguageCode(config.template_language);
  const defaultLanguage = configLanguage || await getSystemDefaultLanguageCode();
  const params = parseTemplateParams(config.template_params);

  // A claim whose processor died mid-send goes back to the queue once its
  // lease is over: at-least-once, like a retry after a transient failure.
  await db('whatsapp_queue')
    .where('status', 'sending')
    .where('claimed_at', '<', new Date(Date.now() - CLAIM_LEASE_MS).toISOString())
    .update({ status: 'pending' })
    .catch((error) => logger.error('WhatsApp queue: failed to release stale claims', { error: error.message }));

  let pending;
  try {
    pending = await db('whatsapp_queue')
      .where('status', 'pending')
      .andWhere('retry_count', '<', MAX_RETRIES)
      .orderBy('created_at', 'asc')
      .limit(CYCLE_BATCH_SIZE);
  } catch (error) {
    logger.error('WhatsApp queue: failed to query pending rows', { error: error.message });
    return;
  }

  if (pending.length === 0) return;

  logger.info(`WhatsApp queue: processing ${pending.length} message(s)`);

  // Per-kind templates (migration 394), read once per cycle.
  const kindTemplates = new Map();
  let systemLanguage = null;

  for (const item of pending) {
    let stored = {};
    let data = null;
    // Claim the row: erasure or a withdrawn opt-in may have cancelled it since
    // the batch was read, and another replica may be on the same batch. Every
    // later write is guarded on this claim, so a cancelled row stays cancelled.
    const claimedAt = new Date().toISOString();
    const claimed = await db('whatsapp_queue')
      .where({ id: item.id, status: 'pending' })
      .update({ status: 'sending', claimed_at: claimedAt })
      .catch((error) => {
        logger.error('WhatsApp queue: failed to claim a row', { id: item.id, error: error.message });
        return 0;
      });
    if (claimed !== 1) continue;
    // Bound to THIS claim: a worker that outlived its lease must not act on
    // the replacement claim another worker took after the release.
    const mine = () => db('whatsapp_queue').where({ id: item.id, status: 'sending', claimed_at: claimedAt });
    try {
      stored = typeof item.message_data === 'string'
        ? JSON.parse(item.message_data || '{}')
        : item.message_data || {};
      data = { ...decryptEmailData(whatsappSealType(item.message_type), stored, item.recipient_phone) };

      // The gallery expiry as its day in the instance time zone (see
      // utils/galleryExpiry), not the server's.
      if (data.expiry_date) {
        data.expiry_date = expiryCalendarDate(data.expiry_date, await getInstanceTimeZone()) || data.expiry_date;
      }

      const requestedLang = resolveLanguageCode(data.language);
      let sendConfig = config;
      let metaLang = requestedLang || defaultLanguage;
      let components;
      if (isMessageType(item.message_type)) {
        // A reminder kind uses its own Meta template. One switched off (or
        // removed) since the row was queued is not sent with another kind's.
        if (!kindTemplates.has(item.message_type)) {
          kindTemplates.set(item.message_type, await getMessageTemplate(item.message_type));
        }
        const template = kindTemplates.get(item.message_type);
        if (!isTemplateEnabled(template)) {
          await mine().update({
            status: 'failed',
            retry_count: MAX_RETRIES,
            error_message: `No enabled WhatsApp template for message type ${item.message_type}`,
            message_data: archivedData(stored, item, data),
          });
          continue;
        }
        sendConfig = { ...config, template_name: template.template_name };
        // The template's pinned language wins: Meta looks the template up by
        // the language it was registered in.
        if (systemLanguage === null) systemLanguage = await getSystemDefaultLanguageCode();
        metaLang = resolveLanguageCode(template.template_language) || requestedLang || systemLanguage;
        components = buildComponents(data, metaLang, parseMessageTypeParams(template.template_params, item.message_type));
      } else {
        components = buildComponents(data, metaLang, params);
      }

      // A customer's message goes out only while that customer is still
      // active, opted in and on this number (consent can be withdrawn after
      // the row was queued).
      if (item.customer_account_id) {
        const reason = await customerWithdrawnReason(item);
        if (reason) {
          await mine().update({
            status: 'cancelled', error_message: reason, message_data: archivedData(stored, item, data),
          });
          continue;
        }
      }

      // Last look before it leaves: erasure may have cancelled the claimed row
      // while this message was being prepared.
      const stillClaimed = await mine().first('id');
      if (!stillClaimed) continue;

      await sendWhatsAppMessage(item.recipient_phone, sendConfig, metaLang, components);

      await mine()
        .update({
          status: 'sent', sent_at: new Date(), error_message: null, message_data: archivedData(stored, item, data),
        });
    } catch (error) {
      const newRetryCount = (item.retry_count || 0) + 1;
      const exhausted = newRetryCount >= MAX_RETRIES;
      await mine()
        .update({
          retry_count: newRetryCount,
          error_message: String(error.message).slice(0, 2000),
          ...(exhausted ? { status: 'failed', message_data: archivedData(stored, item, data) } : { status: 'pending' }),
        });
      logger.error(
        `WhatsApp message ${item.id} ${exhausted ? 'failed (permanent)' : `retry ${newRetryCount}/${MAX_RETRIES}`}:`,
        error.message,
      );
    }
  }
}

const whatsappTask = require('./scheduledTask').scheduledTask(processWhatsAppQueue, { interval: POLL_INTERVAL_MS, initialDelay: 5000 });
function startWhatsAppQueueProcessor() { whatsappTask.start(); }
const stopWhatsAppQueueProcessor = () => whatsappTask.stop();

module.exports = {
  queueWhatsapp,
  processWhatsAppQueue,
  startWhatsAppQueueProcessor,
  stopWhatsAppQueueProcessor,
  getWhatsAppConfig,
  getMessageTemplate,
  isTemplateEnabled,
  // Exported for the admin route's test send + unit tests (#647 follow-up).
  buildComponents,
  parseTemplateParams,
  DEFAULT_TEMPLATE_PARAMS,
};
