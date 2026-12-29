'use strict';

const crypto = require('crypto');
const { parse } = require('./profiles');
const artworkGrants = require('./artworkGrants');
const { ValidationError } = require('../../utils/errors');
const logger = require('../../utils/logger');

const nowIso = () => new Date().toISOString();
const log = (...args) => require('../../database/db').logActivity(...args);

const TERMINAL_SUBMISSION_STATUSES = Object.freeze(['rejected', 'cancelled', 'resolved']);
const EXTERNAL_ORDER_TERMINAL = Object.freeze(['dispatched', 'failed', 'cancelled']);
const LINE_ALLOCATION_TERMINAL = Object.freeze(['dispatched', 'failed', 'cancelled']);

const EXTERNAL_ORDER_RANK = Object.freeze({
  queued: 1,
  accepted: 2,
  in_production: 3,
  partially_dispatched: 4,
  dispatched: 5,
  failed: 5,
  cancelled: 5,
});

const LINE_ALLOCATION_RANK = Object.freeze({
  allocated: 1,
  in_production: 2,
  dispatched: 3,
  failed: 3,
  cancelled: 3,
});

const SHIPMENT_RANK = Object.freeze({
  created: 1,
  in_transit: 2,
  exception: 2,
  delivered: 3,
});

const SUBMISSION_RANK = Object.freeze({
  submitting: 0,
  uncertain: 0,
  queued: 10,
  accepted: 20,
  cancel_requested: 30,
  cancel_refused: 31,
  partially_dispatched: 40,
  dispatched: 50,
  rejected: 100,
  cancelled: 100,
  resolved: 100,
});

function toMs(value) {
  if (value === null || value === undefined || value === '') return NaN;
  return value instanceof Date ? value.getTime() : Date.parse(value);
}

function toIsoOrNull(value) {
  if (value === null || value === undefined || value === '') return null;
  const ms = toMs(value);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : String(value);
}

function safeExcerpt(value, maxLen = 500) {
  if (value === null || value === undefined) return null;
  const str = String(value).replace(/[\r\n\t]+/g, ' ').trim();
  if (!str) return null;
  return str.length > maxLen ? `${str.slice(0, maxLen - 1)}…` : str;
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

/**
 * Strict defense-in-depth validation for carrier tracking URLs: https:// only,
 * no embedded credentials, max 512 chars.
 */
function normalizeTrackingUrl(value) {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value !== 'string') {
    throw new ValidationError('Tracking URL must be a string');
  }
  const trimmed = value.trim();
  if (!trimmed) return null;
  if (trimmed.length > 512) {
    throw new ValidationError('Tracking URL must be at most 512 characters');
  }
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new ValidationError('Tracking URL must be a valid https:// URL');
  }
  if (parsed.protocol !== 'https:') {
    throw new ValidationError('Tracking URL must use https://');
  }
  if (parsed.username || parsed.password) {
    throw new ValidationError('Tracking URL must not contain embedded credentials');
  }
  return trimmed;
}

/**
 * Redacted, bounded JSON excerpt persisted on print_lab_external_orders for
 * studio diagnosis without leaking buyer PII, artwork URLs, tokens, or secrets.
 */
function redactExternalOrderExcerpt(extOrder, reason = null) {
  const excerpt = {
    externalOrderId: extOrder.externalOrderId,
    status: extOrder.status,
    rawProviderStatus: safeExcerpt(extOrder.rawProviderStatus, 200),
    lineAllocations: (extOrder.lineAllocations || []).map((a) => ({
      orderItemIndex: a.orderItemIndex,
      quantity: a.quantity,
      status: a.status,
      ...(a.rawStatus ? { rawStatus: safeExcerpt(a.rawStatus, 128) } : {}),
    })),
    ...(reason ? { reason: safeExcerpt(reason, 300) } : {}),
  };
  const serialized = JSON.stringify(excerpt);
  return serialized.length > 2000 ? serialized.slice(0, 1999) + '…' : serialized;
}

function isExternalOrderRegression(fromStatus, toStatus) {
  if (fromStatus === toStatus) return false;
  if (EXTERNAL_ORDER_TERMINAL.includes(fromStatus)) return true;
  const fromRank = EXTERNAL_ORDER_RANK[fromStatus] ?? 0;
  const toRank = EXTERNAL_ORDER_RANK[toStatus] ?? 0;
  return toRank < fromRank;
}

function isLineAllocationRegression(fromStatus, toStatus) {
  if (fromStatus === toStatus) return false;
  if (LINE_ALLOCATION_TERMINAL.includes(fromStatus)) return true;
  const fromRank = LINE_ALLOCATION_RANK[fromStatus] ?? 0;
  const toRank = LINE_ALLOCATION_RANK[toStatus] ?? 0;
  return toRank < fromRank;
}

function isShipmentRegression(fromStatus, toStatus) {
  if (fromStatus === toStatus) return false;
  if (fromStatus === 'delivered') return true;
  if (fromStatus === 'exception' && toStatus === 'created') return true;
  const fromRank = SHIPMENT_RANK[fromStatus] ?? 0;
  const toRank = SHIPMENT_RANK[toStatus] ?? 0;
  return toRank < fromRank;
}

function isSubmissionStatusRegression(fromStatus, toStatus) {
  if (fromStatus === toStatus) return false;
  if (TERMINAL_SUBMISSION_STATUSES.includes(fromStatus)) return true;
  if (fromStatus === 'dispatched') return true;
  if (
    fromStatus === 'partially_dispatched' &&
    ['submitting', 'uncertain', 'queued', 'accepted', 'cancel_requested', 'cancel_refused', 'cancelled', 'rejected'].includes(toStatus)
  ) {
    return true;
  }
  if (
    ['accepted', 'cancel_requested', 'cancel_refused'].includes(fromStatus) &&
    ['submitting', 'uncertain', 'queued', 'rejected'].includes(toStatus)
  ) {
    return true;
  }
  if (fromStatus === 'queued' && toStatus === 'submitting') return true;
  const fromRank = SUBMISSION_RANK[fromStatus] ?? 0;
  const toRank = SUBMISSION_RANK[toStatus] ?? 0;
  return toRank < fromRank;
}

function mapEventTypeToSubmissionStatus(eventType) {
  switch (eventType) {
  case 'submission.accepted': return 'accepted';
  case 'submission.rejected': return 'rejected';
  case 'cancellation.confirmed': return 'cancelled';
  case 'cancellation.refused': return 'cancel_refused';
  default: return null;
  }
}

function mapConnectorPollStatus(status) {
  switch (status) {
  case 'queued': return 'queued';
  case 'accepted': return 'accepted';
  case 'rejected': return 'rejected';
  case 'partially_dispatched': return 'partially_dispatched';
  case 'dispatched': return 'dispatched';
  case 'cancel_pending': return 'cancel_requested';
  case 'cancelled': return 'cancelled';
  case 'failed': return 'uncertain';
  default: return 'uncertain';
  }
}

/**
 * Computes item-level and aggregate dispatch coverage from the frozen order
 * snapshot, line allocations, shipments, and external orders.
 *
 * Parent print_sales_orders transitions to 'dispatched' ONLY when
 * coverage.allDispatched === true (100% of snapshot item quantities accounted
 * for as dispatched, zero failures, zero quantity mismatches).
 */
function computeDispatchCoverage(snapshot, allocations = [], shipments = [], externalOrders = []) {
  const expectedByIndex = new Map();
  let expectedTotal = 0;
  const items = Array.isArray(snapshot?.items) ? snapshot.items : [];
  for (let idx = 0; idx < items.length; idx += 1) {
    const qty = Number(items[idx]?.quantity || 0);
    expectedByIndex.set(idx, (expectedByIndex.get(idx) || 0) + qty);
    expectedTotal += qty;
  }

  const allocDispatchedByIndex = new Map();
  const allocFailedByIndex = new Map();
  const allocCancelledByIndex = new Map();
  const allocActiveTotalByIndex = new Map();
  const unknownIndices = new Set();

  for (const alloc of allocations) {
    const idx = Number(alloc.order_item_index ?? alloc.orderItemIndex);
    const qty = Number(alloc.quantity || 0);
    const status = alloc.status;
    if (!expectedByIndex.has(idx)) {
      unknownIndices.add(idx);
    }
    if (status === 'dispatched') {
      allocDispatchedByIndex.set(idx, (allocDispatchedByIndex.get(idx) || 0) + qty);
    } else if (status === 'failed') {
      allocFailedByIndex.set(idx, (allocFailedByIndex.get(idx) || 0) + qty);
    } else if (status === 'cancelled') {
      allocCancelledByIndex.set(idx, (allocCancelledByIndex.get(idx) || 0) + qty);
    }
    if (status !== 'cancelled') {
      allocActiveTotalByIndex.set(idx, (allocActiveTotalByIndex.get(idx) || 0) + qty);
    }
  }

  const shipDispatchedByIndex = new Map();
  let hasShipmentException = false;
  for (const ship of shipments) {
    if (ship.status === 'exception') {
      hasShipmentException = true;
      continue;
    }
    const shipItems = Array.isArray(ship.items)
      ? ship.items
      : safeJsonParse(ship.items_json, []);
    for (const sItem of shipItems) {
      const idx = Number(sItem.orderItemIndex);
      const qty = Number(sItem.quantity || 0);
      if (!expectedByIndex.has(idx)) {
        unknownIndices.add(idx);
      }
      shipDispatchedByIndex.set(idx, (shipDispatchedByIndex.get(idx) || 0) + qty);
    }
  }

  const hasExternalFailure = externalOrders.some((eo) => eo.status === 'failed');
  let hasPartialFailure = hasExternalFailure || hasShipmentException;
  let hasQuantityMismatch = unknownIndices.size > 0;

  let dispatchedTotal = 0;
  let failedTotal = 0;
  let cancelledTotal = 0;
  let everyLineFullyDispatched = expectedByIndex.size > 0;

  const perItem = [];
  for (const [idx, expectedQty] of [...expectedByIndex.entries()].sort((a, b) => a[0] - b[0])) {
    const allocDisp = allocDispatchedByIndex.get(idx) || 0;
    const shipDisp = shipDispatchedByIndex.get(idx) || 0;
    const failedQty = allocFailedByIndex.get(idx) || 0;
    const cancelledQty = allocCancelledByIndex.get(idx) || 0;
    const activeAllocQty = allocActiveTotalByIndex.get(idx) || 0;

    // Avoid double-counting when both lineAllocations and shipments report the same dispatched units.
    const dispatchedQty = Math.max(allocDisp, shipDisp);

    if (failedQty > 0) hasPartialFailure = true;
    if (
      dispatchedQty > expectedQty ||
      allocDisp > expectedQty ||
      shipDisp > expectedQty ||
      activeAllocQty > expectedQty
    ) {
      hasQuantityMismatch = true;
    }
    if (dispatchedQty !== expectedQty) {
      everyLineFullyDispatched = false;
    }

    dispatchedTotal += dispatchedQty;
    failedTotal += failedQty;
    cancelledTotal += cancelledQty;

    perItem.push({
      orderItemIndex: idx,
      expectedQuantity: expectedQty,
      dispatchedQuantity: dispatchedQty,
      failedQuantity: failedQty,
      cancelledQuantity: cancelledQty,
    });
  }

  const allDispatched =
    expectedTotal > 0 &&
    everyLineFullyDispatched &&
    dispatchedTotal === expectedTotal &&
    !hasQuantityMismatch &&
    !hasPartialFailure;

  const anyDispatched = dispatchedTotal > 0;
  const needsAttention = hasPartialFailure || hasQuantityMismatch;

  return {
    expectedTotal,
    dispatchedTotal,
    failedTotal,
    cancelledTotal,
    perItem,
    allDispatched,
    anyDispatched,
    hasPartialFailure,
    hasQuantityMismatch,
    needsAttention,
  };
}

function buildTrackingSummary(shipments = []) {
  const valid = shipments.filter((s) => s.status !== 'exception' && (s.carrier || s.tracking_number));
  if (!valid.length) return '';
  const summary = valid
    .map((s) => {
      const parts = [s.carrier, s.tracking_number].filter(Boolean);
      return parts.join(' ');
    })
    .filter(Boolean)
    .join('; ');
  return safeExcerpt(summary, 500) || '';
}

function shapeExternalOrder(row, allocations = []) {
  return {
    id: row.id,
    submissionId: row.submission_id,
    connectionId: row.connection_id,
    externalOrderId: row.external_order_id,
    status: row.status,
    rawProviderStatus: row.raw_provider_status || null,
    rawPayloadExcerpt: row.raw_payload_excerpt || null,
    createdAt: toIsoOrNull(row.created_at),
    updatedAt: toIsoOrNull(row.updated_at),
    lineAllocations: allocations.map((a) => ({
      id: a.id,
      orderItemIndex: Number(a.order_item_index),
      quantity: Number(a.quantity),
      status: a.status,
      rawStatus: a.raw_status || null,
      updatedAt: toIsoOrNull(a.updated_at),
    })),
  };
}

function shapeShipment(row) {
  let trackingUrl = null;
  if (row.tracking_url) {
    try {
      trackingUrl = normalizeTrackingUrl(row.tracking_url);
    } catch {
      trackingUrl = null;
    }
  }
  return {
    id: row.id,
    submissionId: row.submission_id,
    externalOrderRef: row.external_order_ref || null,
    externalShipmentId: row.external_shipment_id,
    carrier: row.carrier,
    trackingNumber: row.tracking_number,
    trackingUrl,
    status: row.status,
    shippedAt: toIsoOrNull(row.shipped_at),
    deliveredAt: toIsoOrNull(row.delivered_at),
    items: safeJsonParse(row.items_json, []),
    updatedAt: toIsoOrNull(row.updated_at),
  };
}

/**
 * Buyer-safe shipment view: exposes carrier, tracking number, validated https://
 * tracking URL, status, timestamps, and shipped item quantities. Strips internal
 * IDs, submission IDs, external order refs, raw statuses, and costs.
 */
function shapeCustomerShipment(row) {
  let trackingUrl = null;
  if (row.tracking_url) {
    try {
      trackingUrl = normalizeTrackingUrl(row.tracking_url);
    } catch {
      trackingUrl = null;
    }
  }
  return {
    carrier: row.carrier,
    trackingNumber: row.tracking_number,
    trackingUrl,
    status: row.status,
    shippedAt: toIsoOrNull(row.shipped_at),
    deliveredAt: toIsoOrNull(row.delivered_at),
    items: safeJsonParse(row.items_json, []).map((item) => ({
      orderItemIndex: Number(item.orderItemIndex),
      quantity: Number(item.quantity),
    })),
  };
}

/**
 * Single idempotent transactional state projector shared by inbound webhooks
 * (printLabWebhook.js) and authoritative status polls (labSubmissions.reconcileOne).
 *
 * Strictly billing-isolated: never imports or mutates invoices, invoice line
 * items, payments, or retail totals.
 */
async function projectSubmissionState(tx, {
  submission,
  order,
  connection,
  source = 'poll',
  eventId = null,
  eventType = null,
  occurredAt = null,
  payloadSha256 = null,
  desiredStatus = null,
  externalOrders = [],
  shipments = [],
  rawProviderStatus = null,
  reason = null,
  providerSubmissionRef = null,
  rejectionCode = null,
  rejectionMessage = null,
  reconcilePatch = null,
}) {
  const receivedAt = nowIso();
  const effectiveOccurredAt = toIsoOrNull(occurredAt) || receivedAt;

  // 1. Atomically reserve (connection_id, event_id) at the start of the
  // transaction using ON CONFLICT DO NOTHING so concurrent duplicates never
  // abort a PostgreSQL transaction (25P02) or leave partial SQLite writes.
  let reservedEventRowId = null;
  if (source === 'webhook' && eventId) {
    reservedEventRowId = crypto.randomUUID();
    await tx('print_lab_webhook_events')
      .insert({
        id: reservedEventRowId,
        connection_id: connection.id,
        event_id: eventId,
        submission_id: submission.id,
        event_type: eventType || 'order.updated',
        occurred_at: effectiveOccurredAt,
        received_at: receivedAt,
        payload_sha256: payloadSha256 || '',
        outcome: 'pending',
      })
      .onConflict(['connection_id', 'event_id'])
      .ignore();
    const reserved = await tx('print_lab_webhook_events')
      .where({ id: reservedEventRowId })
      .first('id');
    if (!reserved) {
      return {
        duplicate: true,
        outcome: 'duplicate',
        submission,
        order,
        regressionIgnored: false,
        coverage: null,
      };
    }
  }

  // Check if webhook arrived strictly out-of-order relative to the latest applied event.
  let olderThanLatestApplied = false;
  if (source === 'webhook' && occurredAt) {
    const latestApplied = await tx('print_lab_webhook_events')
      .where({ submission_id: submission.id, outcome: 'applied' })
      .orderBy('occurred_at', 'desc')
      .first();
    if (latestApplied && toMs(effectiveOccurredAt) < toMs(latestApplied.occurred_at)) {
      olderThanLatestApplied = true;
    }
  }

  const eventMappedStatus = source === 'webhook' ? mapEventTypeToSubmissionStatus(eventType) : null;
  const candidateStatus = desiredStatus || eventMappedStatus;
  let regressionIgnored = false;
  const diagnostics = [];

  // Early check: if a pure status webhook proposes a regression (e.g. submission.accepted
  // after shipment.created / dispatched) or is strictly older than an applied event with a
  // regressive status, record 'ignored' without mutating submission/order/tracking state.
  if (candidateStatus && isSubmissionStatusRegression(submission.status, candidateStatus)) {
    regressionIgnored = true;
    diagnostics.push(`Ignored stale connector status regression ("${submission.status}" -> "${candidateStatus}")`);
  }

  const finalizeEvent = async (outcome) => {
    if (source !== 'webhook' || !reservedEventRowId) return;
    await tx('print_lab_webhook_events')
      .where({ id: reservedEventRowId })
      .update({ outcome });
  };

  // If this webhook is purely older + regressive and carries no new advancing data, short-circuit cleanly.
  if (
    source === 'webhook' &&
    regressionIgnored &&
    olderThanLatestApplied &&
    (!Array.isArray(shipments) || shipments.length === 0)
  ) {
    await finalizeEvent('ignored');
    await log(
      'print_lab_webhook_ignored',
      {
        orderId: submission.order_id,
        submissionId: submission.id,
        connectionId: connection.id,
        eventId,
        eventType,
        fromStatus: submission.status,
        ignoredStatus: candidateStatus,
      },
      order?.event_id ?? null,
      { type: 'system', id: null },
      tx
    );
    return {
      outcome: 'ignored',
      submission,
      order,
      regressionIgnored: true,
      coverage: null,
    };
  }

  // 2. Project external orders & line allocations monotonically.
  let anySubRecordMutated = false;
  const externalOrderIdToRef = new Map();
  const existingExtOrders = await tx('print_lab_external_orders')
    .where({ submission_id: submission.id });
  for (const eo of existingExtOrders) {
    externalOrderIdToRef.set(eo.external_order_id, eo.id);
  }

  for (const eo of (Array.isArray(externalOrders) ? externalOrders : [])) {
    const existingEo = await tx('print_lab_external_orders')
      .where({ connection_id: connection.id, external_order_id: eo.externalOrderId })
      .first();

    let extOrderRef;
    if (existingEo) {
      if (existingEo.submission_id !== submission.id) {
        diagnostics.push(`Skipped external order "${eo.externalOrderId}" bound to a different submission`);
        regressionIgnored = true;
        continue;
      }
      extOrderRef = existingEo.id;
      externalOrderIdToRef.set(eo.externalOrderId, extOrderRef);

      if (isExternalOrderRegression(existingEo.status, eo.status)) {
        regressionIgnored = true;
        diagnostics.push(
          `Ignored external order "${eo.externalOrderId}" regression ("${existingEo.status}" -> "${eo.status}")`
        );
      } else {
        const excerpt = redactExternalOrderExcerpt(eo, reason);
        await tx('print_lab_external_orders')
          .where({ id: existingEo.id })
          .update({
            status: eo.status,
            raw_provider_status: safeExcerpt(eo.rawProviderStatus, 200),
            raw_payload_excerpt: excerpt,
            updated_at: receivedAt,
          });
        anySubRecordMutated = true;
      }
    } else {
      extOrderRef = crypto.randomUUID();
      await tx('print_lab_external_orders').insert({
        id: extOrderRef,
        submission_id: submission.id,
        connection_id: connection.id,
        external_order_id: eo.externalOrderId,
        status: eo.status,
        raw_provider_status: safeExcerpt(eo.rawProviderStatus, 200),
        raw_payload_excerpt: redactExternalOrderExcerpt(eo, reason),
        created_at: receivedAt,
        updated_at: receivedAt,
      });
      externalOrderIdToRef.set(eo.externalOrderId, extOrderRef);
      anySubRecordMutated = true;
    }

    // Line allocations for this external order.
    for (const alloc of (Array.isArray(eo.lineAllocations) ? eo.lineAllocations : [])) {
      const existingAlloc = await tx('print_lab_line_allocations')
        .where({ external_order_ref: extOrderRef, order_item_index: alloc.orderItemIndex })
        .first();
      if (existingAlloc) {
        if (isLineAllocationRegression(existingAlloc.status, alloc.status)) {
          regressionIgnored = true;
          diagnostics.push(
            `Ignored line allocation ${alloc.orderItemIndex} regression ("${existingAlloc.status}" -> "${alloc.status}")`
          );
          continue;
        }
        const nextRawStatus = safeExcerpt(alloc.rawStatus, 128);
        if (
          existingAlloc.status === alloc.status &&
          Number(existingAlloc.quantity) === Number(alloc.quantity) &&
          (existingAlloc.raw_status || null) === (nextRawStatus || null)
        ) {
          continue;
        }
        await tx('print_lab_line_allocations')
          .where({ id: existingAlloc.id })
          .update({
            quantity: alloc.quantity,
            status: alloc.status,
            raw_status: nextRawStatus,
            updated_at: receivedAt,
          });
        anySubRecordMutated = true;
      } else {
        await tx('print_lab_line_allocations').insert({
          id: crypto.randomUUID(),
          submission_id: submission.id,
          external_order_ref: extOrderRef,
          order_item_index: alloc.orderItemIndex,
          quantity: alloc.quantity,
          status: alloc.status,
          raw_status: safeExcerpt(alloc.rawStatus, 128),
          updated_at: receivedAt,
        });
        anySubRecordMutated = true;
      }
    }
  }

  // 3. Project shipments monotonically with strict https:// tracking URL check.
  for (const ship of (Array.isArray(shipments) ? shipments : [])) {
    const validatedTrackingUrl = normalizeTrackingUrl(ship.trackingUrl);
    const extOrderRef = ship.externalOrderId
      ? (externalOrderIdToRef.get(ship.externalOrderId) || null)
      : null;

    const existingShip = await tx('print_lab_shipments')
      .where({ submission_id: submission.id, external_shipment_id: ship.externalShipmentId })
      .first();

    if (existingShip) {
      if (isShipmentRegression(existingShip.status, ship.status)) {
        regressionIgnored = true;
        diagnostics.push(
          `Ignored shipment "${ship.externalShipmentId}" regression ("${existingShip.status}" -> "${ship.status}")`
        );
        continue;
      }
      await tx('print_lab_shipments')
        .where({ id: existingShip.id })
        .update({
          external_order_ref: extOrderRef || existingShip.external_order_ref || null,
          carrier: safeExcerpt(ship.carrier, 120) || existingShip.carrier,
          tracking_number: safeExcerpt(ship.trackingNumber, 200) || existingShip.tracking_number,
          tracking_url: validatedTrackingUrl ?? existingShip.tracking_url ?? null,
          status: ship.status,
          shipped_at: toIsoOrNull(ship.shippedAt) || existingShip.shipped_at || null,
          delivered_at: toIsoOrNull(ship.deliveredAt) || existingShip.delivered_at || null,
          items_json: JSON.stringify(ship.items || []),
          updated_at: receivedAt,
        });
      anySubRecordMutated = true;
    } else {
      await tx('print_lab_shipments').insert({
        id: crypto.randomUUID(),
        submission_id: submission.id,
        external_order_ref: extOrderRef,
        external_shipment_id: ship.externalShipmentId,
        carrier: safeExcerpt(ship.carrier, 120) || '',
        tracking_number: safeExcerpt(ship.trackingNumber, 200) || '',
        tracking_url: validatedTrackingUrl,
        status: ship.status,
        shipped_at: toIsoOrNull(ship.shippedAt),
        delivered_at: toIsoOrNull(ship.deliveredAt),
        items_json: JSON.stringify(ship.items || []),
        updated_at: receivedAt,
      });
      anySubRecordMutated = true;
    }
  }

  // 4. Recompute dispatch coverage from persisted state inside tx.
  const [persistedExtOrders, persistedAllocs, persistedShipments] = await Promise.all([
    tx('print_lab_external_orders').where({ submission_id: submission.id }),
    tx('print_lab_line_allocations').where({ submission_id: submission.id }),
    tx('print_lab_shipments').where({ submission_id: submission.id }),
  ]);

  const snapshot = parse(order?.snapshot);
  const coverage = computeDispatchCoverage(snapshot, persistedAllocs, persistedShipments, persistedExtOrders);

  // 5. Derive next submission status monotonically.
  let nextStatus = submission.status;
  if (!TERMINAL_SUBMISSION_STATUSES.includes(submission.status)) {
    if (coverage.allDispatched && submission.status !== 'dispatched') {
      nextStatus = 'dispatched';
    } else if (coverage.anyDispatched && !['dispatched', 'partially_dispatched'].includes(submission.status)) {
      nextStatus = 'partially_dispatched';
    } else if (candidateStatus && !isSubmissionStatusRegression(submission.status, candidateStatus)) {
      if (candidateStatus === 'dispatched' && !coverage.allDispatched) {
        // Never mark dispatched unless 100% of snapshot item quantities are accounted for.
        if (coverage.anyDispatched && submission.status !== 'partially_dispatched') {
          nextStatus = 'partially_dispatched';
        } else if (['submitting', 'uncertain', 'queued'].includes(submission.status)) {
          nextStatus = 'accepted';
        }
        diagnostics.push(
          `Connector reported dispatched (${coverage.dispatchedTotal}/${coverage.expectedTotal} dispatched); holding parent order open`
        );
      } else {
        nextStatus = candidateStatus;
      }
    }
  }

  const statusChanged = nextStatus !== submission.status;
  const isTerminalNow = TERMINAL_SUBMISSION_STATUSES.includes(nextStatus);
  const patch = {
    ...(reconcilePatch || {}),
  };

  if (statusChanged) {
    patch.status = nextStatus;
  }
  if (providerSubmissionRef && !submission.provider_submission_ref) {
    patch.provider_submission_ref = safeExcerpt(providerSubmissionRef, 200);
  }
  if (
    !submission.submitted_at &&
    ['queued', 'accepted', 'partially_dispatched', 'dispatched', 'cancel_requested', 'cancel_refused', 'cancelled'].includes(nextStatus)
  ) {
    patch.submitted_at = receivedAt;
  }
  if (
    !submission.accepted_at &&
    ['accepted', 'partially_dispatched', 'dispatched'].includes(nextStatus)
  ) {
    patch.accepted_at = receivedAt;
  }
  if (isTerminalNow) {
    patch.closed_at = submission.closed_at || receivedAt;
    patch.next_reconcile_at = null;
    await artworkGrants.revokeForSubmission(tx, submission.id, receivedAt);
  } else if (nextStatus === 'dispatched') {
    patch.closed_at = submission.closed_at || receivedAt;
    patch.next_reconcile_at = null;
  }

  // Set safe diagnostic last_error without erasing actionable error messages on clean updates.
  if (nextStatus === 'rejected' && (statusChanged || rejectionCode || rejectionMessage || reason || rawProviderStatus)) {
    patch.last_error = safeExcerpt(
      rejectionCode || rejectionMessage
        ? `${rejectionCode || 'REJECTED'}: ${rejectionMessage || reason || 'Rejected by lab'}`
        : (reason || rawProviderStatus || submission.last_error || 'Rejected by lab'),
      500
    );
  } else if (nextStatus === 'cancel_refused' && (statusChanged || reason || rawProviderStatus)) {
    patch.last_error = safeExcerpt(reason || rawProviderStatus || submission.last_error || 'Lab refused cancellation', 500);
  } else if (candidateStatus === 'uncertain' && source === 'poll') {
    patch.last_error = safeExcerpt(rejectionMessage || rawProviderStatus || 'Lab reported failure', 500);
  } else if (coverage.needsAttention) {
    const attentionMsg = coverage.hasPartialFailure && coverage.hasQuantityMismatch
      ? 'Partial failure and item quantity mismatch detected; studio attention required'
      : coverage.hasPartialFailure
        ? 'One or more lab external orders or line allocations failed; studio attention required'
        : `Item quantity mismatch detected (${coverage.dispatchedTotal}/${coverage.expectedTotal} dispatched); studio attention required`;
    patch.last_error = safeExcerpt(attentionMsg, 500);
  } else if (diagnostics.length > 0 && !statusChanged && !anySubRecordMutated) {
    // Preserve any existing actionable error instead of overwriting it with a stale-regression note.
    if (!submission.last_error || submission.last_error.startsWith('Ignored stale connector status regression')) {
      patch.last_error = safeExcerpt(diagnostics[0], 500);
    }
  } else if (statusChanged && ['accepted', 'partially_dispatched', 'dispatched', 'cancelled'].includes(nextStatus)) {
    patch.last_error = null;
  }

  const outcome =
    source === 'webhook'
      ? (statusChanged || anySubRecordMutated ? 'applied' : 'ignored')
      : (regressionIgnored && !statusChanged && !anySubRecordMutated ? 'ignored' : 'applied');

  await finalizeEvent(outcome);

  if (Object.keys(patch).length > 0) {
    const whereClause = reconcilePatch && submission.claim
      ? { id: submission.id, claim: submission.claim }
      : { id: submission.id };
    await tx('print_lab_submissions').where(whereClause).update(patch);
  }

  // 6. Transition parent print_sales_orders to 'dispatched' ONLY when 100% of
  // snapshot item quantities are accounted for as dispatched.
  let updatedOrder = order;
  if (
    coverage.allDispatched &&
    order &&
    order.status === 'accepted' &&
    !order.purged_at
  ) {
    const trackingSummary = buildTrackingSummary(persistedShipments);
    const orderPatch = {
      status: 'dispatched',
      dispatched_at: order.dispatched_at || receivedAt,
      closed_at: order.closed_at || receivedAt,
      ...(!order.tracking && trackingSummary ? { tracking: trackingSummary } : {}),
    };
    await tx('print_sales_orders').where({ id: order.id, status: 'accepted' }).update(orderPatch);
    updatedOrder = await tx('print_sales_orders').where({ id: order.id }).first();
    await log(
      'print_order_dispatched_via_lab',
      {
        orderId: order.id,
        submissionId: submission.id,
        source,
        dispatchedTotal: coverage.dispatchedTotal,
        expectedTotal: coverage.expectedTotal,
      },
      order.event_id,
      { type: 'system', id: null },
      tx
    );
  }

  if (source === 'webhook' && outcome === 'ignored') {
    await log(
      'print_lab_webhook_ignored',
      {
        orderId: submission.order_id,
        submissionId: submission.id,
        connectionId: connection.id,
        eventId,
        eventType,
        fromStatus: submission.status,
        ignoredStatus: candidateStatus,
        reason: diagnostics[0] || 'No forward state change',
      },
      order?.event_id ?? null,
      { type: 'system', id: null },
      tx
    );
  } else if (source === 'webhook') {
    await log(
      'print_lab_webhook_applied',
      {
        orderId: submission.order_id,
        submissionId: submission.id,
        connectionId: connection.id,
        eventId,
        eventType,
        fromStatus: submission.status,
        toStatus: nextStatus,
      },
      order?.event_id ?? null,
      { type: 'system', id: null },
      tx
    );
  } else if (source === 'poll' && regressionIgnored && !statusChanged && !anySubRecordMutated) {
    await log(
      'print_lab_submission_regression_ignored',
      {
        orderId: submission.order_id,
        submissionId: submission.id,
        fromStatus: submission.status,
        ignoredStatus: candidateStatus,
      },
      order?.event_id ?? null,
      { type: 'system', id: null },
      tx
    );
  } else if (source === 'poll') {
    await log(
      'print_lab_submission_reconciled',
      {
        orderId: submission.order_id,
        submissionId: submission.id,
        fromStatus: submission.status,
        toStatus: nextStatus,
        ...(patch.provider_submission_ref ? { providerSubmissionRef: patch.provider_submission_ref } : {}),
      },
      order?.event_id ?? null,
      { type: 'system', id: null },
      tx
    );
  }

  if (diagnostics.length > 0) {
    logger.warn('Print lab event diagnostic', {
      source,
      submissionId: submission.id,
      connectionId: connection.id,
      diagnostic: diagnostics[0],
    });
  }

  const updatedSubmission = await tx('print_lab_submissions').where({ id: submission.id }).first();
  return {
    outcome,
    submission: updatedSubmission,
    order: updatedOrder,
    regressionIgnored,
    coverage,
  };
}

/**
 * Loads tracking rows (external orders, line allocations, shipments) for one or
 * more submission IDs in batched queries.
 */
async function loadTrackingForSubmissions(db, submissionIds) {
  const ids = [...new Set((submissionIds || []).filter(Boolean))];
  const bySubmission = new Map();
  if (ids.length === 0) return bySubmission;

  const [extOrders, allocations, shipments] = await Promise.all([
    db('print_lab_external_orders').whereIn('submission_id', ids).orderBy('created_at', 'asc'),
    db('print_lab_line_allocations').whereIn('submission_id', ids).orderBy('order_item_index', 'asc'),
    db('print_lab_shipments').whereIn('submission_id', ids).orderBy('updated_at', 'asc'),
  ]);

  const allocByExtRef = new Map();
  const rawAllocsBySub = new Map();
  for (const a of allocations) {
    if (!allocByExtRef.has(a.external_order_ref)) allocByExtRef.set(a.external_order_ref, []);
    allocByExtRef.get(a.external_order_ref).push(a);
    if (!rawAllocsBySub.has(a.submission_id)) rawAllocsBySub.set(a.submission_id, []);
    rawAllocsBySub.get(a.submission_id).push(a);
  }

  const rawExtBySub = new Map();
  for (const eo of extOrders) {
    if (!rawExtBySub.has(eo.submission_id)) rawExtBySub.set(eo.submission_id, []);
    rawExtBySub.get(eo.submission_id).push(eo);
  }

  const rawShipBySub = new Map();
  for (const sh of shipments) {
    if (!rawShipBySub.has(sh.submission_id)) rawShipBySub.set(sh.submission_id, []);
    rawShipBySub.get(sh.submission_id).push(sh);
  }

  for (const id of ids) {
    const rawEos = rawExtBySub.get(id) || [];
    const rawAllocs = rawAllocsBySub.get(id) || [];
    const rawShips = rawShipBySub.get(id) || [];
    bySubmission.set(id, {
      rawExternalOrders: rawEos,
      rawAllocations: rawAllocs,
      rawShipments: rawShips,
      externalOrders: rawEos.map((eo) => shapeExternalOrder(eo, allocByExtRef.get(eo.id) || [])),
      shipments: rawShips.map(shapeShipment),
      customerShipments: rawShips.map(shapeCustomerShipment),
    });
  }

  return bySubmission;
}

/**
 * Loads batched API fulfilment summaries keyed by order_id. Orders with zero
 * print_lab_submissions rows are omitted so manual orders remain untouched.
 */
async function loadOrderLabSummaries(db, orderRows) {
  const rows = Array.isArray(orderRows) ? orderRows : [];
  const orderIds = rows.map((r) => r.id).filter(Boolean);
  const summaries = new Map();
  if (orderIds.length === 0) return summaries;

  const hasTable = await db.schema.hasTable('print_lab_submissions');
  if (!hasTable) return summaries;

  const submissions = await db('print_lab_submissions')
    .whereIn('order_id', orderIds)
    .orderBy('created_at', 'desc');
  if (submissions.length === 0) return summaries;

  const connectionIds = [...new Set(submissions.map((s) => s.connection_id))];
  const connections = await db('print_lab_connections')
    .whereIn('id', connectionIds)
    .select('id', 'name', 'mode', 'status', 'capabilities_json');
  const connById = new Map(connections.map((c) => [c.id, c]));

  const trackingBySub = await loadTrackingForSubmissions(db, submissions.map((s) => s.id));
  const subsByOrder = new Map();
  for (const sub of submissions) {
    if (!subsByOrder.has(sub.order_id)) subsByOrder.set(sub.order_id, []);
    subsByOrder.get(sub.order_id).push(sub);
  }

  for (const order of rows) {
    const orderSubs = subsByOrder.get(order.id);
    if (!orderSubs || orderSubs.length === 0) continue;

    const snapshot = parse(order.snapshot);
    const activeSub = orderSubs.find((s) => !TERMINAL_SUBMISSION_STATUSES.includes(s.status)) || orderSubs[0];
    const activeTracking = trackingBySub.get(activeSub.id) || {
      rawExternalOrders: [],
      rawAllocations: [],
      rawShipments: [],
      externalOrders: [],
      shipments: [],
      customerShipments: [],
    };
    const activeCoverage = computeDispatchCoverage(
      snapshot,
      activeTracking.rawAllocations,
      activeTracking.rawShipments,
      activeTracking.rawExternalOrders
    );

    const shapedSubs = orderSubs.map((s) => {
      const conn = connById.get(s.connection_id);
      const caps = safeJsonParse(conn?.capabilities_json, null);
      const tracking = trackingBySub.get(s.id) || {
        rawExternalOrders: [],
        rawAllocations: [],
        rawShipments: [],
        externalOrders: [],
        shipments: [],
        customerShipments: [],
      };
      const cov = computeDispatchCoverage(
        snapshot,
        tracking.rawAllocations,
        tracking.rawShipments,
        tracking.rawExternalOrders
      );
      const needsAttention =
        s.status === 'uncertain' ||
        (s.status === 'submitting' && !s.claim) ||
        s.status === 'cancel_refused' ||
        Number(s.reconcile_attempts) >= 8 ||
        cov.needsAttention;
      return {
        id: s.id,
        connectionId: s.connection_id,
        connectionName: conn?.name || null,
        connectionStatus: conn?.status || null,
        canCancel: Boolean(caps?.capabilities?.cancel),
        mode: s.mode,
        status: s.status,
        quoteCurrency: s.quote_currency,
        quoteTotalMinor: Number(s.quote_total_minor),
        providerSubmissionRef: s.provider_submission_ref || null,
        lastError: s.last_error || null,
        reconcileAttempts: Number(s.reconcile_attempts || 0),
        needsAttention,
        createdAt: toIsoOrNull(s.created_at),
        submittedAt: toIsoOrNull(s.submitted_at),
        acceptedAt: toIsoOrNull(s.accepted_at),
        closedAt: toIsoOrNull(s.closed_at),
        externalOrders: tracking.externalOrders,
        shipments: tracking.shipments,
        dispatchCoverage: cov,
      };
    });

    const latestShaped = shapedSubs.find((s) => s.id === activeSub.id) || shapedSubs[0];
    const allCustomerShipments = orderSubs.flatMap(
      (s) => (trackingBySub.get(s.id)?.customerShipments || [])
    );

    summaries.set(order.id, {
      latestStatus: latestShaped.status,
      mode: latestShaped.mode,
      connectionStatus: latestShaped.connectionStatus,
      needsAttention: latestShaped.needsAttention,
      dispatchCoverage: activeCoverage,
      submissions: shapedSubs,
      shipments: latestShaped.shipments,
      customerShipments: allCustomerShipments,
    });
  }

  return summaries;
}

module.exports = {
  TERMINAL_SUBMISSION_STATUSES,
  EXTERNAL_ORDER_RANK,
  LINE_ALLOCATION_RANK,
  SHIPMENT_RANK,
  SUBMISSION_RANK,
  normalizeTrackingUrl,
  redactExternalOrderExcerpt,
  isExternalOrderRegression,
  isLineAllocationRegression,
  isShipmentRegression,
  isSubmissionStatusRegression,
  mapEventTypeToSubmissionStatus,
  mapConnectorPollStatus,
  computeDispatchCoverage,
  buildTrackingSummary,
  shapeExternalOrder,
  shapeShipment,
  shapeCustomerShipment,
  projectSubmissionState,
  loadTrackingForSubmissions,
  loadOrderLabSummaries,
};
