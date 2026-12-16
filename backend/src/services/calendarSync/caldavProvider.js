'use strict';
/**
 * RFC 4791 CalDAV provider for PicPeak two-way booking calendar sync.
 *
 * Works with open-standard CalDAV servers (Apple iCloud, Fastmail, Nextcloud,
 * ownCloud, Radicale, Baïkal, Stalwart, Mailbox.org, Posteo, Synology, SOGo,
 * Zimbra, etc.). Every outbound request goes through `integrationRelay` for
 * SSRF protection, byte caps, and pinned DNS validation.
 */

const { integrationRelay } = require('../../utils/integrationHttp');
const { AppError } = require('../../utils/errors');
const { parseBusyEvents, buildBookingIcs, formatUtcIcsDate } = require('./ics');

const REQUEST_TIMEOUT_MS = 8000;
const MAX_RESPONSE_BYTES = 2 * 1024 * 1024; // 2 MiB
const DAY_MS = 86400000;

function basicAuthHeader(username, password) {
  const token = Buffer.from(`${String(username || '')}:${String(password || '')}`, 'utf8').toString('base64');
  return `Basic ${token}`;
}

function unescapeXml(str) {
  return String(str || '')
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, '\'')
    .replace(/&amp;/g, '&');
}

/** Match all XML blocks for local tag name `tag` regardless of namespace prefix. */
function matchBlocks(xml, tag) {
  const re = new RegExp(`<(?:[A-Za-z0-9_-]+:)?${tag}\\b[^>]*>([\\s\\S]*?)<\\/(?:[A-Za-z0-9_-]+:)?${tag}>`, 'gi');
  const out = [];
  let m;
  while ((m = re.exec(xml)) !== null) out.push(m[1]);
  return out;
}

function firstTagText(xml, tag) {
  const blocks = matchBlocks(xml, tag);
  return blocks.length ? unescapeXml(blocks[0]).trim() : null;
}

function hasTag(xml, tag) {
  const re = new RegExp(`<(?:[A-Za-z0-9_-]+:)?${tag}\\b[^>]*\\/?>`, 'i');
  return re.test(xml);
}

/**
 * Extract only the `<propstat>` block(s) with an HTTP 200 status so 404
 * missing-property blocks don't pollute parsed values.
 */
function okPropBlock(responseXml) {
  const propstats = matchBlocks(responseXml, 'propstat');
  const ok = propstats.filter((ps) => /HTTP\/\d\.\d\s+200\b/i.test(ps));
  return ok.length ? ok.join('\n') : responseXml;
}

function resolveHref(href, baseUrl) {
  const cleaned = String(href || '').trim();
  if (!cleaned) return null;
  try {
    const resolved = new URL(cleaned, baseUrl);
    if (!['http:', 'https:'].includes(resolved.protocol)) return null;
    return resolved.toString();
  } catch (_) {
    return null;
  }
}

function ensureTrailingSlash(urlStr) {
  const u = new URL(urlStr);
  if (!u.pathname.endsWith('/')) u.pathname = `${u.pathname}/`;
  return u.toString();
}

function resolveEventUrl(calendarUrl, uid) {
  const safeName = `${encodeURIComponent(String(uid).replace(/[/\\]/g, '_'))}.ics`;
  return new URL(safeName, ensureTrailingSlash(calendarUrl)).toString();
}

/** Execute one bounded CalDAV request through integrationRelay. */
async function caldavRequest(conn, url, { method, headers = {}, body = null }) {
  const authHeaders = {
    'user-agent': 'PicPeak-CalDAV/1.0',
    ...(conn.username != null && conn.password != null
      ? { authorization: basicAuthHeader(conn.username, conn.password) }
      : {}),
    ...headers,
  };
  const bodyBuf = body != null ? Buffer.from(body, 'utf8') : undefined;
  let res;
  try {
    res = await integrationRelay(url, {
      method,
      headers: authHeaders,
      body: bodyBuf,
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      maxBytes: MAX_RESPONSE_BYTES,
      allowPrivate: Boolean(conn.allowPrivateNetwork),
    });
  } catch (err) {
    if (/private integration origin|not permitted|metadata|redirects/i.test(String(err.message))) {
      throw new AppError(err.message, 400, 'CALDAV_URL_BLOCKED');
    }
    if (err.name === 'TimeoutError' || /timed out|abort/i.test(String(err.message))) {
      throw new AppError('CalDAV server did not respond in time.', 504, 'CALDAV_TIMEOUT');
    }
    throw new AppError('Could not reach the CalDAV server.', 502, 'CALDAV_UNREACHABLE');
  }

  if (res.status === 401 || res.status === 403) {
    throw new AppError('CalDAV authentication failed. Check username and app-specific password.', 401, 'CALDAV_AUTH_FAILED');
  }
  return {
    status: res.status,
    headers: res.headers || {},
    text: res.body ? res.body.toString('utf8') : '',
  };
}

const PROPFIND_DISCOVERY_BODY = `<?xml version="1.0" encoding="utf-8"?>
<d:propfind xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav" xmlns:cs="http://calendarserver.org/ns/" xmlns:ic="http://apple.com/ns/ical/">
  <d:prop>
    <d:current-user-principal/>
    <c:calendar-home-set/>
    <d:resourcetype/>
    <d:displayname/>
    <c:supported-calendar-component-set/>
    <cs:getctag/>
    <ic:calendar-color/>
    <d:current-user-privilege-set/>
  </d:prop>
</d:propfind>`;

const PROPFIND_CALENDARS_BODY = `<?xml version="1.0" encoding="utf-8"?>
<d:propfind xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav" xmlns:cs="http://calendarserver.org/ns/" xmlns:ic="http://apple.com/ns/ical/">
  <d:prop>
    <d:resourcetype/>
    <d:displayname/>
    <c:supported-calendar-component-set/>
    <cs:getctag/>
    <ic:calendar-color/>
    <d:current-user-privilege-set/>
  </d:prop>
</d:propfind>`;

function supportsVevent(propXml) {
  const compSet = matchBlocks(propXml, 'supported-calendar-component-set');
  if (!compSet.length) return true; // Assume VEVENT when server omits component set.
  return /name\s*=\s*["']VEVENT["']/i.test(compSet[0]);
}

function isReadOnly(propXml) {
  const privs = matchBlocks(propXml, 'current-user-privilege-set');
  if (!privs.length) return false;
  return !hasTag(privs[0], 'write') && !hasTag(privs[0], 'write-content') && !hasTag(privs[0], 'all');
}

function parseCalendarResponses(xml, baseUrl) {
  const calendars = [];
  for (const resp of matchBlocks(xml, 'response')) {
    const href = firstTagText(resp, 'href');
    const url = resolveHref(href, baseUrl);
    if (!url) continue;
    const okProps = okPropBlock(resp);
    const resourceTypes = matchBlocks(okProps, 'resourcetype').join('\n');
    if (!hasTag(resourceTypes, 'calendar')) continue;
    if (hasTag(resourceTypes, 'schedule-inbox') || hasTag(resourceTypes, 'schedule-outbox')) continue;
    if (!supportsVevent(okProps)) continue;

    const displayName = firstTagText(okProps, 'displayname')
      || decodeURIComponent(new URL(url).pathname.replace(/\/+$/, '').split('/').pop() || 'Calendar');
    const color = firstTagText(okProps, 'calendar-color');
    const ctag = firstTagText(okProps, 'getctag');
    calendars.push({
      externalId: ensureTrailingSlash(url),
      displayName: displayName.slice(0, 255),
      color: color ? color.slice(0, 32) : null,
      ctag: ctag ? ctag.slice(0, 255) : null,
      readOnly: isReadOnly(okProps),
    });
  }
  return calendars;
}

/**
 * Discover VEVENT calendars on a CalDAV server. Accepts either:
 *   - a direct calendar collection URL (returns that single calendar),
 *   - a calendar-home-set URL, or
 *   - a root / principal CalDAV URL (follows current-user-principal → calendar-home-set).
 */
async function discoverCalendars(conn) {
  const rootUrl = String(conn.serverUrl || '').trim();
  if (!rootUrl) throw new AppError('CalDAV server URL is required', 400, 'CALDAV_URL_REQUIRED');

  const initial = await caldavRequest(conn, rootUrl, {
    method: 'PROPFIND',
    headers: { depth: '0', 'content-type': 'application/xml; charset=utf-8' },
    body: PROPFIND_DISCOVERY_BODY,
  });
  if (initial.status < 200 || initial.status >= 300) {
    throw new AppError(`CalDAV server returned HTTP ${initial.status} during discovery.`, 502, 'CALDAV_DISCOVERY_FAILED');
  }

  // Case 1: The configured URL is already a calendar collection itself.
  const direct = parseCalendarResponses(initial.text, rootUrl);
  if (direct.length > 0) return direct;

  // Case 2: Find calendar-home-set directly or via current-user-principal.
  let homeUrl = null;
  const homeBlock = matchBlocks(initial.text, 'calendar-home-set')[0];
  if (homeBlock) homeUrl = resolveHref(firstTagText(homeBlock, 'href'), rootUrl);

  if (!homeUrl) {
    const principalBlock = matchBlocks(initial.text, 'current-user-principal')[0];
    const principalUrl = principalBlock ? resolveHref(firstTagText(principalBlock, 'href'), rootUrl) : null;
    if (principalUrl) {
      const principalRes = await caldavRequest(conn, principalUrl, {
        method: 'PROPFIND',
        headers: { depth: '0', 'content-type': 'application/xml; charset=utf-8' },
        body: PROPFIND_DISCOVERY_BODY,
      });
      if (principalRes.status >= 200 && principalRes.status < 300) {
        const home2 = matchBlocks(principalRes.text, 'calendar-home-set')[0];
        if (home2) homeUrl = resolveHref(firstTagText(home2, 'href'), principalUrl);
      }
    }
  }

  const listUrl = homeUrl || rootUrl;
  const listRes = await caldavRequest(conn, listUrl, {
    method: 'PROPFIND',
    headers: { depth: '1', 'content-type': 'application/xml; charset=utf-8' },
    body: PROPFIND_CALENDARS_BODY,
  });
  if (listRes.status < 200 || listRes.status >= 300) {
    throw new AppError(`CalDAV server returned HTTP ${listRes.status} when listing calendars.`, 502, 'CALDAV_DISCOVERY_FAILED');
  }

  const calendars = parseCalendarResponses(listRes.text, listUrl);
  if (!calendars.length) {
    throw new AppError('No VEVENT calendars were found at that CalDAV URL.', 404, 'CALDAV_NO_CALENDARS');
  }
  return calendars;
}

/**
 * Real-time CalDAV `REPORT calendar-query` for busy intervals overlapping
 * `[from, to)`. Widens the server-side time-range query by ±1 day so all-day
 * and timezone-shifted events near midnight are never missed, then clips to
 * `[from, to)` locally via `ics.parseBusyEvents`.
 */
async function fetchBusyIntervals(conn, calendar, from, to, { fallbackTimezone = 'UTC' } = {}) {
  const fromDate = from instanceof Date ? from : new Date(from);
  const toDate = to instanceof Date ? to : new Date(to);
  const queryStart = formatUtcIcsDate(new Date(fromDate.getTime() - DAY_MS));
  const queryEnd = formatUtcIcsDate(new Date(toDate.getTime() + DAY_MS));

  const body = `<?xml version="1.0" encoding="utf-8"?>
<c:calendar-query xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav">
  <d:prop>
    <d:getetag/>
    <c:calendar-data/>
  </d:prop>
  <c:filter>
    <c:comp-filter name="VCALENDAR">
      <c:comp-filter name="VEVENT">
        <c:time-range start="${queryStart}" end="${queryEnd}"/>
      </c:comp-filter>
    </c:comp-filter>
  </c:filter>
</c:calendar-query>`;

  const res = await caldavRequest(conn, calendar.externalId, {
    method: 'REPORT',
    headers: { depth: '1', 'content-type': 'application/xml; charset=utf-8' },
    body,
  });
  if (res.status < 200 || res.status >= 300) {
    throw new AppError(`CalDAV availability query returned HTTP ${res.status}.`, 502, 'CALDAV_QUERY_FAILED');
  }

  const intervals = [];
  for (const calData of matchBlocks(res.text, 'calendar-data')) {
    const icsText = unescapeXml(calData);
    const parsed = parseBusyEvents(icsText, {
      rangeStart: fromDate,
      rangeEnd: toDate,
      fallbackTimezone,
    });
    for (const item of parsed) intervals.push(item);
  }
  return intervals;
}

/** Create or update a booking VEVENT on the target CalDAV calendar. */
async function upsertEvent(conn, calendar, event) {
  const uid = event.uid;
  const href = event.href || resolveEventUrl(calendar.externalId, uid);
  const ics = buildBookingIcs({
    uid,
    summary: event.summary,
    description: event.description,
    startsAt: event.startsAt,
    endsAt: event.endsAt,
    status: event.status,
    bookingId: event.bookingId,
    reference: event.reference,
  });

  const putHeaders = { 'content-type': 'text/calendar; charset=utf-8' };
  if (event.etag) putHeaders['if-match'] = event.etag;

  let res = await caldavRequest(conn, href, { method: 'PUT', headers: putHeaders, body: ics });
  // If the server rotated the ETag (e.g. minor server-side reformats), retry
  // once unconditionally so an accept/update never leaves stale data behind.
  if (res.status === 412 && event.etag) {
    res = await caldavRequest(conn, href, {
      method: 'PUT',
      headers: { 'content-type': 'text/calendar; charset=utf-8' },
      body: ics,
    });
  }
  if (res.status < 200 || res.status >= 300) {
    throw new AppError(`CalDAV server rejected event write (HTTP ${res.status}).`, 502, 'CALDAV_WRITE_FAILED');
  }
  const etag = res.headers.etag ? String(res.headers.etag).slice(0, 255) : null;
  return { uid, href, etag };
}

/** Delete a previously written PicPeak booking event from CalDAV. */
async function deleteEvent(conn, calendar, { uid, href, etag = null }) {
  const target = href || (uid ? resolveEventUrl(calendar.externalId, uid) : null);
  if (!target) return { deleted: true };
  const headers = etag ? { 'if-match': etag } : {};
  let res = await caldavRequest(conn, target, { method: 'DELETE', headers });
  if (res.status === 412 && etag) {
    res = await caldavRequest(conn, target, { method: 'DELETE' });
  }
  if (res.status === 404 || res.status === 410 || (res.status >= 200 && res.status < 300)) {
    return { deleted: true };
  }
  throw new AppError(`CalDAV server rejected event delete (HTTP ${res.status}).`, 502, 'CALDAV_DELETE_FAILED');
}

module.exports = {
  id: 'caldav',
  discoverCalendars,
  fetchBusyIntervals,
  upsertEvent,
  deleteEvent,
  _internal: { unescapeXml, parseCalendarResponses, resolveEventUrl },
};
