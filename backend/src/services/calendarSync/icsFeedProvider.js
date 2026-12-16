'use strict';
/**
 * Read-only iCalendar (.ics / webcal://) URL subscription driver (#2405, PR 3).
 *
 * Allows studios to block availability against any calendar that exposes a
 * public or private .ics subscription URL (Proton Calendar, Google secret iCal
 * address, Outlook published ICS, Airbnb/Booking.com, shared team calendars).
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

/** Return a non-secret display form of a feed URL (strips query & masks long path tokens). */
function maskFeedUrl(rawUrl) {
  try {
    const parsed = new URL(normalizeFeedUrl(rawUrl));
    const segments = parsed.pathname.split('/').filter(Boolean);
    const maskedPath = segments.length > 1
      ? `/${segments[0]}/…/${segments[segments.length - 1].slice(-12)}`
      : parsed.pathname;
    return `${parsed.origin}${maskedPath}`;
  } catch (_) {
    return null;
  }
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
  const { text } = await fetchIcsFeed(conn);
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
  discoverCalendars,
  fetchBusyIntervals,
  upsertEvent,
  deleteEvent,
};
