'use strict';

/**
 * A portable (archive) restore must not publish what was uploaded after the
 * archive was made (issue 2741, the native restore's issue 2699).
 *
 * The restore replaced the rows and put the archive's files back, but left
 * every other file in events/active/. The restart it requires ran the
 * watcher's start-up scan, which imported each file without a row as a
 * visible photo: hidden uploads, team uploads under review and trashed ones
 * alike. The worker now moves such files to events/active/.restore-recovery/
 * before its commit marker, names them in the result, and puts them back
 * when the attempt does not commit.
 *
 * The actual fenced worker runs on Linux only; the move-aside and put-back
 * steps it runs under the database lock are driven directly everywhere.
 */

const fs = require('fs');
const fsp = fs.promises;
const os = require('os');
const path = require('path');
const sharp = require('sharp');
const { bootCrmDb, seedMinimal } = require('./helpers/crmDb');

jest.setTimeout(180000);

const unwrap = rows => (typeof rows[0] === 'object' && rows[0] !== null ? rows[0].id : rows[0]);
const late = ['events/active/gallery/hidden.jpg', 'events/active/gallery/review.jpg', 'events/active/gallery/trashed.jpg'];

let db; let cleanup; let adminId; let storageRoot; let jpeg; let galleryId;
const storageFile = key => path.join(storageRoot, ...key.split('/'));
const put = (key, bytes = jpeg) => {
  fs.mkdirSync(path.dirname(storageFile(key)), { recursive: true });
  fs.writeFileSync(storageFile(key), bytes);
};
const recovered = (folder, key) => path.join(storageRoot, ...folder.split('/'), ...key.replace(/^events\/active\//, '').split('/'));
const recoveryRoot = () => path.join(storageRoot, 'events/active/.restore-recovery');

async function addPhoto(name, extra = {}) {
  put(`events/active/gallery/${name}`);
  return unwrap(await db('photos').insert({
    event_id: galleryId, filename: name, original_filename: name, path: `gallery/${name}`, type: 'individual',
    size_bytes: jpeg.length, processing_status: 'complete', uploaded_at: new Date().toISOString(),
    media_type: 'image', mime_type: 'image/jpeg', ...extra,
  }).returning('id'));
}

/** After the archive: a hidden upload, one waiting for review, a trashed one. */
async function uploadLate() {
  await addPhoto('hidden.jpg', { visibility: 'hidden' });
  await addPhoto('review.jpg', { moderation_status: 'pending' });
  await addPhoto('trashed.jpg', { deleted_at: new Date().toISOString(), purge_after: new Date(Date.now() + 864e5).toISOString() });
}

/** What chokidar's start-up scan does after the restart: 'add' for every file under events/active. */
async function bootScan() {
  const { processNewPhoto } = require('../../src/services/fileWatcher');
  const walk = dir => fs.readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
    if (entry.name.startsWith('.')) return [];
    const full = path.join(dir, entry.name);
    return entry.isDirectory() ? walk(full) : entry.isFile() ? [full] : [];
  });
  for (const file of walk(path.join(storageRoot, 'events/active'))) await processNewPhoto(file);
}

beforeAll(async () => {
  ({ db, cleanup } = await bootCrmDb());
  ({ adminId } = await seedMinimal(db));
  storageRoot = process.env.STORAGE_PATH;
  const LocalFs = require('../../src/services/storage/LocalFsStorage');
  const storage = new LocalFs({ root: storageRoot });
  await storage.init();
  require('../../src/services/storage').setStorageForTesting(storage);
  jpeg = await sharp({ create: { width: 64, height: 48, channels: 3, background: 'white' } }).jpeg().toBuffer();
  galleryId = unwrap(await db('events').insert({
    slug: 'gallery', event_type: 'wedding', event_name: 'gallery', event_date: '2026-08-01', host_email: 'h@example.com',
    admin_email: 'a@example.com', password_hash: 'x', share_token: 'tok-gallery', share_link: '/gallery/gallery/tok-gallery',
    expires_at: new Date(Date.now() + 7 * 864e5).toISOString(), is_active: 1, is_archived: 0, is_draft: 0, created_at: new Date().toISOString(),
  }).returning('id'));
});

afterAll(async () => {
  await require('../../src/services/nativeProcessRunner').stop();
  await require('../../src/services/fileWatcher').stopFileWatcher();
  await require('../../src/services/downloadZipService').stop?.();
  await require('../../src/services/isolatedSharp').shutdown();
  require('../../src/services/storage').resetStorage();
  if (cleanup) await cleanup();
});

describe('the worker steps under the restore lock', () => {
  let attempt;
  const realRename = fsp.rename;

  beforeEach(async () => {
    await db('photos').del();
    fs.rmSync(path.join(storageRoot, 'events'), { recursive: true, force: true });
    attempt = fs.mkdtempSync(path.join(os.tmpdir(), 'picpeak-portable-attempt-'));
    fs.chmodSync(attempt, 0o700);
  });
  afterEach(() => { fsp.rename = realRename; });

  const maintenance = () => require('../../src/services/portableImportMaintenance');

  it('records what it is about to move before the first rename, and moves only what the archive and the rows do not hold', async () => {
    await addPhoto('kept.jpg');
    await uploadLate();
    put('events/active/gallery/notes.txt', Buffer.from('notes'));
    // The restored rows: only kept.jpg.
    await db('photos').whereNot({ filename: 'kept.jpg' }).del();
    let recordAtFirstRename = null;
    fsp.rename = async (from, to) => {
      if (String(to).includes('.restore-recovery') && !recordAtFirstRename) {
        recordAtFirstRename = JSON.parse(fs.readFileSync(path.join(attempt, 'moved-aside.json'), 'utf8'));
      }
      return realRename(from, to);
    };
    const result = await maintenance().moveAsideLeftovers(attempt, new Set(['events/active/gallery/kept.jpg']), db);
    expect(result.files.sort()).toEqual(late);
    expect(recordAtFirstRename).toEqual({ version: 1, folder: result.folder, keys: expect.arrayContaining(late) });
    for (const key of late) expect(fs.existsSync(recovered(result.folder, key))).toBe(true);
    for (const key of ['events/active/gallery/kept.jpg', 'events/active/gallery/notes.txt']) expect(fs.existsSync(storageFile(key))).toBe(true);
  });

  it('a move that fails throws after trying all, and the put-back of the attempt without a marker returns every file', async () => {
    await uploadLate();
    await db('photos').del(); // the restored rows do not have them
    fsp.rename = async (from, to) => {
      if (String(from).endsWith('review.jpg') && String(to).includes('.restore-recovery')) {
        throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' });
      }
      return realRename(from, to);
    };
    await expect(maintenance().moveAsideLeftovers(attempt, new Set(), db))
      .rejects.toThrow(/could not be moved out of the gallery folders.*review\.jpg/);
    fsp.rename = realRename;
    expect(fs.existsSync(storageFile('events/active/gallery/hidden.jpg'))).toBe(false);

    await maintenance().putBackLeftovers(attempt);
    for (const key of late) expect(fs.readFileSync(storageFile(key))).toEqual(jpeg);
    expect(fs.existsSync(recoveryRoot())).toBe(false);
    // Again, as a recovery interrupted after the put-back runs it.
    await maintenance().putBackLeftovers(attempt);
    for (const key of late) expect(fs.existsSync(storageFile(key))).toBe(true);
  });

  it('an attempt that moved nothing has nothing to put back', async () => {
    await expect(maintenance().putBackLeftovers(attempt)).resolves.toBeUndefined();
  });
});

describe('the operator fence reset of an attempt that moved files and died before its commit', () => {
  const crypto = require('crypto');
  const realRename = fsp.rename;
  let attemptId; let attempt;

  beforeEach(async () => {
    await db('photos').del();
    fs.rmSync(path.join(storageRoot, 'events'), { recursive: true, force: true });
    await uploadLate();
    const rows = await db('photos').select();
    // The attempt ran with the archive's rows (none of these) and moved the files aside.
    await db('photos').del();
    attemptId = crypto.randomUUID();
    const maintenanceRoot = path.join(fs.realpathSync(storageRoot), '.picpeak-maintenance');
    fs.mkdirSync(maintenanceRoot, { recursive: true, mode: 0o700 });
    attempt = path.join(maintenanceRoot, attemptId);
    fs.mkdirSync(attempt, { mode: 0o700 });
    const moved = await require('../../src/services/portableImportMaintenance').moveAsideLeftovers(attempt, new Set(), db);
    expect(moved.files.sort()).toEqual(late);
    // It died before the commit: the database is the one from before, with their rows.
    await db('photos').insert(rows);
    await db('portable_restore_control').delete();
    await db('portable_restore_control').insert({ id: 1, storage_id: crypto.randomUUID(), state: 'recovery_required',
      generation: 0, revision: 3, epoch: crypto.randomUUID(), attempt_id: attemptId, owner_instance_id: crypto.randomUUID() });
  });
  afterEach(async () => {
    fsp.rename = realRename;
    await db('portable_restore_control').delete();
  });

  const clearFence = () => require('../../src/services/portableRestoreFenceReset')
    .clearFence({ db, leases: { probe: async () => 'free' }, actor: 'test' });

  it('puts every moved file back before it reopens the instance and removes the attempt', async () => {
    const result = await clearFence();
    expect(result).toMatchObject({ cleared: true, outcome: 'rolled_back' });
    for (const key of late) expect(fs.readFileSync(storageFile(key))).toEqual(jpeg);
    expect(fs.existsSync(recoveryRoot())).toBe(false);
    expect(fs.existsSync(attempt)).toBe(false);
    expect((await db('portable_restore_control').where({ id: 1 }).first()).state).toBe('open');
  });

  it('refuses, naming the file, and keeps the fence and the attempt record when a file cannot be put back', async () => {
    fsp.rename = async (from, to) => {
      if (String(from).includes('.restore-recovery') && String(from).endsWith('review.jpg')) {
        throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' });
      }
      return realRename(from, to);
    };
    await expect(clearFence()).rejects.toThrow(/review\.jpg/);
    expect((await db('portable_restore_control').where({ id: 1 }).first()).state).toBe('recovery_required');
    expect(fs.existsSync(path.join(attempt, 'moved-aside.json'))).toBe(true);

    // Once the cause is fixed, the reset completes.
    fsp.rename = realRename;
    await expect(clearFence()).resolves.toMatchObject({ cleared: true, outcome: 'rolled_back' });
    for (const key of late) expect(fs.existsSync(storageFile(key))).toBe(true);
    expect(fs.existsSync(recoveryRoot())).toBe(false);
  });
});

describe('the restore result', () => {
  const { recoveredFilesResult } = require('../../src/services/portableRestoreWorker');

  it('names the moved files and the listed leftovers within the result bound', () => {
    const many = Array.from({ length: 500 }, (_, i) => `events/active/gallery/${'x'.repeat(200)}-${i}.jpg`);
    const result = recoveredFilesResult({ folder: 'events/active/.restore-recovery/2026-12-06T10-00-00-000Z-AbC123', count: 500,
      files: many, truncated: false, unmovedLeftovers: { reason: 'links', count: 500, files: many, truncated: false } });
    expect(result).toMatchObject({ folder: 'events/active/.restore-recovery/2026-12-06T10-00-00-000Z-AbC123', count: 500, truncated: true,
      unmovedLeftovers: { reason: 'links', count: 500, truncated: true } });
    expect(result.files.length).toBeGreaterThan(0);
    expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThan(5000);
  });

  it('passes nothing it does not recognise', () => {
    expect(recoveredFilesResult(undefined)).toBeNull();
    expect(recoveredFilesResult({ count: 1, files: ['/etc/passwd'] })).toBeNull();
    expect(recoveredFilesResult({ folder: '../x', count: 0, files: [] })).toEqual({ folder: null, count: 0, files: [], truncated: false });
  });
});

// The actual FD-inheriting, hard-limited worker. Linux is the production restore contract.
const linux = process.platform === 'linux' ? describe : describe.skip;
linux('through the actual supervised worker and the restart scan', () => {
  let exported;
  let importFromPicpeak;
  const archived = ['events/active/gallery/kept.jpg', 'events/active/gallery/replaced.jpg'];

  beforeAll(async () => {
    await db('photos').del();
    fs.rmSync(path.join(storageRoot, 'events'), { recursive: true, force: true });
    ({ importFromPicpeak } = require('../../src/services/picpeakImportService'));
    // In the archive: kept.jpg, and replaced.jpg whose row keeps the camera's name.
    await addPhoto('kept.jpg');
    await addPhoto('replaced.jpg', { source_filename: 'camera.jpg' });
    exported = await require('../../src/services/picpeakExportService').createPicpeak({ includePhotos: true });
  });
  afterAll(async () => {
    if (exported) await fsp.rm(path.dirname(exported.filePath), { recursive: true, force: true });
  });
  beforeEach(async () => {
    // The instance as it is after the archive was made.
    await db('photos').whereNotIn('filename', ['kept.jpg', 'replaced.jpg']).del();
    fs.rmSync(recoveryRoot(), { recursive: true, force: true });
    for (const key of [...late, 'events/active/gallery/camera.jpg', 'events/active/gallery/notes.txt']) fs.rmSync(storageFile(key), { force: true });
    await uploadLate();
  });

  async function withImportPreload(name, source, run) {
    // As portableRestoreWorkerRoundtrip.test.js: fault injection local to this test's Node launcher.
    const preload = path.join(path.dirname(storageRoot), `${name}.cjs`);
    await fsp.writeFile(preload, source, { mode: 0o600 });
    const runner = require('../../src/services/nativeProcessRunner');
    const original = runner.run;
    const spy = jest.spyOn(runner, 'run').mockImplementation((command, args, options) =>
      original(command, args.includes('import') ? ['--require', preload, ...args] : args, options));
    try { return await run(); } finally { spy.mockRestore(); await fsp.unlink(preload); }
  }

  const expectRolledBack = async () => {
    for (const key of late) expect(fs.readFileSync(storageFile(key))).toEqual(jpeg);
    expect(fs.existsSync(recoveryRoot())).toBe(false);
    // The rows are the instance's own again, not the archive's.
    expect((await db('photos').where({ filename: 'hidden.jpg' }).first()).visibility).toBe('hidden');
    const state = await db('portable_restore_control').where({ id: 1 }).first();
    expect(state.state).toBe('open');
    expect(JSON.parse(state.result_json).outcome).toBe('rolled_back');
    expect(await db('portable_restore_commits').where({ attempt_id: state.attempt_id })).toEqual([]);
  };

  test('a move that fails means no commit, and every moved file is back', async () => {
    const preload = `const fs=require('fs');const rename=fs.promises.rename;
      fs.promises.rename=async(from,to)=>{if(String(from).endsWith('review.jpg')&&String(to).includes('.restore-recovery'))
        throw Object.assign(new Error('EACCES: permission denied'),{code:'EACCES'});return rename(from,to);};`;
    await withImportPreload('move-aside-fails', preload, async () => {
      await expect(importFromPicpeak({ picpeakPath: exported.filePath, currentAdminId: adminId }))
        .rejects.toThrow(/could not be moved out of the gallery folders/);
    });
    await expectRolledBack();
  });

  test('a crash after the first move, before the commit, is rolled back with the moved file put back', async () => {
    const evidence = path.join(path.dirname(storageRoot), 'moved-before-crash');
    const preload = `const fs=require('fs');const rename=fs.promises.rename;
      fs.promises.rename=async(from,to)=>{const done=await rename(from,to);if(String(to).includes('.restore-recovery')){
        fs.writeFileSync(${JSON.stringify(evidence)},String(to),{mode:0o600});process.kill(process.pid,'SIGKILL');}return done;};`;
    await withImportPreload('move-aside-crash', preload, async () => {
      await expect(importFromPicpeak({ picpeakPath: exported.filePath, currentAdminId: adminId }))
        .rejects.toMatchObject({ code: 'RESTORE_ROLLED_BACK' });
    });
    expect(fs.readFileSync(evidence, 'utf8')).toMatch(/\.restore-recovery/);
    await fsp.unlink(evidence);
    await expectRolledBack();
  });

  test('the late uploads are not published by the restart scan; they are in the recovery folder and named in the result', async () => {
    // Not in the archive, but a restored row names it by its source name; and a file the watcher never imports.
    put('events/active/gallery/camera.jpg');
    put('events/active/gallery/notes.txt', Buffer.from('notes'));
    const result = await importFromPicpeak({ picpeakPath: exported.filePath, currentAdminId: adminId });
    expect(result).toMatchObject({ restored: true, outcome: 'committed', restartRequired: true });
    // The restart's start-up scan publishes none of them.
    await bootScan();
    expect((await db('photos').pluck('filename')).sort()).toEqual(['kept.jpg', 'replaced.jpg']);

    expect(result.recoveredFiles.count).toBe(3);
    expect(result.recoveredFiles.files.sort()).toEqual(late);
    expect(result.recoveredFiles.folder).toMatch(/^events\/active\/\.restore-recovery\/\d{4}-\d{2}-\d{2}T[\d-]+Z-/);
    for (const key of late) {
      expect(fs.existsSync(storageFile(key))).toBe(false);
      expect(fs.readFileSync(recovered(result.recoveredFiles.folder, key))).toEqual(jpeg);
    }
    for (const key of [...archived, 'events/active/gallery/camera.jpg', 'events/active/gallery/notes.txt']) {
      expect(fs.existsSync(storageFile(key))).toBe(true);
    }
    const control = await db('portable_restore_control').where({ id: 1 }).first();
    expect(JSON.parse(control.result_json).recoveredFiles.files.sort()).toEqual(late);
  });

  test('links in the gallery folders: nothing is moved, the files are listed, and the restore commits', async () => {
    const elsewhere = path.join(path.dirname(storageRoot), 'elsewhere');
    fs.mkdirSync(elsewhere, { recursive: true });
    fs.symlinkSync(elsewhere, path.join(storageRoot, 'events/active/linked'));
    try {
      const result = await importFromPicpeak({ picpeakPath: exported.filePath, currentAdminId: adminId });
      expect(result).toMatchObject({ outcome: 'committed', recoveredFiles: { folder: null, count: 0, files: [] } });
      expect(result.recoveredFiles.unmovedLeftovers.files.sort()).toEqual(late);
      expect(result.recoveredFiles.unmovedLeftovers.reason).toMatch(/before the backend restarts/);
      for (const key of late) expect(fs.existsSync(storageFile(key))).toBe(true);
      expect(fs.existsSync(recoveryRoot())).toBe(false);
    } finally {
      fs.unlinkSync(path.join(storageRoot, 'events/active/linked'));
    }
  });
});
