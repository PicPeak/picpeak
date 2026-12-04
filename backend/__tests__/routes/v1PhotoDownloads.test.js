/**
 * Original downloads through the v1 API (issue 1473).
 *
 * An integration (n8n → WhatsApp) holds an API token, lists an event's photos
 * with GET /api/v1/events/:id/photos, and needs the ORIGINAL bytes of each —
 * no admin session, no gallery password. Pinned here:
 *
 *   - the exact stored bytes, with the content type, an RFC 5987 filename,
 *     Content-Length and nosniff;
 *   - the authorization chain: read scope ∩ photos.view + photos.download on
 *     the owner's role, event ownership, photo ↔ event binding;
 *   - archived events answer 409, a missing file 404 PHOTO_FILE_MISSING;
 *   - nothing lands in the guest statistics (access_logs, download_count);
 *     one activity_logs row per download, ids only;
 *   - the bulk ZIP: byte-identical stored entries, ids filter, deduped names,
 *     a MISSING_FILES.txt manifest, the size cap, and a client abort.
 */

const path = require('path');
const fs = require('fs');
const os = require('os');
const crypto = require('crypto');
const http = require('http');

process.env.NODE_ENV = 'test';
process.env.TEST_DATABASE_PATH = path.join(
  fs.mkdtempSync(path.join(os.tmpdir(), 'picpeak-v1dl-')), 'db.sqlite',
);
process.env.JWT_SECRET = process.env.JWT_SECRET || 'v1dl-test-secret';

// The bell route sits behind the admin session; stand in the super admin the
// suite creates so its real permission check runs.
const mockAdmin = { id: null, username: 'dl-root', roleName: 'super_admin' };
jest.mock('../../src/middleware/auth', () => ({
  ...jest.requireActual('../../src/middleware/auth'),
  adminAuth: (req, _res, next) => { req.admin = { ...mockAdmin }; next(); },
}));

const request = require('supertest');
const express = require('express');
const bcrypt = require('bcrypt');
const StreamZip = require('node-stream-zip');

const { bootCrmDb, seedMinimal } = require('../integration/helpers/crmDb');
const { generateApiToken } = require('../../src/middleware/apiTokenAuth');

const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');

const binaryParser = (response, cb) => {
  const chunks = [];
  response.on('data', (c) => chunks.push(c));
  response.on('end', () => cb(null, Buffer.concat(chunks)));
};

async function waitFor(fn, timeoutMs = 10000) {
  const started = Date.now();
  for (;;) {
    const value = await fn();
    if (value) return value;
    if (Date.now() - started > timeoutMs) return value;
    await new Promise((r) => setTimeout(r, 25));
  }
}

async function readZip(buffer) {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'picpeak-v1dl-zip-')), 'out.zip');
  fs.writeFileSync(file, buffer);
  const zip = new StreamZip.async({ file });
  const entries = await zip.entries();
  const out = {};
  for (const [name, entry] of Object.entries(entries)) {
    out[name] = { method: entry.method, time: entry.time, data: await zip.entryData(name) };
  }
  await zip.close();
  return out;
}

describe('v1 original downloads (issue 1473)', () => {
  let db; let cleanup; let app; let storageRoot;
  let superId; let adminId; let editorId;
  let readToken; let noScopeToken; let editorToken; let foreignAdminToken;
  let revokedToken; let expiredToken; let readTokenId; let readTokenName;
  let eventId; let otherEventId; let archivedEventId; let capEventId; let editorEventId; let namesEventId;
  const photos = {};
  const bytes = {};

  const mkAdmin = async (username, roleName) => {
    const role = await db('roles').where({ name: roleName }).first();
    const r = await db('admin_users').insert({
      username,
      email: `${username}@example.com`,
      password_hash: await bcrypt.hash('Passw0rd!', 4),
      role_id: role.id,
      is_active: 1,
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    }).returning('id');
    return r[0]?.id ?? r[0];
  };

  const mkToken = async (ownerId, scopes, extra = {}) => {
    const { plaintext, hashed } = generateApiToken();
    const suffix = crypto.randomBytes(3).toString('hex');
    const r = await db('api_tokens').insert({
      name: `tok-${ownerId}-${scopes}-${suffix}`,
      hashed_token: hashed,
      scopes,
      created_by: ownerId,
      created_at: new Date().toISOString(),
      ...extra,
    }).returning('id');
    return { plaintext, id: r[0]?.id ?? r[0], name: `tok-${ownerId}-${scopes}-${suffix}` };
  };

  const mkEvent = async (slug, createdBy, extra = {}) => {
    const r = await db('events').insert({
      slug,
      event_type: 'wedding',
      event_name: slug,
      event_date: '2026-08-01',
      host_email: 'h@example.com',
      admin_email: 'a@example.com',
      password_hash: 'x',
      share_token: `share-${slug}`,
      share_link: `/gallery/${slug}/share-${slug}`,
      created_by: createdBy,
      expires_at: new Date(Date.now() + 7 * 864e5).toISOString(),
      is_active: 1, is_archived: 0, is_draft: 0,
      created_at: new Date().toISOString(),
      ...extra,
    }).returning('id');
    return r[0]?.id ?? r[0];
  };

  // Writes the file under the managed layout unless `onDisk` is false.
  const mkPhoto = async (key, evId, slug, filename, body, extra = {}, onDisk = true) => {
    const rel = `${slug}/individual/${filename}`;
    if (onDisk) {
      const abs = path.join(storageRoot, 'events/active', rel);
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      fs.writeFileSync(abs, body);
    }
    const r = await db('photos').insert({
      event_id: evId,
      filename,
      path: rel,
      type: 'individual',
      source_origin: 'managed',
      mime_type: 'image/jpeg',
      size_bytes: body.length,
      uploaded_at: new Date().toISOString(),
      ...extra,
    }).returning('id');
    const id = r[0]?.id ?? r[0];
    photos[key] = id;
    bytes[key] = body;
    return id;
  };

  beforeAll(async () => {
    ({ db, cleanup } = await bootCrmDb());
    storageRoot = process.env.STORAGE_PATH;
    await seedMinimal(db);

    superId = await mkAdmin('dl-root', 'super_admin');
    mockAdmin.id = superId;
    adminId = await mkAdmin('dl-admin', 'admin');
    editorId = await mkAdmin('dl-editor', 'editor');

    ({ plaintext: readToken, id: readTokenId, name: readTokenName } = await mkToken(superId, 'read'));
    ({ plaintext: noScopeToken } = await mkToken(superId, 'none'));
    ({ plaintext: editorToken } = await mkToken(editorId, 'admin'));
    ({ plaintext: foreignAdminToken } = await mkToken(adminId, 'admin'));
    ({ plaintext: revokedToken } = await mkToken(superId, 'read', { revoked_at: new Date().toISOString() }));
    ({ plaintext: expiredToken } = await mkToken(superId, 'read', { expires_at: new Date(Date.now() - 60000).toISOString() }));

    eventId = await mkEvent('dl-main', superId);
    otherEventId = await mkEvent('dl-other', superId);
    archivedEventId = await mkEvent('dl-archived', superId, {
      is_archived: 1, archive_path: 'events/archived/dl-archived.zip',
    });
    capEventId = await mkEvent('dl-cap', superId);
    namesEventId = await mkEvent('dl-names', superId);
    editorEventId = await mkEvent('dl-editor', editorId);

    // Random bytes: a transformed (resized, watermarked, re-encoded) response
    // cannot reproduce them, so a matching hash proves the stored original.
    await mkPhoto('jpeg', eventId, 'dl-main', 'dl-main_0001.jpg', crypto.randomBytes(64 * 1024), {
      original_filename: 'Hochzeit Müller "final".jpg',
    });
    await mkPhoto('png', eventId, 'dl-main', 'dl-main_0002.png', crypto.randomBytes(2048), {
      mime_type: 'image/png', original_filename: 'IMG_0001.png',
    });
    await mkPhoto('dupe', eventId, 'dl-main', 'dl-main_0003.jpg', crypto.randomBytes(4096), {
      original_filename: 'IMG_0001.png',
    });
    await mkPhoto('video', eventId, 'dl-main', 'dl-main_0004.mp4', crypto.randomBytes(8192), {
      media_type: 'video', mime_type: 'video/mp4', original_filename: 'clip.mp4',
    });
    await mkPhoto('missing', eventId, 'dl-main', 'dl-main_0005.jpg', Buffer.from('gone'), {
      original_filename: 'gone.jpg',
    }, false);
    // A row whose path climbs out of the storage root: LocalFsStorage
    // refuses the key, which must read as a missing file, not a 500.
    await db('photos').insert({
      event_id: namesEventId, filename: 'escape.jpg', path: '../../../escape.jpg', type: 'individual',
      source_origin: 'managed', mime_type: 'image/jpeg', size_bytes: 10, uploaded_at: new Date().toISOString(),
    });
    await mkPhoto('upper', namesEventId, 'dl-names', 'dl-names_0001.jpg', crypto.randomBytes(512), {
      original_filename: 'IMG.jpg',
    });
    await mkPhoto('lower', namesEventId, 'dl-names', 'dl-names_0002.jpg', crypto.randomBytes(512), {
      original_filename: 'img.JPG',
    });
    await mkPhoto('colon', namesEventId, 'dl-names', 'dl-names_0003.jpg', crypto.randomBytes(512), {
      original_filename: '12:30 toast.jpg',
    });
    await mkPhoto('manifestName', namesEventId, 'dl-names', 'dl-names_0004.txt', crypto.randomBytes(16), {
      original_filename: 'MISSING_FILES.txt',
    });
    await mkPhoto('foreign', otherEventId, 'dl-other', 'dl-other_0001.jpg', crypto.randomBytes(1024));
    await mkPhoto('archived', archivedEventId, 'dl-archived', 'dl-archived_0001.jpg', Buffer.from('x'), {}, false);
    await mkPhoto('editorOwn', editorEventId, 'dl-editor', 'dl-editor_0001.jpg', crypto.randomBytes(1024));

    // Eleven 2 GB rows: over the 20 GiB cap without writing a byte.
    for (let i = 0; i < 11; i += 1) {
      await mkPhoto(`cap${i}`, capEventId, 'dl-cap', `dl-cap_${i}.jpg`, Buffer.alloc(0), {
        size_bytes: 2000000000,
      }, false);
    }

    app = express();
    app.use(express.json());
    app.use('/api/v1', require('../../src/routes/v1/events'));
    app.use('/api/admin/notifications', require('../../src/routes/adminNotifications'));
  }, 120000);

  afterAll(async () => { if (cleanup) await cleanup(); });

  const get = (url, token = readToken) => request(app)
    .get(url)
    .set('Authorization', `Bearer ${token}`)
    .buffer(true)
    .parse(binaryParser);

  const json = (res) => JSON.parse(res.body.toString('utf8'));

  describe('single original', () => {
    it('streams the exact stored bytes with download headers', async () => {
      const res = await get(`/api/v1/events/${eventId}/photos/${photos.jpeg}/download`);
      expect(res.status).toBe(200);
      expect(sha256(res.body)).toBe(sha256(bytes.jpeg));
      expect(res.headers['content-type']).toBe('image/jpeg');
      expect(res.headers['content-length']).toBe(String(bytes.jpeg.length));
      expect(res.headers['x-content-type-options']).toBe('nosniff');
      const cd = res.headers['content-disposition'];
      expect(cd).toMatch(/^attachment; /);
      // ASCII fallback: quotes and the umlaut are neutralised, so the
      // quoted-string cannot be broken out of.
      expect(cd).toContain('filename="Hochzeit M_ller _final_.jpg"');
      expect(cd).toContain('filename*=UTF-8\'\'Hochzeit%20M%C3%BCller%20%22final%22.jpg');
    });

    it('keeps the stored content type (png)', async () => {
      const res = await get(`/api/v1/events/${eventId}/photos/${photos.png}/download`);
      expect(res.status).toBe(200);
      expect(res.headers['content-type']).toBe('image/png');
      expect(sha256(res.body)).toBe(sha256(bytes.png));
    });

    it('serves videos through the same endpoint', async () => {
      const res = await get(`/api/v1/events/${eventId}/photos/${photos.video}/download`);
      expect(res.status).toBe(200);
      expect(res.headers['content-type']).toBe('video/mp4');
      expect(res.headers['content-disposition']).toContain('filename="clip.mp4"');
      expect(sha256(res.body)).toBe(sha256(bytes.video));
    });

    it('answers a photo of another event with the same 404 as an unknown id', async () => {
      const foreign = await get(`/api/v1/events/${eventId}/photos/${photos.foreign}/download`);
      const unknown = await get(`/api/v1/events/${eventId}/photos/999999/download`);
      const garbage = await get(`/api/v1/events/${eventId}/photos/1abc/download`);
      expect(foreign.status).toBe(404);
      expect(unknown.status).toBe(404);
      expect(garbage.status).toBe(404);
      expect(json(foreign)).toEqual(json(unknown));
      expect(json(garbage)).toEqual(json(unknown));
    });

    it('answers 404 for event and photo ids past the database integer range', async () => {
      expect((await get(`/api/v1/events/2147483648/photos/${photos.jpeg}/download`)).status).toBe(404);
      expect((await get(`/api/v1/events/${eventId}/photos/2147483648/download`)).status).toBe(404);
      expect((await get('/api/v1/events/2147483648/photos/download')).status).toBe(404);
    });

    it('answers 404 PHOTO_FILE_MISSING when the row exists but the file does not', async () => {
      const res = await get(`/api/v1/events/${eventId}/photos/${photos.missing}/download`);
      expect(res.status).toBe(404);
      expect(json(res).code).toBe('PHOTO_FILE_MISSING');
    });

    it('answers 409 EVENT_ARCHIVED for an archived event', async () => {
      const res = await get(`/api/v1/events/${archivedEventId}/photos/${photos.archived}/download`);
      expect(res.status).toBe(409);
      expect(json(res).code).toBe('EVENT_ARCHIVED');
    });

    it('rejects a token without the read scope', async () => {
      const res = await get(`/api/v1/events/${eventId}/photos/${photos.jpeg}/download`, noScopeToken);
      expect(res.status).toBe(403);
      expect(json(res).code).toBe('INSUFFICIENT_SCOPE');
    });

    it('rejects an owner whose role lacks photos.download, even on their own event', async () => {
      // The same token can list the photos (photos.view), so the 403 below
      // is the photos.download gate, not ownership.
      const list = await get(`/api/v1/events/${editorEventId}/photos`, editorToken);
      expect(list.status).toBe(200);
      const res = await get(`/api/v1/events/${editorEventId}/photos/${photos.editorOwn}/download`, editorToken);
      expect(res.status).toBe(403);
      expect(json(res).code).toBe('FORBIDDEN');
      expect(res.body.toString()).not.toContain(bytes.editorOwn.toString('latin1').slice(0, 16));
    });

    it('rejects an admin token for an event its owner does not own', async () => {
      const res = await get(`/api/v1/events/${eventId}/photos/${photos.jpeg}/download`, foreignAdminToken);
      expect(res.status).toBe(403);
      expect(sha256(res.body)).not.toBe(sha256(bytes.jpeg));
    });

    it('rejects revoked and expired tokens', async () => {
      const revoked = await get(`/api/v1/events/${eventId}/photos/${photos.jpeg}/download`, revokedToken);
      const expired = await get(`/api/v1/events/${eventId}/photos/${photos.jpeg}/download`, expiredToken);
      expect(revoked.status).toBe(401);
      expect(expired.status).toBe(401);
    });

    // "ids only" plus the requested resolution: it is a request parameter
    // rather than anything about the photo or the caller, and without it the
    // log cannot answer why an integration's library filled up with a
    // particular size. Everything else about the row is still ids.
    it('stays out of the guest statistics and logs one ids-only activity row', async () => {
      await db('activity_logs').where({ event_id: eventId }).delete();
      const res = await get(`/api/v1/events/${eventId}/photos/${photos.png}/download`);
      expect(res.status).toBe(200);

      const rows = await waitFor(async () => {
        const r = await db('activity_logs')
          .where({ event_id: eventId, activity_type: 'api_photo_downloaded' });
        return r.length ? r : null;
      });
      expect(rows).toHaveLength(1);
      const metadata = typeof rows[0].metadata === 'string' ? JSON.parse(rows[0].metadata) : rows[0].metadata;
      expect(metadata).toEqual({
        via: 'api_v1',
        token_id: Number(readTokenId),
        photo_id: Number(photos.png),
        resolution: 'original',
      });
      expect(Number(rows[0].actor_id)).toBe(Number(superId));

      const accessRows = await db('access_logs').where({ event_id: eventId });
      expect(accessRows).toHaveLength(0);
      const counted = await db('photos').where({ event_id: eventId }).sum('download_count as n').first();
      expect(Number(counted.n || 0)).toBe(0);
    });
  });

  it('answers HEAD with the headers and logs nothing', async () => {
    await db('activity_logs').where({ event_id: eventId }).delete();
    const single = await request(app)
      .head(`/api/v1/events/${eventId}/photos/${photos.png}/download`)
      .set('Authorization', `Bearer ${readToken}`);
    expect(single.status).toBe(200);
    expect(single.headers['content-length']).toBe(String(bytes.png.length));
    const zip = await request(app)
      .head(`/api/v1/events/${eventId}/photos/download`)
      .set('Authorization', `Bearer ${readToken}`);
    expect(zip.status).toBe(200);
    expect(zip.headers['content-type']).toBe('application/zip');
    await new Promise((r) => setTimeout(r, 100));
    expect(await db('activity_logs').where({ event_id: eventId })).toHaveLength(0);
  });

  it('answers HEAD for an edit whose render is not there yet with 503 and Retry-After (issue 2619)', async () => {
    const jpeg = await require('sharp')({ create: { width: 48, height: 32, channels: 3, background: '#888888' } }).jpeg().toBuffer();
    await mkPhoto('pendingEdit', eventId, 'dl-main', 'dl-main_pending_edit.jpg', jpeg, {
      media_type: 'image', processing_status: 'complete',
      edit_params: JSON.stringify({ v: 1, exposure: 0.5 }), edit_rev: 1, edit_applied_rev: 1,
    });
    try {
      const res = await request(app)
        .head(`/api/v1/events/${eventId}/photos/${photos.pendingEdit}/download`)
        .set('Authorization', `Bearer ${readToken}`);
      expect(res.status).toBe(503);
      expect(res.headers['retry-after']).toBe('60');
      expect(res.headers['cache-control']).toBe('no-store');
    } finally {
      await db('photos').where({ id: photos.pendingEdit }).delete();
    }
  });

  describe('notification bell', () => {
    const bell = async () => {
      const res = await request(app).get('/api/admin/notifications?limit=100');
      expect(res.status).toBe(200);
      return res.body;
    };

    it('shows 50 single downloads as one entry per token/event/hour, with the count', async () => {
      // Earlier successful downloads in this file log their audit row and
      // bump the summary on res.on('finish'), fire-and-forget — under load
      // those writes can still be in flight here. Wait for the table to go
      // quiet before wiping it, so a straggler can't land mid-loop and
      // break the exact counts asserted below.
      await waitFor(async () => {
        const before = Number((await db('activity_logs').count('* as n').first()).n);
        await new Promise((r) => setTimeout(r, 75));
        const after = Number((await db('activity_logs').count('* as n').first()).n);
        return before === after ? true : null;
      }, 5000);
      await db('activity_logs').delete();
      for (let i = 0; i < 50; i += 1) {
        const res = await get(`/api/v1/events/${eventId}/photos/${photos.png}/download`);
        expect(res.status).toBe(200);
      }
      // The audit stays complete: one row per request. The writes are
      // fire-and-forget, so give them more room than the default 10s under
      // a loaded CI runner.
      const audit = await waitFor(async () => {
        const r = await db('activity_logs').where({ event_id: eventId, activity_type: 'api_photo_downloaded' });
        return r.length === 50 ? r : null;
      }, 20000);
      expect(audit).toHaveLength(50);
      await waitFor(async () => {
        const [row] = await db('activity_logs').where({ activity_type: 'api_photos_downloaded' });
        const md = row && (typeof row.metadata === 'string' ? JSON.parse(row.metadata) : row.metadata);
        return md && md.count === 50;
      }, 20000);

      const { notifications, unreadCount } = await bell();
      expect(notifications.map((n) => n.type)).toEqual(['api_photos_downloaded']);
      expect(notifications[0].eventId).toBe(Number(eventId));
      expect(notifications[0].metadata).toMatchObject({
        token_id: Number(readTokenId), token_name: readTokenName, count: 50,
      });
      expect(Number(unreadCount)).toBe(1);
    });

    it('does not lose an increment another replica wrote in between', async () => {
      // Replica B bumps the row between replica A's read and write; A's
      // compare-and-set misses, re-reads and counts on top of B's value.
      const { recordSingleDownload } = require('../../src/services/apiDownloadNotifications');
      await db('activity_logs').delete();
      const md = { via: 'api_v1', token_id: Number(readTokenId), token_name: readTokenName, count: 3, window_started_at: Date.now() };
      const inserted = await db('activity_logs').insert({
        activity_type: 'api_photos_downloaded', actor_type: 'system', event_id: eventId,
        metadata: JSON.stringify(md), created_at: new Date().toISOString(),
      }).returning('id');
      const row = { id: inserted[0]?.id ?? inserted[0] };
      let raced = false;
      // The bump runs inside a transaction, whose child client is a fresh
      // object off the client prototype — hook the prototype so the update
      // is intercepted wherever it runs.
      const proto = Object.getPrototypeOf(db.client);
      const origQuery = proto.query;
      proto.query = async function (conn, obj) {
        if (!raced && /^update/i.test(obj.sql || '') && /activity_logs/.test(obj.sql || '')) {
          raced = true;
          await origQuery.call(this, conn, db('activity_logs').where({ id: row.id })
            .update({ metadata: JSON.stringify({ ...md, count: md.count + 5 }) }).toSQL().toNative());
        }
        return origQuery.call(this, conn, obj);
      };
      try {
        await recordSingleDownload({ tokenId: md.token_id, tokenName: md.token_name, eventId, actor: null });
      } finally {
        proto.query = origQuery;
      }
      expect(raced).toBe(true);
      const [after] = await db('activity_logs').where({ id: row.id });
      const afterMd = typeof after.metadata === 'string' ? JSON.parse(after.metadata) : after.metadata;
      expect(afterMd.count).toBe(md.count + 6);
    });

    it('opens a new entry once the hour is over', async () => {
      const [row] = await db('activity_logs').where({ activity_type: 'api_photos_downloaded' });
      const md = typeof row.metadata === 'string' ? JSON.parse(row.metadata) : row.metadata;
      await db('activity_logs').where({ id: row.id })
        .update({ metadata: JSON.stringify({ ...md, window_started_at: Date.now() - 61 * 60 * 1000 }) });

      await get(`/api/v1/events/${eventId}/photos/${photos.png}/download`);
      const rows = await waitFor(async () => {
        const r = await db('activity_logs').where({ activity_type: 'api_photos_downloaded' });
        return r.length === 2 ? r : null;
      });
      expect(rows).toHaveLength(2);
    });

    it('finds its open entry behind any number of other tokens\' entries', async () => {
      const { recordSingleDownload } = require('../../src/services/apiDownloadNotifications');
      await db('activity_logs').delete();
      const summary = (tokenId, count) => ({
        activity_type: 'api_photos_downloaded', actor_type: 'system', event_id: eventId,
        metadata: JSON.stringify({ via: 'api_v1', token_id: tokenId, token_name: `t${tokenId}`, count, window_started_at: Date.now() }),
        created_at: new Date().toISOString(),
      });
      await db('activity_logs').insert(summary(Number(readTokenId), 1));
      // Seventy newer open windows of other tokens on the same event.
      for (let i = 0; i < 70; i += 1) await db('activity_logs').insert(summary(900000 + i, 1));

      await recordSingleDownload({ tokenId: Number(readTokenId), tokenName: readTokenName, eventId, actor: null });

      const rows = await db('activity_logs').where({ activity_type: 'api_photos_downloaded' });
      expect(rows).toHaveLength(71);
      const mine = rows.map((r) => (typeof r.metadata === 'string' ? JSON.parse(r.metadata) : r.metadata))
        .filter((md) => md.token_id === Number(readTokenId));
      expect(mine).toEqual([expect.objectContaining({ count: 2 })]);
    });

    it('shows a ZIP as one entry', async () => {
      await db('activity_logs').delete();
      const res = await get(`/api/v1/events/${eventId}/photos/download?ids=${photos.png},${photos.video}`);
      expect(res.status).toBe(200);
      await waitFor(async () => (await db('activity_logs')).length > 0);
      await new Promise((r) => setTimeout(r, 100));

      const { notifications } = await bell();
      expect(notifications).toHaveLength(1);
      expect(notifications[0].type).toBe('api_photos_zip_downloaded');
      expect(notifications[0].metadata).toMatchObject({ photo_count: 2, token_name: readTokenName });
    });
  });

  describe('ZIP of originals', () => {
    it('streams every original, stored uncompressed, with deduped names and a missing-file manifest', async () => {
      await db('activity_logs').where({ event_id: eventId }).delete();
      const res = await get(`/api/v1/events/${eventId}/photos/download`);
      expect(res.status).toBe(200);
      expect(res.headers['content-type']).toBe('application/zip');
      expect(res.headers['content-disposition']).toContain('dl-main-originals.zip');

      const entries = await readZip(res.body);
      const names = Object.keys(entries).sort();
      expect(names).toEqual([
        'Hochzeit Müller _final_.jpg',
        'IMG_0001.png',
        'IMG_0001_1.png',
        'MISSING_FILES.txt',
        'clip.mp4',
      ].sort());
      expect(sha256(entries['Hochzeit Müller _final_.jpg'].data)).toBe(sha256(bytes.jpeg));
      expect(sha256(entries['clip.mp4'].data)).toBe(sha256(bytes.video));
      // Order is by stored filename: _0002.png before _0003.jpg.
      expect(sha256(entries['IMG_0001.png'].data)).toBe(sha256(bytes.png));
      expect(sha256(entries['IMG_0001_1.png'].data)).toBe(sha256(bytes.dupe));
      for (const name of names) expect(entries[name].method).toBe(0); // STORE

      const manifest = entries['MISSING_FILES.txt'].data.toString('utf8');
      expect(manifest).toContain(String(photos.missing));
      expect(manifest).not.toContain('gone.jpg');

      const rows = await waitFor(async () => {
        const r = await db('activity_logs')
          .where({ event_id: eventId, activity_type: 'api_photos_zip_downloaded' });
        return r.length ? r : null;
      });
      expect(rows).toHaveLength(1);
      const metadata = typeof rows[0].metadata === 'string' ? JSON.parse(rows[0].metadata) : rows[0].metadata;
      expect(metadata).toEqual({
        via: 'api_v1', token_id: Number(readTokenId), token_name: readTokenName, photo_count: 4, missing_count: 1,
        resolution: 'original',
      });
      expect(await db('access_logs').where({ event_id: eventId })).toHaveLength(0);
    });

    it('dedupes names case-insensitively, replaces colons and lists a refused path as missing', async () => {
      const res = await get(`/api/v1/events/${namesEventId}/photos/download`);
      expect(res.status).toBe(200);
      const entries = await readZip(res.body);
      expect(Object.keys(entries).sort()).toEqual(
        ['12_30 toast.jpg', 'IMG.jpg', 'MISSING_FILES.txt', 'MISSING_FILES_1.txt', 'img_1.JPG'].sort(),
      );
      expect(sha256(entries['MISSING_FILES.txt'].data)).toBe(sha256(bytes.manifestName));
      const escapeRow = await db('photos').where({ event_id: namesEventId, filename: 'escape.jpg' }).first();
      expect(entries['MISSING_FILES_1.txt'].data.toString()).toContain(String(escapeRow.id));
    });

    it('dates each entry by the camera clock (issue 2617)', async () => {
      await db('photos').where({ id: photos.upper }).update({ captured_at_wall: '2025-06-01T09:45:04+02:00' });
      const entries = await readZip((await get(`/api/v1/events/${namesEventId}/photos/download`)).body);
      // node-stream-zip reads the zone-less ZIP time as UTC.
      expect(new Date(entries['IMG.jpg'].time).toISOString()).toBe('2025-06-01T09:45:04.000Z');
    });

    it('answers a refused path on the single route as PHOTO_FILE_MISSING', async () => {
      const escapeRow = await db('photos').where({ event_id: namesEventId, filename: 'escape.jpg' }).first();
      const res = await get(`/api/v1/events/${namesEventId}/photos/${escapeRow.id}/download`);
      expect(res.status).toBe(404);
      expect(json(res).code).toBe('PHOTO_FILE_MISSING');
    });

    it('limits the archive to ?ids=', async () => {
      const res = await get(`/api/v1/events/${eventId}/photos/download?ids=${photos.png},${photos.video}`);
      expect(res.status).toBe(200);
      const entries = await readZip(res.body);
      expect(Object.keys(entries).sort()).toEqual(['IMG_0001.png', 'clip.mp4']);
      expect(sha256(entries['IMG_0001.png'].data)).toBe(sha256(bytes.png));
    });

    it('applies the list filters (min_rating)', async () => {
      await db('photos').where({ id: photos.png }).update({ average_rating: 4 });
      try {
        const res = await get(`/api/v1/events/${eventId}/photos/download?min_rating=3`);
        expect(res.status).toBe(200);
        expect(Object.keys(await readZip(res.body))).toEqual(['IMG_0001.png']);
      } finally {
        await db('photos').where({ id: photos.png }).update({ average_rating: 0 });
      }
    });

    it('filters colour labels by the event\'s active feedback mode, like the list', async () => {
      // A shared-mode tag is stored under a reserved identifier; without the
      // mode both routes fell back to 'simple' and ignored it.
      await db('event_feedback_settings').insert({ event_id: eventId, feedback_enabled: 1, identity_mode: 'shared' });
      await db('photo_feedback').insert({
        photo_id: photos.png, event_id: eventId, feedback_type: 'color_label', color_label: 'green',
        guest_identifier: '__shared__', is_hidden: 0, created_at: new Date().toISOString(),
      });
      try {
        const list = await request(app).get(`/api/v1/events/${eventId}/photos?color_labels=green`)
          .set('Authorization', `Bearer ${readToken}`);
        expect(list.status).toBe(200);
        expect(list.body.photos.map((p) => Number(p.id))).toEqual([Number(photos.png)]);

        const res = await get(`/api/v1/events/${eventId}/photos/download?color_labels=green`);
        expect(res.status).toBe(200);
        expect(Object.keys(await readZip(res.body))).toEqual(['IMG_0001.png']);
      } finally {
        await db('photo_feedback').where({ event_id: eventId }).delete();
        await db('event_feedback_settings').where({ event_id: eventId }).delete();
      }
    });

    it('rejects ids that do not belong to the event without naming them', async () => {
      const res = await get(`/api/v1/events/${eventId}/photos/download?ids=${photos.png},${photos.foreign}`);
      expect(res.status).toBe(400);
      const body = json(res);
      expect(body.code).toBe('INVALID_PHOTO_IDS');
      expect(JSON.stringify(body)).not.toContain(String(photos.foreign));
    });

    it('rejects malformed and oversized id lists', async () => {
      const bad = await get(`/api/v1/events/${eventId}/photos/download?ids=1,abc`);
      expect(bad.status).toBe(400);
      expect(json(bad).code).toBe('INVALID_PHOTO_IDS');

      // Past PostgreSQL's integer range: a 400, not a database error.
      const huge = await get(`/api/v1/events/${eventId}/photos/download?ids=2147483648`);
      expect(huge.status).toBe(400);
      expect(json(huge).code).toBe('INVALID_PHOTO_IDS');

      const many = Array.from({ length: 501 }, (_, i) => i + 1).join(',');
      const tooMany = await get(`/api/v1/events/${eventId}/photos/download?ids=${many}`);
      expect(tooMany.status).toBe(400);
      expect(json(tooMany).code).toBe('TOO_MANY_PHOTO_IDS');
    });

    it('refuses an archive over the size cap before streaming anything', async () => {
      const res = await get(`/api/v1/events/${capEventId}/photos/download`);
      expect(res.status).toBe(400);
      expect(json(res).code).toBe('ZIP_TOO_LARGE');
    });

    describe('with a lowered byte cap', () => {
      // Required here, not at collection time: the route module must load
      // after bootCrmDb has pointed the database at the test file.
      let zipLimits; let defaultMax; let evId;
      beforeAll(async () => {
        ({ zipLimits } = require('../../src/routes/v1/events'));
        defaultMax = zipLimits.maxBytes;
        evId = await mkEvent('dl-stale', superId);
      });
      beforeEach(async () => {
        zipLimits.maxBytes = 64 * 1024;
        await db('photos').where({ event_id: evId }).delete();
      });
      afterAll(() => { zipLimits.maxBytes = defaultMax; });

      it('counts an edited photo once (issue 2619)', async () => {
        // Recorded as 63 KB; what goes out is the edited render, a few KB.
        // The original's size stands in for the render, which is drawn only
        // when its entry is written: counted as both, the pair went over the
        // 64 KB cap.
        const noise = await require('sharp')(crypto.randomBytes(96 * 64 * 3), { raw: { width: 96, height: 64, channels: 3 } })
          .jpeg({ quality: 95 }).toBuffer();
        await mkPhoto('edited', evId, 'dl-stale', 'dl-stale_edited.jpg', noise, {
          size_bytes: 63 * 1024, media_type: 'image', processing_status: 'complete',
          edit_params: JSON.stringify({ v: 1, exposure: 0.5 }), edit_rev: 1, edit_applied_rev: 1,
        });
        const res = await get(`/api/v1/events/${evId}/photos/download`);
        expect(res.status).toBe(200);
        // The listing describes the file the download serves: the edit.
        const render = (await db('photos').where({ id: photos.edited }).first()).edit_render_path;
        const listed = json(await get(`/api/v1/events/${evId}/photos`)).photos.find((p) => p.id === photos.edited);
        expect(listed).toMatchObject({
          mime_type: 'image/jpeg', width: 96, height: 64, size_bytes: fs.statSync(path.join(storageRoot, render)).size,
        });
        // A newer save not rendered yet: the render on record is of the
        // revision before, so its size is not the download's. Unknown.
        await db('photos').where({ id: photos.edited }).update({
          edit_params: JSON.stringify({ v: 1, rotate: 90 }), edit_rev: 2, edit_width: 64, edit_height: 96,
        });
        const resaved = json(await get(`/api/v1/events/${evId}/photos`)).photos.find((p) => p.id === photos.edited);
        expect(resaved).toMatchObject({ width: 64, height: 96, size_bytes: null });
        // The download is logged; the cases below count those rows from zero.
        await new Promise((r) => setTimeout(r, 100));
        await db('activity_logs').where({ event_id: evId }).delete();
      });

      it('renders an edited photo with its entry: the first one goes out before the second is drawn (issue 2619)', async () => {
        const small = await require('sharp')({ create: { width: 32, height: 24, channels: 3, background: { r: 200, g: 90, b: 40 } } }).jpeg().toBuffer();
        for (const key of ['editedA', 'editedB']) {
          await mkPhoto(key, evId, 'dl-stale', `dl-stale_${key}.jpg`, small, {
            size_bytes: small.length, media_type: 'image', processing_status: 'complete',
            edit_params: JSON.stringify({ v: 1, exposure: 0.5 }), edit_rev: 1, edit_applied_rev: 1,
          });
        }
        const photoEdits = require('../../src/services/photoEdits');
        const deliver = photoEdits.deliveredForArchive;
        let firstBytes;
        const bytesArrived = new Promise((resolve) => { firstBytes = resolve; });
        let renders = 0;
        let secondRenderSawBytes = null;
        const slow = jest.spyOn(photoEdits, 'deliveredForArchive').mockImplementation(async (row) => {
          renders += 1;
          if (renders === 2) {
            secondRenderSawBytes = await Promise.race([bytesArrived.then(() => true), new Promise((r) => setTimeout(() => r(false), 3000))]);
          }
          return deliver(row);
        });
        const server = http.createServer(app);
        await new Promise((r) => server.listen(0, '127.0.0.1', r));
        try {
          const status = await new Promise((resolve, reject) => {
            http.get({
              host: '127.0.0.1', port: server.address().port, path: `/api/v1/events/${evId}/photos/download`,
              headers: { Authorization: `Bearer ${readToken}` },
            }, (res) => {
              res.on('data', () => firstBytes());
              res.on('end', () => resolve(res.statusCode));
              res.on('error', reject);
            }).on('error', reject);
          });
          expect(status).toBe(200);
          expect(renders).toBe(2);
          expect(secondRenderSawBytes).toBe(true);
        } finally {
          slow.mockRestore();
          await new Promise((r) => server.close(r));
        }
        await new Promise((r) => setTimeout(r, 100));
        await db('activity_logs').where({ event_id: evId }).delete();
      });

      it('stats a row recorded as 0 bytes instead of trusting it', async () => {
        await mkPhoto('zero', evId, 'dl-stale', 'dl-stale_zero.jpg', crypto.randomBytes(128 * 1024), {
          size_bytes: 0,
        });
        const res = await get(`/api/v1/events/${evId}/photos/download`);
        expect(res.status).toBe(400);
        expect(json(res).code).toBe('ZIP_TOO_LARGE');
        expect(json(res).total_bytes).toBe(128 * 1024);
      });

      it('answers HEAD from the recorded sizes alone, without statting unsized rows', async () => {
        // Unsized and over the lowered cap on disk: GET stats it and refuses,
        // HEAD stays on the COUNT/SUM preflight and never touches storage.
        await mkPhoto('zeroHead', evId, 'dl-stale', 'dl-stale_zero_head.jpg', crypto.randomBytes(128 * 1024), {
          size_bytes: 0,
        });
        const storage = require('../../src/services/storage').getStorage();
        const stat = jest.spyOn(storage, 'stat');
        try {
          const head = await request(app)
            .head(`/api/v1/events/${evId}/photos/download`)
            .set('Authorization', `Bearer ${readToken}`);
          expect(head.status).toBe(200);
          expect(head.headers['content-type']).toBe('application/zip');
          expect(stat).not.toHaveBeenCalled();

          const res = await get(`/api/v1/events/${evId}/photos/download`);
          expect(res.status).toBe(400);
          expect(json(res).code).toBe('ZIP_TOO_LARGE');
          expect(stat).toHaveBeenCalled();
        } finally {
          stat.mockRestore();
        }
      });

      it('still refuses HEAD over the cap on recorded sizes', async () => {
        await mkPhoto('sizedBig', evId, 'dl-stale', 'dl-stale_sized.jpg', Buffer.alloc(0), {
          size_bytes: 128 * 1024,
        }, false);
        const head = await request(app)
          .head(`/api/v1/events/${evId}/photos/download`)
          .set('Authorization', `Bearer ${readToken}`);
        expect(head.status).toBe(400);
      });

      it('aborts the stream once the bytes actually sent pass the cap', async () => {
        // Recorded as 10 bytes, 256 KiB on disk: the preflight lets it through.
        await mkPhoto('stale', evId, 'dl-stale', 'dl-stale_big.jpg', crypto.randomBytes(256 * 1024), {
          size_bytes: 10,
        });
        const logger = require('../../src/utils/logger');
        const warn = jest.spyOn(logger, 'warn');
        const server = http.createServer(app);
        await new Promise((r) => server.listen(0, '127.0.0.1', r));
        const { port } = server.address();
        try {
          const outcome = await new Promise((resolve) => {
            const req = http.get({
              host: '127.0.0.1', port, path: `/api/v1/events/${evId}/photos/download`,
              headers: { Authorization: `Bearer ${readToken}` },
            }, (res) => {
              let received = 0;
              res.on('data', (c) => { received += c.length; });
              res.on('aborted', () => resolve({ status: res.statusCode, received, failed: true }));
              res.on('error', () => resolve({ status: res.statusCode, received, failed: true }));
              res.on('end', () => resolve({ status: res.statusCode, received, failed: !res.complete }));
            });
            req.on('error', () => resolve({ failed: true }));
          });
          expect(outcome.failed).toBe(true);
          expect(outcome.received || 0).toBeLessThan(256 * 1024);
          expect(warn).toHaveBeenCalledWith('v1 originals zip aborted', expect.objectContaining({
            eventId: evId, error: 'ZIP_TOO_LARGE', maxBytes: 64 * 1024,
          }));
          await new Promise((r) => setTimeout(r, 100));
          const zipRows = await db('activity_logs')
            .where({ event_id: evId, activity_type: 'api_photos_zip_downloaded' });
          expect(zipRows).toHaveLength(0);
        } finally {
          warn.mockRestore();
          await new Promise((r) => server.close(r));
        }
      });
    });

    it('answers 409 EVENT_ARCHIVED for an archived event', async () => {
      const res = await get(`/api/v1/events/${archivedEventId}/photos/download`);
      expect(res.status).toBe(409);
      expect(json(res).code).toBe('EVENT_ARCHIVED');
    });

    it('applies the same authorization chain', async () => {
      const noScope = await get(`/api/v1/events/${eventId}/photos/download`, noScopeToken);
      const noPerm = await get(`/api/v1/events/${editorEventId}/photos/download`, editorToken);
      const foreign = await get(`/api/v1/events/${eventId}/photos/download`, foreignAdminToken);
      expect(noScope.status).toBe(403);
      expect(noPerm.status).toBe(403);
      expect(foreign.status).toBe(403);
    });

    it('caps the archives one token builds at once and frees the slot on close', async () => {
      const { zipLimits } = require('../../src/routes/v1/events');
      const defaultConcurrency = zipLimits.maxConcurrentPerToken;
      zipLimits.maxConcurrentPerToken = 1;
      const evId = await mkEvent('dl-concurrency', superId);
      for (let i = 0; i < 2; i += 1) {
        await mkPhoto(`conc${i}`, evId, 'dl-concurrency', `dl-concurrency_${i}.jpg`, crypto.randomBytes(4 * 1024 * 1024));
      }
      const server = http.createServer(app);
      await new Promise((r) => server.listen(0, '127.0.0.1', r));
      const { port } = server.address();
      let held;
      try {
        // Hold one archive open: a 200 means the slot was taken, and a paused
        // reader keeps the handler parked on backpressure.
        await new Promise((resolve, reject) => {
          held = http.get({
            host: '127.0.0.1', port, path: `/api/v1/events/${evId}/photos/download`,
            headers: { Authorization: `Bearer ${readToken}` },
          }, (res) => {
            res.pause();
            if (res.statusCode !== 200) reject(new Error(`expected 200, got ${res.statusCode}`));
            else resolve();
          });
          held.on('error', (err) => (err.code === 'ECONNRESET' ? undefined : reject(err)));
        });

        const refused = await get(`/api/v1/events/${evId}/photos/download`);
        expect(refused.status).toBe(429);
        expect(json(refused).code).toBe('ZIP_CONCURRENCY');

        // HEAD builds nothing and is not held to the cap.
        const head = await request(app)
          .head(`/api/v1/events/${evId}/photos/download`)
          .set('Authorization', `Bearer ${readToken}`);
        expect(head.status).toBe(200);

        held.destroy();
        const after = await waitFor(async () => {
          const r = await get(`/api/v1/events/${evId}/photos/download?ids=${photos.conc0}`);
          return r.status === 200 ? r : null;
        });
        expect(Object.keys(await readZip(after.body))).toHaveLength(1);
      } finally {
        if (held) held.destroy();
        zipLimits.maxConcurrentPerToken = defaultConcurrency;
        await new Promise((r) => server.close(r));
      }
    });

    it('survives a client that hangs up mid-archive', async () => {
      // Big enough that the archive is still streaming when the socket dies.
      for (let i = 0; i < 4; i += 1) {
        await mkPhoto(`big${i}`, otherEventId, 'dl-other', `dl-other_big_${i}.jpg`, crypto.randomBytes(4 * 1024 * 1024));
      }
      const server = http.createServer(app);
      await new Promise((r) => server.listen(0, '127.0.0.1', r));
      const { port } = server.address();
      try {
        await new Promise((resolve, reject) => {
          const req = http.get({
            host: '127.0.0.1', port, path: `/api/v1/events/${otherEventId}/photos/download`,
            headers: { Authorization: `Bearer ${readToken}` },
          }, (res) => {
            if (res.statusCode !== 200) {
              req.destroy();
              reject(new Error(`expected 200, got ${res.statusCode}`));
              return;
            }
            res.once('data', () => { req.destroy(); resolve(); });
          });
          req.on('error', (err) => (err.code === 'ECONNRESET' ? resolve() : reject(err)));
        });
        await new Promise((r) => setTimeout(r, 200));

        // The process and the route are still healthy afterwards.
        const after = await get(`/api/v1/events/${eventId}/photos/${photos.png}/download`);
        expect(after.status).toBe(200);
        const zipRows = await db('activity_logs')
          .where({ event_id: otherEventId, activity_type: 'api_photos_zip_downloaded' });
        expect(zipRows).toHaveLength(0);
      } finally {
        await new Promise((r) => server.close(r));
      }
    });
  });
});
