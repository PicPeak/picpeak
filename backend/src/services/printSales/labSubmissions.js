'use strict';

const crypto = require('crypto');
const path = require('path');
const StreamZip = require('node-stream-zip');
const V = require('../albumProducts/validation');
const { parse } = require('./profiles');
const { verify, withFileWork, withVerifiedFile, damaged } = require('./files');
const contract = require('./connectorContract');
const labSecrets = require('./labSecrets');
const { createConnectorClient, safeExcerpt } = require('./connectorClient');
const artworkGrants = require('./artworkGrants');
const labEvents = require('./labEvents');
const { createService: createFulfilmentService } = require('./fulfilment');
const { isTruthyFlag } = require('../../utils/lineItemTotals');
const { formatBoolean } = require('../../utils/dbCompat');
const { isUniqueViolation } = require('../../utils/dbErrors');
const { AppError, ConflictError, NotFoundError, ValidationError } = require('../../utils/errors');
const logger = require('../../utils/logger');

const SHA256_RE = /^[a-f0-9]{64}$/;
const CURRENCY_RE = /^[A-Z]{3}$/;

// Statuses that block manual fulfilment and prevent starting a new API release.
// Re-submission is allowed only after rejected, confirmed cancelled, or resolved.
const BLOCKING_SUBMISSION_STATUSES = Object.freeze([
  'submitting',
  'queued',
  'accepted',
  'uncertain',
  'partially_dispatched',
  'dispatched',
  'cancel_requested',
  'cancel_refused',
]);

// Non-terminal statuses that hold asset cleanup and GDPR customer erasure.
const NON_TERMINAL_SUBMISSION_STATUSES = Object.freeze([
  'submitting',
  'queued',
  'accepted',
  'uncertain',
  'partially_dispatched',
  'cancel_requested',
  'cancel_refused',
]);

// Stuck statuses where a super-admin may manually mark the submission resolved
// after confirming with the lab that nothing will ship. Excludes in-flight
// submitting/queued/accepted/partially_dispatched/cancel_requested rows.
const RESOLVABLE_SUBMISSION_STATUSES = Object.freeze([
  'uncertain',
  'cancel_refused',
]);

const RECONCILABLE_STATUSES = Object.freeze(['submitting', 'queued', 'uncertain', 'cancel_requested']);
const TERMINAL_SUBMISSION_STATUSES = Object.freeze(['rejected', 'cancelled', 'resolved']);

const MAX_RECONCILE_ATTEMPTS = 8;
const BACKOFF_BASE_MS = 30_000;
const BACKOFF_MAX_MS = 60 * 60 * 1000;
const RECONCILE_LEASE_MS = 2 * 60 * 1000;

const nowIso = () => new Date().toISOString();
const log = (...args) => require('../../database/db').logActivity(...args);

function toMs(value) {
  if (value === null || value === undefined || value === '') return NaN;
  return value instanceof Date ? value.getTime() : Date.parse(value);
}

function toIsoOrNull(value) {
  if (value === null || value === undefined || value === '') return null;
  const ms = toMs(value);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : String(value);
}

function safeJsonParse(raw, fallback = null) {
  if (raw === null || raw === undefined || raw === '') return fallback;
  if (typeof raw !== 'string') return raw;
  try {
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

function computeBackoffMs(attempt) {
  return Math.min(BACKOFF_MAX_MS, BACKOFF_BASE_MS * Math.pow(2, Math.max(0, Number(attempt) - 1)));
}

function shapeQuote(row) {
  if (!row) return null;
  return {
    id: row.id,
    orderId: row.order_id,
    connectionId: row.connection_id,
    mode: row.mode,
    snapshotHash: row.snapshot_hash,
    artworkVersion: row.artwork_version,
    mappingHash: row.mapping_hash,
    recipientHash: row.recipient_hash,
    providerQuoteId: row.provider_quote_id,
    currency: row.currency,
    itemsTotalMinor: Number(row.items_total_minor),
    shippingMinor: Number(row.shipping_minor),
    taxMinor: Number(row.tax_minor),
    totalMinor: Number(row.total_minor),
    isEstimate: isTruthyFlag(row.is_estimate),
    warnings: safeJsonParse(row.warnings_json, []),
    expiresAt: toIsoOrNull(row.expires_at),
    createdByAdminId: row.created_by_admin_id ?? null,
    createdAt: toIsoOrNull(row.created_at),
  };
}

function shapeSubmission(row, extra = null) {
  if (!row) return null;
  const dispatchCoverage = extra?.dispatchCoverage || null;
  const needsAttention =
    row.status === 'uncertain' ||
    (row.status === 'submitting' && !row.claim) ||
    row.status === 'cancel_refused' ||
    Number(row.reconcile_attempts) >= MAX_RECONCILE_ATTEMPTS ||
    Boolean(dispatchCoverage?.needsAttention);
  return {
    id: row.id,
    orderId: row.order_id,
    connectionId: row.connection_id,
    ...(extra?.connectionName !== undefined ? { connectionName: extra.connectionName } : {}),
    ...(extra?.connectionStatus !== undefined ? { connectionStatus: extra.connectionStatus } : {}),
    ...(extra?.canCancel !== undefined ? { canCancel: Boolean(extra.canCancel) } : {}),
    mode: row.mode,
    status: row.status,
    snapshotHash: row.snapshot_hash,
    artworkVersion: row.artwork_version,
    reviewedVersion: row.reviewed_version,
    mappingHash: row.mapping_hash,
    mappings: safeJsonParse(row.mapping_snapshot_json, []),
    quoteId: row.quote_id || null,
    quoteCurrency: row.quote_currency,
    quoteTotalMinor: Number(row.quote_total_minor),
    recipientHash: row.recipient_hash,
    requestPayloadHash: row.request_payload_hash,
    providerSubmissionRef: row.provider_submission_ref || null,
    lastError: row.last_error || null,
    reconcileAttempts: Number(row.reconcile_attempts || 0),
    nextReconcileAt: toIsoOrNull(row.next_reconcile_at),
    needsAttention,
    submittedByAdminId: row.submitted_by_admin_id ?? null,
    createdAt: toIsoOrNull(row.created_at),
    submittedAt: toIsoOrNull(row.submitted_at),
    acceptedAt: toIsoOrNull(row.accepted_at),
    closedAt: toIsoOrNull(row.closed_at),
    ...(extra?.externalOrders !== undefined ? { externalOrders: extra.externalOrders } : {}),
    ...(extra?.shipments !== undefined ? { shipments: extra.shipments } : {}),
    ...(dispatchCoverage ? { dispatchCoverage } : {}),
  };
}

function buildRecipient(contact) {
  if (!contact || typeof contact !== 'object' || !contact.delivery) {
    throw new ConflictError('Confirmed delivery details are unavailable');
  }
  const d = contact.delivery;
  const recipient = {
    name: d.name,
    line1: d.line1,
    city: d.city,
    postalCode: d.postalCode,
    country: d.country,
  };
  if (d.line2) recipient.line2 = d.line2;
  if (d.region) recipient.region = d.region;
  if (contact.buyerEmail) recipient.email = contact.buyerEmail;
  return contract.validateRecipient(recipient);
}

function assertSnapshotIntegrity(order) {
  const snapshot = parse(order.snapshot);
  const contact = parse(order.contact);
  if (!snapshot || V.hash(order.snapshot) !== order.snapshot_hash) {
    throw new ConflictError('Frozen order snapshot integrity check failed');
  }
  if (!contact || V.hash(contact) !== snapshot.contactHash) {
    throw new ConflictError('Confirmed delivery details are unavailable');
  }
  return { snapshot, contact };
}

function assertCapabilitiesCompatibility(connection, snapshot, { requireQuote = false } = {}) {
  const parsed = safeJsonParse(connection.capabilities_json, null);
  const caps = parsed?.capabilities;
  if (!caps) return;
  if (requireQuote && caps.quote === false) {
    throw new ConflictError('This print lab connection does not support supplier quotes');
  }
  for (let i = 0; i < snapshot.items.length; i += 1) {
    const output = snapshot.items[i]?.profile?.manufacturing?.output;
    if (!output) continue;
    if (Array.isArray(caps.formats) && !caps.formats.includes(output.format)) {
      throw new ConflictError(`Item ${i + 1} format "${output.format}" is not supported by this print lab connection`);
    }
    if (Array.isArray(caps.colourSpaces) && !caps.colourSpaces.includes(output.colourSpace)) {
      throw new ConflictError(
        `Item ${i + 1} colour space "${output.colourSpace}" is not supported by this print lab connection`
      );
    }
  }
}

function pickMappingForZone(candidates, zoneId) {
  if (!candidates.length) return null;
  if (zoneId) {
    const exact = candidates.find((m) => m.shipping_zone_key === zoneId);
    if (exact) return exact;
  }
  return candidates.find((m) => m.shipping_zone_key === null || m.shipping_zone_key === undefined) || null;
}

/**
 * Resolves exact (profile.id, profile.revision, profile.version) mappings for
 * every item in snapshot.items. Enforces the single-lab constraint: rejects
 * with 409 if any item is unmapped on connectionId, maps to a different
 * connection, or resolves to conflicting shipping service codes.
 */
async function resolveSingleLabMappings(tx, { connectionId, snapshot, lockConnection = false }) {
  V.uuid(connectionId);
  const connQuery = tx('print_lab_connections').where({ id: connectionId });
  if (lockConnection) connQuery.forUpdate();
  const connection = await connQuery.first();
  if (!connection) {
    throw new NotFoundError('Print lab connection', connectionId);
  }
  if (connection.status !== 'active') {
    throw new ConflictError('Print lab connection is disabled; new quotes and releases are blocked');
  }
  if (connection.contract_version !== contract.CONTRACT_VERSION) {
    throw new ConflictError(`Unsupported connector contract version "${connection.contract_version}"`);
  }

  const zoneId = snapshot.shipping?.zoneId || null;
  const mappingSnapshot = [];
  let shippingServiceCode = null;

  for (let idx = 0; idx < snapshot.items.length; idx += 1) {
    const item = snapshot.items[idx];
    const profile = item?.profile;
    if (!profile?.id || !Number.isSafeInteger(profile.revision) || !profile.version) {
      throw new ConflictError(
        `Item ${idx + 1} uses a legacy profile snapshot without a revision and cannot be released via API`
      );
    }

    const candidates = await tx('print_lab_profile_mappings').where({
      profile_id: profile.id,
      profile_revision: profile.revision,
      profile_version_hash: profile.version,
      active: formatBoolean(true),
    });

    const onRequestedConn = candidates.filter((m) => m.connection_id === connectionId);
    const match = pickMappingForZone(onRequestedConn, zoneId);

    if (!match) {
      const otherConnMapping = candidates.find(
        (m) => m.connection_id !== connectionId && pickMappingForZone([m], zoneId)
      );
      if (otherConnMapping) {
        throw new ConflictError(
          `Item ${idx + 1} is mapped to a different print lab connection; mixed-lab orders are not supported`
        );
      }
      throw new ConflictError(
        `Item ${idx + 1} has no active print lab mapping for exact profile revision ${profile.revision}`
      );
    }

    if (shippingServiceCode === null) {
      shippingServiceCode = match.shipping_service_code;
    } else if (shippingServiceCode !== match.shipping_service_code) {
      throw new ConflictError(
        `Order items resolve to conflicting shipping service codes ("${shippingServiceCode}" vs "${match.shipping_service_code}")`
      );
    }

    mappingSnapshot.push({
      orderItemIndex: idx,
      quantity: item.quantity,
      profileId: profile.id,
      profileRevision: profile.revision,
      profileVersionHash: profile.version,
      mappingId: match.id,
      shippingZoneKey: match.shipping_zone_key || null,
      shippingServiceCode: match.shipping_service_code,
      externalProductCode: match.external_product_code,
      externalOptions: safeJsonParse(match.external_options_json, {}),
    });
  }

  const mappingHash = V.hash({
    connectionId,
    shippingServiceCode,
    items: mappingSnapshot,
  });

  return {
    connection,
    shippingServiceCode,
    mappingSnapshot,
    mappingHash,
  };
}

function resolveClientSecrets(connection) {
  const secrets = labSecrets.resolveConnectionSecrets(connection, { purpose: 'outbound' });
  if (secrets.unreadable) {
    throw new AppError('Saved print lab outbound secret could not be decrypted', 422, 'SECRET_UNREADABLE');
  }
  if (!secrets.outboundSecret) {
    const msg = connection.secret_source === 'env_ref'
      ? `Missing environment variable: ${secrets.missingEnvVars.join(', ')}`
      : 'Outbound secret is not configured';
    throw new AppError(msg, 422, 'CREDENTIALS_MISSING');
  }
  return secrets.outboundSecret;
}

const mapConnectorPollStatus = labEvents.mapConnectorPollStatus;
const isStatusRegression = labEvents.isSubmissionStatusRegression;

function classifySubmissionError(err, expectedMode, expectedSubmissionId) {
  const status = err?.connectorStatus;
  const body = err?.connectorBody;
  if (Number.isInteger(status) && status >= 400 && status < 500 && status !== 408 && status !== 429 && body) {
    try {
      const rejected = contract.validateSubmissionResponse(body);
      if (rejected.status === 'rejected' && rejected.mode === expectedMode && rejected.submissionId === expectedSubmissionId) {
        return {
          outcome: 'rejected',
          message: safeExcerpt(`${rejected.rejectionCode}: ${rejected.rejectionMessage}`, 500),
        };
      }
    } catch {
      // Not a SubmissionResponse; check ErrorResponse envelope below.
    }
    if (status === 400 || status === 422) {
      try {
        const errEnv = contract.validateErrorResponse(body);
        if (errEnv.mode === expectedMode) {
          return {
            outcome: 'rejected',
            message: safeExcerpt(`${errEnv.code}: ${errEnv.message}`, 500),
          };
        }
      } catch {
        // Fall through to uncertain: unverified error shape must never allow blind re-submission.
      }
    }
  }
  return {
    outcome: 'uncertain',
    message: safeExcerpt(err?.message || 'Submission outcome is uncertain; reconcile before retrying', 500),
  };
}

async function readPackManifestItems(storage, packAsset) {
  return withVerifiedFile(storage, packAsset, async (stream) => {
    let zip;
    try {
      zip = new StreamZip.async({ file: stream.path });
      const data = await zip.entryData('manifest.json');
      const manifest = JSON.parse(data.toString('utf8'));
      if (!Array.isArray(manifest?.items)) {
        throw damaged('Production pack manifest is invalid');
      }
      return manifest.items;
    } catch (err) {
      if (err.code === 'PRINT_FILES_DAMAGED') throw err;
      throw damaged('Production pack manifest could not be read');
    } finally {
      if (zip) await zip.close().catch(() => {});
    }
  });
}

async function resolveItemArtworkAssets(db, storage, order, snapshot) {
  if (order.render_status !== 'ready' || !order.artwork_version || order.purged_at) {
    throw new ConflictError('Production files are not ready');
  }
  const assets = await db('print_sales_assets')
    .where({ order_id: order.id, claim: order.claim })
    .orderBy('id');
  const artworkAssets = assets.filter((a) => a.kind === 'artwork');
  const packAsset = assets.find((a) => a.kind === 'pack');
  const sheetAsset = assets.find((a) => a.kind === 'sheet');
  if (
    artworkAssets.length !== snapshot.items.length ||
    !packAsset ||
    !sheetAsset ||
    assets.some((a) => a.kind === 'staging') ||
    V.hash(assets.map((a) => ({ id: a.id, sha256: a.sha256, size: a.size }))) !== order.artwork_version
  ) {
    throw damaged('Production file identity changed');
  }

  let orderedAssets;
  if (snapshot.items.length === 1) {
    orderedAssets = [artworkAssets[0]];
  } else {
    const manifestItems = await readPackManifestItems(storage, packAsset);
    if (manifestItems.length !== snapshot.items.length) {
      throw damaged('Production pack manifest item count mismatch');
    }
    const unused = new Set(artworkAssets.map((a) => a.id));
    orderedAssets = manifestItems.map((mItem) => {
      const ext = path.extname(String(mItem?.file || '')).toLowerCase();
      const matched = artworkAssets.find(
        (a) =>
          unused.has(a.id) &&
          a.sha256 === mItem?.sha256 &&
          (!ext || path.extname(String(a.storage_key || '')).toLowerCase() === ext)
      );
      if (!matched) {
        throw damaged('Could not match production pack manifest item to artwork asset');
      }
      unused.delete(matched.id);
      return matched;
    });
  }

  const verifiedIds = new Set();
  await withFileWork(async () => {
    for (const asset of orderedAssets) {
      if (verifiedIds.has(asset.id)) continue;
      await verify(storage, asset);
      verifiedIds.add(asset.id);
    }
  });

  return snapshot.items.map((item, idx) => {
    const asset = orderedAssets[idx];
    const mimeType = artworkGrants.mimeTypeForAsset(asset, item.profile?.manufacturing?.output?.format);
    return {
      orderItemIndex: idx,
      quantity: item.quantity,
      asset,
      mimeType,
      item,
    };
  });
}

function createService({ db, storage, transport, timeoutMs } = {}) {
  const fulfilment = createFulfilmentService({ db, storage });

  function makeClient(connection, outboundSecret) {
    return createConnectorClient({
      baseUrl: connection.base_url,
      mode: connection.mode,
      outboundSecret,
      ...(timeoutMs ? { timeoutMs } : {}),
      ...(transport ? { transport } : {}),
    });
  }

  /**
   * Lists audit quotes and submissions for an order (strictly read-only).
   */
  async function listForOrder(orderId, admin) {
    const order = await fulfilment.order(orderId, admin);
    const [quotes, submissions] = await Promise.all([
      db('print_lab_quotes').where({ order_id: orderId }).orderBy('created_at', 'desc'),
      db('print_lab_submissions').where({ order_id: orderId }).orderBy('created_at', 'desc'),
    ]);
    const trackingBySub = await labEvents.loadTrackingForSubmissions(db, submissions.map((s) => s.id));
    const connIds = [...new Set(submissions.map((s) => s.connection_id))];
    const conns = connIds.length
      ? await db('print_lab_connections').whereIn('id', connIds).select('id', 'name', 'status', 'capabilities_json')
      : [];
    const connById = new Map(conns.map((c) => [c.id, c]));
    const snapshot = parse(order.snapshot);
    return {
      quotes: quotes.map(shapeQuote),
      submissions: submissions.map((s) => {
        const tracking = trackingBySub.get(s.id);
        const conn = connById.get(s.connection_id);
        const caps = safeJsonParse(conn?.capabilities_json, null);
        const dispatchCoverage = tracking
          ? labEvents.computeDispatchCoverage(
            snapshot,
            tracking.rawAllocations,
            tracking.rawShipments,
            tracking.rawExternalOrders
          )
          : null;
        return shapeSubmission(s, {
          connectionName: conn?.name || null,
          connectionStatus: conn?.status || null,
          canCancel: Boolean(caps?.capabilities?.cancel),
          externalOrders: tracking?.externalOrders || [],
          shipments: tracking?.shipments || [],
          dispatchCoverage,
        });
      }),
    };
  }

  /**
   * Requests a non-binding supplier cost quote for a settled, reviewed order.
   * Reads invoices strictly through fulfilment.settled(); never writes billing or expense tables.
   */
  async function requestQuote(orderId, admin, { connectionId } = {}) {
    V.uuid(orderId);
    V.uuid(connectionId);

    const order = await fulfilment.order(orderId, admin);
    if (order.status !== 'accepted' || order.purged_at) {
      throw new ConflictError('Only an open accepted print order can request a supplier quote');
    }
    if (order.render_status !== 'ready' || !order.artwork_version || order.reviewed_version !== order.artwork_version) {
      throw new ConflictError('Review the current production artwork before requesting a supplier quote');
    }
    if (order.submitted_at) {
      throw new ConflictError('This order already has a manual lab submission recorded');
    }
    const blockingSub = await db('print_lab_submissions')
      .where({ order_id: orderId })
      .whereIn('status', BLOCKING_SUBMISSION_STATUSES)
      .first();
    if (blockingSub) {
      throw new ConflictError('This order already has an active or uncertain API submission');
    }

    await db.transaction((tx) => fulfilment.settled(tx, order));
    const { snapshot, contact } = assertSnapshotIntegrity(order);
    const recipient = buildRecipient(contact);
    const recipientHash = V.hash(recipient);

    const { connection, shippingServiceCode, mappingSnapshot, mappingHash } =
      await resolveSingleLabMappings(db, { connectionId, snapshot });
    assertCapabilitiesCompatibility(connection, snapshot, { requireQuote: true });
    const outboundSecret = resolveClientSecrets(connection);

    const quoteRequest = contract.validateQuoteRequest({
      contractVersion: contract.CONTRACT_VERSION,
      mode: connection.mode,
      ...(snapshot.currency ? { currencyHint: snapshot.currency } : {}),
      recipient,
      shippingServiceCode,
      items: mappingSnapshot.map((m) => ({
        orderItemIndex: m.orderItemIndex,
        externalProductCode: m.externalProductCode,
        externalOptions: m.externalOptions,
        quantity: m.quantity,
      })),
    });

    const client = makeClient(connection, outboundSecret);
    const quoteResp = await client.requestQuote(quoteRequest);

    if (quoteResp.mode !== connection.mode) {
      throw new AppError(
        `Connector quote mode mismatch: expected "${connection.mode}" but got "${quoteResp.mode}"`,
        502,
        'CONNECTOR_MODE_MISMATCH'
      );
    }

    const row = {
      id: crypto.randomUUID(),
      order_id: order.id,
      connection_id: connection.id,
      mode: connection.mode,
      snapshot_hash: order.snapshot_hash,
      artwork_version: order.artwork_version,
      mapping_hash: mappingHash,
      recipient_hash: recipientHash,
      provider_quote_id: quoteResp.quoteId,
      currency: quoteResp.currency,
      items_total_minor: quoteResp.itemsTotalMinor,
      shipping_minor: quoteResp.shippingMinor,
      tax_minor: quoteResp.taxMinor,
      total_minor: quoteResp.totalMinor,
      is_estimate: formatBoolean(quoteResp.isEstimate),
      warnings_json: JSON.stringify(quoteResp.warnings || []),
      expires_at: quoteResp.expiresAt,
      created_by_admin_id: admin?.id ?? null,
      created_at: nowIso(),
    };

    await db('print_lab_quotes').insert(row);
    await log(
      'print_lab_quote_requested',
      {
        orderId: order.id,
        quoteId: row.id,
        connectionId: connection.id,
        mode: connection.mode,
        currency: row.currency,
        totalMinor: Number(row.total_minor),
      },
      order.event_id,
      { type: 'admin', id: admin.id }
    );

    return shapeQuote(row);
  }

  /**
   * Explicitly releases a settled, reviewed order to a single print lab API
   * connection using persist-before-call idempotency. Commits the submission
   * row ('submitting') and artwork grants BEFORE making POST /v1/submissions.
   * Never blindly retries a purchase on ambiguous failure.
   */
  async function releaseOrder(orderId, admin, input = {}) {
    V.uuid(orderId);
    const connectionId = V.uuid(input.connectionId);
    const quoteId = V.uuid(input.quoteId);
    if (!contract.MODES.includes(input.mode)) {
      throw new ValidationError('Release mode must be "test" or "live"');
    }
    if (!Number.isSafeInteger(input.approvedTotalMinor) || input.approvedTotalMinor < 0) {
      throw new ValidationError('Approved supplier total must be a non-negative integer in minor units');
    }
    if (typeof input.approvedCurrency !== 'string' || !CURRENCY_RE.test(input.approvedCurrency)) {
      throw new ValidationError('Approved currency must be a 3-letter ISO-4217 code');
    }
    if (typeof input.artworkVersion !== 'string' || !SHA256_RE.test(input.artworkVersion)) {
      throw new ValidationError('Artwork version must be a 64-character lowercase hex SHA-256');
    }

    const order = await fulfilment.order(orderId, admin);
    if (order.status !== 'accepted' || order.purged_at) {
      throw new ConflictError('Only an open accepted print order can be released to a print lab');
    }
    if (order.render_status !== 'ready' || !order.artwork_version || order.artwork_version !== input.artworkVersion) {
      throw new ConflictError('Review the current production files before releasing');
    }
    if (order.reviewed_version !== order.artwork_version) {
      throw new ConflictError('Approve the exact production artwork before releasing to a print lab');
    }

    const { snapshot, contact } = assertSnapshotIntegrity(order);
    const recipient = buildRecipient(contact);
    const recipientHash = V.hash(recipient);

    const artworkItems = await resolveItemArtworkAssets(db, storage, order, snapshot);
    const baseApiUrl = await artworkGrants.resolveBaseApiUrl(input.baseApiUrl, input.req);

    // Pre-check outbound credentials before persisting a 'submitting' row.
    const connPreview = await db('print_lab_connections').where({ id: connectionId }).first();
    if (!connPreview) {
      throw new NotFoundError('Print lab connection', connectionId);
    }
    resolveClientSecrets(connPreview);

    // Phase A: Locked persist-before-call transaction.
    const persisted = await db.transaction(async (tx) => {
      const currentOrder = await tx('print_sales_orders').where({ id: orderId }).forUpdate().first();
      if (!currentOrder || currentOrder.status !== 'accepted' || currentOrder.purged_at) {
        throw new ConflictError('Order is no longer open for release');
      }
      if (
        currentOrder.render_status !== 'ready' ||
        currentOrder.claim !== order.claim ||
        currentOrder.artwork_version !== input.artworkVersion ||
        currentOrder.reviewed_version !== currentOrder.artwork_version
      ) {
        throw new ConflictError('Order artwork changed; reload and review before releasing');
      }
      if (currentOrder.submitted_at) {
        throw new ConflictError('A manual lab submission is already recorded for this order');
      }

      // Single-lab mapping check with FOR UPDATE on print_lab_connections.
      const { connection, shippingServiceCode, mappingSnapshot, mappingHash } =
        await resolveSingleLabMappings(tx, { connectionId, snapshot, lockConnection: true });

      if (connection.mode !== input.mode) {
        throw new ConflictError(
          `Connection mode mismatch: expected "${connection.mode}" but release requested "${input.mode}"`
        );
      }
      assertCapabilitiesCompatibility(connection, snapshot);

      // Re-verify exact invoice settlement & lock invoice inside fulfilment.settled().
      await fulfilment.settled(tx, currentOrder);

      // Enforce no active/uncertain/dispatched API submission; only rejected/cancelled/resolved allow fresh release.
      const blockingSub = await tx('print_lab_submissions')
        .where({ order_id: orderId })
        .whereIn('status', BLOCKING_SUBMISSION_STATUSES)
        .first();
      if (blockingSub) {
        throw new ConflictError(
          `Order already has a print lab submission in status "${blockingSub.status}"`
        );
      }

      // Verify supplier quote binding, expiry, and approved total/currency.
      const quote = await tx('print_lab_quotes')
        .where({ id: quoteId, order_id: orderId })
        .forUpdate()
        .first();
      if (!quote) {
        throw new ConflictError('Supplier quote not found for this order');
      }
      if (toMs(quote.expires_at) <= Date.now()) {
        throw new ConflictError('Supplier quote has expired; request a fresh quote before releasing');
      }
      if (
        quote.connection_id !== connectionId ||
        quote.mode !== input.mode ||
        quote.snapshot_hash !== currentOrder.snapshot_hash ||
        quote.artwork_version !== input.artworkVersion ||
        quote.mapping_hash !== mappingHash ||
        quote.recipient_hash !== recipientHash
      ) {
        throw new ConflictError('Supplier quote no longer matches this order, mapping, or recipient');
      }
      if (
        Number(quote.total_minor) !== input.approvedTotalMinor ||
        quote.currency !== input.approvedCurrency
      ) {
        throw new ConflictError('Approved supplier total or currency does not match the supplier quote');
      }

      const outboundSecret = resolveClientSecrets(connection);
      const submissionId = crypto.randomUUID();
      const idempotencyKey = crypto
        .createHash('sha256')
        .update(`print-lab-submission:${submissionId}:${orderId}:${connectionId}`)
        .digest('hex');
      const createdAt = nowIso();
      const nextReconcileAt = new Date(Date.now() + BACKOFF_BASE_MS).toISOString();

      // Pre-build a deterministic redacted payload hash before inserting submission.
      const preliminaryPayload = {
        contractVersion: contract.CONTRACT_VERSION,
        submissionId,
        orderId: currentOrder.id,
        mode: connection.mode,
        snapshotHash: currentOrder.snapshot_hash,
        artworkVersion: input.artworkVersion,
        quoteId: quote.provider_quote_id,
        recipient,
        shippingServiceCode,
        items: mappingSnapshot.map((m, idx) => {
          const art = artworkItems[idx];
          const profile = art.item.profile;
          return {
            orderItemIndex: m.orderItemIndex,
            quantity: m.quantity,
            externalProductCode: m.externalProductCode,
            externalOptions: m.externalOptions,
            artwork: {
              url: '[redacted]',
              sha256: art.asset.sha256,
              sizeBytes: Number(art.asset.size),
              mimeType: art.mimeType,
              widthPx: profile.artwork.widthPx,
              heightPx: profile.artwork.heightPx,
              widthMm: profile.artwork.widthMm,
              heightMm: profile.artwork.heightMm,
              dpi: profile.manufacturing.resolution.targetDpi,
              colourSpace: profile.manufacturing.output.colourSpace,
            },
          };
        }),
      };
      const requestPayloadHash = V.hash(preliminaryPayload);

      const submissionRow = {
        id: submissionId,
        order_id: currentOrder.id,
        connection_id: connection.id,
        mode: connection.mode,
        idempotency_key: idempotencyKey,
        status: 'submitting',
        snapshot_hash: currentOrder.snapshot_hash,
        artwork_version: input.artworkVersion,
        reviewed_version: currentOrder.reviewed_version,
        mapping_snapshot_json: JSON.stringify(mappingSnapshot),
        mapping_hash: mappingHash,
        quote_id: quote.id,
        quote_currency: quote.currency,
        quote_total_minor: Number(quote.total_minor),
        recipient_hash: recipientHash,
        request_payload_hash: requestPayloadHash,
        provider_submission_ref: null,
        last_error: null,
        reconcile_attempts: 0,
        next_reconcile_at: nextReconcileAt,
        claim: null,
        heartbeat: null,
        submitted_by_admin_id: admin?.id ?? null,
        created_at: createdAt,
        submitted_at: null,
        accepted_at: null,
        closed_at: null,
      };

      // Insert submission BEFORE artwork grants to satisfy FK submission_id.
      try {
        await tx('print_lab_submissions').insert(submissionRow);
      } catch (err) {
        if (isUniqueViolation(err)) {
          throw new ConflictError('Order already has an active print lab submission');
        }
        throw err;
      }

      const issued = await artworkGrants.issueGrantsInTx(tx, {
        orderId: currentOrder.id,
        submissionId,
        connectionId: connection.id,
        artworkVersion: input.artworkVersion,
        items: artworkItems,
        ttlMs: input.ttlMs,
        baseApiUrl,
      });

      const submissionRequest = contract.validateSubmissionRequest({
        contractVersion: contract.CONTRACT_VERSION,
        submissionId,
        orderId: currentOrder.id,
        mode: connection.mode,
        snapshotHash: currentOrder.snapshot_hash,
        artworkVersion: input.artworkVersion,
        quoteId: quote.provider_quote_id,
        recipient,
        shippingServiceCode,
        items: mappingSnapshot.map((m, idx) => {
          const art = artworkItems[idx];
          const grant = issued.grants[idx];
          const profile = art.item.profile;
          return {
            orderItemIndex: m.orderItemIndex,
            quantity: m.quantity,
            externalProductCode: m.externalProductCode,
            externalOptions: m.externalOptions,
            artwork: {
              url: grant.url,
              expiresAt: grant.expiresAt,
              sha256: grant.sha256,
              sizeBytes: grant.sizeBytes,
              mimeType: grant.mimeType,
              widthPx: profile.artwork.widthPx,
              heightPx: profile.artwork.heightPx,
              widthMm: profile.artwork.widthMm,
              heightMm: profile.artwork.heightMm,
              dpi: profile.manufacturing.resolution.targetDpi,
              colourSpace: profile.manufacturing.output.colourSpace,
            },
          };
        }),
      });

      await log(
        'print_lab_submission_started',
        {
          orderId: currentOrder.id,
          submissionId,
          connectionId: connection.id,
          mode: connection.mode,
          quoteId: quote.id,
        },
        currentOrder.event_id,
        { type: 'admin', id: admin.id },
        tx
      );

      return {
        submissionRow,
        connection,
        outboundSecret,
        idempotencyKey,
        submissionRequest,
        eventId: currentOrder.event_id,
      };
    });

    // Phase B: Outbound POST /v1/submissions EXACTLY ONCE (no blind retry!).
    const { submissionRow, connection, outboundSecret, idempotencyKey, submissionRequest, eventId } = persisted;
    const client = makeClient(connection, outboundSecret);

    let outcome;
    try {
      const { body: resp } = await client.submitOrder(submissionRequest, { idempotencyKey });
      if (resp.mode !== connection.mode || resp.submissionId !== submissionRow.id) {
        outcome = {
          status: 'uncertain',
          lastError: 'Connector response mode or submissionId did not match request; reconcile required',
        };
      } else {
        outcome = {
          status: resp.status,
          providerSubmissionRef: resp.providerSubmissionRef || null,
          externalOrders: Array.isArray(resp.externalOrders) ? resp.externalOrders : [],
          lastError: resp.status === 'rejected'
            ? safeExcerpt(`${resp.rejectionCode}: ${resp.rejectionMessage}`, 500)
            : null,
        };
      }
    } catch (err) {
      const classified = classifySubmissionError(err, connection.mode, submissionRow.id);
      outcome = {
        status: classified.outcome,
        lastError: classified.message,
      };
    }

    const finishedAt = nowIso();
    await db.transaction(async (tx) => {
      const patch = {
        last_error: outcome.lastError || null,
        ...(outcome.providerSubmissionRef ? { provider_submission_ref: outcome.providerSubmissionRef } : {}),
      };
      if (outcome.status === 'accepted') {
        patch.status = 'accepted';
        patch.submitted_at = finishedAt;
        patch.accepted_at = finishedAt;
        patch.next_reconcile_at = null;
      } else if (outcome.status === 'queued') {
        patch.status = 'queued';
        patch.submitted_at = finishedAt;
        patch.next_reconcile_at = new Date(Date.now() + BACKOFF_BASE_MS).toISOString();
      } else if (outcome.status === 'rejected') {
        patch.status = 'rejected';
        patch.closed_at = finishedAt;
        patch.next_reconcile_at = null;
        await artworkGrants.revokeForSubmission(tx, submissionRow.id, finishedAt);
      } else {
        patch.status = 'uncertain';
        patch.next_reconcile_at = new Date(Date.now() + BACKOFF_BASE_MS).toISOString();
      }

      const changed = await tx('print_lab_submissions').where({ id: submissionRow.id, status: 'submitting' }).update(patch);
      if (changed > 0) {
        if (Array.isArray(outcome.externalOrders) && outcome.externalOrders.length > 0) {
          const currentSub = await tx('print_lab_submissions').where({ id: submissionRow.id }).first();
          const currentOrder = await tx('print_sales_orders').where({ id: submissionRow.order_id }).first();
          await labEvents.projectSubmissionState(tx, {
            submission: currentSub,
            order: currentOrder,
            connection,
            source: 'submission_response',
            externalOrders: outcome.externalOrders,
            shipments: [],
            providerSubmissionRef: patch.provider_submission_ref || null,
          });
        }
        await log(
          `print_lab_submission_${patch.status}`,
          {
            orderId: submissionRow.order_id,
            submissionId: submissionRow.id,
            connectionId: connection.id,
            mode: connection.mode,
            ...(patch.provider_submission_ref ? { providerSubmissionRef: patch.provider_submission_ref } : {}),
          },
          eventId,
          { type: 'admin', id: admin.id },
          tx
        );
      }
    });

    const updated = await db('print_lab_submissions').where({ id: submissionRow.id }).first();
    return shapeSubmission(updated);
  }

  /**
   * Reconciles a single submitting/queued/uncertain submission via read-only
   * GET /v1/submissions/:submissionId. Never re-submits POST /v1/submissions.
   */
  async function reconcileOne({ submissionId = null, force = false, leaseMs = RECONCILE_LEASE_MS } = {}) {
    const claimed = await db.transaction(async (tx) => {
      const now = nowIso();
      const cutoff = new Date(Date.now() - leaseMs).toISOString();
      let candidate;
      if (submissionId) {
        V.uuid(submissionId);
        const query = tx('print_lab_submissions').where({ id: submissionId }).forUpdate();
        candidate = await query.first();
        if (!candidate) throw new NotFoundError('Print lab submission', submissionId);
        if (TERMINAL_SUBMISSION_STATUSES.includes(candidate.status)) {
          throw new ConflictError(`Submission is already in terminal status "${candidate.status}"`);
        }
        if (!force && !RECONCILABLE_STATUSES.includes(candidate.status)) {
          return null;
        }
        if (candidate.claim && candidate.heartbeat && toMs(candidate.heartbeat) >= toMs(cutoff)) {
          throw new ConflictError('Submission reconciliation is already in progress');
        }
      } else {
        candidate = await tx('print_lab_submissions')
          .whereIn('status', RECONCILABLE_STATUSES)
          .where('reconcile_attempts', '<', MAX_RECONCILE_ATTEMPTS)
          .where((q) => q.whereNull('next_reconcile_at').orWhere('next_reconcile_at', '<=', now))
          .where((q) => q.whereNull('claim').orWhere('heartbeat', '<', cutoff))
          .orderBy('next_reconcile_at', 'asc')
          .orderBy('created_at', 'asc')
          .forUpdate()
          .first();
        if (!candidate) return null;
      }

      const claim = crypto.randomUUID();
      const nextAttempts = Number(candidate.reconcile_attempts || 0) + 1;
      await tx('print_lab_submissions').where({ id: candidate.id }).update({
        claim,
        heartbeat: now,
        reconcile_attempts: nextAttempts,
      });
      return { ...candidate, claim, heartbeat: now, reconcile_attempts: nextAttempts };
    });

    if (!claimed) return null;

    let connection;
    let pollResult;
    let pollError;
    try {
      connection = await db('print_lab_connections').where({ id: claimed.connection_id }).first();
      if (!connection) {
        throw new AppError('Print lab connection not found for reconciliation', 422, 'CONNECTION_MISSING');
      }
      const outboundSecret = resolveClientSecrets(connection);
      const client = makeClient(connection, outboundSecret);
      pollResult = await client.getSubmissionStatus(claimed.id);
      if (pollResult.mode !== claimed.mode || pollResult.submissionId !== claimed.id) {
        throw new AppError(
          'Connector reconciliation mode or submissionId mismatch',
          502,
          'CONNECTOR_MODE_MISMATCH'
        );
      }
    } catch (err) {
      pollError = err;
    }

    const updatedRow = await db.transaction(async (tx) => {
      const current = await tx('print_lab_submissions')
        .where({ id: claimed.id, claim: claimed.claim })
        .forUpdate()
        .first();
      if (!current) return null;

      if (pollError) {
        const exhausted = Number(current.reconcile_attempts) >= MAX_RECONCILE_ATTEMPTS;
        const msg = exhausted
          ? safeExcerpt(`Reconciliation retry limit reached; studio attention required. Last error: ${pollError.message}`, 500)
          : safeExcerpt(pollError.message || 'Reconciliation failed', 500);
        const patch = {
          status: current.status === 'submitting' ? 'uncertain' : current.status,
          last_error: msg,
          next_reconcile_at: exhausted
            ? null
            : new Date(Date.now() + computeBackoffMs(current.reconcile_attempts)).toISOString(),
          claim: null,
          heartbeat: null,
        };
        await tx('print_lab_submissions').where({ id: claimed.id, claim: claimed.claim }).update(patch);
        return tx('print_lab_submissions').where({ id: claimed.id }).first();
      }

      const mappedStatus = mapConnectorPollStatus(pollResult.status);
      const exhausted = Number(current.reconcile_attempts) >= MAX_RECONCILE_ATTEMPTS;
      const orderRow = await tx('print_sales_orders').where({ id: current.order_id }).forUpdate().first();
      const nextReconcileAt =
        RECONCILABLE_STATUSES.includes(mappedStatus) && !exhausted
          ? new Date(Date.now() + computeBackoffMs(current.reconcile_attempts)).toISOString()
          : (RECONCILABLE_STATUSES.includes(current.status) && isStatusRegression(current.status, mappedStatus) && !exhausted
            ? new Date(Date.now() + computeBackoffMs(current.reconcile_attempts)).toISOString()
            : null);

      const projected = await labEvents.projectSubmissionState(tx, {
        submission: current,
        order: orderRow,
        connection,
        source: 'poll',
        desiredStatus: mappedStatus,
        externalOrders: pollResult.externalOrders || [],
        shipments: pollResult.shipments || [],
        rawProviderStatus: pollResult.rawProviderStatus || null,
        providerSubmissionRef: pollResult.providerSubmissionRef || null,
        rejectionCode: pollResult.rejectionCode || null,
        rejectionMessage: pollResult.rejectionMessage || null,
        reconcilePatch: {
          claim: null,
          heartbeat: null,
          next_reconcile_at: nextReconcileAt,
        },
      });
      return projected.submission;
    });

    if (pollError) {
      logger.warn('Print lab submission reconciliation attempt failed', {
        submissionId: claimed.id,
        attempt: claimed.reconcile_attempts,
        error: safeExcerpt(pollError.message, 200),
      });
    }

    return updatedRow ? shapeSubmission(updatedRow) : null;
  }

  async function reconcileOrder(orderId, admin) {
    await fulfilment.order(orderId, admin);
    const active = await db('print_lab_submissions')
      .where({ order_id: orderId })
      .whereIn('status', NON_TERMINAL_SUBMISSION_STATUSES)
      .orderBy('created_at', 'desc')
      .first();
    if (!active) {
      throw new NotFoundError('Active print lab submission for order', orderId);
    }
    return reconcileOne({ submissionId: active.id, force: true });
  }

  async function reissueArtwork(orderId, admin, { submissionId = null, ttlMs, baseApiUrl, req } = {}) {
    await fulfilment.order(orderId, admin);
    let submission;
    if (!submissionId) {
      submission = await db('print_lab_submissions')
        .where({ order_id: orderId })
        .whereNotIn('status', ['rejected', 'cancelled', 'resolved', 'dispatched'])
        .orderBy('created_at', 'desc')
        .first();
      if (!submission) {
        throw new NotFoundError('Active print lab submission for order', orderId);
      }
    } else {
      submission = await db('print_lab_submissions').where({ id: V.uuid(submissionId), order_id: orderId }).first();
      if (!submission) throw new NotFoundError('Print lab submission', submissionId);
    }

    const connection = await db('print_lab_connections').where({ id: submission.connection_id }).first();
    if (!connection || connection.status !== 'active') {
      throw new ConflictError('Print lab connection is disabled; artwork links cannot be reissued');
    }

    const parsedCapabilities = safeJsonParse(connection.capabilities_json, null);
    const supportsArtworkPush = parsedCapabilities?.capabilities?.artworkPush === true;

    if (!supportsArtworkPush) {
      // Connector does not advertise POST /v1/submissions/:id/artwork; fall back
      // to revoking old grants and returning fresh links for the admin to forward.
      const issued = await artworkGrants.reissueForSubmission(
        db,
        storage,
        submission.id,
        admin,
        { ttlMs, baseApiUrl, req, revokePrevious: true }
      );
      return {
        ...issued,
        pushedToLab: false,
        grants: issued.grants.map(({ grantId: _gid, ...rest }) => rest),
      };
    }

    const resolvedSecrets = labSecrets.resolveConnectionSecrets(connection, { purpose: 'outbound' });
    if (resolvedSecrets.unreadable || !resolvedSecrets.outboundSecret) {
      throw new ConflictError('Connection outbound credentials are unavailable; re-enter secrets before reissuing artwork links');
    }

    // Issue fresh grants first WITHOUT revoking previous ones so a failed push
    // never strands the lab without working links.
    const issued = await artworkGrants.reissueForSubmission(
      db,
      storage,
      submission.id,
      admin,
      { ttlMs, baseApiUrl, req, revokePrevious: false }
    );
    const newGrantIds = issued.grants.map((g) => g.grantId).filter(Boolean);

    const client = makeClient(connection, resolvedSecrets.outboundSecret);

    try {
      await client.pushArtworkLinks(submission.id, {
        contractVersion: contract.CONTRACT_VERSION,
        mode: connection.mode,
        submissionId: submission.id,
        artworkVersion: issued.artworkVersion,
        expiresAt: issued.expiresAt,
        grants: issued.grants.map(({ grantId: _gid, ...rest }) => rest),
      });
    } catch (pushErr) {
      // Roll back only the newly minted grants so previously valid links stay intact.
      if (newGrantIds.length > 0) {
        await db('print_lab_artwork_grants')
          .whereIn('id', newGrantIds)
          .update({ revoked_at: nowIso() });
      }
      throw new AppError(
        `Failed to push re-issued artwork links to lab connector: ${safeExcerpt(pushErr?.message || 'network error', 220)}`,
        pushErr?.statusCode >= 400 && pushErr?.statusCode < 600 ? pushErr.statusCode : 502,
        'ARTWORK_PUSH_FAILED'
      );
    }

    // Push succeeded: now revoke superseded grants for this submission.
    if (newGrantIds.length > 0) {
      await db('print_lab_artwork_grants')
        .where({ submission_id: submission.id })
        .whereNotIn('id', newGrantIds)
        .whereNull('revoked_at')
        .update({ revoked_at: nowIso() });
    }

    return {
      ...issued,
      pushedToLab: true,
      grants: issued.grants.map(({ grantId: _gid, ...rest }) => rest),
    };
  }

  /**
   * Super-admin escape hatch to close a stuck uncertain or cancel_refused
   * submission after the studio confirms with the lab that nothing will ship.
   * Refuses in-flight submissions so an active lab call cannot race with
   * manual resolution. Revokes artwork grants, clears reconciliation polling,
   * sets closed_at, and unblocks GDPR customer erasure / cleanup / manual fulfilment.
   */
  async function resolveSubmission(orderId, admin, { submissionId = null, note } = {}) {
    V.uuid(orderId);
    if (!admin || admin.roleName !== 'super_admin') {
      throw new AppError('Super admin access required to resolve a print lab submission', 403, 'FORBIDDEN');
    }
    const trimmedNote = typeof note === 'string' ? note.trim() : '';
    if (!trimmedNote) {
      throw new ValidationError('A confirmation note is required to mark a submission as resolved');
    }
    if (trimmedNote.length > 500) {
      throw new ValidationError('Resolution note must be 500 characters or fewer');
    }

    const order = await fulfilment.order(orderId, admin);
    const resolvedAt = nowIso();

    const updated = await db.transaction(async (tx) => {
      let currentSub;
      if (submissionId) {
        currentSub = await tx('print_lab_submissions')
          .where({ id: V.uuid(submissionId), order_id: orderId })
          .forUpdate()
          .first();
        if (!currentSub) throw new NotFoundError('Print lab submission', submissionId);
      } else {
        currentSub = await tx('print_lab_submissions')
          .where({ order_id: orderId })
          .whereIn('status', RESOLVABLE_SUBMISSION_STATUSES)
          .orderBy('created_at', 'desc')
          .forUpdate()
          .first();
        if (!currentSub) throw new NotFoundError('Uncertain or cancel-refused print lab submission for order', orderId);
      }

      const currentOrder = await tx('print_sales_orders').where({ id: orderId }).forUpdate().first();
      if (!RESOLVABLE_SUBMISSION_STATUSES.includes(currentSub.status)) {
        throw new ConflictError(`Submission in status "${currentSub.status}" cannot be manually resolved`);
      }

      await artworkGrants.revokeForSubmission(tx, currentSub.id, resolvedAt);

      await tx('print_lab_submissions')
        .where({ id: currentSub.id })
        .update({
          status: 'resolved',
          closed_at: currentSub.closed_at || resolvedAt,
          next_reconcile_at: null,
          claim: null,
          heartbeat: null,
          last_error: safeExcerpt(`Manually resolved: ${trimmedNote}`, 500),
        });

      await log(
        'print_lab_submission_resolved',
        {
          orderId: currentOrder.id,
          submissionId: currentSub.id,
          previousStatus: currentSub.status,
          connectionId: currentSub.connection_id,
          mode: currentSub.mode,
          note: safeExcerpt(trimmedNote, 200),
        },
        currentOrder.event_id,
        { type: 'admin', id: admin.id },
        tx
      );

      return tx('print_lab_submissions').where({ id: currentSub.id }).first();
    });

    const connection = await db('print_lab_connections').where({ id: updated.connection_id }).first();
    const trackingBySub = await labEvents.loadTrackingForSubmissions(db, [updated.id]);
    const tracking = trackingBySub.get(updated.id);
    const dispatchCoverage = tracking
      ? labEvents.computeDispatchCoverage(
        parse(order.snapshot),
        tracking.rawAllocations,
        tracking.rawShipments,
        tracking.rawExternalOrders
      )
      : null;

    return shapeSubmission(updated, {
      connectionName: connection?.name || null,
      connectionStatus: connection?.status || null,
      canCancel: false,
      externalOrders: tracking?.externalOrders || [],
      shipments: tracking?.shipments || [],
      dispatchCoverage,
    });
  }

  /**
   * Requests lab-side cancellation for an active print lab submission.
   * Checks capabilities.cancel, calls POST /v1/submissions/:id/cancel, and
   * records cancel_requested | cancelled | cancel_refused with provider reason.
   *
   * Strictly separated from native billing: NEVER cancels, credits, or refunds
   * the customer invoice.
   */
  async function cancelOrder(orderId, admin, { submissionId = null, reason } = {}) {
    V.uuid(orderId);
    const order = await fulfilment.order(orderId, admin);

    let submission;
    if (submissionId) {
      submission = await db('print_lab_submissions').where({ id: V.uuid(submissionId), order_id: orderId }).first();
      if (!submission) throw new NotFoundError('Print lab submission', submissionId);
    } else {
      submission = await db('print_lab_submissions')
        .where({ order_id: orderId })
        .whereIn('status', NON_TERMINAL_SUBMISSION_STATUSES)
        .orderBy('created_at', 'desc')
        .first();
      if (!submission) throw new NotFoundError('Active print lab submission for order', orderId);
    }

    if (TERMINAL_SUBMISSION_STATUSES.includes(submission.status) || submission.status === 'dispatched') {
      throw new ConflictError(`Cannot request lab cancellation when submission status is "${submission.status}"`);
    }

    const connection = await db('print_lab_connections').where({ id: submission.connection_id }).first();
    if (!connection) {
      throw new NotFoundError('Print lab connection', submission.connection_id);
    }
    const caps = safeJsonParse(connection.capabilities_json, null);
    if (caps?.capabilities?.cancel !== true) {
      throw new ConflictError('This print lab connection does not support API cancellation');
    }

    const cleanReason = reason !== undefined && reason !== null && String(reason).trim()
      ? safeExcerpt(String(reason).trim(), 500)
      : undefined;

    const outboundSecret = resolveClientSecrets(connection);
    const client = makeClient(connection, outboundSecret);
    const cancelResp = await client.cancelSubmission(submission.id, {
      contractVersion: contract.CONTRACT_VERSION,
      mode: submission.mode,
      ...(cleanReason ? { reason: cleanReason } : {}),
    });

    if (cancelResp.mode !== submission.mode || cancelResp.submissionId !== submission.id) {
      throw new AppError(
        'Connector cancellation response mode or submissionId did not match request',
        502,
        'CONNECTOR_MODE_MISMATCH'
      );
    }

    const mappedStatus =
      cancelResp.status === 'cancelled'
        ? 'cancelled'
        : cancelResp.status === 'cancel_pending'
          ? 'cancel_requested'
          : 'cancel_refused';

    const cancelledAt = nowIso();
    const updated = await db.transaction(async (tx) => {
      const currentSub = await tx('print_lab_submissions').where({ id: submission.id }).forUpdate().first();
      const currentOrder = await tx('print_sales_orders').where({ id: orderId }).forUpdate().first();

      // Use monotonic status check so a late cancel response never overrides a dispatched order.
      if (isStatusRegression(currentSub.status, mappedStatus)) {
        return currentSub;
      }

      const patch = {
        status: mappedStatus,
        last_error: cancelResp.reason ? safeExcerpt(cancelResp.reason, 500) : null,
        next_reconcile_at: mappedStatus === 'cancel_requested'
          ? new Date(Date.now() + BACKOFF_BASE_MS).toISOString()
          : null,
      };
      if (mappedStatus === 'cancelled') {
        patch.closed_at = currentSub.closed_at || cancelledAt;
        await artworkGrants.revokeForSubmission(tx, currentSub.id, cancelledAt);
        if (Array.isArray(cancelResp.affectedExternalOrders) && cancelResp.affectedExternalOrders.length > 0) {
          const affectedRows = await tx('print_lab_external_orders')
            .where({ submission_id: currentSub.id })
            .whereIn('external_order_id', cancelResp.affectedExternalOrders)
            .whereNotIn('status', ['dispatched', 'failed'])
            .select('id');
          const affectedRefs = affectedRows.map((row) => row.id);
          if (affectedRefs.length > 0) {
            await tx('print_lab_external_orders')
              .whereIn('id', affectedRefs)
              .update({ status: 'cancelled', updated_at: cancelledAt });
            await tx('print_lab_line_allocations')
              .where({ submission_id: currentSub.id })
              .whereIn('external_order_ref', affectedRefs)
              .whereNotIn('status', ['dispatched', 'failed'])
              .update({ status: 'cancelled', updated_at: cancelledAt });
          }
        }
      }

      await tx('print_lab_submissions').where({ id: currentSub.id }).update(patch);

      await log(
        mappedStatus === 'cancelled'
          ? 'print_lab_cancellation_confirmed'
          : mappedStatus === 'cancel_requested'
            ? 'print_lab_cancellation_requested'
            : 'print_lab_cancellation_refused',
        {
          orderId: currentOrder.id,
          submissionId: currentSub.id,
          connectionId: connection.id,
          mode: currentSub.mode,
          affectedExternalOrders: cancelResp.affectedExternalOrders || [],
          ...(cancelResp.reason ? { reason: safeExcerpt(cancelResp.reason, 200) } : {}),
        },
        currentOrder.event_id,
        { type: 'admin', id: admin.id },
        tx
      );

      return tx('print_lab_submissions').where({ id: currentSub.id }).first();
    });

    const trackingBySub = await labEvents.loadTrackingForSubmissions(db, [updated.id]);
    const tracking = trackingBySub.get(updated.id);
    const dispatchCoverage = tracking
      ? labEvents.computeDispatchCoverage(
        parse(order.snapshot),
        tracking.rawAllocations,
        tracking.rawShipments,
        tracking.rawExternalOrders
      )
      : null;

    return {
      outcome: cancelResp.status,
      reason: cancelResp.reason || null,
      affectedExternalOrders: cancelResp.affectedExternalOrders || [],
      submission: shapeSubmission(updated, {
        connectionName: connection.name,
        connectionStatus: connection.status,
        canCancel: true,
        externalOrders: tracking?.externalOrders || [],
        shipments: tracking?.shipments || [],
        dispatchCoverage,
      }),
    };
  }

  return {
    listForOrder,
    requestQuote,
    releaseOrder,
    reconcileOne,
    reconcileOrder,
    reissueArtwork,
    resolveSubmission,
    cancelOrder,
  };
}

module.exports = {
  BLOCKING_SUBMISSION_STATUSES,
  NON_TERMINAL_SUBMISSION_STATUSES,
  RESOLVABLE_SUBMISSION_STATUSES,
  RECONCILABLE_STATUSES,
  TERMINAL_SUBMISSION_STATUSES,
  MAX_RECONCILE_ATTEMPTS,
  BACKOFF_BASE_MS,
  BACKOFF_MAX_MS,
  RECONCILE_LEASE_MS,
  computeBackoffMs,
  shapeQuote,
  shapeSubmission,
  resolveSingleLabMappings,
  resolveItemArtworkAssets,
  classifySubmissionError,
  isStatusRegression,
  toMs,
  createService,
};
