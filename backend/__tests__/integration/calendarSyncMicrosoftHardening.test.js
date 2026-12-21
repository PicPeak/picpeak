'use strict';

const http = require('http');
const { AppError } = require('../../src/utils/errors');
const { _internal: tz } = require('../../src/utils/businessHours');

describe('Microsoft Graph + iCal feed hardening (#2405 review)', () => {
  let server;
  let base;
  let provider;
  let ics;
  let feed;
  const saved = {};
  const state = { mode: 'paged', preferred: null, hits: 0 };

  beforeAll(async () => {
    server = http.createServer((req, res) => {
      const url = new URL(req.url, 'http://x');
      state.hits += 1;
      state.preferred = req.headers.prefer || null;
      res.setHeader('content-type', 'application/json');
      if (!/calendarView$/.test(url.pathname)) { res.end(JSON.stringify({ value: [] })); return; }
      const page = Number(url.searchParams.get('page') || 1);
      if (state.mode === 'foreign') {
        res.end(JSON.stringify({ value: [], '@odata.nextLink': 'https://evil.example/steal' }));
      } else if (state.mode === 'endless') {
        res.end(JSON.stringify({ value: [], '@odata.nextLink': `${base}/v1.0/me/calendars/c1/calendarView?page=${page + 1}` }));
      } else if (state.mode === 'allday') {
        res.end(JSON.stringify({ value: [{
          id: 'a1', isAllDay: true, showAs: 'busy',
          start: { dateTime: '2030-03-05T00:00:00.0000000', timeZone: 'Europe/Berlin' },
          end: { dateTime: '2030-03-06T00:00:00.0000000', timeZone: 'Europe/Berlin' },
        }] }));
      } else if (page === 1) {
        res.end(JSON.stringify({
          value: [{ id: 'e1', showAs: 'busy', start: { dateTime: '2030-03-05T09:00:00', timeZone: 'UTC' }, end: { dateTime: '2030-03-05T10:00:00', timeZone: 'UTC' } }],
          '@odata.nextLink': `${base}/v1.0/me/calendars/c1/calendarView?page=2`,
        }));
      } else {
        res.end(JSON.stringify({ value: [{ id: 'e2', showAs: 'busy', start: { dateTime: '2030-03-05T11:00:00', timeZone: 'UTC' }, end: { dateTime: '2030-03-05T12:00:00', timeZone: 'UTC' } }] }));
      }
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    base = `http://127.0.0.1:${server.address().port}`;
    for (const k of ['MICROSOFT_CALENDAR_GRAPH_BASE', 'MICROSOFT_CALENDAR_AUTH_BASE']) saved[k] = process.env[k];
    process.env.MICROSOFT_CALENDAR_GRAPH_BASE = `${base}/v1.0`;
    process.env.MICROSOFT_CALENDAR_AUTH_BASE = base;
    provider = require('../../src/services/calendarSync/microsoftProvider');
    ics = require('../../src/services/calendarSync/ics');
    feed = require('../../src/services/calendarSync/icsFeedProvider');
  });

  afterAll(async () => {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
    await new Promise((r) => server.close(r));
  });

  const range = [new Date('2030-03-04T00:00:00Z'), new Date('2030-03-07T00:00:00Z')];

  it('follows @odata.nextLink across pages', async () => {
    state.mode = 'paged';
    const out = await provider.fetchBusyIntervals({ accessToken: 't' }, { externalId: 'c1' }, ...range);
    expect(out).toHaveLength(2);
  });

  it('refuses a nextLink on a foreign origin and an endless chain (fail closed)', async () => {
    state.mode = 'foreign';
    await expect(provider.fetchBusyIntervals({ accessToken: 't' }, { externalId: 'c1' }, ...range))
      .rejects.toMatchObject({ code: 'MICROSOFT_PAGINATION_INVALID' });
    state.mode = 'endless';
    await expect(provider.fetchBusyIntervals({ accessToken: 't' }, { externalId: 'c1' }, ...range))
      .rejects.toMatchObject({ code: 'MICROSOFT_PAGINATION_EXCEEDED' });
  });

  it('reads all-day events in the studio timezone, not UTC', async () => {
    state.mode = 'allday';
    const out = await provider.fetchBusyIntervals({ accessToken: 't' }, { externalId: 'c1' }, ...range, { fallbackTimezone: 'Europe/Berlin' });
    expect(state.preferred).toBe('outlook.timezone="Europe/Berlin"');
    expect(new Date(out[0].start).toISOString()).toBe('2030-03-04T23:00:00.000Z');
    expect(new Date(out[0].end).toISOString()).toBe('2030-03-05T23:00:00.000Z');
  });

  it('sends If-Match and maps 412 to MICROSOFT_ETAG_CONFLICT', async () => {
    const orig = server.listeners('request')[0];
    server.removeAllListeners('request');
    let seen = null;
    server.on('request', (req, res) => { seen = req.headers['if-match']; res.statusCode = 412; res.end('{}'); });
    await expect(provider.upsertEvent({ accessToken: 't' }, { externalId: 'c1' }, {
      href: 'ev1', etag: 'W/"abc"', summary: 's', startsAt: Date.now(), endsAt: Date.now() + 3600000,
    })).rejects.toMatchObject({ code: 'MICROSOFT_ETAG_CONFLICT' });
    expect(seen).toBe('W/"abc"');
    server.removeAllListeners('request');
    server.on('request', orig);
  });

  it('ignores endpoint overrides outside NODE_ENV=test', () => {
    const prev = process.env.NODE_ENV;
    process.env.NODE_ENV = 'production';
    try {
      expect(provider.buildAuthUrl({ clientId: 'c', redirectUri: 'https://x/cb', state: 's' }))
        .toContain('https://login.microsoftonline.com/');
    } finally { process.env.NODE_ENV = prev; }
  });

  it('rejects traversal tenants', () => {
    expect(() => provider.buildAuthUrl({ clientId: 'c', tenantId: '..', redirectUri: 'https://x/cb', state: 's' })).toThrow();
  });

  it('masks long and single path segments and detects masked URLs', () => {
    expect(feed.maskFeedUrl('https://cal.example.com/private/abcdefghijklmnopqrstuvwxyz/basic.ics'))
      .not.toContain('abcdefghij');
    expect(feed.maskFeedUrl('https://cal.example.com/abcdefghijklmnopqrstuvwxyz')).toBe('https://cal.example.com/…');
    expect(feed.isMaskedFeedUrl('https://cal.example.com/…')).toBe(true);
    expect(feed.isMaskedFeedUrl('https://cal.example.com/a.ics')).toBe(false);
  });

  it('skips far-away odd events instead of failing the whole feed', () => {
    const text = [
      'BEGIN:VCALENDAR', 'BEGIN:VEVENT', 'UID:odd', 'DTSTART:20400101T100000Z', 'DTEND:20400101T110000Z',
      'RRULE:FREQ=SECONDLY;INTERVAL=1', 'END:VEVENT',
      'BEGIN:VEVENT', 'UID:ok', 'DTSTART:20300305T100000Z', 'DTEND:20300305T110000Z', 'END:VEVENT',
      'END:VCALENDAR',
    ].join('\r\n');
    const out = ics.parseBusyEvents(text, { rangeStart: range[0], rangeEnd: range[1], budget: ics.createParseBudget() });
    expect(out).toHaveLength(1);
  });

  const expectIcsThrow = (text, code = 'ICS_UNSUPPORTED_RECURRENCE') => {
    try {
      ics.parseBusyEvents(text, { rangeStart: range[0], rangeEnd: range[1], budget: ics.createParseBudget() });
    } catch (err) {
      expect(err).toBeInstanceOf(AppError);
      expect(err.code).toBe(code);
      return;
    }
    throw new Error(`expected parseBusyEvents to throw ${code}`);
  };

  it('skips historical events with unknown TZIDs but fails closed when near the window', () => {
    const historical = [
      'BEGIN:VCALENDAR',
      'BEGIN:VEVENT', 'UID:old-win-tz',
      'DTSTART;TZID=W. Europe Standard Time:20190601T100000',
      'DTEND;TZID=W. Europe Standard Time:20190601T110000', 'END:VEVENT',
      'BEGIN:VEVENT', 'UID:old-win-exdate', 'DTSTART:20190602T100000Z', 'DTEND:20190602T110000Z',
      'EXDATE;TZID=W. Europe Standard Time:20190602T100000', 'END:VEVENT',
      'BEGIN:VEVENT', 'UID:old-win-override', 'RECURRENCE-ID;TZID=W. Europe Standard Time:20190603T100000',
      'DTSTART:20190603T120000Z', 'DTEND:20190603T130000Z', 'END:VEVENT',
      'BEGIN:VEVENT', 'UID:ok', 'DTSTART:20300305T100000Z', 'DTEND:20300305T110000Z', 'END:VEVENT',
      'END:VCALENDAR',
    ].join('\r\n');
    const out = ics.parseBusyEvents(historical, { rangeStart: range[0], rangeEnd: range[1], budget: ics.createParseBudget() });
    expect(out).toHaveLength(1);
    expect(out[0].uid).toBe('ok');

    const nearWindow = [
      'BEGIN:VCALENDAR',
      'BEGIN:VEVENT', 'UID:near-win-tz',
      'DTSTART;TZID=W. Europe Standard Time:20300305T100000',
      'DTEND;TZID=W. Europe Standard Time:20300305T110000', 'END:VEVENT',
      'END:VCALENDAR',
    ].join('\r\n');
    expectIcsThrow(nearWindow, 'ICS_UNSUPPORTED_TIMEZONE');
  });

  it('skips historical RDATEs, keeps in-window DTSTART, and fails closed on relevant/malformed RDATEs', () => {
    const historical = [
      'BEGIN:VCALENDAR',
      'BEGIN:VEVENT', 'UID:old-rdate', 'DTSTART:20190601T100000Z', 'DTEND:20190601T110000Z',
      'RDATE:20190602T100000Z', 'END:VEVENT',
      'BEGIN:VEVENT', 'UID:ok', 'DTSTART:20300305T100000Z', 'DTEND:20300305T110000Z', 'END:VEVENT',
      'END:VCALENDAR',
    ].join('\r\n');
    const out = ics.parseBusyEvents(historical, { rangeStart: range[0], rangeEnd: range[1], budget: ics.createParseBudget() });
    expect(out).toHaveLength(1);
    expect(out[0].uid).toBe('ok');

    const inWindowDtstart = [
      'BEGIN:VCALENDAR',
      'BEGIN:VEVENT', 'UID:future-dtstart', 'DTSTART:20300305T100000Z', 'DTEND:20300305T110000Z',
      'RDATE:20190601T100000Z', 'END:VEVENT',
      'END:VCALENDAR',
    ].join('\r\n');
    expect(ics.parseBusyEvents(inWindowDtstart, { rangeStart: range[0], rangeEnd: range[1], budget: ics.createParseBudget() })).toHaveLength(1);

    expectIcsThrow(inWindowDtstart.replace('RDATE:20190601T100000Z', 'RDATE:20300305T140000Z'));
    expectIcsThrow(inWindowDtstart.replace('RDATE:20190601T100000Z', 'RDATE:NOT-A-DATE'));
    expectIcsThrow(inWindowDtstart.replace('RDATE:20190601T100000Z', 'RDATE;TZID=Europe/Berlin:20300305T140000'));
    expectIcsThrow(inWindowDtstart.replace('RDATE:20190601T100000Z', 'RDATE;VALUE=DATE:20300305'));

    const withPeriod = (period) => [
      'BEGIN:VCALENDAR',
      'BEGIN:VEVENT', 'UID:period-event', 'DTSTART:20190601T100000Z', 'DTEND:20190601T110000Z',
      `RDATE;VALUE=PERIOD:${period}`, 'END:VEVENT',
      'END:VCALENDAR',
    ].join('\r\n');
    expectIcsThrow(withPeriod('20300305T120000Z/20300305T110000Z'));
    expectIcsThrow(withPeriod('20190601T120000Z/20190601T120000Z'));
    expectIcsThrow(withPeriod('20190601T120000Z/-PT30M'));
    expectIcsThrow(withPeriod('20190601T120000Z'));
  });

  it('keeps UNTIL series overlapping by duration and skips dead unsupported RRULEs', () => {
    const overlapping = [
      'BEGIN:VCALENDAR',
      'BEGIN:VEVENT', 'UID:dying-series', 'DTSTART:20190101T233000Z', 'DTEND:20190102T003000Z',
      'RRULE:FREQ=DAILY;UNTIL=20301231T233000Z', 'END:VEVENT',
      'END:VCALENDAR',
    ].join('\r\n');
    const out = ics.parseBusyEvents(overlapping, {
      rangeStart: new Date('2031-01-01T00:00:00Z'),
      rangeEnd: new Date('2031-01-02T00:00:00Z'),
      budget: ics.createParseBudget(),
    });
    expect(out).toHaveLength(1);
    expect(new Date(out[0].end).toISOString()).toBe('2031-01-01T00:30:00.000Z');

    const dead = [
      'BEGIN:VCALENDAR',
      'BEGIN:VEVENT', 'UID:dead-rule', 'DTSTART:20190101T090000Z', 'DTEND:20190101T093000Z',
      'RRULE:FREQ=SECONDLY;UNTIL=20191231', 'END:VEVENT',
      'BEGIN:VEVENT', 'UID:ok', 'DTSTART:20300305T100000Z', 'DTEND:20300305T110000Z', 'END:VEVENT',
      'END:VCALENDAR',
    ].join('\r\n');
    const deadOut = ics.parseBusyEvents(dead, { rangeStart: range[0], rangeEnd: range[1], budget: ics.createParseBudget() });
    expect(deadOut).toHaveLength(1);
    expect(deadOut[0].uid).toBe('ok');
  });

  it('interprets floating and TZID UNTIL pairs identically between pre-check and expansion', () => {
    const feedText = (dtstart, dtend, until, freq) => [
      'BEGIN:VCALENDAR',
      'BEGIN:VEVENT', 'UID:berlin-series', dtstart, dtend, `RRULE:FREQ=${freq};UNTIL=${until}`, 'END:VEVENT',
      'END:VCALENDAR',
    ].join('\r\n');
    const variants = [
      ['DTSTART:20190101T233000', 'DTEND:20190102T003000', '20301231T233000'],
      ['DTSTART;TZID=Europe/Berlin:20190101T233000', 'DTEND;TZID=Europe/Berlin:20190102T003000', '20301231T223000Z'],
    ];
    for (const [dtstart, dtend, until] of variants) {
      const ov = ics.parseBusyEvents(feedText(dtstart, dtend, until, 'DAILY'), {
        rangeStart: new Date('2030-12-31T22:45:00Z'), rangeEnd: new Date('2031-01-02T00:00:00Z'),
        fallbackTimezone: 'Europe/Berlin', budget: ics.createParseBudget(),
      });
      expect(ov).toHaveLength(1);
      expect(new Date(ov[0].start).toISOString()).toBe('2030-12-31T22:30:00.000Z');
      const dead = ics.parseBusyEvents(feedText(dtstart, dtend, until, 'MINUTELY'), {
        rangeStart: new Date('2031-01-01T00:00:00Z'), rangeEnd: new Date('2031-01-02T00:00:00Z'),
        fallbackTimezone: 'Europe/Berlin', budget: ics.createParseBudget(),
      });
      expect(dead).toHaveLength(0);
    }
  });

  const thisAndFutureFeed = (recurrenceIdValue) => [
    'BEGIN:VCALENDAR',
    'BEGIN:VEVENT', 'UID:series', 'DTSTART:20190107T090000Z', 'DTEND:20190107T100000Z',
    'RRULE:FREQ=WEEKLY', 'END:VEVENT',
    'BEGIN:VEVENT', 'UID:series', `RECURRENCE-ID;RANGE=THISANDFUTURE:${recurrenceIdValue}`,
    'DTSTART:20190107T110000Z', 'DTEND:20190107T120000Z', 'END:VEVENT',
    'END:VCALENDAR',
  ].join('\r\n');

  it('unions original and rescheduled times for pre-window THISANDFUTURE and strips COUNT/UNTIL', () => {
    const out = ics.parseBusyEvents(thisAndFutureFeed('20190107T090000Z'), { rangeStart: range[0], rangeEnd: range[1], budget: ics.createParseBudget() });
    expect(out.map((i) => new Date(i.start).toISOString()).sort()).toEqual([
      '2030-03-04T09:00:00.000Z',
      '2030-03-04T11:00:00.000Z',
    ]);

    const countBounded = [
      'BEGIN:VCALENDAR',
      'BEGIN:VEVENT', 'UID:series', 'DTSTART:20190107T090000Z', 'DTEND:20190107T100000Z',
      'RRULE:FREQ=WEEKLY;COUNT=3', 'END:VEVENT',
      'BEGIN:VEVENT', 'UID:series', 'RECURRENCE-ID;RANGE=THISANDFUTURE:20190107T090000Z',
      'DTSTART:20190107T110000Z', 'DTEND:20190107T120000Z', 'END:VEVENT',
      'END:VCALENDAR',
    ].join('\r\n');
    expect(ics.parseBusyEvents(countBounded, { rangeStart: range[0], rangeEnd: range[1], budget: ics.createParseBudget() })
      .map((i) => new Date(i.start).toISOString())).toEqual(['2030-03-04T11:00:00.000Z']);

    const untilBounded = [
      'BEGIN:VCALENDAR',
      'BEGIN:VEVENT', 'UID:series', 'DTSTART:20190107T090000Z', 'DTEND:20190107T100000Z',
      'RRULE:FREQ=WEEKLY', 'END:VEVENT',
      'BEGIN:VEVENT', 'UID:series', 'RECURRENCE-ID;RANGE=THISANDFUTURE:20190107T090000Z',
      'DTSTART:20190107T110000Z', 'DTEND:20190107T120000Z', 'RRULE:FREQ=DAILY;UNTIL=20200101', 'END:VEVENT',
      'END:VCALENDAR',
    ].join('\r\n');
    expect(ics.parseBusyEvents(untilBounded, { rangeStart: range[0], rangeEnd: range[1], budget: ics.createParseBudget() })
      .map((i) => new Date(i.start).toISOString()).sort()).toEqual([
      '2030-03-04T09:00:00.000Z',
      '2030-03-04T11:00:00.000Z',
      '2030-03-05T11:00:00.000Z',
      '2030-03-06T11:00:00.000Z',
    ]);
  });

  it('uses min(RECURRENCE-ID, DTSTART) date as THISANDFUTURE threshold and includes BYDAY-shifted weekday', () => {
    // RECURRENCE-ID is after the window (2035), but DTSTART moved into 2019 (before window).
    const movedEarlier = [
      'BEGIN:VCALENDAR',
      'BEGIN:VEVENT', 'UID:series', 'DTSTART:20190107T090000Z', 'DTEND:20190107T100000Z',
      'RRULE:FREQ=WEEKLY', 'END:VEVENT',
      'BEGIN:VEVENT', 'UID:series', 'RECURRENCE-ID;RANGE=THISANDFUTURE:20350101T090000Z',
      'DTSTART:20190107T110000Z', 'DTEND:20190107T120000Z', 'END:VEVENT',
      'END:VCALENDAR',
    ].join('\r\n');
    const earlierOut = ics.parseBusyEvents(movedEarlier, { rangeStart: range[0], rangeEnd: range[1], budget: ics.createParseBudget() });
    expect(earlierOut.map((i) => new Date(i.start).toISOString()).sort()).toEqual([
      '2030-03-04T09:00:00.000Z',
      '2030-03-04T11:00:00.000Z',
    ]);

    // Parent has BYDAY=MO,WE; override moves to Tuesday 2019-01-08 -> Tuesday must be covered too.
    const bydayShifted = [
      'BEGIN:VCALENDAR',
      'BEGIN:VEVENT', 'UID:series', 'DTSTART:20190107T090000Z', 'DTEND:20190107T100000Z',
      'RRULE:FREQ=WEEKLY;BYDAY=MO,WE', 'END:VEVENT',
      'BEGIN:VEVENT', 'UID:series', 'RECURRENCE-ID;RANGE=THISANDFUTURE:20190107T090000Z',
      'DTSTART:20190108T110000Z', 'DTEND:20190108T120000Z', 'END:VEVENT',
      'END:VCALENDAR',
    ].join('\r\n');
    const bydayStarts = ics.parseBusyEvents(bydayShifted, { rangeStart: range[0], rangeEnd: range[1], budget: ics.createParseBudget() })
      .map((i) => new Date(i.start).toISOString());
    expect(bydayStarts).toContain('2030-03-05T11:00:00.000Z'); // Tuesday (BYDAY stripped)
    expect(bydayStarts).toContain('2030-03-04T11:00:00.000Z'); // Monday (parent pattern kept)
  });

  it('handles CANCELLED vs TRANSPARENT, DST-midnight, monthly/yearly/all-day anchors, and rejects in-window/unparseable THISANDFUTURE', () => {
    const withFlag = (extra) => [
      'BEGIN:VCALENDAR',
      'BEGIN:VEVENT', 'UID:series', 'DTSTART:20190107T090000Z', 'DTEND:20190107T100000Z',
      'RRULE:FREQ=WEEKLY', 'END:VEVENT',
      'BEGIN:VEVENT', 'UID:series', 'RECURRENCE-ID;RANGE=THISANDFUTURE:20190107T090000Z',
      'DTSTART:20190107T110000Z', 'DTEND:20190107T120000Z', extra, 'END:VEVENT',
      'END:VCALENDAR',
    ].join('\r\n');
    const opts = { rangeStart: range[0], rangeEnd: range[1], budget: ics.createParseBudget() };
    expect(ics.parseBusyEvents(withFlag('STATUS:CANCELLED'), opts).map((i) => new Date(i.start).toISOString()))
      .toEqual(['2030-03-04T09:00:00.000Z']);
    expect(ics.parseBusyEvents(withFlag('TRANSP:TRANSPARENT'), opts).map((i) => new Date(i.start).toISOString()).sort())
      .toEqual(['2030-03-04T09:00:00.000Z', '2030-03-04T11:00:00.000Z']);

    expect(new Date(tz.zonedWallClockToUtc(2019, 9, 8, 0, 0, 'America/Santiago')).toISOString())
      .toBe('2019-09-08T03:00:00.000Z');
    const monthly = [
      'BEGIN:VCALENDAR',
      'BEGIN:VEVENT', 'UID:series', 'DTSTART:20190105T090000Z', 'DTEND:20190105T100000Z',
      'RRULE:FREQ=MONTHLY', 'END:VEVENT',
      'BEGIN:VEVENT', 'UID:series', 'RECURRENCE-ID;RANGE=THISANDFUTURE:20190105T090000Z',
      'DTSTART:20190109T110000Z', 'DTEND:20190109T120000Z', 'END:VEVENT',
      'END:VCALENDAR',
    ].join('\r\n');
    expect(ics.parseBusyEvents(monthly, opts).map((i) => new Date(i.start).toISOString()).sort())
      .toEqual(['2030-03-05T09:00:00.000Z', '2030-03-05T11:00:00.000Z']);

    const yearly = [
      'BEGIN:VCALENDAR',
      'BEGIN:VEVENT', 'UID:series', 'DTSTART:20190305T090000Z', 'DTEND:20190305T100000Z',
      'RRULE:FREQ=YEARLY', 'END:VEVENT',
      'BEGIN:VEVENT', 'UID:series', 'RECURRENCE-ID;RANGE=THISANDFUTURE:20190305T090000Z',
      'DTSTART:20190408T110000Z', 'DTEND:20190408T120000Z', 'END:VEVENT',
      'END:VCALENDAR',
    ].join('\r\n');
    expect(ics.parseBusyEvents(yearly, opts).map((i) => new Date(i.start).toISOString()).sort())
      .toEqual(['2030-03-05T09:00:00.000Z', '2030-03-05T11:00:00.000Z']);

    const allDayParent = [
      'BEGIN:VCALENDAR',
      'BEGIN:VEVENT', 'UID:series', 'DTSTART;VALUE=DATE:20190304', 'DTEND;VALUE=DATE:20190305',
      'RRULE:FREQ=WEEKLY', 'END:VEVENT',
      'BEGIN:VEVENT', 'UID:series', 'RECURRENCE-ID;RANGE=THISANDFUTURE;VALUE=DATE:20190304',
      'DTSTART:20190304T110000Z', 'DTEND:20190304T120000Z', 'END:VEVENT',
      'END:VCALENDAR',
    ].join('\r\n');
    expect(ics.parseBusyEvents(allDayParent, opts).map((i) => new Date(i.start).toISOString()).sort())
      .toEqual(['2030-03-04T00:00:00.000Z', '2030-03-04T11:00:00.000Z']);

    expectIcsThrow(thisAndFutureFeed('20300305T090000Z'));
    expectIcsThrow(thisAndFutureFeed('NOT-A-DATE'));
  });
});

describe('iCal feed cache resilience', () => {
  let cacheServer;
  let cacheBase;
  let cacheFeed;
  let hits = 0;
  let mode = 'ok';
  let slowRequest = null;
  const feedRange = [new Date('2030-03-04T00:00:00Z'), new Date('2030-03-07T00:00:00Z')];

  beforeAll(async () => {
    cacheFeed = require('../../src/services/calendarSync/icsFeedProvider');
    cacheServer = http.createServer((req, res) => {
      hits += 1;
      if (mode === 'fail') { res.statusCode = 500; res.end('boom'); return; }
      if (mode === 'slowfirst') {
        if (hits === 1) {
          slowRequest.onStarted();
          slowRequest.held.then(() => {
            res.setHeader('content-type', 'text/calendar');
            res.end([
              'BEGIN:VCALENDAR',
              'BEGIN:VEVENT', 'UID:stale-download', 'DTSTART:20300305T100000Z', 'DTEND:20300305T110000Z', 'END:VEVENT',
              'END:VCALENDAR',
            ].join('\r\n'));
          });
          return;
        }
        if (slowRequest.onSecondStarted) slowRequest.onSecondStarted();
      }
      if (mode === 'redirect') {
        res.statusCode = 302;
        res.setHeader('location', `${cacheBase}/moved.ics`);
        res.end();
        return;
      }
      res.setHeader('content-type', 'text/calendar');
      res.end([
        'BEGIN:VCALENDAR',
        'BEGIN:VEVENT', 'UID:x', 'DTSTART:20300305T100000Z', 'DTEND:20300305T110000Z', 'END:VEVENT',
        'END:VCALENDAR',
      ].join('\r\n'));
    });
    await new Promise((r) => cacheServer.listen(0, '127.0.0.1', r));
    cacheBase = `http://127.0.0.1:${cacheServer.address().port}`;
  });

  afterAll(async () => { await new Promise((r) => cacheServer.close(r)); });

  beforeEach(() => {
    hits = 0;
    mode = 'ok';
    slowRequest = null;
    cacheFeed.clearFeedCache();
  });

  const conn = () => ({ id: 4242, serverUrl: `${cacheBase}/feed.ics`, allowPrivateNetwork: true });

  it('deduplicates concurrent downloads and reuses cached feeds', async () => {
    const [a, b] = await Promise.all([
      cacheFeed.fetchBusyIntervals(conn(), null, ...feedRange),
      cacheFeed.fetchBusyIntervals(conn(), null, ...feedRange),
    ]);
    expect(a).toHaveLength(1);
    expect(b).toHaveLength(1);
    expect(hits).toBe(1);
    await cacheFeed.fetchBusyIntervals(conn(), null, ...feedRange);
    expect(hits).toBe(1);
  });

  it('negatively caches operational failures and clears them per connection', async () => {
    mode = 'fail';
    await expect(cacheFeed.fetchBusyIntervals(conn(), null, ...feedRange)).rejects.toMatchObject({ code: 'ICS_HTTP_ERROR' });
    await expect(cacheFeed.fetchBusyIntervals(conn(), null, ...feedRange)).rejects.toMatchObject({ code: 'ICS_HTTP_ERROR' });
    expect(hits).toBe(1);
    cacheFeed.clearFeedCacheForConnection(9999);
    await expect(cacheFeed.fetchBusyIntervals(conn(), null, ...feedRange)).rejects.toMatchObject({ code: 'ICS_HTTP_ERROR' });
    expect(hits).toBe(1);
    cacheFeed.clearFeedCacheForConnection(4242);
    await expect(cacheFeed.fetchBusyIntervals(conn(), null, ...feedRange)).rejects.toMatchObject({ code: 'ICS_HTTP_ERROR' });
    expect(hits).toBe(2);
  });

  it('does not repopulate the cache when invalidated mid-download', async () => {
    mode = 'slowfirst';
    let releaseHeld;
    slowRequest = { onStarted: null, onSecondStarted: null, held: new Promise((r) => { releaseHeld = r; }) };
    const started = new Promise((r) => { slowRequest.onStarted = r; });
    const secondStarted = new Promise((r) => { slowRequest.onSecondStarted = r; });
    try {
      const first = cacheFeed.fetchBusyIntervals(conn(), null, ...feedRange);
      await started;
      cacheFeed.clearFeedCacheForConnection(4242);
      const second = cacheFeed.fetchBusyIntervals(conn(), null, ...feedRange);
      let timer;
      const arrival = await Promise.race([
        secondStarted.then(() => 'arrived'),
        new Promise((r) => { timer = setTimeout(() => r('timeout'), 250); }),
      ]);
      clearTimeout(timer);
      expect(arrival).toBe('arrived');
      await expect(second).resolves.toHaveLength(1);
      expect(hits).toBe(2);
      releaseHeld();
      await expect(first).resolves.toHaveLength(1);
      const third = await cacheFeed.fetchBusyIntervals(conn(), null, ...feedRange);
      expect(hits).toBe(2);
      expect(third[0].uid).toBe('x');
    } finally {
      releaseHeld();
    }
  });

  it('maps redirects to ICS_REDIRECT and normalizes webcal:// URLs', async () => {
    mode = 'redirect';
    await expect(cacheFeed.fetchBusyIntervals(conn(), null, ...feedRange))
      .rejects.toMatchObject({ code: 'ICS_REDIRECT' });
    expect(cacheFeed.normalizeFeedUrl('webcal://cal.example.com/private/token123456/basic.ics'))
      .toBe('https://cal.example.com/private/token123456/basic.ics');
    expect(cacheFeed.normalizeFeedUrl('WEBCAL://cal.example.com/x.ics'))
      .toBe('https://cal.example.com/x.ics');
  });
});
