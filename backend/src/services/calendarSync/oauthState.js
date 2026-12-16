'use strict';
/**
 * Shared OAuth 2.0 state signing and app-credential storage for external
 * booking calendar providers (Google Calendar, Microsoft 365 / Outlook).
 *
 * Security properties:
 *   - `state` tokens are HMAC-SHA256 signed with a key derived from JWT_SECRET
 *     (or CALENDAR_SYNC_SECRET_KEY), expire after 10 minutes, and are bound to
 *     a single-use random nonce so callbacks cannot be forged or replayed.
 *   - OAuth client secrets stored in `app_settings` are encrypted at rest with
 *     AES-256-GCM via `secretBox.js`; environment variables take precedence
 *     when set so operators can manage secrets outside the DB.
 */

const crypto = require('crypto');
const { db } = require('../../database/db');
const { AppError } = require('../../utils/errors');
const { createSecretBox } = require('../../utils/secretBox');

const STATE_TTL_MS = 10 * 60 * 1000;
const MAX_PENDING_NONCES = 500;
const pendingNonces = new Map(); // nonce -> expiresAt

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

function pruneNonces(now = Date.now()) {
  for (const [nonce, exp] of pendingNonces.entries()) {
    if (exp <= now) pendingNonces.delete(nonce);
  }
  while (pendingNonces.size > MAX_PENDING_NONCES) {
    const oldest = pendingNonces.keys().next().value;
    pendingNonces.delete(oldest);
  }
}

/** Mint a signed, single-use OAuth state parameter. */
function createOAuthState(payload) {
  const now = Date.now();
  pruneNonces(now);
  const nonce = crypto.randomBytes(16).toString('base64url');
  const exp = now + STATE_TTL_MS;
  pendingNonces.set(nonce, exp);

  const body = Buffer.from(JSON.stringify({ ...payload, nonce, exp }), 'utf8').toString('base64url');
  const sig = crypto.createHmac('sha256', stateSigningKey()).update(body).digest('base64url');
  return `${body}.${sig}`;
}

/** Verify signature, expiry, provider match, and consume single-use nonce. */
function consumeOAuthState(token, expectedProvider) {
  const raw = String(token || '');
  const dot = raw.indexOf('.');
  if (dot <= 0) throw new AppError('Invalid OAuth state parameter.', 400, 'OAUTH_STATE_INVALID');
  const body = raw.slice(0, dot);
  const sig = raw.slice(dot + 1);
  const expectedSig = crypto.createHmac('sha256', stateSigningKey()).update(body).digest('base64url');

  const a = Buffer.from(sig);
  const b = Buffer.from(expectedSig);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    throw new AppError('Invalid OAuth state signature.', 400, 'OAUTH_STATE_INVALID');
  }

  let parsed;
  try {
    parsed = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
  } catch (_) {
    throw new AppError('Malformed OAuth state payload.', 400, 'OAUTH_STATE_INVALID');
  }
  if (!parsed || parsed.provider !== expectedProvider) {
    throw new AppError('OAuth state provider mismatch.', 400, 'OAUTH_STATE_INVALID');
  }
  if (!parsed.exp || Date.now() > Number(parsed.exp)) {
    pendingNonces.delete(parsed.nonce);
    throw new AppError('OAuth authorization session expired. Please try connecting again.', 400, 'OAUTH_STATE_EXPIRED');
  }
  if (!parsed.nonce || !pendingNonces.has(parsed.nonce)) {
    throw new AppError('OAuth state has already been used or expired.', 400, 'OAUTH_STATE_REUSED');
  }
  pendingNonces.delete(parsed.nonce);
  return parsed;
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

  await writeSettingString(spec.clientId, cleanId);
  if (clientSecret !== undefined && String(clientSecret).trim()) {
    const encrypted = oauthSecretBox.encryptSecret(String(clientSecret).trim());
    await writeSettingString(spec.clientSecret, encrypted);
  } else if (!current.clientSecret) {
    throw new AppError('OAuth Client Secret is required.', 400, 'VALIDATION');
  }
  if (spec.tenantId && tenantId !== undefined) {
    const cleanTenant = String(tenantId || '').trim() || 'common';
    if (!/^[A-Za-z0-9._-]+$/.test(cleanTenant)) {
      throw new AppError('Invalid Microsoft tenant ID.', 400, 'VALIDATION');
    }
    await writeSettingString(spec.tenantId, cleanTenant);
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
  _internal: { pendingNonces },
};
