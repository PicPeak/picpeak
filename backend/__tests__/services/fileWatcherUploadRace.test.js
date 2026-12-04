/**
 * The watched folder must not import a file an upload is still promoting
 * (issue 1970).
 *
 * Every upload path stores the file under events/active/ before its row
 * exists. A watcher run in that gap found no row and inserted its own: a
 * public row next to the upload's held-for-review one, so the gallery showed
 * the photo twice and published it without review.
 *
 * The race is driven for real: the storage backend's putFromFile hands the
 * stored file to the watcher before the upload goes on to insert its row.
 */

const path = require('path');
const fs = require('fs');
const os = require('os');

process.env.NODE_ENV = 'test';
process.env.TEST_DATABASE_PATH = path.join(
  fs.mkdtempSync(path.join(os.tmpdir(), 'picpeak-watcher-race-')), 'db.sqlite',
);
process.env.JWT_SECRET = process.env.JWT_SECRET || 'watcher-race-test-secret';
process.env.STORAGE_BACKEND = 'local';

const sharp = require('sharp');
const { bootCrmDb, seedMinimal } = require('../integration/helpers/crmDb');

const EVENT_SLUG = 'watcher-race-event';
// Long enough for an unguarded watcher run to finish its insert.
const WATCHER_HEAD_START_MS = 1500;

let db;
let cleanup;
let tmpDir;
let eventId;
let storage;
let processor;
let processNewPhoto;
let claimPromotion;
let jpeg;

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const eventDir = () => path.join(process.env.STORAGE_PATH, 'events/active', EVENT_SLUG);

beforeAll(async () => {
  ({ db, cleanup, tmpDir } = await bootCrmDb());
  await seedMinimal(db);
  const inserted = await db('events').insert({
    slug: EVENT_SLUG,
    event_type: 'wedding',
    event_name: 'Watcher Race',
    event_date: '2026-10-14',
    host_email: 'host@example.com',
    admin_email: 'admin@example.com',
    password_hash: 'x',
    share_link: `/gallery/${EVENT_SLUG}/share`,
    share_token: 'watcher-race-share',
    expires_at: new Date(Date.now() + 7 * 24 * 3600 * 1000).toISOString(),
    is_active: 1,
    is_archived: 0,
    is_draft: 0,
    allow_user_uploads: 1,
    created_at: new Date().toISOString(),
  }).returning('id');
  eventId = inserted[0]?.id ?? inserted[0];
  fs.mkdirSync(eventDir(), { recursive: true });

  const LocalFs = require('../../src/services/storage/LocalFsStorage');
  storage = new LocalFs({ root: process.env.STORAGE_PATH });
  await storage.init();
  require('../../src/services/storage').setStorageForTesting(storage);
  processor = require('../../src/services/photoProcessor');
  ({ processNewPhoto } = require('../../src/services/fileWatcher'));
  ({ claimPromotion } = require('../../src/services/watchFolderClaims'));
  jpeg = await sharp({ create: { width: 64, height: 48, channels: 3, background: 'white' } }).jpeg().toBuffer();
}, 120000);

afterEach(async () => {
  await db('photos').where({ event_id: eventId }).del();
  delete storage.putFromFile;
  delete storage.copy;
});

afterAll(async () => {
  await require('../../src/services/isolatedSharp').shutdown();
  require('../../src/services/storage').resetStorage();
  if (cleanup) await cleanup();
});

describe('fileWatcher vs. an upload in flight (issue 1970)', () => {
  it('leaves a held guest upload to its own row when the watcher fires before the insert', async () => {
    let watcherRun = null;
    const realPut = storage.putFromFile.bind(storage);
    storage.putFromFile = async (key, localPath, options) => {
      await realPut(key, localPath, options);
      // chokidar announces the stored file while the upload has not written
      // its row yet.
      watcherRun = processNewPhoto(path.join(process.env.STORAGE_PATH, key));
      await Promise.race([watcherRun, delay(WATCHER_HEAD_START_MS)]);
    };

    const temp = path.join(tmpDir, 'guest.jpg');
    fs.writeFileSync(temp, jpeg);
    const result = await processor.queueFilesForProcessing(
      [{ path: temp, originalname: 'guest.jpg', mimetype: 'image/jpeg' }],
      { eventId, uploadedBy: 'guest', heldForReview: true },
    );
    expect(result.errors).toEqual([]);
    expect(watcherRun).not.toBeNull();
    await watcherRun;

    const rows = await db('photos').where({ event_id: eventId });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ visibility: 'hidden', moderation_status: 'pending', uploaded_by: 'guest' });
  });

  it('still imports a file dropped in by hand', async () => {
    const filePath = path.join(eventDir(), 'IMG_0001.jpg');
    fs.writeFileSync(filePath, jpeg);

    await processNewPhoto(filePath);

    const rows = await db('photos').where({ event_id: eventId });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ filename: 'IMG_0001.jpg', path: `${EVENT_SLUG}/IMG_0001.jpg` });
  });

  it('waits for a failed promotion and then skips the file it removed', async () => {
    const key = `events/active/${EVENT_SLUG}/failed_upload.jpg`;
    const filePath = path.join(process.env.STORAGE_PATH, key);
    const release = claimPromotion(key);
    fs.writeFileSync(filePath, jpeg);

    const watcherRun = processNewPhoto(filePath);
    let settled = false;
    watcherRun.then(() => { settled = true; }, () => { settled = true; });
    await delay(200);
    expect(settled).toBe(false);

    // The upload's failure cleanup removes the file, then releases the key.
    fs.unlinkSync(filePath);
    release();
    await expect(watcherRun).resolves.toBeUndefined();
    expect(await db('photos').where({ event_id: eventId })).toHaveLength(0);
  });

  it('imports what a failed promotion left behind, as before', async () => {
    const key = `events/active/${EVENT_SLUG}/left_behind.jpg`;
    const filePath = path.join(process.env.STORAGE_PATH, key);
    const release = claimPromotion(key);
    fs.writeFileSync(filePath, jpeg);

    const watcherRun = processNewPhoto(filePath);
    await delay(50);
    release();
    await watcherRun;

    expect(await db('photos').where({ event_id: eventId })).toHaveLength(1);
  });
});

// A crash between storing the file and inserting the row takes the
// in-process claim with it, but leaves the upload ledger's record. The next
// boot's scan (or another process) must read that record instead.
describe('fileWatcher vs. an upload that never finished (issue 1970)', () => {
  let n = 0;
  const leftover = async (name, record) => {
    const key = `events/active/${EVENT_SLUG}/${name}`;
    fs.writeFileSync(path.join(process.env.STORAGE_PATH, key), jpeg);
    n += 1;
    await db('public_upload_objects').insert({
      id: `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`,
      request_id: `00000000-0000-4000-9000-${String(n).padStart(12, '0')}`,
      object_key: key, bytes: jpeg.length, files: 1, event_id: eventId,
      created_at: new Date().toISOString(), ...record,
    });
    return path.join(process.env.STORAGE_PATH, key);
  };

  afterEach(async () => {
    await db('public_upload_objects').del();
  });

  it.each([
    ['an admin upload', { state: 'promoting', upload_kind: 'admin' }],
    ['a guest upload', { state: 'promoting', upload_kind: 'public' }],
    ['a guest upload whose cleanup could not confirm the delete', { state: 'uncertain', upload_kind: 'public' }],
  ])('skips the file %s stored before it crashed', async (_label, record) => {
    const filePath = await leftover(`crashed_${n + 1}.jpg`, record);

    await processNewPhoto(filePath);

    expect(await db('photos').where({ event_id: eventId })).toHaveLength(0);
    expect(fs.existsSync(filePath)).toBe(true);
  });

  it('imports a file whose ledger record is settled or names another key', async () => {
    const stored = await leftover('settled.jpg', { state: 'stored', upload_kind: 'public' });
    await leftover('other.jpg', { state: 'promoting', upload_kind: 'public' });
    const dropped = path.join(eventDir(), 'IMG_0002.jpg');
    fs.writeFileSync(dropped, jpeg);

    await processNewPhoto(stored);
    await processNewPhoto(dropped);

    const rows = await db('photos').where({ event_id: eventId }).orderBy('filename');
    expect(rows.map((row) => row.filename)).toEqual(['IMG_0002.jpg', 'settled.jpg']);
  });

  // Another process commits the upload (row + settled record, one
  // transaction) after the watcher's photo check and before its ledger read.
  it('finds the row of an upload another process committed between its two reads', async () => {
    const filePath = await leftover('elsewhere.jpg', { state: 'promoting', upload_kind: 'admin' });
    const key = `events/active/${EVENT_SLUG}/elsewhere.jpg`;
    let commit = null;
    const onQuery = (q) => {
      if (commit || !/from .photos./i.test(q.sql) || !/source_filename/.test(q.sql)) return;
      commit = db.transaction(async (trx) => {
        await trx('photos').insert({
          event_id: eventId, filename: 'elsewhere.jpg', original_filename: 'elsewhere.jpg',
          path: `${EVENT_SLUG}/elsewhere.jpg`, type: 'individual', size_bytes: jpeg.length,
          media_type: 'image', mime_type: 'image/jpeg', visibility: 'hidden',
          uploaded_at: new Date().toISOString(),
        });
        await trx('public_upload_objects').where({ object_key: key }).del();
      });
    };
    db.on('query', onQuery);
    try {
      await processNewPhoto(filePath);
    } finally {
      db.removeListener('query', onQuery);
    }
    await commit;

    const rows = await db('photos').where({ event_id: eventId });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ visibility: 'hidden' });
  });
});

// S3 mode has no watch folder; its auto-importer lists the bucket instead
// and must leave the same keys alone.
describe('s3AutoImporter vs. an upload in flight or never finished (issue 1970)', () => {
  const key = (name) => `events/active/${EVENT_SLUG}/${name}`;
  const bucket = (names) => ({ list: async () => names.map((name) => ({ key: key(name), size: jpeg.length })) });
  const twoPolls = async (names) => {
    const { processEvent, previousSnapshot } = require('../../src/services/s3AutoImporter').__test;
    previousSnapshot.clear();
    // The importer validates its copy of each object, so each one is there.
    for (const name of names) fs.writeFileSync(path.join(process.env.STORAGE_PATH, key(name)), jpeg);
    await processEvent({ id: eventId, slug: EVENT_SLUG }, bucket(names));
    await processEvent({ id: eventId, slug: EVENT_SLUG }, bucket(names));
  };

  afterEach(async () => {
    await db('public_upload_objects').del();
  });

  it('skips a key with an unfinished upload record or a live claim, imports the rest', async () => {
    let n = 100;
    for (const [name, state] of [['s3_promoting.jpg', 'promoting'], ['s3_uncertain.jpg', 'uncertain'], ['s3_stored.jpg', 'stored']]) {
      n += 1;
      await db('public_upload_objects').insert({
        id: `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`,
        request_id: `00000000-0000-4000-9000-${String(n).padStart(12, '0')}`,
        object_key: key(name), bytes: jpeg.length, files: 1, event_id: eventId,
        created_at: new Date().toISOString(), state, upload_kind: 'public',
      });
    }
    const release = claimPromotion(key('s3_claimed.jpg'));
    try {
      await twoPolls(['s3_promoting.jpg', 's3_uncertain.jpg', 's3_stored.jpg', 's3_claimed.jpg', 's3_dropped.jpg']);
    } finally {
      release();
    }

    const rows = await db('photos').where({ event_id: eventId }).orderBy('filename');
    expect(rows.map((row) => row.filename)).toEqual(['s3_dropped.jpg', 's3_stored.jpg']);
  });
});

describe('fileWatcher and the S3 importer vs. a "Save as duplicate" copy (issue 2619)', () => {
  const math = require('../../src/utils/photoEditMath');
  const source = async (over = {}) => {
    fs.writeFileSync(path.join(eventDir(), 'source.jpg'), jpeg);
    const [row] = await db('photos').insert({
      event_id: eventId, filename: 'source.jpg', original_filename: 'source.jpg', path: `${EVENT_SLUG}/source.jpg`,
      source_origin: 'managed', type: 'individual', media_type: 'image', mime_type: 'image/jpeg', width: 64, height: 48,
      size_bytes: jpeg.length, processing_status: 'complete', uploaded_at: new Date().toISOString(), ...over,
    }).returning('id');
    return db('photos').where({ id: row?.id ?? row }).first();
  };

  it('leaves the copy of a hidden photo under review to its own row when the watcher fires before the insert', async () => {
    const photo = await source({ visibility: 'hidden', moderation_status: 'pending', uploaded_by: 'admin' });
    let watcherRun = null;
    const realCopy = storage.copy.bind(storage);
    storage.copy = async (from, to) => {
      await realCopy(from, to);
      watcherRun = processNewPhoto(path.join(process.env.STORAGE_PATH, to));
      await Promise.race([watcherRun, delay(WATCHER_HEAD_START_MS)]);
    };
    const { duplicatePhoto } = require('../../src/services/photoEditDuplicate');
    const copy = await duplicatePhoto(photo, math.validateEditParams({ exposure: 0.5 }).params, { adminId: null });
    expect(watcherRun).not.toBeNull();
    await watcherRun;

    const rows = await db('photos').where({ event_id: eventId }).orderBy('id');
    expect(rows.map((row) => row.id)).toEqual([photo.id, copy.id]);
    expect(rows[1]).toMatchObject({ visibility: 'hidden', moderation_status: 'pending', duplicate_of_photo_id: photo.id });
    expect([true, 1]).toContain(rows[1].edit_reveal);
    // The importers know a copy by the name it is given.
    const { isEditorCopyName } = require('../../src/services/photoEditDuplicate');
    expect(isEditorCopyName(copy.filename)).toBe(true);
    for (const name of ['source.jpg', 'IMG_0001-edit.jpg', 'wedding_edit_final.jpg', 'x_edit_0123456789AB.jpg', 'x_edit_0123456789a.jpg',
      // A 12-digit timestamp and a word of hex letters are names people give files.
      'wedding_edit_202611291230.jpg', 'x_edit_202611291230', 'x_edit_facadebeaded.jpg']) {
      expect([name, isEditorCopyName(name)]).toEqual([name, false]);
    }
  });

  it('never names a copy like a timestamp or a word: its random part has a letter and a digit', async () => {
    const crypto = require('crypto');
    const photo = await source();
    // All digits, then all letters: drawn again each time.
    const draws = jest.spyOn(crypto, 'randomBytes')
      .mockImplementationOnce(() => Buffer.from('202611291230', 'hex'))
      .mockImplementationOnce(() => Buffer.from('facadebeaded', 'hex'));
    let copy;
    try {
      const { duplicatePhoto, isEditorCopyName } = require('../../src/services/photoEditDuplicate');
      copy = await duplicatePhoto(photo, math.validateEditParams({ exposure: 0.5 }).params, { adminId: null });
      expect(isEditorCopyName(copy.filename)).toBe(true);
    } finally {
      draws.mockRestore();
    }
    expect(copy.filename).not.toMatch(/_edit_(202611291230|facadebeaded)\./);
  });

  it('waits for a copy that failed and then skips the file it removed', async () => {
    const photo = await source();
    let watcherRun = null;
    const realCopy = storage.copy.bind(storage);
    storage.copy = async (from, to) => {
      await realCopy(from, to);
      watcherRun = processNewPhoto(path.join(process.env.STORAGE_PATH, to));
      await Promise.race([watcherRun, delay(WATCHER_HEAD_START_MS)]);
    };
    // The gallery is at its cap: the copy is refused after its file is written.
    await db('events').where({ id: eventId }).update({ photo_cap: 1 });
    try {
      const { duplicatePhoto } = require('../../src/services/photoEditDuplicate');
      await expect(duplicatePhoto(photo, math.validateEditParams({ exposure: 0.5 }).params, { adminId: null })).rejects.toMatchObject({ code: 'PHOTO_CAP_REACHED' });
      await watcherRun;
    } finally {
      await db('events').where({ id: eventId }).update({ photo_cap: null });
    }
    expect((await db('photos').where({ event_id: eventId })).map((row) => row.id)).toEqual([photo.id]);
  });

  it('never imports a copy left without its row (a crash between the copy and the insert)', async () => {
    // It is a copy of a photo that may be hidden, under review or in the
    // trash: imported, it would be public, unedited and unheld.
    const orphan = path.join(eventDir(), 'source_edit_0123456789ab.jpg');
    fs.writeFileSync(orphan, jpeg);
    await processNewPhoto(orphan);
    expect(await db('photos').where({ event_id: eventId })).toHaveLength(0);
  });

  it('is left alone by the S3 importer too when it has no row', async () => {
    const key = (name) => `events/active/${EVENT_SLUG}/${name}`;
    const names = ['s3source_edit_0123456789ab.jpg', 's3_hand_dropped.jpg'];
    for (const name of names) fs.writeFileSync(path.join(process.env.STORAGE_PATH, key(name)), jpeg);
    const { processEvent, previousSnapshot } = require('../../src/services/s3AutoImporter').__test;
    previousSnapshot.clear();
    const bucket = { list: async () => names.map((name) => ({ key: key(name), size: jpeg.length })) };
    await processEvent({ id: eventId, slug: EVENT_SLUG }, bucket);
    await processEvent({ id: eventId, slug: EVENT_SLUG }, bucket);
    expect((await db('photos').where({ event_id: eventId })).map((row) => row.filename)).toEqual(['s3_hand_dropped.jpg']);
  });
});

describe('fileWatcher vs. an archive restore (issue 2619)', () => {
  it('leaves the files of an archived gallery alone: a restore writes them before their rows', async () => {
    // A gallery archived by hand stays active; its restore extracts every
    // file first and inserts the rows from the manifest after (hidden,
    // under review, with its edit held). A watcher import in between would
    // be a public row the restore then keeps instead of its own.
    await db('events').where({ id: eventId }).update({ is_archived: 1 });
    try {
      const filePath = path.join(eventDir(), 'restored.jpg');
      fs.writeFileSync(filePath, jpeg);
      await processNewPhoto(filePath);
      expect(await db('photos').where({ event_id: eventId })).toHaveLength(0);
    } finally {
      await db('events').where({ id: eventId }).update({ is_archived: 0 });
    }
  });
});

// The in-place backup restore (restoreService) writes no file before its row:
// a full restore and its rollback load the database first, so every file
// they put back has its row (trashed ones included) when the watcher sees it.
describe('fileWatcher vs. the in-place backup restore (issue 2619)', () => {
  it('a full restore loads the database before it writes a file', async () => {
    const { RestoreService } = require('../../src/services/restoreService');
    const service = new RestoreService();
    const order = [];
    service.performDatabaseRestore = async () => { order.push('database'); return { success: true }; };
    service.performFilesRestore = async () => { order.push('files'); return { filesRestored: 0 }; };
    await service.performFullRestore('/nowhere', {}, { restoreType: 'full' });
    expect(order).toEqual(['database', 'files']);
  });

  it('its rollback loads the safety backup\'s database before it unpacks the files', () => {
    const source = fs.readFileSync(path.join(__dirname, '../../src/services/restoreService.js'), 'utf8');
    const rollback = source.slice(source.indexOf('async attemptRollback('), source.indexOf('async calculateChecksum('));
    const files = rollback.indexOf('\'tar\', [\'-xzf\'');
    expect(files).toBeGreaterThan(-1);
    for (const database of ['.restore \'${decompressedPath}\'', 'this.loadPostgresDump(decompressedPath']) {
      expect([database, rollback.indexOf(database) > -1 && rollback.indexOf(database) < files]).toEqual([database, true]);
    }
  });

  it('a restored file whose row is in the trash is not imported as a new photo', async () => {
    fs.writeFileSync(path.join(eventDir(), 'trashed.jpg'), jpeg);
    await db('photos').insert({
      event_id: eventId, filename: 'trashed.jpg', path: `${EVENT_SLUG}/trashed.jpg`, type: 'individual', media_type: 'image',
      mime_type: 'image/jpeg', size_bytes: jpeg.length, processing_status: 'complete', uploaded_at: new Date().toISOString(),
      deleted_at: new Date().toISOString(),
    });
    await processNewPhoto(path.join(eventDir(), 'trashed.jpg'));
    expect(await db('photos').where({ event_id: eventId })).toHaveLength(1);
  });
});

// The other upload paths share the shape: the claim must be taken before
// the file is stored, or the watcher can still slip into the gap.
describe('every promotion into the watched folder claims its key first', () => {
  const src = (rel) => fs.readFileSync(path.join(__dirname, '../../src', rel), 'utf8');
  it.each([
    ['routes/adminPhotos.js', 'storage.putFromFile(finalKey, file.path'],
    ['routes/v1/events.js', 'storage.putFromFile(finalKey, tempPath'],
    ['services/photoProcessor.js', 'getStorage().putFromFile(finalKey, tempPath'],
    ['services/photoProcessor.js', 'storage.putFromFile(finalKey, tempPath, { contentType: file.mimetype })'],
    ['services/photoReplacementService.js', 'storage.putFromFile(finalKey, newFileTempPath'],
    ['services/photoEditDuplicate.js', 'storage.copy(sourceKey, finalKey)'],
  ])('%s: %s', (file, putCall) => {
    const source = src(file);
    const at = source.indexOf(putCall);
    expect(at).toBeGreaterThan(-1);
    const before = source.slice(Math.max(0, at - 400), at);
    expect(before).toMatch(/releaseClaim = claimPromotion\(finalKey\);/);
  });
});
