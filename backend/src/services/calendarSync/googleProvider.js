'use strict';
/**
 * Google Calendar API v3 (OAuth 2.0) real-time two-way calendar driver (#2405, PR 2).
 *
 * Implements the same provider contract as `caldavProvider.js`:
 *   - `discoverCalendars(conn)` → GET /users/me/calendarList (paginated, capped)
 *   - `fetchBusyIntervals(conn, calendar, from, to)` → GET /calendars/{id}/events
 *     with `singleEvents=true`, `orderBy=startTime`, and narrow
 *     `fields=nextPageToken,timeZone,items(id,iCalUID,status,transparency,start,end)`
 *     so recurring events expand server-side, event titles/details never cross
 *     the wire, pagination is complete (failing closed if cap exceeded), and
 *     PicPeak's own `iCalUID` is returned for self-event loop prevention.
 *   - `upsertEvent(conn, calendar, event)` → idempotent POST (deterministic
 *     base32hex id, 409 → PATCH) / conditional PATCH with `If-Match` (412 fails
 *     without silent overwrite).
 *   - `deleteEvent(conn, calendar, { href, etag })` → conditional DELETE with
 *     `If-Match` (412 fails without silent deletion).
 *   - `revokeToken(conn)` → best-effort token revocation on disconnect.
 *
 * Every outbound HTTP call goes through `integrationRelay` for SSRF protection,
 * pinned DNS, response size caps, and timeouts.
 */

const crypto = require('crypto');
const { integrationRelay } = require('../../utils/integrationHttp');
const { AppError } = require('../../utils/errors');
const { _internal: tz } = require('../../utils/businessHours');

const REQUEST_TIMEOUT_MS = 8000;
const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
const MAX_PAGES = 10;

// Least-privilege scopes: manage events and list calendars (no ACL / calendar deletion).
const GOOGLE_SCOPES = [
  'https://www.googleapis.com/auth/calendar.events',
  'https://www.googleapis.com/auth/calendar.calendarlist.readonly',
  'https://www.googleapis.com/auth/userinfo.email',
].join(' ');

function isTestMode() {
  return process.env.NODE_ENV === 'test';
}

function endpoints() {
  // Endpoint overrides are honored ONLY in automated tests so production env
  // misconfiguration can never redirect OAuth secrets or tokens elsewhere.
  const test = isTestMode();
  return {
    authUrl: (test && process.env.GOOGLE_CALENDAR_AUTH_URL) || 'https://accounts.google.com/o/oauth2/v2/auth',
    tokenUrl: (test && process.env.GOOGLE_CALENDAR_TOKEN_URL) || 'https://oauth2.googleapis.com/token',
    revokeUrl: (test && process.env.GOOGLE_CALENDAR_REVOKE_URL) || 'https://oauth2.googleapis.com/revoke',
    apiBase: ((test && process.env.GOOGLE_CALENDAR_API_BASE) || 'https://www.googleapis.com/calendar/v3').replace(/\/+$/, ''),
    userInfoUrl: (test && process.env.GOOGLE_CALENDAR_USERINFO_URL) || 'https://www.googleapis.com/oauth2/v2/userinfo',
  };
}

function allowPrivateForEndpoints() {
  return isTestMode() && Boolean(process.env.GOOGLE_CALENDAR_API_BASE);
}

/**
 * Derive a deterministic Google Calendar event ID (base32hex `[a-v0-9]`,
 * length 5..1024 per Calendar API v3 docs) from a PicPeak booking UID so
 * retried POST inserts are idempotent.
 */
function deterministicGoogleEventId(uid) {
  const digest = crypto.createHash('sha256').update(String(uid || ''), 'utf8').digest();
  // RFC 4648 base32hex alphabet (lowercase a-v, 0-9).
  const alphabet = '0123456789abcdefghijklmnopqrstuv';
  let bits = 0;
  let value = 0;
  let out = 'pp';
  for (let i = 0; i < 20; i += 1) {
    value = (value << 8) | digest[i];
    bits += 8;
    while (bits >= 5) {
      out += alphabet[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) {
    out += alphabet[(value << (5 - bits)) & 31];
  }
  return out;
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

function buildAuthUrl({ clientId, redirectUri, state, codeChallenge }) {
  const url = new URL(endpoints().authUrl);
  url.searchParams.set('client_id', clientId);
  url.searchParams.set('redirect_uri', redirectUri);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('scope', GOOGLE_SCOPES);
  url.searchParams.set('access_type', 'offline');
  url.searchParams.set('prompt', 'consent');
  url.searchParams.set('state', state);
  if (codeChallenge) {
    url.searchParams.set('code_challenge', codeChallenge);
    url.searchParams.set('code_challenge_method', 'S256');
  }
  return url.toString();
}

async function exchangeCode({ clientId, clientSecret, code, redirectUri, codeVerifier }) {
  const form = new URLSearchParams({
    code,
    client_id: clientId,
    client_secret: clientSecret,
    redirect_uri: redirectUri,
    grant_type: 'authorization_code',
    ...(codeVerifier ? { code_verifier: codeVerifier } : {}),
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

/** Best-effort token revocation when disconnecting a Google Calendar connection. */
async function revokeToken(conn) {
  const token = conn?.refreshToken || conn?.accessToken;
  if (!token) return;
  try {
    const form = new URLSearchParams({ token });
    await googleRequest(endpoints().revokeUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: form.toString(),
    });
  } catch (_) {
    // Best effort: never prevent an admin from disconnecting a broken account.
  }
}

async function discoverCalendars(conn) {
  const allItems = [];
  let pageToken = null;
  let pages = 0;

  while (pages < MAX_PAGES) {
    pages += 1;
    const url = new URL(`${endpoints().apiBase}/users/me/calendarList`);
    url.searchParams.set('minAccessRole', 'freeBusyReader');
    url.searchParams.set('maxResults', '250');
    if (pageToken) url.searchParams.set('pageToken', pageToken);

    const res = await googleRequest(url.toString(), { accessToken: conn.accessToken });
    if (res.status === 401 || res.status === 403) {
      throw new AppError('Google Calendar access was denied. Reconnect the account.', 401, 'GOOGLE_AUTH_FAILED');
    }
    if (res.status < 200 || res.status >= 300 || !Array.isArray(res.json?.items)) {
      throw new AppError(`Google Calendar list failed (HTTP ${res.status}).`, 502, 'GOOGLE_DISCOVERY_FAILED');
    }
    for (const item of res.json.items) {
      if (!item || !item.id || item.deleted) continue;
      const role = String(item.accessRole || '').toLowerCase();
      const writable = role === 'owner' || role === 'writer';
      allItems.push({
        externalId: String(item.id),
        displayName: String(item.summaryOverride || item.summary || item.id).slice(0, 255),
        color: item.backgroundColor ? String(item.backgroundColor).slice(0, 32) : null,
        ctag: item.etag ? String(item.etag).slice(0, 255) : null,
        readOnly: !writable,
      });
    }
    pageToken = res.json.nextPageToken || null;
    if (!pageToken) break;
  }

  if (pageToken) {
    throw new AppError('Google account has more calendars than the supported pagination limit.', 502, 'GOOGLE_PAGINATION_EXCEEDED');
  }
  if (!allItems.length) {
    throw new AppError('No calendars were found on this Google account.', 404, 'GOOGLE_NO_CALENDARS');
  }
  return allItems;
}

function parseGoogleTime(boundary, calendarTimeZone, fallbackTimezone) {
  if (!boundary) return null;
  if (boundary.dateTime) {
    const ms = Date.parse(boundary.dateTime);
    return Number.isFinite(ms) ? ms : null;
  }
  if (boundary.date) {
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(boundary.date));
    if (!m) return null;
    const zone = boundary.timeZone || calendarTimeZone || fallbackTimezone || 'UTC';
    try {
      return tz.zonedWallClockToUtc(Number(m[1]), Number(m[2]), Number(m[3]), 0, 0, zone).getTime();
    } catch (_) {
      try {
        return tz.zonedWallClockToUtc(Number(m[1]), Number(m[2]), Number(m[3]), 0, 0, fallbackTimezone || 'UTC').getTime();
      } catch (_2) {
        return Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
      }
    }
  }
  return null;
}

async function fetchBusyIntervals(conn, calendar, from, to, { fallbackTimezone = 'UTC' } = {}) {
  const fromDate = from instanceof Date ? from : new Date(from);
  const toDate = to instanceof Date ? to : new Date(to);
  const intervals = [];
  let pageToken = null;
  let pages = 0;

  while (pages < MAX_PAGES) {
    pages += 1;
    const url = new URL(`${endpoints().apiBase}/calendars/${encodeURIComponent(calendar.externalId)}/events`);
    url.searchParams.set('singleEvents', 'true');
    url.searchParams.set('orderBy', 'startTime');
    url.searchParams.set('timeMin', fromDate.toISOString());
    url.searchParams.set('timeMax', toDate.toISOString());
    url.searchParams.set('maxResults', '500');
    // Narrow field mask: never request summary, description, attendees, or location.
    url.searchParams.set('fields', 'nextPageToken,timeZone,items(id,iCalUID,status,transparency,start,end)');
    if (pageToken) url.searchParams.set('pageToken', pageToken);

    const res = await googleRequest(url.toString(), { accessToken: conn.accessToken });
    if (res.status === 401 || res.status === 403) {
      throw new AppError('Google Calendar authorization expired or was revoked.', 401, 'GOOGLE_AUTH_FAILED');
    }
    if (res.status < 200 || res.status >= 300) {
      throw new AppError(`Google Calendar availability query failed (HTTP ${res.status}).`, 502, 'GOOGLE_QUERY_FAILED');
    }

    const calendarTz = res.json?.timeZone || null;
    for (const item of res.json?.items || []) {
      if (!item || item.status === 'cancelled' || item.transparency === 'transparent') continue;
      const start = parseGoogleTime(item.start, calendarTz, fallbackTimezone);
      const end = parseGoogleTime(item.end, calendarTz, fallbackTimezone);
      if (start == null || end == null || end <= start) continue;
      if (end <= fromDate.getTime() || start >= toDate.getTime()) continue;
      intervals.push({
        uid: item.iCalUID || item.id || null,
        start,
        end,
      });
    }

    pageToken = res.json?.nextPageToken || null;
    if (!pageToken) break;
  }

  // Never silently truncate busy events: fail closed so unverified slots aren't booked.
  if (pageToken) {
    throw new AppError('Google Calendar returned more events than the pagination limit for this window.', 502, 'GOOGLE_PAGINATION_EXCEEDED');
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
        ...(event.bookingId != null && Number.isInteger(Number(event.bookingId)) ? { picpeakBookingId: String(event.bookingId) } : {}),
        ...(event.reference ? { picpeakBookingRef: String(event.reference) } : {}),
      },
    },
  };

  const calPath = `${endpoints().apiBase}/calendars/${encodeURIComponent(calendar.externalId)}/events`;
  const isUpdate = Boolean(event.href);
  const deterministicId = !isUpdate ? deterministicGoogleEventId(event.uid) : null;
  const headers = { 'content-type': 'application/json; charset=utf-8' };
  if (isUpdate && event.etag) {
    headers['if-match'] = event.etag;
  }

  let res;
  if (isUpdate) {
    res = await googleRequest(`${calPath}/${encodeURIComponent(event.href)}`, {
      method: 'PATCH',
      accessToken: conn.accessToken,
      headers,
      body: JSON.stringify(payload),
    });
  } else {
    res = await googleRequest(calPath, {
      method: 'POST',
      accessToken: conn.accessToken,
      headers,
      body: JSON.stringify({ id: deterministicId, ...payload }),
    });
    // Idempotent insert: if a previous attempt timed out after creating the
    // event with this deterministic id, 409 means it already exists — PATCH it.
    if (res.status === 409) {
      res = await googleRequest(`${calPath}/${encodeURIComponent(deterministicId)}`, {
        method: 'PATCH',
        accessToken: conn.accessToken,
        headers: { 'content-type': 'application/json; charset=utf-8' },
        body: JSON.stringify(payload),
      });
    }
  }

  if (res.status === 412) {
    throw new AppError(
      'Google Calendar event was modified externally (HTTP 412). Refresh or update it manually.',
      409,
      'GOOGLE_ETAG_CONFLICT',
    );
  }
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

async function deleteEvent(conn, calendar, { href, etag = null }) {
  if (!href) return { deleted: true };
  const url = `${endpoints().apiBase}/calendars/${encodeURIComponent(calendar.externalId)}/events/${encodeURIComponent(href)}`;
  const headers = etag ? { 'if-match': etag } : {};
  const res = await googleRequest(url, { method: 'DELETE', accessToken: conn.accessToken, headers });
  if (res.status === 412) {
    throw new AppError(
      'Google Calendar event changed before deletion (HTTP 412). Left untouched to avoid removing a newer edit.',
      409,
      'GOOGLE_ETAG_CONFLICT',
    );
  }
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
  revokeToken,
  discoverCalendars,
  fetchBusyIntervals,
  upsertEvent,
  deleteEvent,
  _internal: { deterministicGoogleEventId, GOOGLE_SCOPES, MAX_PAGES },
};
