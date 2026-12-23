'use strict';

const { createSecretBox } = require('../../utils/secretBox');
const { AppError, ValidationError } = require('../../utils/errors');
const logger = require('../../utils/logger');

const ENV_NAME_RE = /^PICPEAK_PRINT_LAB_[A-Z0-9_]+$/;
const SECRET_SOURCES = Object.freeze(['env_ref', 'encrypted_db']);
const SECRET_MODES = Object.freeze(['test', 'live']);
const SECRET_PURPOSES = Object.freeze(['outbound', 'webhook']);

const box = createSecretBox({
  envKey: 'PRINT_LAB_ENCRYPTION_KEY',
  salt: 'picpeak-print-lab-secrets-v1',
  label: 'PrintLabSecrets',
  memoize: true,
});

function buildAad(connectionId, mode, purpose) {
  if (typeof connectionId !== 'string' || !connectionId.trim()) {
    throw new ValidationError('Print lab connection identifier is required for secret binding');
  }
  if (!SECRET_MODES.includes(mode)) {
    throw new ValidationError('Print lab mode must be "test" or "live"');
  }
  if (!SECRET_PURPOSES.includes(purpose)) {
    throw new ValidationError('Print lab secret purpose must be "outbound" or "webhook"');
  }
  return `${connectionId}:${mode}:${purpose}`;
}

function validateEnvRefName(name) {
  if (typeof name !== 'string' || name.length > 128 || !ENV_NAME_RE.test(name)) {
    throw new ValidationError(
      'Environment reference name must match ^PICPEAK_PRINT_LAB_[A-Z0-9_]+$'
    );
  }
  return name;
}

function validateSecretValue(value, label = 'Connector secret') {
  if (typeof value !== 'string') {
    throw new ValidationError(`${label} must be a string`);
  }
  const trimmed = value.trim();
  if (trimmed.length < 8 || trimmed.length > 512) {
    throw new ValidationError(`${label} must be between 8 and 512 characters`);
  }
  for (let i = 0; i < trimmed.length; i += 1) {
    const code = trimmed.charCodeAt(i);
    if (code < 32 || code === 127) {
      throw new ValidationError(`${label} contains invalid control characters`);
    }
  }
  return trimmed;
}

function envVarNames(secretEnvName) {
  const base = validateEnvRefName(secretEnvName);
  return {
    outboundVar: `${base}_OUTBOUND`,
    webhookVar: `${base}_WEBHOOK`,
  };
}

function reportUnreadableSecret(connectionId, mode, purpose) {
  // Never log secrets, ciphertext, key material, or raw crypto error details.
  logger.error(
    'Saved print lab connection credentials could not be decrypted. Restore PRINT_LAB_ENCRYPTION_KEY (or JWT_SECRET fallback), or re-enter credentials in Settings → Print Sales → API Connections.',
    { connectionId, mode, purpose }
  );
}

function encryptForConnection({ connectionId, mode, purpose, secret }) {
  const validated = validateSecretValue(secret, `${purpose} secret`);
  const aad = buildAad(connectionId, mode, purpose);
  return box.encryptSecret(validated, aad);
}

function decryptForConnection({ connectionId, mode, purpose, ciphertext, silent = false }) {
  if (typeof ciphertext !== 'string' || !ciphertext) {
    return null;
  }
  const aad = buildAad(connectionId, mode, purpose);
  try {
    return box.decryptSecret(ciphertext, aad);
  } catch {
    if (!silent) {
      reportUnreadableSecret(connectionId, mode, purpose);
    }
    throw new AppError(
      'Saved print lab credentials could not be decrypted',
      422,
      'SECRET_UNREADABLE'
    );
  }
}

function resolveEnvSecrets(secretEnvName) {
  const { outboundVar, webhookVar } = envVarNames(secretEnvName);
  const outboundSecret = (process.env[outboundVar] || '').trim() || null;
  const webhookSecret = (process.env[webhookVar] || '').trim() || null;
  const missingEnvVars = [];
  if (!outboundSecret) missingEnvVars.push(outboundVar);
  if (!webhookSecret) missingEnvVars.push(webhookVar);
  return {
    outboundSecret,
    webhookSecret,
    outboundVar,
    webhookVar,
    missingEnvVars,
  };
}

function resolveConnectionSecrets(connection, { purpose = null, silent = false } = {}) {
  if (!connection) {
    throw new ValidationError('Print lab connection is required');
  }
  if (connection.secret_source === 'env_ref') {
    const resolved = resolveEnvSecrets(connection.secret_env_name);
    return {
      source: 'env_ref',
      outboundSecret: resolved.outboundSecret,
      webhookSecret: resolved.webhookSecret,
      missingEnvVars: resolved.missingEnvVars,
      unreadable: false,
    };
  }
  if (connection.secret_source === 'encrypted_db') {
    const purposes = purpose ? [purpose] : SECRET_PURPOSES;
    let outboundSecret = null;
    let webhookSecret = null;
    let unreadable = false;
    for (const p of purposes) {
      const col = p === 'outbound' ? 'outbound_secret_enc' : 'webhook_secret_enc';
      const ct = connection[col];
      if (!ct) continue;
      try {
        const pt = decryptForConnection({
          connectionId: connection.id,
          mode: connection.mode,
          purpose: p,
          ciphertext: ct,
          silent,
        });
        if (p === 'outbound') outboundSecret = pt;
        else webhookSecret = pt;
      } catch {
        unreadable = true;
      }
    }
    return {
      source: 'encrypted_db',
      outboundSecret,
      webhookSecret,
      missingEnvVars: [],
      unreadable,
    };
  }
  throw new ValidationError('Unsupported secret source');
}

/**
 * Returns non-sensitive status metadata about a connection's configured secrets.
 * Never returns plaintext secrets or ciphertext.
 */
function secretStatus(connection) {
  if (connection.secret_source === 'env_ref') {
    try {
      const env = resolveEnvSecrets(connection.secret_env_name);
      return {
        outboundConfigured: Boolean(env.outboundSecret),
        webhookConfigured: Boolean(env.webhookSecret),
        unreadable: false,
        missingEnvVars: env.missingEnvVars,
      };
    } catch {
      return {
        outboundConfigured: false,
        webhookConfigured: false,
        unreadable: false,
        missingEnvVars: [],
      };
    }
  }
  if (connection.secret_source === 'encrypted_db') {
    const hasOutbound = Boolean(connection.outbound_secret_enc);
    const hasWebhook = Boolean(connection.webhook_secret_enc);
    const resolved = resolveConnectionSecrets(connection, { silent: true });
    return {
      outboundConfigured: hasOutbound && !resolved.unreadable,
      webhookConfigured: hasWebhook && !resolved.unreadable,
      unreadable: resolved.unreadable,
      missingEnvVars: [],
    };
  }
  return {
    outboundConfigured: false,
    webhookConfigured: false,
    unreadable: false,
    missingEnvVars: [],
  };
}

module.exports = {
  ENV_NAME_RE,
  SECRET_SOURCES,
  SECRET_MODES,
  SECRET_PURPOSES,
  buildAad,
  validateEnvRefName,
  validateSecretValue,
  envVarNames,
  encryptForConnection,
  decryptForConnection,
  resolveEnvSecrets,
  resolveConnectionSecrets,
  secretStatus,
};
