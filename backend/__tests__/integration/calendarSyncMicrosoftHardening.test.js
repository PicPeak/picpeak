'use strict';

const http = require('http');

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
});
