'use strict';
/**
 * Minimal, dependency-free RFC 5545 iCalendar parser (for busy intervals) and
 * serializer (for booking write-back).
 *
 * Privacy rule: `parseBusyEvents` extracts only opaque `{ uid, start, end }`
 * intervals — event titles, descriptions, attendees and locations are ignored
 * so personal calendar details never flow into availability logic.
 */

const { _internal: tz } = require('../../utils/businessHours');

const DAY_MS = 86400000;
const MAX_RRULE_OCCURRENCES = 500;
const BYDAY_TO_ISO = Object.freeze({
  MO: 1, TU: 2, WE: 3, TH: 4, FR: 5, SA: 6, SU: 7,
});

/** Unfold RFC 5545 folded lines (CRLF/LF followed by a single space or tab). */
function unfoldLines(icsText) {
  return String(icsText || '')
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .replace(/\n[ \t]/g, '')
    .split('\n');
}

/** Parse one iCalendar property line into { name, params, value }. */
function parsePropLine(line) {
  const colonIdx = findUnquotedColon(line);
  if (colonIdx === -1) return null;
  const head = line.slice(0, colonIdx);
  const value = line.slice(colonIdx + 1);
  const parts = splitUnquoted(head, ';');
  const name = parts[0].trim().toUpperCase();
  if (!name) return null;
  const params = {};
  for (let i = 1; i < parts.length; i += 1) {
    const eq = parts[i].indexOf('=');
    if (eq === -1) continue;
    const key = parts[i].slice(0, eq).trim().toUpperCase();
    const raw = parts[i].slice(eq + 1).trim();
    params[key] = raw.replace(/^"|"$/g, '');
  }
  return { name, params, value };
}

function findUnquotedColon(str) {
  let inQuotes = false;
  for (let i = 0; i < str.length; i += 1) {
    const ch = str[i];
    if (ch === '"') inQuotes = !inQuotes;
    else if (ch === ':' && !inQuotes) return i;
  }
  return -1;
}

function splitUnquoted(str, sep) {
  const out = [];
  let cur = '';
  let inQuotes = false;
  for (let i = 0; i < str.length; i += 1) {
    const ch = str[i];
    if (ch === '"') {
      inQuotes = !inQuotes;
      cur += ch;
    } else if (ch === sep && !inQuotes) {
      out.push(cur);
      cur = '';
    } else {
      cur += ch;
    }
  }
  out.push(cur);
  return out;
}

function validZone(zone, fallback) {
  const candidate = String(zone || '').trim();
  if (candidate) {
    try {
      new Intl.DateTimeFormat('en-US', { timeZone: candidate });
      return candidate;
    } catch (_) {
      // Non-IANA TZID (e.g. Windows zone name) → fall back to studio timezone.
    }
  }
  return fallback || 'UTC';
}

/**
 * Parse an iCalendar DATE or DATE-TIME value into `{ ms, isDateOnly, zone, parts }`.
 * Accepts:
 *   - `20261220` (DATE / all-day)
 *   - `20261220T140000Z` (UTC)
 *   - `20261220T140000` with `TZID=...` or floating in `fallbackTimezone`
 */
function parseIcsDate(value, params = {}, fallbackTimezone = 'UTC') {
  const raw = String(value || '').trim();
  const dateOnlyMatch = /^(\d{4})(\d{2})(\d{2})$/.exec(raw);
  if (dateOnlyMatch || String(params.VALUE || '').toUpperCase() === 'DATE') {
    const m = /^(\d{4})(\d{2})(\d{2})/.exec(raw);
    if (!m) return null;
    const y = Number(m[1]); const mo = Number(m[2]); const d = Number(m[3]);
    const zone = validZone(params.TZID, fallbackTimezone);
    const ms = tz.zonedWallClockToUtc(y, mo, d, 0, 0, zone).getTime();
    return { ms, isDateOnly: true, zone, parts: { y, mo, d, hh: 0, mi: 0, ss: 0 } };
  }

  const dtMatch = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})(Z)?$/.exec(raw);
  if (!dtMatch) return null;
  const y = Number(dtMatch[1]); const mo = Number(dtMatch[2]); const d = Number(dtMatch[3]);
  const hh = Number(dtMatch[4]); const mi = Number(dtMatch[5]); const ss = Number(dtMatch[6]);
  if (dtMatch[7] === 'Z') {
    const ms = Date.UTC(y, mo - 1, d, hh, mi, ss);
    return { ms, isDateOnly: false, zone: 'UTC', parts: { y, mo, d, hh, mi, ss } };
  }
  const zone = validZone(params.TZID, fallbackTimezone);
  const ms = tz.zonedWallClockToUtc(y, mo, d, hh, mi, zone).getTime() + ss * 1000;
  return { ms, isDateOnly: false, zone, parts: { y, mo, d, hh, mi, ss } };
}

/** Parse RFC 5545 DURATION (e.g. `PT1H30M`, `P1D`, `P2W`) into milliseconds. */
function parseDurationMs(raw) {
  const m = /^([+-])?P(?:(\d+)W)?(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/.exec(String(raw || '').trim());
  if (!m) return null;
  const sign = m[1] === '-' ? -1 : 1;
  const weeks = Number(m[2] || 0);
  const days = Number(m[3] || 0);
  const hours = Number(m[4] || 0);
  const mins = Number(m[5] || 0);
  const secs = Number(m[6] || 0);
  const total = (((weeks * 7 + days) * 24 + hours) * 60 + mins) * 60 + secs;
  return total > 0 ? sign * total * 1000 : null;
}

function parseRRule(raw) {
  const out = {};
  for (const part of String(raw || '').split(';')) {
    const eq = part.indexOf('=');
    if (eq === -1) continue;
    out[part.slice(0, eq).trim().toUpperCase()] = part.slice(eq + 1).trim().toUpperCase();
  }
  return out;
}

function occurrenceToMs(y, mo, d, startParsed) {
  if (startParsed.zone === 'UTC' && !startParsed.isDateOnly) {
    return Date.UTC(y, mo - 1, d, startParsed.parts.hh, startParsed.parts.mi, startParsed.parts.ss);
  }
  return tz.zonedWallClockToUtc(y, mo, d, startParsed.parts.hh, startParsed.parts.mi, startParsed.zone).getTime()
    + (startParsed.isDateOnly ? 0 : startParsed.parts.ss * 1000);
}

function daysInMonth(y, mo) {
  return new Date(Date.UTC(y, mo, 0)).getUTCDate();
}

/**
 * Expand a basic RFC 5545 RRULE (DAILY / WEEKLY / MONTHLY / YEARLY) for
 * occurrences overlapping `[rangeStartMs, rangeEndMs]`. Bounded by
 * `MAX_RRULE_OCCURRENCES` so pathological rules cannot spin.
 */
function expandRRuleStarts(startParsed, durationMs, rruleRaw, rangeStartMs, rangeEndMs, fallbackTimezone) {
  const rule = parseRRule(rruleRaw);
  const freq = rule.FREQ;
  if (!['DAILY', 'WEEKLY', 'MONTHLY', 'YEARLY'].includes(freq)) return [startParsed.ms];
  const interval = Math.max(1, Number(rule.INTERVAL) || 1);
  const countLimit = rule.COUNT ? Math.max(1, Number(rule.COUNT)) : Infinity;
  let untilMs = Infinity;
  if (rule.UNTIL) {
    const u = parseIcsDate(rule.UNTIL, {}, fallbackTimezone);
    if (u) untilMs = u.isDateOnly ? u.ms + DAY_MS - 1 : u.ms;
  }
  const hardEnd = Math.min(untilMs, rangeEndMs);
  if (startParsed.ms > hardEnd) return [];

  const starts = [];
  let emitted = 0;
  let steps = 0;
  const maxSteps = 5000;
  const { y: sy, mo: smo, d: sd } = startParsed.parts;

  const pushIfEligible = (ms) => {
    if (ms < startParsed.ms) return true;
    if (ms > untilMs) return false;
    emitted += 1;
    if (emitted > countLimit) return false;
    if (ms > rangeEndMs) return false;
    if (ms + durationMs > rangeStartMs && ms < rangeEndMs) {
      starts.push(ms);
    }
    return starts.length < MAX_RRULE_OCCURRENCES;
  };

  if (freq === 'DAILY') {
    let dayOffset = 0;
    if (countLimit === Infinity && rangeStartMs > startParsed.ms + durationMs) {
      const approxDays = Math.floor((rangeStartMs - durationMs - startParsed.ms) / DAY_MS);
      dayOffset = Math.max(0, Math.floor(approxDays / interval) * interval - interval);
    }
    while (steps < maxSteps) {
      steps += 1;
      const cur = tz.addDays(sy, smo, sd, dayOffset);
      const ms = occurrenceToMs(cur.y, cur.mo, cur.d, startParsed);
      if (!pushIfEligible(ms)) break;
      dayOffset += interval;
    }
  } else if (freq === 'WEEKLY') {
    const byDays = rule.BYDAY
      ? rule.BYDAY.split(',').map((token) => BYDAY_TO_ISO[token.slice(-2)]).filter(Boolean).sort((a, b) => a - b)
      : [tz.isoWeekday(sy, smo, sd)];
    const startDow = tz.isoWeekday(sy, smo, sd);
    const weekMonday = tz.addDays(sy, smo, sd, -(startDow - 1));
    let weekIndex = 0;
    if (countLimit === Infinity && rangeStartMs > startParsed.ms + durationMs) {
      const approxWeeks = Math.floor((rangeStartMs - durationMs - startParsed.ms) / (7 * DAY_MS));
      weekIndex = Math.max(0, Math.floor(approxWeeks / interval) * interval - interval);
    }
    let keepGoing = true;
    while (keepGoing && steps < maxSteps) {
      steps += 1;
      const baseMon = tz.addDays(weekMonday.y, weekMonday.mo, weekMonday.d, weekIndex * 7);
      for (const isoDay of byDays) {
        const cur = tz.addDays(baseMon.y, baseMon.mo, baseMon.d, isoDay - 1);
        const ms = occurrenceToMs(cur.y, cur.mo, cur.d, startParsed);
        if (!pushIfEligible(ms)) {
          keepGoing = false;
          break;
        }
      }
      weekIndex += interval;
    }
  } else if (freq === 'MONTHLY') {
    let mOffset = 0;
    while (steps < maxSteps) {
      steps += 1;
      const totalMonths = (sy * 12 + (smo - 1)) + mOffset;
      const y = Math.floor(totalMonths / 12);
      const mo = (totalMonths % 12) + 1;
      const d = Math.min(sd, daysInMonth(y, mo));
      const ms = occurrenceToMs(y, mo, d, startParsed);
      if (!pushIfEligible(ms)) break;
      mOffset += interval;
    }
  } else if (freq === 'YEARLY') {
    let yOffset = 0;
    while (steps < maxSteps) {
      steps += 1;
      const y = sy + yOffset;
      const d = Math.min(sd, daysInMonth(y, smo));
      const ms = occurrenceToMs(y, smo, d, startParsed);
      if (!pushIfEligible(ms)) break;
      yOffset += interval;
    }
  }
  return starts;
}

/**
 * Extract opaque busy intervals `{ uid, start, end }` overlapping
 * `[rangeStart, rangeEnd)` from an RFC 5545 iCalendar document.
 */
function parseBusyEvents(icsText, { rangeStart, rangeEnd, fallbackTimezone = 'UTC' } = {}) {
  const rangeStartMs = rangeStart instanceof Date ? rangeStart.getTime() : Number(rangeStart);
  const rangeEndMs = rangeEnd instanceof Date ? rangeEnd.getTime() : Number(rangeEnd);
  const lines = unfoldLines(icsText);

  const rawEvents = [];
  let inEvent = false;
  let inAlarm = false;
  let cur = null;

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;
    const upper = line.toUpperCase();
    if (upper === 'BEGIN:VEVENT') {
      inEvent = true;
      inAlarm = false;
      cur = { exdates: [] };
      continue;
    }
    if (upper === 'END:VEVENT') {
      if (cur) rawEvents.push(cur);
      inEvent = false;
      inAlarm = false;
      cur = null;
      continue;
    }
    if (!inEvent) continue;
    if (upper === 'BEGIN:VALARM') { inAlarm = true; continue; }
    if (upper === 'END:VALARM') { inAlarm = false; continue; }
    if (inAlarm) continue;

    const prop = parsePropLine(line);
    if (!prop) continue;
    switch (prop.name) {
    case 'UID': cur.uid = prop.value.trim(); break;
    case 'DTSTART': cur.dtstart = prop; break;
    case 'DTEND': cur.dtend = prop; break;
    case 'DURATION': cur.duration = prop.value.trim(); break;
    case 'STATUS': cur.status = prop.value.trim().toUpperCase(); break;
    case 'TRANSP': cur.transp = prop.value.trim().toUpperCase(); break;
    case 'RRULE': cur.rrule = prop.value.trim(); break;
    case 'RECURRENCE-ID': cur.recurrenceId = prop; break;
    case 'EXDATE':
      for (const item of prop.value.split(',')) {
        const parsed = parseIcsDate(item, prop.params, fallbackTimezone);
        if (parsed) cur.exdates.push(parsed.ms);
      }
      break;
    default:
      break;
    }
  }

  // Track overridden recurrence instances (RECURRENCE-ID) by UID so the
  // parent RRULE does not also emit the replaced original occurrence.
  const overriddenByUid = new Map();
  for (const ev of rawEvents) {
    if (!ev.uid || !ev.recurrenceId) continue;
    const parsed = parseIcsDate(ev.recurrenceId.value, ev.recurrenceId.params, fallbackTimezone);
    if (!parsed) continue;
    if (!overriddenByUid.has(ev.uid)) overriddenByUid.set(ev.uid, new Set());
    overriddenByUid.get(ev.uid).add(parsed.ms);
  }

  const intervals = [];
  for (const ev of rawEvents) {
    if (ev.status === 'CANCELLED') continue;
    if (ev.transp === 'TRANSPARENT') continue;
    if (!ev.dtstart) continue;

    const startParsed = parseIcsDate(ev.dtstart.value, ev.dtstart.params, fallbackTimezone);
    if (!startParsed) continue;

    let durationMs = null;
    if (ev.dtend) {
      const endParsed = parseIcsDate(ev.dtend.value, ev.dtend.params, fallbackTimezone);
      if (endParsed && endParsed.ms > startParsed.ms) {
        durationMs = endParsed.ms - startParsed.ms;
      }
    } else if (ev.duration) {
      durationMs = parseDurationMs(ev.duration);
    }
    if (!durationMs || durationMs <= 0) {
      durationMs = startParsed.isDateOnly ? DAY_MS : 3600000;
    }

    const excluded = new Set(ev.exdates);
    if (!ev.recurrenceId && ev.uid && overriddenByUid.has(ev.uid)) {
      for (const ms of overriddenByUid.get(ev.uid)) excluded.add(ms);
    }

    const starts = ev.rrule
      ? expandRRuleStarts(startParsed, durationMs, ev.rrule, rangeStartMs, rangeEndMs, fallbackTimezone)
      : [startParsed.ms];

    for (const s of starts) {
      if (excluded.has(s)) continue;
      const e = s + durationMs;
      if (e <= rangeStartMs || s >= rangeEndMs) continue;
      intervals.push({ uid: ev.uid || null, start: s, end: e });
    }
  }
  return intervals;
}

function escapeIcsText(value) {
  return String(value || '')
    .replace(/\\/g, '\\\\')
    .replace(/;/g, '\\;')
    .replace(/,/g, '\\,')
    .replace(/\r\n|\r|\n/g, '\\n');
}

function formatUtcIcsDate(instant) {
  const d = instant instanceof Date ? instant : new Date(instant);
  return d.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z');
}

/** Fold an RFC 5545 line to <= 75 UTF-8 octets per line. */
function foldLine(line) {
  const buf = Buffer.from(line, 'utf8');
  if (buf.length <= 75) return line;
  const parts = [];
  let cur = '';
  let curBytes = 0;
  for (const ch of line) {
    const chBytes = Buffer.byteLength(ch, 'utf8');
    const limit = parts.length === 0 ? 75 : 74;
    if (curBytes + chBytes > limit) {
      parts.push(cur);
      cur = ch;
      curBytes = chBytes;
    } else {
      cur += ch;
      curBytes += chBytes;
    }
  }
  if (cur) parts.push(cur);
  return parts.join('\r\n ');
}

/**
 * Serialize a PicPeak booking as an RFC 5545 VCALENDAR / VEVENT string for
 * CalDAV PUT write-back.
 */
function buildBookingIcs({
  uid,
  summary,
  description = '',
  startsAt,
  endsAt,
  status = 'CONFIRMED',
  bookingId = null,
  reference = null,
  now = new Date(),
}) {
  const lines = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//PicPeak//Client Booking//EN',
    'CALSCALE:GREGORIAN',
    'BEGIN:VEVENT',
    `UID:${String(uid).replace(/[\r\n]/g, '')}`,
    `DTSTAMP:${formatUtcIcsDate(now)}`,
    `DTSTART:${formatUtcIcsDate(startsAt)}`,
    `DTEND:${formatUtcIcsDate(endsAt)}`,
    `SUMMARY:${escapeIcsText(summary)}`,
    ...(description ? [`DESCRIPTION:${escapeIcsText(description)}`] : []),
    `STATUS:${status === 'TENTATIVE' ? 'TENTATIVE' : 'CONFIRMED'}`,
    'TRANSP:OPAQUE',
    ...(bookingId != null ? [`X-PICPEAK-BOOKING-ID:${Number(bookingId)}`] : []),
    ...(reference ? [`X-PICPEAK-BOOKING-REF:${String(reference).replace(/[\r\n]/g, '')}`] : []),
    'END:VEVENT',
    'END:VCALENDAR',
  ];
  return `${lines.map(foldLine).join('\r\n')}\r\n`;
}

module.exports = {
  parseBusyEvents,
  buildBookingIcs,
  formatUtcIcsDate,
  _internal: { unfoldLines, parsePropLine, parseIcsDate, parseDurationMs, foldLine },
};
