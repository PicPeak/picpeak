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
        state.lastReportBody = body;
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
        if (state.failPut412) {
          res.writeHead(412, { 'content-type': 'text/plain' });
          res.end('Precondition Failed');
          return;
        }
        const etag = `"etag-${state.putCalls}"`;
        state.studioEvents.set(p, { ics: body, etag });
        res.writeHead(201, { etag });
        res.end();
        return;
      }

      if (req.method === 'DELETE' && p.startsWith('/calendars/studio/main/')) {
        state.deleteCalls += 1;
        if (state.failDelete412) {
          res.writeHead(412, { 'content-type': 'text/plain' });
          res.end('Precondition Failed');
          return;
        }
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
    await db('booking_external_calendars').del();
    await db('booking_calendar_connections').del();
  });

  test('blocks plain http and private/loopback URLs unless allowPrivateNetwork is explicitly enabled', async () => {
    const httpRes = await request(adminApp)
      .post('/api/admin/booking/calendars')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        name: 'Local Nextcloud HTTP',
        serverUrl: baseUrl,
        username: 'studio@example.test',
        password: 'app-secret-pass',
        allowPrivateNetwork: false,
      });
    expect(httpRes.status).toBe(400);
    expect(httpRes.body.code).toBe('CALDAV_HTTPS_REQUIRED');

    const httpsPrivateRes = await request(adminApp)
      .post('/api/admin/booking/calendars')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        name: 'Local Nextcloud HTTPS',
        serverUrl: baseUrl.replace('http://', 'https://'),
        username: 'studio@example.test',
        password: 'app-secret-pass',
        allowPrivateNetwork: false,
      });
    expect(httpsPrivateRes.status).toBe(400);
    expect(httpsPrivateRes.body.code).toBe('CALDAV_URL_BLOCKED');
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

    // Disconnect cleanly and verify SQLite child rows are explicitly deleted (Concern 8).
    const delRes = await request(adminApp)
      .delete(`/api/admin/booking/calendars/${connId}`)
      .set('Authorization', `Bearer ${adminToken}`);
    expect(delRes.status).toBe(200);
    const remainingChildren = await db('booking_external_calendars').where({ connection_id: connId });
    expect(remainingChildren).toEqual([]);
  });

  test('enforces security invariants: password on URL/user edit, origin pinning, HTTPS, super-admin private gate, no 412 retry, no cross-connection credential leak, minimized PII, and no TX external fetch', async () => {
    const caldavProvider = require('../../src/services/calendarSync/caldavProvider');

    // Blocker 2 & Concern 2: origin pinning and plain http:// rejection for public hosts.
    expect(() => caldavProvider._internal.assertPinnedOriginAndScheme(
      { serverUrl: 'https://caldav.example.com/', allowPrivateNetwork: false },
      'https://evil.example.net/calendars/main/',
    )).toThrow(/outside the configured server origin/i);
    expect(() => caldavProvider._internal.assertPinnedOriginAndScheme(
      { serverUrl: 'http://caldav.example.com/', allowPrivateNetwork: false },
      'http://caldav.example.com/',
    )).toThrow(/plain http:\/\//i);

    // Concern 1: non-super-admin cannot enable allowPrivateNetwork.
    const [otherAdminRow] = await db('admin_users').insert({
      username: 'quotes_mgr',
      email: 'quotes_mgr@example.test',
      password_hash: 'unused',
      is_active: true,
      created_at: new Date(),
    }).returning('id');
    const otherAdminId = typeof otherAdminRow === 'object' ? otherAdminRow.id : otherAdminRow;
    const editorRole = await db('roles').where({ name: 'admin' }).first();
    if (editorRole) {
      await db('admin_users').where({ id: otherAdminId }).update({ role_id: editorRole.id });
    }
    require('../../src/middleware/permissions').clearPermissionCache();
    const otherToken = mintAdminToken(otherAdminId);
    const forbiddenPrivate = await request(adminApp)
      .post('/api/admin/booking/calendars')
      .set('Authorization', `Bearer ${otherToken}`)
      .send({
        name: 'LAN Cal',
        serverUrl: baseUrl,
        username: 'studio@example.test',
        password: 'app-secret-pass',
        allowPrivateNetwork: true,
      });
    expect(forbiddenPrivate.status).toBe(403);

    // Connect as super_admin and verify <c:expand> in REPORT (Blocker 5).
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
    const connId = createRes.body.connection.id;

    const preset = await bookingService.bookableService(serviceId);
    calendarSync.invalidateCache();
    await bookingService.availableSlots(preset, { from: targetDay, to: targetDay });
    expect(mockCaldav.state.lastReportBody).toContain('<c:expand ');

    // Blocker 1: changing serverUrl or username without re-entering password is rejected.
    const hijackUrl = await request(adminApp)
      .put(`/api/admin/booking/calendars/${connId}`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ serverUrl: 'http://127.0.0.1:9999/' });
    expect(hijackUrl.status).toBe(400);
    expect(hijackUrl.body.code).toBe('CALENDAR_PASSWORD_REQUIRED');

    const hijackUser = await request(adminApp)
      .put(`/api/admin/booking/calendars/${connId}`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ username: 'attacker@example.test' });
    expect(hijackUser.status).toBe(400);
    expect(hijackUser.body.code).toBe('CALENDAR_PASSWORD_REQUIRED');

    // Concern 7: written-back event minimizes PII (no email/phone/notes).
    const { request: created } = await bookingService.createRequest({
      serviceId,
      start: `${targetDay}T14:00:00.000Z`,
      name: 'Privacy Client',
      email: 'private-email@example.test',
      phone: '+353-555-0199',
      message: 'Confidential note',
      clientKey: 'ip-privacy',
    });
    const written = [...mockCaldav.state.studioEvents.values()].find((e) => e.ics.includes(created.external_event_uid));
    expect(written.ics).toContain('Privacy Client');
    expect(written.ics).not.toContain('private-email@example.test');
    expect(written.ics).not.toContain('+353-555-0199');
    expect(written.ics).not.toContain('Confidential note');

    // Concern 3: 412 Precondition Failed does NOT retry unconditionally.
    mockCaldav.state.failDelete412 = true;
    const prevDeleteCalls = mockCaldav.state.deleteCalls;
    await bookingService.declineRequest(created.id, adminId, 'Test 412');
    expect(mockCaldav.state.deleteCalls).toBe(prevDeleteCalls + 1); // exactly 1 attempt, no retry
    const after412 = await db('booking_requests').where({ id: created.id }).first();
    expect(after412.external_sync_error).toMatch(/412/);
    mockCaldav.state.failDelete412 = false;

    // Blocker 2: after deleting original connection, syncBookingRemoved records error instead of falling back to another connection.
    await request(adminApp)
      .delete(`/api/admin/booking/calendars/${connId}`)
      .set('Authorization', `Bearer ${adminToken}`)
      .expect(200);
    await calendarSync.syncBookingRemoved(after412);
    const afterMissing = await db('booking_requests').where({ id: created.id }).first();
    expect(afterMissing.external_sync_error).toMatch(/no longer available/i);

    // Blocker 3: busyIntervals refuses external fetch inside a DB transaction without pre-fetched externalBusy.
    await expect(db.transaction(async (trx) => bookingService.slotTaken(created, trx)))
      .rejects.toThrow(/inside a transaction/i);
  });

  // Issue 2830: remote events follow the request on every terminal transition.
  describe('external event cleanup (issue 2830)', () => {
    const connect = async () => {
      const res = await request(adminApp)
        .post('/api/admin/booking/calendars')
        .set('Authorization', `Bearer ${adminToken}`)
        .send({
          name: 'Studio CalDAV', serverUrl: baseUrl, username: 'studio@example.test', password: 'app-secret-pass',
          allowPrivateNetwork: true, failClosed: true, writeBackMode: 'pending',
        });
      expect(res.status).toBe(201);
      return res.body.connection;
    };
    const book = async (hhmm, name, email) => (await bookingService.createRequest({
      serviceId, start: `${targetDay}T${hhmm}:00.000Z`, name, email, clientKey: `ip-${hhmm}`,
    })).request;
    const remoteHas = (uid) => [...mockCaldav.state.studioEvents.values()].some((e) => e.ics.includes(uid));
    const remoteIcs = (uid) => [...mockCaldav.state.studioEvents.values()].find((e) => e.ics.includes(uid))?.ics;
    const row = (id) => db('booking_requests').where({ id }).first();

    afterEach(() => {
      mockCaldav.state.failPut412 = false;
      mockCaldav.state.failDelete412 = false;
    });

    test('an accepted booking whose quote is declined or deleted loses its event in housekeeping', async () => {
      await connect();
      const a = await bookingService.acceptRequest((await book('09:00', 'Dana Client', 'dana@example.test')).id, adminId);
      const b = await bookingService.acceptRequest((await book('10:00', 'Eli Client', 'eli@example.test')).id, adminId);
      expect(remoteHas(a.external_event_uid)).toBe(true);
      expect(remoteHas(b.external_event_uid)).toBe(true);

      await db('quotes').where({ id: a.quote_id }).update({ status: 'declined' });
      await db('booking_requests').where({ id: b.id }).update({ quote_id: 999999 });
      await bookingService.reconcileCalendarEvents();

      expect(remoteHas(a.external_event_uid)).toBe(false);
      expect(remoteHas(b.external_event_uid)).toBe(false);
      expect((await row(a.id)).external_event_href).toBeNull();
      expect((await row(a.id)).status).toBe('accepted');
    });

    test('deleting a connection removes holds and keeps confirmed bookings', async () => {
      const conn = await connect();
      const hold = await book('11:00', 'Finn Client', 'finn@example.test');
      const live = await bookingService.acceptRequest((await book('12:00', 'Gia Client', 'gia@example.test')).id, adminId);
      expect(remoteHas(hold.external_event_uid)).toBe(true);

      const res = await request(adminApp)
        .delete(`/api/admin/booking/calendars/${conn.id}`)
        .set('Authorization', `Bearer ${adminToken}`);
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({ deleted: true, removedEvents: 1, keptEvents: 1 });
      expect(remoteHas(hold.external_event_uid)).toBe(false);
      expect(remoteHas(live.external_event_uid)).toBe(true);
      expect(await db('booking_external_calendars').where({ connection_id: conn.id })).toHaveLength(0);
    });

    test('erasing a customer removes declined holds and rewrites a live booking without the name', async () => {
      await connect();
      const live = await bookingService.acceptRequest((await book('13:00', 'Hana Secret', 'hana@example.test')).id, adminId);
      const open = await book('14:00', 'Hana Secret', 'hana@example.test');
      expect(remoteIcs(live.external_event_uid)).toContain('Hana Secret');
      expect(remoteHas(open.external_event_uid)).toBe(true);

      await require('../../src/services/customerAccountsService').eraseCustomer(live.customer_account_id, adminId);

      expect(remoteHas(open.external_event_uid)).toBe(false);
      const ics = remoteIcs(live.external_event_uid);
      expect(ics).toBeTruthy();
      expect(ics).not.toContain('Hana Secret');
      expect(ics).toContain('STATUS:CONFIRMED');
      expect((await row(open.id)).status).toBe('declined');
    });

    test('a failed write is retried from the request card and by housekeeping', async () => {
      await connect();
      mockCaldav.state.failPut412 = true;
      const first = await book('15:00', 'Ivy Client', 'ivy@example.test');
      const second = await book('16:00', 'Jo Client', 'jo@example.test');
      expect((await row(first.id)).external_sync_error).toBeTruthy();
      expect((await row(first.id)).external_event_href).toBeNull();
      mockCaldav.state.failPut412 = false;

      const res = await request(adminApp)
        .post(`/api/admin/booking/requests/${first.id}/calendar-sync`)
        .set('Authorization', `Bearer ${adminToken}`);
      expect(res.status).toBe(200);
      expect(res.body.request.externalSyncError).toBeNull();
      expect((await row(first.id)).external_event_href).toBeTruthy();

      await bookingService.reconcileCalendarEvents();
      expect((await row(second.id)).external_event_href).toBeTruthy();
      expect((await row(second.id)).external_sync_error).toBeNull();
    });

    test('a leftover event never blocks its slot, and retention redacts instead of dropping the UID', async () => {
      await connect();
      const req = await book('10:00', 'Kai Secret', 'kai@example.test');
      mockCaldav.state.failDelete412 = true;
      const declined = await bookingService.declineRequest(req.id, adminId, 'No');
      expect(declined.external_event_href).toBeTruthy();
      expect(remoteHas(req.external_event_uid)).toBe(true);

      // The leftover [Hold] is ours: the 10:00 slot is free again.
      calendarSync.invalidateCache();
      const preset = await bookingService.bookableService(serviceId);
      const avail = await bookingService.availableSlots(preset, { from: targetDay, to: targetDay });
      expect(avail.slots.map((s) => s.start)).toContain(`${targetDay}T10:00:00.000Z`);

      // Past retention with the event still there: redacted, row kept.
      const old = new Date(Date.now() - 400 * 86400000).toISOString();
      await db('booking_requests').where({ id: req.id }).update({ updated_at: old });
      await bookingService.expireStaleHolds();
      const kept = await row(req.id);
      expect(kept).toBeTruthy();
      expect(kept.name).toBe('Erased');
      expect(kept.email).toBe(bookingService.ERASED_EMAIL);

      // Housekeeping can remove it now; the next retention pass drops the row.
      mockCaldav.state.failDelete412 = false;
      await bookingService.reconcileCalendarEvents();
      expect(remoteHas(req.external_event_uid)).toBe(false);
      await bookingService.expireStaleHolds();
      expect(await row(req.id)).toBeUndefined();
    });
  });

  // A private-network approval belongs to the host it was given for: moving
  // the connection's URL drops it unless a Super Admin sets it again.
  test('a URL change drops the private-network approval unless a Super Admin renews it', async () => {
    const created = await request(adminApp)
      .post('/api/admin/booking/calendars')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ name: 'LAN Cal', serverUrl: baseUrl, username: 'studio@example.test', password: 'app-secret-pass', allowPrivateNetwork: true });
    expect(created.status).toBe(201);
    const connId = created.body.connection.id;
    const otherHost = baseUrl.replace('127.0.0.1', 'localhost');

    const [row] = await db('admin_users').insert({
      username: 'quotes_mgr_url', email: 'quotes_mgr_url@example.test', password_hash: 'unused', is_active: true,
      created_at: new Date().toISOString(),
    }).returning('id');
    const managerId = typeof row === 'object' ? row.id : row;
    const adminRole = await db('roles').where({ name: 'admin' }).first();
    if (adminRole) await db('admin_users').where({ id: managerId }).update({ role_id: adminRole.id });
    require('../../src/middleware/permissions').clearPermissionCache();

    // A quotes manager moving it to another LAN host loses the approval, so
    // discovery there is refused and nothing is saved.
    const moved = await request(adminApp)
      .put(`/api/admin/booking/calendars/${connId}`)
      .set('Authorization', `Bearer ${mintAdminToken(managerId)}`)
      .send({ serverUrl: otherHost, password: 'app-secret-pass' });
    expect(moved.status).toBeGreaterThanOrEqual(400);
    const unchanged = await db('booking_calendar_connections').where({ id: connId }).first();
    expect(unchanged.server_url).toBe(baseUrl);

    // A Super Admin renewing the approval in the same request may move it.
    const renewed = await request(adminApp)
      .put(`/api/admin/booking/calendars/${connId}`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ serverUrl: otherHost, password: 'app-secret-pass', allowPrivateNetwork: true });
    expect(renewed.status).toBe(200);
    const moved2 = await db('booking_calendar_connections').where({ id: connId }).first();
    expect(moved2.server_url).toBe(otherHost);
  });
});

