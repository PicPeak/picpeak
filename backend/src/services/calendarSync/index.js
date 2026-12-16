'use strict';
/**
 * Provider-agnostic real-time two-way calendar sync for client booking (#2405).
 *
 * Drivers plug into `PROVIDERS` (PR 1 ships `caldav`; Google / Microsoft OAuth
 * drivers slot into the same interface without touching `bookingService.js`).
 *
 * Availability design:
 *   - Public slot browsing (`live: false`) uses a short hot cache (30s) with
 *     single-flight deduplication so browsing feels snappy and external servers
 *     aren't hammered by concurrent visitors.
 *   - Booking submit & admin accept (`live: true`) bypass the cache and run a
 *     real-time external check BEFORE entering the DB transaction lock so
 *     double-bookings are prevented without holding SQLite/PG locks across I/O.
 *   - Fail-closed connections block the queried window when unreachable so an
 *     outage never exposes unverified slots.
 *   - Self-event loop prevention strips PicPeak's own written-back booking UIDs
 *     when re-checking availability.
 */

const { db } = require('../../database/db');
const logger = require('../../utils/logger');
const { AppError } = require('../../utils/errors');
const { createSecretBox } = require('../../utils/secretBox');
const { toStoredTimestamp, toIso } = require('../../utils/dateNormalize');
const { isTruthyFlag } = require('../../utils/lineItemTotals');
const caldavProvider = require('./caldavProvider');

const PROVIDERS = Object.freeze({
  caldav: caldavProvider,
});
const WRITE_BACK_MODES = Object.freeze(['off', 'accepted', 'pending']);

const HOT_CACHE_TTL_MS = 30 * 1000;
const hotCache = new Map(); // cacheKey -> { expiresAt, intervals }
const inFlight = new Map(); // cacheKey -> Promise<intervals>

const secretBox = createSecretBox({
  envKey: 'CALENDAR_SYNC_SECRET_KEY',
  salt: 'picpeak-calendar-sync-v1',
  label: 'calendarSync',
  memoize: true,
});

function ts(value = new Date()) {
  return toStoredTimestamp(value);
}

function getProvider(providerId) {
  const drv = PROVIDERS[providerId];
  if (!drv) throw new AppError(`Unsupported calendar provider '${providerId}'`, 400, 'CALENDAR_PROVIDER_UNSUPPORTED');
  return drv;
}

function decryptCredentials(row) {
  if (!row.credentials_encrypted) return {};
  try {
    return JSON.parse(secretBox.decryptSecret(row.credentials_encrypted));
  } catch (err) {
    logger.error('Failed to decrypt calendar connection credentials', { connectionId: row.id, err: err.message });
    throw new AppError('Stored calendar credentials could not be decrypted. Re-enter the password in Bookings → Calendars.', 500, 'CALENDAR_CREDENTIALS_UNREADABLE');
  }
}

function runtimeConnection(row, overrideCredentials = null) {
  const creds = overrideCredentials || decryptCredentials(row);
  return {
    id: row.id,
    provider: row.provider,
    name: row.name,
    serverUrl: row.server_url,
    username: row.username,
    password: creds.password ?? null,
    allowPrivateNetwork: isTruthyFlag(row.allow_private_network),
    failClosed: isTruthyFlag(row.fail_closed),
    writeBackMode: row.write_back_mode || 'accepted',
  };
}

function sanitizeSyncError(err) {
  if (err && (err instanceof AppError || err.isOperational === true)) {
    const msg = String(err.message || '').trim();
    if (msg) return msg.slice(0, 500);
  }
  return 'External calendar sync failed. Check server logs for details.';
}

function invalidateCache(connectionId = null) {
  if (connectionId == null) {
    hotCache.clear();
    return;
  }
  const prefix = `${connectionId}:`;
  for (const key of hotCache.keys()) {
    if (key.startsWith(prefix)) hotCache.delete(key);
  }
}

async function recordConnectionCheck(connectionId, errorMessage) {
  try {
    await db('booking_calendar_connections').where({ id: connectionId }).update({
      last_check_at: ts(new Date()),
      last_error: errorMessage || null,
      updated_at: ts(new Date()),
    });
  } catch (err) {
    logger.warn('Could not update calendar connection check status', { connectionId, err: err.message });
  }
}

async function queryCalendarIntervals(connRow, calRow, from, to, timezone, { live = false } = {}) {
  const fromMs = (from instanceof Date ? from : new Date(from)).getTime();
  const toMs = (to instanceof Date ? to : new Date(to)).getTime();
  // Bucket key to minute precision so identical slot-page fetches share cache.
  const key = `${connRow.id}:${calRow.id}:${Math.floor(fromMs / 60000)}:${Math.floor(toMs / 60000)}`;

  if (!live) {
    const cached = hotCache.get(key);
    if (cached && cached.expiresAt > Date.now()) return cached.intervals;
    if (inFlight.has(key)) return inFlight.get(key);
  }

  const provider = getProvider(connRow.provider);
  const runtime = runtimeConnection(connRow);
  const calendar = {
    id: calRow.id,
    externalId: calRow.external_id,
    displayName: calRow.display_name,
    readOnly: isTruthyFlag(calRow.read_only),
  };

  const work = (async () => {
    try {
      const intervals = await provider.fetchBusyIntervals(runtime, calendar, new Date(fromMs), new Date(toMs), {
        fallbackTimezone: timezone,
      });
      hotCache.set(key, { expiresAt: Date.now() + HOT_CACHE_TTL_MS, intervals });
      return intervals;
    } finally {
      if (!live && inFlight.get(key) === work) inFlight.delete(key);
    }
  })();

  if (!live) inFlight.set(key, work);
  return work;
}

/**
 * Fetch busy intervals across all enabled conflict-checking external calendars.
 *
 * Returns `Array<{ start: number, end: number }>` (ms timestamps) ready to
 * merge into `bookingService.busyIntervals()`.
 */
async function fetchExternalBusyIntervals(from, to, timezone, {
  live = false,
  excludeUids = [],
  conn = db,
} = {}) {
  if (!(await conn.schema.hasTable('booking_calendar_connections'))) return [];
  const connections = await conn('booking_calendar_connections').where({ enabled: true });
  if (!connections.length) return [];

  const connIds = connections.map((c) => c.id);
  const calendars = await conn('booking_external_calendars')
    .whereIn('connection_id', connIds)
    .where({ check_conflicts: true });
  if (!calendars.length) return [];

  // Self-event loop prevention: any event PicPeak itself wrote back for a
  // booking request is already tracked in `booking_requests` (so PicPeak's own
  // booking table decides whether that hold/accepted request blocks the slot,
  // and editing/accepting/declining never collides with its own remote copy).
  const ownUids = new Set(excludeUids.filter(Boolean));
  const trackedUids = await conn('booking_requests')
    .whereNotNull('external_event_uid')
    .pluck('external_event_uid');
  for (const uid of trackedUids) ownUids.add(uid);

  const calsByConn = new Map();
  for (const cal of calendars) {
    if (!calsByConn.has(cal.connection_id)) calsByConn.set(cal.connection_id, []);
    calsByConn.get(cal.connection_id).push(cal);
  }

  const fromMs = (from instanceof Date ? from : new Date(from)).getTime();
  const toMs = (to instanceof Date ? to : new Date(to)).getTime();
  const busy = [];

  await Promise.all(connections.map(async (connRow) => {
    const connCals = calsByConn.get(connRow.id) || [];
    if (!connCals.length) return;
    try {
      const results = await Promise.all(
        connCals.map((calRow) => queryCalendarIntervals(connRow, calRow, from, to, timezone, { live })),
      );
      for (const list of results) {
        for (const item of list) {
          if (item.uid && ownUids.has(item.uid)) continue;
          busy.push({ start: item.start, end: item.end });
        }
      }
      // Update connection health asynchronously only on global handle (never inside caller trx).
      if (conn === db) void recordConnectionCheck(connRow.id, null);
    } catch (err) {
      const safeMsg = sanitizeSyncError(err);
      logger.warn('External calendar availability check failed', {
        connectionId: connRow.id, provider: connRow.provider, err: err.message,
      });
      if (conn === db) void recordConnectionCheck(connRow.id, safeMsg);
      if (isTruthyFlag(connRow.fail_closed)) {
        // Fail closed: block the entire queried window so unverified slots cannot be booked.
        busy.push({ start: fromMs, end: toMs });
      }
    }
  }));

  return busy;
}

// ---------------------------------------------------------------------
// Two-way write-back hooks (never throw into booking lifecycle)
// ---------------------------------------------------------------------

function bookingUid(request) {
  return request.external_event_uid || `picpeak-booking-${request.id}-${request.reference}@picpeak`;
}

function buildEventPayload(request, status) {
  const prefix = status === 'TENTATIVE' ? '[Hold] ' : '';
  const client = request.company ? `${request.name} (${request.company})` : request.name;
  const descParts = [
    `Booking reference: ${request.reference}`,
    `Client: ${client}`,
    `Email: ${request.email}`,
    request.phone ? `Phone: ${request.phone}` : null,
    request.message ? `\nNotes:\n${request.message}` : null,
  ].filter(Boolean);

  return {
    uid: bookingUid(request),
    href: request.external_event_href || null,
    etag: request.external_event_etag || null,
    summary: `${prefix}${request.service_name} — ${client}`,
    description: descParts.join('\n'),
    startsAt: new Date(request.starts_at),
    endsAt: new Date(request.ends_at),
    status,
    bookingId: request.id,
    reference: request.reference,
  };
}

async function resolveWriteTarget(request = null) {
  if (!(await db.schema.hasTable('booking_external_calendars'))) return null;

  // If this request was already written to a specific calendar, keep updating it.
  if (request?.external_calendar_id) {
    const row = await db('booking_external_calendars as cal')
      .join('booking_calendar_connections as conn', 'conn.id', 'cal.connection_id')
      .where('cal.id', request.external_calendar_id)
      .where('conn.enabled', true)
      .select('cal.*', 'conn.provider', 'conn.name as conn_name', 'conn.server_url', 'conn.username',
        'conn.credentials_encrypted', 'conn.allow_private_network', 'conn.fail_closed', 'conn.write_back_mode')
      .first();
    if (row) return row;
  }

  return db('booking_external_calendars as cal')
    .join('booking_calendar_connections as conn', 'conn.id', 'cal.connection_id')
    .where('cal.write_target', true)
    .where('cal.read_only', false)
    .where('conn.enabled', true)
    .whereNot('conn.write_back_mode', 'off')
    .select('cal.*', 'conn.provider', 'conn.name as conn_name', 'conn.server_url', 'conn.username',
      'conn.credentials_encrypted', 'conn.allow_private_network', 'conn.fail_closed', 'conn.write_back_mode')
    .first();
}

function splitJoinedTarget(joined) {
  const connRow = {
    id: joined.connection_id,
    provider: joined.provider,
    name: joined.conn_name,
    server_url: joined.server_url,
    username: joined.username,
    credentials_encrypted: joined.credentials_encrypted,
    allow_private_network: joined.allow_private_network,
    fail_closed: joined.fail_closed,
    write_back_mode: joined.write_back_mode,
  };
  const cal = {
    id: joined.id,
    externalId: joined.external_id,
    displayName: joined.display_name,
    readOnly: isTruthyFlag(joined.read_only),
  };
  return { connRow, cal };
}

async function upsertBookingEvent(request, status) {
  const joined = await resolveWriteTarget(request);
  if (!joined) return null;
  if (status === 'TENTATIVE' && joined.write_back_mode !== 'pending') return null;
  if (status === 'CONFIRMED' && !['accepted', 'pending'].includes(joined.write_back_mode)) return null;

  const { connRow, cal } = splitJoinedTarget(joined);
  try {
    const provider = getProvider(connRow.provider);
    const result = await provider.upsertEvent(runtimeConnection(connRow), cal, buildEventPayload(request, status));
    await db('booking_requests').where({ id: request.id }).update({
      external_calendar_id: cal.id,
      external_event_uid: result.uid,
      external_event_href: result.href,
      external_event_etag: result.etag,
      external_sync_error: null,
      updated_at: ts(new Date()),
    });
    invalidateCache(connRow.id);
    await recordConnectionCheck(connRow.id, null);
    return result;
  } catch (err) {
    const safeMsg = sanitizeSyncError(err);
    logger.warn('Could not write booking event to external calendar', {
      requestId: request.id, connectionId: connRow.id, err: err.message,
    });
    await db('booking_requests').where({ id: request.id }).update({
      external_sync_error: safeMsg,
      updated_at: ts(new Date()),
    }).catch(() => {});
    await recordConnectionCheck(connRow.id, safeMsg);
    return null;
  }
}

async function syncBookingCreated(request) {
  if (!request || request.status !== 'pending') return null;
  return upsertBookingEvent(request, 'TENTATIVE');
}

async function syncBookingAccepted(request) {
  if (!request) return null;
  return upsertBookingEvent(request, 'CONFIRMED');
}

async function syncBookingRemoved(request) {
  if (!request || (!request.external_event_href && !request.external_event_uid)) return null;
  const joined = await resolveWriteTarget(request);
  if (!joined) return null;
  const { connRow, cal } = splitJoinedTarget(joined);
  try {
    const provider = getProvider(connRow.provider);
    await provider.deleteEvent(runtimeConnection(connRow), cal, {
      uid: request.external_event_uid,
      href: request.external_event_href,
      etag: request.external_event_etag,
    });
    await db('booking_requests').where({ id: request.id }).update({
      external_event_href: null,
      external_event_etag: null,
      external_sync_error: null,
      updated_at: ts(new Date()),
    });
    invalidateCache(connRow.id);
    return { deleted: true };
  } catch (err) {
    const safeMsg = sanitizeSyncError(err);
    logger.warn('Could not remove booking event from external calendar', {
      requestId: request.id, connectionId: connRow.id, err: err.message,
    });
    await db('booking_requests').where({ id: request.id }).update({
      external_sync_error: safeMsg,
      updated_at: ts(new Date()),
    }).catch(() => {});
    return null;
  }
}

// ---------------------------------------------------------------------
// Admin connection management
// ---------------------------------------------------------------------

function transformCalendar(c) {
  return {
    id: c.id,
    connectionId: c.connection_id,
    externalId: c.external_id,
    displayName: c.display_name,
    color: c.color || null,
    checkConflicts: isTruthyFlag(c.check_conflicts),
    writeTarget: isTruthyFlag(c.write_target),
    readOnly: isTruthyFlag(c.read_only),
  };
}

function transformConnection(row, calendars = []) {
  return {
    id: row.id,
    provider: row.provider,
    name: row.name,
    serverUrl: row.server_url || null,
    username: row.username || null,
    hasCredentials: Boolean(row.credentials_encrypted),
    allowPrivateNetwork: isTruthyFlag(row.allow_private_network),
    enabled: isTruthyFlag(row.enabled),
    failClosed: isTruthyFlag(row.fail_closed),
    writeBackMode: row.write_back_mode || 'accepted',
    lastCheckAt: toIso(row.last_check_at) || null,
    lastError: row.last_error || null,
    calendars: calendars.map(transformCalendar),
  };
}

async function listConnections() {
  const connections = await db('booking_calendar_connections').orderBy('id', 'asc');
  if (!connections.length) return [];
  const cals = await db('booking_external_calendars')
    .whereIn('connection_id', connections.map((c) => c.id))
    .orderBy('id', 'asc');
  const byConn = new Map();
  for (const cal of cals) {
    if (!byConn.has(cal.connection_id)) byConn.set(cal.connection_id, []);
    byConn.get(cal.connection_id).push(cal);
  }
  return connections.map((row) => transformConnection(row, byConn.get(row.id) || []));
}

async function getConnectionOut(id) {
  const row = await db('booking_calendar_connections').where({ id }).first();
  if (!row) throw new AppError('Calendar connection not found', 404);
  const cals = await db('booking_external_calendars').where({ connection_id: id }).orderBy('id', 'asc');
  return transformConnection(row, cals);
}

async function syncDiscoveredCalendars(trx, connectionId, discovered, { autoAssignWriteTarget = false } = {}) {
  const existing = await trx('booking_external_calendars').where({ connection_id: connectionId });
  const byExtId = new Map(existing.map((c) => [c.external_id, c]));
  const seen = new Set();
  const nowTs = ts(new Date());

  let hasAnyWriteTarget = Boolean(
    await trx('booking_external_calendars').where({ write_target: true }).first('id'),
  );

  for (const item of discovered) {
    seen.add(item.externalId);
    const prev = byExtId.get(item.externalId);
    if (prev) {
      await trx('booking_external_calendars').where({ id: prev.id }).update({
        display_name: item.displayName,
        color: item.color || null,
        read_only: Boolean(item.readOnly),
        write_target: item.readOnly ? false : isTruthyFlag(prev.write_target),
        ctag: item.ctag || null,
        updated_at: nowTs,
      });
    } else {
      const makeWriteTarget = autoAssignWriteTarget && !hasAnyWriteTarget && !item.readOnly;
      if (makeWriteTarget) hasAnyWriteTarget = true;
      await trx('booking_external_calendars').insert({
        connection_id: connectionId,
        external_id: item.externalId,
        display_name: item.displayName,
        color: item.color || null,
        check_conflicts: true,
        write_target: makeWriteTarget,
        read_only: Boolean(item.readOnly),
        ctag: item.ctag || null,
        created_at: nowTs,
        updated_at: nowTs,
      });
    }
  }

  // Remove calendars that no longer exist remotely.
  for (const prev of existing) {
    if (!seen.has(prev.external_id)) {
      await trx('booking_external_calendars').where({ id: prev.id }).del();
    }
  }
}

async function createConnection(input, adminId = null) {
  const providerId = String(input.provider || 'caldav').trim().toLowerCase();
  const provider = getProvider(providerId);
  const name = String(input.name || '').trim().slice(0, 120);
  if (!name) throw new AppError('Calendar connection name is required', 400, 'VALIDATION');

  const serverUrl = String(input.serverUrl || '').trim();
  const username = String(input.username || '').trim();
  const password = String(input.password || '');
  if (!serverUrl || !username || !password) {
    throw new AppError('Server URL, username, and password are required', 400, 'VALIDATION');
  }
  const writeBackMode = WRITE_BACK_MODES.includes(input.writeBackMode) ? input.writeBackMode : 'accepted';
  const allowPrivateNetwork = Boolean(input.allowPrivateNetwork);
  const failClosed = input.failClosed !== undefined ? Boolean(input.failClosed) : true;

  // Test credentials & discover calendars live BEFORE storing anything.
  const discovered = await provider.discoverCalendars({
    serverUrl,
    username,
    password,
    allowPrivateNetwork,
  });

  const encrypted = secretBox.encryptSecret(JSON.stringify({ password }));
  const nowTs = ts(new Date());

  const id = await db.transaction(async (trx) => {
    const inserted = await trx('booking_calendar_connections').insert({
      provider: providerId,
      name,
      server_url: serverUrl,
      username,
      credentials_encrypted: encrypted,
      allow_private_network: allowPrivateNetwork,
      enabled: true,
      fail_closed: failClosed,
      write_back_mode: writeBackMode,
      last_check_at: nowTs,
      last_error: null,
      created_by: adminId || null,
      created_at: nowTs,
      updated_at: nowTs,
    }).returning('id');
    const connId = typeof inserted[0] === 'object' ? inserted[0].id : inserted[0];
    await syncDiscoveredCalendars(trx, connId, discovered, { autoAssignWriteTarget: true });
    return connId;
  });

  invalidateCache();
  return getConnectionOut(id);
}

async function updateConnection(id, patch) {
  const existing = await db('booking_calendar_connections').where({ id }).first();
  if (!existing) throw new AppError('Calendar connection not found', 404);

  const nowTs = ts(new Date());
  const updates = { updated_at: nowTs };
  if (patch.name !== undefined) {
    const trimmed = String(patch.name || '').trim().slice(0, 120);
    if (!trimmed) throw new AppError('Calendar connection name is required', 400, 'VALIDATION');
    updates.name = trimmed;
  }
  if (patch.enabled !== undefined) updates.enabled = Boolean(patch.enabled);
  if (patch.failClosed !== undefined) updates.fail_closed = Boolean(patch.failClosed);
  if (patch.allowPrivateNetwork !== undefined) updates.allow_private_network = Boolean(patch.allowPrivateNetwork);
  if (patch.writeBackMode !== undefined) {
    if (!WRITE_BACK_MODES.includes(patch.writeBackMode)) {
      throw new AppError('Invalid writeBackMode', 400, 'VALIDATION');
    }
    updates.write_back_mode = patch.writeBackMode;
  }
  if (patch.serverUrl !== undefined && String(patch.serverUrl).trim()) {
    updates.server_url = String(patch.serverUrl).trim();
  }
  if (patch.username !== undefined && String(patch.username).trim()) {
    updates.username = String(patch.username).trim();
  }
  if (patch.password !== undefined && String(patch.password).length > 0) {
    updates.credentials_encrypted = secretBox.encryptSecret(JSON.stringify({ password: String(patch.password) }));
  }

  // If connection URL / auth changed, verify live connectivity before saving.
  const connectionChanged = updates.server_url !== undefined || updates.username !== undefined
    || updates.credentials_encrypted !== undefined || updates.allow_private_network !== undefined;
  let discovered = null;
  if (connectionChanged) {
    const merged = { ...existing, ...updates };
    const provider = getProvider(merged.provider);
    discovered = await provider.discoverCalendars(runtimeConnection(merged));
    updates.last_check_at = nowTs;
    updates.last_error = null;
  }

  await db.transaction(async (trx) => {
    await trx('booking_calendar_connections').where({ id }).update(updates);
    if (discovered) {
      await syncDiscoveredCalendars(trx, id, discovered, { autoAssignWriteTarget: false });
    }
    if (Array.isArray(patch.calendars)) {
      for (const item of patch.calendars) {
        const calId = Number(item.id);
        if (!Number.isInteger(calId) || calId <= 0) continue;
        const calRow = await trx('booking_external_calendars').where({ id: calId, connection_id: id }).first();
        if (!calRow) continue;
        const calUpdates = { updated_at: nowTs };
        if (item.checkConflicts !== undefined) calUpdates.check_conflicts = Boolean(item.checkConflicts);
        if (item.writeTarget !== undefined) {
          if (item.writeTarget && isTruthyFlag(calRow.read_only)) {
            throw new AppError(`Calendar "${calRow.display_name}" is read-only and cannot receive bookings.`, 400, 'CALENDAR_READ_ONLY');
          }
          if (item.writeTarget) {
            // Only one write target across the studio so accepted bookings aren't duplicated.
            await trx('booking_external_calendars').where({ write_target: true }).update({ write_target: false, updated_at: nowTs });
          }
          calUpdates.write_target = Boolean(item.writeTarget);
        }
        await trx('booking_external_calendars').where({ id: calId }).update(calUpdates);
      }
    }
  });

  invalidateCache();
  return getConnectionOut(id);
}

async function refreshConnection(id) {
  const existing = await db('booking_calendar_connections').where({ id }).first();
  if (!existing) throw new AppError('Calendar connection not found', 404);
  const provider = getProvider(existing.provider);
  const nowTs = ts(new Date());
  try {
    const discovered = await provider.discoverCalendars(runtimeConnection(existing));
    await db.transaction(async (trx) => {
      await syncDiscoveredCalendars(trx, id, discovered, { autoAssignWriteTarget: false });
      await trx('booking_calendar_connections').where({ id }).update({
        last_check_at: nowTs,
        last_error: null,
        updated_at: nowTs,
      });
    });
    invalidateCache(id);
    return getConnectionOut(id);
  } catch (err) {
    const safeMsg = sanitizeSyncError(err);
    await recordConnectionCheck(id, safeMsg);
    throw err;
  }
}

async function deleteConnection(id) {
  const deleted = await db('booking_calendar_connections').where({ id }).del();
  if (!deleted) throw new AppError('Calendar connection not found', 404);
  invalidateCache();
}

module.exports = {
  PROVIDERS,
  WRITE_BACK_MODES,
  fetchExternalBusyIntervals,
  syncBookingCreated,
  syncBookingAccepted,
  syncBookingRemoved,
  listConnections,
  createConnection,
  updateConnection,
  refreshConnection,
  deleteConnection,
  invalidateCache,
};
