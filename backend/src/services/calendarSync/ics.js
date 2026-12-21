'use strict';
/**
 * Minimal, dependency-free RFC 5545 iCalendar parser (for busy intervals) and
 * serializer (for booking write-back).
 *
 * Privacy rule: `parseBusyEvents` extracts only opaque `{ uid, start, end }`
 * intervals — event titles, descriptions, attendees and locations are ignored
 * so personal calendar details never flow into availability logic.
 *
 * Safety & correctness rules:
 *   - CalDAV REPORT requests server-side `<c:expand>` (RFC 4791 §9.6.5) so
 *     complex RRULEs, RDATEs, EXDATEs, RANGE=THISANDFUTURE, and VTIMEZONEs
 *     arrive already expanded in UTC.
 *   - When an unexpanded series reaches this local fallback parser, every
 *     RRULE fast-forwards in O(1) (including COUNT-bounded rules), runs under
 *     a strict step + wall-clock budget, and fails closed on unsupported
 *     recurrence features or unknown TZIDs rather than guessing wrong times.
 */

const { _internal: tz } = require('../../utils/businessHours');
const { AppError } = require('../../utils/errors');

const DAY_MS = 86400000;
const MAX_RRULE_OCCURRENCES = 500;
const DEFAULT_MAX_STEPS = 10000;
const DEFAULT_MAX_MS = 250;

const BYDAY_TO_ISO = Object.freeze({
  MO: 1, TU: 2, WE: 3, TH: 4, FR: 5, SA: 6, SU: 7,
});
const SUPPORTED_FREQS = new Set(['DAILY', 'WEEKLY', 'MONTHLY', 'YEARLY']);
const ALLOWED_RRULE_KEYS = new Set(['FREQ', 'INTERVAL', 'COUNT', 'UNTIL', 'BYDAY']);

const ZONE_VALID_CACHE = new Map();
const MAX_ZONE_CACHE = 200;

function createParseBudget({ maxSteps = DEFAULT_MAX_STEPS, maxMs = DEFAULT_MAX_MS } = {}) {
  return {
    steps: 0,
    maxSteps,
    deadlineMs: Date.now() + maxMs,
  };
}

function chargeBudget(budget, units = 1) {
  if (!budget) return;
  budget.steps += units;
  if (budget.steps > budget.maxSteps || (budget.steps % 64 === 0 && Date.now() > budget.deadlineMs)) {
    throw new AppError('External calendar response exceeded complexity budget.', 502, 'CALDAV_PARSE_BUDGET_EXCEEDED');
  }
}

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

function isValidIanaZone(zone) {
  if (ZONE_VALID_CACHE.has(zone)) return ZONE_VALID_CACHE.get(zone);
  let ok = false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: zone });
    ok = true;
  } catch (_) {
    ok = false;
  }
  if (ZONE_VALID_CACHE.size >= MAX_ZONE_CACHE) {
    ZONE_VALID_CACHE.delete(ZONE_VALID_CACHE.keys().next().value);
  }
  ZONE_VALID_CACHE.set(zone, ok);
  return ok;
}

function resolveZone(tzid, fallbackTimezone) {
  const candidate = String(tzid || '').trim();
  if (!candidate) {
    const fb = String(fallbackTimezone || 'UTC').trim();
    return isValidIanaZone(fb) ? fb : 'UTC';
  }
  if (isValidIanaZone(candidate)) return candidate;
  // Non-IANA TZID (e.g. Windows zone "Pacific Standard Time" or custom VTIMEZONE)
  // on an unexpanded event: fail closed instead of silently guessing the studio's timezone.
  throw new AppError(`External calendar contains an unsupported timezone (${candidate.slice(0, 60)}).`, 502, 'ICS_UNSUPPORTED_TIMEZONE');
}

/**
 * Parse an iCalendar DATE or DATE-TIME value into `{ ms, isDateOnly, zone, parts }`.
 * Accepts:
 *   - `20261220` (DATE / all-day)
 *   - `20261220T140000Z` (UTC)
 *   - `20261220T140000` with IANA `TZID=...` or floating in `fallbackTimezone`
 */
function parseIcsDate(value, params = {}, fallbackTimezone = 'UTC') {
  const raw = String(value || '').trim();
  const dateOnlyMatch = /^(\d{4})(\d{2})(\d{2})$/.exec(raw);
  if (dateOnlyMatch || String(params.VALUE || '').toUpperCase() === 'DATE') {
    const m = /^(\d{4})(\d{2})(\d{2})/.exec(raw);
    if (!m) return null;
    const y = Number(m[1]); const mo = Number(m[2]); const d = Number(m[3]);
    const zone = resolveZone(params.TZID, fallbackTimezone);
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
  const zone = resolveZone(params.TZID, fallbackTimezone);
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
    const trimmed = part.trim();
    if (!trimmed) continue;
    const eq = trimmed.indexOf('=');
    if (eq === -1) continue;
    out[trimmed.slice(0, eq).trim().toUpperCase()] = trimmed.slice(eq + 1).trim().toUpperCase();
  }
  return out;
}

function parsePlainByDay(rawByDay) {
  const tokens = String(rawByDay || '').split(',').map((t) => t.trim()).filter(Boolean);
  if (!tokens.length) {
    throw new AppError('External calendar contains an invalid BYDAY recurrence rule.', 502, 'ICS_UNSUPPORTED_RECURRENCE');
  }
  const set = new Set();
  for (const token of tokens) {
    // Reject ordinal BYDAY (e.g. "2TU", "-1FR") in the local fallback parser rather than guessing.
    if (!Object.prototype.hasOwnProperty.call(BYDAY_TO_ISO, token)) {
      throw new AppError(`External calendar contains an unsupported recurrence rule (BYDAY=${token}).`, 502, 'ICS_UNSUPPORTED_RECURRENCE');
    }
    set.add(BYDAY_TO_ISO[token]);
  }
  return [...set].sort((a, b) => a - b);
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

function dateKey(y, mo, d) {
  return `${y}-${String(mo).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
}

/**
 * Bounded fallback expander for simple RFC 5545 RRULEs (DAILY / WEEKLY /
 * MONTHLY / YEARLY) overlapping `[rangeStartMs, rangeEndMs]`.
 *
 * Fast-forwards in O(1) even when COUNT is set, enforces a shared step/time
 * budget, and throws `ICS_UNSUPPORTED_RECURRENCE` on any FREQ or BY* part it
 * cannot expand accurately (so fail-closed connections never guess wrong times).
 */
function expandRRuleStarts(startParsed, durationMs, rruleRaw, rangeStartMs, rangeEndMs, fallbackTimezone, budget) {
  const rule = parseRRule(rruleRaw);
  const freq = rule.FREQ;
  if (!SUPPORTED_FREQS.has(freq)) {
    throw new AppError(`External calendar contains an unsupported recurrence frequency (${freq || 'unknown'}).`, 502, 'ICS_UNSUPPORTED_RECURRENCE');
  }
  for (const key of Object.keys(rule)) {
    if (!ALLOWED_RRULE_KEYS.has(key)) {
      throw new AppError(`External calendar contains an unsupported recurrence rule (${key}).`, 502, 'ICS_UNSUPPORTED_RECURRENCE');
    }
  }
  if (rule.BYDAY && freq !== 'WEEKLY' && freq !== 'DAILY') {
    throw new AppError(`External calendar contains an unsupported recurrence rule (${freq} with BYDAY).`, 502, 'ICS_UNSUPPORTED_RECURRENCE');
  }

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
  const { y: sy, mo: smo, d: sd } = startParsed.parts;

  const pushIfEligible = (ms, y, mo, d) => {
    chargeBudget(budget, 1);
    if (ms < startParsed.ms) return true;
    if (ms > untilMs) return false;
    emitted += 1;
    if (emitted > countLimit) return false;
    if (ms > rangeEndMs) return false;
    if (ms + durationMs > rangeStartMs && ms < rangeEndMs) {
      starts.push({ ms, dayKey: dateKey(y, mo, d) });
    }
    return starts.length < MAX_RRULE_OCCURRENCES;
  };

  if (freq === 'DAILY') {
    if (rule.BYDAY) {
      const byDaySet = new Set(parsePlainByDay(rule.BYDAY));
      let dayOffset = 0;
      if (rangeStartMs > startParsed.ms + durationMs) {
        if (interval === 1) {
          // Every 7 consecutive calendar days contains each weekday exactly once.
          const skipWeeks = Math.max(0, Math.floor((rangeStartMs - durationMs - startParsed.ms) / (7 * DAY_MS)) - 1);
          if (skipWeeks > 0) {
            const skippedEmitted = skipWeeks * byDaySet.size;
            if (skippedEmitted >= countLimit) return [];
            emitted = skippedEmitted;
            dayOffset = skipWeeks * 7;
          }
        } else if (countLimit === Infinity) {
          const cycleDays = 7 * interval;
          const skipCycles = Math.max(0, Math.floor((rangeStartMs - durationMs - startParsed.ms) / (cycleDays * DAY_MS)) - 1);
          dayOffset = skipCycles * cycleDays;
        }
      }
      while (starts.length < MAX_RRULE_OCCURRENCES) {
        const cur = tz.addDays(sy, smo, sd, dayOffset);
        const dow = tz.isoWeekday(cur.y, cur.mo, cur.d);
        if (byDaySet.has(dow)) {
          const ms = occurrenceToMs(cur.y, cur.mo, cur.d, startParsed);
          if (!pushIfEligible(ms, cur.y, cur.mo, cur.d)) break;
        } else {
          chargeBudget(budget, 1);
          // Bail out once we've moved past hardEnd even on skipped days.
          if (Date.UTC(cur.y, cur.mo - 1, cur.d) - DAY_MS > hardEnd) break;
        }
        dayOffset += interval;
      }
    } else {
      let dayOffset = 0;
      if (rangeStartMs > startParsed.ms + durationMs) {
        const skipSteps = Math.max(0, Math.floor((rangeStartMs - durationMs - startParsed.ms) / (DAY_MS * interval)) - 2);
        if (skipSteps > 0) {
          if (skipSteps >= countLimit) return [];
          emitted = skipSteps;
          dayOffset = skipSteps * interval;
        }
      }
      while (starts.length < MAX_RRULE_OCCURRENCES) {
        const cur = tz.addDays(sy, smo, sd, dayOffset);
        const ms = occurrenceToMs(cur.y, cur.mo, cur.d, startParsed);
        if (!pushIfEligible(ms, cur.y, cur.mo, cur.d)) break;
        dayOffset += interval;
      }
    }
  } else if (freq === 'WEEKLY') {
    const startDow = tz.isoWeekday(sy, smo, sd);
    const byDays = rule.BYDAY ? parsePlainByDay(rule.BYDAY) : [startDow];
    const weekMonday = tz.addDays(sy, smo, sd, -(startDow - 1));
    let weekIndex = 0;
    if (rangeStartMs > startParsed.ms + durationMs) {
      const skipIntervals = Math.max(0, Math.floor((rangeStartMs - durationMs - startParsed.ms) / (7 * DAY_MS * interval)) - 1);
      if (skipIntervals >= 1) {
        const firstWeekCount = byDays.filter((iso) => iso >= startDow).length;
        const skippedEmitted = firstWeekCount + (skipIntervals - 1) * byDays.length;
        if (skippedEmitted >= countLimit) return [];
        emitted = skippedEmitted;
        weekIndex = skipIntervals * interval;
      }
    }
    let keepGoing = true;
    while (keepGoing) {
      const baseMon = tz.addDays(weekMonday.y, weekMonday.mo, weekMonday.d, weekIndex * 7);
      for (const isoDay of byDays) {
        const cur = tz.addDays(baseMon.y, baseMon.mo, baseMon.d, isoDay - 1);
        const ms = occurrenceToMs(cur.y, cur.mo, cur.d, startParsed);
        if (!pushIfEligible(ms, cur.y, cur.mo, cur.d)) {
          keepGoing = false;
          break;
        }
      }
      weekIndex += interval;
    }
  } else if (freq === 'MONTHLY') {
    let mOffset = 0;
    if (rangeStartMs > startParsed.ms + durationMs) {
      const target = new Date(rangeStartMs - durationMs);
      const monthsApart = (target.getUTCFullYear() - sy) * 12 + (target.getUTCMonth() + 1 - smo);
      const skipIntervals = Math.max(0, Math.floor(monthsApart / interval) - 1);
      if (skipIntervals > 0) {
        if (skipIntervals >= countLimit) return [];
        emitted = skipIntervals;
        mOffset = skipIntervals * interval;
      }
    }
    while (starts.length < MAX_RRULE_OCCURRENCES) {
      const totalMonths = (sy * 12 + (smo - 1)) + mOffset;
      const y = Math.floor(totalMonths / 12);
      const mo = (totalMonths % 12) + 1;
      const d = Math.min(sd, daysInMonth(y, mo));
      const ms = occurrenceToMs(y, mo, d, startParsed);
      if (!pushIfEligible(ms, y, mo, d)) break;
      mOffset += interval;
    }
  } else if (freq === 'YEARLY') {
    let yOffset = 0;
    if (rangeStartMs > startParsed.ms + durationMs) {
      const target = new Date(rangeStartMs - durationMs);
      const yearsApart = target.getUTCFullYear() - sy;
      const skipIntervals = Math.max(0, Math.floor(yearsApart / interval) - 1);
      if (skipIntervals > 0) {
        if (skipIntervals >= countLimit) return [];
        emitted = skipIntervals;
        yOffset = skipIntervals * interval;
      }
    }
    while (starts.length < MAX_RRULE_OCCURRENCES) {
      const y = sy + yOffset;
      const d = Math.min(sd, daysInMonth(y, smo));
      const ms = occurrenceToMs(y, smo, d, startParsed);
      if (!pushIfEligible(ms, y, smo, d)) break;
      yOffset += interval;
    }
  }
  return starts;
}

/**
 * Parse an RRULE's UNTIL value exactly the way `expandRRuleStarts` interprets
 * it (same `parseIcsDate` call with empty params, same date-only end-of-day
 * adjustment), so a pre-check based on it can never diverge from expansion.
 * Returns null when the rule has no UNTIL or the value cannot be parsed.
 */
function rruleUntilMs(rruleRaw, fallbackTimezone) {
  const m = /(?:^|;)UNTIL=([^;]+)/i.exec(String(rruleRaw || ''));
  if (!m) return null;
  const u = parseIcsDate(m[1].trim(), {}, fallbackTimezone);
  if (!u) return null;
  return u.isDateOnly ? u.ms + DAY_MS - 1 : u.ms;
}

function safeParseIcsDate(value, params, fallbackTimezone) {
  try {
    return parseIcsDate(value, params, fallbackTimezone);
  } catch (_) {
    return null; // e.g. unsupported TZID -> caller treats as unplaceable
  }
}

/** Parse one RDATE item into `{ startMs, endMs }`, or null when unplaceable. */
function parseRdateOccurrence(raw, params, fallbackTimezone, durationMs) {
  const slash = raw.indexOf('/');
  const isPeriod = String(params?.VALUE || '').toUpperCase() === 'PERIOD';
  if (slash !== -1 || isPeriod) {
    // A PERIOD value without "/" is malformed: unplaceable (fail closed).
    if (slash === -1) return null;
    const startParsed = safeParseIcsDate(raw.slice(0, slash), params, fallbackTimezone);
    if (!startParsed) return null;
    const tail = raw.slice(slash + 1).trim();
    const durMs = parseDurationMs(tail);
    if (durMs !== null) {
      // A non-positive period duration is malformed: unplaceable, not zero-length.
      if (durMs <= 0) return null;
      return { startMs: startParsed.ms, endMs: startParsed.ms + durMs };
    }
    const endParsed = safeParseIcsDate(tail, params, fallbackTimezone);
    if (!endParsed || endParsed.ms <= startParsed.ms) return null;
    return { startMs: startParsed.ms, endMs: endParsed.ms };
  }
  const parsed = safeParseIcsDate(raw, params, fallbackTimezone);
  if (!parsed) return null;
  // A plain RDATE occurrence lasts as long as the event itself; a date-only
  // occurrence spans at least its whole day.
  const occDuration = parsed.isDateOnly ? Math.max(durationMs, DAY_MS) : durationMs;
  return { startMs: parsed.ms, endMs: parsed.ms + occDuration };
}

/**
 * True when at least one RDATE occurrence of `ev` could produce a busy
 * interval overlapping `[rangeStartMs, rangeEndMs)`. RDATE expansion is
 * unsupported, so an occurrence that cannot be placed at all counts as
 * reaching the window (fail closed) rather than being silently dropped.
 */
function rdateReachesWindow(ev, durationMs, rangeStartMs, rangeEndMs, fallbackTimezone) {
  for (const prop of ev.rdates || []) {
    for (const item of String(prop.value || '').split(',')) {
      const raw = item.trim();
      if (!raw) continue;
      const occ = parseRdateOccurrence(raw, prop.params, fallbackTimezone, durationMs);
      if (!occ) return true;
      if (occ.startMs < rangeEndMs && occ.endMs > rangeStartMs) return true;
    }
  }
  return false;
}

/** Effective busy duration of a VEVENT, with the parser's defaults. */
function computeEventDuration(ev, startParsed, fallbackTimezone) {
  let durationMs = null;
  if (ev.dtend) {
    const endParsed = parseIcsDate(ev.dtend.value, ev.dtend.params, fallbackTimezone);
    if (endParsed && endParsed.ms > startParsed.ms) durationMs = endParsed.ms - startParsed.ms;
  } else if (ev.duration) {
    durationMs = parseDurationMs(ev.duration);
  }
  if (!durationMs || durationMs <= 0) durationMs = startParsed.isDateOnly ? DAY_MS : 3600000;
  return durationMs;
}

// Margin that covers every real-world UTC offset (+/-14h) plus DST shifts.
const TZ_APPROX_MARGIN_MS = 36 * 3600000;

/**
 * An event whose DTSTART uses a TZID we cannot resolve (e.g. an Outlook
 * "W. Europe Standard Time") is skippable only when it is clearly outside the
 * window even if the unknown zone were off by any real offset: the wall clock
 * is read as UTC and a generous margin is applied. Anything closer to the
 * window fails closed, exactly as before.
 */
function unresolvedZoneEventIsClearlyOutside(ev, rangeStartMs, rangeEndMs) {
  const approx = (prop) => {
    if (!prop) return null;
    try {
      return parseIcsDate(prop.value, { ...prop.params, TZID: undefined }, 'UTC');
    } catch (_) {
      return null;
    }
  };
  const start = approx(ev.dtstart);
  if (!start) return false;
  if (start.ms - TZ_APPROX_MARGIN_MS >= rangeEndMs) return true;
  if (ev.rrule) {
    const untilMs = rruleUntilMs(ev.rrule, 'UTC');
    const end = approx(ev.dtend);
    const dur = end && end.ms > start.ms ? end.ms - start.ms : (ev.duration ? parseDurationMs(ev.duration) || 0 : 0);
    const longest = Math.max(dur, DAY_MS);
    return untilMs !== null && untilMs + longest + TZ_APPROX_MARGIN_MS <= rangeStartMs;
  }
  const end = approx(ev.dtend);
  const dur = end && end.ms > start.ms ? end.ms - start.ms : (ev.duration ? parseDurationMs(ev.duration) || 0 : 0);
  return start.ms + Math.max(dur, DAY_MS) + TZ_APPROX_MARGIN_MS <= rangeStartMs;
}

/** Strip COUNT/UNTIL so a continuation rule can never under-report a bounded series. */
function stripRuleBounds(rule) {
  return String(rule).replace(/;?(?:COUNT|UNTIL)=[^;]*/gi, '').replace(/^;/, '');
}

function stripByDay(rule) {
  return String(rule).replace(/;?BYDAY=[^;]*/gi, '').replace(/^;/, '');
}

/**
 * Conservative handling of a RANGE=THISANDFUTURE override whose RECURRENCE-ID
 * is outside the queried window: emit every occurrence the override could
 * plausibly contribute as busy, IN ADDITION to the parent series' original
 * occurrences. Providers disagree on THISANDFUTURE semantics and RFC 5545
 * leaves the RANGE/COUNT/UNTIL interplay unspecified, so instead of picking
 * one interpretation the union covers the named ones for EACH override — a
 * superset of the real busy time whenever every override's continuation
 * follows one of them, under any per-override choice or mixing:
 *   (a) the override's own RRULE, if it carries one, from the override's DTSTART;
 *   (b) the parent series' rule re-anchored at the override's DTSTART;
 *   (b') the same rules with BYDAY dropped, i.e. following the weekday the
 *       override moved to (providers that shift BYDAY with the instance);
 *   (c) the parent series' original pattern kept (parent's calendar date),
 *       moved to the override's new time of day in the override's zone.
 * Scope: each continuation is generated from the parent's original rule or
 * that override's own rule. A provider that applies a later override onto a
 * PRECEDING override's already-modified pattern (an accumulated
 * transformation) is not modelled; where such a pattern matches none of the
 * interpretations above its occurrences may be missed. That residual gap is a
 * documented product compromise, like the union itself.
 * COUNT and UNTIL are deliberately stripped from continuation rules — the
 * continuation is intentional, unbounded over-blocking, not exact expansion.
 * Occurrences before the override's effective date are dropped (the parent
 * series covers them); the effective date is the earlier of the
 * RECURRENCE-ID date and the override's own DTSTART date, so an instance
 * moved earlier is never discarded. Emission is charged to the shared parse
 * budget and deduplicated across all overrides. Unsupported or unplaceable
 * continuation data fails closed.
 */
function emitThisAndFutureContinuation(ev, parentEvent, overrideParsed, ctx) {
  const { rangeStartMs, rangeEndMs, fallbackTimezone, budget, intervals, seen } = ctx;
  const failClosed = () => new AppError('External calendar contains an unexpanded RANGE=THISANDFUTURE recurrence override.', 502, 'ICS_UNSUPPORTED_RECURRENCE');
  if (!ev.dtstart) throw failClosed();
  const startParsed = parseIcsDate(ev.dtstart.value, ev.dtstart.params, fallbackTimezone);
  if (!startParsed) throw failClosed();
  const durationMs = computeEventDuration(ev, startParsed, fallbackTimezone);
  const midnight = (parsed) => (parsed.isDateOnly
    ? parsed.ms
    : tz.zonedWallClockToUtc(parsed.parts.y, parsed.parts.mo, parsed.parts.d, 0, 0, parsed.zone).getTime());
  const thresholdMs = Math.min(midnight(overrideParsed), midnight(startParsed));
  const emit = (ms) => {
    if (ms < thresholdMs) return;
    const end = ms + durationMs;
    if (end <= rangeStartMs || ms >= rangeEndMs) return;
    const key = `${ev.uid || ''}|${ms}|${end}`;
    if (seen.has(key)) return;
    seen.add(key);
    chargeBudget(budget, 1);
    intervals.push({ uid: ev.uid || null, start: ms, end });
  };
  const emitOccurrences = (starts) => { for (const occ of starts) emit(occ.ms); };

  const parentRrule = (parentEvent && parentEvent.rrule) || null;
  const rules = new Set();
  for (const r of [ev.rrule, parentRrule]) {
    if (!r) continue;
    const bare = stripRuleBounds(r);
    rules.add(bare);
    if (/(?:^|;)BYDAY=/i.test(bare)) rules.add(stripByDay(bare));
  }
  if (!rules.size) {
    // No rule anywhere: the rescheduled instance itself is all we know.
    emit(startParsed.ms);
    return;
  }
  for (const rule of rules) {
    emitOccurrences(expandRRuleStarts(startParsed, durationMs, rule, rangeStartMs, rangeEndMs, fallbackTimezone, budget));
  }
  // (c): parent's pattern kept, at the override's new time of day.
  if (parentRrule && parentEvent.dtstart) {
    try {
      const parentStart = parseIcsDate(parentEvent.dtstart.value, parentEvent.dtstart.params, fallbackTimezone);
      if (parentStart) {
        // The synthetic anchor is self-consistent: ms is materialised from the
        // very parts it carries via occurrenceToMs (the expander's own formula).
        const keptParts = {
          ...parentStart.parts,
          hh: startParsed.parts.hh,
          mi: startParsed.parts.mi,
          ss: startParsed.parts.ss,
        };
        const keptPattern = { ms: 0, isDateOnly: false, zone: startParsed.zone, parts: keptParts };
        keptPattern.ms = occurrenceToMs(keptParts.y, keptParts.mo, keptParts.d, keptPattern);
        emitOccurrences(expandRRuleStarts(keptPattern, durationMs, stripRuleBounds(parentRrule), rangeStartMs, rangeEndMs, fallbackTimezone, budget));
      }
    } catch (err) {
      if (err instanceof AppError && err.code !== 'ICS_UNSUPPORTED_TIMEZONE') throw err;
      /* parent pattern unplaceable - the main loop fails closed on the parent itself */
    }
  }
}

/**
 * Extract opaque busy intervals `{ uid, start, end }` overlapping
 * `[rangeStart, rangeEnd)` from an RFC 5545 iCalendar document.
 */
function parseBusyEvents(icsText, { rangeStart, rangeEnd, fallbackTimezone = 'UTC', budget = null } = {}) {
  const parseBudget = budget || createParseBudget();
  const rangeStartMs = rangeStart instanceof Date ? rangeStart.getTime() : Number(rangeStart);
  const rangeEndMs = rangeEnd instanceof Date ? rangeEnd.getTime() : Number(rangeEnd);
  const lines = unfoldLines(icsText);

  const rawEvents = [];
  let inEvent = false;
  let nestedDepth = 0;
  let cur = null;

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;
    const upper = line.toUpperCase();
    if (upper === 'BEGIN:VEVENT') {
      inEvent = true;
      nestedDepth = 0;
      cur = { exdates: [], exdateDays: [] };
      continue;
    }
    if (upper === 'END:VEVENT') {
      if (cur) rawEvents.push(cur);
      inEvent = false;
      nestedDepth = 0;
      cur = null;
      continue;
    }
    if (!inEvent) continue;
    // Ignore any nested component inside VEVENT (VALARM, PARTICIPANT, etc.)
    // so its properties (such as DTSTART or DURATION) never overwrite the event's.
    if (upper.startsWith('BEGIN:')) { nestedDepth += 1; continue; }
    if (upper.startsWith('END:')) { nestedDepth = Math.max(0, nestedDepth - 1); continue; }
    if (nestedDepth > 0) continue;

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
    // Keep the raw RDATE props so the window check can tell an in-window
    // occurrence (fail closed) from irrelevant ones.
    case 'RDATE':
      cur.hasRdate = true;
      if (!cur.rdates) cur.rdates = [];
      cur.rdates.push(prop);
      break;
    case 'RECURRENCE-ID': cur.recurrenceId = prop; break;
    case 'EXDATE':
      for (const item of prop.value.split(',')) {
        // An EXDATE in an unresolvable zone only removes an exclusion: the
        // occurrence stays busy (over-blocking), which is safe, and it must
        // not fail a feed over an event that may not even touch the window.
        const parsed = safeParseIcsDate(item, prop.params, fallbackTimezone);
        if (!parsed) continue;
        if (parsed.isDateOnly) {
          cur.exdateDays.push(dateKey(parsed.parts.y, parsed.parts.mo, parsed.parts.d));
        } else {
          cur.exdates.push(parsed.ms);
        }
      }
      break;
    default:
      break;
    }
  }

  // Track overridden recurrence instances (RECURRENCE-ID) by UID so the
  // parent RRULE does not also emit the replaced original occurrence.
  const overriddenByUid = new Map();
  const overriddenDaysByUid = new Map();
  const intervals = [];
  const continuationCtx = {
    rangeStartMs, rangeEndMs, fallbackTimezone, budget: parseBudget, intervals, seen: new Set(),
  };
  // Parent (non-override) VEVENT per UID: source of the recurrence rule and
  // original anchor for RANGE=THISANDFUTURE continuations.
  const parentByUid = new Map();
  for (const ev of rawEvents) {
    if (!ev.recurrenceId && ev.uid && !parentByUid.has(ev.uid)) parentByUid.set(ev.uid, ev);
  }
  const unsupportedThisAndFuture = () => new AppError('External calendar contains an unexpanded RANGE=THISANDFUTURE recurrence override.', 502, 'ICS_UNSUPPORTED_RECURRENCE');
  for (const ev of rawEvents) {
    if (!ev.recurrenceId) continue;
    const isThisAndFuture = String(ev.recurrenceId.params?.RANGE || '').toUpperCase() === 'THISANDFUTURE';
    // RANGE=THISANDFUTURE cannot be represented exactly without knowing which
    // provider semantics produced the feed. Fail closed when the override's
    // RECURRENCE-ID falls inside the window (the reshape happens mid-window)
    // or cannot be placed at all; otherwise the parent keeps emitting its
    // original occurrences AND the continuation union is added on top (see
    // emitThisAndFutureContinuation).
    if (isThisAndFuture) {
      let overrideParsed = null;
      try {
        overrideParsed = parseIcsDate(ev.recurrenceId.value, ev.recurrenceId.params, fallbackTimezone);
      } catch (_) { /* unplaceable override date -> fail closed below */ }
      const overrideMs = overrideParsed ? overrideParsed.ms : null;
      if (overrideMs === null || (overrideMs >= rangeStartMs && overrideMs < rangeEndMs)) {
        throw unsupportedThisAndFuture();
      }
      // STATUS:CANCELLED ("delete this and following") leaves no rescheduled
      // series, so its continuation would be phantom busy time. TRANSPARENT is
      // deliberately NOT suppressed: it may only mark one instance free.
      if (ev.status !== 'CANCELLED') {
        emitThisAndFutureContinuation(ev, parentByUid.get(ev.uid) || null, overrideParsed, continuationCtx);
      }
      // The override's DTSTART may also be emitted by the ordinary loop below
      // (duplicate identical intervals: over-blocking only).
      continue;
    }
    if (!ev.uid) continue;
    // A single-instance override whose RECURRENCE-ID zone cannot be resolved
    // simply fails to exclude the parent occurrence (over-blocking, safe).
    const parsed = safeParseIcsDate(ev.recurrenceId.value, ev.recurrenceId.params, fallbackTimezone);
    if (!parsed) continue;
    if (parsed.isDateOnly) {
      if (!overriddenDaysByUid.has(ev.uid)) overriddenDaysByUid.set(ev.uid, new Set());
      overriddenDaysByUid.get(ev.uid).add(dateKey(parsed.parts.y, parsed.parts.mo, parsed.parts.d));
    } else {
      if (!overriddenByUid.has(ev.uid)) overriddenByUid.set(ev.uid, new Set());
      overriddenByUid.get(ev.uid).add(parsed.ms);
    }
  }

  for (const ev of rawEvents) {
    if (ev.status === 'CANCELLED') continue;
    if (ev.transp === 'TRANSPARENT') continue;
    if (!ev.dtstart) continue;

    let startParsed;
    try {
      startParsed = parseIcsDate(ev.dtstart.value, ev.dtstart.params, fallbackTimezone);
    } catch (err) {
      // Unresolvable TZID: skip only when clearly outside the window; an
      // event that might touch it (or carries RDATEs) still fails closed.
      if (err && err.code === 'ICS_UNSUPPORTED_TIMEZONE' && !ev.hasRdate
        && unresolvedZoneEventIsClearlyOutside(ev, rangeStartMs, rangeEndMs)) continue;
      throw err;
    }
    if (!startParsed) continue;

    const durationMs = computeEventDuration(ev, startParsed, fallbackTimezone);

    // RDATE occurrences can lie far from DTSTART and RDATE expansion is
    // unsupported, so an event fails closed only when one could reach the
    // window (an unplaceable occurrence counts as reaching it).
    if (ev.hasRdate && rdateReachesWindow(ev, durationMs, rangeStartMs, rangeEndMs, fallbackTimezone)) {
      throw new AppError('External calendar contains an unexpanded RDATE recurrence series.', 502, 'ICS_UNSUPPORTED_RECURRENCE');
    }
    // Events wholly outside the queried window never cost parse budget and can
    // never fail the whole feed (one odd far-away event must not block booking).
    const outsideWindow = ev.rrule
      ? startParsed.ms >= rangeEndMs
      : (startParsed.ms + durationMs <= rangeStartMs || startParsed.ms >= rangeEndMs);
    if (outsideWindow) continue;
    // UNTIL bounds the last recurrence START, so a series that ended before
    // the window can never overlap it; skip it before its rule is validated.
    if (ev.rrule) {
      const untilMs = rruleUntilMs(ev.rrule, fallbackTimezone);
      if (untilMs !== null && untilMs + durationMs <= rangeStartMs) continue;
    }
    chargeBudget(parseBudget, 1);

    const excludedMs = new Set(ev.exdates);
    const excludedDays = new Set(ev.exdateDays);
    if (!ev.recurrenceId && ev.uid) {
      if (overriddenByUid.has(ev.uid)) {
        for (const ms of overriddenByUid.get(ev.uid)) excludedMs.add(ms);
      }
      if (overriddenDaysByUid.has(ev.uid)) {
        for (const dk of overriddenDaysByUid.get(ev.uid)) excludedDays.add(dk);
      }
    }

    const starts = ev.rrule
      ? expandRRuleStarts(startParsed, durationMs, ev.rrule, rangeStartMs, rangeEndMs, fallbackTimezone, parseBudget)
      : [{ ms: startParsed.ms, dayKey: dateKey(startParsed.parts.y, startParsed.parts.mo, startParsed.parts.d) }];

    for (const occ of starts) {
      if (excludedMs.has(occ.ms) || excludedDays.has(occ.dayKey)) continue;
      const e = occ.ms + durationMs;
      if (e <= rangeStartMs || occ.ms >= rangeEndMs) continue;
      intervals.push({ uid: ev.uid || null, start: occ.ms, end: e });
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
  const numericBookingId = bookingId != null && Number.isInteger(Number(bookingId)) && Number(bookingId) > 0
    ? Number(bookingId)
    : null;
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
    ...(numericBookingId != null ? [`X-PICPEAK-BOOKING-ID:${numericBookingId}`] : []),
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
  createParseBudget,
  _internal: { unfoldLines, parsePropLine, parseIcsDate, parseDurationMs, foldLine },
};
