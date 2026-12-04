const { secretValues, redactEmailData, redactRenderedHtml, replaceMaskedSecrets, isSecretKey, redactRecoveryLinks, redactRecoveryLinksInData, hasMaskedRecoveryLink } = require('../utils/emailSecretRedaction');
const { queueTimestamp, toMillis } = require('../utils/queueTimestamps');
const nodemailer = require('nodemailer');
const { smtpConnectionOptions } = require('../utils/mailConnection');
const { db } = require('../database/db');
const { EMAIL_MAX_ATTEMPTS } = require('../utils/emailQueueRetry');
const logger = require('../utils/logger');
const { getFrontendBaseUrl } = require('../utils/frontendUrl');
const {
  snapToBusinessHours,
  normaliseSchedule,
} = require('../utils/businessHours');
const {
  decryptEmailData,
  encryptEmailData,
  isProtectedEmailType,
  PROTECTED_PENDING_STATUS,
} = require('../utils/emailQueueEncryption');
const emailWebhookTransport = require('./emailWebhookTransport');
// Migration 198 — the global email footer signature is read from the
// business profile. No cycle: businessProfileService only pulls db + utils.
const businessProfileService = require('./businessProfileService');
const { resolveStoredPathStrict } = require('../utils/safePath');

/**
 * The file a queued attachment names, or a refusal.
 *
 * Every sender queues a file it wrote under the storage root (business-docs
 * or uploads; none attaches from a temp directory), and the row carries the
 * path the sender saw. email_queue rows travel in a .picpeak archive, so a
 * path is placed on this install's storage root (a row queued before a
 * restore names the old root) and checked with symlinks followed. A path
 * outside the storage root is refused: the email fails with that reason in
 * its queue row instead of mailing whatever file the row names.
 *
 * Only the realpath the check returned is handed to the transport. A file
 * that cannot be realpath'd (missing, or a symlink whose target is not there
 * yet) is not attached by its unchecked path: the send fails like a deleted
 * file always did, and the retry checks it again.
 */
function attachmentFile(file, filename) {
  if (!file) return file;
  let placed;
  try {
    placed = resolveStoredPathStrict(file);
  } catch (err) {
    const refused = new Error(`Attachment "${filename || 'file'}" was refused: it is not a file under the storage directory`);
    refused.code = 'ATTACHMENT_REFUSED';
    throw refused;
  }
  if (!placed) {
    const missing = new Error(`Attachment "${filename || 'file'}" is missing from the storage directory`);
    missing.code = 'ATTACHMENT_MISSING';
    throw missing;
  }
  return placed;
}

/** Queue-side attachment descriptors as nodemailer attachments. */
function mailAttachments(list) {
  return Array.isArray(list)
    ? list
      .filter((a) => a && (a.contentPath || a.path || a.content))
      .map((a) => ({
        filename: a.filename,
        path: attachmentFile(a.contentPath || a.path, a.filename),
        content: a.content,
        contentType: a.contentType,
      }))
    : undefined;
}

/**
 * The From identity for an outbound message (#1225).
 *
 * `email_configs` holds it normally, but migration 001 seeds that row only when
 * SMTP_HOST is set — so the install this feature exists for, a fresh one with
 * no SMTP at all, has no row and every send would die on "Email configuration
 * not found". Under the webhook transport the address therefore falls back to
 * EMAIL_FROM, which already exists for config-as-code deploys.
 *
 * Returns null when nothing is configured, so callers keep their existing
 * error. SMTP behaviour is unchanged: the fallback only applies in webhook mode.
 */
async function resolveFromIdentity() {
  const config = await db('email_configs').first();
  if (config && config.from_email) {
    return { fromEmail: config.from_email, fromName: config.from_name };
  }
  if (emailWebhookTransport.isEnabled() && process.env.EMAIL_FROM) {
    return {
      fromEmail: process.env.EMAIL_FROM,
      fromName: process.env.EMAIL_FROM_NAME || 'PicPeak',
    };
  }
  return null;
}

/**
 * The studio's mail identities: the automated sender, the primary
 * (accounting) mailbox login and each further mailbox (mail_accounts) with
 * its login and sender address. The Messages sidebar names them, and a mail
 * body shown without customers.view keeps them (utils/recipientRedaction).
 */
async function mailIdentities() {
  const cfg = await db('email_configs').first();
  // A webhook-only install has no email_configs row (#1225), so reading the
  // automated address from it alone would name none for an instance that is
  // sending perfectly well from EMAIL_FROM.
  const identity = await resolveFromIdentity();
  let mailboxes = [];
  try {
    mailboxes = await db('mail_accounts').select('account_key', 'imap_user', 'from_email');
  } catch (_) { mailboxes = []; }
  return {
    automated: cfg?.from_email || identity?.fromEmail || null,
    accounting: cfg?.imap_user || null,
    mailboxes: mailboxes.map((m) => ({ accountKey: m.account_key, login: m.imap_user || null, sender: m.from_email || null })),
  };
}

let transporter = null;
let lastConfigHash = null;

// Generate hash from config for change detection
function generateConfigHash(config) {
  const crypto = require('crypto');
  const configString = `${config.smtp_host}:${config.smtp_port}:${config.smtp_user}:${config.smtp_pass}:${config.smtp_secure}:${config.tls_reject_unauthorized}`;
  return crypto.createHash('md5').update(configString).digest('hex');
}

// Initialize transporter from database config
async function initializeTransporter(forceReinit = false) {
  try {
    const config = await db('email_configs').first();
    
    if (!config) {
      logger.warn('No email configuration found');
      return null;
    }

    // Check if configuration has changed
    const currentConfigHash = generateConfigHash(config);
    if (!forceReinit && transporter && currentConfigHash === lastConfigHash) {
      // Configuration hasn't changed, return existing transporter
      return transporter;
    }

    // Configuration has changed or first initialization
    logger.info('Initializing email transporter' + (lastConfigHash && currentConfigHash !== lastConfigHash ? ' (configuration changed)' : ''));

    // PR #603 review follow-up #3 — release the previous transporter before
    // swapping it. Harmless today (no connection pool), but prevents a
    // socket/connection leak if `pool: true` is ever enabled on the transport.
    if (transporter && typeof transporter.close === 'function') {
      try { transporter.close(); } catch (_) { /* best-effort */ }
    }

    transporter = nodemailer.createTransport(smtpConnectionOptions({
      host: config.smtp_host,
      port: config.smtp_port,
      secure: config.smtp_secure,
      auth: config.smtp_user ? {
        user: config.smtp_user,
        pass: config.smtp_pass
      } : undefined,
      tls: {
        // Allow ignoring SSL certificate errors when tls_reject_unauthorized is false
        rejectUnauthorized: config.tls_reject_unauthorized !== false
      }
    }));

    // Verify configuration
    await transporter.verify();
    transporterError = null;
    logger.info('Email transporter initialized successfully');
    
    // Update the config hash
    lastConfigHash = currentConfigHash;
    
    return transporter;
  } catch (error) {
    logger.error('Failed to initialize email transporter:', error);
    transporterError = error;
    transporter = null;
    lastConfigHash = null;
    return null;
  }
}

// Read the support contact email used in customer-facing notifications
// (gallery_expired, archive_complete, …). Looks up `branding_support_email`
// from app_settings (JSON-encoded), falling back to the SMTP from-address
// so templates that reference {{support_email}} never render the literal
// placeholder. Returns '' when neither is configured — templates should
// degrade by hiding the line via a {{#if support_email}} block.
async function getSupportEmail() {
  try {
    const row = await db('app_settings')
      .where('setting_key', 'branding_support_email')
      .first();
    if (row && row.setting_value) {
      try {
        const parsed = JSON.parse(row.setting_value);
        if (typeof parsed === 'string' && parsed.trim()) return parsed.trim();
      } catch (e) {
        if (typeof row.setting_value === 'string' && row.setting_value.trim()) {
          return row.setting_value.trim();
        }
      }
    }
  } catch (err) {
    logger.debug('getSupportEmail: app_settings lookup failed', { error: err.message });
  }
  try {
    const config = await db('email_configs').first();
    if (config && config.from_email) return config.from_email;
  } catch (err) {
    logger.debug('getSupportEmail: email_configs lookup failed', { error: err.message });
  }
  // Same reason as resolveFromIdentity (#1225): a webhook-only install has no
  // email_configs row, and returning '' here silently drops the support
  // contact out of the archive and expiration templates that print it.
  if (emailWebhookTransport.isEnabled() && process.env.EMAIL_FROM) {
    return process.env.EMAIL_FROM;
  }
  return '';
}

// Get the appropriate language for a recipient
async function getRecipientLanguage(email, eventId = null) {
  // First priority: Check event language setting if eventId is provided
  if (eventId) {
    try {
      const event = await db('events').where('id', eventId).first();
      if (event && event.language) {
        return event.language;
      }
    } catch (error) {
      logger.error('Error fetching event language:', error);
    }
  }

  // Second priority: customer_accounts.preferred_language matched by
  // recipient email. Honours the customer's own preference instead of
  // the app-wide default — fixes the CRM bug where every quote /
  // invoice / customer email shipped in the app default language
  // (German on a German-locale install) even when the customer was
  // explicitly set to English. Falls through silently on miss so admin
  // recipients (no customer_accounts row) still see the app default.
  if (email) {
    try {
      const customer = await db('customer_accounts')
        .where('email', String(email).toLowerCase().trim())
        .select('preferred_language')
        .first();
      if (customer && customer.preferred_language) {
        return customer.preferred_language;
      }
    } catch (error) {
      logger.debug('Skip customer_accounts language lookup', { error: error.message });
    }
  }

  // Third priority: Check app_settings for general default language
  try {
    const langSetting = await db('app_settings')
      .where('setting_key', 'general_default_language')
      .first();
    if (langSetting && langSetting.setting_value) {
      let lang = langSetting.setting_value;
      try { lang = JSON.parse(lang); } catch (_) { /* non-fatal */ }
      if (typeof lang === 'string' && lang.trim()) return lang.trim();
    }
  } catch (error) {
    logger.error('Error fetching app settings language:', error);
  }
  
  // Fourth priority: Check email configs for default language
  try {
    const emailConfig = await db('email_configs').first();
    if (emailConfig && emailConfig.default_language) {
      return emailConfig.default_language;
    }
  } catch (error) {
    logger.error('Error fetching email config language:', error);
  }

  // Fifth priority: Check if the email domain suggests a language
  if (email) {
    const domain = email.toLowerCase();
    const domainLanguageMap = [
      { domains: ['.de', '.at', '.ch', '.li'], language: 'de' },
      { domains: ['.nl', '.be'], language: 'nl' },
      { domains: ['.br', '.pt'], language: 'pt' },
      { domains: ['.ru', '.su'], language: 'ru' },
      { domains: ['.es'], language: 'es' },
      { domains: ['.si'], language: 'sl' },
    ];
    for (const { domains, language: lang } of domainLanguageMap) {
      if (domains.some(d => domain.endsWith(d))) {
        return lang;
      }
    }
  }

  return 'en'; // Default to English
}

// Darken a hex color by a percentage (0-1)
function darkenColor(hex, amount = 0.15) {
  const num = parseInt(hex.replace('#', ''), 16);
  const r = Math.max(0, Math.min(255, ((num >> 16) & 0xFF) * (1 - amount)));
  const g = Math.max(0, Math.min(255, ((num >> 8) & 0xFF) * (1 - amount)));
  const b = Math.max(0, Math.min(255, (num & 0xFF) * (1 - amount)));
  return `#${(1 << 24 | Math.round(r) << 16 | Math.round(g) << 8 | Math.round(b)).toString(16).slice(1)}`;
}

// ---- global email footer signature (migration 198, issue #1264) --------
//
// Built from the business_profile issuer block — the address, contact rows
// and legal line the operator already maintains for their invoices — so it
// appears under EVERY mail this install sends without a single template
// being touched. Returns '' when the admin has not enabled it, which keeps
// the footer byte-identical to what pre-198 installs render.

// VAT is the one value that needs a label to mean anything. Any other
// locale falls back to the English label. A US business's signature
// carries its own label (EIN), which wins over these.
const SIGNATURE_VAT_LABELS = { en: 'VAT ID', de: 'USt-IdNr.', pt: 'Inscrição fiscal' };

// Footer copyright line, per email language (falls back to English).
const ALL_RIGHTS_RESERVED = {
  en: 'All rights reserved.',
  de: 'Alle Rechte vorbehalten.',
  pt: 'Todos os direitos reservados.',
  es: 'Todos los derechos reservados.',
  fr: 'Tous droits réservés.',
  nl: 'Alle rechten voorbehouden.',
  ru: 'Все права защищены.',
  sl: 'Vse pravice pridržane.',
};

// tel: hrefs take digits and a leading +; strip everything else so a pasted
// "+41 79 123 45 67 (mobile only)" can't smuggle a scheme or a quote into
// the attribute.
function signatureTelHref(raw) {
  const cleaned = String(raw || '').replace(/[^\d+]/g, '');
  return cleaned ? `tel:${cleaned}` : null;
}

// Admins type "example.com" as often as "https://example.com". Anything not
// already http(s) gets an https:// prefix — which also means a pasted
// `javascript:` value becomes an inert https URL instead of a live scheme.
function signatureWebsiteHref(raw) {
  const trimmed = String(raw || '').trim();
  if (!trimmed) return null;
  return /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
}

function renderSignatureLink(href, text, color) {
  return `<a href="${escapeHtml(href)}" style="color:${color};text-decoration:none;">${escapeHtml(text)}</a>`;
}

/**
 * @param {object|null} signature  businessProfileService.getEmailSignature()
 * @param {object} opts  { mutedTextColor, brandingCompanyName, language }
 * @returns {string} HTML rows for the footer <td>, or '' when disabled.
 */
function renderEmailSignature(signature, { mutedTextColor, brandingCompanyName, language, dividerColor = '#eeeeee' }) {
  if (!signature) return '';

  const lineStyle = `color:${mutedTextColor};font-size:12px;line-height:18px;margin:4px 0;`;
  const rows = [];

  // The footer above already prints the BRANDING company name. Only repeat
  // the profile's when the operator has actually given it a different legal
  // name ("Foto Müller" vs "Müller Fotografie GmbH").
  if (signature.companyName && signature.companyName !== brandingCompanyName) {
    rows.push(`<p style="${lineStyle}">${escapeHtml(signature.companyName)}</p>`);
  }

  // A literal middle dot, not `&middot;`: the plain-text part of every mail
  // is derived from this HTML by htmlToText, which decodes only the five
  // core entities — an `&middot;` would survive verbatim into the text body.
  if (signature.addressLines.length) {
    rows.push(`<p style="${lineStyle}">${signature.addressLines.map(escapeHtml).join(' \u00b7 ')}</p>`);
  }

  const contact = [];
  for (const number of [signature.phone, signature.mobile]) {
    const href = signatureTelHref(number);
    if (href) contact.push(renderSignatureLink(href, number, mutedTextColor));
  }
  if (signature.email) {
    contact.push(renderSignatureLink(`mailto:${signature.email}`, signature.email, mutedTextColor));
  }
  const website = signatureWebsiteHref(signature.website);
  if (website) contact.push(renderSignatureLink(website, signature.website, mutedTextColor));
  if (contact.length) {
    rows.push(`<p style="${lineStyle}">${contact.join(' \u00b7 ')}</p>`);
  }

  if (signature.vatId) {
    const label = signature.vatIdLabel || SIGNATURE_VAT_LABELS[language] || SIGNATURE_VAT_LABELS.en;
    rows.push(`<p style="${lineStyle}">${escapeHtml(label)}: ${escapeHtml(signature.vatId)}</p>`);
  }

  // Free text (Handelsregister line, disclaimer, …). Plain text, never
  // HTML — escaped, then newlines become <br> so a pasted 3-line legal
  // notice keeps its shape.
  if (signature.extra) {
    const extra = escapeHtml(signature.extra).replace(/\r\n|\r|\n/g, '<br />');
    rows.push(`<p style="${lineStyle}font-size:11px;">${extra}</p>`);
  }

  if (!rows.length) return '';

  return `
              <div style="margin:15px 0 5px;padding-top:15px;border-top:1px solid ${dividerColor};">
                ${rows.join('\n                ')}
              </div>`;
}

/**
 * The signature as plain text, for the text/plain MIME alternative.
 *
 * `sendTemplateEmail` uses a template's own `body_text` when it has one — and
 * the seeded templates all do — so the text part is NOT derived from the
 * wrapped HTML and would otherwise carry no signature at all. A text-only
 * client, and the preview's Text tab, then showed a mail with no address and
 * no legal line while the HTML part had both.
 *
 * Returns '' when the signature is disabled, so callers can append
 * unconditionally.
 */
function renderEmailSignatureText(signature, { brandingCompanyName, language } = {}) {
  if (!signature) return '';

  const lines = [];
  if (signature.companyName && signature.companyName !== brandingCompanyName) {
    lines.push(signature.companyName);
  }
  if (signature.addressLines.length) {
    lines.push(signature.addressLines.join(' \u00b7 '));
  }
  const contact = [signature.phone, signature.mobile, signature.email, signature.website]
    .map((v) => (v || '').trim())
    .filter(Boolean);
  if (contact.length) lines.push(contact.join(' \u00b7 '));
  if (signature.vatId) {
    const label = signature.vatIdLabel || SIGNATURE_VAT_LABELS[language] || SIGNATURE_VAT_LABELS.en;
    lines.push(`${label}: ${signature.vatId}`);
  }
  if (signature.extra) lines.push(signature.extra);

  if (!lines.length) return '';
  // A visual separator, the plain-text equivalent of the footer's top border.
  return `\n\n--\n${lines.join('\n')}`;
}

// The branding rows below are written by `settings.edit`, a permission the
// email templates themselves are NOT in (email.edit). So the wrapper has to
// treat them as text, not markup: the company name is HTML-escaped where it
// is rendered, the logo URL is escaped inside src="" and may not carry a
// scheme other than http(s), and each colour has to match a colour grammar
// before it is interpolated into <style>, style="" and bgcolor="".
const { sanitizeCssColor } = require('../utils/cssSanitizer');
const { readableTextOn, dividerOn, contrastRatio, parseColor } = require('../utils/colorContrast');
const { loadBrandingTheme } = require('./galleryTheme');

// The green every seeded template and the old defaults used. A template that
// still carries it gets the email accent instead (wrapEmailHtml).
const LEGACY_EMAIL_GREEN = '#5C8762';

/**
 * The email accent: Settings → Email → Primary when set, else the brand's
 * filled accent from Branding › Colours, else the legacy green.
 *
 * The button label is the configured one. Unset, it stays the white every
 * install has always sent on the legacy green or on a Primary colour the
 * admin chose (white on the green is ~4.1:1, under the 4.5 floor
 * readableTextOn applies, so deriving it there would turn every upgraded
 * install's CTAs dark). Only an accent taken from Branding gets a label
 * derived to read on it: that colour was never paired with white before.
 */
async function resolveEmailAccent(configuredPrimary, configuredButtonText) {
  let primary = sanitizeCssColor(configuredPrimary || '') || null;
  let fromBranding = false;
  if (!primary) {
    try {
      const brand = await loadBrandingTheme();
      const brandAccent = sanitizeCssColor((brand && (brand.accentDarkColor || brand.primaryColor)) || '') || null;
      // Same floor as the PDF accent (services/pdf/theme.js brandColors): a
      // brand colour too pale for a white email card keeps the legacy green.
      // A colour whose contrast can't be computed (a named colour, hsl())
      // fails it too — it could be just as pale.
      const ratio = brandAccent ? contrastRatio(brandAccent, '#ffffff') : null;
      if (ratio !== null && ratio >= 3) {
        primary = brandAccent;
        fromBranding = true;
      }
    } catch (error) {
      // The mail still goes out, in the legacy green.
      logger.warn('Could not read the Branding accent for emails', { error: error.message });
    }
  }
  primary = primary || LEGACY_EMAIL_GREEN;
  const buttonText = sanitizeCssColor(configuredButtonText || '')
    || (fromBranding ? readableTextOn(primary, '#ffffff') : '#ffffff');
  return { primary, buttonText };
}

/**
 * The colour the seeded templates' inline green turns into. It is link text
 * as well as border and box colour, so it has to read on the email card at
 * 4.5:1: the accent itself when it does, else the accent darkened step by
 * step until it does — or, on a dark card no darker shade reads on,
 * lightened step by step. A lightened accent must also read on the info
 * panel at the 3:1 its links get (listLinkColor): seeded links sit in that
 * panel too, and a light panel on a dark card would turn them near-white on
 * near-white. null when no shade works or the contrast can't be computed (a
 * named or hsl() colour) — the template then keeps its green.
 */
function templateAccentOn(accent, card, panel) {
  const rgb = parseColor(accent);
  const ratio = contrastRatio(accent, card);
  if (!rgb || ratio === null) return null;
  if (ratio >= 4.5) return accent;
  const hex = (c) => Math.round(c).toString(16).padStart(2, '0');
  const shade = (f) => `#${hex(rgb.r * f)}${hex(rgb.g * f)}${hex(rgb.b * f)}`;
  const tint = (f) => `#${hex(rgb.r + (255 - rgb.r) * f)}${hex(rgb.g + (255 - rgb.g) * f)}${hex(rgb.b + (255 - rgb.b) * f)}`;
  for (let step = 1; step <= 20; step += 1) {
    if (contrastRatio(shade(1 - step * 0.05), card) >= 4.5) return shade(1 - step * 0.05);
  }
  // Black did not read, so the card is dark: white, the last tint, does.
  for (let step = 1; step <= 20; step += 1) {
    const candidate = tint(step * 0.05);
    if (contrastRatio(candidate, card) >= 4.5) {
      return (contrastRatio(candidate, panel) ?? 0) >= 3 ? candidate : null;
    }
  }
  return null;
}

/**
 * Seeded templates draw their CTA as an anchor with the green as an inline
 * background-color (no `class="button"`, so the wrapper's button style never
 * reached it). That fill is the button, not link text: it takes the accent
 * as is, like the header and every `class="button"` CTA, and the label in
 * the same style attribute takes the button text colour — added when the
 * style has none, or the label would inherit the wrapper's `a` colour, which
 * is the fill.
 */
function themeInlineButtons(html, fill, label) {
  return String(html).replace(/style="([^"]*)"/gi, (match, css) => {
    if (!/background-color:\s*#5c8762\b/i.test(css)) return match;
    let themed = css.replace(/background-color:\s*#5c8762\b/gi, `background-color: ${fill}`);
    const labelled = /(^|;)\s*color:/i.test(themed);
    themed = labelled
      ? themed.replace(/(^|;)\s*color:\s*[^;]*/i, `$1 color: ${label}`)
      : `${themed.replace(/;?\s*$/, ';')} color: ${label};`;
    return `style="${themed}"`;
  });
}

function isUsableLogoUrl(value) {
  if (typeof value !== 'string' || !value.trim()) return false;
  const scheme = value.match(/^\s*([a-z][a-z0-9+.-]*)\s*:/i);
  return !scheme || ['http', 'https'].includes(scheme[1].toLowerCase());
}

// Wrap HTML body in the styled email template with header, footer, and logo.
// `seededTemplate` marks a body that comes from an email template (sends and
// the template preview): only those carry the legacy green as the accent.
// Newsletters, test mails and other hand-written bodies keep their colours.
async function wrapEmailHtml(htmlBody, subject, language = 'en', { seededTemplate = false } = {}) {
  // Email colour palette. The two original settings (email_primary_color and
  // email_secondary_color) keep their existing semantics so emails sent by
  // upgraded instances render byte-for-byte identically until an admin
  // touches the new fields. The six new tokens unlock full email theming
  // (body bg, container card, list panel, body text, muted text, button text)
  // and default to the previously hard-coded literals when absent.
  let logoUrl = '';
  let companyName = 'PicPeak';
  let primaryColor = null;            // unset: the brand accent (resolveEmailAccent)
  let secondaryColor = '#f9f9f9';
  let bodyBgColor = '#f5f5f5';        // outer wrapper + body background
  let containerBgColor = '#ffffff';    // email card
  let listBgColor = '#f9f9f9';         // <ul> info panel inside content
  let bodyTextColor = '#333333';       // paragraph text + <strong>
  let mutedTextColor = '#666666';      // footer text
  let buttonTextColor = null;          // CTA text on primary button; unset: readable on it
  try {
    const brandingSettings = await db('app_settings')
      .whereIn('setting_key', [
        'branding_logo_url', 'branding_company_name',
        'email_primary_color', 'email_secondary_color',
        'email_body_bg_color', 'email_container_bg_color',
        'email_list_bg_color', 'email_body_text_color',
        'email_muted_text_color', 'email_button_text_color'
      ])
      .select('setting_key', 'setting_value');

    const readSetting = (val, fallback) => {
      if (!val) return fallback;
      try { return JSON.parse(val); } catch (e) { return val; }
    };
    // A stored value that is not a colour keeps the default.
    const readColor = (val, fallback) => sanitizeCssColor(readSetting(val, fallback)) || fallback;

    brandingSettings.forEach(setting => {
      const val = setting.setting_value;
      switch (setting.setting_key) {
      case 'branding_logo_url':       logoUrl = readSetting(val, logoUrl); break;
      case 'branding_company_name':   companyName = readSetting(val, companyName); break;
      case 'email_primary_color':     primaryColor = readColor(val, primaryColor); break;
      case 'email_secondary_color':   secondaryColor = readColor(val, secondaryColor); break;
      case 'email_body_bg_color':     bodyBgColor = readColor(val, bodyBgColor); break;
      case 'email_container_bg_color': containerBgColor = readColor(val, containerBgColor); break;
      case 'email_list_bg_color':     listBgColor = readColor(val, listBgColor); break;
      case 'email_body_text_color':   bodyTextColor = readColor(val, bodyTextColor); break;
      case 'email_muted_text_color':  mutedTextColor = readColor(val, mutedTextColor); break;
      case 'email_button_text_color': buttonTextColor = readColor(val, buttonTextColor); break;
      default: break;
      }
    });
  } catch (error) {
    logger.error('Error fetching branding settings:', error);
  }
  ({ primary: primaryColor, buttonText: buttonTextColor } = await resolveEmailAccent(primaryColor, buttonTextColor));
  // Seeded templates carry the legacy green inline (boxes, links, a few
  // buttons); it is the email accent, so it follows it — darkened where the
  // accent is too light to read as link text on the card. Template bodies
  // only: an edited template can't be told apart from a seeded one, but a
  // newsletter or a hand-written mail never meant the accent by it.
  if (seededTemplate) htmlBody = themeInlineButtons(htmlBody, primaryColor, buttonTextColor);
  if (seededTemplate && primaryColor.toLowerCase() !== LEGACY_EMAIL_GREEN.toLowerCase()) {
    const inlineAccent = templateAccentOn(primaryColor, containerBgColor, listBgColor);
    if (inlineAccent) htmlBody = String(htmlBody).replace(/#5c8762\b/gi, inlineAccent);
  }

  const hoverColor = darkenColor(primaryColor, 0.15);
  // The info panel only had a background colour, so its text inherited the
  // body text colour: a dark palette with the default light panel (or a
  // Branding sync that filled a light panel in) put near-white text on a
  // near-white box. Keep the body text colour when it reads on the panel,
  // otherwise switch to a neutral that does (utils/colorContrast). Links in
  // the panel get the same check against the primary colour, at 3:1: they
  // are underlined, and the default green on the default panel is ~4:1 —
  // 4.5:1 would turn every default install's list links grey.
  const listTextColor = readableTextOn(listBgColor, bodyTextColor);
  const listLinkColor = readableTextOn(listBgColor, primaryColor, 3);
  // The footer's top border and the signature rule were a fixed #eeeeee —
  // a bright stripe across any dark palette. Derive them from the footer
  // background instead; light footers keep #eeeeee.
  const dividerColor = dividerOn(secondaryColor);

  // Build full logo URL - ensure logoUrl is a valid non-empty string
  const frontendUrl = (await getFrontendBaseUrl()) || 'http://localhost:3000';
  const logoPath = isUsableLogoUrl(logoUrl) ? logoUrl : '/picpeak-logo-transparent.png';
  const logoFullUrl = `${frontendUrl}${logoPath.startsWith('/') ? '' : '/'}${logoPath}`;
  logger.debug('Email logo URL:', { frontendUrl, logoPath, logoFullUrl });
  // Attribute-context encodings. companyName stays raw for the signature
  // comparison below; these are what the markup gets.
  const logoSrc = escapeHtml(logoFullUrl);
  const companyNameHtml = escapeHtml(companyName);

  // Migration 198 — global footer signature from the business profile.
  // Memoised for 60 s in the service, so a queue tick sending ten mails
  // reads the row once. Never throws; returns null when disabled.
  const signatureHtml = renderEmailSignature(
    await businessProfileService.getEmailSignature(),
    { mutedTextColor, brandingCompanyName: companyName, language, dividerColor }
  );

  const year = new Date().getFullYear();
  // PR review follow-up — Outlook (Word engine) and Apple Mail under some
  // configs STRIP the <head><style>, so any element styled only by a class
  // loses its design (the CTA rendered as a plain link, the header card +
  // button vanished). Fix: inline the CTA button style (themed with the
  // admin's primary colour) on every `class="button"` anchor, keeping the
  // class so style-capable clients still get :hover. The wrapper chrome
  // below is rebuilt as inline-styled tables with bgcolor attrs for the same
  // reason. The <style> block stays as progressive enhancement.
  const buttonInlineStyle = `background-color:${primaryColor};color:${buttonTextColor};display:inline-block;padding:12px 30px;text-decoration:none;border-radius:5px;font-weight:500;`;
  // Same for the info panel: inline its look on every <ul> the template did
  // not style itself, so clients that strip <style> keep text and panel in
  // one readable pair. A body that brings its own <style> (an admin-edited
  // template, a newsletter's body_css) styles its lists there, and an inline
  // style would beat every rule in it — those keep the panel in the wrapper's
  // <style> only.
  const listInlineStyle = `background-color:${listBgColor};color:${listTextColor};padding:20px 20px 20px 40px;border-radius:5px;margin:20px 0;`;
  let inlinedBody = (typeof htmlBody === 'string' ? htmlBody : '')
    .replace(/class="button"/g, `class="button" style="${buttonInlineStyle}"`);
  if (!/<style[\s>]/i.test(inlinedBody)) {
    inlinedBody = inlinedBody
      .replace(/<ul(?![^>]*[\s"']style\s*=)(\s[^>]*)?>/gi, (match, attrs = '') => `<ul style="${listInlineStyle}"${attrs}>`);
  }

  return `
<!DOCTYPE html>
<html lang="${language}">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>${escapeHtml(subject)}</title>
  <style>
    body {
      margin: 0;
      padding: 0;
      font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, 'Helvetica Neue', Arial, sans-serif;
      background-color: ${bodyBgColor};
      color: ${bodyTextColor};
    }
    .email-wrapper {
      background-color: ${bodyBgColor};
      padding: 40px 20px;
    }
    .email-container {
      max-width: 600px;
      margin: 0 auto;
      background-color: ${containerBgColor};
      border-radius: 8px;
      box-shadow: 0 2px 4px rgba(0, 0, 0, 0.1);
      overflow: hidden;
    }
    .email-header {
      background-color: ${primaryColor};
      padding: 30px;
      text-align: center;
    }
    .logo {
      max-width: 180px;
      height: auto;
      margin-bottom: 10px;
    }
    .email-content {
      padding: 40px 30px;
    }
    .email-content h2 {
      color: ${primaryColor};
      margin-top: 0;
      margin-bottom: 20px;
      font-size: 24px;
    }
    .email-content p {
      line-height: 1.6;
      margin-bottom: 15px;
    }
    .email-content ul {
      background-color: ${listBgColor};
      color: ${listTextColor};
      padding: 20px 20px 20px 40px;
      border-radius: 5px;
      margin: 20px 0;
    }
    .email-content li {
      margin-bottom: 10px;
    }
    .button {
      display: inline-block;
      padding: 12px 30px;
      background-color: ${primaryColor};
      color: ${buttonTextColor} !important;
      text-decoration: none;
      border-radius: 5px;
      font-weight: 500;
      margin: 20px 0;
    }
    .button:hover {
      background-color: ${hoverColor};
    }
    .email-footer {
      background-color: ${secondaryColor};
      padding: 30px;
      text-align: center;
      border-top: 1px solid ${dividerColor};
    }
    .email-footer img {
      max-width: 120px;
      height: auto;
      margin-bottom: 15px;
      opacity: 0.8;
    }
    .email-footer p {
      color: ${mutedTextColor};
      font-size: 14px;
      margin: 5px 0;
    }
    a {
      color: ${primaryColor};
      text-decoration: underline;
    }
    a:hover {
      color: ${hoverColor};
    }
    strong {
      color: ${bodyTextColor};
    }
    .email-content ul strong {
      color: ${listTextColor};
    }
    .email-content ul a,
    .email-content ul a:hover {
      color: ${listLinkColor};
    }
    @media only screen and (max-width: 600px) {
      .email-wrapper {
        padding: 20px 10px;
      }
      .email-content {
        padding: 30px 20px;
      }
      .email-header {
        padding: 20px;
      }
      .logo {
        max-width: 150px;
      }
    }
  </style>
</head>
<body style="margin:0;padding:0;background-color:${bodyBgColor};color:${bodyTextColor};font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,'Helvetica Neue',Arial,sans-serif;">
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" bgcolor="${bodyBgColor}" style="background-color:${bodyBgColor};" class="email-wrapper">
    <tr>
      <td align="center" style="padding:40px 20px;">
        <table role="presentation" width="600" cellpadding="0" cellspacing="0" border="0" class="email-container" style="width:100%;max-width:600px;background-color:${containerBgColor};border-radius:8px;overflow:hidden;">
          <tr>
            <td align="center" bgcolor="${primaryColor}" class="email-header" style="background-color:${primaryColor};padding:30px;text-align:center;">
              <img src="${logoSrc}" alt="${companyNameHtml}" width="180" class="logo" style="max-width:180px;height:auto;display:inline-block;border:0;">
            </td>
          </tr>
          <tr>
            <td class="email-content" style="padding:40px 30px;">
              ${inlinedBody}
            </td>
          </tr>
          <tr>
            <td align="center" bgcolor="${secondaryColor}" class="email-footer" style="background-color:${secondaryColor};padding:30px;text-align:center;border-top:1px solid ${dividerColor};">
              <img src="${logoSrc}" alt="${companyNameHtml}" width="120" style="max-width:120px;height:auto;opacity:0.8;margin-bottom:15px;border:0;">
              <p style="color:${mutedTextColor};font-size:14px;margin:5px 0;">${companyNameHtml}</p>${signatureHtml}
              <p style="font-size:12px;color:#999999;margin:5px 0;">© ${year} ${companyNameHtml}. ${ALL_RIGHTS_RESERVED[language] || ALL_RIGHTS_RESERVED.en}</p>
            </td>
          </tr>
        </table>
      </td>
    </tr>
  </table>
</body>
</html>`;
}

// A web or mail link keeps its destination in the plain text: "venue
// (https://…)". Not when the label already is the address (with or without
// its scheme), when the mail prints the URL elsewhere anyway, or when the
// link has no text (a logo); other schemes (tel:, #, javascript:) keep the
// label only. One pass: the printed URLs are collected once, and each link
// is found with indexOf from where the last one ended.
const PRINTED_URL = /(?:https?:\/\/|mailto:)[^\s<>"']+/gi;
function linksToText(html) {
  const printed = new Set();
  for (const [url] of html.replace(/<[^<>]*>/g, ' ').matchAll(PRINTED_URL)) {
    printed.add(url);
    // Without the sentence punctuation after it, scanned back by hand: a
    // suffix regex restarts in every run of dots.
    let end = url.length;
    while (end > 0 && '.,;:!?)]'.includes(url[end - 1])) end -= 1;
    printed.add(url.slice(0, end));
  }
  // Scheme and host compare case-insensitively, path and query as typed: a
  // token in a query differs from one in another case.
  const addressKey = (value) => {
    const trimmed = value.trim();
    // A bare address: something@something, no slash or space anywhere
    // (checked without a backtracking pattern; labels are mail content).
    const at = trimmed.indexOf('@', 1);
    const bareAddress = at > 0 && at < trimmed.length - 1 && !/[/\s]/.test(trimmed);
    if (/^mailto:/i.test(trimmed) || (!/^https?:\/\//i.test(trimmed) && bareAddress)) {
      const address = trimmed.replace(/^mailto:/i, '');
      const at = address.lastIndexOf('@');
      return `mailto:${address.slice(0, at)}${address.slice(at).toLowerCase()}`;
    }
    const [, host, rest] = /^(?:https?:\/\/)?([^/?#]*)([\s\S]*)$/i.exec(trimmed);
    return host.toLowerCase() + (rest === '/' ? '' : rest);
  };
  // ASCII-only folding keeps offsets equal to `html` ('İ'.toLowerCase() is two code units).
  const lower = html.replace(/[A-Z]/g, (c) => c.toLowerCase());
  const open = /<a\b([^<>]*)>/gi;
  const parts = [];
  let last = 0;
  let match;
  while ((match = open.exec(html)) !== null) {
    const close = lower.indexOf('</a>', open.lastIndex);
    if (close === -1) break;
    const inner = html.slice(open.lastIndex, close);
    const href = /\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i.exec(match[1]);
    const url = href ? (href[1] ?? href[2] ?? href[3] ?? '').trim() : '';
    const label = inner.replace(/<[^<>]*>/g, '').trim();
    parts.push(html.slice(last, match.index), inner);
    if (/^(?:https?:|mailto:)/i.test(url) && label && addressKey(label) !== addressKey(url) && !printed.has(url)) {
      parts.push(` (${url})`);
    }
    last = close + 4;
    open.lastIndex = last;
  }
  parts.push(html.slice(last));
  return parts.join('');
}

// Lists become one "- item" / "1. item" line per entry (issue 2701), nested
// lists indented two spaces per level. Every text node is kept: text after a
// nested list continues at its item's indent, text between items gets its
// own line. Whitespace that only indents the HTML source is dropped. The
// output is collected in chunks and the state of the current line is
// tracked, so the walk stays linear in the size of the HTML.
const MAX_LIST_INDENT_LEVELS = 8;
function listsToText(html) {
  // <p> too: inside an item (what the e-mail editor writes) a paragraph
  // ends at the item's indent; outside a list it is passed through.
  const tag = /<(\/?)(ul|ol|li|p)\b([^<>]*)>/gi;
  // Two spaces per level, at most 8 levels: deeper items keep that indent,
  // so deep nesting cannot multiply the text's size.
  const indentFor = (depth) => '  '.repeat(Math.min(Math.max(depth, 0), MAX_LIST_INDENT_LEVELS));
  const lists = [];
  const parts = [];
  let empty = true; // nothing written yet
  let lineStart = true; // the current line holds no text yet
  let indent = ''; // written before the next text on a fresh line
  const breakLine = (nextIndent = '') => {
    if (!empty && !lineStart) parts.push('\n');
    lineStart = true;
    indent = nextIndent;
  };
  const write = (text) => {
    if (!text) return;
    parts.push(lineStart ? indent + text : text);
    empty = false;
    const newline = text.lastIndexOf('\n');
    lineStart = newline !== -1 && !text.slice(newline + 1).trim();
    if (lineStart) indent = '';
  };
  const append = (text) => {
    if (lists.length > 0) {
      // Inside a list every chunk ends at a list tag, which starts a line
      // of its own: the source's line breaks and indentation around it go.
      if (!text.trim()) return;
      write((lineStart ? text.trimStart() : text).trimEnd());
    } else {
      write(text);
    }
  };
  let itemClosed = false;
  let listJustEnded = false;
  let last = 0;
  let match;
  while ((match = tag.exec(html)) !== null) {
    const text = html.slice(last, match.index);
    // Text between two items (after a </li>) gets a line of its own.
    if (itemClosed && lists.length > 0 && text.trim()) breakLine(indentFor(lists.length - 1));
    append(text);
    if (text.trim()) listJustEnded = false;
    last = tag.lastIndex;
    const closing = match[1] === '/';
    const name = match[2].toLowerCase();
    if (name === 'p') {
      if (lists.length === 0) write(match[0]);
      else if (closing) breakLine(indentFor(lists.length));
      continue;
    }
    itemClosed = closing && name === 'li';
    if (name === 'li') {
      listJustEnded = false;
      if (!closing) {
        const list = lists[lists.length - 1];
        breakLine(indentFor(lists.length - 1));
        write(list && list.ordered ? `${list.next++}. ` : '- ');
      }
    } else if (closing) {
      if (lists.length > 0) lists.pop();
      breakLine(indentFor(lists.length));
      listJustEnded = lists.length === 0;
    } else {
      if (lists.length === 0) {
        breakLine();
        // Two lists in a row stay two lists: a blank line between them.
        if (listJustEnded) parts.push('\n');
      }
      listJustEnded = false;
      const start = /\bstart\s*=\s*["']?(\d+)/i.exec(match[3]);
      lists.push({ ordered: name === 'ol', next: name === 'ol' && start ? parseInt(start[1], 10) : 1 });
    }
  }
  append(html.slice(last));
  return parts.join('');
}

// Drops every <name>…</name> block (style, script) with its content, in one
// pass: each closing tag is looked up once from where the block opened, and
// an opening tag with no closing one leaves the rest as it is.
function stripBlocks(html, name) {
  // ASCII-only folding keeps offsets equal to `html` ('İ' lower-cases to two units).
  const lower = html.replace(/[A-Z]/g, (c) => c.toLowerCase());
  const open = `<${name}`;
  const close = `</${name}>`;
  const parts = [];
  let last = 0;
  for (let start = lower.indexOf(open); start !== -1; start = lower.indexOf(open, last)) {
    const end = lower.indexOf(close, start);
    if (end === -1) break;
    parts.push(html.slice(last, start));
    last = end + close.length;
  }
  parts.push(html.slice(last));
  return parts.join('');
}

// Convert an HTML body to a plain-text fallback. The naive
// `html.replace(/<[^>]*>/g, '')` strips angle-bracket tags but leaves the
// *contents* of <style> and <script> intact — so any HTML wrapped by
// wrapEmailHtml() (which embeds a 100+ line <style> block) produced a
// "plain-text" email starting with `body { margin: 0; padding: 0; … }`.
// Strip those blocks first, then drop the rest of the markup, then collapse
// runs of whitespace so the result is presentable in a plain-text reader.
function htmlToText(html) {
  if (typeof html !== 'string' || html.length === 0) return '';
  const body = stripBlocks(stripBlocks(html, 'style'), 'script');
  // Tag patterns stop at the next '<': a stray '<' is text, and many of
  // them cannot make each match scan to the end of the mail.
  return listsToText(linksToText(body))
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/p>\s*<p[^<>]*>/gi, '\n\n')
    .replace(/<[^<>]*>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, '\'')
    .split('\n').map(trimLineEnd).join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

// Spaces and tabs at the end of a line, dropped in one backward scan: a
// regex like /[ \t]+\n/ restarts inside every run of spaces and grows with
// the square of its length.
function trimLineEnd(line) {
  let end = line.length;
  while (end > 0 && (line[end - 1] === ' ' || line[end - 1] === '\t')) end -= 1;
  return end === line.length ? line : line.slice(0, end);
}

// Keys whose values are already HTML or are server-generated URLs and so
// must NOT be HTML-escaped on substitution into the HTML body. Everything
// else (event_name, host_name, customer_name, …) is admin-supplied free
// text and gets escaped to prevent stored-HTML injection in customer mail.
const HTML_PASSTHROUGH_KEYS = new Set([
  'welcome_message',     // already HTML (formatWelcomeMessage escapes, renders the Markdown subset)
  'gallery_link',        // server-generated URL (adminEvents.js)
  'client_link',         // server-generated URL (adminEvents.js)
  // customer_gallery_assigned template (#354 follow-up): server-rendered
  // <ul> of newly-added galleries. Built in customerAccountsService from
  // trusted DB rows (event_name comes from admin-owned events; the date
  // is server-rendered) — escaping it here would double-escape the markup.
  'gallery_list_html',
  // project_brief_updated (issue 2678): server-rendered <ul> of the changed
  // brief fields; briefService.renderChanges escapes every label and value.
  'brief_changes_html',
]);

const { escapeHtml } = require('../utils/formatters');

// Render a template string against a flat variables map.
// Supports two constructs only — no code execution:
//   - {{var}}              → variables[var] if defined, else left as-is
//   - {{#if var}}…{{/if}}  → inner content if variables[var] is truthy,
//                            else dropped entirely
//
// Conditionals are resolved before variable substitution so {{var}} inside
// a kept block still gets filled in. Nested {{#if}} blocks are not
// supported — the non-greedy match closes on the first {{/if}} and the
// outer block would be left malformed; switch to a real template engine
// if nesting is ever needed.
//
// Pass `{ escapeHtml: true }` for the HTML body so admin-supplied text is
// HTML-escaped on substitution; subject/textBody bodies should leave it off.
function safeTemplateReplace(template, variables, options = {}) {
  if (typeof template !== 'string' || template.length === 0) {
    return template;
  }
  const escapeOnSubstitute = options.escapeHtml === true;
  const conditionalsResolved = template.replace(
    /\{\{#if\s+(\w+)\s*\}\}([\s\S]*?)\{\{\/if\}\}/g,
    (_match, key, inner) => {
      const v = variables ? variables[key] : undefined;
      const truthy = v !== undefined && v !== null && v !== '' && v !== false && v !== 0;
      return truthy ? inner : '';
    }
  );
  return conditionalsResolved.replace(/\{\{(\w+)\}\}/g, (match, key) => {
    if (!variables || !Object.prototype.hasOwnProperty.call(variables, key)) {
      return match;
    }
    // A variable the sender passed as null (no expiry date, no promised
    // date) has no value to print; String(null) put a literal "null" in the
    // mail.
    const value = variables[key];
    const raw = value === null || value === undefined ? '' : String(value);
    if (escapeOnSubstitute && !HTML_PASSTHROUGH_KEYS.has(key)) {
      return escapeHtml(raw);
    }
    return raw;
  });
}

// Process email template with variables
async function processTemplate(template, variables, language = 'en') {
  // Import date formatter and text formatters
  const { formatDate } = require('../utils/dateFormatter');
  const { formatWelcomeMessage } = require('../utils/formatters');
  const { getInstanceTimeZone, expiryCalendarDate } = require('../utils/galleryExpiry');
  // An expiry instant prints as its day in the instance time zone, not the
  // server's: a gallery open through the end of 24 Dec in New York is 05:00
  // UTC on the 25th. A bare date, or text that is no timestamp, passes as is.
  let expiryTimeZone = null;
  const expiryDay = async (value) => {
    if (!(value instanceof Date || typeof value === 'number' || /^\d{4}-\d{2}-\d{2}T|^\d{10,}$/.test(String(value)))) return value;
    expiryTimeZone = expiryTimeZone || await getInstanceTimeZone();
    return expiryCalendarDate(value, expiryTimeZone) || value;
  };

  // Get translation from email_template_translations table with fallback chain
  let subject = '';
  let htmlBody = '';
  let textBody = '';

  try {
    // Try requested language first, then English, then any available
    let translation = await db('email_template_translations')
      .where({ template_id: template.id, language })
      .first();

    if (!translation && language !== 'en') {
      translation = await db('email_template_translations')
        .where({ template_id: template.id, language: 'en' })
        .first();
    }

    if (!translation) {
      // Any other row, unordered as it always was: the engine decides
      // (SQLite walks the (template_id, language) index). A pt row only when
      // there is no other: pt sorts ahead of ru and sl, so the pt text added
      // in issue 2617 would otherwise take over every recipient without a
      // row of their own on a template that has neither en nor their language.
      translation = await db('email_template_translations')
        .where({ template_id: template.id })
        .whereNot({ language: 'pt' })
        .first()
        || await db('email_template_translations')
          .where({ template_id: template.id })
          .first();
    }

    if (translation) {
      subject = translation.subject || '';
      htmlBody = translation.body_html || '';
      textBody = translation.body_text || '';
    }
  } catch (error) {
    logger.warn('email_template_translations table not available, falling back to columns:', error.message);
  }

  // Fallback to legacy column-based fields if no translation found
  if (!subject && !htmlBody) {
    const subjectField = language === 'de' ? 'subject_de' : 'subject_en';
    const htmlField = language === 'de' ? 'body_html_de' : 'body_html_en';
    const textField = language === 'de' ? 'body_text_de' : 'body_text_en';
    subject = template[subjectField] || template.subject_en || template.subject || '';
    htmlBody = template[htmlField] || template.body_html_en || template.body_html || '';
    textBody = template[textField] || template.body_text_en || template.body_text || '';
  }

  // Process variables before template compilation
  const processedVariables = { ...variables };

  // Handle password security message
  const passwordSecurityI18n = {
    en: '(Not shown for security reasons)',
    de: '(Aus Sicherheitsgründen nicht angezeigt)',
    nl: '(Om veiligheidsredenen niet weergegeven)',
    pt: '(Não exibido por motivos de segurança)',
    ru: '(Не показано в целях безопасности)',
    es: '(No se muestra por razones de seguridad)',
  };
  const noPasswordI18n = {
    en: 'No password required',
    de: 'Kein Passwort erforderlich',
    nl: 'Geen wachtwoord vereist',
    pt: 'Nenhuma senha necessária',
    ru: 'Пароль не требуется',
    es: 'No se requiere contraseña',
  };
  // Sent by the publish-from-draft flow (adminEvents.js): by the time the
  // event is published, only the bcrypt hash is stored, so the plaintext
  // password can't be re-included in the email. The route emits the literal
  // sentinel '(set at creation)' which we localise here.
  const passwordSetAtCreationI18n = {
    en: 'The password you set when creating the gallery',
    de: 'Das bei der Erstellung der Galerie gesetzte Passwort',
    nl: 'Het wachtwoord dat u bij het aanmaken van de galerij hebt ingesteld',
    pt: 'A senha definida ao criar a galeria',
    ru: 'Пароль, заданный при создании галереи',
    es: 'La contraseña que estableciste al crear la galería',
  };

  // Every secret variable, not only gallery_password: a resent copy of an
  // archived mail carries the sentinel in client_password or new_password
  // too (see emailSecretRedaction.replaceMaskedSecrets).
  for (const [key, value] of Object.entries(processedVariables)) {
    if (value === '{{password_security_message}}' && isSecretKey(key)) {
      processedVariables[key] = passwordSecurityI18n[language] || passwordSecurityI18n.en;
    }
  }

  if (processedVariables.gallery_password === 'No password required') {
    processedVariables.gallery_password = noPasswordI18n[language] || noPasswordI18n.en;
  }

  if (processedVariables.gallery_password === '(set at creation)') {
    processedVariables.gallery_password = passwordSetAtCreationI18n[language] || passwordSetAtCreationI18n.en;
  }

  // Format dates if they exist
  if (processedVariables.event_date) {
    processedVariables.event_date = await formatDate(processedVariables.event_date, language);
  }
  if (processedVariables.expiry_date) {
    processedVariables.expiry_date = await formatDate(await expiryDay(processedVariables.expiry_date), language);
  }
  if (processedVariables.archive_date) {
    processedVariables.archive_date = await formatDate(processedVariables.archive_date, language);
  }
  if (processedVariables.expires_at) {
    processedVariables.expires_at = await formatDate(await expiryDay(processedVariables.expires_at), language);
  }
  // Promised completion date of a two-stage delivery (delivery_due_reminder).
  if (processedVariables.due_date) {
    processedVariables.due_date = await formatDate(processedVariables.due_date, language);
  }

  // Format welcome message for HTML display (preserve line breaks)
  // The welcome message's Markdown (issue 2701): HTML for the HTML body, the
  // same text as plain text (list lines, links as 'label (url)', no
  // markers) for the subject and the text body, which are not HTML.
  let textVariables = processedVariables;
  if (processedVariables.welcome_message) {
    const welcomeSource = processedVariables.welcome_message;
    processedVariables.welcome_message = formatWelcomeMessage(welcomeSource);
    const { renderWelcomeMarkdown } = require('../utils/welcomeMarkdown');
    textVariables = { ...processedVariables, welcome_message: htmlToText(renderWelcomeMarkdown(welcomeSource)) };
  }

  subject = safeTemplateReplace(subject, textVariables);
  htmlBody = safeTemplateReplace(htmlBody, processedVariables, { escapeHtml: true });
  textBody = safeTemplateReplace(textBody, textVariables);

  // Inject client access section if client_link is provided (#172)
  if (processedVariables.client_link) {
    const clientAccessI18n = {
      de: {
        label: 'Kundenzugang (Privat)',
        desc: 'Fotos überprüfen und deren Sichtbarkeit festlegen, bevor die Galerie geteilt wird:',
        link: 'Kundenzugang öffnen',
        warning: 'Diesen Link nicht teilen — er ermöglicht das Ausblenden von Fotos in der Gästegalerie.',
        pin: 'PIN',
      },
      ru: {
        label: 'Доступ клиента (Личный)',
        desc: 'Просмотрите и управляйте видимостью фотографий перед тем, как поделиться галереей с гостями:',
        link: 'Открыть доступ клиента',
        warning: 'Не делитесь этой ссылкой — она позволяет скрывать фотографии из гостевой галереи.',
        pin: 'ПИН-код',
      },
      nl: {
        label: 'Klanttoegang (Privé)',
        desc: 'Bekijk en beheer de zichtbaarheid van foto\'s voordat u deelt met gasten:',
        link: 'Klanttoegang openen',
        warning: 'Deel deze link niet — hiermee kunnen foto\'s worden verborgen in de gastengalerij.',
        pin: 'PIN',
      },
      pt: {
        label: 'Acesso do Cliente (Privado)',
        desc: 'Revise e gerencie a visibilidade das fotos antes de compartilhar com os convidados:',
        link: 'Abrir Acesso do Cliente',
        warning: 'Não compartilhe este link — ele permite ocultar fotos da galeria de convidados.',
        pin: 'PIN',
      },
      en: {
        label: 'Client Access (Private)',
        desc: 'Review and manage photo visibility before sharing with guests:',
        link: 'Open Client Access',
        warning: 'Do not share this link — it allows hiding photos from the guest gallery.',
        pin: 'PIN',
      },
    };
    const ci18n = clientAccessI18n[language] || clientAccessI18n.en;

    // The client-access CTA uses the email accent like every other button
    // (resolveEmailAccent: Settings → Email, else Branding › Colours).
    let cli_primary = LEGACY_EMAIL_GREEN;
    let cli_buttonText = '#ffffff';
    try {
      const rows = await db('app_settings')
        .whereIn('setting_key', ['email_primary_color', 'email_button_text_color'])
        .select('setting_key', 'setting_value');
      const read = (key) => {
        const row = rows.find((r) => r.setting_key === key);
        if (!row || !row.setting_value) return null;
        try { return JSON.parse(row.setting_value); } catch (e) { return row.setting_value; }
      };
      ({ primary: cli_primary, buttonText: cli_buttonText } = await resolveEmailAccent(
        read('email_primary_color'), read('email_button_text_color')));
    } catch (e) {
      // Non-fatal — fall back to literals so the email still renders.
      logger.warn('Failed to read email colours for client-access block', { error: e.message });
    }

    htmlBody += `
      <div style="margin-top: 24px; padding: 20px; background: #fff3cd; border-left: 4px solid #ffc107; border-radius: 4px;">
        <strong style="font-size: 15px;">&#128274; ${ci18n.label}</strong>
        <p style="margin: 10px 0 8px;">${ci18n.desc}</p>
        <p style="margin: 8px 0;">
          <a href="${processedVariables.client_link}" style="display: inline-block; padding: 10px 20px; background-color: ${cli_primary}; color: ${cli_buttonText}; text-decoration: none; border-radius: 6px; font-weight: 600;">${ci18n.link}</a>
        </p>
        <p style="margin: 8px 0;">${ci18n.pin}: <strong>${processedVariables.client_password}</strong></p>
        <p style="color: #856404; font-size: 12px; margin: 8px 0 0;">&#9888;&#65039; ${ci18n.warning}</p>
      </div>`;

    // Mirror the same section in the plain-text body — without this, recipients
    // on a text-only mail client never saw the client link or PIN.
    if (textBody) {
      textBody += `\n\n${ci18n.label}\n${ci18n.desc}\n${processedVariables.client_link}\n${ci18n.pin}: ${processedVariables.client_password}\n${ci18n.warning}\n`;
    }
  }

  // Wrap HTML body in styled template
  const styledHtmlBody = await wrapEmailHtml(htmlBody, subject, language, { seededTemplate: true });

  return { subject, htmlBody: styledHtmlBody, textBody };
}

// Send email using template
/**
 * Resolve the signature and render its plain-text form for `language`.
 * Never throws — a footer must not be able to fail a send.
 */
async function buildSignatureTextFor(language) {
  try {
    const signature = await businessProfileService.getEmailSignature();
    if (!signature) return '';
    let brandingCompanyName = 'PicPeak';
    try {
      const row = await db('app_settings').where('setting_key', 'branding_company_name').first();
      if (row && row.setting_value) {
        try { brandingCompanyName = JSON.parse(row.setting_value); } catch (_) { brandingCompanyName = row.setting_value; }
      }
    } catch (_) { /* fall back to the default name */ }
    return renderEmailSignatureText(signature, { brandingCompanyName, language });
  } catch (error) {
    logger.warn('Could not render the plain-text email signature', { error: error.message });
    return '';
  }
}

async function sendTemplateEmail(to, templateKey, variables, { usageEligible = true } = {}) {
  try {
    // Webhook transport (#1225) replaces SMTP entirely when configured, so an
    // instance using it has no SMTP settings to initialise and must not be
    // told it is "not configured".
    const viaWebhook = emailWebhookTransport.isEnabled();
    if (!viaWebhook) {
      // Always check for configuration changes before sending
      transporter = await initializeTransporter();
      if (!transporter) {
        throw new Error('Email service not configured');
      }
    }

    // Get email template
    const template = await db('email_templates')
      .where('template_key', templateKey)
      .first();
    
    if (!template) {
      throw new Error(`Email template '${templateKey}' not found`);
    }

    // Get the From identity. Under the webhook transport this can come from
    // EMAIL_FROM, because a webhook-only install has no email_configs row.
    const identity = await resolveFromIdentity();
    if (!identity) {
      throw new Error(
        viaWebhook
          ? 'No sender address configured — set EMAIL_FROM for the webhook transport'
          : 'Email configuration not found'
      );
    }

    // Determine recipient language. An explicit `__language` in the email data
    // wins (CRM/billing emails set it to the customer/invoice language so a
    // gallery event's language can't override a dunning notice — see #760);
    // otherwise fall back to the event-first recipient resolution.
    const language = variables.__language || await getRecipientLanguage(to, variables.eventId || null);

    // Process template with variables
    const { subject, htmlBody, textBody } = await processTemplate(template, variables, language);

    // Optional plumbing — quote/invoice emails set these. Attachments
    // are passed by callers as [{ filename, contentPath }] where the
    // file is already written to disk; nodemailer streams it.
    const ccList = Array.isArray(variables.cc)
      ? variables.cc.filter(Boolean)
      : (typeof variables.cc === 'string' && variables.cc.trim())
        ? variables.cc.split(/[,;]+/).map((s) => s.trim()).filter(Boolean)
        : undefined;
    const attachments = mailAttachments(variables.attachments);

    // Send email
    const mail = {
      from: `${identity.fromName} <${identity.fromEmail}>`,
      to: to,
      cc: ccList,
      subject: subject,
      html: htmlBody,
      // When the template supplies its own body_text the text part is not
      // derived from the wrapped HTML, so the signature has to be appended
      // here or the text/plain alternative silently omits it (#1264 review).
      text: textBody
        ? textBody + await buildSignatureTextFor(language)
        : htmlToText(htmlBody),
      attachments,
    };
    const info = await deliver(() => (viaWebhook ? emailWebhookTransport.send(mail) : transporter.sendMail(mail)));

    // Transport acceptance is the measured event, not rendering or inbox
    // delivery. The service accepts only the fixed bit under confirmed v5
    // consent; marker failure must never retry an already-sent message.
    if (usageEligible && (viaWebhook || info.accepted?.length > 0)) {
      try {
        await require('./productUsageService').markUsed(['email_template_delivery']);
      } catch {
        logger.warn('Product usage mail marker could not be recorded');
      }
    }

    logger.info(`Email sent successfully: ${info.messageId} (${language})`);
    // Return the rendered HTML so the queue processor can persist the ACTUAL
    // sent body (email_queue.rendered_html) for the Project Overview preview.
    return { success: true, messageId: info.messageId, language, html: htmlBody };
  } catch (error) {
    logger.error('Error sending template email:', error);
    throw error;
  }
}

/**
 * Send one queued newsletter-campaign row (#1264).
 *
 * Campaigns carry their own body, so there is no `email_templates` row to
 * look up and `sendTemplateEmail` cannot be used. The body is rendered per
 * recipient (variables, the recipient's own unsubscribe link, the campaign
 * CSS) and handed to the same `sendRawEmail` transport the manual composer
 * uses. Returns the `{ html }` shape the queue processor persists into
 * `rendered_html`, so a campaign send is as inspectable afterwards as any
 * transactional mail.
 */
async function sendCampaignEmail(queueRow, emailData) {
  const newsletterService = require('./newsletterService');

  const campaign = await db('email_campaigns').where({ id: queueRow.campaign_id }).first();
  if (!campaign) {
    throw new Error(`Newsletter campaign ${queueRow.campaign_id} not found`);
  }

  // The customer row may be gone (deleted between queue and send). Fall back
  // to the address on the queue row so the mail still goes out addressed to
  // someone, with empty personalisation rather than a crash.
  const customer = emailData.customerId
    ? await db('customer_accounts').where({ id: emailData.customerId }).first()
    : null;

  const { subject, html } = await newsletterService.renderForRecipient(
    campaign,
    customer || { id: emailData.customerId || null, email: queueRow.recipient_email }
  );

  const info = await sendRawEmail({ to: queueRow.recipient_email, subject, html });
  return { success: true, messageId: info.messageId, html };
}

/**
 * Send a fully-composed email (subject + HTML the admin already edited in the
 * Messages composer) WITHOUT a template. Used for replies + human-sent document
 * messages. Uses the configured SMTP identity + from address. Returns
 * { messageId, html } so the caller can persist rendered_html for the record.
 */
async function sendRawEmail({ to, cc, subject, html, text, attachments, accountKey } = {}) {
  let tx = null;
  let fromEmail = null;
  let fromName = null;

  // Prefer a per-account outgoing identity (e.g. hello@) when the mail account
  // has its own SMTP config, so customer replies send from that address instead
  // of the global no-reply@. Falls back to the global SMTP transport.
  if (accountKey) {
    const acct = await db('mail_accounts').where({ account_key: accountKey }).first();
    if (acct && acct.smtp_host && (acct.smtp_user || acct.from_email)) {
      const nodemailer = require('nodemailer');
      tx = nodemailer.createTransport(smtpConnectionOptions({
        host: acct.smtp_host,
        port: parseInt(acct.smtp_port, 10) || 587,
        secure: acct.smtp_secure === true || acct.smtp_secure === 1,
        auth: acct.smtp_user && acct.smtp_pass ? { user: acct.smtp_user, pass: acct.smtp_pass } : undefined,
        tls: { rejectUnauthorized: true },
      }));
      fromEmail = acct.from_email || acct.smtp_user;
      fromName = acct.from_name || '';
    }
  }
  // Webhook transport (#1225) stands in for the GLOBAL transport only. A mail
  // account with its own smtp_host above was configured deliberately for that
  // identity, so it keeps sending through it rather than being silently
  // redirected.
  let viaWebhook = false;
  if (!tx) {
    const identity = await resolveFromIdentity();
    if (!identity) throw new Error('Email service not configured');
    fromEmail = identity.fromEmail;
    fromName = identity.fromName;
    if (emailWebhookTransport.isEnabled()) {
      viaWebhook = true;
    } else {
      tx = await initializeTransporter();
      if (!tx) throw new Error('Email service not configured');
    }
  }

  const ccList = Array.isArray(cc) ? cc.filter(Boolean) : (cc ? [cc] : undefined);
  const atts = mailAttachments(attachments);
  const mail = {
    from: `${fromName || 'picpeak'} <${fromEmail}>`,
    to,
    cc: ccList,
    subject,
    html,
    text: text || htmlToText(html),
    attachments: atts,
  };
  const info = await deliver(() => (viaWebhook ? emailWebhookTransport.send(mail) : tx.sendMail(mail)));
  logger.info(`Manual email sent: ${info.messageId}`);
  return { messageId: info.messageId, html, transport: viaWebhook ? 'webhook' : 'smtp' };
}

/**
 * Render a queued email's HTML WITHOUT sending it. Used by the Project
 * Overview cockpit to preview emails that predate the rendered_html column
 * (so nothing was stored at send time). The result is rendered from the
 * CURRENT template + the row's stored variables, so it's a faithful
 * approximation rather than the exact bytes that were sent — callers flag
 * it as a re-render. Returns null when the template no longer exists.
 */
async function renderQueuedEmail(templateKey, variables = {}, to = '') {
  const template = await db('email_templates').where('template_key', templateKey).first();
  if (!template) return null;
  const language = variables.__language || await getRecipientLanguage(to, variables.eventId || null);
  const { subject, htmlBody } = await processTemplate(template, variables, language);
  return { subject, html: htmlBody };
}

// Customer document notification types (customerDocumentNotifications.js,
// #1591). Queued as soon as the triggering write commits, so the document or
// request they report on can change state before the queue reaches the row
// — a share undone, an upload deleted, a rejection reversed by a later
// acceptance, a request fulfilled or cancelled. staleDocumentNotificationReason
// re-checks the row right before send and returns why it no longer applies,
// or null when it's still good to send. Scoped to just these types — not a
// generic "verify relevance" hook for every email.
const DOCUMENT_NOTIFICATION_TYPES = new Set([
  'customer_document_shared',
  'customer_document_uploaded_admin',
  'customer_document_reviewed',
  'customer_document_requested',
  'customer_document_request_reminder',
]);

async function staleDocumentNotificationReason(emailType, emailData) {
  if (!DOCUMENT_NOTIFICATION_TYPES.has(emailType)) return null;

  if (emailType === 'customer_document_requested' || emailType === 'customer_document_request_reminder') {
    const requestId = emailData.__requestId;
    if (requestId == null) return null; // queued before this check existed
    const request = await db('customer_document_requests').where({ id: requestId }).first('status');
    if (!request || request.status !== 'open') {
      return 'The document request was fulfilled or cancelled after this mail was queued';
    }
    return null;
  }

  const documentId = emailData.__documentId;
  if (documentId == null) return null; // queued before this check existed
  const doc = await db('customer_documents').where({ id: documentId })
    .first('status', 'shared_at', 'unshared_at', 'deleted_at');
  if (!doc || doc.deleted_at) {
    return 'The document was deleted after this mail was queued';
  }
  if (emailType === 'customer_document_shared' && !(doc.shared_at && !doc.unshared_at)) {
    return 'The document was unshared after this mail was queued';
  }
  if (emailType === 'customer_document_reviewed' && doc.status !== 'rejected') {
    return 'The document was reviewed again after this mail was queued';
  }
  return null;
}

// Process email queue.
//
// Options:
//   ignoreSchedule  when true, send every pending email regardless of its
//                   `scheduled_at` floor (used by the admin "send now" flush
//                   before maintenance/updates). The scheduled interval run
//                   leaves it false so future-dated emails keep waiting.
//   limit           max emails per pass. The flush raises this to drain the
//                   whole queue in a single pass (no re-query, so a failing
//                   email isn't retried in a tight loop within one flush).
//   onlyId          when set, process EXACTLY this one queue row. Used by the
//                   cockpit "send now" so a forced send never sweeps up OTHER
//                   dead-lettered emails (those past the retry cap) just
//                   because ignoreSchedule also bypasses that cap.
//
// Returns { processed, sent, failed }.
// What the last pass actually did, so System Health can say whether the queue
// is being worked at all (#1262). "Queued" is not "delivered", and the two
// ways a queue silently stops -- the processor never started, or every pass
// returns early because the transport will not initialise -- both leave rows
// at status='pending' with retry_count 0, which no failure query matches.
const processorStatus = {
  started: false,
  lastRunAt: null,
  lastResult: null,
  lastError: null,
  lastErrorCode: null,
};
// Why the transporter last failed to initialise, so a mail network-policy
// refusal reaches System Health instead of a generic "check the settings".
let transporterError = null;

// What proves a send never reached the server. nodemailer reports a connection
// lost after the body went out as ETIMEDOUT, ESOCKET or ECONNECTION with command
// CONN, the same codes as a dead server, so the code alone must not decide: a
// retry that skips the attempt cap could then deliver one mail every 5 minutes.
// syscall and timeoutType tell the two apart. The shapes come from running real
// nodemailer against a failing server at each stage.
const MAIL_NEVER_CONNECTED_SYSCALLS = new Set(['connect', 'getaddrinfo']);
// CONNECT_TIMEOUT is a host that drops packets: a firewall or a dead machine.
const MAIL_NEVER_GREETED_TIMEOUTS = new Set(['CONNECT_TIMEOUT', 'GREETING_TIMEOUT']);
// Set by emailWebhookTransport only when nothing can have been delivered.
const MAIL_UNDELIVERED_CODES = new Set([
  'EDNS', 'ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'EHOSTUNREACH', 'EWEBHOOK_UNAVAILABLE',
]);
// A connection lost at an unknown stage. The mail may have arrived.
const MAIL_UNCERTAIN_CODES = new Set(['ETIMEDOUT', 'ESOCKET', 'ECONNECTION', 'ECONNRESET']);
const MAIL_OUTAGE_RETRY_MS = 5 * 60 * 1000;
// Deferred mail is due again every 5 minutes, so a real outage fails more often
// than this. A longer silence means it ended without a send to prove it, for
// example because the waiting mail was cancelled.
const MAIL_OUTAGE_GAP_MS = 15 * 60 * 1000;
// After this long mail goes back to the cap, so a server that never returns
// ends in failed mail an admin can see, not in retries for ever. Counted per
// mail from its first deferral (email_queue.deferred_since), not from when it
// was queued: a mail queued weeks ahead is just as new to the outage. On the
// row, so neither a restart nor another mail getting through starts it again.
const MAIL_OUTAGE_MAX_MS = 3 * 24 * 60 * 60 * 1000;
// What System Health shows. In memory: it only reports.
let mailOutage = null;

// Set on failures of the transport call alone. A database or template error
// can carry the same shape (a refused database connection also has syscall
// 'connect'), and deferring it could send a delivered mail again.
const TRANSPORT_FAILURE = Symbol('mailTransportFailure');

async function deliver(send) {
  try {
    return await send();
  } catch (error) {
    if (error && typeof error === 'object') error[TRANSPORT_FAILURE] = true;
    throw error;
  }
}

function isTemporaryAnswer(error) {
  return error?.responseCode >= 400 && error?.responseCode < 500;
}

// The server or the webhook receiver answered this mail. A connection lost at
// an unknown stage (MAIL_UNCERTAIN_CODES) carries no answer, so it does not
// count, and neither does any other failure the transport could not reach.
function serverAnswered(error) {
  if (!error?.[TRANSPORT_FAILURE]) return false;
  return Number.isFinite(error.responseCode) || Number.isFinite(error.responseStatus);
}

// A 4xx at MAIL FROM says the server is not taking mail at all.
function isMailOutage(error) {
  if (!error?.[TRANSPORT_FAILURE]) return false;
  if (error.code === 'EENVELOPE') return error.command === 'MAIL FROM' && isTemporaryAnswer(error);
  return MAIL_UNDELIVERED_CODES.has(error?.code)
    || MAIL_NEVER_CONNECTED_SYSCALLS.has(error?.syscall)
    || MAIL_NEVER_GREETED_TIMEOUTS.has(error?.timeoutType);
}

// These spend an attempt, but wait first. Three tries a minute apart would all
// land inside a greylist, and an uncertain send must stay capped at three.
function waitsBeforeRetry(error) {
  if (!error?.[TRANSPORT_FAILURE]) return false;
  return (error.code === 'EENVELOPE' && error.command === 'RCPT TO' && isTemporaryAnswer(error))
    || MAIL_UNCERTAIN_CODES.has(error?.code);
}

function currentMailOutage(now = Date.now()) {
  return mailOutage && now - mailOutage.lastFailureAt < MAIL_OUTAGE_GAP_MS ? mailOutage : null;
}

function getQueueProcessorStatus() {
  return {
    started: processorStatus.started,
    lastRunAt: processorStatus.lastRunAt,
    lastResult: processorStatus.lastResult,
    // Each pass clears lastError, and a deferred row is not due for 5 minutes,
    // so the passes in between would read clear while mail is held back.
    lastError: processorStatus.lastError ?? currentMailOutage()?.error ?? null,
    lastErrorCode: processorStatus.lastErrorCode,
    outage: currentMailOutage(),
  };
}

// The queue is a system job: it sends what was already authorised when it was
// queued. Run under an admin's own CRM scope (the flush route, "send now"), it
// could not see another owner's document and cancelled that mail as deleted.
function processEmailQueue(options) {
  return require('../database/crmAccess').withTrustedCrmAccess('email queue processor', () => processEmailQueueInternal(options));
}

async function processEmailQueueInternal({ ignoreSchedule = false, limit = 10, onlyId = null } = {}) {
  logger.info('Email queue processor: Checking for pending emails...');
  const result = { processed: 0, sent: 0, failed: 0 };
  processorStatus.lastRunAt = new Date().toISOString();
  processorStatus.lastError = null;
  processorStatus.lastErrorCode = null;

  try {
    // Try to initialize transporter if it's null (in case it failed at startup).
    // Skipped entirely under the webhook transport (#1225): that deploy has no
    // SMTP settings to initialise, and this guard would otherwise return early
    // and leave the queue permanently unprocessed — every email silently stuck
    // pending, which is the whole feature dead rather than degraded.
    if (!transporter && !emailWebhookTransport.isEnabled()) {
      logger.info('Transporter not initialized, attempting to initialize...');
      transporter = await initializeTransporter();
      if (!transporter) {
        logger.warn('Email transporter could not be initialized, skipping queue processing');
        // #1262 — the row stays pending with retry_count 0, so nothing in the
        // queue itself records that this pass did nothing. Say so here.
        const refused = ['MAIL_HOST_FORBIDDEN', 'MAIL_CONFIG_INVALID'].includes(transporterError?.code);
        processorStatus.lastError = refused ? transporterError.message
          : 'Email transporter could not be initialised — check the SMTP settings';
        processorStatus.lastErrorCode = refused ? transporterError.code : null;
        processorStatus.lastResult = result;
        return result;
      }
    }

    let pendingEmails = [];
    try {
      // Pick up emails that are pending AND either have no `scheduled_at`
      // or whose scheduled_at is in the past. Used by CRM invoices to
      // queue split-payment emails relative to the event date.
      const now = new Date();
      const query = db('email_queue')
        .whereIn('status', ['pending', PROTECTED_PENDING_STATUS]);
      // Targeted single-email flush (cockpit "send now"): scope to that row
      // only, so we never force-retry other dead-lettered emails.
      if (onlyId != null) query.where('id', onlyId);
      if (!ignoreSchedule) {
        // Automatic runs: respect the retry cap (don't hammer a failing
        // address) AND the schedule (business-hours floor / future send).
        query.where('retry_count', '<', EMAIL_MAX_ATTEMPTS).andWhere(function() {
          this.whereNull('scheduled_at').orWhere('scheduled_at', '<=', now);
        });
      }
      // A manual "send now" (ignoreSchedule) deliberately bypasses BOTH the
      // schedule and the retry cap: the admin is forcing a retry, typically
      // right after fixing SMTP. Without this, emails that failed 3× during
      // an SMTP outage are stuck "pending" forever with no way to resend.
      // Oldest effective time first. scheduled_at is NULL for mail that goes
      // out at once (issue 1670), and Postgres sorts NULL last on ASC where
      // SQLite sorts it first — either would let one kind starve the other
      // under a full batch. COALESCE puts every row at the time it became due.
      pendingEmails = await query
        .orderByRaw('COALESCE(scheduled_at, created_at) ASC')
        .orderBy('id', 'asc')
        .limit(limit);
    } catch (dbError) {
      logger.error('Failed to query email queue:', dbError);
      processorStatus.lastError = dbError.message;
      processorStatus.lastResult = result;
      return result;
    }

    if (pendingEmails.length === 0) {
      logger.info('Email queue processor: No pending emails found');
      // Record the empty pass too. Without this an idle pass advances
      // lastRunAt and clears lastError but leaves the PREVIOUS pass's
      // sent/failed totals in place, so System Health attributes them to a run
      // that sent nothing.
      processorStatus.lastResult = result;
      return result;
    }

    logger.info(`Processing ${pendingEmails.length} emails from queue`);
    for (const email of pendingEmails) {
      // Counted as each row is tried: a pass that stops on an outage leaves
      // the rest of the batch untouched.
      result.processed += 1;
      // Declared outside the try: the failure branch redacts the variables
      // once the row is out of retries, so it needs them too.
      let emailData = {};
      try {
        emailData = typeof email.email_data === 'string'
          ? JSON.parse(email.email_data || '{}')
          : email.email_data || {};
        // Account-recovery variables are ciphertext while they wait in the
        // database. Only the delivery worker opens them, immediately before
        // template rendering; tamper or a missing/rotated key fails closed.
        emailData = decryptEmailData(email.email_type, emailData, email.recipient_email);
        // A re-queued row (Messages resend / retry / send now) may carry the
        // archive mask where its passwords used to be; the sentinel makes
        // the template say "not shown" instead of mailing the mask.
        emailData = replaceMaskedSecrets(emailData);

        // An invitation or password-reset link is scrubbed once its mail is
        // out, so a re-queued copy would mail a dead link. Refuse it here, the
        // one place every requeue path passes, instead of sending it.
        if (hasMaskedRecoveryLink(emailData)) {
          // Status-guarded: a row cancelled since the batch was fetched
          // (e.g. a customer erasure, issue 1593) must stay cancelled.
          await db('email_queue').where({ id: email.id, status: email.status }).update({
            status: 'failed',
            error_message: 'This invitation or password-reset email cannot be sent again: its link is not kept after sending. Send a new invitation or password reset instead.',
          });
          result.failed += 1;
          continue;
        }

        // Language is resolved from emailData.eventId (event.language is the top
        // priority). queueEmail injects it, but direct email_queue inserts (e.g.
        // the gallery-publish notification) only set the event_id COLUMN — so
        // backfill from the authoritative column so every send path resolves the
        // recipient language from the event consistently.
        if (emailData.eventId == null && email.event_id != null) {
          emailData.eventId = email.event_id;
        }

        // Customer document notifications (#1591) re-check the document/
        // request they report on right before sending: a share can be
        // undone, an upload deleted, a rejection reversed, or a request
        // fulfilled/cancelled between queueing and the processor reaching
        // this row. Cancelled here, the same way a newsletter opt-out is
        // below — not an error, so it neither counts against retries nor
        // logs at error level.
        // The "your download is ready" mail (issue 1733) gets the same
        // re-check: the archive can be gone by the time the queue is here.
        // A brief update (issue 2678) likewise: its brief can be gone, or its
        // project with another customer by now.
        const staleDocumentReason = await staleDocumentNotificationReason(email.email_type, emailData)
          || (email.email_type === 'download_ready'
            ? await require('./downloadJobNotifier').staleMailReason(emailData, email.recipient_email) : null)
          || (email.email_type === 'project_brief_updated'
            ? await require('./briefService').staleMailReason(emailData) : null);
        if (staleDocumentReason) {
          await db('email_queue').where('id', email.id).update({
            status: 'cancelled',
            error_message: staleDocumentReason,
          });
          logger.info(`Email ${email.id} skipped — ${staleDocumentReason}`);
          continue;
        }

        // Newsletter campaigns (#1264) have no `email_templates` row — the
        // body lives on the campaign. They also get the send-time opt-out
        // re-check: a customer who unsubscribed after the campaign was
        // queued is skipped here, not mailed.
        // The batch above was materialised before this loop started. A cancel
        // that lands in between (a newsletter campaign cancelled, its rows
        // deleted) or a redact (a customer erasure, #1593) would otherwise go
        // out anyway, and the send below would write the row back to 'sent'
        // with the pre-erasure, unredacted data. Re-check the row still
        // exists and is still pending immediately before sending.
        const stillPending = await db('email_queue')
          .where({ id: email.id, status: email.status })
          .first('id');
        if (!stillPending) {
          logger.info(`Email ${email.id} skipped — cancelled after the batch was fetched`);
          continue;
        }

        let sendResult;
        if (email.email_type === 'newsletter' && email.campaign_id) {
          const newsletterService = require('./newsletterService');
          if (await newsletterService.shouldSkipForOptOut(emailData.customerId, email.recipient_email)) {
            await newsletterService.markSkippedOptOut(email);
            logger.info(`Email ${email.id} skipped — recipient opted out after queueing`);
            continue;
          }
          sendResult = await sendCampaignEmail(email, emailData);
        } else {
          sendResult = await sendTemplateEmail(
            email.recipient_email,
            email.email_type,
            emailData,
            { usageEligible: emailData.__usageEligible !== false }
          );
        }

        // Mark as sent, persisting the actual rendered HTML for the Project
        // Overview email preview.
        const sentUpdate = { status: 'sent', sent_at: new Date().toISOString() };
        // The mail is out: this is the last moment the variables were needed
        // in the clear. Gallery passwords and client PINs are bcrypt-hashed
        // everywhere else; without this the archive kept them readable for
        // the life of the event, and the Messages pane served them back.
        // Invitation and password-reset links go too: their token sets the
        // account's password, and the archive has no use for it.
        const secrets = secretValues(emailData);
        sentUpdate.email_data = JSON.stringify(redactRecoveryLinksInData(redactEmailData(emailData)));
        try {
          if (sendResult && sendResult.html) {
            sentUpdate.rendered_html = redactRecoveryLinks(redactRenderedHtml(sendResult.html, secrets));
          }
        } catch (_) { /* best-effort — never block the send on the preview */ }
        // Status-guarded: the stillPending re-check above can't cover the
        // SMTP call itself. A customer erasure committing during it cancels
        // and redacts this row (issue 1593); an unguarded update would flip
        // it back to 'sent' and restore the pre-erasure data + HTML.
        const markedSent = await db('email_queue')
          .where({ id: email.id, status: email.status })
          .update(sentUpdate);
        if (!markedSent) {
          logger.info(`Email ${email.id} was sent but cancelled mid-send — leaving the cancelled row as is`);
          result.sent += 1;
          continue;
        }

        // Campaign bookkeeping (#1264). Best-effort by contract — a failure
        // in the audit trail must never turn a delivered email into a
        // failed one, so it is logged and swallowed.
        if (email.campaign_id) {
          try {
            await require('./newsletterService')
              .recordRecipientResult(email, { status: 'sent' });
          } catch (hookError) {
            logger.error(`Campaign bookkeeping failed for email ${email.id}:`, hookError);
          }
        }

        mailOutage = null;
        result.sent += 1;
        logger.info(`Email ${email.id} sent successfully`);
      } catch (error) {
        result.failed += 1;
        // A refused attachment will be refused on every retry: fail the row
        // now, with the reason, rather than retrying or sending without it.
        if (error && error.code === 'ATTACHMENT_REFUSED') {
          try {
            await db('email_queue').where('id', email.id).update({ status: 'failed', error_message: error.message });
          } catch (updateError) {
            logger.error(`Failed to mark email ${email.id} failed:`, updateError);
          }
          logger.error(`Email ${email.id} not sent: ${error.message}`);
          continue;
        }
        // The server could not be reached, so this says nothing about the
        // mail and must not spend one of its three attempts: at one pass a
        // minute, a short outage would strand everything queued. It waits and
        // the pass ends, since the next row would only hit the same server.
        const now = Date.now();
        const outage = isMailOutage(error);
        if (outage) {
          mailOutage = { since: currentMailOutage(now)?.since ?? now, lastFailureAt: now, error: error.message };
        }
        const deferredSince = email.deferred_since == null ? now : toMillis(email.deferred_since);
        if (outage && now - deferredSince < MAIL_OUTAGE_MAX_MS) {
          result.failed -= 1;
          result.deferred = (result.deferred || 0) + 1;
          logger.warn(`Mail server unavailable, email ${email.id} deferred: ${error.message}`);
          try {
            await db('email_queue').where({ id: email.id, status: email.status }).update({
              error_message: error.message,
              scheduled_at: queueTimestamp(now + MAIL_OUTAGE_RETRY_MS),
              ...(email.deferred_since == null ? { deferred_since: queueTimestamp(now) } : {}),
            });
          } catch (updateError) {
            logger.error(`Failed to defer email ${email.id}:`, updateError);
          }
          break;
        }

        // Increment retry count without rewriting email_data. Protected
        // account-recovery rows therefore remain encrypted, and so do the
        // password fields of ordinary rows; those keep their variables
        // because a row past the cap can still be re-queued (Messages
        // "retry" resets retry_count, ignoreSchedule skips the cap).
        try {
          await db('email_queue')
            .where('id', email.id)
            .update({
              retry_count: email.retry_count + 1,
              error_message: error.message,
              ...(waitsBeforeRetry(error) ? { scheduled_at: queueTimestamp(Date.now() + MAIL_OUTAGE_RETRY_MS) } : {}),
              // The server answered, so any outage this mail waited out is over,
              // and a later one gets the full allowance again.
              ...(email.deferred_since != null && serverAnswered(error) ? { deferred_since: null } : {}),
            });
        } catch (updateError) {
          logger.error(`Failed to update email retry count for ${email.id}:`, updateError);
        }
          
        // Campaign bookkeeping (#1264). Only record a FAILURE once the row
        // has exhausted its retries — the same cap the pending query uses.
        // Recording it on attempt 1 would mark the recipient failed while
        // the queue is still going to retry them, and could flip the whole
        // campaign terminal on a transient SMTP blip.
        if (email.campaign_id && email.retry_count + 1 >= EMAIL_MAX_ATTEMPTS) {
          try {
            await require('./newsletterService')
              .recordRecipientResult(email, { status: 'failed', errorMessage: error.message });
          } catch (hookError) {
            logger.error(`Campaign bookkeeping failed for email ${email.id}:`, hookError);
          }
        }

        logger.error(`Failed to send email ${email.id}:`, error);
      }
    }
  } catch (error) {
    logger.error('Error processing email queue:', error);
    processorStatus.lastError = error.message;
  }

  processorStatus.lastResult = result;
  return result;
}

// Load + normalise the business-hours config used by queueEmail. The
// definition lives on the singleton business_profile row (migration 114):
//   business_hours                 JSON, per-ISO-weekday opening blocks
//   scheduled_email_floor_enabled  master on/off switch
//   timezone                       IANA zone the blocks are read in
// Any failure (bad data) or an unconfigured schedule degrades to
// `enabled: false` so a queued email is never lost — it just sends at its
// original time.
async function getScheduledEmailConfig() {
  try {
    const profile = await db('business_profile').where({ id: 1 })
      .first('business_hours', 'timezone', 'scheduled_email_floor_enabled');
    if (!profile) return { enabled: false };

    const enabled = profile.scheduled_email_floor_enabled === true
      || profile.scheduled_email_floor_enabled === 1
      || profile.scheduled_email_floor_enabled === '1';
    if (!enabled) return { enabled: false };

    const schedule = normaliseSchedule(profile.business_hours);

    let timezone = (profile.timezone || '').trim();
    if (!timezone) {
      // PR #603 review follow-up #4 — business hours are configured but the
      // profile timezone is blank, so we fall back to the SERVER's tz (usually
      // UTC on a Docker host). That silently shifts every business-hours
      // calculation. Warn loudly so the admin sets business_profile.timezone.
      timezone = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
      logger.warn(
        'Scheduled-email business hours are set but business_profile.timezone is blank — '
        + `falling back to the server timezone (${timezone}). Set the profile timezone `
        + 'so business-hours snapping uses your local time, not the server\'s.',
      );
    }
    // Reject a bogus tz before it reaches Intl in the snap helper.
    try {
      new Intl.DateTimeFormat('en-US', { timeZone: timezone });
    } catch (_) {
      timezone = 'UTC';
    }

    return { enabled: true, timezone, schedule };
  } catch (err) {
    logger.warn(`Business-hours config unavailable, skipping email floor: ${err.message}`);
    return { enabled: false };
  }
}

// Queue an email for sending. Optionally takes a 5th `options` arg:
//   options.scheduledAt — Date | ISO string; row only picks up once
//                         this moment has passed (used by CRM split-
//                         payment invoices). NULL = send immediately.
//   options.respectBusinessHours — when true, snap the send time to the
//                         next open business-hours block (from "now").
//                         Use for automated/relationship mail (dunning
//                         reminders, gallery-expiry warnings) so we don't
//                         ping customers overnight. No-op when the floor
//                         is off / business hours unconfigured / already
//                         inside a block. Leave it off for transactional
//                         + admin-initiated mail so those send instantly.
// Attachments + cc travel inside `emailData` (keys: attachments, cc)
// so callers don't need a new signature for every email shape.
async function queueEmail(eventId, recipientEmail, emailType, emailData, options = {}) {
  // Callers pass `customer_email || host_email`, and an event may have
  // neither (issue 1733). A row without a recipient can never be sent, so
  // nothing is queued; this is not thrown because the automated callers
  // (expiry warnings, reminders) run inside loops that must carry on.
  if (typeof recipientEmail !== 'string' || !recipientEmail.trim()) {
    logger.warn(`Email not queued: ${emailType} has no recipient`, { eventId });
    return false;
  }
  try {
    // Add eventId to emailData for language detection
    emailData.eventId = eventId;
    // An explicit test message (dev tools' send-test-email) must not count as
    // template delivery when the queue processor sends it later.
    if (options.usageEligible === false) emailData.__usageEligible = false;
    // The document's customer, for the "no administrative emails" decision
    // (migration 300). Kept on the row so a resend / retry can ask again.
    if (options.customerAccountId != null) emailData.__customerAccountId = Number(options.customerAccountId);
    const row = {
      event_id: eventId,
      recipient_email: recipientEmail,
      email_type: emailType,
      email_data: JSON.stringify(encryptEmailData(emailType, emailData, recipientEmail)),
      status: isProtectedEmailType(emailType) ? PROTECTED_PENDING_STATUS : 'pending',
      retry_count: 0,
      created_at: new Date(),
      // Explicit NULL, never the column default. The default is
      // CURRENT_TIMESTAMP, which on SQLite is the text '2026-09-25 08:57:45'
      // in a column the processor compares against a number — and SQLite
      // sorts every number below every text, so such a row is never due
      // (issue 1670). NULL is what the processor's whereNull() looks for.
      scheduled_at: null,
    };
    // Customer opted out of administrative mail (migration 300): keep the row
    // in the email log as `suppressed` so the admin can see what was held
    // back, but never hand it to the processor (it only picks up pending).
    // Decided here, once, for the document's customer: the caller's Issue
    // button and the late fee read the same customer flag. Returns
    // 'suppressed' (truthy, so `if (queued)` callers carry on) for callers
    // that report what happened.
    // Read and written on the caller's transaction when there is one: on
    // SQLite a second connection would wait for it forever.
    const conn = options.trx || db;
    if (await require('./_adminEmailOptOut').isSuppressedForRecipient(recipientEmail, emailType, options.customerAccountId, conn)) {
      row.status = 'suppressed';
      await conn('email_queue').insert(row);
      logger.info(`Email suppressed: ${emailType} (customer opted out of administrative emails)`);
      return 'suppressed';
    }
    let snappedFrom = null;
    // Base time to schedule from:
    //   - explicit options.scheduledAt (CRM split-payment invoices), OR
    //   - "now" when the caller opts into the business-hours floor via
    //     options.respectBusinessHours — automated / relationship mail
    //     like dunning reminders + gallery-expiry warnings, so we don't
    //     ping the customer at 02:00.
    // Both snap to the next open business-hours block. No-op when the
    // floor is disabled, business hours are unconfigured, or the instant
    // already lands inside a block. Transactional / admin-initiated mail
    // (invoice_sent, storno, invitations, password resets) passes neither
    // option and sends immediately.
    const baseTime = options.scheduledAt
      ? (options.scheduledAt instanceof Date ? options.scheduledAt : new Date(options.scheduledAt))
      : (options.respectBusinessHours ? new Date() : null);
    if (baseTime) {
      const cfg = await getScheduledEmailConfig();
      const snapped = snapToBusinessHours(baseTime, cfg);
      if (snapped.getTime() !== baseTime.getTime()) snappedFrom = baseTime;
      // Persist a future scheduled_at for an explicit scheduledAt always;
      // for the respectBusinessHours floor only when it actually moved the
      // time forward (inside hours → stays null → processor sends at once).
      if (options.scheduledAt || snappedFrom) row.scheduled_at = snapped;
    }
    // options.trx: the caller's transaction, when the row must commit or roll
    // back together with its own write (downloadJobNotifier's claim).
    // options.onQueued: gets the row's id, for a caller that may have to
    // withdraw the mail while it is still pending (album shipments).
    const insert = conn('email_queue').insert(row);
    if (options.onQueued) {
      const inserted = await insert.returning('id');
      options.onQueued(inserted[0]?.id ?? inserted[0]);
    } else {
      await insert;
    }

    logger.info(`Email queued: ${emailType} to ${recipientEmail}${
      row.scheduled_at ? ` (scheduled ${row.scheduled_at.toISOString()}${
        snappedFrom ? `, floored from ${snappedFrom.toISOString()}` : ''
      })` : ''
    }`);
    return true;
  } catch (error) {
    logger.error('Error queueing email:', error);
    throw error;
  }
}

const emailTask = require('./scheduledTask').scheduledTask(processEmailQueue, { interval: 60000, initialDelay: 0 });
function startEmailQueueProcessor() {
  emailTask.start(); processorStatus.started = true;
}
async function stopEmailQueueProcessor() {
  await emailTask.stop(); processorStatus.started = false;
  transporter?.close?.(); transporter = null;
}

module.exports = {
  initializeTransporter,
  // Exposed so tests can render a stored template exactly as a send would.
  processTemplate,
  resolveFromIdentity,
  mailIdentities,
  startEmailQueueProcessor,
  sendTemplateEmail,
  sendRawEmail,
  renderQueuedEmail,
  processEmailQueue,
  getQueueProcessorStatus,
  queueEmail,
  stopEmailQueueProcessor,
  wrapEmailHtml,
  renderEmailSignatureText,
  buildSignatureTextFor,
  safeTemplateReplace,
  getSupportEmail,
  getRecipientLanguage,
  htmlToText,
  // Internal, for tests only.
  __test: { processTemplate },
};
