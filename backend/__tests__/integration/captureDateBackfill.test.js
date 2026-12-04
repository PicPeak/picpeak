/**
 * Backfilling captured_at on a library imported before #1172.
 *
 * The point of the endpoint, rather than a migration: it resolves originals
 * through resolvePhotoFilePath, which is the only path that reaches an
 * external row. The thumbnail regenerator resolves under
 * storage/events/active/<photo.path>, which never exists for those (#1129) —
 * so it cannot be the model.
 */

const fs = require('fs');
const path = require('path');
const os = require('os');
const express = require('express');
const request = require('supertest');
const sharp = require('sharp');
const jpegBehindSegments = require('../helpers/jpegBehindSegments');

describe('capture date backfill (#1172)', () => {
  let tmpDir; let db; let app; let mediaRoot; let probe;

  const writeJpegWithExif = async (abs, iso) => {
    await fs.promises.mkdir(path.dirname(abs), { recursive: true });
    const d = new Date(iso);
    const pad = (n) => String(n).padStart(2, '0');
    const exifDate = `${d.getUTCFullYear()}:${pad(d.getUTCMonth() + 1)}:${pad(d.getUTCDate())} `
      + `${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}`;
    await sharp({ create: { width: 60, height: 40, channels: 3, background: { r: 9, g: 9, b: 9 } } })
      .withExif({ IFD2: { DateTimeOriginal: exifDate } }).jpeg().toFile(abs);
  };

  const settle = async () => { for (let i = 0; i < 60; i++) { await new Promise((r) => setTimeout(r, 50)); const s = await status(); if (!s.body.isRunning) return s; } throw new Error('backfill did not settle'); };
  const status = () => request(app).get('/api/admin/photos/repair-capture-dates/status');
  // The job reports done before it drops the archives: wait for all of it.
  const finished = async () => {
    const settled = await settle();
    await require('../../src/services/activeApplicationWork').drain();
    return settled;
  };

  beforeAll(async () => {
    tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'picpeak-capfill-'));
    mediaRoot = path.join(tmpDir, 'media');
    await fs.promises.mkdir(mediaRoot, { recursive: true });

    process.env.NODE_ENV = 'test';
    process.env.TEST_DATABASE_PATH = path.join(tmpDir, 'data', 'db.sqlite');
    await fs.promises.mkdir(path.dirname(process.env.TEST_DATABASE_PATH), { recursive: true });
    process.env.STORAGE_PATH = path.join(tmpDir, 'storage');
    process.env.EXTERNAL_MEDIA_ROOT = mediaRoot;
    process.env.JWT_SECRET = process.env.JWT_SECRET || 'capfill-secret';

    jest.resetModules();
    jest.doMock('../../src/middleware/auth', () => ({
      adminAuth: (req, _res, next) => { req.admin = { id: 1, username: 'tester', roleName: 'admin' }; next(); },
    }));
    jest.doMock('../../src/middleware/permissions', () => ({
      requirePermission: () => (_req, _res, next) => next(),
    }));
    jest.doMock('../../src/utils/logger', () => ({
      debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn(),
    }));
    // ffprobe is stood in for; the tags it reports go through the real reader.
    probe = jest.fn();
    jest.doMock('../../src/services/mediaProcessService', () => ({
      ...jest.requireActual('../../src/services/mediaProcessService'),
      probeVideo: (...args) => probe(...args),
    }));

    ({ db } = await require('./helpers/crmDb').bootCrmDb());

    app = express();
    app.use(express.json());
    app.use('/api/admin/photos', require('../../src/routes/adminPhotoDimensions'));
  }, 180000);

  afterAll(async () => {
    if (db) await db.destroy?.();
    await fs.promises.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  });

  async function seed({ relpath, exifIso, writeFile = true, archived = false }) {
    await db('photos').del();
    await db('events').del();
    const [e] = await db('events').insert({
      slug: 'capfill', event_type: 'wedding', event_name: 'capfill', event_date: '2026-01-01',
      host_email: 'h@example.com', admin_email: 'a@example.com', password_hash: 'x',
      share_link: `capfill-${Math.random()}`, expires_at: new Date().toISOString(),
      source_mode: 'reference', external_path: 'trip', is_archived: archived,
    }).returning('id');
    const eventId = typeof e === 'object' ? e.id : e;
    if (writeFile) await writeJpegWithExif(path.join(mediaRoot, 'trip', relpath), exifIso);
    const [p] = await db('photos').insert({
      event_id: eventId, filename: path.basename(relpath), path: `capfill/${path.basename(relpath)}`,
      // Root-relative, as this branch stores it (#1163) — the file lives at
      // <mediaRoot>/trip/<relpath>.
      type: 'individual', source_origin: 'external', external_relpath: `trip/${relpath}`,
      uploaded_at: new Date().toISOString(), captured_at: null,
    }).returning('id');
    return { eventId, photoId: typeof p === 'object' ? p.id : p };
  }

  it('fills captured_at for an external photo the thumbnail regenerator cannot reach', async () => {
    const { photoId } = await seed({ relpath: 'a.jpg', exifIso: '2026-06-01T09:45:03Z' });

    const res = await request(app).post('/api/admin/photos/repair-capture-dates');
    expect(res.status).toBe(200);
    expect(res.body.count).toBe(1);
    const done = await settle();

    expect(done.body.lastResult.success).toBe(1);
    expect((await db('photos').where({ id: photoId }).first()).captured_at).toBeTruthy();
  });

  it('stores the camera clock as written with the date it fills (issue 2305)', async () => {
    // 02:30 on the spring-forward day: no such time in Europe/Berlin, so
    // captured_at moves an hour there. The wall clock keeps the camera digits.
    const { photoId } = await seed({ relpath: 'gap.jpg', exifIso: '2026-03-29T02:30:00Z' });

    await request(app).post('/api/admin/photos/repair-capture-dates');
    await settle();

    const row = await db('photos').where({ id: photoId }).first();
    expect(row.captured_at).toBeTruthy();
    expect(row.captured_at_wall).toBe('2026-03-29T02:30:00');
  });

  it('reads the camera clock for a photo dated before it existed, and only once (issue 2305)', async () => {
    const { photoId } = await seed({ relpath: 'old.jpg', exifIso: '2026-03-29T02:30:00Z' });
    const dated = '2026-03-29T01:30:00.000Z';
    await db('photos').where({ id: photoId }).update({ captured_at: dated, exif_json: '{}' });
    expect((await status()).body.pending).toBe(1);

    const res = await request(app).post('/api/admin/photos/repair-capture-dates');
    expect(res.body.count).toBe(1);
    const done = await settle();

    const row = await db('photos').where({ id: photoId }).first();
    expect(row.captured_at_wall).toBe('2026-03-29T02:30:00');
    // The date it already had is left alone.
    expect(new Date(row.captured_at).toISOString()).toBe(dated);
    expect(done.body.lastResult).toMatchObject({ wallClock: 1, success: 0, failed: 0 });
    expect((await request(app).post('/api/admin/photos/repair-capture-dates')).body.count).toBe(0);
  });

  it('marks a dated photo whose file carries no camera clock, so it is not read again (issue 2305)', async () => {
    // Dated some other way (a guest upload dated by the browser).
    const { photoId } = await seed({ relpath: 'nodate.jpg', exifIso: '2026-06-01T09:45:03Z', writeFile: false });
    await sharp({ create: { width: 40, height: 30, channels: 3, background: { r: 1, g: 1, b: 1 } } })
      .jpeg().toFile(path.join(mediaRoot, 'trip', 'nodate.jpg'));
    await db('photos').where({ id: photoId }).update({ captured_at: '2026-06-01T09:45:03.000Z', exif_json: '{}' });

    await request(app).post('/api/admin/photos/repair-capture-dates');
    await settle();

    expect((await db('photos').where({ id: photoId }).first()).captured_at_wall).toBe('');
    expect((await request(app).post('/api/admin/photos/repair-capture-dates')).body.count).toBe(0);
  });

  it('drops the gallery\'s prebuilt archive once it has dated a photo (issue 2617)', async () => {
    // The archive dates its entries by capture time; one built before the
    // backfill carries the upload time for these photos.
    const zips = require('../../src/services/downloadZipService');
    const invalidate = jest.spyOn(zips, 'invalidate').mockImplementation(() => {});
    try {
      const { eventId } = await seed({ relpath: 'zipped.jpg', exifIso: '2026-06-01T09:45:03Z' });
      await db('events').where({ id: eventId }).update({ download_zip_path: 'events/active/capfill/.download-cache/all.zip' });
      await request(app).post('/api/admin/photos/repair-capture-dates');
      await finished();
      expect(invalidate).toHaveBeenCalledWith(eventId);

      // A pass that dates nothing leaves the archive alone.
      invalidate.mockClear();
      const plain = await seed({ relpath: 'undated.jpg', exifIso: '2026-06-01T09:45:03Z', writeFile: false });
      await sharp({ create: { width: 40, height: 30, channels: 3, background: { r: 1, g: 1, b: 1 } } })
        .jpeg().toFile(path.join(mediaRoot, 'trip', 'undated.jpg'));
      await db('events').where({ id: plain.eventId }).update({ download_zip_path: 'events/active/capfill/.download-cache/all.zip' });
      await request(app).post('/api/admin/photos/repair-capture-dates');
      await finished();
      expect(invalidate).not.toHaveBeenCalled();
    } finally {
      invalidate.mockRestore();
    }
  });

  it('drops the archive for a camera clock only when it moves an entry date (issue 2617)', async () => {
    // A zip entry shows photoWallClock: the camera clock, else captured_at in
    // the server's zone. Writing '' (no clock in the file) or a clock that
    // reads as the server-zone time already shown changes no entry.
    const zips = require('../../src/services/downloadZipService');
    const invalidate = jest.spyOn(zips, 'invalidateIfBuilt').mockResolvedValue();
    const local = (y, mo, d, h, mi, s) => new Date(y, mo - 1, d, h, mi, s).toISOString();
    try {
      // No camera clock in the file.
      const bare = await seed({ relpath: 'bare.jpg', exifIso: '2026-06-01T09:45:03Z', writeFile: false });
      await fs.promises.mkdir(path.join(mediaRoot, 'trip'), { recursive: true });
      await sharp({ create: { width: 40, height: 30, channels: 3, background: { r: 1, g: 1, b: 1 } } })
        .jpeg().toFile(path.join(mediaRoot, 'trip', 'bare.jpg'));
      await db('photos').where({ id: bare.photoId }).update({ captured_at: local(2026, 6, 1, 9, 45, 3), exif_json: '{}' });
      await request(app).post('/api/admin/photos/repair-capture-dates');
      await finished();
      expect((await db('photos').where({ id: bare.photoId }).first()).captured_at_wall).toBe('');
      expect(invalidate).not.toHaveBeenCalled();

      // A camera clock the server zone already showed.
      const same = await seed({ relpath: 'same.jpg', exifIso: '2026-06-01T09:45:03Z' });
      await db('photos').where({ id: same.photoId }).update({ captured_at: local(2026, 6, 1, 9, 45, 3), exif_json: '{}' });
      await request(app).post('/api/admin/photos/repair-capture-dates');
      await finished();
      expect((await db('photos').where({ id: same.photoId }).first()).captured_at_wall).toBe('2026-06-01T09:45:03');
      expect(invalidate).not.toHaveBeenCalled();

      // A camera clock that differs from it.
      const moved = await seed({ relpath: 'moved.jpg', exifIso: '2026-06-01T09:45:03Z' });
      await db('photos').where({ id: moved.photoId }).update({ captured_at: local(2026, 6, 1, 11, 45, 3), exif_json: '{}' });
      await request(app).post('/api/admin/photos/repair-capture-dates');
      await finished();
      expect(invalidate).toHaveBeenCalledWith(moved.eventId);
    } finally {
      invalidate.mockRestore();
    }
  });

  it('drops the archive for the dates of a run that aborts (issue 2617)', async () => {
    const zips = require('../../src/services/downloadZipService');
    const logger = require('../../src/utils/logger');
    const invalidate = jest.spyOn(zips, 'invalidateIfBuilt').mockResolvedValue();
    try {
      const { eventId, photoId } = await seed({ relpath: 'aborted.jpg', exifIso: '2026-06-01T09:45:03Z' });
      // A second, managed photo whose original is gone fails its read; a log
      // sink that throws on that error takes the whole run down with it.
      await db('photos').insert({
        event_id: eventId, filename: 'gone.jpg', path: 'capfill/gone.jpg', type: 'individual',
        uploaded_at: new Date().toISOString(), captured_at: null,
      });
      logger.error.mockImplementationOnce(() => { throw new Error('log sink down'); });

      await request(app).post('/api/admin/photos/repair-capture-dates');
      const done = await finished();

      expect(done.body.lastResult.error).toBe('log sink down');
      expect((await db('photos').where({ id: photoId }).first()).captured_at).toBeTruthy();
      expect(invalidate).toHaveBeenCalledWith(eventId);
    } finally {
      invalidate.mockRestore();
    }
  });

  it('reads the camera details again for a photo it dates that was stored without any (issue 2617)', async () => {
    // What an upload left behind while the EXIF segment sat past the reader's
    // window: no date, and '{}' as the final answer for the camera details.
    const { photoId } = await seed({ relpath: 'late-exif.jpg', exifIso: '2025-06-01T09:45:03Z', writeFile: false });
    await fs.promises.writeFile(path.join(mediaRoot, 'trip', 'late-exif.jpg'), await jpegBehindSegments(16));
    await db('photos').where({ id: photoId }).update({ exif_json: '{}', captured_at_wall: '' });

    await request(app).post('/api/admin/photos/repair-capture-dates');
    const done = await settle();

    const row = await db('photos').where({ id: photoId }).first();
    expect(row.captured_at).toBeTruthy();
    expect(row.captured_at_wall).toBe('2025-06-01T09:45:03+02:00');
    expect(JSON.parse(row.exif_json)).toEqual({ make: 'Canon', model: 'Canon EOS R5' });
    expect(done.body.lastResult).toMatchObject({ success: 1, exif: 1, failed: 0 });
  });

  it('leaves details alone that changed while it was reading', async () => {
    const { photoId } = await seed({ relpath: 'late-exif-raced.jpg', exifIso: '2025-06-01T09:45:03Z', writeFile: false });
    await fs.promises.writeFile(path.join(mediaRoot, 'trip', 'late-exif-raced.jpg'), await jpegBehindSegments(16));
    await db('photos').where({ id: photoId }).update({ exif_json: '{}', captured_at_wall: '' });

    await request(app).post('/api/admin/photos/repair-capture-dates');
    // Another writer got there first: its details are not '{}' any more.
    await db('photos').where({ id: photoId }).update({ exif_json: '{"make":"Nikon"}' });
    const done = await settle();

    expect((await db('photos').where({ id: photoId }).first()).exif_json).toBe('{"make":"Nikon"}');
    expect(done.body.lastResult.exif).toBe(0);
  });

  it('writes nothing from a read of a photo a rescan replaced in place meanwhile', async () => {
    // Same path and filename, new bytes: the rescan records the new size and
    // mtime and, as its own read failed, leaves the capture fields NULL.
    const { photoId } = await seed({ relpath: 'swapped.jpg', exifIso: '2026-06-01T09:45:03Z' });
    await db('photos').where({ id: photoId }).update({ size_bytes: 100, source_mtime_ms: 1000 });
    const imageProcessor = require('../../src/services/imageProcessor');
    const original = imageProcessor.extractCapture;
    const read = jest.spyOn(imageProcessor, 'extractCapture').mockImplementation(async (localPath) => {
      await db('photos').where({ id: photoId })
        .update({ size_bytes: 200, source_mtime_ms: 2000, captured_at: null, captured_at_wall: null, exif_json: null });
      return original(localPath);
    });
    try {
      await request(app).post('/api/admin/photos/repair-capture-dates');
      const done = await settle();

      const row = await db('photos').where({ id: photoId }).first();
      expect(row.captured_at).toBeNull();
      expect(row.captured_at_wall).toBeNull();
      expect(row.exif_json).toBeNull();
      expect(done.body.lastResult).toMatchObject({ success: 0, skipped: 1, exif: 0 });
    } finally {
      read.mockRestore();
    }
  });

  it('counts a photo with no EXIF separately from a failure', async () => {
    // "The mount is broken" and "these files carry no date" need different
    // answers from an operator, so they are not the same number.
    await db('photos').del(); await db('events').del();
    const { photoId } = await seed({ relpath: 'plain.jpg', exifIso: '2026-06-01T09:45:03Z', writeFile: false });
    await sharp({ create: { width: 40, height: 30, channels: 3, background: { r: 1, g: 1, b: 1 } } })
      .jpeg().toFile(path.join(mediaRoot, 'trip', 'plain.jpg'));

    await request(app).post('/api/admin/photos/repair-capture-dates');
    const done = await settle();

    expect(done.body.lastResult).toMatchObject({ success: 0, noExif: 1, failed: 0 });
    expect((await db('photos').where({ id: photoId }).first()).captured_at).toBeNull();
  });

  it('counts an unreachable original as a failure, not as missing EXIF', async () => {
    await seed({ relpath: 'gone.jpg', exifIso: '2026-06-01T09:45:03Z', writeFile: false });

    await request(app).post('/api/admin/photos/repair-capture-dates');
    const done = await settle();

    expect(done.body.lastResult).toMatchObject({ success: 0, noExif: 0, failed: 1 });
  });

  it('reports nothing to do once every photo has a date', async () => {
    const { photoId } = await seed({ relpath: 'b.jpg', exifIso: '2026-06-02T09:00:00Z' });
    // And its camera details read: the job fills those too (issue 1733, D1).
    // And its camera clock (issue 2305).
    await db('photos').where({ id: photoId }).update({ captured_at: new Date().toISOString(), exif_json: '{}', captured_at_wall: '' });

    const res = await request(app).post('/api/admin/photos/repair-capture-dates');

    expect(res.body.count).toBe(0);
    expect((await status()).body.withoutCaptureDate).toBe(0);
  });

  it('skips a watcher-imported video, which carries media_type "image"', async () => {
    // fileWatcher.processNewPhoto sets type='video' and a video/* mime but
    // never media_type (fileWatcher.js:128-130), so the row keeps the 'image'
    // default from migration 048. Filtering on media_type alone queued it every
    // run: extractCaptureDate returns null for a video, captured_at stays null,
    // and the backlog never cleared.
    // A video is read for its recording clock only, once (issue 2705); this
    // one has been ('').
    const { eventId } = await seed({ relpath: 'clip.jpg', exifIso: '2026-06-01T09:45:03Z', writeFile: false });
    await db('photos').del();
    await db('photos').insert({
      event_id: eventId, filename: 'clip.mp4', path: 'capfill/clip.mp4',
      type: 'video', media_type: 'image', mime_type: 'video/mp4',
      source_origin: 'external', external_relpath: 'trip/clip.mp4',
      uploaded_at: new Date().toISOString(), captured_at: null, captured_at_wall: '',
    });

    const res = await request(app).post('/api/admin/photos/repair-capture-dates');
    expect(res.body.count).toBe(0);

    const s = await status();
    // And it is not counted as a permanent backlog either.
    expect(s.body.total).toBe(0);
    expect(s.body.withoutCaptureDate).toBe(0);
  });

  it('never reports more dated photos than it has photos', async () => {
    // Both counts come from one aggregate; as two queries an import committing
    // between them produced withCaptureDate > total and a negative backlog.
    const { photoId } = await seed({ relpath: 'counted.jpg', exifIso: '2026-06-05T08:00:00Z' });
    await db('photos').where({ id: photoId }).update({ captured_at: new Date().toISOString() });

    const s = await status();
    expect(s.body.total).toBe(1);
    expect(s.body.withCaptureDate).toBe(1);
    expect(s.body.withoutCaptureDate).toBe(0);
    expect(s.body.withoutCaptureDate).toBeGreaterThanOrEqual(0);
  });

  it('skips archived events instead of failing them on every run', async () => {
    // Archiving deletes the originals and keeps the rows, so an archived photo
    // can never get a date. Counting it would fail it every pass and leave the
    // status endpoint permanently reporting a backlog.
    await seed({ relpath: 'archived.jpg', exifIso: '2026-06-04T09:00:00Z', archived: true });

    const res = await request(app).post('/api/admin/photos/repair-capture-dates');

    expect(res.body.count).toBe(0);
    const s = await status();
    expect(s.body.total).toBe(0);
    expect(s.body.withoutCaptureDate).toBe(0);
    expect(s.body.isRunning).toBe(false);
  });

  it('does not overwrite a date written while it was running', async () => {
    // whereNull on the update: an import or a replacement finishing mid-run has
    // already written a better value than this pass would.
    const { photoId } = await seed({ relpath: 'c.jpg', exifIso: '2026-06-03T09:00:00Z' });
    const claimed = '2020-01-01T00:00:00.000Z';

    const res = await request(app).post('/api/admin/photos/repair-capture-dates');
    expect(res.body.count).toBe(1);
    await db('photos').where({ id: photoId }).update({ captured_at: claimed });
    const done = await settle();

    expect(new Date((await db('photos').where({ id: photoId }).first()).captured_at).toISOString()).toBe(claimed);
    expect(done.body.lastResult.success).toBe(0);
    // Read but not written, so it is accounted for rather than dropped.
    expect(done.body.lastResult.skipped).toBe(1);
  });

  it('does not date a row whose file was replaced while it was reading (#1201)', async () => {
    // replacePhoto swaps a NEW file under an existing row and rewrites
    // path/filename (reachable from replace_by_name). The replacement carries
    // no date of its own, so captured_at is still NULL and the whereNull guard
    // alone would let the previous file's EXIF date land on it. The write is
    // fenced on the identity that was read, so the row is skipped instead —
    // and not counted as updated either.
    const { photoId } = await seed({ relpath: 'orig.jpg', exifIso: '2026-06-03T09:00:00Z' });

    const res = await request(app).post('/api/admin/photos/repair-capture-dates');
    expect(res.body.count).toBe(1);
    // Simulate the replacement landing before the loop writes.
    await db('photos').where({ id: photoId })
      .update({ path: 'capfill/replaced.jpg', filename: 'replaced.jpg' });
    const done = await settle();

    expect((await db('photos').where({ id: photoId }).first()).captured_at).toBeNull();
    expect(done.body.lastResult.success).toBe(0);
    // Not an error and not "no EXIF" — the date was found, another writer just
    // got there first. It stays in the backlog for the next run.
    expect(done.body.lastResult).toMatchObject({ noExif: 0, failed: 0, skipped: 1 });
  });
  // A video's recording clock (issue 2705): read once from its tags, where
  // the file still has them. Its prebuilt archive goes only when the clock
  // (or a date it fills) moves the video's entry.
  describe('videos (issue 2705)', () => {
    const iphoneTags = { 'com.apple.quicktime.creationdate': '2026-06-14T14:00:00-0600', creation_time: '2026-06-14T20:00:01.000000Z' };
    const utcTags = { creation_time: '2026-06-14T20:00:00.000000Z' };
    const ffprobe = (tags) => ({ format: { duration: 3, tags }, streams: [{ codec_type: 'video', width: 1920, height: 1080 }] });
    let invalidate;

    beforeEach(() => {
      probe.mockReset();
      invalidate = jest.spyOn(require('../../src/services/downloadZipService'), 'invalidateIfBuilt').mockResolvedValue();
    });
    afterEach(() => invalidate.mockRestore());

    async function seedVideo({ name, row = {}, writeFile = true }) {
      const { eventId } = await seed({ relpath: `${name}.jpg`, exifIso: '2026-06-01T09:45:03Z', writeFile: false });
      await db('photos').del();
      if (writeFile) {
        await fs.promises.mkdir(path.join(mediaRoot, 'trip'), { recursive: true });
        await fs.promises.writeFile(path.join(mediaRoot, 'trip', `${name}.mov`), 'not really a video');
      }
      const [p] = await db('photos').insert({
        event_id: eventId, filename: `${name}.mov`, path: `capfill/${name}.mov`,
        type: 'individual', media_type: 'video', mime_type: 'video/quicktime',
        source_origin: 'external', external_relpath: `trip/${name}.mov`,
        uploaded_at: new Date().toISOString(), captured_at: '2026-06-14T20:00:00.000Z', captured_at_wall: null,
        ...row,
      }).returning('id');
      return { eventId, photoId: typeof p === 'object' ? p.id : p };
    }

    it('fills the clock of an iPhone clip, drops its archive, and reads it once', async () => {
      const { eventId, photoId } = await seedVideo({ name: 'iphone' });
      probe.mockResolvedValue(ffprobe(iphoneTags));
      expect((await status()).body.pending).toBe(1);

      expect((await request(app).post('/api/admin/photos/repair-capture-dates')).body.count).toBe(1);
      const done = await finished();

      const row = await db('photos').where({ id: photoId }).first();
      expect(row.captured_at_wall).toBe('2026-06-14T14:00:00-06:00');
      // The instant it had is left alone.
      expect(new Date(row.captured_at).toISOString()).toBe('2026-06-14T20:00:00.000Z');
      expect(done.body.lastResult).toMatchObject({ wallClock: 1, failed: 0 });
      expect(invalidate).toHaveBeenCalledWith(eventId);
      expect((await status()).body.pending).toBe(0);
      expect((await request(app).post('/api/admin/photos/repair-capture-dates')).body.count).toBe(0);
    });

    it('marks a dated UTC-only clip as read and keeps its archive: its entry does not move', async () => {
      const { photoId } = await seedVideo({ name: 'utc' });
      probe.mockResolvedValue(ffprobe(utcTags));

      await request(app).post('/api/admin/photos/repair-capture-dates');
      await finished();

      expect((await db('photos').where({ id: photoId }).first()).captured_at_wall).toBe('');
      expect(invalidate).not.toHaveBeenCalled();
    });

    it('dates an undated clip with its clock and drops its archive', async () => {
      const { eventId, photoId } = await seedVideo({ name: 'undated', row: { captured_at: null } });
      probe.mockResolvedValue(ffprobe(iphoneTags));

      await request(app).post('/api/admin/photos/repair-capture-dates');
      const done = await finished();

      const row = await db('photos').where({ id: photoId }).first();
      expect(new Date(row.captured_at).toISOString()).toBe('2026-06-14T20:00:00.000Z');
      expect(row.captured_at_wall).toBe('2026-06-14T14:00:00-06:00');
      expect(done.body.lastResult).toMatchObject({ success: 1, failed: 0 });
      expect(invalidate).toHaveBeenCalledWith(eventId);
    });

    it('reads a clip a replacement left with \'\' once migration 388 has run (upgrade path)', async () => {
      // replacePhoto ran the photo EXIF reader on a new clip before this
      // release: '' and no date, and the backfill skipped it for good.
      const { eventId, photoId } = await seedVideo({ name: 'legacy', row: { captured_at: null, captured_at_wall: '' } });
      probe.mockResolvedValue(ffprobe(iphoneTags));
      expect((await request(app).post('/api/admin/photos/repair-capture-dates')).body.count).toBe(0);

      await require('../../migrations/core/388_reread_legacy_video_capture_clocks').up(db);
      expect((await status()).body.pending).toBe(1);
      await request(app).post('/api/admin/photos/repair-capture-dates');
      await finished();

      const row = await db('photos').where({ id: photoId }).first();
      expect(new Date(row.captured_at).toISOString()).toBe('2026-06-14T20:00:00.000Z');
      expect(row.captured_at_wall).toBe('2026-06-14T14:00:00-06:00');
      expect(invalidate).toHaveBeenCalledWith(eventId);
    });

    it('writes nothing from a probe of a version a rescan replaced in place meanwhile', async () => {
      // Same path and filename, new bytes: the rescan records the new size
      // and mtime and, as its own probe failed, clears both capture fields.
      const { photoId } = await seedVideo({ name: 'swapped', row: { size_bytes: 100, source_mtime_ms: 1000 } });
      probe.mockImplementation(async () => {
        await db('photos').where({ id: photoId })
          .update({ size_bytes: 200, source_mtime_ms: 2000, captured_at: null, captured_at_wall: null });
        return ffprobe(iphoneTags);
      });

      await request(app).post('/api/admin/photos/repair-capture-dates');
      const done = await finished();

      const row = await db('photos').where({ id: photoId }).first();
      expect(row.captured_at).toBeNull();
      expect(row.captured_at_wall).toBeNull();
      expect(done.body.lastResult).toMatchObject({ skipped: 1, wallClock: 0 });
    });

    it('drops the archive for a stored clock even when the studio zone changes mid-run', async () => {
      // At the start the clock reads as the instant in the studio zone, so
      // the entry looked unmoved; the zone changes while the clip is probed,
      // and the rebuild that change set off showed the instant in the new one.
      await db('business_profile').where({ id: 1 }).update({ timezone: 'America/Denver' });
      try {
        const { eventId } = await seedVideo({ name: 'zone' });
        probe.mockImplementation(async () => {
          await db('business_profile').where({ id: 1 }).update({ timezone: 'Asia/Tokyo' });
          return ffprobe(iphoneTags);
        });

        await request(app).post('/api/admin/photos/repair-capture-dates');
        await finished();

        expect(invalidate).toHaveBeenCalledWith(eventId);
      } finally {
        await db('business_profile').where({ id: 1 }).update({ timezone: null });
      }
    });

    it('leaves a clip whose file is gone for the next run', async () => {
      const { photoId } = await seedVideo({ name: 'gone', writeFile: false });

      await request(app).post('/api/admin/photos/repair-capture-dates');
      const done = await finished();

      expect(done.body.lastResult).toMatchObject({ failed: 1 });
      expect((await db('photos').where({ id: photoId }).first()).captured_at_wall).toBeNull();
      expect(probe).not.toHaveBeenCalled();
      expect(invalidate).not.toHaveBeenCalled();
    });

    it('leaves a photo\'s reading as it was', async () => {
      // A photo beside the video still goes through the EXIF reader only.
      const { eventId } = await seedVideo({ name: 'mixed' });
      probe.mockResolvedValue(ffprobe(utcTags));
      await writeJpegWithExif(path.join(mediaRoot, 'trip', 'beside.jpg'), '2026-06-01T09:45:03Z');
      const [p] = await db('photos').insert({
        event_id: eventId, filename: 'beside.jpg', path: 'capfill/beside.jpg', type: 'individual',
        source_origin: 'external', external_relpath: 'trip/beside.jpg',
        uploaded_at: new Date().toISOString(), captured_at: null,
      }).returning('id');

      await request(app).post('/api/admin/photos/repair-capture-dates');
      await finished();

      const photo = await db('photos').where({ id: typeof p === 'object' ? p.id : p }).first();
      expect(photo.captured_at_wall).toBe('2026-06-01T09:45:03');
      expect(probe).toHaveBeenCalledTimes(1);
    });
  });
});
