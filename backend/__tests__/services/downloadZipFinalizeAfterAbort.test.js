/**
 * A pre-zip build cancelled while its LAST photo is still being rendered must
 * not finalize the aborted archive.
 *
 * addPhotos() checks `cancelled` only at the top of each iteration. When the
 * cancel lands during the last photo's await, the loop ends and finalize()
 * runs on an archive failBuild() already aborted. archiver then returns
 * Promise.reject(ArchiverError('ABORTED')) from finalize(), which nobody
 * handled: an unhandled rejection "archive was aborted" that Jest pinned on
 * whatever test happened to be running.
 */

const path = require('path');
const fs = require('fs');
const os = require('os');

process.env.NODE_ENV = 'test';
process.env.TEST_DATABASE_PATH = path.join(
  fs.mkdtempSync(path.join(os.tmpdir(), 'picpeak-zipabort-')), 'db.sqlite',
);
process.env.JWT_SECRET = process.env.JWT_SECRET || 'zipabort-test-secret';
process.env.STORAGE_PATH = fs.mkdtempSync(path.join(os.tmpdir(), 'picpeak-zipabort-storage-'));

const PHOTO_COUNT = 3;

const mockStorage = {
  kind: () => 's3',
  get: jest.fn(async () => { throw new Error('not expected: every photo is rendered'); }),
  getToFile: jest.fn(async () => undefined),
  putFromFile: jest.fn(async () => undefined),
  stat: jest.fn(async () => ({ size: 1234, mtime: new Date() })),
  delete: jest.fn(async () => undefined),
  exists: jest.fn(async () => true),
};

jest.mock('../../src/services/storage', () => ({
  getStorage: () => mockStorage,
  initStorage: async () => mockStorage,
}));

// Every photo comes back rendered; the test controls when each render settles.
const mockRender = { onCall: null };
jest.mock('../../src/services/downloadRendition', () => {
  const actual = jest.requireActual('../../src/services/downloadRendition');
  return {
    ...actual,
    renderPhotoForDownload: jest.fn((...args) => mockRender.onCall(...args)),
    resolveWatermarkSettings: jest.fn(async () => null),
  };
});

const { bootCrmDb, seedMinimal } = require('../integration/helpers/crmDb');
const downloadZipService = require('../../src/services/downloadZipService');

function invalidateWithoutRebuild(eventId) {
  downloadZipService.invalidate(eventId);
  clearTimeout(downloadZipService.debounceTimers.get(eventId));
  downloadZipService.debounceTimers.delete(eventId);
}

describe('pre-zip build cancelled during the last photo', () => {
  let db; let cleanup; let eventId;
  const unhandled = [];
  const onUnhandled = (reason) => { unhandled.push(reason); };

  beforeAll(async () => {
    ({ db, cleanup } = await bootCrmDb());
    await seedMinimal(db);

    const ev = await db('events').insert({
      slug: 'zipabort',
      event_type: 'wedding',
      event_name: 'Zip Abort',
      event_date: '2026-09-01',
      host_email: 'h@example.com',
      admin_email: 'a@example.com',
      password_hash: 'x',
      share_link: '/gallery/zipabort/s',
      share_token: 'zipabort-share',
      expires_at: new Date(Date.now() + 7 * 864e5).toISOString(),
      is_active: 1,
      is_archived: 0,
      is_draft: 0,
      require_password: 0,
      allow_downloads: 1,
      created_at: new Date().toISOString(),
    }).returning('id');
    eventId = ev[0]?.id ?? ev[0];

    for (let i = 0; i < PHOTO_COUNT; i += 1) {
      await db('photos').insert({
        event_id: eventId,
        filename: `photo-${i}.jpg`,
        path: `zipabort/photo-${i}.jpg`,
        type: 'individual',
        source_origin: 'managed',
        mime_type: 'image/jpeg',
        visibility: 'visible',
        uploaded_at: new Date(Date.now() - i * 1000).toISOString(),
      });
    }
  }, 120000);

  afterAll(async () => { if (cleanup) await cleanup(); });

  beforeEach(() => {
    unhandled.length = 0;
    process.on('unhandledRejection', onUnhandled);
  });

  afterEach(() => {
    process.removeListener('unhandledRejection', onUnhandled);
  });

  it('reports the build as invalidated without an unhandled ABORTED rejection', async () => {
    let calls = 0;
    let releaseLast;
    let lastStarted;
    const lastRenderStarted = new Promise((resolve) => { lastStarted = resolve; });
    mockRender.onCall = () => {
      calls += 1;
      if (calls < PHOTO_COUNT) return Promise.resolve(Buffer.alloc(64, 1));
      lastStarted();
      return new Promise((resolve) => { releaseLast = () => resolve(Buffer.alloc(64, 1)); });
    };

    const build = downloadZipService.generateZip(eventId);

    // The last photo's render is pending: an upload invalidates the build now.
    await lastRenderStarted;
    invalidateWithoutRebuild(eventId);
    releaseLast();

    const result = await build;
    expect(result).toEqual({ success: false, error: 'Build invalidated' });

    // Let any rejection from the tail of addPhotos() surface: Node reports
    // unhandled rejections after the microtask queue drains.
    await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setImmediate(resolve));

    expect(unhandled.map((e) => (e && e.message) || String(e))).toEqual([]);
    expect(mockStorage.putFromFile).not.toHaveBeenCalled();
  });
});
