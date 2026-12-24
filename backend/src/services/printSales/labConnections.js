'use strict';

const crypto = require('crypto');
const V = require('../albumProducts/validation');
const P = require('./profiles');
const { defineProfile } = require('./manufacturingProfiles');
const contract = require('./connectorContract');
const labSecrets = require('./labSecrets');
const { validateBaseUrl, safeExcerpt, createConnectorClient } = require('./connectorClient');
const { formatBoolean } = require('../../utils/dbCompat');
const { isTruthyFlag } = require('../../utils/lineItemTotals');
const { AppError, ConflictError, NotFoundError, ValidationError } = require('../../utils/errors');

const SHA256_RE = /^[a-f0-9]{64}$/;
const ZONE_KEY_RE = /^[a-zA-Z0-9._-]+$/;

const nowIso = () => new Date().toISOString();

function safeJsonParse(raw, fallback = null) {
  if (raw === null || raw === undefined || raw === '') return fallback;
  if (typeof raw !== 'string') return raw;
  try {
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

function toIsoOrNull(value) {
  if (value === null || value === undefined || value === '') return null;
  const ms = value instanceof Date ? value.getTime() : Date.parse(value);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : String(value);
}

function shapeConnection(row) {
  if (!row) return null;
  return {
    id: row.id,
    name: row.name,
    mode: row.mode,
    status: row.status,
    contractVersion: row.contract_version,
    baseUrl: row.base_url,
    secretSource: row.secret_source,
    secretEnvName: row.secret_env_name || null,
    secretStatus: labSecrets.secretStatus(row),
    capabilities: safeJsonParse(row.capabilities_json, null),
    lastTestedAt: toIsoOrNull(row.last_tested_at),
    lastTestStatus: row.last_test_status || null,
    lastTestError: row.last_test_error || null,
    lastConformanceVersion: row.last_conformance_version || null,
    createdByAdminId: row.created_by_admin_id ?? null,
    createdAt: toIsoOrNull(row.created_at),
    updatedAt: toIsoOrNull(row.updated_at),
    disabledAt: toIsoOrNull(row.disabled_at),
  };
}

function validateMode(mode) {
  if (!contract.MODES.includes(mode)) {
    throw new ValidationError('Connection mode must be "test" or "live"');
  }
  return mode;
}

function validateContractVersion(version = contract.CONTRACT_VERSION) {
  if (version !== contract.CONTRACT_VERSION) {
    throw new ValidationError(`Unsupported contract version "${version}"; expected "${contract.CONTRACT_VERSION}"`);
  }
  return version;
}

function validateSecretSource(source) {
  if (!labSecrets.SECRET_SOURCES.includes(source)) {
    throw new ValidationError('Secret source must be "env_ref" or "encrypted_db"');
  }
  return source;
}

function validateZoneKey(zoneKey) {
  if (zoneKey === undefined || zoneKey === null || zoneKey === '') return null;
  if (typeof zoneKey !== 'string' || zoneKey.length > 64 || !ZONE_KEY_RE.test(zoneKey)) {
    throw new ValidationError('Shipping zone key must be 1–64 alphanumeric, dot, dash, or underscore characters');
  }
  return zoneKey;
}

function validateCode(value, label) {
  const cleaned = V.text(value ?? '', 200, true);
  if (!cleaned) throw new ValidationError(`${label} is required`);
  return cleaned;
}

function assertCredentialsReady(row) {
  const status = labSecrets.secretStatus(row);
  if (row.secret_source === 'encrypted_db') {
    if (status.unreadable) {
      throw new ConflictError('Connection credentials cannot be decrypted; re-enter secrets before activating');
    }
    if (!status.outboundConfigured || !status.webhookConfigured) {
      throw new ConflictError('Connection credentials are required before activating');
    }
  } else if (row.secret_source === 'env_ref') {
    if (!status.outboundConfigured || !status.webhookConfigured) {
      throw new ConflictError(
        `Required environment variables are not configured: ${status.missingEnvVars.join(', ')}`
      );
    }
  }
}

async function listConnections(db) {
  const rows = await db('print_lab_connections').orderBy('created_at', 'desc');
  return rows.map(shapeConnection);
}

async function listConnectionOptions(db) {
  const rows = await db('print_lab_connections')
    .select('id', 'name', 'mode', 'status')
    .orderBy('created_at', 'desc');
  return rows.map((row) => ({
    id: row.id,
    name: row.name,
    mode: row.mode,
    status: row.status,
  }));
}

async function getConnection(db, id) {
  V.uuid(id);
  const row = await db('print_lab_connections').where({ id }).first();
  if (!row) throw new NotFoundError('Print lab connection', id);
  return shapeConnection(row);
}

async function createConnection(db, input, admin) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new ValidationError('Invalid connection payload');
  }
  const id = crypto.randomUUID();
  const name = V.text(input.name ?? '', 120, true);
  const mode = validateMode(input.mode);
  const contractVersion = validateContractVersion(input.contractVersion);
  const baseUrl = validateBaseUrl(input.baseUrl, { mode });
  const secretSource = validateSecretSource(input.secretSource);
  const now = nowIso();

  let secretEnvName = null;
  let outboundSecretEnc = null;
  let webhookSecretEnc = null;

  if (secretSource === 'env_ref') {
    secretEnvName = labSecrets.validateEnvRefName(input.secretEnvName);
  } else {
    if (!input.outboundSecret || !input.webhookSecret) {
      throw new ValidationError('Both outbound and webhook secrets are required for encrypted database storage');
    }
    outboundSecretEnc = labSecrets.encryptForConnection({
      connectionId: id,
      mode,
      purpose: 'outbound',
      secret: input.outboundSecret,
    });
    webhookSecretEnc = labSecrets.encryptForConnection({
      connectionId: id,
      mode,
      purpose: 'webhook',
      secret: input.webhookSecret,
    });
  }

  const row = {
    id,
    name,
    mode,
    status: 'active',
    contract_version: contractVersion,
    base_url: baseUrl,
    secret_source: secretSource,
    secret_env_name: secretEnvName,
    outbound_secret_enc: outboundSecretEnc,
    webhook_secret_enc: webhookSecretEnc,
    capabilities_json: null,
    last_tested_at: null,
    last_test_status: null,
    last_test_error: null,
    last_conformance_version: null,
    created_by_admin_id: admin?.id ?? null,
    created_at: now,
    updated_at: now,
    disabled_at: null,
  };

  await db('print_lab_connections').insert(row);
  return shapeConnection(row);
}

async function updateConnection(db, id, input) {
  V.uuid(id);
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new ValidationError('Invalid connection update payload');
  }
  return db.transaction(async (tx) => {
    const existing = await tx('print_lab_connections').where({ id }).forUpdate().first();
    if (!existing) throw new NotFoundError('Print lab connection', id);

    if (input.mode !== undefined && input.mode !== existing.mode) {
      throw new ConflictError(
        'Connection mode (test/live) is immutable once created; create a separate connection instead'
      );
    }
    if (input.expectedUpdatedAt !== undefined) {
      const expectedMs = Date.parse(input.expectedUpdatedAt);
      const existingMs = existing.updated_at instanceof Date
        ? existing.updated_at.getTime()
        : Date.parse(existing.updated_at);
      if (!Number.isFinite(expectedMs) || !Number.isFinite(existingMs) || expectedMs !== existingMs) {
        throw new ConflictError('Print lab connection changed; reload before saving');
      }
    }

    const patch = {
      updated_at: nowIso(),
    };

    if (input.name !== undefined) {
      patch.name = V.text(input.name ?? '', 120, true);
    }
    if (input.contractVersion !== undefined) {
      patch.contract_version = validateContractVersion(input.contractVersion);
    }
    if (input.baseUrl !== undefined) {
      patch.base_url = validateBaseUrl(input.baseUrl, { mode: existing.mode });
    }

    const nextSecretSource = input.secretSource !== undefined
      ? validateSecretSource(input.secretSource)
      : existing.secret_source;
    patch.secret_source = nextSecretSource;

    if (nextSecretSource === 'env_ref') {
      const nextEnvName = input.secretEnvName !== undefined
        ? input.secretEnvName
        : existing.secret_env_name;
      patch.secret_env_name = labSecrets.validateEnvRefName(nextEnvName);
      patch.outbound_secret_enc = null;
      patch.webhook_secret_enc = null;
    } else {
      patch.secret_env_name = null;
      const providedOutbound = typeof input.outboundSecret === 'string' && input.outboundSecret.trim().length > 0;
      const providedWebhook = typeof input.webhookSecret === 'string' && input.webhookSecret.trim().length > 0;

      if (providedOutbound) {
        patch.outbound_secret_enc = labSecrets.encryptForConnection({
          connectionId: existing.id,
          mode: existing.mode,
          purpose: 'outbound',
          secret: input.outboundSecret,
        });
      } else if (existing.secret_source !== 'encrypted_db') {
        patch.outbound_secret_enc = null;
      }

      if (providedWebhook) {
        patch.webhook_secret_enc = labSecrets.encryptForConnection({
          connectionId: existing.id,
          mode: existing.mode,
          purpose: 'webhook',
          secret: input.webhookSecret,
        });
      } else if (existing.secret_source !== 'encrypted_db') {
        patch.webhook_secret_enc = null;
      }

      const candidate = { ...existing, ...patch };
      if (!candidate.outbound_secret_enc || !candidate.webhook_secret_enc) {
        throw new ValidationError('Both outbound and webhook secrets are required for encrypted database storage');
      }
    }

    if (input.status !== undefined) {
      if (!['active', 'disabled'].includes(input.status)) {
        throw new ValidationError('Connection status must be "active" or "disabled"');
      }
      if (input.status === 'active') {
        patch.status = 'active';
        patch.disabled_at = null;
      } else {
        patch.status = 'disabled';
        patch.disabled_at = existing.disabled_at || patch.updated_at;
      }
    }

    const nextCandidate = { ...existing, ...patch };
    if (nextCandidate.status === 'active') {
      assertCredentialsReady(nextCandidate);
    }

    // Clear stale capability/test results whenever endpoint or credentials change.
    const endpointChanged = patch.base_url !== undefined && patch.base_url !== existing.base_url;
    const secretSourceChanged = patch.secret_source !== existing.secret_source;
    const envRefChanged = patch.secret_env_name !== undefined && patch.secret_env_name !== existing.secret_env_name;
    const dbSecretsRotated = nextSecretSource === 'encrypted_db' && (
      (typeof input.outboundSecret === 'string' && input.outboundSecret.trim().length > 0) ||
      (typeof input.webhookSecret === 'string' && input.webhookSecret.trim().length > 0)
    );
    if (endpointChanged || secretSourceChanged || envRefChanged || dbSecretsRotated) {
      patch.capabilities_json = null;
      patch.last_tested_at = null;
      patch.last_test_status = null;
      patch.last_test_error = null;
      patch.last_conformance_version = null;
    }

    await tx('print_lab_connections').where({ id }).update(patch);
    const updated = await tx('print_lab_connections').where({ id }).first();
    return shapeConnection(updated);
  });
}

async function disableConnection(db, id) {
  V.uuid(id);
  return db.transaction(async (tx) => {
    const existing = await tx('print_lab_connections').where({ id }).forUpdate().first();
    if (!existing) throw new NotFoundError('Print lab connection', id);
    const now = nowIso();
    const patch = {
      status: 'disabled',
      disabled_at: existing.disabled_at || now,
      updated_at: now,
    };
    await tx('print_lab_connections').where({ id }).update(patch);
    const updated = await tx('print_lab_connections').where({ id }).first();
    return shapeConnection(updated);
  });
}

async function reactivateConnection(db, id) {
  V.uuid(id);
  return db.transaction(async (tx) => {
    const existing = await tx('print_lab_connections').where({ id }).forUpdate().first();
    if (!existing) throw new NotFoundError('Print lab connection', id);
    assertCredentialsReady(existing);
    const patch = {
      status: 'active',
      disabled_at: null,
      updated_at: nowIso(),
    };
    await tx('print_lab_connections').where({ id }).update(patch);
    const updated = await tx('print_lab_connections').where({ id }).first();
    return shapeConnection(updated);
  });
}

/**
 * Read-only connection test: calls GET /v1/capabilities ONLY, verifies
 * contractVersion and response.mode === connection.mode, and records status.
 * Never places orders or mutates remote lab state.
 */
async function testConnection(db, id, { transport, timeoutMs } = {}) {
  V.uuid(id);
  const row = await db('print_lab_connections').where({ id }).first();
  if (!row) throw new NotFoundError('Print lab connection', id);

  const testedAt = nowIso();
  const recordFailure = async (status, message) => {
    await db('print_lab_connections').where({ id }).update({
      last_tested_at: testedAt,
      last_test_status: status,
      last_test_error: safeExcerpt(message, 300),
      updated_at: testedAt,
    });
  };

  const secrets = labSecrets.resolveConnectionSecrets(row, { purpose: 'outbound' });
  if (secrets.unreadable) {
    const msg = 'Saved outbound secret could not be decrypted';
    await recordFailure('credentials_error', msg);
    throw new AppError(msg, 422, 'SECRET_UNREADABLE');
  }
  if (!secrets.outboundSecret) {
    const msg = row.secret_source === 'env_ref'
      ? `Missing environment variable: ${secrets.missingEnvVars.join(', ')}`
      : 'Outbound secret is not configured';
    await recordFailure('credentials_error', msg);
    throw new AppError(msg, 422, 'CREDENTIALS_MISSING');
  }

  let capabilities;
  try {
    const client = createConnectorClient({
      baseUrl: row.base_url,
      mode: row.mode,
      outboundSecret: secrets.outboundSecret,
      timeoutMs,
      ...(transport ? { transport } : {}),
    });
    capabilities = await client.getCapabilities();
  } catch (err) {
    const status = err.code === 'CONNECTOR_CONTRACT_MISMATCH' ? 'contract_mismatch' : 'failed';
    await recordFailure(status, err.message);
    throw err;
  }

  if (capabilities.contractVersion !== row.contract_version) {
    const msg = `Connector contract version mismatch: expected "${row.contract_version}" but got "${capabilities.contractVersion}"`;
    await recordFailure('contract_mismatch', msg);
    throw new AppError(msg, 422, 'CONNECTOR_CONTRACT_MISMATCH');
  }

  if (capabilities.mode !== row.mode) {
    const msg = `Connector mode mismatch: expected "${row.mode}" but connector reported "${capabilities.mode}"`;
    await recordFailure('mode_mismatch', msg);
    throw new AppError(msg, 422, 'CONNECTOR_MODE_MISMATCH');
  }

  const conformanceVersion = capabilities.connectorVersion || capabilities.contractVersion;
  await db('print_lab_connections').where({ id }).update({
    capabilities_json: JSON.stringify(capabilities),
    last_tested_at: testedAt,
    last_test_status: 'ok',
    last_test_error: null,
    last_conformance_version: safeExcerpt(conformanceVersion, 64),
    updated_at: testedAt,
  });

  const updated = await db('print_lab_connections').where({ id }).first();
  return {
    ok: true,
    capabilities,
    connection: shapeConnection(updated),
  };
}

async function buildProfileIndex(tx) {
  const [config, cat] = await Promise.all([P.settings(tx), P.catalogue(tx)]);
  const index = new Map();
  for (const entry of config.profiles || []) {
    const def = entry?.definition;
    if (!def?.id) continue;
    let versionHash = null;
    let label = def.labReference || def.supplierName || def.id.slice(0, 8);
    try {
      const compiled = defineProfile(cat, def);
      versionHash = compiled.version;
      const productName = compiled.selection?.product?.name;
      if (productName) {
        label = def.labReference ? `${productName} (${def.labReference})` : productName;
      }
    } catch {
      versionHash = null;
    }
    index.set(def.id, {
      id: def.id,
      revision: def.revision,
      versionHash,
      enabled: Boolean(def.enabled),
      label,
    });
  }
  return index;
}

function shapeMapping(row, profileIndex) {
  const current = profileIndex ? profileIndex.get(row.profile_id) : null;
  let isStale = false;
  let staleReason = null;
  if (profileIndex) {
    if (!current) {
      isStale = true;
      staleReason = 'profile_missing';
    } else if (current.revision !== row.profile_revision) {
      isStale = true;
      staleReason = 'revision_changed';
    } else if (current.versionHash && current.versionHash !== row.profile_version_hash) {
      isStale = true;
      staleReason = 'version_changed';
    }
  }
  return {
    id: row.id,
    connectionId: row.connection_id,
    profileId: row.profile_id,
    profileRevision: Number(row.profile_revision),
    profileVersionHash: row.profile_version_hash,
    externalProductCode: row.external_product_code,
    externalOptions: safeJsonParse(row.external_options_json, {}),
    shippingZoneKey: row.shipping_zone_key || null,
    shippingServiceCode: row.shipping_service_code,
    active: isTruthyFlag(row.active),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    isStale,
    staleReason,
    currentProfileRevision: current ? current.revision : null,
    currentProfileVersionHash: current ? current.versionHash : null,
    profileEnabled: current ? current.enabled : null,
    profileLabel: current ? current.label : null,
  };
}

async function listMappings(db, connectionId) {
  V.uuid(connectionId);
  const conn = await db('print_lab_connections').where({ id: connectionId }).first('id');
  if (!conn) throw new NotFoundError('Print lab connection', connectionId);
  const [rows, profileIndex] = await Promise.all([
    db('print_lab_profile_mappings')
      .where({ connection_id: connectionId })
      .orderBy([
        { column: 'profile_id', order: 'asc' },
        { column: 'profile_revision', order: 'desc' },
        { column: 'shipping_zone_key', order: 'asc' },
      ]),
    buildProfileIndex(db),
  ]);
  return rows.map((row) => shapeMapping(row, profileIndex));
}

async function upsertMapping(db, connectionId, input) {
  V.uuid(connectionId);
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new ValidationError('Invalid profile mapping payload');
  }
  const profileId = V.uuid(input.profileId);
  if (!Number.isSafeInteger(input.profileRevision) || input.profileRevision < 1) {
    throw new ValidationError('Profile revision must be a positive integer');
  }
  const externalProductCode = validateCode(input.externalProductCode, 'External product code');
  const shippingServiceCode = validateCode(input.shippingServiceCode, 'Shipping service code');
  const shippingZoneKey = validateZoneKey(input.shippingZoneKey);
  const externalOptions = contract.validateExternalOptions(input.externalOptions ?? {});
  const active = input.active === undefined ? true : Boolean(input.active);
  if (input.active !== undefined && typeof input.active !== 'boolean') {
    throw new ValidationError('Mapping active state must be a boolean');
  }

  return db.transaction(async (tx) => {
    const conn = await tx('print_lab_connections').where({ id: connectionId }).forUpdate().first();
    if (!conn) throw new NotFoundError('Print lab connection', connectionId);

    const profileIndex = await buildProfileIndex(tx);
    const current = profileIndex.get(profileId);
    let profileVersionHash = input.profileVersionHash;

    if (profileVersionHash !== undefined && profileVersionHash !== null && profileVersionHash !== '') {
      if (typeof profileVersionHash !== 'string' || !SHA256_RE.test(profileVersionHash)) {
        throw new ValidationError('Profile version hash must be a 64-character lowercase hex SHA-256');
      }
      if (current && current.revision === input.profileRevision && current.versionHash && current.versionHash !== profileVersionHash) {
        throw new ConflictError('Profile version hash does not match current profile revision; reload before mapping');
      }
    } else if (current && current.revision === input.profileRevision && current.versionHash) {
      profileVersionHash = current.versionHash;
    } else {
      throw new ValidationError('Profile version hash is required when mapping a non-current or uncompiled profile revision');
    }

    const matchQuery = tx('print_lab_profile_mappings').where({
      connection_id: connectionId,
      profile_id: profileId,
      profile_revision: input.profileRevision,
    });
    if (shippingZoneKey === null) matchQuery.whereNull('shipping_zone_key');
    else matchQuery.where({ shipping_zone_key: shippingZoneKey });
    const existing = await matchQuery.first();

    const now = nowIso();
    let rowId;
    if (existing) {
      rowId = existing.id;
      await tx('print_lab_profile_mappings').where({ id: existing.id }).update({
        profile_version_hash: profileVersionHash,
        external_product_code: externalProductCode,
        external_options_json: JSON.stringify(externalOptions),
        shipping_service_code: shippingServiceCode,
        active: formatBoolean(active),
        updated_at: now,
      });
    } else {
      rowId = crypto.randomUUID();
      await tx('print_lab_profile_mappings').insert({
        id: rowId,
        connection_id: connectionId,
        profile_id: profileId,
        profile_revision: input.profileRevision,
        profile_version_hash: profileVersionHash,
        external_product_code: externalProductCode,
        external_options_json: JSON.stringify(externalOptions),
        shipping_zone_key: shippingZoneKey,
        shipping_service_code: shippingServiceCode,
        active: formatBoolean(active),
        created_at: now,
        updated_at: now,
      });
    }

    const saved = await tx('print_lab_profile_mappings').where({ id: rowId }).first();
    return shapeMapping(saved, profileIndex);
  });
}

async function deleteMapping(db, connectionId, mappingId) {
  V.uuid(connectionId);
  V.uuid(mappingId);
  return db.transaction(async (tx) => {
    const conn = await tx('print_lab_connections').where({ id: connectionId }).first('id');
    if (!conn) throw new NotFoundError('Print lab connection', connectionId);
    const deleted = await tx('print_lab_profile_mappings')
      .where({ id: mappingId, connection_id: connectionId })
      .del();
    if (!deleted) throw new NotFoundError('Profile mapping', mappingId);
    return { deleted: true, id: mappingId };
  });
}

async function detectStaleMappings(db, connectionId = null) {
  const query = db('print_lab_profile_mappings').where({ active: formatBoolean(true) });
  if (connectionId !== null) {
    V.uuid(connectionId);
    query.where({ connection_id: connectionId });
  }
  const [rows, profileIndex] = await Promise.all([query, buildProfileIndex(db)]);
  return rows.map((row) => shapeMapping(row, profileIndex)).filter((m) => m.isStale);
}

module.exports = {
  shapeConnection,
  shapeMapping,
  listConnections,
  listConnectionOptions,
  getConnection,
  createConnection,
  updateConnection,
  disableConnection,
  reactivateConnection,
  testConnection,
  buildProfileIndex,
  listMappings,
  upsertMapping,
  deleteMapping,
  detectStaleMappings,
};
