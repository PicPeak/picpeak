'use strict';

const crypto = require('crypto');
const path = require('path');
const { digestCapabilityToken } = require('../../utils/capabilityToken');
const { getApiBaseUrl } = require('../../utils/frontendUrl');
const { AppError, ConflictError, NotFoundError, ValidationError } = require('../../utils/errors');
const { verifiedStream, verify, withFileWork } = require('./files');
const contract = require('./connectorContract');
const labSecrets = require('./labSecrets');

const DEFAULT_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours
const MAX_TTL_MS = 72 * 60 * 60 * 1000; // 72 hours
const MAX_CONCURRENT_CONNECTOR_DOWNLOADS = 4;
const TOKEN_RE = /^[A-Za-z0-9_-]{32,128}$/;
const CLOSED_SUBMISSION_STATUSES = Object.freeze(['rejected', 'cancelled', 'resolved', 'dispatched']);

const EXT_TO_MIME = Object.freeze({
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.tif': 'image/tiff',
  '.tiff': 'image/tiff',
});

const FORMAT_TO_MIME = Object.freeze({
  jpeg: 'image/jpeg',
  png: 'image/png',
  tiff: 'image/tiff',
});

const nowIso = () => new Date().toISOString();

function toMs(value) {
  if (value === null || value === undefined || value === '') return NaN;
  return value instanceof Date ? value.getTime() : Date.parse(value);
}

let activeConnectorDownloads = 0;

/**
 * Independent concurrency semaphore for print lab connector artwork downloads,
 * isolated from the admin browser download cap in files.js.
 */
async function withConnectorDownloadSlot(run) {
  if (activeConnectorDownloads >= MAX_CONCURRENT_CONNECTOR_DOWNLOADS) {
    throw new AppError('Connector artwork download capacity reached; retry shortly', 503, 'ARTWORK_BUSY');
  }
  activeConnectorDownloads += 1;
  try {
    return await run();
  } finally {
    activeConnectorDownloads -= 1;
  }
}

function getActiveConnectorDownloads() {
  return activeConnectorDownloads;
}

function generateToken() {
  // 256-bit cryptographically random capability token
  return crypto.randomBytes(32).toString('base64url');
}

function clampTtlMs(ttlMs) {
  if (ttlMs === undefined || ttlMs === null) return DEFAULT_TTL_MS;
  const num = Number(ttlMs);
  if (!Number.isFinite(num) || num <= 0) {
    throw new ValidationError('Artwork grant TTL must be a positive number of milliseconds');
  }
  return Math.min(Math.round(num), MAX_TTL_MS);
}

function mimeTypeForAsset(asset, expectedFormat = null) {
  const ext = path.extname(String(asset?.storage_key || '')).toLowerCase();
  const mime = EXT_TO_MIME[ext];
  if (!mime) {
    throw new ConflictError('Unsupported production artwork file type');
  }
  if (expectedFormat) {
    const expectedMime = FORMAT_TO_MIME[expectedFormat];
    if (!expectedMime || expectedMime !== mime) {
      throw new ConflictError('Production artwork file type does not match profile output format');
    }
  }
  return mime;
}

function buildArtworkUrl(baseApiUrl, token) {
  if (typeof baseApiUrl !== 'string' || !baseApiUrl.trim()) {
    throw new AppError('Public API URL is not configured for artwork delivery', 503, 'ARTWORK_URL_UNAVAILABLE');
  }
  return `${baseApiUrl.trim().replace(/\/+$/, '')}/print-sales/artwork/${token}`;
}

function connectionRequiresSignedFetch(connectionRow) {
  if (!connectionRow?.capabilities_json) return false;
  try {
    const parsed = typeof connectionRow.capabilities_json === 'string'
      ? JSON.parse(connectionRow.capabilities_json)
      : connectionRow.capabilities_json;
    return parsed?.capabilities?.requireSignedArtworkFetch === true;
  } catch {
    // Fail closed when capabilities metadata is non-empty but unparseable.
    return true;
  }
}

async function resolveBaseApiUrl(explicitBaseApiUrl, req = null) {
  if (typeof explicitBaseApiUrl === 'string' && explicitBaseApiUrl.trim()) {
    return explicitBaseApiUrl.trim().replace(/\/+$/, '');
  }
  const resolved = await getApiBaseUrl(req);
  if (!resolved || !/^https?:\/\//i.test(resolved)) {
    throw new AppError('Configure API_URL or site URL before issuing artwork links', 503, 'ARTWORK_URL_UNAVAILABLE');
  }
  return resolved.replace(/\/+$/, '');
}

/**
 * Inserts expiring capability grants for a submission inside an existing DB
 * transaction. Only SHA-256 token digests are persisted; plaintext tokens and
 * URLs are returned solely in memory for the immediate outbound call.
 */
async function issueGrantsInTx(tx, {
  orderId,
  submissionId,
  connectionId,
  artworkVersion,
  items,
  ttlMs,
  baseApiUrl,
}) {
  if (!Array.isArray(items) || items.length === 0) {
    throw new ValidationError('At least one artwork item is required to issue grants');
  }
  const boundedTtl = clampTtlMs(ttlMs);
  const createdAtMs = Date.now();
  const createdAt = new Date(createdAtMs).toISOString();
  const expiresAt = new Date(createdAtMs + boundedTtl).toISOString();
  const apiBase = String(baseApiUrl || '').trim().replace(/\/+$/, '');
  if (!apiBase) {
    throw new AppError('Public API URL is not configured for artwork delivery', 503, 'ARTWORK_URL_UNAVAILABLE');
  }

  const rows = [];
  const issued = [];
  for (const item of items) {
    const asset = item.asset;
    if (!asset || asset.kind !== 'artwork' || asset.order_id !== orderId) {
      throw new ConflictError('Artwork grants can only reference production artwork assets');
    }
    const token = generateToken();
    const tokenDigest = digestCapabilityToken(token);
    const id = crypto.randomUUID();
    const mimeType = item.mimeType || mimeTypeForAsset(asset);
    const size = Number(asset.size);
    if (!Number.isSafeInteger(size) || size < 1) {
      throw new ConflictError('Invalid production artwork file size');
    }

    rows.push({
      id,
      token_digest: tokenDigest,
      order_id: orderId,
      submission_id: submissionId,
      asset_id: asset.id,
      connection_id: connectionId,
      order_item_index: item.orderItemIndex,
      quantity: item.quantity,
      artwork_version: artworkVersion,
      sha256: asset.sha256,
      size,
      mime_type: mimeType,
      expires_at: expiresAt,
      revoked_at: null,
      download_count: 0,
      last_downloaded_at: null,
      created_at: createdAt,
    });

    issued.push({
      grantId: id,
      orderItemIndex: item.orderItemIndex,
      quantity: item.quantity,
      token,
      url: buildArtworkUrl(apiBase, token),
      expiresAt,
      sha256: asset.sha256,
      sizeBytes: size,
      mimeType,
    });
  }

  await tx('print_lab_artwork_grants').insert(rows);
  return { expiresAt, grants: issued };
}

/**
 * Canonical payload signed by the lab/connector when fetching scoped artwork.
 * Bound to HTTP method and exact path (including capability token) using the
 * lab->PicPeak webhook secret, preventing replay of outbound GET signatures.
 */
function artworkFetchSigningPayload(method, requestPath) {
  const normalizedMethod = String(method || 'GET').toUpperCase();
  const normalizedPath = String(requestPath || '').split('?')[0];
  return `${normalizedMethod} ${normalizedPath}`;
}

/**
 * Resolves and authorizes an incoming public artwork capability request.
 * Never exposes gallery originals, source files, studio sheets, or ZIP packs.
 */
async function resolveGrant(db, rawToken, { signatureHeader, method = 'GET', path = null } = {}) {
  if (typeof rawToken !== 'string' || !TOKEN_RE.test(rawToken)) {
    throw new NotFoundError('Artwork');
  }
  const digest = digestCapabilityToken(rawToken);
  const grant = await db('print_lab_artwork_grants').where({ token_digest: digest }).first();
  if (!grant) {
    throw new NotFoundError('Artwork');
  }
  if (grant.revoked_at) {
    throw new AppError('Artwork link has been revoked', 410, 'ARTWORK_GRANT_REVOKED');
  }
  const expiresMs = toMs(grant.expires_at);
  if (!Number.isFinite(expiresMs) || expiresMs <= Date.now()) {
    throw new AppError('Artwork link has expired', 410, 'ARTWORK_GRANT_EXPIRED');
  }

  const order = await db('print_sales_orders').where({ id: grant.order_id }).first();
  if (!order || order.purged_at || order.render_status !== 'ready' || order.artwork_version !== grant.artwork_version) {
    throw new NotFoundError('Artwork');
  }

  const asset = await db('print_sales_assets').where({ id: grant.asset_id }).first();
  if (
    !asset ||
    asset.order_id !== grant.order_id ||
    asset.kind !== 'artwork' ||
    asset.sha256 !== grant.sha256 ||
    Number(asset.size) !== Number(grant.size)
  ) {
    throw new NotFoundError('Artwork');
  }

  const connection = await db('print_lab_connections').where({ id: grant.connection_id }).first();
  if (!connection) {
    throw new NotFoundError('Artwork');
  }
  if (connection.status === 'disabled') {
    throw new AppError('Print lab connection is disabled; artwork link is no longer active', 410, 'ARTWORK_GRANT_REVOKED');
  }

  const submission = await db('print_lab_submissions').where({ id: grant.submission_id }).first();
  if (!submission || CLOSED_SUBMISSION_STATUSES.includes(submission.status)) {
    throw new AppError('Artwork link is closed for this submission', 410, 'ARTWORK_GRANT_REVOKED');
  }

  if (connectionRequiresSignedFetch(connection)) {
    const resolved = labSecrets.resolveConnectionSecrets(connection, { purpose: 'webhook' });
    if (resolved.unreadable || !resolved.webhookSecret) {
      throw new AppError('Connector authentication is temporarily unavailable', 503, 'ARTWORK_AUTH_UNAVAILABLE');
    }
    const signingPath = path || `/api/print-sales/artwork/${rawToken}`;
    const verified = contract.verifyConnectorSignature({
      rawBody: artworkFetchSigningPayload(method, signingPath),
      signatureHeader,
      secret: resolved.webhookSecret,
    });
    if (!verified.valid) {
      throw new AppError('Valid connector signature is required to fetch artwork', 401, 'ARTWORK_SIGNATURE_INVALID');
    }
  }

  return { grant, order, asset, connection };
}

async function recordDownload(db, grantId) {
  await db('print_lab_artwork_grants')
    .where({ id: grantId })
    .increment('download_count', 1)
    .update({ last_downloaded_at: nowIso() });
}

function openVerifiedStream(storage, asset, { signal } = {}) {
  return verifiedStream(storage, asset, { signal });
}

async function revokeForSubmission(tx, submissionId, at = nowIso()) {
  await tx('print_lab_artwork_grants')
    .where({ submission_id: submissionId })
    .whereNull('revoked_at')
    .update({ revoked_at: at });
}

/**
 * Re-issues fresh expiring artwork URLs for delayed lab downloads strictly
 * bound to the submission's frozen artwork_version and sha256 values.
 * Never regenerates artwork or modifies the parent order.
 */
async function reissueForSubmission(db, storage, submissionId, admin, { ttlMs, baseApiUrl, req, revokePrevious = true } = {}) {
  const uuidRe = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
  if (typeof submissionId !== 'string' || !uuidRe.test(submissionId)) {
    throw new ValidationError('Invalid submission identifier');
  }

  const submission = await db('print_lab_submissions').where({ id: submissionId }).first();
  if (!submission) {
    throw new NotFoundError('Print lab submission', submissionId);
  }
  const order = await db('print_sales_orders').where({ id: submission.order_id }).first();
  if (!order || (admin.roleName !== 'super_admin' && Number(order.created_by_admin_id) !== Number(admin.id))) {
    throw new NotFoundError('Print lab submission', submissionId);
  }
  if (CLOSED_SUBMISSION_STATUSES.includes(submission.status)) {
    throw new ConflictError('Artwork links cannot be reissued for a closed submission');
  }
  if (order.purged_at || order.render_status !== 'ready' || order.artwork_version !== submission.artwork_version) {
    throw new ConflictError('Frozen production artwork is no longer available for this submission');
  }

  const existingGrants = await db('print_lab_artwork_grants')
    .where({ submission_id: submissionId })
    .orderBy('created_at', 'desc')
    .orderBy('order_item_index', 'asc');
  if (!existingGrants.length) {
    throw new ConflictError('No frozen artwork grants exist for this submission');
  }

  // Pick the most recent grant record per order_item_index to preserve frozen identity.
  const latestByIndex = new Map();
  for (const g of existingGrants) {
    if (!latestByIndex.has(g.order_item_index)) {
      latestByIndex.set(g.order_item_index, g);
    }
  }
  const frozenGrants = [...latestByIndex.values()].sort((a, b) => a.order_item_index - b.order_item_index);

  const items = [];
  const verifiedAssetIds = new Set();
  for (const g of frozenGrants) {
    const asset = await db('print_sales_assets').where({ id: g.asset_id }).first();
    if (
      !asset ||
      asset.order_id !== order.id ||
      asset.kind !== 'artwork' ||
      asset.sha256 !== g.sha256 ||
      Number(asset.size) !== Number(g.size) ||
      g.artwork_version !== submission.artwork_version
    ) {
      throw new ConflictError('Frozen production artwork identity changed; reissue refused');
    }
    items.push({
      orderItemIndex: g.order_item_index,
      quantity: g.quantity,
      asset,
      mimeType: g.mime_type,
    });
  }

  await withFileWork(async () => {
    for (const item of items) {
      if (verifiedAssetIds.has(item.asset.id)) continue;
      await verify(storage, item.asset);
      verifiedAssetIds.add(item.asset.id);
    }
  });

  const apiBase = await resolveBaseApiUrl(baseApiUrl, req);

  const result = await db.transaction(async (tx) => {
    const currentSub = await tx('print_lab_submissions').where({ id: submissionId }).forUpdate().first();
    const currentOrder = await tx('print_sales_orders').where({ id: order.id }).forUpdate().first();
    if (
      !currentSub ||
      CLOSED_SUBMISSION_STATUSES.includes(currentSub.status) ||
      !currentOrder ||
      currentOrder.purged_at ||
      currentOrder.render_status !== 'ready' ||
      currentOrder.artwork_version !== currentSub.artwork_version
    ) {
      throw new ConflictError('Submission or order changed; reload before reissuing artwork links');
    }

    if (revokePrevious) {
      await revokeForSubmission(tx, submissionId);
    }
    const issued = await issueGrantsInTx(tx, {
      orderId: order.id,
      submissionId,
      connectionId: currentSub.connection_id,
      artworkVersion: currentSub.artwork_version,
      items,
      ttlMs,
      baseApiUrl: apiBase,
    });

    await require('../../database/db').logActivity(
      'print_lab_artwork_reissued',
      { submissionId, orderId: order.id, artworkVersion: currentSub.artwork_version, count: issued.grants.length },
      currentOrder.event_id,
      { type: 'admin', id: admin.id },
      tx
    );

    return {
      submissionId,
      orderId: order.id,
      artworkVersion: currentSub.artwork_version,
      expiresAt: issued.expiresAt,
      grants: issued.grants.map((g) => ({
        grantId: g.grantId,
        orderItemIndex: g.orderItemIndex,
        quantity: g.quantity,
        url: g.url,
        expiresAt: g.expiresAt,
        sha256: g.sha256,
        sizeBytes: g.sizeBytes,
        mimeType: g.mimeType,
      })),
    };
  });

  return result;
}

/**
 * Deletes expired grants belonging to terminal/closed submissions and older
 * revoked superseded grants. Active submissions retain at least their latest
 * frozen grant row so reissueForSubmission() always has the exact sha256/asset binding.
 */
async function cleanupExpired(db, { retentionMs = 7 * 24 * 60 * 60 * 1000 } = {}) {
  const cutoff = new Date(Date.now() - retentionMs).toISOString();
  let deleted = 0;
  deleted += await db('print_lab_artwork_grants')
    .whereIn(
      'submission_id',
      db('print_lab_submissions').select('id').whereIn('status', CLOSED_SUBMISSION_STATUSES)
    )
    .where('expires_at', '<=', cutoff)
    .del();
  deleted += await db('print_lab_artwork_grants')
    .whereNotNull('revoked_at')
    .where('revoked_at', '<=', cutoff)
    .where('expires_at', '<=', cutoff)
    .del();
  return deleted;
}

module.exports = {
  DEFAULT_TTL_MS,
  MAX_TTL_MS,
  MAX_CONCURRENT_CONNECTOR_DOWNLOADS,
  CLOSED_SUBMISSION_STATUSES,
  artworkFetchSigningPayload,
  withConnectorDownloadSlot,
  getActiveConnectorDownloads,
  generateToken,
  clampTtlMs,
  mimeTypeForAsset,
  buildArtworkUrl,
  connectionRequiresSignedFetch,
  resolveBaseApiUrl,
  issueGrantsInTx,
  resolveGrant,
  recordDownload,
  openVerifiedStream,
  revokeForSubmission,
  reissueForSubmission,
  cleanupExpired,
};
