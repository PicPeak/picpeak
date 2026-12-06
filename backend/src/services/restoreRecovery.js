'use strict';

/**
 * Files a restore that rolls the database back leaves in the watched gallery
 * folders (issue 2699).
 *
 * A full or database restore replaces the rows but only writes the files the
 * backup holds; it never removes one. A photo uploaded after the backup keeps
 * its file under events/active/ and loses its row. The file watcher's boot
 * scan announces every file there (fileWatcher.js, no ignoreInitial) and
 * imports each one without a row as an ordinary, visible photo, so an upload
 * that was hidden, under review or in the trash would come back published.
 *
 * Such a file is moved to events/active/.restore-recovery/<time>/, keeping
 * its path below events/active (<slug>/...). The dot folder sits on the same
 * file system as the galleries, so the move is a rename, and the watcher and
 * every importer ignore dot folders, as they do .download-cache. Nothing is
 * deleted and nothing is published; the restore result names every file
 * moved. A rename that fails (on another mount, or for any reason) is never
 * replaced by a copy: the restore fails and rolls back, naming the file.
 *
 * A file stays where it is when the backup holds it, when a row names it the
 * way the watcher looks for one (findExistingPhoto: path, or file name or
 * source name within its gallery; a trashed photo's row counts), when an
 * upload is still writing its row, or when the watcher would never import it
 * anyway: anything that is not an image, RAW or video in a gallery folder,
 * temporary upload files, dot folders, and photo editor copies without a row
 * (the importers leave those alone too).
 *
 * Where the gallery tree holds any link (to a file or a folder), a path does
 * not say which file it is, so nothing is moved: the files that would be are
 * listed in the result (unmovedLeftovers) and the log instead. When any are
 * listed the watcher stays stopped in this process; they must be moved out
 * by hand before the backend restarts, whose start-up scan imports them.
 *
 * Local storage only: the watcher watches nothing else. Galleries on an
 * external library are never under events/active, so nothing of them is
 * touched.
 */

const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const { db } = require('../database/db');
const { getStoragePath } = require('../config/storage');
const { getStorage } = require('./storage');

const WATCHED_ROOT = 'events/active';
const RECOVERY_ROOT = `${WATCHED_ROOT}/.restore-recovery`;
// Rows are looked up this many files at a time: two bound values each,
// under SQLite's oldest limit of 999.
const BATCH = 400;
// The result and the log name this many files; the folder holds them all.
const LISTED = 500;

/**
 * The resume function of the watcher a move-aside stopped, kept across runs:
 * a failed run leaves it stopped, and the next restore that succeeds (or the
 * rollback of the run that stopped it) starts it again.
 */
let heldWatcher = null;

/**
 * The files under events/active/, streamed, without dot entries. Links are
 * not followed; meeting one sets walk.sawLink, and a link to a file is
 * listed like a file.
 */
async function* watchedFiles(dir, rel, walk) {
  let handle;
  try {
    handle = await fsp.opendir(dir);
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return;
    throw error;
  }
  for await (const entry of handle) {
    // The watcher ignores dotfiles and dot folders.
    if (entry.name.startsWith('.')) continue;
    const key = `${rel}/${entry.name}`;
    if (entry.isDirectory()) {
      yield* watchedFiles(path.join(dir, entry.name), key, walk);
    } else if (entry.isFile()) {
      yield key;
    } else if (entry.isSymbolicLink()) {
      walk.sawLink = true;
      yield key;
    }
  }
}

/** The keys of `candidates` (events/active/<slug>/...) that a photo row names. */
async function keysWithRows(candidates, executor) {
  const known = new Set();
  const rel = (key) => key.slice(WATCHED_ROOT.length + 1);
  // photos.path is relative to events/active; old rows may carry the prefix.
  const byPath = await executor('photos')
    .whereIn('path', [...candidates.map(rel), ...candidates])
    .pluck('path');
  const paths = new Set(byPath.map((value) => String(value).replace(/^events\/active\//, '')));
  for (const key of candidates) if (paths.has(rel(key))) known.add(key);

  // A file whose name a row of its gallery has, under any path: the watcher
  // treats it as imported (a replaced photo keeps its source name).
  const hasSourceName = await executor.schema.hasColumn('photos', 'source_filename');
  const bySlug = new Map();
  for (const key of candidates) {
    if (known.has(key)) continue;
    const slug = rel(key).split('/')[0];
    if (!bySlug.has(slug)) bySlug.set(slug, []);
    bySlug.get(slug).push(key);
  }
  for (const [slug, keys] of bySlug) {
    const eventIds = await executor('events').where({ slug }).pluck('id');
    if (eventIds.length === 0) continue;
    const names = [...new Set(keys.map((key) => path.posix.basename(key)))];
    const rows = await executor('photos').whereIn('event_id', eventIds)
      .where((qb) => {
        qb.whereIn('filename', names);
        if (hasSourceName) qb.orWhereIn('source_filename', names);
      })
      .select(hasSourceName ? ['filename', 'source_filename'] : ['filename']);
    const taken = new Set(rows.flatMap((row) => [row.filename, row.source_filename]).filter(Boolean));
    for (const key of keys) if (taken.has(path.posix.basename(key))) known.add(key);
  }
  return known;
}

// A rename only: a copy across file systems could dereference a link or
// miss bytes still being written, and its unlink would lose the original.
async function relocate(from, to) {
  await fsp.mkdir(path.dirname(to), { recursive: true });
  await fsp.rename(from, to);
}

const inStorage = (root, ...keys) => path.join(root, ...keys.flatMap((key) => key.split('/')));
const belowWatched = (key) => key.slice(WATCHED_ROOT.length + 1);

/**
 * Move every file under events/active/ that is not in `knownKeys` (the
 * backup's storage paths) and that no row names into
 * events/active/.restore-recovery/.
 *
 * The watcher is stopped first, after the imports it has in flight have
 * written their rows, so none can land between the row lookup and the move
 * (and its unlink cannot remove a row it just wrote). It stays stopped until
 * the caller calls resumeHeldWatcher: once the restore has succeeded, or a
 * rollback has brought the rows back. Not before: its start-up scan would
 * publish a file left without a row, and its start-up repair rewrites shared
 * thumbnails the verification is still checking. moves.heldWatcher says
 * whether this run stopped it.
 *
 * `moves` collects what was moved ({ folder, keys }) as it happens, also
 * when this throws, so a rollback can put it back (moveBackRecoveredFiles).
 * `beforeMove({ folder, keys })` runs once before the first rename, so a
 * caller can record durably what is about to move (the portable restore).
 *
 * Throws when a file could not be moved, after trying all of them: it would
 * be published at the next start. The restore then fails and rolls back.
 *
 * @returns {Promise<{ folder: string|null, count: number, files: string[], truncated: boolean,
 *   skipped?: string, unmovedLeftovers?: { reason: string, count: number, files: string[], truncated: boolean } }>}
 */
async function moveAsideUnknownEventFiles({
  knownKeys = new Set(), executor = db, log = () => {}, moves = { folder: null, keys: [] },
  pauseWatcher = () => require('./fileWatcher').pauseFileWatcher(), beforeMove = async () => {},
} = {}) {
  const kind = getStorage().kind();
  if (kind !== 'local') {
    return { folder: null, count: 0, files: [], truncated: false, skipped: `storage backend ${kind}` };
  }
  // pauseWatcher null: no watcher runs in this process (the portable
  // restore's worker; every runtime stopped its own for the fence).
  if (!pauseWatcher) return sortOut({ knownKeys, executor, log, moves, beforeMove });
  // A watcher an earlier run left stopped is already held; it stays so.
  const resume = await pauseWatcher();
  if (!heldWatcher) {
    heldWatcher = resume;
    moves.heldWatcher = true;
  }
  try {
    return await sortOut({ knownKeys, executor, log, moves, beforeMove });
  } catch (error) {
    log('warn', 'The file watcher stays stopped: files the backup does not hold are still in the gallery folders '
      + 'and would be imported as visible photos.');
    throw error;
  }
}

/** Start the watcher a move-aside stopped, once. False when none is held. */
async function resumeHeldWatcher() {
  const resume = heldWatcher;
  if (!resume) return false;
  heldWatcher = null;
  await resume();
  return true;
}

const watcherHeld = () => heldWatcher !== null;

async function sortOut({ knownKeys, executor, log, moves, beforeMove }) {
  const { importableMedia } = require('./fileWatcher');
  const { isEditorCopyName } = require('./photoEditDuplicate');
  const { promotionSettled } = require('./watchFolderClaims');
  const known = new Set([...knownKeys].map((key) => path.posix.normalize(String(key))));
  const root = getStoragePath();

  const unknown = [];
  let batch = [];
  const settle = async () => {
    if (batch.length === 0) return;
    const withRows = await keysWithRows(batch, executor);
    for (const key of batch) if (!withRows.has(key)) unknown.push(key);
    batch = [];
  };
  const walk = { sawLink: false };
  for await (const key of watchedFiles(path.join(root, WATCHED_ROOT), WATCHED_ROOT, walk)) {
    if (known.has(key)) continue;
    if (!importableMedia(belowWatched(key))) continue;
    if (isEditorCopyName(key)) continue;
    // An upload stored this file and is about to write its row.
    if (promotionSettled(key)) continue;
    batch.push(key);
    if (batch.length >= BATCH) await settle();
  }
  await settle();

  if (walk.sawLink) {
    const reason = 'The gallery folders hold links, so a path does not say which file it is: nothing was moved. '
      + 'These files have no photo and are not in the backup (files inside linked folders were not checked). '
      + 'Move them out of events/active/ before the backend restarts: its start-up scan imports them as visible '
      + 'photos. Until then auto-import stays off in this process when any are listed.';
    const unmovedLeftovers = { reason, count: unknown.length, files: unknown.slice(0, LISTED), truncated: unknown.length > LISTED };
    log('warn', reason, { files: unmovedLeftovers.files, truncated: unmovedLeftovers.truncated });
    return { folder: null, count: 0, files: [], truncated: false, unmovedLeftovers };
  }
  if (unknown.length === 0) return { folder: null, count: 0, files: [], truncated: false };

  await fsp.mkdir(path.join(root, ...RECOVERY_ROOT.split('/')), { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const made = await fsp.mkdtemp(path.join(root, ...RECOVERY_ROOT.split('/'), `${stamp}-`));
  const folder = `${RECOVERY_ROOT}/${path.basename(made)}`;
  moves.folder = folder;
  // Before the first rename: the caller records what is about to move.
  await beforeMove({ folder, keys: unknown });
  const moved = moves.keys;
  const failed = [];
  for (const key of unknown) {
    try {
      await relocate(inStorage(root, key), inStorage(root, folder, belowWatched(key)));
      moved.push(key);
    } catch (error) {
      failed.push({ path: key, error: error.message });
    }
  }

  const files = moved.slice(0, LISTED);
  if (moved.length) {
    log('warn', `Moved ${moved.length} file(s) the backup does not hold and no photo names out of the gallery folders into ${folder}`,
      { folder, files, truncated: moved.length > LISTED });
  }
  if (failed.length) {
    log('error', `${failed.length} file(s) the backup does not hold could not be moved out of the gallery folders`,
      { failed: failed.slice(0, LISTED) });
    throw new Error(`${failed.length} file(s) the backup does not hold could not be moved out of the gallery folders `
      + `and would be published at the next start: ${failed.slice(0, 5).map((f) => `${f.path} (${f.error})`).join('; ')}`);
  }
  return { folder, count: moved.length, files, truncated: moved.length > LISTED };
}

/** Remove the folders under (and including) `dir` that hold no file. */
async function removeEmptyFolders(dir) {
  const entries = await fsp.readdir(dir, { withFileTypes: true }).catch(() => null);
  if (!entries) return;
  for (const entry of entries) if (entry.isDirectory()) await removeEmptyFolders(path.join(dir, entry.name));
  await fsp.rmdir(dir).catch(() => {});
}

/**
 * Undo moveAsideUnknownEventFiles for a rollback: every file it moved goes
 * back to its gallery folder, where the rolled-back rows name it again, and
 * the recovery folder is removed once empty. Run after the database is back,
 * so the watcher finds the rows when the files reappear. A file already
 * there again (a full restore's safety copy) keeps that copy, and the moved
 * one is dropped when its bytes are the same. Throws, naming them, when
 * files could not be put back: they are still in the recovery folder.
 */
async function moveBackRecoveredFiles(moves, { log = () => {} } = {}) {
  if (!moves || !moves.folder) return 0;
  const { sha256File } = require('./photoDuplicates');
  const root = getStoragePath();
  const failed = [];
  let restored = 0;
  // An entry stays until its file is back, so a retry still knows it.
  for (const key of [...moves.keys]) {
    const from = inStorage(root, moves.folder, belowWatched(key));
    const to = inStorage(root, key);
    try {
      if (await fsp.lstat(to).then(() => true, () => false)) {
        if (await sha256File(from) !== await sha256File(to)) throw new Error('a different file is there now');
        await fsp.unlink(from);
      } else {
        await relocate(from, to);
      }
      moves.keys.splice(moves.keys.indexOf(key), 1);
      restored++;
    } catch (error) {
      failed.push({ path: key, error: error.message });
    }
  }
  if (restored) log('info', `Put ${restored} file(s) moved out of the gallery folders back from ${moves.folder}`);
  if (failed.length) {
    throw new Error(`${failed.length} file(s) moved out of the gallery folders could not be put back and are still in `
      + `${moves.folder}: ${failed.slice(0, 5).map((f) => `${f.path} (${f.error})`).join('; ')}`);
  }
  await removeEmptyFolders(path.join(root, ...moves.folder.split('/')));
  await fsp.rmdir(path.join(root, ...RECOVERY_ROOT.split('/'))).catch(() => {});
  moves.folder = null;
  return restored;
}

module.exports = { moveAsideUnknownEventFiles, moveBackRecoveredFiles, resumeHeldWatcher, watcherHeld, RECOVERY_ROOT };
