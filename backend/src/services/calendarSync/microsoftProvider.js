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

const REQUEST_TIMEOUT_MS = 8000;
const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
const MICROSOFT_SCOPES = ['offline_access', 'User.Read', 'Calendars.ReadWrite'].join(' ');

function endpoints(tenantId = 'common') {
  const cleanTenant = encodeURIComponent(String(tenantId || 'common').trim() || 'common');
  const authBase = (process.env.MICROSOFT_CALENDAR_AUTH_BASE || 'https://login.microsoftonline.com').replace(/\/+$/, '');
  const graphBase = (process.env.MICROSOFT_CALENDAR_GRAPH_BASE || 'https://graph.microsoft.com/v1.0').replace(/\/+$/, '');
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

function buildAuthUrl({ clientId, tenantId = 'common', redirectUri, state }) {
  const url = new URL(endpoints(tenantId).authUrl);
  url.searchParams.set('client_id', clientId);
  url.searchParams.set('redirect_uri', redirectUri);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('response_mode', 'query');
  url.searchParams.set('scope', MICROSOFT_SCOPES);
  url.searchParams.set('prompt', 'select_account');
  url.searchParams.set('state', state);
  return url.toString();
}

async function exchangeCode({ clientId, clientSecret, tenantId = 'common', code, redirectUri }) {
  const { tokenUrl, graphBase } = endpoints(tenantId);
  const form = new URLSearchParams({
    client_id: clientId,
    client_secret: clientSecret,
    code,
    redirect_uri: redirectUri,
    grant_type: 'authorization_code',
    scope: MICROSOFT_SCOPES,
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

async function discoverCalendars(conn) {
  const { graphBase } = endpoints();
  const url = `${graphBase}/me/calendars?$select=id,name,hexColor,canEdit,isDefaultCalendar&$top=100`;
  const res = await graphRequest(url, { accessToken: conn.accessToken });
  if (res.status === 401 || res.status === 403) {
    throw new AppError('Microsoft Calendar access was denied. Reconnect the account.', 401, 'MICROSOFT_AUTH_FAILED');
  }
  if (res.status < 200 || res.status >= 300 || !Array.isArray(res.json?.value)) {
    throw new AppError(`Microsoft Calendar list failed (HTTP ${res.status}).`, 502, 'MICROSOFT_DISCOVERY_FAILED');
  }
  const items = res.json.value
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

function parseGraphUtcDateTime(boundary) {
  if (!boundary || !boundary.dateTime) return null;
  let raw = String(boundary.dateTime).trim();
  // Microsoft Graph returns UTC dateTimes without a trailing 'Z' when Prefer: outlook.timezone="UTC" is sent.
  if (!/[zZ]|[+-]\d{2}:\d{2}$/.test(raw)) {
    raw = `${raw}Z`;
  }
  const ms = Date.parse(raw);
  return Number.isFinite(ms) ? ms : null;
}

async function fetchBusyIntervals(conn, calendar, from, to) {
  const fromDate = from instanceof Date ? from : new Date(from);
  const toDate = to instanceof Date ? to : new Date(to);
  const { graphBase } = endpoints();
  const url = new URL(`${graphBase}/me/calendars/${encodeURIComponent(calendar.externalId)}/calendarView`);
  url.searchParams.set('startDateTime', fromDate.toISOString());
  url.searchParams.set('endDateTime', toDate.toISOString());
  // Narrow $select: never request subject, body, attendees, or location.
  url.searchParams.set('$select', 'id,iCalUId,isCancelled,showAs,start,end');
  url.searchParams.set('$top', '500');

  const res = await graphRequest(url.toString(), {
    accessToken: conn.accessToken,
    headers: { prefer: 'outlook.timezone="UTC"' },
  });
  if (res.status === 401 || res.status === 403) {
    throw new AppError('Microsoft Calendar authorization expired or was revoked.', 401, 'MICROSOFT_AUTH_FAILED');
  }
  if (res.status < 200 || res.status >= 300) {
    throw new AppError(`Microsoft Calendar availability query failed (HTTP ${res.status}).`, 502, 'MICROSOFT_QUERY_FAILED');
  }

  const intervals = [];
  for (const item of res.json?.value || []) {
    if (!item || item.isCancelled === true) continue;
    const showAs = String(item.showAs || 'busy').toLowerCase();
    if (showAs === 'free') continue;
    const start = parseGraphUtcDateTime(item.start);
    const end = parseGraphUtcDateTime(item.end);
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

  const res = await graphRequest(url, {
    method,
    accessToken: conn.accessToken,
    headers: { 'content-type': 'application/json; charset=utf-8' },
    body: JSON.stringify(payload),
  });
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

async function deleteEvent(conn, calendar, { href }) {
  if (!href) return { deleted: true };
  const { graphBase } = endpoints();
  const url = `${graphBase}/me/calendars/${encodeURIComponent(calendar.externalId)}/events/${encodeURIComponent(href)}`;
  const res = await graphRequest(url, { method: 'DELETE', accessToken: conn.accessToken });
  if (res.status === 404 || res.status === 410 || (res.status >= 200 && res.status < 300)) {
    return { deleted: true };
  }
  throw new AppError(`Microsoft Calendar rejected event delete (HTTP ${res.status}).`, 502, 'MICROSOFT_DELETE_FAILED');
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
};
