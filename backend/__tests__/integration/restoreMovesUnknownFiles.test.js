/**
 * A restore that rolls the database back must not publish what was uploaded
 * after the backup (issue 2699).
 *
 * The files of photos uploaded after the backup stayed in their gallery
 * folders with no row, and the watcher's boot scan imported each of them as a
 * visible photo: hidden ones, team uploads under review and trashed ones
 * alike. A full or database restore now moves such files to
 * restore-recovery/<time>/ and names them in its result. What the backup
 * holds, what a row names, and what the watcher never imports stay where they
 * are; a files-only or selective restore moves nothing.
 *
 * The database swap is the one stubbed step: it drops the rows the backup
 * does not have, as replaying the dump does. The file restore, the move and
 * the boot scan's import (processNewPhoto, what chokidar's initial 'add'
 * calls) run for real.
 */

const path = require('path');
const fs = require('fs');
const os = require('os');
const crypto = require('crypto');

process.env.NODE_ENV = 'test';
process.env.TEST_DATABASE_PATH = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'picpeak-restore-unknown-')), 'db.sqlite');
process.env.JWT_SECRET = process.env.JWT_SECRET || 'restore-unknown-files-test-secret';
process.env.STORAGE_BACKEND = 'local';
// The watcher test below runs the real chokidar watcher; a short quiet window.
process.env.FILE_WATCHER_STABILITY_MS = '50';
process.env.FILE_WATCHER_POLL_INTERVAL_MS = '10';

// restore() shells out for the post-restore migrations; not under test here.
// tar runs for real: the rollback test extracts a real safety backup.
jest.mock('../../src/utils/safeExec', () => ({
  spawnAsync: jest.fn((command, args, options) => (command === 'tar'
    ? jest.requireActual('../../src/utils/safeExec').spawnAsync(command, args, options)
    : Promise.resolve({ stdout: '', stderr: '' }))),
  spawnToFile: jest.fn().mockResolvedValue({ stdout: '', stderr: '' }),
  spawnFromFile: jest.fn().mockResolvedValue({ stdout: '', stderr: '' }),
}));
jest.mock('../../src/services/emailProcessor', () => ({ queueEmail: jest.fn() }));
jest.mock('../../src/services/portableRestoreCoordinator', () => ({
  admitUpload: async () => {}, isRegistered: () => false,
}));

const sharp = require('sharp');
const { bootCrmDb, seedMinimal } = require('./helpers/crmDb');

jest.setTimeout(120000);

const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
const unwrap = (rows) => (typeof rows[0] === 'object' && rows[0] !== null ? rows[0].id : rows[0]);

let db; let cleanup; let RestoreService; let processNewPhoto;
let jpeg; let backupRoot; let storageRoot; let galleryId; let otherId;

const storageFile = (key) => path.join(storageRoot, ...key.split('/'));
const put = (key, bytes = jpeg) => {
  fs.mkdirSync(path.dirname(storageFile(key)), { recursive: true });
  fs.writeFileSync(storageFile(key), bytes);
};

async function createEvent(slug) {
  return unwrap(await db('events').insert({
    slug, event_type: 'wedding', event_name: slug, event_date: '2026-08-01', host_email: 'h@example.com', admin_email: 'a@example.com',
    password_hash: 'x', share_token: `tok-${slug}`, share_link: `/gallery/${slug}/tok-${slug}`,
    expires_at: new Date(Date.now() + 7 * 864e5).toISOString(), is_active: 1, is_archived: 0, is_draft: 0, created_at: new Date().toISOString(),
  }).returning('id'));
}

async function addPhoto(eventId, slug, name, extra = {}) {
  put(`events/active/${slug}/${name}`);
  return unwrap(await db('photos').insert({
    event_id: eventId, filename: name, original_filename: name, path: `${slug}/${name}`, type: 'individual',
    size_bytes: jpeg.length, processing_status: 'complete', uploaded_at: new Date().toISOString(),
    media_type: 'image', mime_type: 'image/jpeg', ...extra,
  }).returning('id'));
}

/** The backup: these files with their bytes, as the manifest lists them. */
function backupOf(keys) {
  backupRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'picpeak-restore-unknown-backup-'));
  const manifest = [];
  for (const key of keys) {
    const bytes = fs.readFileSync(storageFile(key));
    fs.mkdirSync(path.dirname(path.join(backupRoot, key)), { recursive: true });
    fs.writeFileSync(path.join(backupRoot, key), bytes);
    manifest.push({ path: key, size: bytes.length, checksum: sha256(bytes) });
  }
  return { backup: { id: 'b1', type: 'full', timestamp: new Date().toISOString() }, files: { count: manifest.length, total_size: 0, manifest }, database: {}, metadata: {} };
}

/** An empty backup: its folder and manifest, in the order performFullRestore takes them. */
const emptyBackup = () => { const manifest = backupOf([]); return [backupRoot, manifest]; };

/** What chokidar's boot scan does: 'add' for every file under events/active. */
async function bootScan() {
  const root = path.join(storageRoot, 'events/active');
  const walk = (dir) => fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    if (entry.name.startsWith('.')) return [];
    const full = path.join(dir, entry.name);
    return entry.isDirectory() ? walk(full) : [full];
  });
  for (const file of walk(root)) await processNewPhoto(file);
}

/** A database "restore" that drops what the backup does not have. */
const rollBackRows = (keepIds) => async () => {
  await db('photos').whereNotIn('id', keepIds).del();
  return { success: true };
};

const recovered = (folder, key) => path.join(storageRoot, ...folder.split('/'), ...key.split('/'));

beforeAll(async () => {
  ({ db, cleanup } = await bootCrmDb());
  await seedMinimal(db);
  storageRoot = process.env.STORAGE_PATH;
  const LocalFs = require('../../src/services/storage/LocalFsStorage');
  const storage = new LocalFs({ root: storageRoot });
  await storage.init();
  require('../../src/services/storage').setStorageForTesting(storage);
  ({ RestoreService } = require('../../src/services/restoreService'));
  ({ processNewPhoto } = require('../../src/services/fileWatcher'));
  jpeg = await sharp({ create: { width: 64, height: 48, channels: 3, background: 'white' } }).jpeg().toBuffer();
  galleryId = await createEvent('gallery');
  otherId = await createEvent('other');
});

afterAll(async () => {
  await require('../../src/services/fileWatcher').stopFileWatcher();
  await require('../../src/services/downloadZipService').stop?.();
  await require('../../src/services/isolatedSharp').shutdown();
  require('../../src/services/storage').resetStorage();
  if (cleanup) await cleanup();
});

beforeEach(async () => {
  await db('photos').del();
  for (const dir of ['events', 'restore-recovery', 'thumbnails']) fs.rmSync(path.join(storageRoot, dir), { recursive: true, force: true });
});

describe('a full restore moves what the backup does not hold out of the gallery folders', () => {
  let kept; let manifest; let result;
  const late = ['events/active/gallery/hidden.jpg', 'events/active/gallery/review.jpg', 'events/active/gallery/trashed.jpg'];

  beforeEach(async () => {
    // In the backup.
    kept = [await addPhoto(galleryId, 'gallery', 'kept.jpg')];
    manifest = backupOf(['events/active/gallery/kept.jpg']);
    // After the backup: a hidden upload, a team upload waiting for review, a trashed one.
    await addPhoto(galleryId, 'gallery', 'hidden.jpg', { visibility: 'hidden' });
    await addPhoto(galleryId, 'gallery', 'review.jpg', { moderation_status: 'pending' });
    const now = new Date().toISOString();
    await addPhoto(galleryId, 'gallery', 'trashed.jpg', { deleted_at: now, purge_after: new Date(Date.now() + 864e5).toISOString() });
    // Not in the backup, but with a row in the restored database.
    kept.push(await addPhoto(otherId, 'other', 'has-row.jpg'));
    // Never imported, so never moved: not media, a dot folder, a temporary upload, an editor copy, a loose file.
    put('events/active/gallery/notes.txt', Buffer.from('notes'));
    put('events/active/gallery/.download-cache/all.zip', Buffer.from('zip'));
    put('events/active/gallery/temp_upload.jpg');
    put('events/active/gallery/scene_edit_0a1b2c3d4e5f.jpg');
    put('events/active/loose.jpg');

    const svc = new RestoreService();
    svc.performDatabaseRestore = rollBackRows(kept);
    result = await svc.performFullRestore(backupRoot, manifest, { restoreType: 'full' });
  });

  it('keeps the late uploads unpublished across a restart and names them in the result', async () => {
    await bootScan();
    const rows = await db('photos').select('filename', 'event_id');
    expect(rows.map((row) => row.filename).sort()).toEqual(['has-row.jpg', 'kept.jpg']);

    expect(result.recoveredFiles.count).toBe(3);
    expect(result.recoveredFiles.files.sort()).toEqual(late);
    expect(result.recoveredFiles.folder).toMatch(/^restore-recovery\/\d{4}-\d{2}-\d{2}T[\d-]+Z-/);
    for (const key of late) {
      expect(fs.existsSync(storageFile(key))).toBe(false);
      expect(fs.readFileSync(recovered(result.recoveredFiles.folder, key))).toEqual(jpeg);
    }
  });

  it('leaves the backup\'s files, files with a row and files the watcher never imports where they are', () => {
    for (const key of ['events/active/gallery/kept.jpg', 'events/active/other/has-row.jpg', 'events/active/gallery/notes.txt',
      'events/active/gallery/.download-cache/all.zip', 'events/active/gallery/temp_upload.jpg',
      'events/active/gallery/scene_edit_0a1b2c3d4e5f.jpg', 'events/active/loose.jpg']) {
      expect(fs.existsSync(storageFile(key))).toBe(true);
    }
  });
});

describe('what counts as known', () => {
  it('a row naming the file by its file name or source name in its gallery keeps it, as the watcher sees it', async () => {
    const manifest = backupOf([]);
    const ids = [
      await addPhoto(galleryId, 'gallery', 'renamed.jpg', { path: 'gallery/elsewhere/renamed.jpg' }),
      await addPhoto(galleryId, 'gallery', 'replacement.jpg', { source_filename: 'camera.jpg' }),
      await addPhoto(galleryId, 'gallery', 'legacy.jpg', { path: 'events/active/gallery/legacy.jpg' }),
    ];
    put('events/active/gallery/camera.jpg');
    const svc = new RestoreService();
    svc.performDatabaseRestore = rollBackRows(ids);
    const result = await svc.performFullRestore(backupRoot, manifest, { restoreType: 'full' });
    expect(result.recoveredFiles).toEqual({ folder: null, count: 0, files: [], truncated: false });
    for (const name of ['renamed.jpg', 'camera.jpg', 'legacy.jpg']) expect(fs.existsSync(storageFile(`events/active/gallery/${name}`))).toBe(true);
  });

  it('moves the files of a gallery the restored database does not have', async () => {
    put('events/active/created-later/a.jpg');
    const svc = new RestoreService();
    svc.performDatabaseRestore = rollBackRows([]);
    const result = await svc.performFullRestore(...emptyBackup(), { restoreType: 'full' });
    expect(result.recoveredFiles.files).toEqual(['events/active/created-later/a.jpg']);
  });
});

describe('restores that do not roll the database back move nothing', () => {
  it.each(['files', 'selective'])('a %s restore leaves unrelated files alone', async (restoreType) => {
    await addPhoto(galleryId, 'gallery', 'kept.jpg');
    const manifest = backupOf(['events/active/gallery/kept.jpg']);
    put('events/active/other/no-row.jpg');
    const svc = new RestoreService();
    const options = { restoreType, selectedItems: [{ type: 'file', path: 'events/active/gallery/kept.jpg' }] };
    const result = restoreType === 'files'
      ? await svc.performFilesRestore(backupRoot, manifest, options)
      : await svc.performSelectiveRestore(backupRoot, manifest, options);
    expect(result.recoveredFiles).toBeUndefined();
    expect(fs.existsSync(storageFile('events/active/other/no-row.jpg'))).toBe(true);
    expect(fs.existsSync(path.join(storageRoot, 'restore-recovery'))).toBe(false);
  });
});

describe('through restore()', () => {
  const stubbed = (restoreType, manifest, keepIds) => {
    const svc = new RestoreService();
    svc.tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'picpeak-restore-unknown-tmp-'));
    svc.loadAndValidateManifest = async () => require('../../src/services/backupManifest').signManifest({
      ...manifest, manifest: { version: '3.0' }, system: {}, application: {}, verification: {},
    });
    svc.performPreRestoreValidation = async () => ({ isValid: true, errors: [], warnings: [] });
    svc.checkDiskSpace = async () => ({ hasEnoughSpace: true });
    svc.performDatabaseRestore = rollBackRows(keepIds);
    svc.performPostRestoreVerification = async () => ({ isValid: true, errors: [], checksums: {} });
    svc.requeueFaceScans = async () => {};
    svc.sendRestoreNotification = async () => {};
    return svc;
  };

  it.each(['database', 'full'])('a %s restore records the moved files in its run', async (restoreType) => {
    const kept = [await addPhoto(galleryId, 'gallery', 'kept.jpg')];
    const manifest = backupOf(['events/active/gallery/kept.jpg']);
    manifest.database = { type: 'sqlite', checksum: sha256(Buffer.from('dump')) };
    await addPhoto(galleryId, 'gallery', 'hidden.jpg', { visibility: 'hidden' });
    const svc = stubbed(restoreType, manifest, kept);
    const outcome = await svc.restore({ source: backupRoot, manifestPath: path.join(backupRoot, 'm.json'), restoreType, skipPreBackup: true });
    expect(outcome.success).toBe(true);
    expect(outcome.result.recoveredFiles.files).toEqual(['events/active/gallery/hidden.jpg']);
    const run = await db('restore_runs').orderBy('id', 'desc').first();
    expect(JSON.parse(run.statistics).recoveredFiles.files).toEqual(['events/active/gallery/hidden.jpg']);
    expect(outcome.logs.some((entry) => /Moved 1 file/.test(entry.message))).toBe(true);
    await bootScan();
    expect(await db('photos').where({ filename: 'hidden.jpg' }).first()).toBeUndefined();
  });

  it('fails the restore (so it rolls back) when a file cannot be moved, since it would be published', async () => {
    const kept = [await addPhoto(galleryId, 'gallery', 'kept.jpg')];
    const manifest = backupOf(['events/active/gallery/kept.jpg']);
    await addPhoto(galleryId, 'gallery', 'stuck.jpg', { visibility: 'hidden' });
    const svc = new RestoreService();
    svc.performDatabaseRestore = rollBackRows(kept);
    const rename = fs.promises.rename;
    fs.promises.rename = async (from, to) => {
      if (String(from).endsWith('stuck.jpg')) throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' });
      return rename(from, to);
    };
    try {
      await expect(svc.performFullRestore(backupRoot, manifest, { restoreType: 'full' }))
        .rejects.toThrow(/could not be moved out of the gallery folders.*stuck\.jpg/);
    } finally {
      fs.promises.rename = rename;
    }
  });
});

describe('a restore that fails after the move puts the files back', () => {
  // The safety backup this run would have written: the database dump, and
  // for a full restore the storage tree as tar does it. Replaying the dump
  // (sqlite3 .restore, stubbed) brings the rows back.
  const withRollback = (restoreType, manifest, keepIds) => {
    const safeExec = require('../../src/utils/safeExec');
    const svc = new RestoreService();
    svc.tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'picpeak-restore-unknown-rb-'));
    svc.loadAndValidateManifest = async () => require('../../src/services/backupManifest').signManifest({
      ...manifest, manifest: { version: '3.0' }, system: {}, application: {}, verification: {},
    });
    svc.performPreRestoreValidation = async () => ({ isValid: true, errors: [], warnings: [] });
    svc.checkDiskSpace = async () => ({ hasEnoughSpace: true });
    svc.sendRestoreNotification = async () => {};
    return (async () => {
      const before = await db('photos').select();
      svc.createPreRestoreBackup = async () => {
        const dir = fs.mkdtempSync(path.join(svc.tempDir, 'pre-restore-'));
        fs.writeFileSync(path.join(dir, 'backup-manifest.json'), '{}');
        fs.writeFileSync(path.join(dir, 'database.sql.gz'), require('zlib').gzipSync(Buffer.from('-- dump')));
        if (restoreType === 'full') {
          require('child_process').execFileSync('tar', ['-czf', path.join(dir, 'files.tar.gz'), '-C', path.dirname(storageRoot), path.basename(storageRoot)]);
        }
        return dir;
      };
      safeExec.spawnAsync.mockImplementation(async (command, args, options) => {
        if (command === 'tar') return jest.requireActual('../../src/utils/safeExec').spawnAsync(command, args, options);
        if (command === 'sqlite3' && args.some((arg) => String(arg).startsWith('.restore'))) {
          for (const row of before) if (!(await db('photos').where({ id: row.id }).first())) await db('photos').insert(row);
        }
        return { stdout: '', stderr: '' };
      });
      svc.performDatabaseRestore = rollBackRows(keepIds);
      svc.performPostRestoreVerification = async () => ({ isValid: false, errors: ['forced'], checksums: {} });
      return svc;
    })();
  };

  it.each(['database', 'full'])('a %s restore: the files are back where their rows say, and no recovery copy is left', async (restoreType) => {
    const kept = [await addPhoto(galleryId, 'gallery', 'kept.jpg')];
    const manifest = backupOf(['events/active/gallery/kept.jpg']);
    manifest.database = { type: 'sqlite', checksum: sha256(Buffer.from('dump')) };
    await addPhoto(galleryId, 'gallery', 'hidden.jpg', { visibility: 'hidden' });
    const svc = await withRollback(restoreType, manifest, kept);
    await expect(svc.restore({ source: backupRoot, manifestPath: path.join(backupRoot, 'm.json'), restoreType }))
      .rejects.toThrow(/Post-restore verification failed/);
    expect(svc.restoreLog.some((entry) => /Moved 1 file/.test(entry.message))).toBe(true);
    expect((await db('photos').where({ filename: 'hidden.jpg' }).first()).visibility).toBe('hidden');
    expect(fs.readFileSync(storageFile('events/active/gallery/hidden.jpg'))).toEqual(jpeg);
    expect(fs.existsSync(path.join(storageRoot, 'restore-recovery'))).toBe(false);
    await bootScan();
    expect(await db('photos').count('id as n').first()).toEqual({ n: 2 });
    require('../../src/utils/safeExec').spawnAsync.mockImplementation((command, args, options) => (command === 'tar'
      ? jest.requireActual('../../src/utils/safeExec').spawnAsync(command, args, options)
      : Promise.resolve({ stdout: '', stderr: '' })));
  });
});

describe('the running watcher', () => {
  afterEach(async () => {
    jest.restoreAllMocks();
    await require('../../src/services/fileWatcher').stopFileWatcher();
  });

  it('an import in flight finishes before the files are sorted, and its file and row stay', async () => {
    // The watcher has found arriving.jpg, checked that no row has it, and
    // reads its size right before writing the row: held there.
    put('events/active/gallery/arriving.jpg');
    const fsp = require('fs').promises;
    const stat = fsp.stat;
    let release; const held = new Promise((resolve) => { release = resolve; });
    let reached; const atInsert = new Promise((resolve) => { reached = resolve; });
    jest.spyOn(fsp, 'stat').mockImplementation(async (file, ...rest) => {
      if (String(file).endsWith('arriving.jpg')) { reached(); await held; }
      return stat(file, ...rest);
    });
    const { startFileWatcher } = require('../../src/services/fileWatcher');
    startFileWatcher();
    await atInsert;

    const { moveAsideUnknownEventFiles } = require('../../src/services/restoreRecovery');
    const sweep = moveAsideUnknownEventFiles({ knownKeys: new Set() });
    const first = await Promise.race([sweep.then(() => 'sweep'), new Promise((r) => setTimeout(r, 500, 'held'))]);
    release();
    const result = await sweep;

    expect(first).toBe('held');
    expect(result.files).toEqual([]);
    expect(fs.existsSync(storageFile('events/active/gallery/arriving.jpg'))).toBe(true);
    expect(await db('photos').where({ filename: 'arriving.jpg' }).first()).toBeTruthy();
  });
});

describe('round 2: the watcher after a failed move, a failed move-back, linked folders', () => {
  const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const watcher = () => require('../../src/services/fileWatcher');
  const realRename = fs.promises.rename;
  afterEach(async () => {
    fs.promises.rename = realRename;
    jest.restoreAllMocks();
    await watcher().stopFileWatcher();
    require('../../src/utils/safeExec').spawnAsync.mockImplementation((command, args, options) => (command === 'tar'
      ? jest.requireActual('../../src/utils/safeExec').spawnAsync(command, args, options)
      : Promise.resolve({ stdout: '', stderr: '' })));
  });

  const service = (manifest, keepIds, { safetyBackup = false, verification = true } = {}) => {
    const svc = new RestoreService();
    svc.tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'picpeak-restore-unknown-r2-'));
    svc.loadAndValidateManifest = async () => require('../../src/services/backupManifest').signManifest({
      ...manifest, manifest: { version: '3.0' }, system: {}, application: {}, verification: {},
    });
    svc.performPreRestoreValidation = async () => ({ isValid: true, errors: [], warnings: [] });
    svc.checkDiskSpace = async () => ({ hasEnoughSpace: true });
    svc.sendRestoreNotification = async () => {};
    svc.requeueFaceScans = async () => {};
    svc.performDatabaseRestore = rollBackRows(keepIds);
    svc.performPostRestoreVerification = async () => ({ isValid: verification, errors: verification ? [] : ['forced'], checksums: {} });
    if (safetyBackup) {
      svc.createPreRestoreBackup = async () => {
        const dir = fs.mkdtempSync(path.join(svc.tempDir, 'pre-restore-'));
        fs.writeFileSync(path.join(dir, 'backup-manifest.json'), '{}');
        fs.writeFileSync(path.join(dir, 'database.sql.gz'), require('zlib').gzipSync(Buffer.from('-- dump')));
        return dir;
      };
    }
    return svc;
  };
  const restoreDbRowsOnReplay = async () => {
    const before = await db('photos').select();
    require('../../src/utils/safeExec').spawnAsync.mockImplementation(async (command, args) => {
      if (command === 'sqlite3' && args.some((arg) => String(arg).startsWith('.restore'))) {
        for (const row of before) if (!(await db('photos').where({ id: row.id }).first())) await db('photos').insert(row);
      }
      return { stdout: '', stderr: '' };
    });
  };
  const failRename = (match) => {
    fs.promises.rename = async (from, to) => {
      if (match(String(from), String(to))) throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' });
      return realRename(from, to);
    };
  };
  const options = (restoreType, extra = {}) => ({ source: backupRoot, manifestPath: path.join(backupRoot, 'm.json'), restoreType, ...extra });

  it('a file that could not be moved, with no rollback: the watcher stays stopped, nothing is imported', async () => {
    const kept = [await addPhoto(galleryId, 'gallery', 'kept.jpg')];
    const manifest = backupOf(['events/active/gallery/kept.jpg']);
    manifest.database = { type: 'sqlite', checksum: sha256(Buffer.from('dump')) };
    await addPhoto(galleryId, 'gallery', 'stuck.jpg', { visibility: 'hidden' });
    watcher().startFileWatcher();
    await delay(500); // its start-up scan, done long before a restore
    failRename((from) => from.endsWith('stuck.jpg'));
    const svc = service(manifest, kept);
    await expect(svc.restore(options('database', { skipPreBackup: true }))).rejects.toThrow(/could not be moved/);
    await delay(1000);
    expect(watcher().fileWatcherRunning()).toBe(false);
    expect(await db('photos').where({ filename: 'stuck.jpg' }).first()).toBeUndefined();
    expect(svc.restoreLog.some((entry) => /watcher stays stopped/i.test(entry.message))).toBe(true);
  });

  it('a file that could not be moved, rolled back: the watcher runs again once the rows are back', async () => {
    const kept = [await addPhoto(galleryId, 'gallery', 'kept.jpg')];
    const manifest = backupOf(['events/active/gallery/kept.jpg']);
    manifest.database = { type: 'sqlite', checksum: sha256(Buffer.from('dump')) };
    await addPhoto(galleryId, 'gallery', 'stuck.jpg', { visibility: 'hidden' });
    await restoreDbRowsOnReplay();
    watcher().startFileWatcher();
    await delay(500); // its start-up scan, done long before a restore
    failRename((from) => from.endsWith('stuck.jpg'));
    const svc = service(manifest, kept, { safetyBackup: true });
    await expect(svc.restore(options('database'))).rejects.toThrow(/could not be moved/);
    expect(watcher().fileWatcherRunning()).toBe(true);
    await delay(500);
    await watcher().stopFileWatcher();
    const rows = await db('photos').where({ filename: 'stuck.jpg' });
    expect(rows).toHaveLength(1);
    expect(rows[0].visibility).toBe('hidden');
  });

  it('rolls back once, and a file it cannot put back fails the rollback and keeps the safety backup', async () => {
    const kept = [await addPhoto(galleryId, 'gallery', 'kept.jpg')];
    const manifest = backupOf(['events/active/gallery/kept.jpg']);
    manifest.database = { type: 'sqlite', checksum: sha256(Buffer.from('dump')) };
    await addPhoto(galleryId, 'gallery', 'hidden.jpg', { visibility: 'hidden' });
    await restoreDbRowsOnReplay();
    const svc = service(manifest, kept, { safetyBackup: true, verification: false });
    const rollback = jest.spyOn(svc, 'attemptRollback');
    failRename((from) => from.includes('restore-recovery') && from.endsWith('hidden.jpg'));
    await expect(svc.restore(options('database'))).rejects.toThrow(/Post-restore verification failed/);
    expect(rollback).toHaveBeenCalledTimes(1);
    const run = await db('restore_runs').orderBy('id', 'desc').first();
    expect(run.error_message).toMatch(/ROLLBACK ALSO FAILED.*hidden\.jpg/);
    expect(fs.existsSync(svc.preRestoreBackupPath)).toBe(true);
    expect(svc.recoveryMoves.keys).toEqual(['events/active/gallery/hidden.jpg']);
    expect(fs.existsSync(recovered(svc.recoveryMoves.folder, 'events/active/gallery/hidden.jpg'))).toBe(true);
  });

  it('follows a linked gallery folder inside the storage root, as the watcher does, and moves what is there', async () => {
    put('linked-target/late.jpg');
    fs.mkdirSync(path.join(storageRoot, 'events/active/gallery'), { recursive: true });
    fs.symlinkSync(path.join(storageRoot, 'linked-target'), path.join(storageRoot, 'events/active/gallery/linked'));
    const svc = new RestoreService();
    svc.performDatabaseRestore = rollBackRows([]);
    const result = await svc.performFullRestore(...emptyBackup(), { restoreType: 'full' });
    expect(result.recoveredFiles.files).toEqual(['events/active/gallery/linked/late.jpg']);
    expect(fs.existsSync(path.join(storageRoot, 'linked-target/late.jpg'))).toBe(false);
    fs.rmSync(path.join(storageRoot, 'linked-target'), { recursive: true, force: true });
  });

  it('refuses, moving nothing, when a linked folder leads out of the storage root', async () => {
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'picpeak-restore-unknown-outside-'));
    fs.writeFileSync(path.join(outside, 'library.jpg'), jpeg);
    put('events/active/gallery/late.jpg');
    fs.symlinkSync(outside, path.join(storageRoot, 'events/active/gallery/library'));
    // A loop is walked once.
    fs.symlinkSync(path.join(storageRoot, 'events/active/gallery'), path.join(storageRoot, 'events/active/gallery/loop'));
    const svc = new RestoreService();
    svc.performDatabaseRestore = rollBackRows([]);
    await expect(svc.performFullRestore(...emptyBackup(), { restoreType: 'full' }))
      .rejects.toThrow(/outside the storage folder.*events\/active\/gallery\/library\/library\.jpg/);
    expect(fs.existsSync(path.join(outside, 'library.jpg'))).toBe(true);
    expect(fs.existsSync(storageFile('events/active/gallery/late.jpg'))).toBe(true);
    expect(fs.existsSync(path.join(storageRoot, 'restore-recovery'))).toBe(false);
    fs.rmSync(outside, { recursive: true, force: true });
  });
});

describe('round 3: aliased folders, and the watcher until the restore is done', () => {
  const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const watcher = () => require('../../src/services/fileWatcher');
  afterEach(async () => {
    await watcher().stopFileWatcher();
    fs.rmSync(path.join(storageRoot, 'shared-real'), { recursive: true, force: true });
  });

  it('moves nothing when one folder is reachable under two gallery paths and a row names its file by the other', async () => {
    // gallery/a and gallery/b are the same folder; the restored row names it by b.
    fs.mkdirSync(path.join(storageRoot, 'shared-real'), { recursive: true });
    fs.writeFileSync(path.join(storageRoot, 'shared-real/photo.jpg'), jpeg);
    fs.mkdirSync(path.join(storageRoot, 'events/active/gallery'), { recursive: true });
    fs.symlinkSync(path.join(storageRoot, 'shared-real'), path.join(storageRoot, 'events/active/gallery/a'));
    fs.symlinkSync(path.join(storageRoot, 'shared-real'), path.join(storageRoot, 'events/active/gallery/b'));
    const id = unwrap(await db('photos').insert({
      event_id: galleryId, filename: 'b-photo.jpg', original_filename: 'b-photo.jpg', path: 'gallery/b/photo.jpg', type: 'individual',
      size_bytes: jpeg.length, processing_status: 'complete', uploaded_at: new Date().toISOString(), media_type: 'image', mime_type: 'image/jpeg',
    }).returning('id'));
    const svc = new RestoreService();
    svc.performDatabaseRestore = rollBackRows([id]);
    // Its real path is the row's: kept (round 4). A file without a row there is refused (see round 4).
    const result = await svc.performFullRestore(...emptyBackup(), { restoreType: 'full' });
    expect(result.recoveredFiles.count).toBe(0);
    expect(fs.existsSync(path.join(storageRoot, 'shared-real/photo.jpg'))).toBe(true);
    expect(fs.existsSync(path.join(storageRoot, 'restore-recovery'))).toBe(false);
  });

  it('keeps the watcher stopped until verification is done, so its start-up repair cannot remove a restored shared thumbnail', async () => {
    // Two restored photos share one thumbnail, as the backup holds it; the
    // watcher's start-up repair gives each its own and removes the shared one.
    put('thumbnails/shared.jpg');
    const ids = [
      await addPhoto(galleryId, 'gallery', 'one.jpg', { thumbnail_path: 'thumbnails/shared.jpg' }),
      await addPhoto(galleryId, 'gallery', 'two.jpg', { thumbnail_path: 'thumbnails/shared.jpg' }),
    ];
    const manifest = backupOf(['events/active/gallery/one.jpg', 'events/active/gallery/two.jpg', 'thumbnails/shared.jpg']);
    manifest.database = { type: 'sqlite', checksum: sha256(Buffer.from('dump')) };
    put('events/active/gallery/late.jpg');
    watcher().startFileWatcher();
    await delay(500);
    // Its own start-up repair already ran; the restored rows bring the shared key back.
    await db('photos').whereIn('id', ids).update({ thumbnail_path: 'thumbnails/shared.jpg' });
    put('thumbnails/shared.jpg');

    const svc = new RestoreService();
    svc.tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'picpeak-restore-unknown-r3-'));
    svc.loadAndValidateManifest = async () => require('../../src/services/backupManifest').signManifest({
      ...manifest, manifest: { version: '3.0' }, system: {}, application: {}, verification: {},
    });
    svc.performPreRestoreValidation = async () => ({ isValid: true, errors: [], warnings: [] });
    svc.checkDiskSpace = async () => ({ hasEnoughSpace: true });
    svc.sendRestoreNotification = async () => {};
    svc.requeueFaceScans = async () => {};
    svc.performDatabaseRestore = rollBackRows(ids);
    let runningAtVerification = null;
    svc.performPostRestoreVerification = async () => {
      runningAtVerification = watcher().fileWatcherRunning();
      await delay(500);
      const missing = fs.existsSync(storageFile('thumbnails/shared.jpg')) ? [] : ['File not found after restore: thumbnails/shared.jpg'];
      return { isValid: missing.length === 0, errors: missing, checksums: {} };
    };
    const outcome = await svc.restore({ source: backupRoot, manifestPath: path.join(backupRoot, 'm.json'), restoreType: 'full', skipPreBackup: true });
    expect(outcome.success).toBe(true);
    expect(runningAtVerification).toBe(false);
    expect(outcome.result.recoveredFiles.files).toEqual(['events/active/gallery/late.jpg']);
    expect(watcher().fileWatcherRunning()).toBe(true);
  });
});

describe('round 4: compared by real path', () => {
  // Named apart from the file on disk, so only its path can protect it.
  const row = async (rel) => unwrap(await db('photos').insert({
    event_id: galleryId, filename: `stored-${path.basename(rel)}`, original_filename: 'camera.jpg', path: rel, type: 'individual',
    size_bytes: jpeg.length, processing_status: 'complete', uploaded_at: new Date().toISOString(), media_type: 'image', mime_type: 'image/jpeg',
  }).returning('id'));
  const link = (target, at) => {
    fs.mkdirSync(path.dirname(storageFile(at)), { recursive: true });
    fs.symlinkSync(target, storageFile(at));
  };
  afterEach(() => fs.rmSync(path.join(storageRoot, 'shared-real'), { recursive: true, force: true }));

  it('a file a row names through another linked path is not moved', async () => {
    // a and b lead to one folder; the walk sees it as a, the row names it by b.
    put('shared-real/sub/photo.jpg');
    link(path.join(storageRoot, 'shared-real'), 'events/active/gallery/a');
    link(path.join(storageRoot, 'shared-real'), 'events/active/gallery/b');
    const id = await row('gallery/b/sub/photo.jpg');
    const svc = new RestoreService();
    svc.performDatabaseRestore = rollBackRows([id]);
    const result = await svc.performFullRestore(...emptyBackup(), { restoreType: 'full' });
    expect(result.recoveredFiles.count).toBe(0);
    expect(fs.existsSync(path.join(storageRoot, 'shared-real/sub/photo.jpg'))).toBe(true);
  });

  it('a file without a row anywhere below a folder reachable under two paths is refused', async () => {
    put('shared-real/sub/photo.jpg');
    put('shared-real/sub/late.jpg');
    link(path.join(storageRoot, 'shared-real'), 'events/active/gallery/a');
    link(path.join(storageRoot, 'shared-real'), 'events/active/gallery/b');
    const id = await row('gallery/b/sub/photo.jpg');
    const svc = new RestoreService();
    svc.performDatabaseRestore = rollBackRows([id]);
    await expect(svc.performFullRestore(...emptyBackup(), { restoreType: 'full' })).rejects.toThrow(/more than one path.*sub\/late\.jpg/);
    expect(fs.existsSync(path.join(storageRoot, 'shared-real/sub/late.jpg'))).toBe(true);
    expect(fs.existsSync(path.join(storageRoot, 'restore-recovery'))).toBe(false);
  });

  it('the file a kept link points at is not moved', async () => {
    // gallery/linked.jpg -> ../source/original.jpg; only the link has a row.
    put('events/active/source/original.jpg');
    link('../source/original.jpg', 'events/active/gallery/linked.jpg');
    const id = await row('gallery/linked.jpg');
    const svc = new RestoreService();
    svc.performDatabaseRestore = rollBackRows([id]);
    const result = await svc.performFullRestore(...emptyBackup(), { restoreType: 'full' });
    expect(result.recoveredFiles.count).toBe(0);
    expect(fs.readFileSync(storageFile('events/active/gallery/linked.jpg'))).toEqual(jpeg);
  });
});
