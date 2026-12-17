'use strict';
/**
 * RFC 4791 CalDAV provider for PicPeak two-way booking calendar sync.
 *
 * Works with open-standard CalDAV servers (Apple iCloud, Fastmail, Nextcloud,
 * ownCloud, Radicale, Baïkal, Stalwart, Mailbox.org, Posteo, Synology, SOGo,
 * Zimbra, etc.). Every outbound request goes through `integrationRelay` for
 * SSRF protection, byte caps, and pinned DNS validation.
 *
 * Security invariants:
 *   - Every credentialed request is pinned to `new URL(conn.serverUrl).origin`.
 *   - Plain `http://` Basic auth is refused unless private-network approval applies.
 *   - XML tag extraction uses a linear O(n) indexOf scanner (never quadratic regex).
 *   - REPORT requests RFC 4791 §9.6.5 server-side `<c:expand>` so recurring
 *     events and VTIMEZONEs are expanded to UTC by the CalDAV server.
 *   - `If-Match` 412 conflicts are never silently overwritten by an unconditional retry.
 */

const { integrationRelay } = require('../../utils/integrationHttp');
const { AppError } = require('../../utils/errors');
const { parseBusyEvents, buildBookingIcs, formatUtcIcsDate, createParseBudget } = require('./ics');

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
    .replace(/&#x([0-9a-fA-F]+);/g, (_m, hex) => {
      const cp = parseInt(hex, 16);
      return Number.isFinite(cp) && cp > 0 && cp <= 0x10FFFF ? String.fromCodePoint(cp) : '';
    })
    .replace(/&#(\d+);/g, (_m, dec) => {
      const cp = parseInt(dec, 10);
      return Number.isFinite(cp) && cp > 0 && cp <= 0x10FFFF ? String.fromCodePoint(cp) : '';
    })
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, '\'')
    .replace(/&amp;/g, '&');
}

function isTagNameChar(ch) {
  const code = ch.charCodeAt(0);
  return (code >= 65 && code <= 90)
    || (code >= 97 && code <= 122)
    || (code >= 48 && code <= 57)
    || ch === '_' || ch === '-' || ch === ':' || ch === '.';
}

function localTagNameMatches(rawNameLower, targetLower) {
  const colon = rawNameLower.indexOf(':');
  const local = colon === -1 ? rawNameLower : rawNameLower.slice(colon + 1);
  return local === targetLower;
}

/**
 * Strictly linear O(n) XML block extractor for local tag name `tag`
 * (regardless of namespace prefix). Handles attributes, CDATA, self-closing
 * tags, and nested same-name tags without regex backtracking.
 */
function matchBlocks(xml, tag) {
  const src = String(xml || '');
  const lower = src.toLowerCase();
  const target = String(tag || '').toLowerCase();
  const len = src.length;
  const out = [];

  let i = 0;
  let depth = 0;
  let contentStart = -1;

  while (i < len) {
    const lt = src.indexOf('<', i);
    if (lt === -1) break;

    // Skip CDATA blocks verbatim so embedded `<` characters don't confuse tag scanning.
    if (src.startsWith('<![CDATA[', lt)) {
      const cdataEnd = src.indexOf(']]>', lt + 9);
      i = cdataEnd === -1 ? len : cdataEnd + 3;
      continue;
    }
    // Skip XML comments and processing instructions / declarations.
    if (src.startsWith('<!--', lt)) {
      const commentEnd = src.indexOf('-->', lt + 4);
      i = commentEnd === -1 ? len : commentEnd + 3;
      continue;
    }
    if (src.startsWith('<?', lt)) {
      const piEnd = src.indexOf('?>', lt + 2);
      i = piEnd === -1 ? len : piEnd + 2;
      continue;
    }

    const gt = src.indexOf('>', lt + 1);
    if (gt === -1) break;

    const isClosing = src[lt + 1] === '/';
    const nameStart = isClosing ? lt + 2 : lt + 1;
    let nameEnd = nameStart;
    while (nameEnd < gt && isTagNameChar(src[nameEnd])) nameEnd += 1;

    if (nameEnd > nameStart) {
      const rawNameLower = lower.slice(nameStart, nameEnd);
      if (localTagNameMatches(rawNameLower, target)) {
        const isSelfClosing = !isClosing && src[gt - 1] === '/';
        if (isClosing) {
          if (depth > 0) {
            depth -= 1;
            if (depth === 0 && contentStart !== -1) {
              out.push(src.slice(contentStart, lt));
              contentStart = -1;
            }
          }
        } else if (!isSelfClosing) {
          if (depth === 0) contentStart = gt + 1;
          depth += 1;
        }
      }
    }
    i = gt + 1;
  }

  return out;
}

function firstTagText(xml, tag) {
  const blocks = matchBlocks(xml, tag);
  return blocks.length ? unescapeXml(blocks[0]).trim() : null;
}

function hasTag(xml, tag) {
  const src = String(xml || '');
  const lower = src.toLowerCase();
  const target = String(tag || '').toLowerCase();
  const len = src.length;
  let i = 0;
  while (i < len) {
    const lt = src.indexOf('<', i);
    if (lt === -1) break;
    if (src.startsWith('<![CDATA[', lt)) {
      const cdataEnd = src.indexOf(']]>', lt + 9);
      i = cdataEnd === -1 ? len : cdataEnd + 3;
      continue;
    }
    const gt = src.indexOf('>', lt + 1);
    if (gt === -1) break;
    if (src[lt + 1] !== '/' && src[lt + 1] !== '!' && src[lt + 1] !== '?') {
      let nameEnd = lt + 1;
      while (nameEnd < gt && isTagNameChar(src[nameEnd])) nameEnd += 1;
      if (nameEnd > lt + 1 && localTagNameMatches(lower.slice(lt + 1, nameEnd), target)) {
        return true;
      }
    }
    i = gt + 1;
  }
  return false;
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

function resolveHref(href, baseUrl, expectedOrigin = null) {
  const cleaned = String(href || '').trim();
  if (!cleaned) return null;
  try {
    const resolved = new URL(cleaned, baseUrl);
    if (!['http:', 'https:'].includes(resolved.protocol)) return null;
    if (expectedOrigin && resolved.origin !== expectedOrigin) return null;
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

function assertPinnedOriginAndScheme(conn, urlStr) {
  let target;
  let configured;
  try {
    target = new URL(urlStr);
  } catch (_) {
    throw new AppError('Invalid CalDAV URL.', 400, 'CALDAV_INVALID_URL');
  }
  if (!['http:', 'https:'].includes(target.protocol) || target.username || target.password) {
    throw new AppError('CalDAV URL must use HTTPS (or approved private HTTP) without embedded credentials.', 400, 'CALDAV_INVALID_URL');
  }
  if (conn.serverUrl) {
    try {
      configured = new URL(conn.serverUrl);
    } catch (_) {
      throw new AppError('Configured CalDAV server URL is invalid.', 400, 'CALDAV_INVALID_URL');
    }
    if (target.origin !== configured.origin) {
      throw new AppError('CalDAV server returned a URL outside the configured server origin.', 400, 'CALDAV_ORIGIN_MISMATCH');
    }
  }
  // Refuse sending Basic credentials over plain HTTP unless private-network approval applies.
  const privateApproved = Boolean(conn.allowPrivateNetwork) || isOriginInPrivateEnv(target.origin);
  if (target.protocol === 'http:' && !privateApproved) {
    throw new AppError(
      'CalDAV connections over plain http:// are only permitted for approved private-network servers. Use https://.',
      400,
      'CALDAV_HTTPS_REQUIRED',
    );
  }
}

/** Execute one bounded, origin-pinned CalDAV request through integrationRelay. */
async function caldavRequest(conn, url, { method, headers = {}, body = null }) {
  assertPinnedOriginAndScheme(conn, url);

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

function parseCalendarResponses(xml, baseUrl, expectedOrigin = null) {
  const origin = expectedOrigin || new URL(baseUrl).origin;
  const calendars = [];
  for (const resp of matchBlocks(xml, 'response')) {
    const href = firstTagText(resp, 'href');
    const url = resolveHref(href, baseUrl, origin);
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
  assertPinnedOriginAndScheme(conn, rootUrl);
  const rootOrigin = new URL(rootUrl).origin;

  const initial = await caldavRequest(conn, rootUrl, {
    method: 'PROPFIND',
    headers: { depth: '0', 'content-type': 'application/xml; charset=utf-8' },
    body: PROPFIND_DISCOVERY_BODY,
  });
  if (initial.status < 200 || initial.status >= 300) {
    throw new AppError('CalDAV server rejected discovery request.', 502, 'CALDAV_DISCOVERY_FAILED');
  }

  // Case 1: The configured URL is already a calendar collection itself.
  const direct = parseCalendarResponses(initial.text, rootUrl, rootOrigin);
  if (direct.length > 0) return direct;

  // Case 2: Find calendar-home-set directly or via current-user-principal.
  let homeUrl = null;
  const homeBlock = matchBlocks(initial.text, 'calendar-home-set')[0];
  if (homeBlock) {
    const rawHref = firstTagText(homeBlock, 'href');
    if (rawHref) {
      homeUrl = resolveHref(rawHref, rootUrl, rootOrigin);
      if (!homeUrl) {
        throw new AppError('CalDAV server returned a calendar-home-set outside the configured server origin.', 400, 'CALDAV_ORIGIN_MISMATCH');
      }
    }
  }

  if (!homeUrl) {
    const principalBlock = matchBlocks(initial.text, 'current-user-principal')[0];
    const rawPrincipalHref = principalBlock ? firstTagText(principalBlock, 'href') : null;
    if (rawPrincipalHref) {
      const principalUrl = resolveHref(rawPrincipalHref, rootUrl, rootOrigin);
      if (!principalUrl) {
        throw new AppError('CalDAV server returned a principal URL outside the configured server origin.', 400, 'CALDAV_ORIGIN_MISMATCH');
      }
      const principalRes = await caldavRequest(conn, principalUrl, {
        method: 'PROPFIND',
        headers: { depth: '0', 'content-type': 'application/xml; charset=utf-8' },
        body: PROPFIND_DISCOVERY_BODY,
      });
      if (principalRes.status >= 200 && principalRes.status < 300) {
        const home2 = matchBlocks(principalRes.text, 'calendar-home-set')[0];
        const rawHome2 = home2 ? firstTagText(home2, 'href') : null;
        if (rawHome2) {
          homeUrl = resolveHref(rawHome2, principalUrl, rootOrigin);
          if (!homeUrl) {
            throw new AppError('CalDAV server returned a calendar-home-set outside the configured server origin.', 400, 'CALDAV_ORIGIN_MISMATCH');
          }
        }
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
    throw new AppError('CalDAV server rejected calendar listing request.', 502, 'CALDAV_DISCOVERY_FAILED');
  }

  const calendars = parseCalendarResponses(listRes.text, listUrl, rootOrigin);
  if (!calendars.length) {
    throw new AppError('No VEVENT calendars were found at that CalDAV URL.', 404, 'CALDAV_NO_CALENDARS');
  }
  return calendars;
}

function buildCalendarQueryXml(queryStart, queryEnd, { expand = true } = {}) {
  const calDataNode = expand
    ? `<c:calendar-data><c:expand start="${queryStart}" end="${queryEnd}"/></c:calendar-data>`
    : '<c:calendar-data/>';
  return `<?xml version="1.0" encoding="utf-8"?>
<c:calendar-query xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav">
  <d:prop>
    <d:getetag/>
    ${calDataNode}
  </d:prop>
  <c:filter>
    <c:comp-filter name="VCALENDAR">
      <c:comp-filter name="VEVENT">
        <c:time-range start="${queryStart}" end="${queryEnd}"/>
      </c:comp-filter>
    </c:comp-filter>
  </c:filter>
</c:calendar-query>`;
}

/**
 * Real-time CalDAV `REPORT calendar-query` for busy intervals overlapping
 * `[from, to)`. Requests RFC 4791 §9.6.5 server-side `<c:expand>` so recurring
 * events, RDATE/EXDATE, RANGE=THISANDFUTURE, and VTIMEZONEs return expanded in
 * UTC. Falls back to unexpanded `<c:calendar-data/>` only if the server rejects
 * `<c:expand>` (HTTP 400/415/501), still under a strict parse budget.
 */
async function fetchBusyIntervals(conn, calendar, from, to, { fallbackTimezone = 'UTC' } = {}) {
  const fromDate = from instanceof Date ? from : new Date(from);
  const toDate = to instanceof Date ? to : new Date(to);
  const queryStart = formatUtcIcsDate(new Date(fromDate.getTime() - DAY_MS));
  const queryEnd = formatUtcIcsDate(new Date(toDate.getTime() + DAY_MS));

  let res = await caldavRequest(conn, calendar.externalId, {
    method: 'REPORT',
    headers: { depth: '1', 'content-type': 'application/xml; charset=utf-8' },
    body: buildCalendarQueryXml(queryStart, queryEnd, { expand: true }),
  });
  if ([400, 415, 501].includes(res.status)) {
    res = await caldavRequest(conn, calendar.externalId, {
      method: 'REPORT',
      headers: { depth: '1', 'content-type': 'application/xml; charset=utf-8' },
      body: buildCalendarQueryXml(queryStart, queryEnd, { expand: false }),
    });
  }
  if (res.status < 200 || res.status >= 300) {
    throw new AppError('CalDAV availability query failed.', 502, 'CALDAV_QUERY_FAILED');
  }

  const budget = createParseBudget();
  const intervals = [];
  for (const calData of matchBlocks(res.text, 'calendar-data')) {
    const icsText = unescapeXml(calData);
    const parsed = parseBusyEvents(icsText, {
      rangeStart: fromDate,
      rangeEnd: toDate,
      fallbackTimezone,
      budget,
    });
    for (const item of parsed) intervals.push(item);
  }
  return intervals;
}

/** Create or update a booking VEVENT on the target CalDAV calendar. */
async function upsertEvent(conn, calendar, event) {
  const uid = event.uid;
  const isNew = !event.href;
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
  if (event.etag) {
    putHeaders['if-match'] = event.etag;
  } else if (isNew) {
    putHeaders['if-none-match'] = '*';
  }

  const res = await caldavRequest(conn, href, { method: 'PUT', headers: putHeaders, body: ics });
  if (res.status === 412) {
    throw new AppError(
      'External calendar event was modified externally (HTTP 412). Refresh or update it manually.',
      409,
      'CALDAV_ETAG_CONFLICT',
    );
  }
  if (res.status < 200 || res.status >= 300) {
    throw new AppError('CalDAV server rejected event write.', 502, 'CALDAV_WRITE_FAILED');
  }
  const etag = res.headers.etag ? String(res.headers.etag).slice(0, 255) : null;
  return { uid, href, etag };
}

/** Delete a previously written PicPeak booking event from CalDAV. */
async function deleteEvent(conn, calendar, { uid, href, etag = null }) {
  const target = href || (uid ? resolveEventUrl(calendar.externalId, uid) : null);
  if (!target) return { deleted: true };
  const headers = etag ? { 'if-match': etag } : {};
  const res = await caldavRequest(conn, target, { method: 'DELETE', headers });
  if (res.status === 412) {
    throw new AppError(
      'External calendar event changed before deletion (HTTP 412). Left untouched to avoid removing a newer edit.',
      409,
      'CALDAV_ETAG_CONFLICT',
    );
  }
  if (res.status === 404 || res.status === 410 || (res.status >= 200 && res.status < 300)) {
    return { deleted: true };
  }
  throw new AppError('CalDAV server rejected event delete.', 502, 'CALDAV_DELETE_FAILED');
}

module.exports = {
  id: 'caldav',
  discoverCalendars,
  fetchBusyIntervals,
  upsertEvent,
  deleteEvent,
  _internal: {
    unescapeXml,
    matchBlocks,
    hasTag,
    parseCalendarResponses,
    resolveEventUrl,
    assertPinnedOriginAndScheme,
    buildCalendarQueryXml,
  },
};
