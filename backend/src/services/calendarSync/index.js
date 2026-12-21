'use strict';
/**
 * Provider-agnostic real-time two-way calendar sync for client booking (#2405).
 *
 * Drivers plug into `PROVIDERS` (PR 1 ships `caldav`; Google / Microsoft OAuth
 * drivers slot into the same interface without touching `bookingService.js`).
 *
 * Availability design:
 *   - Public slot browsing (`live: false`) uses a bounded, day-bucketed hot
 *     cache (30s) with single-flight deduplication and brief negative failure
 *     caching (10s) so browsing feels snappy and outages don't stall visitors.
 *   - Booking submit, late-deposit restore, & admin accept (`live: true`)
 *     bypass the cache and run a real-time external check BEFORE entering the
 *     DB transaction lock so SQLite/PG locks are never held across HTTP I/O.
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
const googleProvider = require('./googleProvider');
const microsoftProvider = require('./microsoftProvider');
const icsFeedProvider = require('./icsFeedProvider');
const oauthState = require('./oauthState');

const PROVIDERS = Object.freeze({
  caldav: caldavProvider,
  google: googleProvider,
  microsoft: microsoftProvider,
  ics: icsFeedProvider,
});
const OAUTH_PROVIDERS = Object.freeze(['google', 'microsoft']);
const WRITE_BACK_MODES = Object.freeze(['off', 'accepted', 'pending']);

const DAY_MS = 86400000;
const HOT_CACHE_TTL_MS = 30 * 1000;
const ERROR_CACHE_TTL_MS = 10 * 1000;
const MAX_CACHE_ENTRIES = 200;
const TOKEN_REFRESH_SKEW_MS = 60 * 1000;
const hotCache = new Map(); // cacheKey -> { expiresAt, intervals?, error? }
const inFlight = new Map(); // cacheKey -> Promise<intervals>
const tokenRefreshes = new Map(); // connectionId -> Promise<runtime>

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
    throw new AppError('Stored calendar credentials could not be decrypted. Re-enter credentials in Bookings → Calendars.', 500, 'CALENDAR_CREDENTIALS_UNREADABLE');
  }
}

function runtimeConnection(row, overrideCredentials = null) {
  const creds = overrideCredentials || decryptCredentials(row);
  return {
    id: row.id,
    provider: row.provider,
    name: row.name,
    serverUrl: row.server_url,
    feedUrl: creds.feedUrl ?? null,
    username: row.username,
    password: creds.password ?? null,
    accessToken: creds.accessToken ?? null,
    refreshToken: creds.refreshToken ?? null,
    expiresAt: creds.expiresAt ? Number(creds.expiresAt) : null,
    allowPrivateNetwork: isTruthyFlag(row.allow_private_network),
    failClosed: isTruthyFlag(row.fail_closed),
    writeBackMode: row.write_back_mode || 'accepted',
  };
}

/**
 * Return a runtime connection with a fresh OAuth access token if the provider
 * uses OAuth 2.0 and the stored token is expired or within 60s of expiry.
 * Deduplicates concurrent refreshes per connection and persists rotated tokens.
 */
async function ensureFreshRuntime(connRow, { persist = true } = {}) {
  const provider = getProvider(connRow.provider);
  const runtime = runtimeConnection(connRow);
  if (!provider.oauth) return runtime;
  if (runtime.accessToken && runtime.expiresAt && runtime.expiresAt > Date.now() + TOKEN_REFRESH_SKEW_MS) {
    return runtime;
  }
  if (tokenRefreshes.has(connRow.id)) return tokenRefreshes.get(connRow.id);

  const work = (async () => {
    try {
      const appConfig = await oauthState.getOAuthAppConfig(connRow.provider);
      if (!appConfig.configured) {
        throw new AppError(`OAuth app credentials for ${connRow.provider} are not configured.`, 400, 'OAUTH_NOT_CONFIGURED');
      }
      const refreshed = await provider.refreshAccessToken({
        clientId: appConfig.clientId,
        clientSecret: appConfig.clientSecret,
        tenantId: appConfig.tenantId,
        refreshToken: runtime.refreshToken,
      });
      const nextCreds = {
        accessToken: refreshed.accessToken,
        refreshToken: refreshed.refreshToken || runtime.refreshToken,
        expiresAt: refreshed.expiresAt,
      };
      if (persist && connRow.id) {
        await db('booking_calendar_connections').where({ id: connRow.id }).update({
          credentials_encrypted: secretBox.encryptSecret(JSON.stringify(nextCreds)),
          updated_at: ts(new Date()),
        });
      }
      return { ...runtime, ...nextCreds };
    } finally {
      if (tokenRefreshes.get(connRow.id) === work) tokenRefreshes.delete(connRow.id);
    }
  })();

  tokenRefreshes.set(connRow.id, work);
  return work;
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
    icsFeedProvider.clearFeedCache();
    return;
  }
  // Drop the provider's per-connection feed cache (values and failures) too.
  icsFeedProvider.clearFeedCacheForConnection(connectionId);
  const prefix = `${connectionId}:`;
  for (const key of hotCache.keys()) {
    if (key.startsWith(prefix)) hotCache.delete(key);
  }
}

function pruneHotCache(now = Date.now()) {
  for (const [k, entry] of hotCache.entries()) {
    if (entry.expiresAt <= now) hotCache.delete(k);
  }
  while (hotCache.size >= MAX_CACHE_ENTRIES) {
    const oldest = hotCache.keys().next().value;
    hotCache.delete(oldest);
  }
}

function readHotCache(key, now = Date.now()) {
  const entry = hotCache.get(key);
  if (!entry) return null;
  if (entry.expiresAt <= now) {
    hotCache.delete(key);
    return null;
  }
  return entry;
}

function writeHotCache(key, value) {
  pruneHotCache();
  hotCache.set(key, value);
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

async function queryCalendarIntervals(connRow, calRow, from, to, timezone, { live = false, persistToken = true } = {}) {
  const fromMs = (from instanceof Date ? from : new Date(from)).getTime();
  const toMs = (to instanceof Date ? to : new Date(to)).getTime();
  // Day-bucket non-live queries so arbitrary public window offsets share cache
  // entries and cannot force repeated outbound REPORTs.
  const startBucket = Math.floor(fromMs / DAY_MS);
  const endBucket = Math.max(startBucket + 1, Math.ceil(toMs / DAY_MS));
  const key = `${connRow.id}:${calRow.id}:${startBucket}:${endBucket}`;
  const queryFromMs = live ? fromMs : startBucket * DAY_MS;
  const queryToMs = live ? toMs : endBucket * DAY_MS;

  if (!live) {
    const cached = readHotCache(key);
    if (cached) {
      if (cached.error) throw cached.error;
      return cached.intervals;
    }
    if (inFlight.has(key)) return inFlight.get(key);
  }

  const provider = getProvider(connRow.provider);
  const calendar = {
    id: calRow.id,
    externalId: calRow.external_id,
    displayName: calRow.display_name,
    readOnly: isTruthyFlag(calRow.read_only),
  };

  const work = (async () => {
    try {
      const runtime = await ensureFreshRuntime(connRow, { persist: persistToken });
      const intervals = await provider.fetchBusyIntervals(runtime, calendar, new Date(queryFromMs), new Date(queryToMs), {
        fallbackTimezone: timezone,
      });
      if (!live) {
        writeHotCache(key, { expiresAt: Date.now() + HOT_CACHE_TTL_MS, intervals });
      }
      return intervals;
    } catch (err) {
      if (!live) {
        writeHotCache(key, { expiresAt: Date.now() + ERROR_CACHE_TTL_MS, error: err });
      }
      throw err;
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
 * Must NEVER be called with a transactional `conn` holding a DB write lock.
 */
async function fetchExternalBusyIntervals(from, to, timezone, {
  live = false,
  excludeUids = [],
  conn = db,
} = {}) {
  if (conn !== db) {
    throw new Error('fetchExternalBusyIntervals must not run inside a DB transaction; pre-fetch before locking.');
  }
  if (!(await conn.schema.hasTable('booking_calendar_connections'))) return [];
  const connections = await conn('booking_calendar_connections').where({ enabled: true });
  if (!connections.length) return [];

  const connIds = connections.map((c) => c.id);
  const calendars = await conn('booking_external_calendars')
    .whereIn('connection_id', connIds)
    .where({ check_conflicts: true });
  if (!calendars.length) return [];

  const fromMs = (from instanceof Date ? from : new Date(from)).getTime();
  const toMs = (to instanceof Date ? to : new Date(to)).getTime();

  // Self-event loop prevention: only load UIDs for active bookings overlapping
  // the queried window (±1 day) rather than every historical booking row.
  const ownUids = new Set(excludeUids.filter(Boolean));
  // Also every event PicPeak wrote that still exists remotely, whatever the
  // request's status (issue 2830): a declined request whose remote delete
  // failed must not block its own slot until housekeeping removes it.
  const trackedUids = await conn('booking_requests')
    .whereNotNull('external_event_uid')
    .where((q) => q.whereIn('status', ['pending', 'awaiting_payment', 'accepted'])
      .orWhereNotNull('external_event_href'))
    .andWhere('ends_at', '>', ts(fromMs - DAY_MS))
    .andWhere('starts_at', '<', ts(toMs + DAY_MS))
    .pluck('external_event_uid');
  for (const uid of trackedUids) ownUids.add(uid);

  const calsByConn = new Map();
  for (const cal of calendars) {
    if (!calsByConn.has(cal.connection_id)) calsByConn.set(cal.connection_id, []);
    calsByConn.get(cal.connection_id).push(cal);
  }

  const busy = [];

  await Promise.all(connections.map(async (connRow) => {
    const connCals = calsByConn.get(connRow.id) || [];
    if (!connCals.length) return;
    try {
      const results = await Promise.all(
        connCals.map((calRow) => queryCalendarIntervals(connRow, calRow, from, to, timezone, {
          live,
          persistToken: conn === db,
        })),
      );
      for (const list of results) {
        for (const item of list) {
          if (item.uid && ownUids.has(item.uid)) continue;
          if (item.end <= fromMs || item.start >= toMs) continue;
          busy.push({ start: item.start, end: item.end });
        }
      }
      void recordConnectionCheck(connRow.id, null);
    } catch (err) {
      const safeMsg = sanitizeSyncError(err);
      logger.warn('External calendar availability check failed', {
        connectionId: connRow.id, provider: connRow.provider, err: err.message,
      });
      void recordConnectionCheck(connRow.id, safeMsg);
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

/**
 * Minimize third-party PII: write only the service name, booking reference,
 * and client display name — omit email, phone, and free-text notes from the
 * external calendar description.
 */
function buildEventPayload(request, status) {
  const prefix = status === 'TENTATIVE' ? '[Hold] ' : '';
  const client = request.company ? `${request.name} (${request.company})` : request.name;
  const descParts = [
    `Booking reference: ${request.reference}`,
    `Client: ${client}`,
  ];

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

/**
 * Resolve the external calendar target for a booking write or delete.
 *
 * Security invariant: if a booking already has an `external_calendar_id` or
 * `external_event_href`, NEVER fall back to a different connection's write
 * target — doing so would send Connection B's credentials to Connection A's URL.
 */
async function resolveWriteTarget(request = null) {
  if (!(await db.schema.hasTable('booking_external_calendars'))) return { target: null, missingOriginal: false };

  const hadExistingRemote = Boolean(request?.external_calendar_id || request?.external_event_href);
  if (hadExistingRemote) {
    if (!request?.external_calendar_id) {
      return { target: null, missingOriginal: true };
    }
    const row = await db('booking_external_calendars as cal')
      .join('booking_calendar_connections as conn', 'conn.id', 'cal.connection_id')
      .where('cal.id', request.external_calendar_id)
      .where('conn.enabled', true)
      .select('cal.*', 'conn.provider', 'conn.name as conn_name', 'conn.server_url', 'conn.username',
        'conn.credentials_encrypted', 'conn.allow_private_network', 'conn.fail_closed', 'conn.write_back_mode')
      .first();
    if (!row) return { target: null, missingOriginal: true };
    return { target: row, missingOriginal: false };
  }

  const row = await db('booking_external_calendars as cal')
    .join('booking_calendar_connections as conn', 'conn.id', 'cal.connection_id')
    .where('cal.write_target', true)
    .where('cal.read_only', false)
    .where('conn.enabled', true)
    .whereNot('conn.write_back_mode', 'off')
    .select('cal.*', 'conn.provider', 'conn.name as conn_name', 'conn.server_url', 'conn.username',
      'conn.credentials_encrypted', 'conn.allow_private_network', 'conn.fail_closed', 'conn.write_back_mode')
    .first();
  return { target: row || null, missingOriginal: false };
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

// Sync bookkeeping leaves updated_at alone (issue 2830): retention runs from
// it, and housekeeping retries a failed sync every hour, which would
// otherwise keep a declined request's details forever.
async function recordBookingSyncError(requestId, message) {
  await db('booking_requests').where({ id: requestId }).update({
    external_sync_error: message,
  }).catch(() => {});
}

async function upsertBookingEvent(request, status) {
  const { target: joined, missingOriginal } = await resolveWriteTarget(request);
  if (missingOriginal) {
    await recordBookingSyncError(
      request.id,
      'Original external calendar connection is no longer available; update the event manually.',
    );
    return null;
  }
  if (!joined) return null;
  // The write-back mode decides whether PicPeak creates an event. An event it
  // already wrote is kept current whatever the mode is now (issue 2830): an
  // accept upgrades its hold, and an erasure rewrites the client's name.
  if (!request.external_event_href) {
    if (status === 'TENTATIVE' && joined.write_back_mode !== 'pending') return null;
    if (status === 'CONFIRMED' && !['accepted', 'pending'].includes(joined.write_back_mode)) return null;
  }

  const { connRow, cal } = splitJoinedTarget(joined);
  try {
    const provider = getProvider(connRow.provider);
    const runtime = await ensureFreshRuntime(connRow);
    const result = await provider.upsertEvent(runtime, cal, buildEventPayload(request, status));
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
    await recordBookingSyncError(request.id, safeMsg);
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
  const { target: joined, missingOriginal } = await resolveWriteTarget(request);
  if (missingOriginal) {
    await recordBookingSyncError(
      request.id,
      'Original external calendar connection is no longer available; remove the external event manually if needed.',
    );
    return null;
  }
  if (!joined) return null;
  const { connRow, cal } = splitJoinedTarget(joined);
  try {
    const provider = getProvider(connRow.provider);
    const runtime = await ensureFreshRuntime(connRow);
    await provider.deleteEvent(runtime, cal, {
      uid: request.external_event_uid,
      href: request.external_event_href,
      etag: request.external_event_etag,
    });
    await db('booking_requests').where({ id: request.id }).update({
      external_event_href: null,
      external_event_etag: null,
      external_sync_error: null,
    });
    invalidateCache(connRow.id);
    return { deleted: true };
  } catch (err) {
    const safeMsg = sanitizeSyncError(err);
    logger.warn('Could not remove booking event from external calendar', {
      requestId: request.id, connectionId: connRow.id, err: err.message,
    });
    await recordBookingSyncError(request.id, safeMsg);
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
    await trx('booking_external_calendars as cal')
      .join('booking_calendar_connections as conn', 'conn.id', 'cal.connection_id')
      .where('cal.write_target', true)
      .first('cal.id'),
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
      await trx('booking_requests').where({ external_calendar_id: prev.id }).update({ external_calendar_id: null });
      await trx('booking_external_calendars').where({ id: prev.id }).del();
    }
  }
}

async function createConnection(input, adminId = null, { isSuperAdmin = false } = {}) {
  const providerId = String(input.provider || 'caldav').trim().toLowerCase();
  const provider = getProvider(providerId);
  if (provider.oauth) {
    throw new AppError(`Use the OAuth connect flow for provider '${providerId}'.`, 400, 'OAUTH_FLOW_REQUIRED');
  }
  const name = String(input.name || '').trim().slice(0, 120);
  if (!name) throw new AppError('Calendar connection name is required', 400, 'VALIDATION');

  const allowPrivateNetwork = Boolean(input.allowPrivateNetwork);
  if (allowPrivateNetwork && !isSuperAdmin) {
    throw new AppError(
      'Allowing private-network calendar servers requires a Super Admin (or configure INTEGRATION_PRIVATE_ORIGINS).',
      403,
      'CALENDAR_PRIVATE_FORBIDDEN',
    );
  }
  const failClosed = input.failClosed !== undefined ? Boolean(input.failClosed) : true;
  const nowTs = ts(new Date());

  let serverUrl;
  let username = null;
  let encrypted;
  let writeBackMode;
  let discovered;

  if (providerId === 'ics') {
    const rawUrl = String(input.serverUrl || '').trim();
    if (!rawUrl) throw new AppError('iCal feed URL is required', 400, 'VALIDATION');
    const feedUrl = icsFeedProvider.normalizeFeedUrl(rawUrl);
    discovered = await provider.discoverCalendars({ name, feedUrl, allowPrivateNetwork });
    serverUrl = icsFeedProvider.maskFeedUrl(feedUrl);
    encrypted = secretBox.encryptSecret(JSON.stringify({ feedUrl }));
    writeBackMode = 'off';
  } else {
    serverUrl = String(input.serverUrl || '').trim();
    username = String(input.username || '').trim();
    const password = String(input.password || '');
    if (!serverUrl || !username || !password) {
      throw new AppError('Server URL, username, and password are required', 400, 'VALIDATION');
    }
    writeBackMode = WRITE_BACK_MODES.includes(input.writeBackMode) ? input.writeBackMode : 'accepted';
    // Test credentials & discover calendars live BEFORE storing anything.
    discovered = await provider.discoverCalendars({
      serverUrl,
      username,
      password,
      allowPrivateNetwork,
    });
    encrypted = secretBox.encryptSecret(JSON.stringify({ password }));
  }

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
    await syncDiscoveredCalendars(trx, connId, discovered, { autoAssignWriteTarget: !provider.readOnly });
    return connId;
  });

  invalidateCache(id);
  return getConnectionOut(id);
}

async function updateConnection(id, patch, { isSuperAdmin = false } = {}) {
  const existing = await db('booking_calendar_connections').where({ id }).first();
  if (!existing) throw new AppError('Calendar connection not found', 404);
  const existingProvider = getProvider(existing.provider);

  const nowTs = ts(new Date());
  const updates = { updated_at: nowTs };
  if (patch.name !== undefined) {
    const trimmed = String(patch.name || '').trim().slice(0, 120);
    if (!trimmed) throw new AppError('Calendar connection name is required', 400, 'VALIDATION');
    updates.name = trimmed;
  }
  if (patch.enabled !== undefined) updates.enabled = Boolean(patch.enabled);
  if (patch.failClosed !== undefined) updates.fail_closed = Boolean(patch.failClosed);
  if (patch.allowPrivateNetwork !== undefined) {
    const nextPrivate = Boolean(patch.allowPrivateNetwork);
    if (nextPrivate && !isTruthyFlag(existing.allow_private_network) && !isSuperAdmin) {
      throw new AppError(
        'Allowing private-network calendar servers requires a Super Admin (or configure INTEGRATION_PRIVATE_ORIGINS).',
        403,
        'CALENDAR_PRIVATE_FORBIDDEN',
      );
    }
    updates.allow_private_network = nextPrivate;
  }
  if (patch.writeBackMode !== undefined) {
    if (!WRITE_BACK_MODES.includes(patch.writeBackMode)) {
      throw new AppError('Invalid writeBackMode', 400, 'VALIDATION');
    }
    updates.write_back_mode = existingProvider.readOnly ? 'off' : patch.writeBackMode;
  }
  if (existing.provider === 'ics') {
    if (patch.serverUrl !== undefined && String(patch.serverUrl).trim()) {
      const submitted = String(patch.serverUrl).trim();
      // The admin API only ever shows a masked URL; echoing it back must not
      // replace the stored real feed URL with a broken one.
      if (icsFeedProvider.isMaskedFeedUrl(submitted) || submitted === existing.server_url) {
        throw new AppError('Paste the full feed URL to replace it; the masked address cannot be used.', 400, 'ICS_MASKED_URL');
      }
      const feedUrl = icsFeedProvider.normalizeFeedUrl(submitted);
      // A private-network approval belongs to the old address: changing the URL
      // resets it unless a Super Admin re-approves in the same request.
      if (isTruthyFlag(existing.allow_private_network) && !(patch.allowPrivateNetwork === true && isSuperAdmin)) {
        updates.allow_private_network = false;
      }
      // Old feed's cached text/failures belong to the old address.
      icsFeedProvider.clearFeedCacheForConnection(id);
      updates.server_url = icsFeedProvider.maskFeedUrl(feedUrl);
      updates.credentials_encrypted = secretBox.encryptSecret(JSON.stringify({ feedUrl }));
    }
  } else if (!existingProvider.oauth) {
    const nextUrl = patch.serverUrl !== undefined ? String(patch.serverUrl).trim() : '';
    const nextUser = patch.username !== undefined ? String(patch.username).trim() : '';
    const nextPass = patch.password !== undefined ? String(patch.password) : '';

    const urlChanged = Boolean(nextUrl && nextUrl !== existing.server_url);
    const userChanged = Boolean(nextUser && nextUser !== existing.username);

    // Security: prevent redirecting a stored password to a different host/account.
    if ((urlChanged || userChanged) && !nextPass) {
      throw new AppError(
        'Re-enter the password when changing the server URL or username.',
        400,
        'CALENDAR_PASSWORD_REQUIRED',
      );
    }

    if (urlChanged) {
      updates.server_url = nextUrl;
      // A private-network approval was given for the old host. Moving the
      // connection must not carry it to another LAN address: only a Super
      // Admin who sets it again in the same request keeps it (as for iCal
      // feeds). Discovery below then runs with the reset flag.
      if (!(isSuperAdmin && patch.allowPrivateNetwork === true)) updates.allow_private_network = false;
    }
    if (userChanged) updates.username = nextUser;
    if (nextPass.length > 0) {
      updates.credentials_encrypted = secretBox.encryptSecret(JSON.stringify({ password: nextPass }));
    }
  }

  // If connection URL / auth changed, verify live connectivity before saving.
  const connectionChanged = !existingProvider.oauth && (
    updates.server_url !== undefined || updates.username !== undefined
    || updates.credentials_encrypted !== undefined || updates.allow_private_network !== undefined
  );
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
    const runtime = await ensureFreshRuntime(existing);
    const discovered = await provider.discoverCalendars(runtime);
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
  const existingRow = await db('booking_calendar_connections').where({ id }).first();
  if (!existingRow) throw new AppError('Calendar connection not found', 404);

  // Best-effort token revocation on disconnect (runs outside DB transaction).
  const provider = PROVIDERS[existingRow.provider];
  if (provider?.oauth && typeof provider.revokeToken === 'function') {
    try {
      const runtime = runtimeConnection(existingRow);
      await provider.revokeToken(runtime);
    } catch (_) { /* best effort */ }
  }

  const deleted = await db.transaction(async (trx) => {
    const existing = await trx('booking_calendar_connections').where({ id }).first('id');
    if (!existing) return 0;
    const calIds = await trx('booking_external_calendars').where({ connection_id: id }).pluck('id');
    if (calIds.length) {
      // Explicit cleanup because SQLite does not enforce ON DELETE CASCADE here.
      await trx('booking_requests').whereIn('external_calendar_id', calIds).update({ external_calendar_id: null });
      await trx('booking_external_calendars').where({ connection_id: id }).del();
    }
    return trx('booking_calendar_connections').where({ id }).del();
  });
  if (!deleted) throw new AppError('Calendar connection not found', 404);
  invalidateCache(id);
}

// ---------------------------------------------------------------------
// OAuth 2.0 setup & connect flow (Google Calendar, Microsoft 365)
// ---------------------------------------------------------------------

const PROVIDER_DISPLAY_NAMES = Object.freeze({
  google: 'Google Calendar',
  microsoft: 'Microsoft 365',
});

function assertOAuthProvider(providerId) {
  const clean = String(providerId || '').trim().toLowerCase();
  if (!OAUTH_PROVIDERS.includes(clean)) {
    throw new AppError(`OAuth is not supported for provider '${clean}'.`, 400, 'OAUTH_UNSUPPORTED');
  }
  return clean;
}

async function getOAuthConfigStatus({ apiBaseUrl = '' } = {}) {
  const base = String(apiBaseUrl || '').replace(/\/+$/, '');
  const out = {};
  for (const providerId of OAUTH_PROVIDERS) {
    const cfg = await oauthState.getOAuthAppConfig(providerId);
    out[providerId] = {
      configured: cfg.configured,
      viaEnv: cfg.viaEnv,
      clientId: cfg.clientId,
      ...(cfg.tenantId !== undefined ? { tenantId: cfg.tenantId } : {}),
      redirectUri: `${base}/admin/booking/calendars/oauth/${providerId}/callback`,
    };
  }
  return out;
}

async function saveOAuthConfig(providerId, payload) {
  const clean = assertOAuthProvider(providerId);
  return oauthState.saveOAuthAppConfig(clean, payload || {});
}

async function startOAuthFlow(providerId, input = {}, { adminId = null, redirectUri } = {}) {
  const clean = assertOAuthProvider(providerId);
  const provider = getProvider(clean);
  const appConfig = await oauthState.getOAuthAppConfig(clean);
  if (!appConfig.configured) {
    throw new AppError(`Configure ${PROVIDER_DISPLAY_NAMES[clean] || clean} OAuth credentials first.`, 400, 'OAUTH_NOT_CONFIGURED');
  }
  const name = String(input.name || '').trim().slice(0, 120);
  const writeBackMode = WRITE_BACK_MODES.includes(input.writeBackMode) ? input.writeBackMode : 'accepted';
  const failClosed = input.failClosed !== undefined ? Boolean(input.failClosed) : true;

  const { state, codeChallenge, browserBind } = await oauthState.createOAuthState({
    provider: clean,
    adminId: adminId || null,
    name,
    failClosed,
    writeBackMode,
  });
  const authUrl = provider.buildAuthUrl({
    clientId: appConfig.clientId,
    tenantId: appConfig.tenantId,
    redirectUri,
    state,
    codeChallenge,
  });
  return { authUrl, browserBind };
}

async function completeOAuthCallback(providerId, { code, state, error, redirectUri, browserBind = null }) {
  const clean = assertOAuthProvider(providerId);
  const provider = getProvider(clean);

  if (error) {
    // Still consume state if valid so an aborted session cannot be replayed.
    if (state) {
      try { await oauthState.consumeOAuthState(state, clean, { browserBind, requireBrowserBind: false }); } catch (_) { /* ignore */ }
    }
    const denied = String(error) === 'access_denied';
    throw new AppError(
      denied ? 'Calendar authorization was cancelled.' : `Calendar authorization failed (${String(error).slice(0, 60)}).`,
      400,
      'OAUTH_DENIED',
    );
  }

  const session = await oauthState.consumeOAuthState(state, clean, { browserBind, requireBrowserBind: true });
  if (!code || !String(code).trim()) {
    throw new AppError('Missing OAuth authorization code.', 400, 'OAUTH_CODE_MISSING');
  }

  const appConfig = await oauthState.getOAuthAppConfig(clean);
  if (!appConfig.configured) {
    throw new AppError(`OAuth credentials for ${PROVIDER_DISPLAY_NAMES[clean] || clean} are not configured.`, 400, 'OAUTH_NOT_CONFIGURED');
  }

  const tokens = await provider.exchangeCode({
    clientId: appConfig.clientId,
    clientSecret: appConfig.clientSecret,
    tenantId: appConfig.tenantId,
    code: String(code).trim(),
    redirectUri,
    codeVerifier: session.codeVerifier,
  });

  const discovered = await provider.discoverCalendars({
    accessToken: tokens.accessToken,
    refreshToken: tokens.refreshToken,
    expiresAt: tokens.expiresAt,
  });

  const label = PROVIDER_DISPLAY_NAMES[clean] || clean;
  const connName = session.name || (tokens.email ? `${label} (${tokens.email})` : label);
  const nowTs = ts(new Date());

  const id = await db.transaction(async (trx) => {
    // Reconnecting the same account refreshes its tokens in place instead of duplicating.
    const existing = tokens.email
      ? await trx('booking_calendar_connections').where({ provider: clean, username: tokens.email }).first()
      : null;

    if (existing) {
      let prevRefreshToken = null;
      try { prevRefreshToken = decryptCredentials(existing).refreshToken || null; } catch (_) { /* ignore */ }
      const encrypted = secretBox.encryptSecret(JSON.stringify({
        accessToken: tokens.accessToken,
        refreshToken: tokens.refreshToken || prevRefreshToken,
        expiresAt: tokens.expiresAt,
      }));
      await trx('booking_calendar_connections').where({ id: existing.id }).update({
        ...(session.name ? { name: session.name } : {}),
        credentials_encrypted: encrypted,
        enabled: true,
        fail_closed: session.failClosed !== undefined ? Boolean(session.failClosed) : isTruthyFlag(existing.fail_closed),
        write_back_mode: WRITE_BACK_MODES.includes(session.writeBackMode) ? session.writeBackMode : existing.write_back_mode,
        last_check_at: nowTs,
        last_error: null,
        updated_at: nowTs,
      });
      await syncDiscoveredCalendars(trx, existing.id, discovered, { autoAssignWriteTarget: false });
      return existing.id;
    }

    const encrypted = secretBox.encryptSecret(JSON.stringify({
      accessToken: tokens.accessToken,
      refreshToken: tokens.refreshToken || null,
      expiresAt: tokens.expiresAt,
    }));
    const inserted = await trx('booking_calendar_connections').insert({
      provider: clean,
      name: connName.slice(0, 120),
      server_url: null,
      username: tokens.email || null,
      credentials_encrypted: encrypted,
      allow_private_network: false,
      enabled: true,
      fail_closed: session.failClosed !== undefined ? Boolean(session.failClosed) : true,
      write_back_mode: WRITE_BACK_MODES.includes(session.writeBackMode) ? session.writeBackMode : 'accepted',
      last_check_at: nowTs,
      last_error: null,
      created_by: session.adminId || null,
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

module.exports = {
  PROVIDERS,
  OAUTH_PROVIDERS,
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
  getOAuthConfigStatus,
  saveOAuthConfig,
  startOAuthFlow,
  completeOAuthCallback,
  invalidateCache,
};
