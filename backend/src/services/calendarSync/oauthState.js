'use strict';
/**
 * Shared OAuth 2.0 state signing, PKCE, browser-binding, and app-credential
 * storage for external booking calendar providers (Google Calendar, Microsoft 365).
 *
 * Security properties:
 *   - `state` tokens are HMAC-SHA256 signed with a key derived from
 *     `CALENDAR_SYNC_SECRET_KEY` (or `JWT_SECRET`), expire after 10 minutes, and
 *     are bound to a single-use random nonce persisted in `app_settings`
 *     (`booking_calendar_oauth_nonce_*`, reserved from generic settings routes)
 *     so callbacks survive restarts and work across multiple replicas while
 *     enforcing atomic single-use consumption.
 *   - Every OAuth start mints a PKCE S256 verifier/challenge pair and a
 *     browser-binding token (sent as an httpOnly SameSite=Lax cookie) whose
 *     SHA-256 hash is checked on callback so a leaked auth URL cannot be
 *     completed by a different browser session.
 *   - OAuth client secrets stored in `app_settings` are encrypted at rest with
 *     AES-256-GCM via `secretBox.js`; environment variables take precedence
 *     when set so operators can manage secrets outside the DB.
 */

const crypto = require('crypto');
const { db } = require('../../database/db');
const { AppError } = require('../../utils/errors');
const { createSecretBox } = require('../../utils/secretBox');

const STATE_TTL_MS = 10 * 60 * 1000;
const NONCE_KEY_PREFIX = 'booking_calendar_oauth_nonce_';
const NONCE_SETTING_TYPE = 'booking_calendar_oauth';

const GUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DOMAIN_RE = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/i;
const MS_WELL_KNOWN_TENANTS = new Set(['common', 'organizations', 'consumers']);

const oauthSecretBox = createSecretBox({
  envKey: 'CALENDAR_SYNC_SECRET_KEY',
  salt: 'picpeak-calendar-oauth-v1',
  label: 'calendarOAuth',
  memoize: true,
});

function stateSigningKey() {
  const material = process.env.CALENDAR_SYNC_SECRET_KEY || process.env.JWT_SECRET;
  if (!material) {
    throw new AppError('CALENDAR_SYNC_SECRET_KEY or JWT_SECRET must be configured for calendar OAuth.', 500, 'OAUTH_SECRET_MISSING');
  }
  return crypto.createHash('sha256').update(`picpeak-calendar-oauth-state:${material}`).digest();
}

function sha256Base64Url(value) {
  return crypto.createHash('sha256').update(String(value || ''), 'utf8').digest('base64url');
}

function timingSafeEqualStr(a, b) {
  const bufA = Buffer.from(String(a || ''), 'utf8');
  const bufB = Buffer.from(String(b || ''), 'utf8');
  return bufA.length === bufB.length && crypto.timingSafeEqual(bufA, bufB);
}

async function pruneExpiredNonces(now = Date.now()) {
  try {
    const rows = await db('app_settings')
      .where('setting_type', NONCE_SETTING_TYPE)
      .where('setting_key', 'like', `${NONCE_KEY_PREFIX}%`)
      .select('setting_key', 'setting_value');
    const expiredKeys = [];
    for (const row of rows) {
      try {
        let raw = row.setting_value;
        if (typeof raw === 'string') {
          try { raw = JSON.parse(raw); } catch (_) { /* bare */ }
        }
        const dec = JSON.parse(oauthSecretBox.decryptSecret(String(raw || '')));
        if (!dec || !dec.exp || Number(dec.exp) <= now) expiredKeys.push(row.setting_key);
      } catch (_) {
        expiredKeys.push(row.setting_key);
      }
    }
    if (expiredKeys.length) {
      await db('app_settings').whereIn('setting_key', expiredKeys).del();
    }
  } catch (_) {
    // Best-effort pruning; never block OAuth start.
  }
}

/**
 * Mint a signed, single-use, DB-persisted OAuth state parameter together with
 * a PKCE S256 challenge and a browser-binding cookie secret.
 */
async function createOAuthState(payload) {
  const now = Date.now();
  await pruneExpiredNonces(now);

  const nonce = crypto.randomBytes(16).toString('base64url');
  const codeVerifier = crypto.randomBytes(32).toString('base64url');
  const codeChallenge = sha256Base64Url(codeVerifier);
  const browserBind = crypto.randomBytes(16).toString('base64url');
  const browserBindHash = sha256Base64Url(browserBind);
  const exp = now + STATE_TTL_MS;

  const stored = oauthSecretBox.encryptSecret(JSON.stringify({
    provider: payload.provider,
    codeVerifier,
    browserBindHash,
    exp,
  }));
  await db('app_settings').insert({
    setting_key: `${NONCE_KEY_PREFIX}${nonce}`,
    setting_value: JSON.stringify(stored),
    setting_type: NONCE_SETTING_TYPE,
  });

  const body = Buffer.from(JSON.stringify({ ...payload, nonce, exp }), 'utf8').toString('base64url');
  const sig = crypto.createHmac('sha256', stateSigningKey()).update(body).digest('base64url');
  return {
    state: `${body}.${sig}`,
    codeChallenge,
    browserBind,
  };
}

/**
 * Verify signature, expiry, provider match, browser-binding cookie, and
 * atomically consume the persisted single-use nonce. Returns the parsed state
 * payload enriched with `codeVerifier` for PKCE token exchange.
 */
async function consumeOAuthState(token, expectedProvider, { browserBind = null, requireBrowserBind = true } = {}) {
  const raw = String(token || '');
  const dot = raw.indexOf('.');
  if (dot <= 0) throw new AppError('Invalid OAuth state parameter.', 400, 'OAUTH_STATE_INVALID');
  const body = raw.slice(0, dot);
  const sig = raw.slice(dot + 1);
  const expectedSig = crypto.createHmac('sha256', stateSigningKey()).update(body).digest('base64url');

  if (!timingSafeEqualStr(sig, expectedSig)) {
    throw new AppError('Invalid OAuth state signature.', 400, 'OAUTH_STATE_INVALID');
  }

  let parsed;
  try {
    parsed = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
  } catch (_) {
    throw new AppError('Malformed OAuth state payload.', 400, 'OAUTH_STATE_INVALID');
  }
  if (!parsed || parsed.provider !== expectedProvider || !parsed.nonce) {
    throw new AppError('OAuth state provider mismatch.', 400, 'OAUTH_STATE_INVALID');
  }
  if (!parsed.exp || Date.now() > Number(parsed.exp)) {
    await db('app_settings').where({ setting_key: `${NONCE_KEY_PREFIX}${parsed.nonce}` }).del().catch(() => {});
    throw new AppError('OAuth authorization session expired. Please try connecting again.', 400, 'OAUTH_STATE_EXPIRED');
  }

  const key = `${NONCE_KEY_PREFIX}${parsed.nonce}`;
  const row = await db('app_settings').where({ setting_key: key }).first('setting_value');
  if (!row || !row.setting_value) {
    throw new AppError('OAuth state has already been used or expired.', 400, 'OAUTH_STATE_REUSED');
  }

  let stored;
  try {
    let val = row.setting_value;
    if (typeof val === 'string') {
      try { val = JSON.parse(val); } catch (_) { /* bare */ }
    }
    stored = JSON.parse(oauthSecretBox.decryptSecret(String(val || '')));
  } catch (_) {
    await db('app_settings').where({ setting_key: key }).del().catch(() => {});
    throw new AppError('OAuth state could not be verified.', 400, 'OAUTH_STATE_INVALID');
  }

  if (stored.provider !== expectedProvider || !stored.exp || Date.now() > Number(stored.exp)) {
    await db('app_settings').where({ setting_key: key }).del().catch(() => {});
    throw new AppError('OAuth authorization session expired. Please try connecting again.', 400, 'OAUTH_STATE_EXPIRED');
  }

  if (requireBrowserBind) {
    if (!browserBind || !stored.browserBindHash || !timingSafeEqualStr(sha256Base64Url(browserBind), stored.browserBindHash)) {
      throw new AppError(
        'OAuth callback did not originate from the browser session that started the connection.',
        400,
        'OAUTH_BROWSER_MISMATCH',
      );
    }
  }

  // Atomic single-use consumption across replicas: only the winner gets deleted === 1.
  const deleted = await db('app_settings').where({ setting_key: key }).del();
  if (!deleted) {
    throw new AppError('OAuth state has already been used or expired.', 400, 'OAUTH_STATE_REUSED');
  }

  return {
    ...parsed,
    codeVerifier: stored.codeVerifier,
  };
}

const SETTING_KEYS = Object.freeze({
  google: {
    clientId: 'booking_calendar_google_client_id',
    clientSecret: 'booking_calendar_google_client_secret',
    envClientId: 'GOOGLE_CALENDAR_CLIENT_ID',
    envClientSecret: 'GOOGLE_CALENDAR_CLIENT_SECRET',
  },
  microsoft: {
    clientId: 'booking_calendar_microsoft_client_id',
    clientSecret: 'booking_calendar_microsoft_client_secret',
    tenantId: 'booking_calendar_microsoft_tenant_id',
    envClientId: 'MICROSOFT_CALENDAR_CLIENT_ID',
    envClientSecret: 'MICROSOFT_CALENDAR_CLIENT_SECRET',
    envTenantId: 'MICROSOFT_CALENDAR_TENANT_ID',
  },
});

function isValidMicrosoftTenant(tenant) {
  const clean = String(tenant || '').trim();
  if (!clean) return false;
  if (MS_WELL_KNOWN_TENANTS.has(clean.toLowerCase())) return true;
  if (GUID_RE.test(clean)) return true;
  if (clean.includes('..')) return false;
  return DOMAIN_RE.test(clean);
}

async function readSettingString(key) {
  const row = await db('app_settings').where({ setting_key: key }).first('setting_value');
  if (!row || row.setting_value == null) return '';
  let val = row.setting_value;
  if (typeof val === 'string') {
    try { val = JSON.parse(val); } catch (_) { /* bare string */ }
  }
  return typeof val === 'string' ? val.trim() : '';
}

async function writeSettingString(key, value) {
  const encoded = JSON.stringify(String(value || ''));
  await db('app_settings')
    .insert({ setting_key: key, setting_value: encoded, setting_type: 'booking_calendar' })
    .onConflict('setting_key')
    .merge({ setting_value: encoded });
}

/**
 * Load OAuth app credentials for `provider` ('google' | 'microsoft').
 * Environment variables take precedence over DB-stored settings.
 */
async function getOAuthAppConfig(provider) {
  const spec = SETTING_KEYS[provider];
  if (!spec) throw new AppError(`OAuth is not supported for provider '${provider}'.`, 400, 'OAUTH_UNSUPPORTED');

  const envId = String(process.env[spec.envClientId] || '').trim();
  const envSecret = String(process.env[spec.envClientSecret] || '').trim();
  const envTenant = spec.envTenantId ? String(process.env[spec.envTenantId] || '').trim() : '';

  if (envId && envSecret) {
    return {
      configured: true,
      viaEnv: true,
      clientId: envId,
      clientSecret: envSecret,
      ...(spec.tenantId ? { tenantId: envTenant || 'common' } : {}),
    };
  }

  const dbId = await readSettingString(spec.clientId);
  const dbSecretEnc = await readSettingString(spec.clientSecret);
  const dbTenant = spec.tenantId ? (await readSettingString(spec.tenantId)) : '';

  let clientSecret = '';
  if (dbSecretEnc) {
    try {
      clientSecret = oauthSecretBox.decryptSecret(dbSecretEnc);
    } catch (_) {
      clientSecret = '';
    }
  }

  return {
    configured: Boolean(dbId && clientSecret),
    viaEnv: false,
    clientId: dbId || null,
    clientSecret: clientSecret || null,
    ...(spec.tenantId ? { tenantId: envTenant || dbTenant || 'common' } : {}),
  };
}

/** Persist OAuth client credentials in app_settings (clientSecret encrypted). */
async function saveOAuthAppConfig(provider, { clientId, clientSecret, tenantId }) {
  const spec = SETTING_KEYS[provider];
  if (!spec) throw new AppError(`OAuth is not supported for provider '${provider}'.`, 400, 'OAUTH_UNSUPPORTED');

  const current = await getOAuthAppConfig(provider);
  if (current.viaEnv) {
    throw new AppError(
      `OAuth credentials for ${provider} are pinned via environment variables and cannot be edited here.`,
      409,
      'OAUTH_ENV_PINNED',
    );
  }

  const cleanId = clientId !== undefined ? String(clientId).trim() : (current.clientId || '');
  if (!cleanId) throw new AppError('OAuth Client ID is required.', 400, 'VALIDATION');

  const clientIdChanged = Boolean(current.clientId && cleanId !== current.clientId);
  const suppliedSecret = clientSecret !== undefined ? String(clientSecret).trim() : '';

  // Never pair a newly changed Client ID with an old stored Client Secret.
  if (clientIdChanged && !suppliedSecret) {
    throw new AppError('Re-enter the OAuth Client Secret when changing the Client ID.', 400, 'OAUTH_SECRET_REQUIRED');
  }
  if (!suppliedSecret && !current.clientSecret) {
    throw new AppError('OAuth Client Secret is required.', 400, 'VALIDATION');
  }

  if (spec.tenantId && tenantId !== undefined) {
    const cleanTenant = String(tenantId || '').trim() || 'common';
    if (!isValidMicrosoftTenant(cleanTenant)) {
      throw new AppError('Invalid Microsoft tenant ID. Use common, organizations, consumers, a tenant GUID, or a domain name.', 400, 'VALIDATION');
    }
    await writeSettingString(spec.tenantId, cleanTenant);
  }

  await writeSettingString(spec.clientId, cleanId);
  if (suppliedSecret) {
    const encrypted = oauthSecretBox.encryptSecret(suppliedSecret);
    await writeSettingString(spec.clientSecret, encrypted);
  }

  const updated = await getOAuthAppConfig(provider);
  return {
    configured: updated.configured,
    viaEnv: updated.viaEnv,
    clientId: updated.clientId,
    ...(spec.tenantId ? { tenantId: updated.tenantId } : {}),
  };
}

module.exports = {
  createOAuthState,
  consumeOAuthState,
  getOAuthAppConfig,
  saveOAuthAppConfig,
  isValidMicrosoftTenant,
};
