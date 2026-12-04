/**
 * ZIP entries carry the shot time (issue 2617).
 *
 * Every entry used to carry the moment the archive was built, so an unpacked
 * gallery sorted by nothing in a file manager. A ZIP entry's time has no zone
 * and unzip tools show it as it is, so it is the wall clock the camera showed:
 * captured_at_wall, else captured_at in the server's zone, else the upload
 * time in that zone. Read straight from the central directory, so the zone
 * jest runs in plays no part.
 */
const crypto = require('crypto');
const path = require('path');
const { PassThrough } = require('stream');
const request = require('supertest');
const express = require('express');
const jwt = require('jsonwebtoken');
const sharp = require('sharp');

const { bootCrmDb, seedMinimal } = require('./helpers/crmDb');

// Entry name -> DOS date/time as 'YYYY-MM-DDTHH:MM:SS', from the central directory.
function zipEntryTimes(buffer) {
  const eocd = buffer.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  const count = buffer.readUInt16LE(eocd + 10);
  let offset = buffer.readUInt32LE(eocd + 16);
  const pad = (n) => String(n).padStart(2, '0');
  const times = {};
  for (let i = 0; i < count; i += 1) {
    const time = buffer.readUInt16LE(offset + 12);
    const date = buffer.readUInt16LE(offset + 14);
    const nameLength = buffer.readUInt16LE(offset + 28);
    const extraLength = buffer.readUInt16LE(offset + 30);
    const commentLength = buffer.readUInt16LE(offset + 32);
    const name = buffer.toString('utf8', offset + 46, offset + 46 + nameLength);
    times[name] = `${(date >> 9) + 1980}-${pad((date >> 5) & 0x0f)}-${pad(date & 0x1f)}`
      + `T${pad(time >> 11)}:${pad((time >> 5) & 0x3f)}:${pad((time & 0x1f) * 2)}`;
    offset += 46 + nameLength + extraLength + commentLength;
  }
  return times;
}

const collect = (res, cb) => {
  const chunks = [];
  res.on('data', (chunk) => chunks.push(chunk));
  res.on('end', () => cb(null, Buffer.concat(chunks)));
};

// An instant as the wall clock it shows in this process's zone.
const serverWall = (iso) => {
  const d = new Date(iso);
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
    + `T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
};

// Even seconds: a ZIP time has a resolution of two.
const PHOTOS = [
  // The camera clock as written wins over the instant (here an hour apart,
  // as after a server TZ change), and its recorded offset is dropped.
  { filename: 'camera.jpg', captured_at: '2025-06-01T06:45:04.000Z', captured_at_wall: '2025-06-01T09:45:04+02:00', uploaded_at: '2026-01-01T10:00:00.000Z' },
  { filename: 'instant.jpg', captured_at: '2024-12-24T17:00:10.000Z', captured_at_wall: '', uploaded_at: '2026-01-01T10:00:00.000Z' },
  { filename: 'upload.jpg', captured_at: null, captured_at_wall: null, uploaded_at: '2023-03-04T05:06:08.000Z' },
];
// An imported file without any capture time keeps the file's own mtime, as
// archiver wrote it for a file it read itself (its UTC fields), on every path:
// a streamed original, a rendered copy, the prebuilt archive. Its uploaded_at
// is only the import time.
const EXTERNAL_MTIME = '2020-02-03T04:05:06.000Z';
const EXPECTED = {
  'camera.jpg': '2025-06-01T09:45:04',
  'instant.jpg': serverWall('2024-12-24T17:00:10.000Z'),
  'upload.jpg': serverWall('2023-03-04T05:06:08.000Z'),
  'external.jpg': '2020-02-03T04:05:06',
};

describe('ZIP entry dates (issue 2617)', () => {
  let db; let cleanup; let app; let storage;
  let sequence = 0;
  const idOf = (rows) => rows[0]?.id ?? rows[0];

  let mediaRoot;

  beforeAll(async () => {
    mediaRoot = await require('fs').promises.mkdtemp(path.join(require('os').tmpdir(), 'picpeak-zip-dates-media-'));
    process.env.EXTERNAL_MEDIA_ROOT = mediaRoot;
    ({ db, cleanup } = await bootCrmDb());
    await seedMinimal(db);
    storage = require('../../src/services/storage').getStorage();
    app = express();
    app.use(express.json());
    app.use('/api/gallery', require('../../src/routes/gallery'));
  }, 120000);

  afterAll(async () => {
    await Promise.all(require('../../src/services/downloadJobService').liveBuilds.values());
    await require('../../src/services/downloadZipService').stop();
    if (cleanup) await cleanup();
    await require('fs').promises.rm(mediaRoot, { recursive: true, force: true });
  });

  // resolution: 'original' streams the stored bytes, a box renders a copy.
  async function fixture(resolution, rows = PHOTOS) {
    const slug = `zip-dates-${++sequence}`;
    const id = idOf(await db('events').insert({
      slug, event_type: 'wedding', event_name: slug, event_date: '2026-08-01',
      host_email: 'host@example.com', admin_email: 'admin@example.com', password_hash: 'x',
      share_link: `/gallery/${slug}/share`, share_token: crypto.randomBytes(24).toString('hex'),
      expires_at: new Date(Date.now() + 864e5).toISOString(),
      is_active: 1, is_archived: 0, is_draft: 0, allow_downloads: 1,
      download_standard_resolution: resolution, download_resolution_picker_enabled: 0,
      created_at: new Date().toISOString(),
    }).returning('id'));
    const image = await sharp({ create: { width: 1600, height: 1200, channels: 3, background: '#689abc' } }).jpeg().toBuffer();
    const ids = [];
    for (const photo of rows) {
      const key = `events/active/${slug}/individual/${photo.filename}`;
      await storage.put(key, image);
      ids.push(idOf(await db('photos').insert({
        event_id: id, path: key, type: 'individual', media_type: 'image', mime_type: 'image/jpeg',
        // A row may say it is a video; the bytes do not matter to the date.
        size_bytes: image.length, source_origin: 'managed', ...photo,
      }).returning('id')));
    }
    // The imported file: on the mount, mtime set, no capture time, imported today.
    const externalFile = path.join(mediaRoot, slug, 'external.jpg');
    await require('fs').promises.mkdir(path.dirname(externalFile), { recursive: true });
    await require('fs').promises.writeFile(externalFile, image);
    await require('fs').promises.utimes(externalFile, new Date(EXTERNAL_MTIME), new Date(EXTERNAL_MTIME));
    ids.push(idOf(await db('photos').insert({
      event_id: id, path: `${slug}/external.jpg`, filename: 'external.jpg', type: 'individual', media_type: 'image',
      mime_type: 'image/jpeg', size_bytes: image.length, source_origin: 'external', external_relpath: `${slug}/external.jpg`,
      captured_at: null, captured_at_wall: null, uploaded_at: new Date().toISOString(),
    }).returning('id')));
    const event = await db('events').where({ id }).first();
    const token = jwt.sign(
      { eventId: event.id, eventSlug: event.slug, type: 'gallery', accessLevel: 'client' },
      process.env.JWT_SECRET,
      { expiresIn: '1h', issuer: 'picpeak-auth' },
    );
    return { event, ids, token };
  }

  describe.each(['original', '800x600'])('at resolution %s', (resolution) => {
    it('download-all', async () => {
      const { event, token } = await fixture(resolution);
      const res = await request(app).get(`/api/gallery/${event.slug}/download-all`)
        .set('Authorization', `Bearer ${token}`).buffer(true).parse(collect);
      expect(res.status).toBe(200);
      expect(zipEntryTimes(res.body)).toEqual(EXPECTED);
    });

    it('download-selected', async () => {
      const { event, ids, token } = await fixture(resolution);
      const res = await request(app).post(`/api/gallery/${event.slug}/download-selected`)
        .set('Authorization', `Bearer ${token}`).send({ photo_ids: ids }).buffer(true).parse(collect);
      expect(res.status).toBe(200);
      expect(zipEntryTimes(res.body)).toEqual(EXPECTED);
    });

    it('the prebuilt download-all archive', async () => {
      const { event } = await fixture(resolution);
      const downloadZipService = require('../../src/services/downloadZipService');
      const built = await downloadZipService.generateZip(event.id);
      expect(built.success).toBe(true);
      const zip = await new Promise((resolve, reject) => {
        storage.get(built.key).then((stream) => {
          const chunks = [];
          stream.on('data', (c) => chunks.push(c));
          stream.on('end', () => resolve(Buffer.concat(chunks)));
          stream.on('error', reject);
        }, reject);
      });
      expect(zipEntryTimes(zip)).toEqual(EXPECTED);
    });

    it('a background download job', async () => {
      const { event, ids, token } = await fixture(resolution);
      const jobs = require('../../src/services/downloadJobService');
      const created = await request(app).post(`/api/gallery/${event.slug}/download-jobs`)
        .set('Authorization', `Bearer ${token}`).send({ photo_ids: ids });
      expect(created.status).toBe(202);
      const job = await jobs.getStatus(created.body.token);
      await jobs.liveBuilds.get(job.id);
      const ready = await jobs.getStatus(job.token);
      expect(ready.status).toBe('ready');
      const zip = await require('fs').promises.readFile(path.join(process.env.STORAGE_PATH, ready.zip_path));
      expect(zipEntryTimes(zip)).toEqual(EXPECTED);
    });
  });

  it('a transfer archive', async () => {
    const { ids } = await fixture('original');
    const now = new Date().toISOString();
    const transferId = idOf(await db('transfers').insert({
      token: crypto.randomBytes(32).toString('hex'), title: 'dates',
      expires_at: new Date(Date.now() + 864e5).toISOString(), download_count: 0,
      is_active: 1, grace_days: 7, allow_uploads: 0, delivery_method: 'link',
      created_at: now, updated_at: now,
    }).returning('id'));
    await db('transfer_files').insert(ids.map((photoId, i) => ({ transfer_id: transferId, photo_id: photoId, sort_order: i })));

    const res = new PassThrough();
    res.setHeader = () => {};
    const chunks = [];
    res.on('data', (c) => chunks.push(c));
    const ended = new Promise((resolve) => res.on('end', resolve));
    const { streamTransferArchive } = require('../../src/services/transferService');
    expect(await streamTransferArchive({ id: transferId, title: 'dates' }, res)).toBe(4);
    await ended;
    expect(zipEntryTimes(Buffer.concat(chunks))).toEqual(EXPECTED);
  });
  // A video's captured_at is a real instant (issue 2705): its entry shows the
  // recording's own clock where the file carried one, else the instant in
  // the studio's zone, else in the server's. Photos are unchanged.
  describe('videos (issue 2705)', () => {
    const video = { type: 'individual', media_type: 'video', mime_type: 'video/quicktime', uploaded_at: '2026-07-01T10:00:00.000Z' };
    const ROWS = [
      { ...video, filename: 'iphone.mov', captured_at: '2026-06-14T20:00:00.000Z', captured_at_wall: '2026-06-14T14:00:00-06:00' },
      { ...video, filename: 'utc.mp4', mime_type: 'video/mp4', captured_at: '2026-06-14T20:00:00.000Z', captured_at_wall: '' },
      // Marked a video by its mime type alone, media_type left at 'image'.
      { ...video, filename: 'watched.mp4', media_type: 'image', mime_type: 'video/mp4', captured_at: '2026-06-14T21:00:00.000Z', captured_at_wall: null },
      { filename: 'photo.jpg', captured_at: '2026-06-14T20:00:00.000Z', captured_at_wall: '', uploaded_at: '2026-07-01T10:00:00.000Z' },
    ];
    const inStudioZone = {
      'iphone.mov': '2026-06-14T14:00:00',
      'utc.mp4': '2026-06-14T14:00:00',
      'watched.mp4': '2026-06-14T15:00:00',
      'photo.jpg': serverWall('2026-06-14T20:00:00.000Z'),
      // The fixture's undated imported file keeps its mtime alongside.
      'external.jpg': '2020-02-03T04:05:06',
    };
    const setStudioZone = (timezone) => db('business_profile').where({ id: 1 }).update({ timezone });
    afterEach(() => setStudioZone(null));

    const zipOf = async (key) => new Promise((resolve, reject) => {
      storage.get(key).then((stream) => {
        const chunks = [];
        stream.on('data', (c) => chunks.push(c));
        stream.on('end', () => resolve(Buffer.concat(chunks)));
        stream.on('error', reject);
      }, reject);
    });

    it('download-all, download-selected, the prebuilt archive, a job and a transfer use the studio zone', async () => {
      await setStudioZone('America/Denver');
      const { event, ids, token } = await fixture('original', ROWS);

      const all = await request(app).get(`/api/gallery/${event.slug}/download-all`)
        .set('Authorization', `Bearer ${token}`).buffer(true).parse(collect);
      expect(zipEntryTimes(all.body)).toEqual(inStudioZone);

      const selected = await request(app).post(`/api/gallery/${event.slug}/download-selected`)
        .set('Authorization', `Bearer ${token}`).send({ photo_ids: ids }).buffer(true).parse(collect);
      expect(zipEntryTimes(selected.body)).toEqual(inStudioZone);

      const built = await require('../../src/services/downloadZipService').generateZip(event.id);
      expect(built.success).toBe(true);
      expect(zipEntryTimes(await zipOf(built.key))).toEqual(inStudioZone);

      const jobs = require('../../src/services/downloadJobService');
      const created = await request(app).post(`/api/gallery/${event.slug}/download-jobs`)
        .set('Authorization', `Bearer ${token}`).send({ photo_ids: ids });
      expect(created.status).toBe(202);
      const job = await jobs.getStatus(created.body.token);
      await jobs.liveBuilds.get(job.id);
      const ready = await jobs.getStatus(job.token);
      expect(ready.status).toBe('ready');
      expect(zipEntryTimes(await require('fs').promises.readFile(path.join(process.env.STORAGE_PATH, ready.zip_path))))
        .toEqual(inStudioZone);

      const now = new Date().toISOString();
      const transferId = idOf(await db('transfers').insert({
        token: crypto.randomBytes(32).toString('hex'), title: 'video dates',
        expires_at: new Date(Date.now() + 864e5).toISOString(), download_count: 0,
        is_active: 1, grace_days: 7, allow_uploads: 0, delivery_method: 'link',
        created_at: now, updated_at: now,
      }).returning('id'));
      await db('transfer_files').insert(ids.map((photoId, i) => ({ transfer_id: transferId, photo_id: photoId, sort_order: i })));
      const res = new PassThrough();
      res.setHeader = () => {};
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      const ended = new Promise((resolve) => res.on('end', resolve));
      await require('../../src/services/transferService').streamTransferArchive({ id: transferId, title: 'video dates' }, res);
      await ended;
      expect(zipEntryTimes(Buffer.concat(chunks))).toEqual(inStudioZone);
    });

    it('falls back to the server zone for a UTC-only clip without a studio zone', async () => {
      const { event, token } = await fixture('original', ROWS);
      const all = await request(app).get(`/api/gallery/${event.slug}/download-all`)
        .set('Authorization', `Bearer ${token}`).buffer(true).parse(collect);
      expect(zipEntryTimes(all.body)).toEqual({
        'iphone.mov': '2026-06-14T14:00:00',
        'utc.mp4': serverWall('2026-06-14T20:00:00.000Z'),
        'watched.mp4': serverWall('2026-06-14T21:00:00.000Z'),
        'photo.jpg': serverWall('2026-06-14T20:00:00.000Z'),
        'external.jpg': '2020-02-03T04:05:06',
      });
    });
  });
});
