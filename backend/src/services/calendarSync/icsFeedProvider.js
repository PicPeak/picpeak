'use strict';
/**
 * Read-only iCalendar (.ics / webcal://) URL subscription driver (#2405, PR 3).
 *
 * Allows studios to block availability against any calendar that exposes a
 * public or private .ics subscription URL (Proton Calendar, Google secret iCal
 * address, Outlook published ICS, Airbnb/Booking.com, shared team calendars).
 *
 * Freshness: external calendar feeds are cached for up to 3 minutes (failed
 * downloads for 30s). Booking availability checks, including `live: true`
 * booking-time checks, may therefore use calendar information up to 3 minutes old.
 *
 * Security:
 *   - Every outbound fetch passes through `integrationRelay` (SSRF protection,
 *     DNS pinning, redirect validation, response size & timeout caps).
 *   - Full feed URLs (which frequently embed secret tokens) are stored inside
 *     `credentials_encrypted`, while only a masked display URL is saved in
 *     `server_url` so tokens are never echoed back in admin API responses.
 */

const { integrationRelay } = require('../../utils/integrationHttp');
const { AppError } = require('../../utils/errors');
const ics = require('./ics');

const REQUEST_TIMEOUT_MS = 8000;
const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;

function isOriginInPrivateEnv(origin) {
  const raw = process.env.INTEGRATION_PRIVATE_ORIGINS || '';
  for (const item of raw.split(',')) {
    const trimmed = item.trim();
    if (!trimmed) continue;
    try {
      if (new URL(trimmed).origin === origin) return true;
    } catch (_) { /* ignore malformed env entry */ }
  }
  return false;
}

function normalizeFeedUrl(rawUrl) {
  let raw = String(rawUrl || '').trim();
  if (/^webcal:\/\//i.test(raw)) {
    raw = `https://${raw.slice('webcal://'.length)}`;
  }
  let parsed;
  try {
    parsed = new URL(raw);
  } catch (_) {
    throw new AppError('Invalid iCal feed URL.', 400, 'ICS_INVALID_URL');
  }
  if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || parsed.username || parsed.password) {
    throw new AppError('iCal feed URL must use https:// (or approved private http://) without embedded credentials.', 400, 'ICS_INVALID_URL');
  }
  return parsed.toString();
}

const MASK = '…';

/**
 * Return a non-secret display form of a feed URL: the query is dropped and any
 * path segment that could be a token (>= 16 chars) is fully masked.
 */
function maskFeedUrl(rawUrl) {
  try {
    const parsed = new URL(normalizeFeedUrl(rawUrl));
    const segments = parsed.pathname.split('/').filter(Boolean).map((seg, i, arr) => {
      if (seg.length >= 16) return MASK;
      // A single short segment on a feed path is still collapsed when it is the only one.
      return arr.length === 1 && seg.length > 8 ? MASK : seg;
    });
    const maskedPath = segments.length ? `/${segments.join('/')}` : '';
    return `${parsed.origin}${maskedPath}`;
  } catch (_) {
    return null;
  }
}

/** True when a submitted value is a masked display URL rather than a real feed URL. */
function isMaskedFeedUrl(raw) {
  return String(raw || '').includes(MASK);
}

function extractFeedName(text) {
  const lines = ics._internal.unfoldLines(text);
  for (const line of lines) {
    const prop = ics._internal.parsePropLine(line.trim());
    if (prop && prop.name === 'X-WR-CALNAME' && prop.value.trim()) {
      return prop.value.trim()
        .replace(/\\n/gi, ' ')
        .replace(/\\([,;\\])/g, '$1')
        .slice(0, 255);
    }
  }
  return null;
}

const FEED_CACHE_TTL_MS = 3 * 60 * 1000;
const FEED_FAILURE_TTL_MS = 30 * 1000;
const FEED_CACHE_MAX = 200;
// Bookkeeping cap for per-connection invalidation generations.
const FEED_CONNECTION_GENERATIONS_MAX = 500;
// Only operational fetch failures are negatively cached (explicit allowlist,
// so other AppErrors and programming errors are never cached).
const NEGATIVELY_CACHED_FEED_ERROR_CODES = new Set([
  'ICS_HTTPS_REQUIRED',
  'ICS_REDIRECT',
  'ICS_PRIVATE_BLOCKED',
  'ICS_TIMEOUT',
  'ICS_UNREACHABLE',
  'ICS_HTTP_ERROR',
  'ICS_INVALID_FEED',
]);
const feedCache = new Map();
// Single-flight: concurrent checks for one feed share a download. Entries
// record the generation they started under so a request arriving after an
// invalidation never joins a stale fetch.
const feedFetchesInFlight = new Map();
// Invalidation generations: a per-connection counter plus a global epoch. A
// download writes to the cache only if both are unchanged on completion, so
// invalidation cannot be undone by a stale download finishing later.
let feedCacheEpoch = 0;
const feedConnectionGenerations = new Map();

function currentFeedGeneration(connId) {
  return `${feedCacheEpoch}:${feedConnectionGenerations.get(String(connId ?? '')) || 0}`;
}

function feedCacheKey(conn) {
  return `${conn.id || ''}|${normalizeFeedUrl(conn.feedUrl || conn.serverUrl)}`;
}

/** Drop expired entries first, then enforce the size cap. */
function pruneFeedCache(now = Date.now()) {
  for (const [key, entry] of feedCache) {
    if (entry.expiresAt <= now) feedCache.delete(key);
  }
  while (feedCache.size > FEED_CACHE_MAX) {
    feedCache.delete(feedCache.keys().next().value);
  }
}

/**
 * Feed text is cached per connection regardless of the query window (3 min;
 * failures 30 s). Deleting, refreshing, re-pointing or re-permissioning a
 * connection calls `clearFeedCacheForConnection`, which drops its value and
 * failure entries and invalidates in-flight downloads.
 */
async function fetchIcsFeedCached(conn) {
  const key = feedCacheKey(conn);
  const hit = feedCache.get(key);
  if (hit && hit.expiresAt > Date.now()) {
    if (hit.error) throw hit.error;
    return hit.value;
  }
  const generation = currentFeedGeneration(conn.id);
  const inFlight = feedFetchesInFlight.get(key);
  if (inFlight && inFlight.generation === generation) return inFlight.promise;

  const entry = { generation, promise: null };
  const work = (async () => {
    try {
      const value = await fetchIcsFeed(conn);
      if (currentFeedGeneration(conn.id) === generation) {
        feedCache.delete(key);
        feedCache.set(key, { expiresAt: Date.now() + FEED_CACHE_TTL_MS, value });
      }
      return value;
    } catch (err) {
      if (
        err instanceof AppError
        && NEGATIVELY_CACHED_FEED_ERROR_CODES.has(err.code)
        && currentFeedGeneration(conn.id) === generation
      ) {
        feedCache.delete(key);
        feedCache.set(key, { expiresAt: Date.now() + FEED_FAILURE_TTL_MS, error: err });
      }
      throw err;
    } finally {
      pruneFeedCache();
      if (feedFetchesInFlight.get(key) === entry) feedFetchesInFlight.delete(key);
    }
  })();
  entry.promise = work;
  feedFetchesInFlight.set(key, entry);
  return work;
}

function clearFeedCache() {
  feedCache.clear();
  feedFetchesInFlight.clear();
  feedCacheEpoch += 1;
}

/** Drop every cached entry (values and failures) of one connection. */
function clearFeedCacheForConnection(connId) {
  const prefix = `${connId || ''}|`;
  for (const key of feedCache.keys()) {
    if (key.startsWith(prefix)) feedCache.delete(key);
  }
  const genKey = String(connId ?? '');
  feedConnectionGenerations.set(genKey, (feedConnectionGenerations.get(genKey) || 0) + 1);
  // Bound the bookkeeping. Eviction alone could let a pre-eviction generation
  // match again, so it is accompanied by an epoch bump (worst case: one extra
  // download, never stale data).
  let evicted = false;
  while (feedConnectionGenerations.size > FEED_CONNECTION_GENERATIONS_MAX) {
    feedConnectionGenerations.delete(feedConnectionGenerations.keys().next().value);
    evicted = true;
  }
  if (evicted) feedCacheEpoch += 1;
}

async function fetchIcsFeed(conn) {
  const feedUrl = normalizeFeedUrl(conn.feedUrl || conn.serverUrl);
  const parsed = new URL(feedUrl);
  const privateApproved = Boolean(conn.allowPrivateNetwork) || isOriginInPrivateEnv(parsed.origin);
  if (parsed.protocol === 'http:' && !privateApproved) {
    throw new AppError(
      'iCal feeds over plain http:// are only permitted for approved private-network servers. Use https:// or webcal://.',
      400,
      'ICS_HTTPS_REQUIRED',
    );
  }
  let res;
  try {
    res = await integrationRelay(feedUrl, {
      method: 'GET',
      headers: {
        accept: 'text/calendar, text/plain;q=0.9, */*;q=0.1',
        'user-agent': 'PicPeak-ICalFeed/1.0',
      },
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      maxBytes: MAX_RESPONSE_BYTES,
      allowPrivate: Boolean(conn.allowPrivateNetwork),
    });
  } catch (err) {
    if (/redirect/i.test(String(err.message))) {
      throw new AppError(
        'The iCal feed URL redirects to another address. Paste the final feed URL instead.',
        400,
        'ICS_REDIRECT',
      );
    }
    if (err.code === 'SSRF_BLOCKED' || /private|loopback|blocked|ssrf|not permitted|metadata/i.test(String(err.message))) {
      throw new AppError(
        'iCal feed URL points to a private network address. Enable "Allow self-hosted LAN / private network server" (Super Admin) or configure INTEGRATION_PRIVATE_ORIGINS.',
        400,
        'ICS_PRIVATE_BLOCKED',
      );
    }
    if (err.name === 'TimeoutError' || /timed out|abort/i.test(String(err.message))) {
      throw new AppError('iCal feed did not respond in time.', 504, 'ICS_TIMEOUT');
    }
    throw new AppError('Could not fetch iCal feed URL.', 502, 'ICS_UNREACHABLE');
  }

  if (res.status < 200 || res.status >= 300) {
    throw new AppError('iCal feed could not be fetched.', 502, 'ICS_HTTP_ERROR');
  }
  const text = res.body ? res.body.toString('utf8') : '';
  if (!/BEGIN:VCALENDAR/i.test(text)) {
    throw new AppError('The URL did not return a valid iCalendar (.ics) feed.', 400, 'ICS_INVALID_FEED');
  }
  return { text, etag: res.headers?.etag || null };
}

async function discoverCalendars(conn) {
  const { text, etag } = await fetchIcsFeed(conn);
  // Parse for real at setup so a feed the availability engine can't read is
  // rejected now rather than failing every booking later.
  const now = Date.now();
  ics.parseBusyEvents(text, {
    rangeStart: now,
    rangeEnd: now + 90 * 86400000,
    fallbackTimezone: 'UTC',
    budget: ics.createParseBudget(),
  });
  const feedName = extractFeedName(text) || conn.name || 'iCal Feed';
  return [{
    externalId: 'feed',
    displayName: String(feedName).slice(0, 255),
    color: null,
    ctag: etag ? String(etag).slice(0, 255) : null,
    readOnly: true,
  }];
}

async function fetchBusyIntervals(conn, _calendar, from, to, { fallbackTimezone = 'UTC' } = {}) {
  const { text } = await fetchIcsFeedCached(conn);
  return ics.parseBusyEvents(text, {
    rangeStart: from,
    rangeEnd: to,
    fallbackTimezone,
    budget: ics.createParseBudget(),
  });
}

async function upsertEvent() {
  throw new AppError('iCal URL feeds are read-only and cannot receive bookings.', 400, 'CALENDAR_READ_ONLY');
}

async function deleteEvent() {
  throw new AppError('iCal URL feeds are read-only.', 400, 'CALENDAR_READ_ONLY');
}

module.exports = {
  id: 'ics',
  oauth: false,
  readOnly: true,
  normalizeFeedUrl,
  maskFeedUrl,
  isMaskedFeedUrl,
  clearFeedCache,
  clearFeedCacheForConnection,
  discoverCalendars,
  fetchBusyIntervals,
  upsertEvent,
  deleteEvent,
};
