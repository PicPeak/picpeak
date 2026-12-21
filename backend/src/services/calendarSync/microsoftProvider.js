'use strict';
/**
 * Microsoft 365 / Outlook (Microsoft Graph API v1.0, OAuth 2.0) real-time
 * two-way calendar driver (#2405, PR 3).
 *
 * Implements the same provider contract as `caldavProvider.js` & `googleProvider.js`:
 *   - `discoverCalendars(conn)` → GET /me/calendars
 *   - `fetchBusyIntervals(conn, calendar, from, to)` → GET /me/calendars/{id}/calendarView
 *     with `Prefer: outlook.timezone="UTC"` and `$select=id,iCalUId,isCancelled,showAs,start,end`
 *     so recurring events expand server-side, event titles/details never cross the
 *     wire, and PicPeak's own `iCalUId` is returned for self-event loop prevention.
 *   - `upsertEvent(conn, calendar, event)` → POST / PATCH /me/calendars/{id}/events
 *   - `deleteEvent(conn, calendar, { href })` → DELETE /me/calendars/{id}/events/{id}
 *
 * Every outbound HTTP call goes through `integrationRelay` for SSRF protection,
 * pinned DNS, response size caps, and timeouts.
 */

const { integrationRelay } = require('../../utils/integrationHttp');
const { AppError } = require('../../utils/errors');
const { _internal: tz } = require('../../utils/businessHours');
const { isValidMicrosoftTenant } = require('./oauthState');

const REQUEST_TIMEOUT_MS = 8000;
const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
const MAX_PAGES = 10;
const MICROSOFT_SCOPES = ['offline_access', 'User.Read', 'Calendars.ReadWrite'].join(' ');

function endpoints(tenantId = 'common') {
  const rawTenant = String(tenantId || 'common').trim() || 'common';
  if (!isValidMicrosoftTenant(rawTenant)) {
    throw new AppError('Invalid Microsoft tenant ID.', 400, 'VALIDATION');
  }
  const cleanTenant = encodeURIComponent(rawTenant);
  // Endpoint overrides exist for the test suite only; in production they are
  // ignored so a stray env var cannot redirect OAuth tokens to another host.
  const isTest = process.env.NODE_ENV === 'test';
  const authBase = ((isTest && process.env.MICROSOFT_CALENDAR_AUTH_BASE) || 'https://login.microsoftonline.com').replace(/\/+$/, '');
  const graphBase = ((isTest && process.env.MICROSOFT_CALENDAR_GRAPH_BASE) || 'https://graph.microsoft.com/v1.0').replace(/\/+$/, '');
  return {
    authUrl: `${authBase}/${cleanTenant}/oauth2/v2.0/authorize`,
    tokenUrl: `${authBase}/${cleanTenant}/oauth2/v2.0/token`,
    graphBase,
  };
}

function allowPrivateForEndpoints() {
  return process.env.NODE_ENV === 'test' && Boolean(process.env.MICROSOFT_CALENDAR_GRAPH_BASE);
}

async function graphRequest(url, { method = 'GET', headers = {}, body = null, accessToken = null } = {}) {
  const reqHeaders = {
    'user-agent': 'PicPeak-MicrosoftCalendar/1.0',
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
      throw new AppError('Microsoft Calendar did not respond in time.', 504, 'MICROSOFT_TIMEOUT');
    }
    throw new AppError('Could not reach Microsoft Calendar.', 502, 'MICROSOFT_UNREACHABLE');
  }

  const text = res.body ? res.body.toString('utf8') : '';
  let json = null;
  if (text) {
    try { json = JSON.parse(text); } catch (_) { json = null; }
  }
  return { status: res.status, headers: res.headers || {}, json, text };
}

function buildAuthUrl({ clientId, tenantId = 'common', redirectUri, state, codeChallenge }) {
  const url = new URL(endpoints(tenantId).authUrl);
  url.searchParams.set('client_id', clientId);
  url.searchParams.set('redirect_uri', redirectUri);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('response_mode', 'query');
  url.searchParams.set('scope', MICROSOFT_SCOPES);
  url.searchParams.set('prompt', 'select_account');
  url.searchParams.set('state', state);
  if (codeChallenge) {
    url.searchParams.set('code_challenge', codeChallenge);
    url.searchParams.set('code_challenge_method', 'S256');
  }
  return url.toString();
}

async function exchangeCode({ clientId, clientSecret, tenantId = 'common', code, redirectUri, codeVerifier }) {
  const { tokenUrl, graphBase } = endpoints(tenantId);
  const form = new URLSearchParams({
    client_id: clientId,
    client_secret: clientSecret,
    code,
    redirect_uri: redirectUri,
    grant_type: 'authorization_code',
    scope: MICROSOFT_SCOPES,
    ...(codeVerifier ? { code_verifier: codeVerifier } : {}),
  });
  const res = await graphRequest(tokenUrl, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: form.toString(),
  });
  if (res.status < 200 || res.status >= 300 || !res.json?.access_token) {
    throw new AppError('Microsoft OAuth token exchange failed. Check Client ID, Secret, Tenant ID, and Redirect URI.', 401, 'MICROSOFT_AUTH_FAILED');
  }

  let email = null;
  try {
    const me = await graphRequest(`${graphBase}/me?$select=mail,userPrincipalName`, {
      accessToken: res.json.access_token,
    });
    const rawEmail = me.json?.mail || me.json?.userPrincipalName;
    if (me.status >= 200 && me.status < 300 && rawEmail) {
      email = String(rawEmail).trim().toLowerCase();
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

async function refreshAccessToken({ clientId, clientSecret, tenantId = 'common', refreshToken }) {
  if (!refreshToken) {
    throw new AppError('Microsoft Calendar refresh token is missing. Reconnect the Microsoft account.', 401, 'MICROSOFT_AUTH_EXPIRED');
  }
  const { tokenUrl } = endpoints(tenantId);
  const form = new URLSearchParams({
    client_id: clientId,
    client_secret: clientSecret,
    refresh_token: refreshToken,
    grant_type: 'refresh_token',
    scope: MICROSOFT_SCOPES,
  });
  const res = await graphRequest(tokenUrl, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: form.toString(),
  });
  if (res.status < 200 || res.status >= 300 || !res.json?.access_token) {
    throw new AppError('Microsoft Calendar authorization expired or was revoked. Please reconnect.', 401, 'MICROSOFT_AUTH_EXPIRED');
  }
  const expiresIn = Math.max(60, Number(res.json.expires_in) || 3600);
  return {
    accessToken: res.json.access_token,
    refreshToken: res.json.refresh_token || refreshToken,
    expiresAt: Date.now() + expiresIn * 1000,
  };
}

/**
 * Follows `@odata.nextLink` pages. The next link must stay on the Graph origin
 * (never forward the bearer token elsewhere) and the walk is capped; hitting
 * the cap throws so the connection's fail_closed policy applies instead of
 * silently treating a truncated list as complete.
 */
async function graphPaged(firstUrl, { accessToken, headers, onForbidden, onFailure }) {
  const graphOrigin = new URL(endpoints().graphBase).origin;
  const items = [];
  let url = firstUrl;
  let pages = 0;
  while (url) {
    if (pages >= MAX_PAGES) {
      throw new AppError('Microsoft Calendar returned too many pages; refusing to use a truncated result.', 502, 'MICROSOFT_PAGINATION_EXCEEDED');
    }
    pages += 1;
    const res = await graphRequest(url, { accessToken, headers });
    if (res.status === 401 || res.status === 403) throw onForbidden(res);
    if (res.status < 200 || res.status >= 300 || !Array.isArray(res.json?.value)) throw onFailure(res);
    items.push(...res.json.value);
    const next = res.json['@odata.nextLink'];
    if (!next) break;
    let nextUrl;
    try { nextUrl = new URL(String(next)); } catch (_) { nextUrl = null; }
    if (!nextUrl || nextUrl.origin !== graphOrigin) {
      throw new AppError('Microsoft Calendar returned an unexpected pagination link.', 502, 'MICROSOFT_PAGINATION_INVALID');
    }
    url = nextUrl.toString();
  }
  return items;
}

async function discoverCalendars(conn) {
  const { graphBase } = endpoints();
  const url = `${graphBase}/me/calendars?$select=id,name,hexColor,canEdit,isDefaultCalendar&$top=100`;
  const values = await graphPaged(url, {
    accessToken: conn.accessToken,
    onForbidden: () => new AppError('Microsoft Calendar access was denied. Reconnect the account.', 401, 'MICROSOFT_AUTH_FAILED'),
    onFailure: (res) => new AppError(`Microsoft Calendar list failed (HTTP ${res.status}).`, 502, 'MICROSOFT_DISCOVERY_FAILED'),
  });
  const items = values
    .filter((item) => item && item.id)
    .map((item) => ({
      externalId: String(item.id),
      displayName: String(item.name || item.id).slice(0, 255),
      color: item.hexColor && String(item.hexColor).startsWith('#') ? String(item.hexColor).slice(0, 32) : null,
      ctag: null,
      readOnly: item.canEdit === false,
    }));
  if (!items.length) {
    throw new AppError('No calendars were found on this Microsoft account.', 404, 'MICROSOFT_NO_CALENDARS');
  }
  return items;
}

function validZone(zone) {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: zone });
    return zone;
  } catch (_) {
    return 'UTC';
  }
}

/**
 * Graph returns wall-clock dateTimes in the zone requested via
 * `Prefer: outlook.timezone`. We request the studio zone so all-day events
 * (midnight-to-midnight local) land on the studio's days, then convert the
 * wall clock back to an instant.
 */
function parseGraphDateTime(boundary, zone) {
  if (!boundary || !boundary.dateTime) return null;
  const raw = String(boundary.dateTime).trim();
  if (/[zZ]$|[+-]\d{2}:\d{2}$/.test(raw)) {
    const ms = Date.parse(raw);
    return Number.isFinite(ms) ? ms : null;
  }
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})/.exec(raw);
  if (!m) return null;
  const effective = boundary.timeZone === 'UTC' ? 'UTC' : validZone(zone);
  try {
    return tz.zonedWallClockToUtc(Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4]), Number(m[5]), effective).getTime();
  } catch (_) {
    return null;
  }
}

async function fetchBusyIntervals(conn, calendar, from, to, { fallbackTimezone = 'UTC' } = {}) {
  const fromDate = from instanceof Date ? from : new Date(from);
  const toDate = to instanceof Date ? to : new Date(to);
  const zone = validZone(fallbackTimezone || 'UTC');
  const { graphBase } = endpoints();
  const url = new URL(`${graphBase}/me/calendars/${encodeURIComponent(calendar.externalId)}/calendarView`);
  url.searchParams.set('startDateTime', fromDate.toISOString());
  url.searchParams.set('endDateTime', toDate.toISOString());
  // Narrow $select: never request subject, body, attendees, or location.
  url.searchParams.set('$select', 'id,iCalUId,isCancelled,isAllDay,showAs,start,end');
  url.searchParams.set('$top', '500');

  const values = await graphPaged(url.toString(), {
    accessToken: conn.accessToken,
    headers: { prefer: `outlook.timezone="${zone}"` },
    onForbidden: () => new AppError('Microsoft Calendar authorization expired or was revoked.', 401, 'MICROSOFT_AUTH_FAILED'),
    onFailure: (res) => new AppError(`Microsoft Calendar availability query failed (HTTP ${res.status}).`, 502, 'MICROSOFT_QUERY_FAILED'),
  });

  const intervals = [];
  for (const item of values) {
    if (!item || item.isCancelled === true) continue;
    const showAs = String(item.showAs || 'busy').toLowerCase();
    if (showAs === 'free') continue;
    const start = parseGraphDateTime(item.start, zone);
    const end = parseGraphDateTime(item.end, zone);
    if (start == null || end == null || end <= start) continue;
    if (end <= fromDate.getTime() || start >= toDate.getTime()) continue;
    intervals.push({
      uid: item.iCalUId || item.id || null,
      start,
      end,
    });
  }
  return intervals;
}

async function upsertEvent(conn, calendar, event) {
  const { graphBase } = endpoints();
  const payload = {
    subject: event.summary,
    body: {
      contentType: 'text',
      content: event.description || '',
    },
    start: {
      dateTime: new Date(event.startsAt).toISOString().replace(/Z$/, ''),
      timeZone: 'UTC',
    },
    end: {
      dateTime: new Date(event.endsAt).toISOString().replace(/Z$/, ''),
      timeZone: 'UTC',
    },
    showAs: event.status === 'TENTATIVE' ? 'tentative' : 'busy',
  };

  const calPath = `${graphBase}/me/calendars/${encodeURIComponent(calendar.externalId)}/events`;
  const isUpdate = Boolean(event.href);
  const url = isUpdate ? `${calPath}/${encodeURIComponent(event.href)}` : calPath;
  const method = isUpdate ? 'PATCH' : 'POST';

  // ImmutableId keeps the stored event id stable if the item is moved between folders.
  const headers = {
    'content-type': 'application/json; charset=utf-8',
    prefer: 'IdType="ImmutableId"',
  };
  if (isUpdate && event.etag) headers['if-match'] = event.etag;

  const res = await graphRequest(url, {
    method,
    accessToken: conn.accessToken,
    headers,
    body: JSON.stringify(payload),
  });
  if (res.status === 412) {
    throw new AppError(
      'Microsoft Calendar event was modified externally (HTTP 412). It was not overwritten.',
      409,
      'MICROSOFT_ETAG_CONFLICT',
    );
  }
  if (res.status === 401 || res.status === 403) {
    throw new AppError('Microsoft Calendar denied event write. Reconnect the account.', 401, 'MICROSOFT_AUTH_FAILED');
  }
  if (res.status < 200 || res.status >= 300 || !res.json?.id) {
    throw new AppError(`Microsoft Calendar rejected event write (HTTP ${res.status}).`, 502, 'MICROSOFT_WRITE_FAILED');
  }
  return {
    uid: res.json.iCalUId || res.json.id || event.uid,
    href: String(res.json.id),
    etag: res.json['@odata.etag'] ? String(res.json['@odata.etag']).slice(0, 255) : null,
  };
}

async function deleteEvent(conn, calendar, { href, etag = null }) {
  if (!href) return { deleted: true };
  const { graphBase } = endpoints();
  const url = `${graphBase}/me/calendars/${encodeURIComponent(calendar.externalId)}/events/${encodeURIComponent(href)}`;
  const headers = { prefer: 'IdType="ImmutableId"', ...(etag ? { 'if-match': etag } : {}) };
  const res = await graphRequest(url, { method: 'DELETE', accessToken: conn.accessToken, headers });
  if (res.status === 412) {
    throw new AppError(
      'Microsoft Calendar event changed before deletion (HTTP 412). Left untouched.',
      409,
      'MICROSOFT_ETAG_CONFLICT',
    );
  }
  if (res.status === 404 || res.status === 410 || (res.status >= 200 && res.status < 300)) {
    return { deleted: true };
  }
  throw new AppError(`Microsoft Calendar rejected event delete (HTTP ${res.status}).`, 502, 'MICROSOFT_DELETE_FAILED');
}

// The Microsoft identity platform has no RFC 7009 revocation endpoint for
// delegated refresh tokens; disconnecting removes PicPeak's stored copy and the
// user can remove the app under "My Apps". Kept as a no-op for contract parity.
async function revokeToken() {
  return { revoked: false };
}

module.exports = {
  id: 'microsoft',
  oauth: true,
  buildAuthUrl,
  exchangeCode,
  refreshAccessToken,
  discoverCalendars,
  fetchBusyIntervals,
  upsertEvent,
  deleteEvent,
  revokeToken,
};
