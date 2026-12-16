'use strict';

/**
 * End-to-end integration tests for Google Calendar API v3 (OAuth 2.0) real-time
 * two-way calendar sync (#2405, PR 2) against a real local mock Google OAuth +
 * Calendar HTTP server.
 */
const http = require('http');
const request = require('supertest');
const {
  bootCrmDb, seedMinimal, assignAdminRole, mintAdminToken, buildRouteApp,
} = require('./helpers/crmDb');

function createMockGoogleServer() {
  const state = {
    validTokens: new Set(['access-initial-1']),
    refreshToken: 'refresh-initial-1',
    tokenCounter: 1,
    refreshCalls: 0,
    listEventCalls: 0,
    lastFieldsParam: null,
    createCalls: 0,
    patchCalls: 0,
    deleteCalls: 0,
    failApi: false,
    // eventId -> Google Calendar event object
    primaryEvents: new Map(),
    holidayEvents: new Map(),
  };

  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8');
      const url = new URL(req.url, 'http://127.0.0.1');
      const p = url.pathname;

      // OAuth 2.0 token endpoint (authorization_code + refresh_token)
      if (req.method === 'POST' && p === '/token') {
        const params = new URLSearchParams(body);
        const grantType = params.get('grant_type');
        if (params.get('client_id') !== 'google-client-123' || params.get('client_secret') !== 'google-mock-val') {
          res.writeHead(401, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: 'invalid_client' }));
          return;
        }
        if (grantType === 'authorization_code' && params.get('code') === 'auth-code-ok') {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({
            access_token: 'access-initial-1',
            refresh_token: state.refreshToken,
            expires_in: 3600,
            token_type: 'Bearer',
          }));
          return;
        }
        if (grantType === 'refresh_token' && params.get('refresh_token') === state.refreshToken) {
          state.refreshCalls += 1;
          state.tokenCounter += 1;
          const nextAccess = `access-refreshed-${state.tokenCounter}`;
          state.validTokens.add(nextAccess);
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({
            access_token: nextAccess,
            expires_in: 3600,
            token_type: 'Bearer',
          }));
          return;
        }
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'invalid_grant' }));
        return;
      }

      // Bearer check for API endpoints
      const auth = String(req.headers.authorization || '');
      const token = auth.startsWith('Bearer ') ? auth.slice(7) : '';
      if (!state.validTokens.has(token)) {
        res.writeHead(401, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { code: 401, message: 'Invalid Credentials' } }));
        return;
      }

      // Userinfo endpoint
      if (req.method === 'GET' && p === '/userinfo') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ email: 'studio@gmail.test' }));
        return;
      }

      // Calendar list discovery
      if (req.method === 'GET' && p === '/calendar/v3/users/me/calendarList') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
          items: [
            {
              id: 'primary',
              summary: 'Studio Main Calendar',
              backgroundColor: '#1A73E8',
              accessRole: 'owner',
              etag: '"cal-etag-1"',
            },
            {
              id: 'holidays@group.v.calendar.google.com',
              summary: 'Public Holidays',
              backgroundColor: '#0B8043',
              accessRole: 'reader',
              etag: '"cal-etag-2"',
            },
          ],
        }));
        return;
      }

      // Events list / create / patch / delete
      const listMatch = /^\/calendar\/v3\/calendars\/([^/]+)\/events$/.exec(p);
      if (listMatch) {
        const calId = decodeURIComponent(listMatch[1]);
        if (req.method === 'GET') {
          state.listEventCalls += 1;
          state.lastFieldsParam = url.searchParams.get('fields');
          if (state.failApi) {
            res.writeHead(503, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ error: { code: 503, message: 'Backend Error' } }));
            return;
          }
          const map = calId === 'primary' ? state.primaryEvents : state.holidayEvents;
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ items: [...map.values()] }));
          return;
        }
        if (req.method === 'POST' && calId === 'primary') {
          state.createCalls += 1;
          const payload = JSON.parse(body);
          const id = `gcal-evt-${state.createCalls}`;
          const created = {
            id,
            iCalUID: `${id}@google.com`,
            etag: `"evt-etag-${state.createCalls}"`,
            ...payload,
          };
          state.primaryEvents.set(id, created);
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify(created));
          return;
        }
      }

      const itemMatch = /^\/calendar\/v3\/calendars\/([^/]+)\/events\/([^/]+)$/.exec(p);
      if (itemMatch) {
        const calId = decodeURIComponent(itemMatch[1]);
        const evtId = decodeURIComponent(itemMatch[2]);
        if (calId === 'primary' && req.method === 'PATCH') {
          state.patchCalls += 1;
          const prev = state.primaryEvents.get(evtId);
          if (!prev) {
            res.writeHead(404);
            res.end();
            return;
          }
          const patch = JSON.parse(body);
          const updated = { ...prev, ...patch, etag: `"evt-etag-patch-${state.patchCalls}"` };
          state.primaryEvents.set(evtId, updated);
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify(updated));
          return;
        }
        if (calId === 'primary' && req.method === 'DELETE') {
          state.deleteCalls += 1;
          state.primaryEvents.delete(evtId);
          res.writeHead(204);
          res.end();
          return;
        }
      }

      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'not found', path: p }));
    });
  });

  return { server, state };
}

describe('Two-way real-time Google Calendar OAuth sync (#2405, PR 2)', () => {
  let db;
  let cleanup;
  let adminId;
  let adminToken;
  let app;
  let presetId;
  let mock;
  let googleBaseUrl;
  let calendarSync;
  const savedEnv = {};

  const targetDateStr = () => {
    const d = new Date(Date.now() + 7 * 86400000);
    while (d.getUTCDay() === 0 || d.getUTCDay() === 6) d.setUTCDate(d.getUTCDate() + 1);
    return d.toISOString().slice(0, 10);
  };

  beforeAll(async () => {
    mock = createMockGoogleServer();
    await new Promise((resolve) => mock.server.listen(0, '127.0.0.1', resolve));
    const { port } = mock.server.address();
    googleBaseUrl = `http://127.0.0.1:${port}`;

    for (const k of [
      'GOOGLE_CALENDAR_AUTH_URL',
      'GOOGLE_CALENDAR_TOKEN_URL',
      'GOOGLE_CALENDAR_API_BASE',
      'GOOGLE_CALENDAR_USERINFO_URL',
      'GOOGLE_CALENDAR_CLIENT_ID',
      'GOOGLE_CALENDAR_CLIENT_SECRET',
    ]) {
      savedEnv[k] = process.env[k];
    }
    delete process.env.GOOGLE_CALENDAR_CLIENT_ID;
    delete process.env.GOOGLE_CALENDAR_CLIENT_SECRET;
    process.env.GOOGLE_CALENDAR_AUTH_URL = `${googleBaseUrl}/o/oauth2/v2/auth`;
    process.env.GOOGLE_CALENDAR_TOKEN_URL = `${googleBaseUrl}/token`;
    process.env.GOOGLE_CALENDAR_API_BASE = `${googleBaseUrl}/calendar/v3`;
    process.env.GOOGLE_CALENDAR_USERINFO_URL = `${googleBaseUrl}/userinfo`;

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
      name: 'Studio Portrait',
      description: '1 hour shoot',
      unit_price_minor: 15000,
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

  let connectionId;

  it('saves encrypted Google OAuth app credentials and never leaks the secret', async () => {
    const before = await request(app)
      .get('/api/admin/booking/calendars/oauth/config')
      .set('Authorization', `Bearer ${adminToken}`)
      .expect(200);
    expect(before.body.providers.google.configured).toBe(false);
    expect(before.body.providers.google.redirectUri).toContain('/api/admin/booking/calendars/oauth/google/callback');

    const saved = await request(app)
      .put('/api/admin/booking/calendars/oauth/google/config')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        clientId: 'google-client-123',
        clientSecret: 'google-mock-val',
      })
      .expect(200);
    expect(saved.body.providers.google.configured).toBe(true);
    expect(saved.body.providers.google.clientId).toBe('google-client-123');
    expect(JSON.stringify(saved.body)).not.toContain('google-mock-val');

    const rawSecretRow = await db('app_settings')
      .where({ setting_key: 'booking_calendar_google_client_secret' })
      .first();
    expect(rawSecretRow.setting_value).not.toContain('google-mock-val');
  });

  it('completes OAuth start + signed browser callback, discovers calendars, and rejects state replay', async () => {
    const startRes = await request(app)
      .post('/api/admin/booking/calendars/oauth/google/start')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ name: 'Studio Google', failClosed: true, writeBackMode: 'pending' })
      .expect(200);

    const authUrl = new URL(startRes.body.authUrl);
    expect(authUrl.searchParams.get('client_id')).toBe('google-client-123');
    expect(authUrl.searchParams.get('access_type')).toBe('offline');
    expect(authUrl.searchParams.get('prompt')).toBe('consent');
    const stateParam = authUrl.searchParams.get('state');
    expect(stateParam).toBeTruthy();

    // Tampered state is rejected without auth header
    const tamperedRes = await request(app)
      .get('/api/admin/booking/calendars/oauth/google/callback')
      .query({ code: 'auth-code-ok', state: `${stateParam}tampered` })
      .expect(302);
    expect(tamperedRes.headers.location).toContain('oauthError=');

    // Valid browser callback (no Authorization header) succeeds and redirects back to Calendars tab
    const okRes = await request(app)
      .get('/api/admin/booking/calendars/oauth/google/callback')
      .query({ code: 'auth-code-ok', state: stateParam })
      .expect(302);
    expect(okRes.headers.location).toContain('tab=calendars');
    expect(okRes.headers.location).toContain('oauth=connected');

    // Replaying the exact same state is rejected (single-use nonce)
    const replayRes = await request(app)
      .get('/api/admin/booking/calendars/oauth/google/callback')
      .query({ code: 'auth-code-ok', state: stateParam })
      .expect(302);
    expect(replayRes.headers.location).toContain('oauthError=');

    // Verify stored connection and discovered calendars
    const listRes = await request(app)
      .get('/api/admin/booking/calendars')
      .set('Authorization', `Bearer ${adminToken}`)
      .expect(200);
    expect(listRes.body.connections).toHaveLength(1);
    const conn = listRes.body.connections[0];
    connectionId = conn.id;
    expect(conn.provider).toBe('google');
    expect(conn.name).toBe('Studio Google');
    expect(conn.username).toBe('studio@gmail.test');
    expect(conn.calendars).toHaveLength(2);
    const primary = conn.calendars.find((c) => c.externalId === 'primary');
    const holidays = conn.calendars.find((c) => c.externalId === 'holidays@group.v.calendar.google.com');
    expect(primary.readOnly).toBe(false);
    expect(primary.writeTarget).toBe(true);
    expect(holidays.readOnly).toBe(true);
    expect(holidays.writeTarget).toBe(false);
  });

  it('blocks real-time Google conflicts, ignores free/cancelled events, and uses narrow field mask', async () => {
    const day = targetDateStr();
    mock.state.primaryEvents.set('busy-10', {
      id: 'busy-10',
      iCalUID: 'busy-10@google.com',
      status: 'confirmed',
      transparency: 'opaque',
      start: { dateTime: `${day}T10:00:00Z` },
      end: { dateTime: `${day}T11:00:00Z` },
    });
    mock.state.primaryEvents.set('free-11', {
      id: 'free-11',
      iCalUID: 'free-11@google.com',
      status: 'confirmed',
      transparency: 'transparent',
      start: { dateTime: `${day}T11:00:00Z` },
      end: { dateTime: `${day}T12:00:00Z` },
    });
    mock.state.primaryEvents.set('cancelled-12', {
      id: 'cancelled-12',
      iCalUID: 'cancelled-12@google.com',
      status: 'cancelled',
      transparency: 'opaque',
      start: { dateTime: `${day}T12:00:00Z` },
      end: { dateTime: `${day}T13:00:00Z` },
    });

    calendarSync.invalidateCache();
    const slotsRes = await request(app)
      .get('/api/public/booking/slots')
      .query({ serviceId: presetId, from: day, to: day })
      .expect(200);

    const starts = slotsRes.body.slots.map((s) => s.start);
    expect(starts).not.toContain(`${day}T10:00:00.000Z`);
    expect(starts).toContain(`${day}T11:00:00.000Z`);
    expect(starts).toContain(`${day}T12:00:00.000Z`);
    expect(mock.state.lastFieldsParam).toBe('items(id,iCalUID,status,transparency,start,end)');
  });

  it('catches sudden conflicts on submit, writes tentative/confirmed events with loop prevention, and deletes on decline', async () => {
    const crypto = require('crypto');
    const day = targetDateStr();
    const issuedAt = Date.now() - 5000;
    const formToken = `${issuedAt}.${crypto.createHmac('sha256', `booking-form:${process.env.JWT_SECRET}`).update(String(issuedAt)).digest('hex')}`;

    // Warm cache, then inject a last-second 13:00 conflict in Google Calendar
    await request(app)
      .get('/api/public/booking/slots')
      .query({ serviceId: presetId, from: day, to: day })
      .expect(200);
    mock.state.primaryEvents.set('sudden-13', {
      id: 'sudden-13',
      iCalUID: 'sudden-13@google.com',
      status: 'confirmed',
      transparency: 'opaque',
      start: { dateTime: `${day}T13:00:00Z` },
      end: { dateTime: `${day}T14:00:00Z` },
    });

    const clashRes = await request(app)
      .post('/api/public/booking/requests')
      .send({
        serviceId: presetId,
        start: `${day}T13:00:00.000Z`,
        name: 'Alice Client',
        email: 'alice@example.test',
        formToken,
      })
      .expect(409);
    expect(clashRes.body.code).toBe('CONFLICT');

    // Book open 14:00 slot -> writes tentative [Hold] event to Google Calendar
    const bookRes = await request(app)
      .post('/api/public/booking/requests')
      .send({
        serviceId: presetId,
        start: `${day}T14:00:00.000Z`,
        name: 'Bob Client',
        email: 'bob@example.test',
        formToken,
      })
      .expect(201);
    const reqRow = await db('booking_requests').where({ reference: bookRes.body.reference }).first();
    expect(reqRow.external_event_href).toBe('gcal-evt-1');
    expect(reqRow.external_event_uid).toBe('gcal-evt-1@google.com');
    expect(mock.state.primaryEvents.get('gcal-evt-1').status).toBe('tentative');
    expect(mock.state.primaryEvents.get('gcal-evt-1').summary).toContain('[Hold]');

    // Accept request -> self-event loop prevention ignores gcal-evt-1@google.com and PATCHes to confirmed
    await request(app)
      .post(`/api/admin/booking/requests/${reqRow.id}/accept`)
      .set('Authorization', `Bearer ${adminToken}`)
      .expect(200);
    expect(mock.state.patchCalls).toBe(1);
    expect(mock.state.primaryEvents.get('gcal-evt-1').status).toBe('confirmed');
    expect(mock.state.primaryEvents.get('gcal-evt-1').summary).not.toContain('[Hold]');

    // Book 15:00 slot and decline -> deletes remote Google Calendar event
    const book2 = await request(app)
      .post('/api/public/booking/requests')
      .send({
        serviceId: presetId,
        start: `${day}T15:00:00.000Z`,
        name: 'Clara Client',
        email: 'clara@example.test',
        formToken,
      })
      .expect(201);
    const req2 = await db('booking_requests').where({ reference: book2.body.reference }).first();
    expect(mock.state.primaryEvents.has(req2.external_event_href)).toBe(true);

    await request(app)
      .post(`/api/admin/booking/requests/${req2.id}/decline`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ reason: 'Schedule changed' })
      .expect(200);
    expect(mock.state.deleteCalls).toBe(1);
    expect(mock.state.primaryEvents.has(req2.external_event_href)).toBe(false);
  });

  it('refreshes expired OAuth access tokens automatically and fails closed on API outage', async () => {
    const { createSecretBox } = require('../../src/utils/secretBox');
    const box = createSecretBox({
      envKey: 'CALENDAR_SYNC_SECRET_KEY',
      salt: 'picpeak-calendar-sync-v1',
      label: 'calendarSync',
      memoize: true,
    });
    // Expire the stored access token and invalidate the old token on the mock server
    mock.state.validTokens.delete('access-initial-1');
    await db('booking_calendar_connections').where({ id: connectionId }).update({
      credentials_encrypted: box.encryptSecret(JSON.stringify({
        accessToken: 'access-initial-1',
        refreshToken: 'refresh-initial-1',
        expiresAt: Date.now() - 5000,
      })),
    });

    const refreshRes = await request(app)
      .post(`/api/admin/booking/calendars/${connectionId}/refresh`)
      .set('Authorization', `Bearer ${adminToken}`)
      .expect(200);
    expect(mock.state.refreshCalls).toBe(1);
    expect(refreshRes.body.connection.lastError).toBeNull();

    // Verify rotated token was persisted
    const storedRow = await db('booking_calendar_connections').where({ id: connectionId }).first();
    const decrypted = JSON.parse(box.decryptSecret(storedRow.credentials_encrypted));
    expect(decrypted.accessToken).toBe('access-refreshed-2');

    // Outage + failClosed blocks all slots for the day
    const day = targetDateStr();
    mock.state.failApi = true;
    calendarSync.invalidateCache();
    const outageSlots = await request(app)
      .get('/api/public/booking/slots')
      .query({ serviceId: presetId, from: day, to: day })
      .expect(200);
    expect(outageSlots.body.slots).toEqual([]);
    mock.state.failApi = false;
  });
});
