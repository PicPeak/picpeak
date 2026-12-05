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
 * Such a file is moved to restore-recovery/<time>/ under the storage root,
 * outside the watched folder, at its storage path (events/active/<slug>/...).
 * Nothing is deleted and nothing is published; the restore result names
 * every file moved.
 *
 * A file stays where it is when the backup holds it, when a row names it the
 * way the watcher looks for one (findExistingPhoto: path, or file name or
 * source name within its gallery; a trashed photo's row counts), when an
 * upload is still writing its row, or when the watcher would never import it
 * anyway: anything that is not an image, RAW or video in a gallery folder,
 * temporary upload files, dot folders such as .download-cache, and photo
 * editor copies without a row (the importers leave those alone too).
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

const RECOVERY_ROOT = 'restore-recovery';
const WATCHED_ROOT = 'events/active';
// Rows are looked up this many files at a time: two bound values each,
// under SQLite's oldest limit of 999.
const BATCH = 400;
// The result and the log name this many files; the folder holds them all.
const LISTED = 500;

const contained = (root, target) => {
  const relative = path.relative(root, target);
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
};

/**
 * The files under events/active/ as the watcher sees them, streamed: dot
 * entries left out, linked folders followed (chokidar follows them), each
 * real folder once, so a link loop ends. `outside` marks a file in a folder
 * that really lies outside the storage root: moving it would take it out of
 * a library this install does not own. `real` is the file's real folder; a
 * real folder reached under a second path is added to walk.aliased. A
 * linked file is moved as the link; the file it points at stays, and is
 * recorded in walk.links. walk.sawLink says whether any link was met.
 */
async function* watchedFiles(dir, rel, walk) {
  let real;
  try {
    real = await fsp.realpath(dir);
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return;
    throw error;
  }
  if (walk.visited.has(real)) {
    walk.aliased.add(real);
    return;
  }
  walk.visited.add(real);
  const outside = !contained(walk.root, real);
  const handle = await fsp.opendir(dir);
  for await (const entry of handle) {
    // The watcher ignores dotfiles and dot folders.
    if (entry.name.startsWith('.')) continue;
    const key = `${rel}/${entry.name}`;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      yield* watchedFiles(full, key, walk);
    } else if (entry.isFile()) {
      yield { key, outside, real };
    } else if (entry.isSymbolicLink()) {
      walk.sawLink = true;
      const target = await fsp.stat(full).catch(() => null);
      if (target && target.isDirectory()) {
        yield* watchedFiles(full, key, walk);
      } else if (target && target.isFile()) {
        walk.links.set(key, await fsp.realpath(full));
        yield { key, outside, real };
      }
    }
  }
}

const realOrNull = (file) => fsp.realpath(file).catch(() => null);

/**
 * Where links are involved, a path is not a file: the real paths of the
 * files that must stay. Every file the backup holds, every file a row names
 * (resolved through links), and every file a link that stays points at.
 */
async function protectedRealPaths({ root, known, executor, walk, moving }) {
  const kept = new Set();
  const add = (real) => { if (real) kept.add(real); };
  for (const key of known) add(await realOrNull(inStorage(root, key)));
  let last = 0;
  for (;;) {
    const rows = await executor('photos').whereNotNull('path').where('id', '>', last)
      .orderBy('id').limit(5000).select('id', 'path');
    if (rows.length === 0) break;
    last = rows[rows.length - 1].id;
    for (const row of rows) {
      add(await realOrNull(inStorage(root, WATCHED_ROOT, String(row.path).replace(/^events\/active\//, ''))));
    }
  }
  for (const [key, target] of walk.links) if (!moving.has(key)) add(target);
  return kept;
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

async function relocate(from, to) {
  await fsp.mkdir(path.dirname(to), { recursive: true });
  try {
    await fsp.rename(from, to);
  } catch (error) {
    // events/active on its own mount.
    if (error.code !== 'EXDEV') throw error;
    await fsp.copyFile(from, to, fs.constants.COPYFILE_EXCL);
    await fsp.unlink(from);
  }
}

const inStorage = (root, ...keys) => path.join(root, ...keys.flatMap((key) => key.split('/')));

/**
 * Move every file under events/active/ that is not in `knownKeys` (the
 * backup's storage paths) and that no row names into restore-recovery/.
 *
 * The watcher is stopped first, after the imports it has in flight have
 * written their rows, so none can land between the row lookup and the move
 * (and its unlink cannot remove a row it just wrote). It stays stopped:
 * starting it again is left to the caller (moves.resumeWatcher).
 *
 * `moves` collects what was moved ({ folder, keys }) as it happens, also
 * when this throws, so a rollback can put it back (moveBackRecoveredFiles).
 *
 * Throws when a file could not be moved, after trying all of them: it would
 * be published at the next start. The restore then fails and rolls back.
 *
 * @returns {Promise<{ folder: string|null, count: number, files: string[], truncated: boolean, skipped?: string }>}
 */
async function moveAsideUnknownEventFiles({
  knownKeys = new Set(), executor = db, log = () => {}, moves = { folder: null, keys: [] },
  pauseWatcher = () => require('./fileWatcher').pauseFileWatcher(),
} = {}) {
  const kind = getStorage().kind();
  if (kind !== 'local') {
    return { folder: null, count: 0, files: [], truncated: false, skipped: `storage backend ${kind}` };
  }
  // The caller starts it again (moves.resumeWatcher) once the restore is
  // done, or once a rollback has brought the rows back. Not before: its
  // start-up scan would publish a file left without a row, and its start-up
  // repair rewrites shared thumbnails the verification is still checking.
  moves.resumeWatcher = await pauseWatcher();
  try {
    return await sortOut({ knownKeys, executor, log, moves });
  } catch (error) {
    log('warn', 'The file watcher stays stopped: files the backup does not hold are still in the gallery folders '
      + 'and would be imported as visible photos.');
    throw error;
  }
}

async function sortOut({ knownKeys, executor, log, moves }) {
  const { importableMedia } = require('./fileWatcher');
  const { isEditorCopyName } = require('./photoEditDuplicate');
  const { promotionSettled } = require('./watchFolderClaims');
  const known = new Set([...knownKeys].map((key) => path.posix.normalize(String(key))));
  const root = getStoragePath();

  let unknown = [];
  const outside = new Set();
  const folderOf = new Map();
  let batch = [];
  const settle = async () => {
    if (batch.length === 0) return;
    const withRows = await keysWithRows(batch, executor);
    for (const key of batch) if (!withRows.has(key)) unknown.push(key);
    batch = [];
  };
  const walk = { root: await fsp.realpath(root), visited: new Set(), aliased: new Set(), links: new Map(), sawLink: false };
  for await (const { key, outside: elsewhere, real } of watchedFiles(path.join(root, WATCHED_ROOT), WATCHED_ROOT, walk)) {
    if (known.has(key)) continue;
    if (!importableMedia(key.slice(WATCHED_ROOT.length + 1))) continue;
    if (isEditorCopyName(key)) continue;
    // An upload stored this file and is about to write its row.
    if (promotionSettled(key)) continue;
    if (elsewhere) outside.add(key);
    folderOf.set(key, real);
    batch.push(key);
    if (batch.length >= BATCH) await settle();
  }
  await settle();

  if (unknown.length === 0) return { folder: null, count: 0, files: [], truncated: false };

  // With links, compared by real path: a file that is (not merely shares a
  // name with) one that must stay is not moved. A link itself is moved as the
  // link, which never takes the file it points at.
  if (walk.sawLink) {
    const kept = await protectedRealPaths({ root, known, executor, walk, moving: new Set(unknown) });
    unknown = unknown.filter((key) => walk.links.has(key) || !kept.has(path.join(folderOf.get(key), path.posix.basename(key))));
    if (unknown.length === 0) return { folder: null, count: 0, files: [], truncated: false };
  }

  // Not taken out of a linked library outside the storage root. And not
  // from anywhere at or below a folder reachable under two gallery paths: a
  // row may name a file there by a path that was not walked. Not left to be
  // published either: nothing is moved, and the restore rolls back.
  const aliased = [...walk.aliased];
  const underAliased = (dir) => aliased.some((top) => dir === top || dir.startsWith(`${top}${path.sep}`));
  const refused = unknown.filter((key) => outside.has(key) || underAliased(folderOf.get(key)));
  if (refused.length) {
    log('error', `${refused.length} file(s) the backup does not hold are in a linked folder outside the storage folder `
      + 'or in a folder reachable under more than one path', { files: refused.slice(0, LISTED) });
    throw new Error(`${refused.length} file(s) the backup does not hold are in a linked folder outside the storage folder `
      + 'or in a folder reachable under more than one path, so they are not moved; left there, they would be published '
      + `at the next start. Move them out by hand, then restore again: ${refused.slice(0, 5).join('; ')}`);
  }

  await fsp.mkdir(path.join(root, RECOVERY_ROOT), { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const folder = path.posix.join(RECOVERY_ROOT, path.basename(await fsp.mkdtemp(path.join(root, RECOVERY_ROOT, `${stamp}-`))));
  moves.folder = folder;
  const moved = moves.keys;
  const failed = [];
  for (const key of unknown) {
    try {
      await relocate(inStorage(root, key), inStorage(root, folder, key));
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
    const from = inStorage(root, moves.folder, key);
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
  await fsp.rmdir(path.join(root, RECOVERY_ROOT)).catch(() => {});
  moves.folder = null;
  return restored;
}

module.exports = { moveAsideUnknownEventFiles, moveBackRecoveredFiles, RECOVERY_ROOT };
