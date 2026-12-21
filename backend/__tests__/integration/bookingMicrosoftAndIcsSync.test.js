'use strict';

/**
 * End-to-end integration tests for Microsoft 365 / Outlook (Microsoft Graph
 * API v1.0 OAuth 2.0) real-time two-way sync and read-only iCalendar (.ics)
 * URL feeds (#2405, PR 3) against real local mock HTTP servers.
 */
const http = require('http');
const crypto = require('crypto');
const request = require('supertest');
const {
  bootCrmDb, seedMinimal, assignAdminRole, mintAdminToken, buildRouteApp,
} = require('./helpers/crmDb');

function createMockMicrosoftAndIcsServer() {
  const state = {
    validTokens: new Set(['ms-access-1']),
    refreshToken: 'ms-refresh-1',
    tokenCounter: 1,
    refreshCalls: 0,
    lastPreferHeader: null,
    lastSelectParam: null,
    createCalls: 0,
    patchCalls: 0,
    deleteCalls: 0,
    failGraph: false,
    mainEvents: new Map(),
    icsBody: '',
  };

  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8');
      const url = new URL(req.url, 'http://127.0.0.1');
      const p = url.pathname;

      // Read-only .ics feed endpoint (no auth header); any tokenized feed path
      // is served so URL-change tests can point at a second address.
      if (req.method === 'GET' && /^\/feeds\/[^/]+\/studio\.ics$/.test(p)) {
        res.writeHead(200, { 'content-type': 'text/calendar; charset=utf-8', etag: '"ics-etag-1"' });
        res.end(state.icsBody);
        return;
      }

      // Microsoft Identity Platform v2.0 token endpoint
      const tokenMatch = /^\/([^/]+)\/oauth2\/v2\.0\/token$/.exec(p);
      if (req.method === 'POST' && tokenMatch) {
        const tenant = decodeURIComponent(tokenMatch[1]);
        const params = new URLSearchParams(body);
        if (tenant !== 'contoso.onmicrosoft.com' || params.get('client_id') !== 'ms-client-id' || params.get('client_secret') !== 'ms-mock-val') {
          res.writeHead(401, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: 'invalid_client' }));
          return;
        }
        const grantType = params.get('grant_type');
        if (grantType === 'authorization_code' && params.get('code') === 'ms-code-ok') {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({
            access_token: 'ms-access-1',
            refresh_token: state.refreshToken,
            expires_in: 3600,
            token_type: 'Bearer',
          }));
          return;
        }
        if (grantType === 'refresh_token' && params.get('refresh_token') === state.refreshToken) {
          state.refreshCalls += 1;
          state.tokenCounter += 1;
          const nextAccess = `ms-access-${state.tokenCounter}`;
          state.validTokens.add(nextAccess);
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({
            access_token: nextAccess,
            refresh_token: state.refreshToken,
            expires_in: 3600,
            token_type: 'Bearer',
          }));
          return;
        }
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'invalid_grant' }));
        return;
      }

      // Bearer check for Graph v1.0 endpoints
      const auth = String(req.headers.authorization || '');
      const token = auth.startsWith('Bearer ') ? auth.slice(7) : '';
      if (!state.validTokens.has(token)) {
        res.writeHead(401, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { code: 'InvalidAuthenticationToken' } }));
        return;
      }

      if (req.method === 'GET' && p === '/v1.0/me') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ mail: 'studio@contoso.test', userPrincipalName: 'studio@contoso.test' }));
        return;
      }

      if (req.method === 'GET' && p === '/v1.0/me/calendars') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
          value: [
            { id: 'ms-cal-main', name: 'Outlook Studio', hexColor: '#0078D4', canEdit: true, isDefaultCalendar: true },
            { id: 'ms-cal-team', name: 'Company Holidays', hexColor: '#107C10', canEdit: false, isDefaultCalendar: false },
          ],
        }));
        return;
      }

      const viewMatch = /^\/v1\.0\/me\/calendars\/([^/]+)\/calendarView$/.exec(p);
      if (req.method === 'GET' && viewMatch) {
        const calId = decodeURIComponent(viewMatch[1]);
        state.lastPreferHeader = req.headers.prefer || null;
        state.lastSelectParam = url.searchParams.get('$select');
        if (state.failGraph) {
          res.writeHead(503, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: { code: 'ServiceUnavailable' } }));
          return;
        }
        const items = calId === 'ms-cal-main' ? [...state.mainEvents.values()] : [];
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ value: items }));
        return;
      }

      const createMatch = /^\/v1\.0\/me\/calendars\/([^/]+)\/events$/.exec(p);
      if (req.method === 'POST' && createMatch && decodeURIComponent(createMatch[1]) === 'ms-cal-main') {
        state.createCalls += 1;
        const payload = JSON.parse(body);
        const id = `ms-evt-${state.createCalls}`;
        const created = {
          id,
          iCalUId: `${id}@outlook.com`,
          '@odata.etag': `"ms-etag-${state.createCalls}"`,
          isCancelled: false,
          ...payload,
        };
        state.mainEvents.set(id, created);
        res.writeHead(201, { 'content-type': 'application/json' });
        res.end(JSON.stringify(created));
        return;
      }

      const itemMatch = /^\/v1\.0\/me\/calendars\/([^/]+)\/events\/([^/]+)$/.exec(p);
      if (itemMatch && decodeURIComponent(itemMatch[1]) === 'ms-cal-main') {
        const evtId = decodeURIComponent(itemMatch[2]);
        if (req.method === 'PATCH') {
          state.patchCalls += 1;
          const prev = state.mainEvents.get(evtId);
          if (!prev) { res.writeHead(404); res.end(); return; }
          const updated = { ...prev, ...JSON.parse(body), '@odata.etag': `"ms-etag-patch-${state.patchCalls}"` };
          state.mainEvents.set(evtId, updated);
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify(updated));
          return;
        }
        if (req.method === 'DELETE') {
          state.deleteCalls += 1;
          state.mainEvents.delete(evtId);
          res.writeHead(204);
          res.end();
          return;
        }
      }

      res.writeHead(404);
      res.end('Not found');
    });
  });

  return { server, state };
}

describe('Microsoft 365 OAuth two-way sync and read-only iCal URL feeds (#2405, PR 3)', () => {
  let db;
  let cleanup;
  let adminId;
  let adminToken;
  let app;
  let presetId;
  let mock;
  let mockBaseUrl;
  let calendarSync;
  const savedEnv = {};

  const targetDateStr = () => {
    const d = new Date(Date.now() + 8 * 86400000);
    while (d.getUTCDay() === 0 || d.getUTCDay() === 6) d.setUTCDate(d.getUTCDate() + 1);
    return d.toISOString().slice(0, 10);
  };

  const agedFormToken = () => {
    const issuedAt = Date.now() - 5000;
    const mac = crypto.createHmac('sha256', `booking-form:${process.env.JWT_SECRET}`).update(String(issuedAt)).digest('hex');
    return `${issuedAt}.${mac}`;
  };

  beforeAll(async () => {
    mock = createMockMicrosoftAndIcsServer();
    await new Promise((resolve) => mock.server.listen(0, '127.0.0.1', resolve));
    const { port } = mock.server.address();
    mockBaseUrl = `http://127.0.0.1:${port}`;

    for (const k of [
      'MICROSOFT_CALENDAR_AUTH_BASE',
      'MICROSOFT_CALENDAR_GRAPH_BASE',
      'MICROSOFT_CALENDAR_CLIENT_ID',
      'MICROSOFT_CALENDAR_CLIENT_SECRET',
      'MICROSOFT_CALENDAR_TENANT_ID',
    ]) {
      savedEnv[k] = process.env[k];
    }
    delete process.env.MICROSOFT_CALENDAR_CLIENT_ID;
    delete process.env.MICROSOFT_CALENDAR_CLIENT_SECRET;
    delete process.env.MICROSOFT_CALENDAR_TENANT_ID;
    process.env.MICROSOFT_CALENDAR_AUTH_BASE = mockBaseUrl;
    process.env.MICROSOFT_CALENDAR_GRAPH_BASE = `${mockBaseUrl}/v1.0`;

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

    const [insertedPreset] = await db('quote_line_item_presets').insert({
      name: 'Studio Shoot',
      description: '1 hour session',
      unit_price_minor: 18000,
      currency: 'EUR',
      bookable: true,
      booking_duration_minutes: 60,
      created_at: new Date(),
      updated_at: new Date(),
    }).returning('id');
    presetId = typeof insertedPreset === 'object' ? insertedPreset.id : insertedPreset;

    calendarSync = require('../../src/services/calendarSync');
    const express = require('express');
    const combined = express.Router();
    combined.use('/admin/booking', require('../../src/routes/adminBooking'));
    combined.use('/public/booking', require('../../src/routes/publicBooking'));
    app = buildRouteApp('/api', combined);
  }, 120000);

  afterAll(async () => {
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    await new Promise((resolve) => mock.server.close(resolve));
    if (cleanup) await cleanup();
  });

  let msConnId;

  it('configures Microsoft 365 OAuth with tenantId, completes callback, and discovers calendars', async () => {
    const saveRes = await request(app)
      .put('/api/admin/booking/calendars/oauth/microsoft/config')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        clientId: 'ms-client-id',
        clientSecret: 'ms-mock-val',
        tenantId: 'contoso.onmicrosoft.com',
      })
      .expect(200);
    expect(saveRes.body.providers.microsoft.configured).toBe(true);
    expect(saveRes.body.providers.microsoft.tenantId).toBe('contoso.onmicrosoft.com');
    expect(JSON.stringify(saveRes.body)).not.toContain('ms-mock-val');

    const startRes = await request(app)
      .post('/api/admin/booking/calendars/oauth/microsoft/start')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ name: 'Studio Outlook', failClosed: true, writeBackMode: 'pending' })
      .expect(200);
    const authUrl = new URL(startRes.body.authUrl);
    expect(authUrl.pathname).toBe('/contoso.onmicrosoft.com/oauth2/v2.0/authorize');
    expect(authUrl.searchParams.get('code_challenge_method')).toBe('S256');
    expect(authUrl.searchParams.get('code_challenge')).toBeTruthy();
    const stateParam = authUrl.searchParams.get('state');
    const bindCookie = (startRes.headers['set-cookie'] || []).find((c) => c.startsWith('picpeak_cal_oauth_bind='));
    expect(bindCookie).toBeTruthy();

    const cbRes = await request(app)
      .get('/api/admin/booking/calendars/oauth/microsoft/callback')
      .set('Cookie', bindCookie.split(';')[0])
      .query({ code: 'ms-code-ok', state: stateParam })
      .expect(302);
    expect(cbRes.headers.location).toContain('oauth=connected');

    const listRes = await request(app)
      .get('/api/admin/booking/calendars')
      .set('Authorization', `Bearer ${adminToken}`)
      .expect(200);
    const msConn = listRes.body.connections.find((c) => c.provider === 'microsoft');
    expect(msConn).toBeTruthy();
    msConnId = msConn.id;
    expect(msConn.username).toBe('studio@contoso.test');
    expect(msConn.calendars).toHaveLength(2);
    expect(msConn.calendars.find((c) => c.externalId === 'ms-cal-main').writeTarget).toBe(true);
    expect(msConn.calendars.find((c) => c.externalId === 'ms-cal-team').readOnly).toBe(true);
  });

  it('enforces real-time Microsoft Graph conflicts, two-way write-back, loop prevention, and token refresh', async () => {
    const day = targetDateStr();
    mock.state.mainEvents.set('ms-busy-10', {
      id: 'ms-busy-10',
      iCalUId: 'ms-busy-10@outlook.com',
      isCancelled: false,
      showAs: 'busy',
      start: { dateTime: `${day}T10:00:00.0000000`, timeZone: 'UTC' },
      end: { dateTime: `${day}T11:00:00.0000000`, timeZone: 'UTC' },
    });
    mock.state.mainEvents.set('ms-free-11', {
      id: 'ms-free-11',
      iCalUId: 'ms-free-11@outlook.com',
      isCancelled: false,
      showAs: 'free',
      start: { dateTime: `${day}T11:00:00.0000000`, timeZone: 'UTC' },
      end: { dateTime: `${day}T12:00:00.0000000`, timeZone: 'UTC' },
    });

    calendarSync.invalidateCache();
    const slotsRes = await request(app)
      .get('/api/public/booking/slots')
      .query({ serviceId: presetId, from: day, to: day })
      .expect(200);
    const starts = slotsRes.body.slots.map((s) => s.start);
    expect(starts).not.toContain(`${day}T10:00:00.000Z`);
    expect(starts).toContain(`${day}T11:00:00.000Z`);
    expect(mock.state.lastPreferHeader).toBe('outlook.timezone="UTC"');
    expect(mock.state.lastSelectParam).toBe('id,iCalUId,isCancelled,isAllDay,showAs,start,end');

    // Submit booking at 12:00 -> creates tentative Outlook event
    const bookRes = await request(app)
      .post('/api/public/booking/requests')
      .send({
        serviceId: presetId,
        start: `${day}T12:00:00.000Z`,
        name: 'Devon Client',
        email: 'devon@example.test',
        formToken: agedFormToken(),
      })
      .expect(201);
    const reqRow = await db('booking_requests').where({ reference: bookRes.body.reference }).first();
    expect(reqRow.external_event_href).toBe('ms-evt-1');
    expect(mock.state.mainEvents.get('ms-evt-1').showAs).toBe('tentative');

    // Accept -> self-event loop prevention strips ms-evt-1@outlook.com and PATCHes to busy
    await request(app)
      .post(`/api/admin/booking/requests/${reqRow.id}/accept`)
      .set('Authorization', `Bearer ${adminToken}`)
      .expect(200);
    expect(mock.state.patchCalls).toBe(1);
    expect(mock.state.mainEvents.get('ms-evt-1').showAs).toBe('busy');

    // Submit 13:00 and decline -> DELETEs event from Outlook
    const book2 = await request(app)
      .post('/api/public/booking/requests')
      .send({
        serviceId: presetId,
        start: `${day}T13:00:00.000Z`,
        name: 'Erin Client',
        email: 'erin@example.test',
        formToken: agedFormToken(),
      })
      .expect(201);
    const req2 = await db('booking_requests').where({ reference: book2.body.reference }).first();
    await request(app)
      .post(`/api/admin/booking/requests/${req2.id}/decline`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ reason: 'Unavailable' })
      .expect(200);
    expect(mock.state.deleteCalls).toBe(1);
    expect(mock.state.mainEvents.has(req2.external_event_href)).toBe(false);

    // Expire token and verify auto-refresh persists new access token
    const { createSecretBox } = require('../../src/utils/secretBox');
    const box = createSecretBox({
      envKey: 'CALENDAR_SYNC_SECRET_KEY',
      salt: 'picpeak-calendar-sync-v1',
      label: 'calendarSync',
      memoize: true,
    });
    mock.state.validTokens.delete('ms-access-1');
    await db('booking_calendar_connections').where({ id: msConnId }).update({
      credentials_encrypted: box.encryptSecret(JSON.stringify({
        accessToken: 'ms-access-1',
        refreshToken: 'ms-refresh-1',
        expiresAt: Date.now() - 5000,
      })),
    });

    await request(app)
      .post(`/api/admin/booking/calendars/${msConnId}/refresh`)
      .set('Authorization', `Bearer ${adminToken}`)
      .expect(200);
    expect(mock.state.refreshCalls).toBe(1);
  });

  it('connects a read-only .ics URL feed with SSRF guard, token masking, and real-time conflict blocking', async () => {
    const day = targetDateStr();
    const ymd = day.replace(/-/g, '');
    mock.state.icsBody = [
      'BEGIN:VCALENDAR',
      'VERSION:2.0',
      'X-WR-CALNAME:Proton Personal',
      'BEGIN:VEVENT',
      'UID:proton-busy-15@proton.me',
      `DTSTART:${ymd}T150000Z`,
      `DTEND:${ymd}T160000Z`,
      'SUMMARY:Private appointment',
      'TRANSP:OPAQUE',
      'STATUS:CONFIRMED',
      'END:VEVENT',
      'BEGIN:VEVENT',
      'UID:proton-free-16@proton.me',
      `DTSTART:${ymd}T160000Z`,
      `DTEND:${ymd}T170000Z`,
      'SUMMARY:Reminder',
      'TRANSP:TRANSPARENT',
      'END:VEVENT',
      'END:VCALENDAR',
    ].join('\r\n');

    const feedUrl = `${mockBaseUrl}/feeds/secret-token-abcdef123456/studio.ics`;

    // Blocked by SSRF protection when allowPrivateNetwork is false
    await request(app)
      .post('/api/admin/booking/calendars')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        provider: 'ics',
        name: 'Proton Feed',
        serverUrl: feedUrl,
        allowPrivateNetwork: false,
      })
      .expect(400);

    // Succeeds when allowPrivateNetwork is true; masks secret path token and forces readOnly/off
    const createRes = await request(app)
      .post('/api/admin/booking/calendars')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        provider: 'ics',
        name: 'Proton Feed',
        serverUrl: feedUrl,
        allowPrivateNetwork: true,
        failClosed: true,
      })
      .expect(201);
    const icsConn = createRes.body.connection;
    expect(icsConn.provider).toBe('ics');
    expect(icsConn.writeBackMode).toBe('off');
    expect(icsConn.serverUrl).not.toContain('secret-token-abcdef123456');
    expect(icsConn.calendars).toHaveLength(1);
    expect(icsConn.calendars[0].displayName).toBe('Proton Personal');
    expect(icsConn.calendars[0].readOnly).toBe(true);
    expect(icsConn.calendars[0].writeTarget).toBe(false);

    // Verify 15:00 from the .ics feed is blocked while 16:00 (TRANSPARENT) stays open
    calendarSync.invalidateCache();
    const slotsRes = await request(app)
      .get('/api/public/booking/slots')
      .query({ serviceId: presetId, from: day, to: day })
      .expect(200);
    const starts = slotsRes.body.slots.map((s) => s.start);
    expect(starts).not.toContain(`${day}T15:00:00.000Z`);
    expect(starts).toContain(`${day}T16:00:00.000Z`);
  });

  it('rejects masked feed URLs and resets private-network approval on URL change', async () => {
    const day = targetDateStr();
    const ymd = day.replace(/-/g, '');
    mock.state.icsBody = [
      'BEGIN:VCALENDAR',
      'VERSION:2.0',
      'X-WR-CALNAME:Proton Personal',
      'BEGIN:VEVENT', 'UID:x@t', `DTSTART:${ymd}T100000Z`, `DTEND:${ymd}T110000Z`, 'END:VEVENT',
      'END:VCALENDAR',
    ].join('\r\n');

    const createRes = await request(app)
      .post('/api/admin/booking/calendars')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        provider: 'ics',
        name: 'LAN Feed',
        serverUrl: `${mockBaseUrl}/feeds/secret-token-abcdef123456/studio.ics`,
        allowPrivateNetwork: true,
      })
      .expect(201);
    const icsConn = createRes.body.connection;
    expect(icsConn.allowPrivateNetwork).toBe(true);
    const maskedUrl = icsConn.serverUrl;
    expect(maskedUrl).not.toContain('secret-token-abcdef123456');

    const maskedRes = await request(app)
      .put(`/api/admin/booking/calendars/${icsConn.id}`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ serverUrl: maskedUrl })
      .expect(400);
    expect(maskedRes.body.code).toBe('ICS_MASKED_URL');

    const prevPrivateOrigins = process.env.INTEGRATION_PRIVATE_ORIGINS;
    process.env.INTEGRATION_PRIVATE_ORIGINS = mockBaseUrl;
    let updateRes;
    try {
      updateRes = await request(app)
        .put(`/api/admin/booking/calendars/${icsConn.id}`)
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ serverUrl: `${mockBaseUrl}/feeds/second-feed-token-987654/studio.ics` })
        .expect(200);
    } finally {
      if (prevPrivateOrigins === undefined) delete process.env.INTEGRATION_PRIVATE_ORIGINS;
      else process.env.INTEGRATION_PRIVATE_ORIGINS = prevPrivateOrigins;
    }
    expect(updateRes.body.connection.allowPrivateNetwork).toBe(false);
    await request(app)
      .delete(`/api/admin/booking/calendars/${icsConn.id}`)
      .set('Authorization', `Bearer ${adminToken}`)
      .expect(200);
  });

  it('invalidates negatively cached ICS errors when allowPrivateNetwork is re-enabled', async () => {
    const day = targetDateStr();
    const ymd = day.replace(/-/g, '');
    mock.state.icsBody = [
      'BEGIN:VCALENDAR',
      'VERSION:2.0',
      'X-WR-CALNAME:Toggle LAN',
      'BEGIN:VEVENT', 'UID:t@t', `DTSTART:${ymd}T140000Z`, `DTEND:${ymd}T150000Z`, 'END:VEVENT',
      'END:VCALENDAR',
    ].join('\r\n');

    const createRes = await request(app)
      .post('/api/admin/booking/calendars')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        provider: 'ics',
        name: 'Toggle LAN',
        serverUrl: `${mockBaseUrl}/feeds/toggle-token-abcdef123456/studio.ics`,
        allowPrivateNetwork: true,
        failClosed: true,
      })
      .expect(201);
    const icsConn = createRes.body.connection;

    // Simulate private-network approval being off -> next slot check caches ICS_HTTPS_REQUIRED
    await db('booking_calendar_connections').where({ id: icsConn.id }).update({ allow_private_network: false });
    calendarSync.invalidateCache();

    const blockedRes = await request(app)
      .get('/api/public/booking/slots')
      .query({ serviceId: presetId, from: day, to: day })
      .expect(200);
    expect(blockedRes.body.slots).toEqual([]);

    // Re-enabling allowPrivateNetwork must invalidate the negative cache immediately
    await request(app)
      .put(`/api/admin/booking/calendars/${icsConn.id}`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ allowPrivateNetwork: true })
      .expect(200);

    const openRes = await request(app)
      .get('/api/public/booking/slots')
      .query({ serviceId: presetId, from: day, to: day })
      .expect(200);
    const starts = openRes.body.slots.map((slot) => slot.start);
    expect(starts).not.toContain(`${day}T14:00:00.000Z`);
    expect(starts).toContain(`${day}T15:00:00.000Z`);
  });
});
