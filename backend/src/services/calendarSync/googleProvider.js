'use strict';
/**
 * Google Calendar API v3 (OAuth 2.0) real-time two-way calendar driver (#2405, PR 2).
 *
 * Implements the same provider contract as `caldavProvider.js`:
 *   - `discoverCalendars(conn)` → GET /users/me/calendarList
 *   - `fetchBusyIntervals(conn, calendar, from, to)` → GET /calendars/{id}/events
 *     with `singleEvents=true` and narrow `fields=items(id,iCalUID,status,transparency,start,end)`
 *     so recurring events expand server-side, event titles/details never cross
 *     the wire, and PicPeak's own `iCalUID` is returned for self-event loop prevention.
 *   - `upsertEvent(conn, calendar, event)` → POST / PATCH /calendars/{id}/events
 *   - `deleteEvent(conn, calendar, { href })` → DELETE /calendars/{id}/events/{eventId}
 *
 * Every outbound HTTP call goes through `integrationRelay` for SSRF protection,
 * pinned DNS, response size caps, and timeouts.
 */

const { integrationRelay } = require('../../utils/integrationHttp');
const { AppError } = require('../../utils/errors');
const { _internal: tz } = require('../../utils/businessHours');

const REQUEST_TIMEOUT_MS = 8000;
const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
const GOOGLE_SCOPES = [
  'https://www.googleapis.com/auth/calendar',
  'https://www.googleapis.com/auth/userinfo.email',
].join(' ');

function endpoints() {
  return {
    authUrl: process.env.GOOGLE_CALENDAR_AUTH_URL || 'https://accounts.google.com/o/oauth2/v2/auth',
    tokenUrl: process.env.GOOGLE_CALENDAR_TOKEN_URL || 'https://oauth2.googleapis.com/token',
    apiBase: (process.env.GOOGLE_CALENDAR_API_BASE || 'https://www.googleapis.com/calendar/v3').replace(/\/+$/, ''),
    userInfoUrl: process.env.GOOGLE_CALENDAR_USERINFO_URL || 'https://www.googleapis.com/oauth2/v2/userinfo',
  };
}

function allowPrivateForEndpoints() {
  // Only true in automated tests pointing env overrides at 127.0.0.1.
  return process.env.NODE_ENV === 'test' && Boolean(process.env.GOOGLE_CALENDAR_API_BASE);
}

async function googleRequest(url, { method = 'GET', headers = {}, body = null, accessToken = null } = {}) {
  const reqHeaders = {
    'user-agent': 'PicPeak-GoogleCalendar/1.0',
    ...(accessToken ? { authorization: `Bearer ${accessToken}` } : {}),
    ...headers,
  };
  const bodyBuf = body != null ? Buffer.from(body, 'utf8') : undefined;
  let res;
  try {
    res = await integrationRelay(url, {
      method,
      headers: reqHeaders,
      body: bodyBuf,
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      maxBytes: MAX_RESPONSE_BYTES,
      allowPrivate: allowPrivateForEndpoints(),
    });
  } catch (err) {
    if (err.name === 'TimeoutError' || /timed out|abort/i.test(String(err.message))) {
      throw new AppError('Google Calendar did not respond in time.', 504, 'GOOGLE_TIMEOUT');
    }
    throw new AppError('Could not reach Google Calendar.', 502, 'GOOGLE_UNREACHABLE');
  }

  const text = res.body ? res.body.toString('utf8') : '';
  let json = null;
  if (text) {
    try { json = JSON.parse(text); } catch (_) { json = null; }
  }
  return { status: res.status, headers: res.headers || {}, json, text };
}

function buildAuthUrl({ clientId, redirectUri, state }) {
  const url = new URL(endpoints().authUrl);
  url.searchParams.set('client_id', clientId);
  url.searchParams.set('redirect_uri', redirectUri);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('scope', GOOGLE_SCOPES);
  url.searchParams.set('access_type', 'offline');
  url.searchParams.set('prompt', 'consent');
  url.searchParams.set('state', state);
  return url.toString();
}

async function exchangeCode({ clientId, clientSecret, code, redirectUri }) {
  const form = new URLSearchParams({
    code,
    client_id: clientId,
    client_secret: clientSecret,
    redirect_uri: redirectUri,
    grant_type: 'authorization_code',
  });
  const res = await googleRequest(endpoints().tokenUrl, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: form.toString(),
  });
  if (res.status < 200 || res.status >= 300 || !res.json?.access_token) {
    throw new AppError('Google OAuth token exchange failed. Check Client ID, Secret, and Redirect URI.', 401, 'GOOGLE_AUTH_FAILED');
  }

  let email = null;
  try {
    const info = await googleRequest(endpoints().userInfoUrl, { accessToken: res.json.access_token });
    if (info.status >= 200 && info.status < 300 && info.json?.email) {
      email = String(info.json.email).trim().toLowerCase();
    }
  } catch (_) { /* optional */ }

  const expiresIn = Math.max(60, Number(res.json.expires_in) || 3600);
  return {
    accessToken: res.json.access_token,
    refreshToken: res.json.refresh_token || null,
    expiresAt: Date.now() + expiresIn * 1000,
    email,
  };
}

async function refreshAccessToken({ clientId, clientSecret, refreshToken }) {
  if (!refreshToken) {
    throw new AppError('Google Calendar refresh token is missing. Reconnect the Google account.', 401, 'GOOGLE_AUTH_EXPIRED');
  }
  const form = new URLSearchParams({
    client_id: clientId,
    client_secret: clientSecret,
    refresh_token: refreshToken,
    grant_type: 'refresh_token',
  });
  const res = await googleRequest(endpoints().tokenUrl, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: form.toString(),
  });
  if (res.status < 200 || res.status >= 300 || !res.json?.access_token) {
    throw new AppError('Google Calendar authorization expired or was revoked. Please reconnect.', 401, 'GOOGLE_AUTH_EXPIRED');
  }
  const expiresIn = Math.max(60, Number(res.json.expires_in) || 3600);
  return {
    accessToken: res.json.access_token,
    refreshToken: res.json.refresh_token || refreshToken,
    expiresAt: Date.now() + expiresIn * 1000,
  };
}

async function discoverCalendars(conn) {
  const url = `${endpoints().apiBase}/users/me/calendarList?minAccessRole=freeBusyReader`;
  const res = await googleRequest(url, { accessToken: conn.accessToken });
  if (res.status === 401 || res.status === 403) {
    throw new AppError('Google Calendar access was denied. Reconnect the account.', 401, 'GOOGLE_AUTH_FAILED');
  }
  if (res.status < 200 || res.status >= 300 || !Array.isArray(res.json?.items)) {
    throw new AppError(`Google Calendar list failed (HTTP ${res.status}).`, 502, 'GOOGLE_DISCOVERY_FAILED');
  }
  const items = res.json.items
    .filter((item) => item && item.id && !item.deleted)
    .map((item) => {
      const role = String(item.accessRole || '').toLowerCase();
      const writable = role === 'owner' || role === 'writer';
      return {
        externalId: String(item.id),
        displayName: String(item.summaryOverride || item.summary || item.id).slice(0, 255),
        color: item.backgroundColor ? String(item.backgroundColor).slice(0, 32) : null,
        ctag: item.etag ? String(item.etag).slice(0, 255) : null,
        readOnly: !writable,
      };
    });
  if (!items.length) {
    throw new AppError('No calendars were found on this Google account.', 404, 'GOOGLE_NO_CALENDARS');
  }
  return items;
}

function parseGoogleTime(boundary, fallbackTimezone) {
  if (!boundary) return null;
  if (boundary.dateTime) {
    const ms = Date.parse(boundary.dateTime);
    return Number.isFinite(ms) ? ms : null;
  }
  if (boundary.date) {
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(boundary.date));
    if (!m) return null;
    const zone = boundary.timeZone || fallbackTimezone || 'UTC';
    try {
      return tz.zonedWallClockToUtc(Number(m[1]), Number(m[2]), Number(m[3]), 0, 0, zone).getTime();
    } catch (_) {
      return Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
    }
  }
  return null;
}

async function fetchBusyIntervals(conn, calendar, from, to, { fallbackTimezone = 'UTC' } = {}) {
  const fromDate = from instanceof Date ? from : new Date(from);
  const toDate = to instanceof Date ? to : new Date(to);
  const url = new URL(`${endpoints().apiBase}/calendars/${encodeURIComponent(calendar.externalId)}/events`);
  url.searchParams.set('singleEvents', 'true');
  url.searchParams.set('timeMin', fromDate.toISOString());
  url.searchParams.set('timeMax', toDate.toISOString());
  url.searchParams.set('maxResults', '500');
  // Narrow field mask: never request summary, description, attendees, or location.
  url.searchParams.set('fields', 'items(id,iCalUID,status,transparency,start,end)');

  const res = await googleRequest(url.toString(), { accessToken: conn.accessToken });
  if (res.status === 401 || res.status === 403) {
    throw new AppError('Google Calendar authorization expired or was revoked.', 401, 'GOOGLE_AUTH_FAILED');
  }
  if (res.status < 200 || res.status >= 300) {
    throw new AppError(`Google Calendar availability query failed (HTTP ${res.status}).`, 502, 'GOOGLE_QUERY_FAILED');
  }

  const intervals = [];
  for (const item of res.json?.items || []) {
    if (!item || item.status === 'cancelled' || item.transparency === 'transparent') continue;
    const start = parseGoogleTime(item.start, fallbackTimezone);
    const end = parseGoogleTime(item.end, fallbackTimezone);
    if (start == null || end == null || end <= start) continue;
    if (end <= fromDate.getTime() || start >= toDate.getTime()) continue;
    intervals.push({
      uid: item.iCalUID || item.id || null,
      start,
      end,
    });
  }
  return intervals;
}

async function upsertEvent(conn, calendar, event) {
  const payload = {
    summary: event.summary,
    description: event.description || '',
    start: { dateTime: new Date(event.startsAt).toISOString() },
    end: { dateTime: new Date(event.endsAt).toISOString() },
    transparency: 'opaque',
    status: event.status === 'TENTATIVE' ? 'tentative' : 'confirmed',
    extendedProperties: {
      private: {
        ...(event.bookingId != null ? { picpeakBookingId: String(event.bookingId) } : {}),
        ...(event.reference ? { picpeakBookingRef: String(event.reference) } : {}),
      },
    },
  };

  const calPath = `${endpoints().apiBase}/calendars/${encodeURIComponent(calendar.externalId)}/events`;
  const isUpdate = Boolean(event.href);
  const url = isUpdate ? `${calPath}/${encodeURIComponent(event.href)}` : calPath;
  const method = isUpdate ? 'PATCH' : 'POST';

  const res = await googleRequest(url, {
    method,
    accessToken: conn.accessToken,
    headers: { 'content-type': 'application/json; charset=utf-8' },
    body: JSON.stringify(payload),
  });
  if (res.status === 401 || res.status === 403) {
    throw new AppError('Google Calendar denied event write. Reconnect the account.', 401, 'GOOGLE_AUTH_FAILED');
  }
  if (res.status < 200 || res.status >= 300 || !res.json?.id) {
    throw new AppError(`Google Calendar rejected event write (HTTP ${res.status}).`, 502, 'GOOGLE_WRITE_FAILED');
  }
  return {
    uid: res.json.iCalUID || res.json.id || event.uid,
    href: String(res.json.id),
    etag: res.json.etag ? String(res.json.etag).slice(0, 255) : null,
  };
}

async function deleteEvent(conn, calendar, { href }) {
  if (!href) return { deleted: true };
  const url = `${endpoints().apiBase}/calendars/${encodeURIComponent(calendar.externalId)}/events/${encodeURIComponent(href)}`;
  const res = await googleRequest(url, { method: 'DELETE', accessToken: conn.accessToken });
  if (res.status === 404 || res.status === 410 || (res.status >= 200 && res.status < 300)) {
    return { deleted: true };
  }
  throw new AppError(`Google Calendar rejected event delete (HTTP ${res.status}).`, 502, 'GOOGLE_DELETE_FAILED');
}

module.exports = {
  id: 'google',
  oauth: true,
  buildAuthUrl,
  exchangeCode,
  refreshAccessToken,
  discoverCalendars,
  fetchBusyIntervals,
  upsertEvent,
  deleteEvent,
};
