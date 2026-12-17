'use strict';

/**
 * End-to-end integration tests for Google Calendar API v3 (OAuth 2.0) real-time
 * two-way calendar sync (#2405, PR 2) against a real local mock Google OAuth +
 * Calendar HTTP server.
 */
const http = require('http');
const crypto = require('crypto');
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
    revokeCalls: 0,
    lastCodeVerifier: null,
    listEventCalls: 0,
    lastFieldsParam: null,
    lastOrderByParam: null,
    createCalls: 0,
    patchCalls: 0,
    deleteCalls: 0,
    lastPatchIfMatch: null,
    lastDeleteIfMatch: null,
    failApi: false,
    failPatch412: false,
    failDelete412: false,
    simulatePost409Once: false,
    paginatePages: 1,
    overflowPagination: false,
    calendarTimeZone: 'UTC',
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

      // OAuth 2.0 token revocation endpoint
      if (req.method === 'POST' && p === '/revoke') {
        state.revokeCalls += 1;
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end('{}');
        return;
      }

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
          state.lastCodeVerifier = params.get('code_verifier') || null;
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
          state.lastOrderByParam = url.searchParams.get('orderBy');
          if (state.failApi) {
            res.writeHead(503, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ error: { code: 503, message: 'Backend Error' } }));
            return;
          }
          const map = calId === 'primary' ? state.primaryEvents : state.holidayEvents;
          const all = [...map.values()];
          if (calId === 'primary' && state.overflowPagination) {
            const pageNum = Number(url.searchParams.get('pageToken') || '1');
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(JSON.stringify({
              timeZone: state.calendarTimeZone,
              items: [],
              nextPageToken: String(pageNum + 1),
            }));
            return;
          }
          if (calId === 'primary' && state.paginatePages > 1) {
            const pageNum = Number(url.searchParams.get('pageToken') || '1');
            const perPage = Math.max(1, Math.ceil(all.length / state.paginatePages));
            const slice = all.slice((pageNum - 1) * perPage, pageNum * perPage);
            const nextPageToken = pageNum < state.paginatePages ? String(pageNum + 1) : undefined;
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(JSON.stringify({
              timeZone: state.calendarTimeZone,
              items: slice,
              ...(nextPageToken ? { nextPageToken } : {}),
            }));
            return;
          }
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ timeZone: state.calendarTimeZone, items: all }));
          return;
        }
        if (req.method === 'POST' && calId === 'primary') {
          state.createCalls += 1;
          const payload = JSON.parse(body);
          const id = payload.id || `gcal-evt-${state.createCalls}`;
          if (state.simulatePost409Once) {
            state.simulatePost409Once = false;
            // Pre-populate as if a previous timed-out attempt created it.
            state.primaryEvents.set(id, {
              id,
              iCalUID: `${id}@google.com`,
              etag: '"evt-etag-existing"',
              ...payload,
            });
            res.writeHead(409, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ error: { code: 409, message: 'The requested identifier already exists.' } }));
            return;
          }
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
          state.lastPatchIfMatch = req.headers['if-match'] || null;
          if (state.failPatch412) {
            res.writeHead(412, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ error: { code: 412, message: 'Precondition Failed' } }));
            return;
          }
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
          state.lastDeleteIfMatch = req.headers['if-match'] || null;
          if (state.failDelete412) {
            res.writeHead(412, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ error: { code: 412, message: 'Precondition Failed' } }));
            return;
          }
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

  const agedFormToken = () => {
    const issuedAt = Date.now() - 5000;
    const mac = crypto.createHmac('sha256', `booking-form:${process.env.JWT_SECRET}`).update(String(issuedAt)).digest('hex');
    return `${issuedAt}.${mac}`;
  };

  beforeAll(async () => {
    mock = createMockGoogleServer();
    await new Promise((resolve) => mock.server.listen(0, '127.0.0.1', resolve));
    const { port } = mock.server.address();
    googleBaseUrl = `http://127.0.0.1:${port}`;

    for (const k of [
      'GOOGLE_CALENDAR_AUTH_URL',
      'GOOGLE_CALENDAR_TOKEN_URL',
      'GOOGLE_CALENDAR_REVOKE_URL',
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
    process.env.GOOGLE_CALENDAR_REVOKE_URL = `${googleBaseUrl}/revoke`;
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
    combined.use('/admin/settings', require('../../src/routes/adminSettings'));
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

  it('saves encrypted Google OAuth credentials (Super Admin only), reserves booking_calendar_ from generic settings, and requires secret on Client ID change', async () => {
    // Non-super-admin cannot edit OAuth app credentials
    const [otherRow] = await db('admin_users').insert({
      username: 'regular_admin',
      email: 'regular_admin@example.test',
      password_hash: 'unused',
      is_active: true,
      created_at: new Date(),
    }).returning('id');
    const otherId = typeof otherRow === 'object' ? otherRow.id : otherRow;
    const regularRole = await db('roles').where({ name: 'admin' }).first();
    if (regularRole) await db('admin_users').where({ id: otherId }).update({ role_id: regularRole.id });
    require('../../src/middleware/permissions').clearPermissionCache();
    const otherToken = mintAdminToken(otherId);

    await request(app)
      .put('/api/admin/booking/calendars/oauth/google/config')
      .set('Authorization', `Bearer ${otherToken}`)
      .send({ clientId: 'attacker-client', clientSecret: 'attacker-val' })
      .expect(403);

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

    // Changing Client ID without re-entering Client Secret is rejected
    const changeIdOnly = await request(app)
      .put('/api/admin/booking/calendars/oauth/google/config')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ clientId: 'google-client-different' })
      .expect(400);
    expect(changeIdOnly.body.code).toBe('OAUTH_SECRET_REQUIRED');

    // Generic settings API must strip booking_calendar_* keys (Blocker 3)
    const genericSettings = await request(app)
      .get('/api/admin/settings')
      .set('Authorization', `Bearer ${adminToken}`)
      .expect(200);
    expect(genericSettings.body.booking_calendar_google_client_secret).toBeUndefined();
    expect(genericSettings.body.booking_calendar_google_client_id).toBeUndefined();

    const rawSecretRow = await db('app_settings')
      .where({ setting_key: 'booking_calendar_google_client_secret' })
      .first();
    expect(rawSecretRow.setting_value).not.toContain('google-mock-val');
  });

  it('completes OAuth start + PKCE + browser-bound signed callback, discovers calendars, and rejects missing cookie or state replay', async () => {
    const startRes = await request(app)
      .post('/api/admin/booking/calendars/oauth/google/start')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ name: 'Studio Google', failClosed: true, writeBackMode: 'pending' })
      .expect(200);

    const setCookies = startRes.headers['set-cookie'] || [];
    const bindCookie = setCookies.find((c) => c.startsWith('picpeak_cal_oauth_bind='));
    expect(bindCookie).toBeTruthy();
    expect(bindCookie).toMatch(/HttpOnly/i);
    expect(bindCookie).toMatch(/SameSite=Lax/i);
    const cookieHeader = bindCookie.split(';')[0];

    const authUrl = new URL(startRes.body.authUrl);
    expect(authUrl.searchParams.get('client_id')).toBe('google-client-123');
    expect(authUrl.searchParams.get('access_type')).toBe('offline');
    expect(authUrl.searchParams.get('prompt')).toBe('consent');
    expect(authUrl.searchParams.get('code_challenge_method')).toBe('S256');
    const codeChallenge = authUrl.searchParams.get('code_challenge');
    expect(codeChallenge).toBeTruthy();
    // Narrowed least-privilege scopes (Concern 1)
    const scopes = authUrl.searchParams.get('scope').split(' ');
    expect(scopes).toContain('https://www.googleapis.com/auth/calendar.events');
    expect(scopes).toContain('https://www.googleapis.com/auth/calendar.calendarlist.readonly');
    expect(scopes).not.toContain('https://www.googleapis.com/auth/calendar');
    const stateParam = authUrl.searchParams.get('state');
    expect(stateParam).toBeTruthy();

    // Missing browser-binding cookie is rejected with safe error code (Concern 2 + Nit 3)
    const noCookieRes = await request(app)
      .get('/api/admin/booking/calendars/oauth/google/callback')
      .query({ code: 'auth-code-ok', state: stateParam })
      .expect(302);
    expect(noCookieRes.headers.location).toContain('oauthError=browser_mismatch');

    // Tampered state is rejected with safe error code
    const tamperedRes = await request(app)
      .get('/api/admin/booking/calendars/oauth/google/callback')
      .set('Cookie', cookieHeader)
      .query({ code: 'auth-code-ok', state: `${stateParam}tampered` })
      .expect(302);
    expect(tamperedRes.headers.location).toContain('oauthError=state_invalid');

    // Valid browser callback with matching cookie succeeds and sends matching PKCE code_verifier
    const okRes = await request(app)
      .get('/api/admin/booking/calendars/oauth/google/callback')
      .set('Cookie', cookieHeader)
      .query({ code: 'auth-code-ok', state: stateParam })
      .expect(302);
    expect(okRes.headers.location).toContain('tab=calendars');
    expect(okRes.headers.location).toContain('oauth=connected');
    expect(mock.state.lastCodeVerifier).toBeTruthy();
    const derivedChallenge = crypto.createHash('sha256').update(mock.state.lastCodeVerifier).digest('base64url');
    expect(derivedChallenge).toBe(codeChallenge);

    // Replaying the exact same state is rejected (persisted single-use nonce)
    const replayRes = await request(app)
      .get('/api/admin/booking/calendars/oauth/google/callback')
      .set('Cookie', cookieHeader)
      .query({ code: 'auth-code-ok', state: stateParam })
      .expect(302);
    expect(replayRes.headers.location).toContain('oauthError=state_reused');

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

  it('follows nextPageToken across pages, fails closed on pagination overflow, ignores free/cancelled, and uses narrow field mask', async () => {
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
    mock.state.primaryEvents.set('busy-page2-16', {
      id: 'busy-page2-16',
      iCalUID: 'busy-page2-16@google.com',
      status: 'confirmed',
      transparency: 'opaque',
      start: { dateTime: `${day}T16:00:00Z` },
      end: { dateTime: `${day}T17:00:00Z` },
    });

    // Multi-page response: page 2's 16:00 event must still block the 16:00 slot
    mock.state.paginatePages = 2;
    calendarSync.invalidateCache();
    const slotsRes = await request(app)
      .get('/api/public/booking/slots')
      .query({ serviceId: presetId, from: day, to: day })
      .expect(200);
    mock.state.paginatePages = 1;

    const starts = slotsRes.body.slots.map((s) => s.start);
    expect(starts).not.toContain(`${day}T10:00:00.000Z`);
    expect(starts).not.toContain(`${day}T16:00:00.000Z`);
    expect(starts).toContain(`${day}T11:00:00.000Z`);
    expect(starts).toContain(`${day}T12:00:00.000Z`);
    expect(mock.state.lastOrderByParam).toBe('startTime');
    expect(mock.state.lastFieldsParam).toBe('nextPageToken,timeZone,items(id,iCalUID,status,transparency,start,end)');

    // Pagination overflow (> MAX_PAGES) throws so fail_closed blocks all slots
    mock.state.overflowPagination = true;
    calendarSync.invalidateCache();
    const overflowSlots = await request(app)
      .get('/api/public/booking/slots')
      .query({ serviceId: presetId, from: day, to: day })
      .expect(200);
    expect(overflowSlots.body.slots).toEqual([]);
    mock.state.overflowPagination = false;
  });

  it('supports idempotent POST (409 -> PATCH), sends If-Match on PATCH/DELETE without 412 retry, and deletes on decline', async () => {
    const day = targetDateStr();
    const formToken = agedFormToken();

    // Warm cache, then inject a last-second 13:00 conflict in Google Calendar
    calendarSync.invalidateCache();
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

    // Simulate POST 409 (already created by a prior timed-out attempt) -> idempotent PATCH succeeds
    mock.state.simulatePost409Once = true;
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
    expect(reqRow.external_event_href).toMatch(/^pp[0-9a-v]+$/);
    expect(mock.state.primaryEvents.get(reqRow.external_event_href).status).toBe('tentative');

    // Accept request -> sends If-Match with stored ETag and upgrades to confirmed
    const patchBefore = mock.state.patchCalls;
    await request(app)
      .post(`/api/admin/booking/requests/${reqRow.id}/accept`)
      .set('Authorization', `Bearer ${adminToken}`)
      .expect(200);
    expect(mock.state.patchCalls).toBe(patchBefore + 1);
    expect(mock.state.lastPatchIfMatch).toBe(reqRow.external_event_etag);
    expect(mock.state.primaryEvents.get(reqRow.external_event_href).status).toBe('confirmed');

    // Book 15:00 slot, test 412 on DELETE does NOT retry, then normal decline DELETEs with If-Match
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

    mock.state.failDelete412 = true;
    const delBefore = mock.state.deleteCalls;
    await calendarSync.syncBookingRemoved(req2);
    expect(mock.state.deleteCalls).toBe(delBefore + 1);
    expect(mock.state.lastDeleteIfMatch).toBe(req2.external_event_etag);
    const after412 = await db('booking_requests').where({ id: req2.id }).first();
    expect(after412.external_sync_error).toMatch(/412/);
    mock.state.failDelete412 = false;

    await request(app)
      .post(`/api/admin/booking/requests/${req2.id}/decline`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ reason: 'Schedule changed' })
      .expect(200);
    expect(mock.state.primaryEvents.has(req2.external_event_href)).toBe(false);
  });

  it('refreshes expired OAuth tokens, fails closed on API outage, and revokes token on disconnect', async () => {
    const { createSecretBox } = require('../../src/utils/secretBox');
    const box = createSecretBox({
      envKey: 'CALENDAR_SYNC_SECRET_KEY',
      salt: 'picpeak-calendar-sync-v1',
      label: 'calendarSync',
      memoize: true,
    });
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

    // Disconnect calls Google revoke endpoint best-effort
    await request(app)
      .delete(`/api/admin/booking/calendars/${connectionId}`)
      .set('Authorization', `Bearer ${adminToken}`)
      .expect(200);
    expect(mock.state.revokeCalls).toBe(1);
  });
});
