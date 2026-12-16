'use strict';

/**
 * End-to-end integration tests for provider-agnostic real-time two-way CalDAV
 * calendar sync (#2405, migration 400) against a real local HTTP CalDAV server.
 */
const http = require('http');
const request = require('supertest');
const {
  bootCrmDb, seedMinimal, assignAdminRole, mintAdminToken, buildRouteApp,
} = require('./helpers/crmDb');

function xmlEscape(str) {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

/**
 * Minimal RFC 4791 CalDAV HTTP server in memory for testing discovery,
 * live REPORT calendar-query, PUT upsert, DELETE, auth, and outage modes.
 */
function createMockCaldavServer() {
  const expectedAuth = `Basic ${Buffer.from('studio@example.test:app-secret-pass').toString('base64')}`;
  const state = {
    failReports: false,
    reportCalls: 0,
    putCalls: 0,
    deleteCalls: 0,
    // Map of resource path -> { ics, etag }
    studioEvents: new Map(),
    holidayEvents: new Map(),
  };

  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8');
      if (req.headers.authorization !== expectedAuth) {
        res.writeHead(401, { 'content-type': 'text/plain' });
        res.end('Unauthorized');
        return;
      }

      const url = new URL(req.url, 'http://127.0.0.1');
      const p = url.pathname;

      if (req.method === 'PROPFIND' && p === '/') {
        res.writeHead(207, { 'content-type': 'application/xml; charset=utf-8' });
        res.end(`<?xml version="1.0"?>
          <d:multistatus xmlns:d="DAV:">
            <d:response>
              <d:href>/</d:href>
              <d:propstat>
                <d:prop><d:current-user-principal><d:href>/principals/studio/</d:href></d:current-user-principal></d:prop>
                <d:status>HTTP/1.1 200 OK</d:status>
              </d:propstat>
            </d:response>
          </d:multistatus>`);
        return;
      }

      if (req.method === 'PROPFIND' && p === '/principals/studio/') {
        res.writeHead(207, { 'content-type': 'application/xml; charset=utf-8' });
        res.end(`<?xml version="1.0"?>
          <d:multistatus xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav">
            <d:response>
              <d:href>/principals/studio/</d:href>
              <d:propstat>
                <d:prop><c:calendar-home-set><d:href>/calendars/studio/</d:href></c:calendar-home-set></d:prop>
                <d:status>HTTP/1.1 200 OK</d:status>
              </d:propstat>
            </d:response>
          </d:multistatus>`);
        return;
      }

      if (req.method === 'PROPFIND' && p === '/calendars/studio/') {
        res.writeHead(207, { 'content-type': 'application/xml; charset=utf-8' });
        res.end(`<?xml version="1.0"?>
          <d:multistatus xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav" xmlns:ic="http://apple.com/ns/ical/">
            <d:response>
              <d:href>/calendars/studio/</d:href>
              <d:propstat><d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat>
            </d:response>
            <d:response>
              <d:href>/calendars/studio/main/</d:href>
              <d:propstat>
                <d:prop>
                  <d:resourcetype><d:collection/><c:calendar/></d:resourcetype>
                  <d:displayname>Studio Shoots</d:displayname>
                  <ic:calendar-color>#2563EB</ic:calendar-color>
                  <c:supported-calendar-component-set><c:comp name="VEVENT"/></c:supported-calendar-component-set>
                  <d:current-user-privilege-set><d:privilege><d:read/></d:privilege><d:privilege><d:write/></d:privilege></d:current-user-privilege-set>
                </d:prop>
                <d:status>HTTP/1.1 200 OK</d:status>
              </d:propstat>
            </d:response>
            <d:response>
              <d:href>/calendars/studio/holidays/</d:href>
              <d:propstat>
                <d:prop>
                  <d:resourcetype><d:collection/><c:calendar/></d:resourcetype>
                  <d:displayname>Bank Holidays</d:displayname>
                  <c:supported-calendar-component-set><c:comp name="VEVENT"/></c:supported-calendar-component-set>
                  <d:current-user-privilege-set><d:privilege><d:read/></d:privilege></d:current-user-privilege-set>
                </d:prop>
                <d:status>HTTP/1.1 200 OK</d:status>
              </d:propstat>
            </d:response>
            <d:response>
              <d:href>/calendars/studio/tasks/</d:href>
              <d:propstat>
                <d:prop>
                  <d:resourcetype><d:collection/><c:calendar/></d:resourcetype>
                  <d:displayname>Tasks Only</d:displayname>
                  <c:supported-calendar-component-set><c:comp name="VTODO"/></c:supported-calendar-component-set>
                </d:prop>
                <d:status>HTTP/1.1 200 OK</d:status>
              </d:propstat>
            </d:response>
          </d:multistatus>`);
        return;
      }

      if (req.method === 'REPORT' && (p === '/calendars/studio/main/' || p === '/calendars/studio/holidays/')) {
        state.reportCalls += 1;
        if (state.failReports) {
          res.writeHead(503, { 'content-type': 'text/plain' });
          res.end('CalDAV temporarily down');
          return;
        }
        const map = p === '/calendars/studio/main/' ? state.studioEvents : state.holidayEvents;
        const responses = [...map.entries()].map(([href, entry]) => `
          <d:response>
            <d:href>${href}</d:href>
            <d:propstat>
              <d:prop>
                <d:getetag>${entry.etag}</d:getetag>
                <c:calendar-data>${xmlEscape(entry.ics)}</c:calendar-data>
              </d:prop>
              <d:status>HTTP/1.1 200 OK</d:status>
            </d:propstat>
          </d:response>`).join('\n');
        res.writeHead(207, { 'content-type': 'application/xml; charset=utf-8' });
        res.end(`<?xml version="1.0"?><d:multistatus xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav">${responses}</d:multistatus>`);
        return;
      }

      if (req.method === 'PUT' && p.startsWith('/calendars/studio/main/')) {
        state.putCalls += 1;
        const etag = `"etag-${state.putCalls}"`;
        state.studioEvents.set(p, { ics: body, etag });
        res.writeHead(201, { etag });
        res.end();
        return;
      }

      if (req.method === 'DELETE' && p.startsWith('/calendars/studio/main/')) {
        state.deleteCalls += 1;
        state.studioEvents.delete(p);
        res.writeHead(204);
        res.end();
        return;
      }

      res.writeHead(404);
      res.end('Not found');
    });
  });

  return { server, state };
}

describe('Two-way real-time CalDAV calendar sync (#2405)', () => {
  let db;
  let cleanup;
  let adminId;
  let adminToken;
  let adminApp;
  let bookingService;
  let calendarSync;
  let mockCaldav;
  let baseUrl;
  let serviceId;
  let targetDay; // YYYY-MM-DD (a future weekday inside horizon)

  function nextWeekday(daysAhead = 5) {
    const d = new Date(Date.now() + daysAhead * 86400000);
    while (d.getUTCDay() === 0 || d.getUTCDay() === 6) d.setUTCDate(d.getUTCDate() + 1);
    return d.toISOString().slice(0, 10);
  }

  function icsUtc(day, hhmm) {
    return `${day.replace(/-/g, '')}T${hhmm.replace(':', '')}00Z`;
  }

  beforeAll(async () => {
    ({ db, cleanup } = await bootCrmDb());
    if (db.client.config.client !== 'pg') {
      const proto = db.client.constructor.prototype;
      const { prepBindings } = proto;
      proto.prepBindings = function bindDates(bindings) {
        const prepared = prepBindings.call(this, bindings);
        if (!Array.isArray(prepared)) return prepared;
        return prepared.map((v) => (Object.prototype.toString.call(v) === '[object Date]' ? v.getTime() : v));
      };
    }

    ({ adminId } = await seedMinimal(db));
    await assignAdminRole(db, adminId, 'super_admin');
    require('../../src/middleware/permissions').clearPermissionCache();
    adminToken = mintAdminToken(adminId);

    for (const key of ['calendarBooking', 'quotes', 'projects', 'bills']) {
      await db('feature_flags').insert({ key, value: 1 }).onConflict('key').merge({ value: 1 });
    }

    // Configure UTC business hours Mon-Fri 09:00-17:00 and 0 buffer for clean assertions.
    await db('business_profile').where({ id: 1 }).update({
      timezone: 'UTC',
      business_hours: JSON.stringify({
        1: [{ start: '09:00', end: '17:00' }],
        2: [{ start: '09:00', end: '17:00' }],
        3: [{ start: '09:00', end: '17:00' }],
        4: [{ start: '09:00', end: '17:00' }],
        5: [{ start: '09:00', end: '17:00' }],
        6: [],
        7: [],
      }),
    });
    await db('booking_settings').update({
      lead_time_hours: 1,
      horizon_days: 60,
      slot_step_minutes: 60,
      buffer_minutes: 0,
      hold_hours: 24,
      max_open_requests: 50,
    });

    // Seed a bookable catalogue service (60 min).
    const [preset] = await db('quote_line_item_presets').insert({
      name: 'Portrait Shoot',
      description: '1 hour studio session',
      unit_price_minor: 20000,
      currency: 'GBP',
      bookable: true,
      booking_duration_minutes: 60,
      created_at: new Date(),
      updated_at: new Date(),
    }).returning('id');
    serviceId = typeof preset === 'object' ? preset.id : preset;

    mockCaldav = createMockCaldavServer();
    await new Promise((resolve) => mockCaldav.server.listen(0, '127.0.0.1', resolve));
    const { port } = mockCaldav.server.address();
    baseUrl = `http://127.0.0.1:${port}/`;

    targetDay = nextWeekday(5);
    adminApp = buildRouteApp('/api/admin/booking', require('../../src/routes/adminBooking'));
    bookingService = require('../../src/services/bookingService');
    calendarSync = require('../../src/services/calendarSync');
  }, 120000);

  afterAll(async () => {
    if (mockCaldav?.server) await new Promise((r) => mockCaldav.server.close(r));
    if (cleanup) await cleanup();
  });

  beforeEach(async () => {
    mockCaldav.state.failReports = false;
    mockCaldav.state.reportCalls = 0;
    mockCaldav.state.putCalls = 0;
    mockCaldav.state.deleteCalls = 0;
    mockCaldav.state.studioEvents.clear();
    mockCaldav.state.holidayEvents.clear();
    calendarSync.invalidateCache();
    await db('booking_requests').del();
    await db('booking_calendar_connections').del();
  });

  test('blocks private/loopback URLs unless allowPrivateNetwork is explicitly enabled', async () => {
    const res = await request(adminApp)
      .post('/api/admin/booking/calendars')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        name: 'Local Nextcloud',
        serverUrl: baseUrl,
        username: 'studio@example.test',
        password: 'app-secret-pass',
        allowPrivateNetwork: false,
      });
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('CALDAV_URL_BLOCKED');
  });

  test('connects CalDAV via discovery, blocks external busy slots, enforces live re-check on submit, and performs two-way write-back', async () => {
    // 1. Connect via principal -> calendar-home discovery.
    const createRes = await request(adminApp)
      .post('/api/admin/booking/calendars')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        name: 'Studio CalDAV',
        serverUrl: baseUrl,
        username: 'studio@example.test',
        password: 'app-secret-pass',
        allowPrivateNetwork: true,
        failClosed: true,
        writeBackMode: 'pending',
      });
    expect(createRes.status).toBe(201);
    const conn = createRes.body.connection;
    expect(conn.provider).toBe('caldav');
    expect(conn.hasCredentials).toBe(true);
    expect(conn.password).toBeUndefined();
    expect(conn.credentials_encrypted).toBeUndefined();
    // Discovered the two VEVENT calendars and skipped VTODO-only "Tasks Only".
    expect(conn.calendars.map((c) => c.displayName)).toEqual(['Studio Shoots', 'Bank Holidays']);
    const studioCal = conn.calendars.find((c) => c.displayName === 'Studio Shoots');
    const holidayCal = conn.calendars.find((c) => c.displayName === 'Bank Holidays');
    expect(studioCal.writeTarget).toBe(true);
    expect(holidayCal.readOnly).toBe(true);
    expect(holidayCal.writeTarget).toBe(false);

    // Reject setting writeTarget on a read-only calendar.
    const roRes = await request(adminApp)
      .put(`/api/admin/booking/calendars/${conn.id}`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ calendars: [{ id: holidayCal.id, writeTarget: true }] });
    expect(roRes.status).toBe(400);
    expect(roRes.body.code).toBe('CALENDAR_READ_ONLY');

    // 2. External CalDAV event at 10:00-11:00 blocks that slot in availableSlots.
    mockCaldav.state.studioEvents.set('/calendars/studio/main/ext-1.ics', {
      etag: '"ext-1"',
      ics: [
        'BEGIN:VCALENDAR',
        'VERSION:2.0',
        'BEGIN:VEVENT',
        'UID:ext-meeting-1',
        'SUMMARY:Dentist',
        `DTSTART:${icsUtc(targetDay, '10:00')}`,
        `DTEND:${icsUtc(targetDay, '11:00')}`,
        'END:VEVENT',
        'END:VCALENDAR',
      ].join('\r\n'),
    });

    const preset = await bookingService.bookableService(serviceId);
    const avail1 = await bookingService.availableSlots(preset, { from: targetDay, to: targetDay });
    const starts1 = avail1.slots.map((s) => s.start);
    expect(starts1).not.toContain(`${targetDay}T10:00:00.000Z`);
    expect(starts1).toContain(`${targetDay}T11:00:00.000Z`);
    expect(starts1).toContain(`${targetDay}T14:00:00.000Z`);

    // 3. Forced real-time live check on submit: add an external event at 11:00
    // AFTER availableSlots cached the day. createRequest MUST bypass the hot
    // cache and refuse the 11:00 slot with 409!
    mockCaldav.state.studioEvents.set('/calendars/studio/main/ext-2.ics', {
      etag: '"ext-2"',
      ics: [
        'BEGIN:VCALENDAR',
        'VERSION:2.0',
        'BEGIN:VEVENT',
        'UID:ext-last-second',
        `DTSTART:${icsUtc(targetDay, '11:00')}`,
        `DTEND:${icsUtc(targetDay, '12:00')}`,
        'END:VEVENT',
        'END:VCALENDAR',
      ].join('\r\n'),
    });

    await expect(bookingService.createRequest({
      serviceId,
      start: `${targetDay}T11:00:00.000Z`,
      name: 'Alice Client',
      email: 'alice@example.test',
      clientKey: 'ip-1',
    })).rejects.toMatchObject({ statusCode: 409 });

    // 4. Book a free slot (14:00) -> writes a TENTATIVE [Hold] VEVENT to CalDAV.
    const { request: created } = await bookingService.createRequest({
      serviceId,
      start: `${targetDay}T14:00:00.000Z`,
      name: 'Alice Client',
      email: 'alice@example.test',
      clientKey: 'ip-1',
    });
    expect(mockCaldav.state.putCalls).toBe(1);
    expect(created.external_event_uid).toContain(`picpeak-booking-${created.id}-`);
    expect(created.external_event_href).toContain('/calendars/studio/main/');
    const holdEntry = [...mockCaldav.state.studioEvents.values()].find((e) => e.ics.includes(created.external_event_uid));
    expect(holdEntry.ics).toContain('STATUS:TENTATIVE');
    expect(holdEntry.ics).toContain('[Hold] Portrait Shoot');

    // 5. Accept the booking -> self-event loop prevention ignores its own
    // CalDAV [Hold] event and upgrades it in-place to STATUS:CONFIRMED.
    const accepted = await bookingService.acceptRequest(created.id, adminId);
    expect(accepted.status).toBe('accepted');
    expect(mockCaldav.state.putCalls).toBe(2);
    const confirmedEntry = [...mockCaldav.state.studioEvents.values()].find((e) => e.ics.includes(created.external_event_uid));
    expect(confirmedEntry.ics).toContain('STATUS:CONFIRMED');
    expect(confirmedEntry.ics).not.toContain('[Hold]');

    // 6. Book 15:00 and decline -> DELETEs the hold from CalDAV.
    const { request: toDecline } = await bookingService.createRequest({
      serviceId,
      start: `${targetDay}T15:00:00.000Z`,
      name: 'Bob Client',
      email: 'bob@example.test',
      clientKey: 'ip-2',
    });
    expect(toDecline.external_event_href).toBeTruthy();
    const declined = await bookingService.declineRequest(toDecline.id, adminId, 'Unavailable');
    expect(declined.status).toBe('declined');
    expect(mockCaldav.state.deleteCalls).toBe(1);
    expect(declined.external_event_href).toBeNull();
    expect([...mockCaldav.state.studioEvents.values()].some((e) => e.ics.includes(toDecline.external_event_uid))).toBe(false);
  });

  test('honors failClosed vs failOpen when the CalDAV server is unreachable', async () => {
    const createRes = await request(adminApp)
      .post('/api/admin/booking/calendars')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        name: 'Studio CalDAV',
        serverUrl: baseUrl,
        username: 'studio@example.test',
        password: 'app-secret-pass',
        allowPrivateNetwork: true,
        failClosed: true,
        writeBackMode: 'off',
      });
    const connId = createRes.body.connection.id;
    const preset = await bookingService.bookableService(serviceId);

    // Outage with failClosed=true -> 0 slots offered.
    mockCaldav.state.failReports = true;
    calendarSync.invalidateCache();
    const closedAvail = await bookingService.availableSlots(preset, { from: targetDay, to: targetDay });
    expect(closedAvail.slots).toEqual([]);

    // Switch to failClosed=false -> degrades gracefully to PicPeak-only slots.
    await request(adminApp)
      .put(`/api/admin/booking/calendars/${connId}`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ failClosed: false });
    calendarSync.invalidateCache();
    const openAvail = await bookingService.availableSlots(preset, { from: targetDay, to: targetDay });
    expect(openAvail.slots.length).toBeGreaterThan(0);

    // Disconnect cleanly.
    const delRes = await request(adminApp)
      .delete(`/api/admin/booking/calendars/${connId}`)
      .set('Authorization', `Bearer ${adminToken}`);
    expect(delRes.status).toBe(200);
  });
});
