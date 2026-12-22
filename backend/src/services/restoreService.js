const fs = require('fs').promises;
const path = require('path');
const zlib = require('zlib');
const { pipeline } = require('stream/promises');
const { Transform } = require('stream');
const { createReadStream, createWriteStream, constants: fsConstants } = require('fs');
const { sha256File } = require('../utils/fileChecksum');
const { getStoragePath } = require('../config/storage');
const { spawnAsync, spawnToFile } = require('../utils/safeExec');
const { prepareDump, loadPreparedDump } = require('../utils/pgDumpLoad');
const { liveSqliteArgs } = require('../utils/sqliteCli');
const { db } = require('../database/db');
const knexConfig = require('../../knexfile');
const logger = require('../utils/logger');
const backupManifest = require('./backupManifest');
const S3StorageAdapter = require('./storage/s3Storage');
const recoveryFiles = require('./recoveryFiles');
const { getStorage } = require('./storage');
const { queueEmail } = require('./emailProcessor');
const { formatBoolean } = require('../utils/dbCompat');
const { nextSessionCutoff, invalidateSessionsIssuedSoFar } = require('../utils/sessionCutoff');
const { assertCompleteFileRestore, resolveBackupPointLocation } = require('../utils/backupRestorePoint');
const applicationWork = require('./activeApplicationWork');
const portableRuntime = require('./portableRestoreRuntimeState');
const rsyncRestore = require('../utils/rsyncRestore');
const { classifyLedger } = require('../utils/schemaLevel');
const { decompressLimiter, DecompressLimitError } = require('../utils/decompressLimit');

// A manifest is attacker-influenceable (hand-crafted backup). Reject any
// entry path that would resolve OUTSIDE its intended base directory
// (traversal / absolute path) before any fs write. The target may not exist
// yet, so resolve rather than realpath (GHSA-fm58).
function pathEscapes(baseDir, candidate) {
  const rel = path.relative(path.resolve(baseDir), path.resolve(candidate));
  return !rel || rel === '..' || rel.startsWith('..' + path.sep) || path.isAbsolute(rel);
}

// GHSA-xfvx: `manifest.database.backup_file` is just as attacker-influenceable
// as the file-manifest entries `pathEscapes` guards above (hand-crafted or
// tampered backup manifest) — an absolute path or a `..`-laden relative one
// must not be allowed to point the SQLite/PG restore at an arbitrary file on
// disk. Resolve the SAME operator-configured backup roots that
// `adminRestore.js`'s `checkRestorePathsAllowed` (GHSA-fw4c) enforces for the
// top-level `source`/`manifestPath` request fields, plus the already-trusted
// `backupPath` this restore run resolved to (always included, so this never
// fails open even when no backup_destination_path/backup_manifest_path is
// configured yet).
async function getConfiguredBackupRoots(trustedRoot) {
  const roots = [];
  if (trustedRoot) roots.push(trustedRoot);
  try {
    const rows = await db('app_settings')
      .whereIn('setting_key', ['backup_destination_path', 'backup_manifest_path'])
      .select('setting_value');
    for (const row of rows) {
      let value;
      try { value = JSON.parse(row.setting_value); } catch (_) { value = row.setting_value; }
      if (value) roots.push(value);
    }
  } catch (_) {
    // best effort — fall through to whatever roots we already have
  }
  for (const extra of (process.env.RESTORE_ALLOWED_ROOTS || '').split(path.delimiter)) {
    if (extra.trim()) roots.push(extra.trim());
  }
  return roots.map((r) => path.resolve(r));
}

function isContainedInRoots(candidate, resolvedRoots) {
  const resolved = path.resolve(candidate);
  return resolvedRoots.some(
    (root) => resolved === root || resolved.startsWith(root + path.sep)
  );
}

// sqlite3's `.restore`/`.backup` are dot-commands parsed by sqlite3's OWN
// tokenizer, not the shell — spawn()'s argv separation (shell: false) does
// NOT protect against a single quote embedded in the path breaking out of
// the `.restore '<path>'` argument, since the whole `.restore '<path>'`
// string is one argv element that sqlite3 re-parses itself. sqlite3 offers
// no parameterized dot-command form, so constrain the path to a
// conservative safe charset before it is ever interpolated (GHSA-xfvx).
const SAFE_SQLITE_PATH_RE = /^[A-Za-z0-9._/-]+$/;
function assertSafeSqlitePath(p) {
  if (typeof p !== 'string' || !SAFE_SQLITE_PATH_RE.test(p)) {
    throw new Error(`Refusing to run sqlite3 against an unsafe path: ${p}`);
  }
}

// The manifest records the SHA-256 of the database dump file it points at
// (database.checksum, taken after compression). Per-file checksums were
// verified on download and restore, but the dump itself never was, so a dump
// swapped or truncated in the backup store was still replayed as SQL. A keyed
// manifest covers this checksum, which makes the check meaningful against a
// tampered store. Manifests written before the checksum existed carry none:
// Missing digests are permitted only by the separately host-approved,
// target-bound unauthenticated recovery flow, never ordinary force.
async function verifyDatabaseDumpChecksum(dumpPath, expectedChecksum, warn = () => {}, { allowUnverified = false } = {}) {
  const expected = typeof expectedChecksum === 'string' ? expectedChecksum.trim().toLowerCase() : '';
  if (!/^[a-f0-9]{64}$/.test(expected)) {
    if (!allowUnverified) throw new Error('The backup manifest requires a valid SHA-256 database dump checksum; refusing unverified restore');
    warn('Backup manifest records no database dump checksum; the dump was restored without verification');
    return { verified: false };
  }
  const actual = await sha256File(dumpPath);
  if (actual !== expected) {
    throw new Error(
      'The database dump does not match the checksum recorded in the backup manifest. ' +
      'The file was changed or damaged after the backup was taken; refusing to restore it.'
    );
  }
  return { verified: true };
}

function allowsUnauthenticatedContent(manifest) {
  const authentication = backupManifest.getAuthentication(manifest);
  return authentication.valid && authentication.authenticated === false && authentication.recovery === true;
}

function requireContentChecksum(manifest, checksum, label) {
  if (typeof checksum === 'string' && /^[a-f0-9]{64}$/i.test(checksum)) return checksum.toLowerCase();
  if (allowsUnauthenticatedContent(manifest)) return null;
  throw new Error(`The backup manifest requires a valid SHA-256 checksum for ${label}`);
}

function resolveRestoreFiles(manifest, options) {
  const entries = manifest.files.manifest;
  if (options.restoreType !== 'selective') return entries;
  const byPath = new Map();
  for (const entry of entries) {
    if (byPath.has(entry.path)) throw new Error('Ambiguous duplicate file paths in the authenticated manifest');
    byPath.set(entry.path, entry);
  }
  return options.selectedItems.filter(item => item.type === 'file').map(item => {
    const entry = byPath.get(item.path);
    if (!entry) throw new Error('Selected file is not present in the authenticated manifest');
    // Selection chooses a name only; checksum, size, permissions and time
    // always come from the authenticated entry, never the request object.
    return entry;
  });
}

// What a restore from the rsync destination downloads: the dump for a
// database restore, the manifest's (or the selection's) files for a files
// restore, both for a full one. Every path is checked before rsync sees it,
// and a file recorded above restore_max_file_size_mb is refused up front.
// A size the manifest does not record (null, as buildManifestFiles writes
// it) stays unknown instead of becoming 0.
const recordedSize = (value) => {
  const size = typeof value === 'number' || (typeof value === 'string' && value.trim() !== '') ? Number(value) : NaN;
  return Number.isFinite(size) && size >= 0 ? size : null;
};
function rsyncDownloadPlan(manifest, options, maxFileBytes) {
  let dump = null;
  if (options.restoreType === 'full' || options.restoreType === 'database') {
    const dumpPath = manifest.database?.backup_file;
    if (!dumpPath) throw new Error('No database backup file found in manifest');
    dump = { path: rsyncRestore.assertMirrorRelativePath(dumpPath, 'database dump path'), size: recordedSize(manifest.database.size) };
  }
  const files = [];
  if (['full', 'files', 'selective'].includes(options.restoreType)) {
    const seen = new Set();
    for (const file of resolveRestoreFiles(manifest, options)) {
      const rel = rsyncRestore.assertMirrorRelativePath(file.path, 'manifest file path');
      if (seen.has(rel)) continue;
      seen.add(rel);
      const size = recordedSize(file.size);
      if (size !== null && size > maxFileBytes) {
        throw new Error(`Refusing ${rel}: recorded at ${size} bytes, above the restore size limit of ${maxFileBytes} bytes`);
      }
      files.push({ path: rel, size, checksum: file.checksum });
    }
  }
  const sum = entries => entries.reduce((total, entry) => total + (entry.size || 0), 0);
  const mediaBytes = sum(files);
  // performFilesRestore checks one file at a time through a verified copy in
  // the restore temp dir (the staging volume), removed after each file.
  const largestMedia = files.reduce((max, entry) => Math.max(max, entry.size || 0), 0);
  // What performFilesRestore writes to local disk; managed keys on an S3
  // primary are uploaded through the adapter instead.
  const localMediaBytes = sum(files.filter(entry => !recoveryFiles.remoteDestination(entry.path)));
  return { dump, files, mediaBytes, localMediaBytes, largestMedia, bytes: mediaBytes + (dump?.size || 0) };
}

// A transfer may write what the manifest records plus a little slack (rsync's
// temporary names, directory entries); null when a size is not recorded.
const downloadBudget = entries => (entries.every(entry => entry.size !== null)
  ? entries.reduce((total, entry) => total + entry.size, 0) * 1.01 + 1024 * 1024 : undefined);

// `restore_max_file_size_mb` (restore settings, default from migration 032)
// is the per-object ceiling for everything a restore copies or downloads. A
// manifest size is only a first filter: the object actually read is measured
// too, before (stat / HeadObject) and while (byte counter) it is written, so
// a backup object swapped for a larger one cannot fill the staging or live
// volume before its checksum is ever compared.
const DEFAULT_RESTORE_MAX_FILE_MB = 5000;
async function getRestoreMaxFileBytes() {
  let mb = DEFAULT_RESTORE_MAX_FILE_MB;
  try {
    const row = await db('app_settings')
      .where({ setting_key: 'restore_max_file_size_mb', setting_type: 'restore' })
      .first();
    if (row && row.setting_value != null) {
      let raw = row.setting_value;
      try { raw = JSON.parse(raw); } catch (_) { /* plain string */ }
      const n = Number(raw);
      if (Number.isFinite(n) && n > 0) mb = n;
    }
  } catch (_) {
    // settings table unavailable (fresh install): keep the default
  }
  return Math.floor(mb * 1024 * 1024);
}

// A manifest is also the only place the restore learns how big an object is
// supposed to be; a backup store can lie about both. The manifest is read
// whole into memory by loadManifest(), so bound it separately and tightly.
const MAX_MANIFEST_BYTES = 16 * 1024 * 1024;

// Pipe `source` into `targetPath`, failing the moment more than `maxBytes`
// arrive. pipeline() destroys the source on error; the partial output is
// removed so nothing oversized is left behind.
async function writeBounded(source, targetPath, maxBytes, label, onProgress) {
  let seen = 0;
  const limiter = new Transform({
    transform(chunk, _enc, cb) {
      seen += chunk.length;
      if (seen > maxBytes) {
        return cb(new Error(`${label} exceeds the restore size limit of ${maxBytes} bytes`));
      }
      if (onProgress) onProgress(seen);
      cb(null, chunk);
    },
  });
  try {
    await pipeline(source, limiter, createWriteStream(targetPath));
  } catch (err) {
    await fs.unlink(targetPath).catch(() => {});
    throw err;
  }
}

// HeadObject first so an object the store reports as oversized is refused
// before a byte is fetched; the counter in writeBounded covers a body that
// is longer than its declared ContentLength.
async function downloadS3ObjectBounded(s3Client, key, localPath, maxBytes, { label, expectedSize, onProgress } = {}) {
  const what = label || key;
  if (Number.isFinite(Number(expectedSize)) && Number(expectedSize) > maxBytes) {
    throw new Error(`${what} is recorded at ${expectedSize} bytes, above the restore size limit of ${maxBytes} bytes`);
  }
  const head = await s3Client.getMetadata(key);
  const contentLength = Number(head && head.ContentLength);
  if (Number.isFinite(contentLength) && contentLength > maxBytes) {
    throw new Error(`${what} is ${contentLength} bytes in the backup store, above the restore size limit of ${maxBytes} bytes`);
  }
  await fs.mkdir(path.dirname(localPath), { recursive: true });
  const body = await s3Client.downloadStream(key);
  await writeBounded(body, localPath, maxBytes, what,
    onProgress ? (loaded) => onProgress(loaded, contentLength) : undefined);
}

// Open a manifest entry under the backup root for copying. A hostile backup
// tree can place a symlink at a manifest path, and access()/copyFile() would
// follow it and copy any backend-readable file into managed storage. lstat
// refuses a link or any non-regular leaf, realpath refuses a linked parent
// that leaves the (real) backup root, and the copy reads from a descriptor
// opened O_NOFOLLOW so a swap after the check cannot redirect it.
async function openRestoreSource(realBackupRoot, relPath, maxBytes) {
  const sourcePath = path.join(realBackupRoot, relPath);
  const linkStat = await fs.lstat(sourcePath);
  if (!linkStat.isFile()) {
    throw new Error(linkStat.isSymbolicLink() ? 'source is a symbolic link' : 'source is not a regular file');
  }
  const realSource = await fs.realpath(sourcePath);
  if (pathEscapes(realBackupRoot, realSource)) {
    throw new Error('source resolves outside the backup root');
  }
  if (linkStat.size > maxBytes) {
    throw new Error(`source is ${linkStat.size} bytes, above the restore size limit of ${maxBytes} bytes`);
  }
  const noFollow = fsConstants.O_NOFOLLOW || 0;
  const handle = await fs.open(sourcePath, fsConstants.O_RDONLY | noFollow);
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > maxBytes) {
      throw new Error('source changed while being restored');
    }
  } catch (err) {
    await handle.close().catch(() => {});
    throw err;
  }
  return handle;
}

// GHSA-xfvx: the layered candidate resolution for `manifest.database.backup_file`
// (see performDatabaseRestore), factored out so the containment rule can be
// pinned directly in tests without exercising the surrounding DB-swap/spawn
// side effects. `warn` is an optional `(msg, meta) => void` logger hook.
async function resolveContainedDbBackupCandidates(backupPath, dbBackupFile, warn, sourceFile) {
  const allowedRoots = await getConfiguredBackupRoots(backupPath);
  const rawCandidates = [
    // (1) Honour absolute paths recorded by the dumper.
    path.isAbsolute(dbBackupFile) ? dbBackupFile : null,
    // (2) Relative-to-backupPath as-stored (no basename munging).
    path.join(backupPath, dbBackupFile),
    // (3) Legacy reconstruct. Inherently safe: path.basename() strips any
    // directory component, so this candidate can never escape backupPath.
    path.join(backupPath, 'database', path.basename(dbBackupFile)),
    // (4) Where the dump was written on the host that made the backup
    // (database.source_file, rsync manifests): the relative path above is
    // where the copied-back mirror holds it. Same containment gate, and the
    // caller still verifies the checksum.
    typeof sourceFile === 'string' && path.isAbsolute(sourceFile) ? sourceFile : null,
  ].filter(Boolean);

  return rawCandidates.filter((candidate) => {
    const contained = isContainedInRoots(candidate, allowedRoots);
    if (!contained && warn) {
      warn('Refusing database backup candidate outside configured backup roots', {
        candidate, dbBackupFile,
      });
    }
    return contained;
  });
}

// A dump downloaded from the rsync destination already sits in this run's
// private (0700) staging directory, written by nothing but the finished
// rsync. Rename it there under a fixed safe name (same volume, no second
// copy) and check it against the manifest once more before it is replayed.
async function adoptDownloadedDump(source, stageDir, expectedChecksum, { allowUnverified = false, warn = () => {} } = {}) {
  const linkStat = await fs.lstat(source);
  if (!linkStat.isFile()) throw new Error('The downloaded database dump is not a regular file');
  const dump = path.join(stageDir, source.endsWith('.gz') ? 'dump.gz' : 'dump.db');
  await fs.rename(source, dump);
  try {
    await verifyDatabaseDumpChecksum(dump, expectedChecksum, warn, { allowUnverified });
  } catch (error) {
    await fs.rm(dump, { force: true });
    throw error;
  }
  return { dump, cleanup: () => fs.rm(dump, { force: true }) };
}

// A .gz dump expands next to itself in the restore temp directory, after
// the download or staging copy was sized. Its gzip trailer records the
// expanded size modulo 2^32: a floor of what decompression writes, checked
// against the free space there before it starts (and before the DROP).
async function assertDecompressSpace(gzPath, formatBytes = String) {
  const handle = await fs.open(gzPath, 'r');
  let expanded = 0;
  try {
    const { size } = await handle.stat();
    if (size >= 4) {
      const trailer = Buffer.alloc(4);
      await handle.read(trailer, 0, 4, size - 4);
      expanded = trailer.readUInt32LE(0);
    }
  } finally {
    await handle.close();
  }
  const dir = path.dirname(gzPath);
  const { bavail, bsize } = await fs.statfs(dir);
  const available = bavail * bsize;
  if (expanded > available) {
    throw new rsyncRestore.RestoreRemoteError('RESTORE_INSUFFICIENT_SPACE',
      `Decompressing the database dump needs at least ${formatBytes(expanded)} in ${dir}, `
      + `but only ${formatBytes(available)} are free there. Free up space on that volume (or point TMPDIR at a larger one) and retry.`);
  }
}

async function stageDatabaseDump(source, expectedChecksum, tempDir, { allowUnverified = false, warn = () => {} } = {}) {
  await fs.mkdir(tempDir, { recursive: true });
  const dir = await fs.mkdtemp(path.join(tempDir, 'verified-dump-'));
  const dump = path.join(dir, source.endsWith('.gz') ? 'dump.gz' : 'dump.db');
  try {
    await fs.chmod(dir, 0o700);
    // restore_max_file_size_mb is the ceiling for one media object out of
    // the manifest. The dump is the whole database in one file and restored
    // at any size before it was staged here, so it is bounded by its own
    // measured size and by the room in the staging volume instead.
    const { size } = await fs.lstat(source);
    const { bavail, bsize } = await fs.statfs(dir);
    if (size > bavail * bsize) {
      throw new Error(`The database dump is ${size} bytes but only ${bavail * bsize} bytes are free in ${tempDir} to stage it`);
    }
    const root = await fs.realpath(path.dirname(source));
    const handle = await openRestoreSource(root, path.basename(source), size);
    await writeBounded(handle.createReadStream(), dump, size, 'Database dump');
    await verifyDatabaseDumpChecksum(dump, expectedChecksum, warn, { allowUnverified });
    return { dump, cleanup: () => fs.rm(dir, { recursive: true, force: true }) };
  } catch (error) {
    await fs.rm(dir, { recursive: true, force: true });
    throw error;
  }
}

// psql connection arguments for the target database.
function pgTarget({ host, port, user, database }) {
  return ['-h', host, '-p', String(port), '-U', user, '-d', database];
}

// Database replay can replace the running audit row, or put an older row at
// its numeric ID. Update only this exact run; otherwise append a new record
// after verification so authenticated/explicit-recovery outcomes survive.
async function persistRestoreRun(run, completion) {
  const updated = await db('restore_runs').where({
    id: run.id, started_at: run.record.started_at,
  }).update(completion);
  if (!updated) {
    const result = await db('restore_runs').insert({ ...run.record, ...completion }).returning('id');
    run.id = Array.isArray(result) ? (result[0]?.id || result[0]) : result;
  }
}

// "3.204.0-beta.0" → { core: [3, 204, 0], pre: ['beta', 0] }; null when the
// string is not a semver version (a missing or hand-edited manifest field).
function parseAppVersion(version) {
  const match = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/.exec(String(version ?? '').trim());
  if (!match) return null;
  return {
    core: match.slice(1, 4).map(Number),
    pre: match[4] ? match[4].split('.').map((id) => (/^\d+$/.test(id) ? Number(id) : id)) : [],
  };
}

// Semver precedence: a prerelease sorts below its release, numeric
// identifiers numerically and below alphanumeric ones.
function compareParsedVersions(a, b) {
  for (let i = 0; i < 3; i += 1) {
    if (a.core[i] !== b.core[i]) return a.core[i] < b.core[i] ? -1 : 1;
  }
  if (!a.pre.length && !b.pre.length) return 0;
  if (!a.pre.length) return 1;
  if (!b.pre.length) return -1;
  for (let i = 0; i < Math.max(a.pre.length, b.pre.length); i += 1) {
    const x = a.pre[i]; const y = b.pre[i];
    if (x === undefined) return -1;
    if (y === undefined) return 1;
    if (x === y) continue;
    const xNum = typeof x === 'number'; const yNum = typeof y === 'number';
    if (xNum !== yNum) return xNum ? -1 : 1;
    return x < y ? -1 : 1;
  }
  return 0;
}

/**
 * What the backup's app version means for a restore into this app.
 *
 * - Same version: nothing to say.
 * - Older backup, same release line: the normal case. The post-restore
 *   migrations (step 7c) bring the restored database up to this version, so
 *   it is an info line, not a warning.
 * - Newer backup (a downgrade): this app's code does not know the schema the
 *   backup's migrations left behind, so it warns.
 * - Other release line: stable (3.135.x, no prerelease) and main (-beta.N)
 *   number some migrations differently, and a restore puts the archive's
 *   migration ledger in place, so the target's runner may re-run a migration
 *   whose counterpart already ran under another name (issue 2480's open
 *   cross-line part). Not a defined state, so it warns whatever the order.
 * - Unparsable version on either side: the old mismatch warning.
 */
function assessBackupVersion(backupVersion, currentVersion) {
  if (backupVersion === currentVersion) return null;
  const params = { backupVersion, currentVersion };
  const backup = parseAppVersion(backupVersion);
  const current = parseAppVersion(currentVersion);
  if (!backup || !current) {
    return { severity: 'warning', code: 'version_unknown', params,
      message: `Version mismatch: backup from v${backupVersion}, current v${currentVersion}` };
  }
  if ((backup.pre.length > 0) !== (current.pre.length > 0)) {
    return { severity: 'warning', code: 'version_other_line', params,
      message: `Backup from another release line: backup from v${backupVersion}, current v${currentVersion}` };
  }
  const order = compareParsedVersions(backup, current);
  if (order > 0) {
    return { severity: 'warning', code: 'version_newer', params,
      message: `Backup is from a newer version: backup from v${backupVersion}, current v${currentVersion}` };
  }
  if (order < 0) {
    return { severity: 'info', code: 'version_older', params,
      message: `Backup from v${backupVersion} will be migrated to v${currentVersion} after the restore` };
  }
  return null;
}

// The portable import's refusal (ledgerRefusal), with its code leading the
// message as the other restore codes do, so the stored error_message carries
// it to the wizard.
function ledgerRefusalError(refusal, extra = {}) {
  return Object.assign(new rsyncRestore.RestoreRemoteError(refusal.code, refusal.message), {
    statusCode: refusal.statusCode, unknownMigrations: refusal.unknownMigrations, ...extra,
  });
}

const { formatBytes } = require('../utils/formatBytes');
const os = require('os');

/**
 * Restore Service with Extreme Safety Measures
 * 
 * This service handles restoration of backups with multiple safety checks,
 * validation, and rollback capabilities. It prioritizes data safety over speed.
 * 
 * Features:
 * - Pre-restore validation and integrity checks
 * - Automatic pre-restore backup creation
 * - Atomic operations where possible
 * - Comprehensive rollback capability
 * - Detailed logging of every action
 * - Dry-run mode for testing
 * - Multiple restore options (full, database-only, files-only, selective)
 * - Local, S3 and rsync restore sources
 * - Post-restore verification
 * 
 * @class RestoreService
 */
class RestoreService {
  constructor() {
    this.isRunning = false;
    this.currentProgress = null;
    this.restoreLog = [];
    this.preRestoreBackupPath = null;
    // What moveAsideUnknownFiles moved this run, for the rollback.
    this.recoveryMoves = null;
    // Snapshot of operator-meta settings (e.g. `restore_allow_force`)
    // captured by performDatabaseRestore BEFORE the DROP DATABASE.
    // Drained by restore() AFTER post-restore verification passes so
    // the replay doesn't inflate the row-count check. Reset per run
    // via beforeRestore() to keep state from leaking across calls.
    this.preservedMetaSnapshot = [];
    this.generationIndexSnapshot = null;
    this.portableRuntimeSnapshot = null;
    this.dbType = knexConfig.client === 'pg' ? 'postgresql' : 'sqlite';
    this.tempDir = path.join(os.tmpdir(), 'picpeak-restore');
  }

  /**
   * Main restore method with comprehensive safety checks
   * 
   * @param {Object} options - Restore options
   * @param {string} options.source - Backup source (file path or S3 URL)
   * @param {string} options.manifestPath - Path to backup manifest
   * @param {string} options.restoreType - 'full', 'database', 'files', or 'selective'
   * @param {Array} options.selectedItems - For selective restore, array of items to restore
   * @param {boolean} options.dryRun - If true, performs validation only
   * @param {boolean} options.skipPreBackup - Skip automatic pre-restore backup (dangerous!)
   * @param {boolean} options.force - Force restore even with warnings (dangerous!)
   * @param {Object} options.s3Config - S3 configuration for S3-based backups
   * @returns {Promise<Object>} - Restore result
   */
  async restore(options) {
    return applicationWork.track('native-restore', () => this.coordinated(options));
  }

  // Only the trusted install-from-backup boot hook uses this entry point.
  // It runs before readiness and before ordinary writers/background jobs.
  async restoreDuringStartup(options) {
    return applicationWork.track('native-startup-restore', () => this.coordinated(options));
  }

  // A native restore replaces the database, including the control rows of a
  // portable restore. Where this runtime takes part in one (it registered),
  // the restore holds the shared ingress slot so no registration is lost
  // between its snapshot and replay. Everywhere else, including every host
  // that cannot run a portable restore, it runs exactly as it always did.
  async coordinated(options) {
    const coordinator = require('./portableRestoreCoordinator');
    await coordinator.admitUpload();
    if (!coordinator.isRegistered()) return this.performRestore(options);
    return require('./portableRestoreIngress').withIngress(async () => {
      const result = await this.performRestore(options);
      await coordinator.admitUpload();
      return result;
    });
  }

  async performRestore(options) {
    if (this.isRunning) {
      throw new Error('Restore operation already in progress');
    }

    this.isRunning = true;
    this.restoreLog = [];
    this.preservedMetaSnapshot = [];  // reset per run
    this.remoteStageDir = null;
    this.preRestoreBackupPath = null;
    this.recoveryMoves = null;
    // Set when the rollback failed: the safety backup is then the operator's
    // way back, so the cleanup below leaves it in place.
    let keepPreRestoreBackup = false;
    this.generationIndexSnapshot = null;
    this.portableRuntimeSnapshot = null;
    // A run started from the admin API is known by the start time it was
    // given (/admin/restore/start returns it); the row keeps it exactly.
    const givenStart = options.runStartedAt ? new Date(options.runStartedAt) : null;
    const startTime = givenStart && Number.isFinite(givenStart.getTime()) ? givenStart : new Date();
    let restoreRun = null;
    // Flipped right before step 6, the first step that writes to this
    // install. Everything before it (validation, disk space, the safety
    // backup, the S3 download) only reads the destination, so a failure
    // there left it exactly as it was.
    let destinationTouched = false;
    // A restore point read from the rsync destination: the private staging
    // directory it is downloaded into, removed when the run ends.
    let remoteStage = null;

    try {
      // Validate options
      this.validateRestoreOptions(options);
      this.log('info', 'Starting restore operation', { options: this.sanitizeOptions(options) });

      // Create restore run record
      const runRecord = {
        // ISO text has the same identity in PostgreSQL and SQLite (and
        // avoids cross-realm Date coercion in SQLite-backed fixtures).
        started_at: startTime.toISOString(),
        status: 'running',
        restore_type: options.restoreType,
        source: options.source,
        manifest_path: options.manifestPath,
        is_dry_run: options.dryRun || false
      };
      const result = await db('restore_runs').insert(runRecord).returning('id');
      const runId = Array.isArray(result) ? (result[0]?.id || result[0]) : result;

      restoreRun = { id: runId, record: runRecord };

      // Step 1: Load and validate manifest
      this.updateProgress('Loading and validating manifest...');
      let manifestFile = options.manifestPath;
      let rsyncConfig = null;
      if (options.source === 'rsync') {
        // The trusted boot hook passes settings from the environment; the
        // routes never do, so the wizard always uses the configured ones.
        rsyncConfig = options.rsyncConfig || await require('./backupService').getBackupConfig();
        remoteStage = await this.createRemoteStage();
        this.remoteStageDir = remoteStage.dir;
        this.updateProgress('Downloading the manifest from the rsync destination...');
        [{ path: manifestFile }] = await rsyncRestore.fetchRemoteManifests(rsyncConfig, remoteStage.manifestDir,
          { name: rsyncRestore.parseRemoteManifestRef(options.manifestPath) });
      }
      // A remote manifest is untrusted input like any other: same signature
      // check, same recovery-approval rule.
      const manifest = await this.loadAndValidateManifest(manifestFile, options.s3Config);
      if (remoteStage && !rsyncRestore.isRemoteMirrorManifest(manifest)) {
        throw new rsyncRestore.RestoreRemoteError('RESTORE_REMOTE_MANIFEST_UNSUPPORTED',
          'The manifest on the rsync destination does not describe an rsync mirror (mirror-v1); refusing to restore it from there');
      }
      const authentication = backupManifest.getAuthentication(manifest);
      this.log(authentication.authenticated ? 'info' : 'warn', 'Backup manifest authentication outcome', authentication);
      // Mandatory before force/dry-run, safety backup, or any restore sink.
      if (options.restoreType === 'full' || options.restoreType === 'database') {
        requireContentChecksum(manifest, manifest.database.checksum, 'database dump');
      }
      if (['full', 'files', 'selective'].includes(options.restoreType)) {
        for (const file of resolveRestoreFiles(manifest, options)) requireContentChecksum(manifest, file.checksum, file.path);
      }
      assertCompleteFileRestore(manifest, options);
      const backupConfig = await require('./backupService').getBackupConfig();
      const selectedBackup = remoteStage ? remoteStage.root : await resolveBackupPointLocation(manifest, options, backupConfig);
      this.log('info', 'Manifest loaded and validated', {
        backupId: manifest.backup.id,
        backupType: manifest.backup.type,
        backupTime: manifest.backup.timestamp
      });

      // Step 2: Pre-restore validation
      this.updateProgress('Performing pre-restore validation...');
      const validation = await this.performPreRestoreValidation(manifest, options);
      
      if (!validation.isValid && !options.force) {
        throw new Error(`Pre-restore validation failed: ${validation.errors.join(', ')}`);
      }

      if (validation.warnings.length > 0) {
        this.log('warn', 'Pre-restore validation warnings', { warnings: validation.warnings });
        // Only block actual restores (not dry runs/validations) on warnings
        if (!options.force && !options.dryRun) {
          throw new Error(`Restore blocked due to warnings (use force to override): ${validation.warnings.join(', ')}`);
        }
      }

      // Step 3: Check disk space
      this.updateProgress('Checking available disk space...');
      const spaceCheck = await this.checkDiskSpace(manifest, options);
      if (!spaceCheck.hasEnoughSpace) {
        throw new Error(`Insufficient disk space. Required: ${spaceCheck.requiredFormatted}, Available: ${spaceCheck.availableFormatted}`);
      }
      if (remoteStage) {
        remoteStage.plan = rsyncDownloadPlan(manifest, options, await getRestoreMaxFileBytes());
        await this.checkRemoteStagingSpace(remoteStage);
      }

      // Dry run mode - stop here after validation
      if (options.dryRun) {
        this.log('info', 'Dry run completed successfully');
        
        await db('restore_runs').where('id', runId).update({
          completed_at: new Date().toISOString(),
          status: 'completed',
          statistics: JSON.stringify({
            dryRun: true,
            authentication,
            validation,
            spaceCheck,
            manifest: {
              backupId: manifest.backup.id,
              fileCount: manifest.files.count,
              totalSize: manifest.files.total_size
            }
          })
        });

        return {
          success: true,
          dryRun: true,
          validation,
          spaceCheck,
          logs: this.restoreLog
        };
      }

      // Step 4: Create pre-restore backup (unless explicitly skipped)
      if (!options.skipPreBackup) {
        this.updateProgress('Creating pre-restore safety backup...');
        this.preRestoreBackupPath = await this.createPreRestoreBackup(options, manifest);
        this.log('info', 'Pre-restore backup created', { path: this.preRestoreBackupPath });
      } else {
        this.log('warn', 'Pre-restore backup skipped at user request');
      }

      // Step 5: Use the selected restore point, not today's destination or
      // another run's mirror. The wizard's source type tokens were resolved
      // and their roots validated before any destructive restore work.
      let localBackupPath = selectedBackup;
      if (selectedBackup.startsWith('s3://')) {
        this.updateProgress('Downloading backup from S3...');
        localBackupPath = await this.downloadFromS3(selectedBackup, manifest, options);
      } else if (remoteStage) {
        // Again, now that the safety backup sits in the same temp directory.
        await this.checkRemoteStagingSpace(remoteStage);
        await this.downloadFromRsync(rsyncConfig, remoteStage, manifest);
      }

      // Step 6: Perform the actual restore based on type
      destinationTouched = true;
      let restoreResult;
      // Set by the full/database branches; acted on after step 7c so the
      // schema — and any data conversion those migrations perform — is in
      // place before the live face worker can claim a row.
      let needsFaceRequeue = false;
      let migrationsApplied = true;
      switch (options.restoreType) {
      case 'full':
        restoreResult = await this.performFullRestore(localBackupPath, manifest, options);
        // Deferred to after step 7c — see the requeue there.
        needsFaceRequeue = true;
        break;
      case 'database':
        restoreResult = await this.performDatabaseRestore(localBackupPath, manifest, options);
        // The rows are rolled back here too, the files stay: see moveAsideUnknownFiles.
        restoreResult.recoveredFiles = await this.moveAsideUnknownFiles(manifest);
        needsFaceRequeue = true;
        break;
      case 'files':
        restoreResult = await this.performFilesRestore(localBackupPath, manifest, options);
        break;
      case 'selective':
        restoreResult = await this.performSelectiveRestore(localBackupPath, manifest, options);
        break;
      default:
        throw new Error(`Unknown restore type: ${options.restoreType}`);
      }

      // Step 7: Post-restore verification
      this.updateProgress('Performing post-restore verification...');
      const verification = await this.performPostRestoreVerification(manifest, options);
      
      if (!verification.isValid) {
        this.log('error', 'Post-restore verification failed', { errors: verification.errors });
        // Rolled back once, by the catch below (it rolled back twice when
        // this called attemptRollback as well).
        throw new Error(`Post-restore verification failed: ${verification.errors.join(', ')}`);
      }

      // Step 7-renditions: see markRestoredRenditions.
      await this.markRestoredRenditions(options, restoreResult);

      // Step 7a: every admin, customer and gallery JWT issued before the
      // identity tables were replaced must stop authenticating — a numeric
      // id in an old token may now name a different or re-enabled principal.
      // Same cutoff the portable import stamps (sessionCutoff.js). Written
      // AFTER verification, like the meta replay below: on a backup that
      // predates the setting the upsert inserts an app_settings row, which
      // would put the table one over the manifest's row count and fail a
      // valid restore. A failed verification rolls back, and attemptRollback
      // stamps the cutoff itself.
      if (options.restoreType === 'full' || options.restoreType === 'database') {
        await invalidateSessionsIssuedSoFar();
        this.log('info', 'Sessions issued before the restore invalidated');
        // Every dump holds its own backup run as 'running'; nothing would
        // ever end the rows it brought back (interruptedRuns.js).
        await require('./interruptedRuns').markRestoredRuns(startTime.getTime());
      }

      // Step 7b: Replay operator-meta settings AFTER verification.
      //
      // `performDatabaseRestore` stashed the pre-DROP snapshot of
      // operator-meta keys on `this.preservedMetaSnapshot`. We drain
      // it here, AFTER verification has already confirmed the
      // restored DB matches the backup's row counts. Running this
      // upsert sequence here instead of inside performDatabaseRestore
      // (where it used to live) prevents the replay from inflating
      // the post-restore row count and tripping the verification
      // check — see the round-3 PR #596 notes for the full story.
      //
      // UPSERT by setting_key: if the backup had the same key with a
      // different value, we overwrite; if the row doesn't exist in
      // the backup, we insert. Either way the operator's pre-restore
      // policy survives. SQLite branch leaves the snapshot empty so
      // this block is a no-op there.
      if (this.preservedMetaSnapshot && this.preservedMetaSnapshot.length > 0) {
        try {
          for (const row of this.preservedMetaSnapshot) {
            await db('app_settings')
              .insert({
                setting_key: row.setting_key,
                setting_value: row.setting_value,
                setting_type: row.setting_type || 'restore',
                updated_at: new Date(),
              })
              .onConflict('setting_key')
              .merge({
                setting_value: row.setting_value,
                updated_at: new Date(),
              });
          }
          this.log('info', `Replayed ${this.preservedMetaSnapshot.length} restore-meta setting(s) post-verification`);
        } catch (err) {
          this.log('warn', `Could not replay restore-meta settings (admin may need to re-set them): ${err.message}`);
        }
      }

      // The restored ledger was checked in the dump before the swap; this
      // reads it from the restored database, drops the other line's twins so
      // this code's counterparts run in step 7c, and refuses (rolling back) what
      // the dump check could not read (issue 2480).
      if (options.restoreType === 'full' || options.restoreType === 'database') {
        await this.reconcileRestoredLedger();
      }

      // Step 7c: Apply any post-backup migrations to the restored DB.
      //
      // The backup carries the schema state of whatever migrations had
      // been applied at backup time. If the running image is NEWER —
      // because the admin upgraded picpeak between when the backup
      // was taken and when they restored — the restored DB ends up
      // mismatched against the running code: queries fail, new
      // columns are missing, new tables don't exist.
      //
      // Previously the comment said "deferred to next container
      // restart" — but that left the running process serving a
      // mismatched schema until the operator manually restarted.
      // Not acceptable per the "backup must restore completely even
      // when new features have been added in the meantime" contract.
      //
      // Implementation: run migrations/run-migrations-safe.js (the
      // `migrate:safe` script) in a `node` subprocess. Running it as a
      // subprocess means no risk to our reinit'd pool (subprocess gets
      // its own knex instance, destroys it on exit; our parent pool
      // is untouched). Idempotent — migrations already applied are
      // tracked in the restored `migrations` table and get skipped.
      //
      // A failure does not roll the restore back: the restore data is in
      // place and the next container restart's wait-for-db.sh retries. But
      // when the ledger then still misses a core migration, the instance is
      // held in maintenance mode and the restore is not reported as a
      // success (step 7d, issue 2480).
      try {
        this.log('info', 'Applying post-restore migrations to restored database...');
        this.updateProgress('Applying any post-backup migrations...');
        const backendRoot = path.join(__dirname, '..', '..');
        // Invoked via node directly — the runtime image ships no npm
        // (see Dockerfile), and an ENOENT here would be swallowed by the
        // non-fatal catch below, silently skipping post-restore migrations.
        const { stderr } = await spawnAsync('node', ['migrations/run-migrations-safe.js'], {
          cwd: backendRoot,
          env: { ...process.env },
        });
        if (stderr && stderr.trim()) {
          this.log('info', `Post-restore migrate:safe stderr: ${stderr.slice(0, 500)}`);
        }
        this.log('info', 'Post-restore migrations applied');
      } catch (migErr) {
        // Also gates the face requeue below: a pre-#1163 backup whose
        // migration 187 did not run still holds event-relative external
        // paths, and queueing those hands the live worker rows it will
        // resolve from the media root and mark 'failed' — a state the later
        // retry does not clear.
        migrationsApplied = false;
        this.log('warn',
          'Post-restore migrate:safe failed — restore data is in place but the schema may lag the running image. ' +
          `A container restart will retry via wait-for-db.sh. Error: ${migErr.message}`);
      }

      // Step 7d: see holdForPendingMigrations.
      const migrationsPending = migrationsApplied ? null : await this.holdForPendingMigrations();

      // The restored rows may be at rendition_version 0 (a pre-311 database
      // the migration above just set back, or legacy rows the backup carried)
      // and the boot-time refresh has long finished (issue 2096).
      if ((options.restoreType === 'full' || options.restoreType === 'database') && migrationsApplied) {
        try {
          require('./renditionRefresh').requestPass();
        } catch (err) {
          this.log('warn', `Could not schedule the rendition refresh: ${err.message}`);
        }
      }

      // Documents the source read from its legacy root (<cwd>/storage) were
      // backed up under a storage-relative path; point their rows at it once
      // both the rows and the files are back (legacyStoredFiles.js).
      // After the migrations, which leave these outside-root values alone.
      // Every restore type: a database restore followed by a separate files
      // restore only has both halves in place after the second one.
      if (manifest.metadata && manifest.metadata.stored_path_map) {
        try {
          const { applyStoredPathMap, holdsBytes } = require('../utils/legacyStoredFiles');
          const root = getStoragePath();
          const sums = manifest.metadata.stored_path_sha256 || {};
          // Only where the backed-up bytes are actually there: after a partial
          // restore a different file may sit at the mapped path.
          // A files-only or selective restore leaves the live rows: those are
          // moved only when the document they name is gone.
          const updated = await applyStoredPathMap(db, manifest.metadata.stored_path_map,
            (rel) => holdsBytes(path.join(root, ...rel.split('/')), sums[rel]),
            { onlyUnreadable: !['full', 'database'].includes(options.restoreType) });
          if (updated) this.log('info', `Pointed ${updated} restored document path(s) at their backed-up location`);
        } catch (err) {
          this.log('warn', `Updating restored document paths failed: ${err.message}`);
        }
      }

      // The standard contract template was checked against the database
      // this restore replaced (#1445).
      require('./contract/defaultTemplate').forgetEnsured();
      require('./contractBlocksService').forgetSeeded();
      // A restored profile may still carry the retired PDF font path (#1445);
      // the renderer no longer reads it, so move it into the uploaded fonts
      // now rather than at the next restart.
      if (migrationsApplied) {
        try {
          await require('./pdf/uploadedFonts').migrateLegacyFont();
        } catch (err) {
          this.log('warn', `Moving the restored custom PDF font failed: ${err.message}`);
        }
      }

      // Faces last (#1163). This used to run in step 6, before the migrations
      // above. On a backup predating migration 187 that meant queueing rows
      // whose external_relpath was still relative to events.external_path
      // while the running code resolves from the media root — so the live
      // worker resolved them against the wrong path and marked them 'failed',
      // a state the later fold does not clear and only an explicit Re-scan
      // does. The files are already in place by step 6, so deferring costs
      // nothing and closes that window.
      if (needsFaceRequeue && migrationsApplied) {
        await this.requeueFaceScans();
      } else if (needsFaceRequeue) {
        this.log('warn', 'Skipping face requeue — post-restore migrations did not complete, so photo paths may be unconverted');
      }

      // Step 8: Clean up temporary files
      if (localBackupPath !== options.source && !remoteStage) {
        await fs.unlink(localBackupPath).catch(err => 
          this.log('warn', 'Failed to clean up temporary backup file', { error: err.message })
        );
      }

      // Calculate duration
      const endTime = new Date();
      const durationSeconds = Math.round((endTime - startTime) / 1000);

      if (migrationsPending) {
        const message = migrationsPending.length > 0
          ? `The backup was restored, but ${migrationsPending.length} database migration(s) have not run on it `
            + `(first: ${migrationsPending[0]}).`
          : 'The backup was restored, but the post-restore migrations failed and the migration ledger could not be read.';
        const error = `${message} Maintenance mode is on so visitors are not served a database that lags this version. `
          + 'Run "node migrations/run-migrations-safe.js" or restart the container, then turn maintenance mode off.';
        await persistRestoreRun(restoreRun, {
          completed_at: endTime.toISOString(),
          status: 'migrations_pending',
          was_successful: false,
          error_message: error,
          duration_seconds: durationSeconds,
          pre_restore_backup_path: this.preRestoreBackupPath,
          statistics: JSON.stringify({ ...restoreResult, verification, authentication, migrationsPending,
            log: this.restoreLog, durationSeconds })
        });
        await this.sendRestoreNotification('failed', { restoreType: options.restoreType, error });
        this.log('error', error, { migrationsPending });
        if (require('./restoreRecovery').watcherHeld()) {
          // On a schema that lags this version, imports would fail; the
          // restart that runs the migrations starts it.
          this.log('warn', 'The file watcher stays stopped until the backend restarts with the migrations applied');
        }
        return {
          success: false,
          migrationsPending,
          maintenance: true,
          error,
          duration: durationSeconds,
          result: restoreResult,
          verification,
          preRestoreBackup: this.preRestoreBackupPath,
          logs: this.restoreLog
        };
      }

      // Verified, migrated and done, with the gallery folders sorted in this
      // run: the watcher held by this run or an earlier failed one can scan
      // them again. A files-only or selective restore sorted nothing.
      // Not while files were left in place (links in the gallery folders):
      // its scan would publish them at once.
      const leftovers = restoreResult && restoreResult.recoveredFiles && restoreResult.recoveredFiles.unmovedLeftovers;
      if (leftovers && leftovers.files.length > 0) {
        this.log('warn', `Auto-import stays off in this process: ${leftovers.count} file(s) the backup does not hold `
          + 'were left in the gallery folders because they hold links. Move them out of events/active/ (listed in the '
          + 'restore result) before the backend restarts, or its start-up scan imports them as visible photos.');
      } else if (this.recoveryMoves) {
        await this.resumeHeldWatcher('after the restore');
      }

      // Update restore run record
      await persistRestoreRun(restoreRun, {
        completed_at: endTime.toISOString(),
        status: 'completed',
        // Default for the column is `false`. Without this line, every
        // SUCCESSFUL restore ends up with `status='completed',
        // was_successful=false` — which the BackupDashboard "last
        // successful restore" widget then filters out, and any future
        // audit query that gates on was_successful misses the row
        // entirely. Cosmetic but enough to mislead an operator
        // scanning restore history. Catches Ralf 2026-06-01 + maintainer
        // PR #596 review note about the cosmetic.
        was_successful: true,
        duration_seconds: durationSeconds,
        pre_restore_backup_path: this.preRestoreBackupPath,
        statistics: JSON.stringify({
          ...restoreResult,
          verification,
          authentication,
          log: this.restoreLog,
          durationSeconds
        })
      });

      // Send success notification
      await this.sendRestoreNotification('success', {
        restoreType: options.restoreType,
        duration: durationSeconds,
        filesRestored: restoreResult.filesRestored || 0,
        backupId: manifest.backup.id
      });

      this.log('info', 'Restore completed successfully', {
        duration: `${durationSeconds}s`,
        result: restoreResult
      });

      return {
        success: true,
        duration: durationSeconds,
        result: restoreResult,
        verification,
        preRestoreBackup: this.preRestoreBackupPath,
        logs: this.restoreLog
      };

    } catch (error) {
      this.log('error', 'Restore failed', { error: error.message, stack: error.stack });
      // A check inside the restore step that refused before its first write
      // (the dump's migration ledger, issue 2480).
      if (error && error.beforeDestinationChange === true) destinationTouched = false;

      // Always attempt rollback when a pre-restore backup exists.
      // Historically rollback was only triggered when post-restore
      // verification failed (inside the try block) — anything that
      // threw earlier (path-resolution bugs, pg_restore failure, file
      // copy errors) left the destination half-clobbered and forced
      // the admin to do another reset-from-volume cycle before the
      // next attempt could be honest. Fixing the rollback here closes
      // the "every failed restore makes the next one worse" footgun.
      let rollbackAttempted = false;
      let rollbackSucceeded = false;
      let rollbackError = null;
      if (!destinationTouched) {
        // Nothing to roll back: replaying the safety backup would only
        // rewrite the install with the state it already has.
        this.log('info', 'Restore stopped before any change to this install — nothing to roll back');
      } else if (this.preRestoreBackupPath) {
        rollbackAttempted = true;
        try {
          this.log('info', 'Attempting rollback from pre-restore safety backup', {
            path: this.preRestoreBackupPath,
          });
          await this.attemptRollback(this.preRestoreBackupPath);
          rollbackSucceeded = true;
          this.log('info', 'Rollback completed');
        } catch (rbErr) {
          rollbackError = rbErr.message;
          keepPreRestoreBackup = true;
          this.log('error', 'Rollback FAILED — install may be in a partial state',
            { error: rbErr.message, stack: rbErr.stack });
        }
      } else {
        this.log('warn', 'No pre-restore backup available — cannot auto-rollback. ' +
          'Destination may be in a partial state. Verify business-docs/ and the DB before retrying.');
      }

      // The watcher stopped by a move-aside that failed (issue 2699) starts
      // again only once the rollback has brought the rows back: before, its
      // scan would publish the files still in the gallery folders.
      // Only the run that stopped it: rolling back a later run returns to the
      // state the earlier failed one left, files without rows included.
      if (rollbackSucceeded && this.recoveryMoves && this.recoveryMoves.heldWatcher) {
        await this.resumeHeldWatcher('after the rollback');
      } else if (require('./restoreRecovery').watcherHeld()) {
        this.log('error', 'The file watcher stays stopped: files the backup does not hold may still be in the gallery '
          + 'folders without a row. Move them out of storage/events/active/ (the restore error names them) before '
          + 'restarting the backend, or its start-up scan imports them as visible photos.');
      }

      // Update restore run record. We persist BOTH the original
      // restore failure AND the rollback status so the admin can tell
      // from a single SQL query which scenario they're in:
      //   - rollback succeeded → destination is back to pre-restore state, safe to retry
      //   - rollback failed   → partial state, admin must inspect before next attempt
      //   - rollback skipped  → user opted out via skipPreBackup; same as above
      //   - status 'blocked'  → stopped in pre-flight, nothing was changed
      if (restoreRun) {
        const failureMessage = !destinationTouched
          ? `${error.message} (stopped before any change — this install was not modified)`
          : rollbackAttempted
            ? (rollbackSucceeded
              ? `${error.message} (rolled back successfully to pre-restore state)`
              : `${error.message} | ROLLBACK ALSO FAILED: ${rollbackError} — destination is in a partial state, inspect before retrying`)
            : `${error.message} (no pre-restore backup available — destination may be partial)`;
        // After a failed rollback the database can be empty (no
        // restore_runs table): the restore's own error still goes out.
        await persistRestoreRun(restoreRun, {
          completed_at: new Date().toISOString(),
          status: destinationTouched ? 'failed' : 'blocked',
          error_message: failureMessage,
          was_rollback_attempted: rollbackAttempted,
          restore_log: JSON.stringify(this.restoreLog)
        }).catch(recordError => this.log('error', 'Could not record the failed restore run', {
          error: recordError.message, failure: failureMessage,
        }));
      }

      // Send failure notification
      await this.sendRestoreNotification('failure', {
        error: error.message,
        restoreType: options.restoreType,
        rollbackAttempted,
        rollbackSucceeded,
      });

      throw error;

    } finally {
      this.isRunning = false;
      this.currentProgress = null;
      this.remoteStageDir = null;
      if (remoteStage) {
        await fs.rm(remoteStage.dir, { recursive: true, force: true }).catch(err =>
          this.log('warn', 'Failed to remove the rsync download staging directory', { error: err.message }));
      }
      
      // Clean up temp directory
      try {
        if (keepPreRestoreBackup) {
          const kept = path.basename(this.preRestoreBackupPath);
          for (const entry of await fs.readdir(this.tempDir)) {
            if (entry !== kept) await fs.rm(path.join(this.tempDir, entry), { recursive: true, force: true });
          }
          this.log('warn', `Pre-restore safety backup kept for a manual restore: ${this.preRestoreBackupPath}`);
        } else {
          await fs.rmdir(this.tempDir, { recursive: true });
        }
      } catch (err) {
        // Ignore cleanup errors
      }
    }
  }

  /**
   * Validate restore options
   */
  validateRestoreOptions(options) {
    if (!options.source) {
      throw new Error('Backup source is required');
    }

    if (!options.manifestPath) {
      throw new Error('Manifest path is required');
    }

    if (!options.restoreType) {
      throw new Error('Restore type is required');
    }

    const validTypes = ['full', 'database', 'files', 'selective'];
    if (!validTypes.includes(options.restoreType)) {
      throw new Error(`Invalid restore type. Must be one of: ${validTypes.join(', ')}`);
    }

    if (options.restoreType === 'selective' && (!options.selectedItems || options.selectedItems.length === 0)) {
      throw new Error('Selected items are required for selective restore');
    }

    if ((options.source === 's3' || options.source.startsWith('s3://')) && !options.s3Config) {
      throw new Error('S3 configuration is required for S3-based backups');
    }

    // A restore point on the rsync destination is named, never a path.
    if ((options.source === 'rsync') !== rsyncRestore.isRemoteManifestRef(options.manifestPath)) {
      throw new Error('A restore from the rsync destination takes source "rsync" with a manifest named rsync:manifests/<file>');
    }
    if (options.source === 'rsync') rsyncRestore.parseRemoteManifestRef(options.manifestPath);
  }

  /**
   * Load and validate manifest
   */
  async loadAndValidateManifest(manifestPath, s3Config) {
    let manifest;

    if (manifestPath.startsWith('s3://')) {
      // Download manifest from S3
      const tempManifestPath = path.join(this.tempDir, 'manifest.json');
      await fs.mkdir(this.tempDir, { recursive: true });
      await this.downloadFileFromS3(manifestPath, tempManifestPath, s3Config);
      manifest = await backupManifest.loadManifest(tempManifestPath, { allowRecovery: true });
    } else {
      manifest = await backupManifest.loadManifest(manifestPath, { allowRecovery: true });
    }

    // Validate manifest
    backupManifest.validateManifest(manifest, { allowRecovery: true });

    return manifest;
  }

  /**
   * Perform pre-restore validation
   */
  async performPreRestoreValidation(manifest, options) {
    const validation = {
      isValid: true,
      errors: [],
      warnings: [],
      // The same warnings with a code and their values, plus info lines,
      // so the wizard can explain each one before the restore is started.
      notices: []
    };
    const warn = (code, message, params = {}) => {
      validation.warnings.push(message);
      validation.notices.push({ severity: 'warning', code, message, params });
    };

    try {
      // Check backup integrity. MUST delegate to verifyManifestChecksum rather
      // than recomputing here — that helper owns the legacy-serialization and
      // keyed/unkeyed fallbacks (GHSA-hgp8). Recomputing with the default
      // canonical+keyed settings rejected every backup written before those
      // changes, i.e. every existing one.
      //
      // Called UNCONDITIONALLY: the old `if (…total_checksum)` guard meant an
      // attacker who could rewrite the backup store simply deleted the field
      // to skip verification altogether. The helper owns that case now and
      // rejects it.
      const checksumResult = backupManifest.verifyManifestChecksum(manifest, { allowRecovery: true });
      checksumResult.warnings.forEach((w) => this.log('warn', w));
      if (!checksumResult.valid) {
        validation.errors.push(checksumResult.error || 'Manifest checksum verification failed');
        validation.isValid = false;
      }

      // Check backup age
      const backupAge = Date.now() - new Date(manifest.backup.timestamp).getTime();
      const ageInDays = backupAge / (1000 * 60 * 60 * 24);
      if (ageInDays > 30) {
        const days = Math.round(ageInDays);
        warn('backup_age', `Backup is ${days} days old`, { days });
      }

      // Check version compatibility (see assessBackupVersion)
      const currentVersion = require('../../package.json').version;
      const versionNotice = assessBackupVersion(manifest.application.version, currentVersion);
      if (versionNotice && versionNotice.severity === 'warning') {
        warn(versionNotice.code, versionNotice.message, versionNotice.params);
      } else if (versionNotice) {
        validation.notices.push(versionNotice);
      }

      // Check database compatibility
      if (options.restoreType === 'full' || options.restoreType === 'database') {
        const currentDbType = this.dbType;
        if (manifest.database.type !== currentDbType) {
          validation.errors.push(
            `Database type mismatch: backup is ${manifest.database.type}, current is ${currentDbType}`
          );
          validation.isValid = false;
        }
      }

      // Check if restoring would overwrite existing data.
      //
      // NOTE: pg-driver returns `count('* as count')` as a STRING (it
      // serialises `bigint` to string to avoid JS precision loss for
      // huge counts) — see PR #596 review for the `bigint`-as-string
      // discussion. Both blocks below coerce to `Number` before
      // comparing AND before interpolating into the warning text, so
      // the count renders as `5` not `"5"` regardless of DB driver.
      // Don't drop the `Number()` calls without also re-auditing the
      // strict-equality call sites flagged in the same review.
      if (options.restoreType === 'full' || options.restoreType === 'database') {
        const eventCount = await db('events').count('* as count').first();
        const eventCountN = Number(eventCount?.count || 0);
        if (eventCountN > 0) {
          warn('existing_events', `Database contains ${eventCountN} existing events that will be overwritten`, { count: eventCountN });
        }
      }

      // Check for active users (same coercion contract as above).
      const activeUsers = await db('admin_users')
        .where('is_active', formatBoolean(true))
        .count('* as count')
        .first();
      const activeUsersN = Number(activeUsers?.count || 0);
      if (activeUsersN > 0) {
        warn('active_admins', `There are ${activeUsersN} active admin users`, { count: activeUsersN });
      }

    } catch (error) {
      validation.errors.push(`Validation error: ${error.message}`);
      validation.isValid = false;
    }

    return validation;
  }

  /**
   * Check available disk space
   */
  async checkDiskSpace(manifest, options) {
    try {
      const storagePath = getStoragePath();

      // Calculate required space (with 20% buffer)
      let requiredBytes = 0;
      if (options.restoreType === 'full' || options.restoreType === 'files') {
        requiredBytes = (manifest.files?.total_size || 0) * 1.2;
      }
      if (options.restoreType === 'full' || options.restoreType === 'database') {
        requiredBytes += (manifest.database?.size || 0) * 1.2;
      }

      // Try to get disk space using df command (works on Linux and macOS)
      let availableBytes = 0;
      let diskCheckSucceeded = false;
      try {
        // Use root path as fallback if storage path doesn't exist yet
        const checkPath = await fs.access(storagePath).then(() => storagePath).catch(() => '/');
        const { stdout } = await spawnAsync('df', ['-k', checkPath]);
        // Parse df output: last line, 4th column is available KB
        const lines = stdout.trim().split('\n');
        const lastLine = lines[lines.length - 1];
        const columns = lastLine.trim().split(/\s+/);
        const parsed = parseInt(columns[3]);
        if (!isNaN(parsed) && parsed > 0) {
          availableBytes = parsed * 1024; // Convert from KB to bytes
          diskCheckSucceeded = true;
        }
      } catch (dfError) {
        this.log('warn', 'Could not determine available disk space', { error: dfError.message });
      }

      // If disk check failed, return optimistic result
      if (!diskCheckSucceeded) {
        return {
          hasEnoughSpace: true,
          availableBytes: null, // null indicates unknown
          requiredBytes,
          availableFormatted: 'Unknown',
          requiredFormatted: this.formatBytes(requiredBytes)
        };
      }

      // Add space for pre-restore backup
      if (!options.skipPreBackup) {
        try {
          const currentUsage = await this.calculateCurrentStorageUsage();
          requiredBytes += currentUsage * 1.1; // 10% buffer for backup
        } catch (e) {
          // Ignore errors calculating current usage
        }
      }

      return {
        hasEnoughSpace: availableBytes > requiredBytes,
        availableBytes,
        requiredBytes,
        availableFormatted: this.formatBytes(availableBytes),
        requiredFormatted: this.formatBytes(requiredBytes)
      };

    } catch (error) {
      // Fallback for any errors
      this.log('warn', 'Could not check disk space', { error: error.message });
      return {
        hasEnoughSpace: true, // Assume we have space if we can't check
        availableBytes: null,
        requiredBytes: 0,
        availableFormatted: 'Unknown',
        requiredFormatted: 'Unknown'
      };
    }
  }

  /**
   * Create pre-restore backup
   */
  async createPreRestoreBackup(options, manifest) {
    const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
    await fs.mkdir(this.tempDir, { recursive: true, mode: 0o700 });
    const backupPath = await fs.mkdtemp(path.join(this.tempDir, `pre-restore-${timestamp}-`));
    await fs.chmod(backupPath, 0o700);

    try {
      // Backup database
      if (options.restoreType === 'full' || options.restoreType === 'database') {
        this.log('info', 'Backing up current database...');
        const dbBackupPath = path.join(backupPath, 'database.sql');
        
        if (this.dbType === 'sqlite') {
          const dbPath = knexConfig.connection.filename;
          // Server-generated path, but it is interpolated into a dot-command.
          assertSafeSqlitePath(dbBackupPath);
          await spawnAsync('sqlite3', liveSqliteArgs(dbPath, `.backup '${dbBackupPath}'`));
        } else {
          // PostgreSQL backup
          const { host, port, user, password, database } = knexConfig.connection;
          const env = { ...process.env, PGPASSWORD: password };
          await spawnToFile('pg_dump', ['-h', host, '-p', String(port), '-U', user, '-d', database], dbBackupPath, { env });
        }

        // Compress database backup
        await this.compressFile(dbBackupPath, `${dbBackupPath}.gz`);
        await fs.unlink(dbBackupPath);
      }

      // Backup files
      if (options.restoreType === 'full' || options.restoreType === 'files' || options.restoreType === 'selective') {
        this.log('info', 'Backing up current files...');
        const storagePath = getStoragePath();
        const filesBackupPath = path.join(backupPath, 'files.tar.gz');

        if (options.restoreType === 'selective') {
          // A selective restore only overwrites the files it names, so the
          // safety copy holds those and not the whole storage tree.
          const existing = [];
          for (const item of options.selectedItems.filter(entry => entry.type === 'file')) {
            const target = path.join(storagePath, item.path);
            if (pathEscapes(storagePath, target)) continue;
            // tar reads the list line by line, and GNU tar unquotes it.
            if (/[\r\n\\]/.test(item.path)) {
              this.log('warn', `Not in the safety copy (unsupported file name): ${item.path}`);
              continue;
            }
            const stat = await fs.lstat(target).catch(() => null);
            if (stat && stat.isFile()) existing.push(path.join(path.basename(storagePath), item.path));
          }
          if (existing.length) {
            const listPath = path.join(backupPath, 'files.list');
            await fs.writeFile(listPath, `${existing.join('\n')}\n`, { mode: 0o600 });
            await spawnAsync('tar', ['-czf', filesBackupPath, '-C', path.dirname(storagePath), '-T', listPath]);
            await fs.unlink(listPath);
          }
        } else {
          await spawnAsync('tar', ['-czf', filesBackupPath, '-C', path.dirname(storagePath), path.basename(storagePath)]);
        }
        if (getStorage().kind() === 's3') {
          if (!manifest) throw new Error('An S3 safety backup requires the restore catalogue');
          const prior = [];
          const maxBytes = await getRestoreMaxFileBytes();
          for (const file of recoveryFiles.selectedManifestFiles(manifest, options)) {
            const key = recoveryFiles.validKey(file.path);
            if (!recoveryFiles.remoteDestination(key)) continue;
            if (!(await getStorage().stat(key))) { prior.push({ path: key, existed: false }); continue; }
            const captured = await recoveryFiles.captureAdapter(key, maxBytes);
            try {
              const target = path.join(backupPath, 'adapter-files', ...key.split('/'));
              await fs.mkdir(path.dirname(target), { recursive: true });
              await fs.copyFile(captured.path, target);
              prior.push({ path: key, existed: true, size: captured.size,
                checksum: captured.checksum, object_metadata: captured.objectMetadata });
            } finally { await captured.cleanup(); }
          }
          await fs.writeFile(path.join(backupPath, 'adapter-files.json'), JSON.stringify(prior), { mode: 0o600 });
        }
      }

      // Create backup manifest
      const backupManifest = {
        timestamp: new Date().toISOString(),
        type: 'pre-restore-safety-backup',
        restoreOptions: this.sanitizeOptions(options),
        contents: await fs.readdir(backupPath)
      };

      await fs.writeFile(
        path.join(backupPath, 'backup-manifest.json'),
        JSON.stringify(backupManifest, null, 2)
      );

      return backupPath;

    } catch (error) {
      // Clean up on failure
      await fs.rmdir(backupPath, { recursive: true }).catch(() => {});
      throw new Error(`Failed to create pre-restore backup: ${error.message}`);
    }
  }

  // A private (0700) directory under the restore temp dir: manifest/ for the
  // downloaded manifest, mirror/ as the restore root for its files.
  async createRemoteStage() {
    await fs.mkdir(this.tempDir, { recursive: true, mode: 0o700 });
    const dir = await fs.mkdtemp(path.join(this.tempDir, 'rsync-remote-'));
    await fs.chmod(dir, 0o700);
    const root = path.join(dir, 'mirror');
    const manifestDir = path.join(dir, 'manifest');
    await fs.mkdir(root, { mode: 0o700 });
    await fs.mkdir(manifestDir, { mode: 0o700 });
    return { dir, root: await fs.realpath(root), manifestDir };
  }

  // The download, plus the per-file verified (or captured) copy of the
  // largest file; the downloaded dump is replayed in place
  // (adoptDownloadedDump). Files restored to local disk count again when
  // the temp directory shares their volume; adapter-bound (S3) files leave
  // no local copy behind.
  async checkRemoteStagingSpace(remoteStage) {
    const { plan } = remoteStage;
    remoteStage.space = await rsyncRestore.assertStagingSpace(remoteStage.dir, plan.bytes + plan.largestMedia,
      bytes => this.formatBytes(bytes), {
        restoredBytes: plan.localMediaBytes,
        storagePath: getStoragePath(),
      });
  }

  // Pull what the restore type needs from the rsync destination into the
  // staging root, then check every byte of it against the authenticated
  // manifest, all before anything on this install changes (like the S3
  // download): a corrupt file fails the run with the database untouched.
  // The dump goes on its own, bounded by its recorded size; media by
  // restore_max_file_size_mb and their largest recorded size; each transfer
  // by the sum of what it should write.
  async downloadFromRsync(rsyncConfig, remoteStage, manifest) {
    const { dump, files, bytes } = remoteStage.plan;
    const total = files.length + (dump ? 1 : 0);
    this.updateProgress(`Downloading ${total} file(s) (${this.formatBytes(bytes)}) from the rsync destination...`);
    this.log('info', 'Downloading the restore point from the rsync destination', { files: total, bytes });
    let lastUpdate = 0;
    // Files finished by the transfers before the running one (dump first).
    let earlier = 0;
    const onProgress = (done) => {
      const now = Date.now();
      if (earlier + done < total && now - lastUpdate < 1000) return;
      lastUpdate = now;
      this.updateProgress(`Downloading from the rsync destination: ${earlier + done}/${total} file(s)`);
    };
    if (dump) {
      await rsyncRestore.fetchRemoteFiles(rsyncConfig, [dump.path], remoteStage.root, {
        maxSize: dump.size || 0, budgetBytes: downloadBudget([dump]), onProgress,
      });
      earlier = 1;
    }
    if (files.length > 0) {
      const maxBytes = await getRestoreMaxFileBytes();
      const sizes = files.map(file => file.size);
      const largest = sizes.every(size => size !== null) ? Math.max(...sizes) : maxBytes;
      await rsyncRestore.fetchRemoteFiles(rsyncConfig, files.map(file => file.path), remoteStage.root, {
        maxSize: Math.max(1, Math.min(maxBytes, largest)), budgetBytes: downloadBudget(files), onProgress,
      });
    }
    this.log('info', 'Restore point downloaded from the rsync destination', { files: total });

    this.updateProgress('Verifying the downloaded files against the manifest...');
    if (dump) {
      await verifyDatabaseDumpChecksum(path.join(remoteStage.root, dump.path), manifest.database.checksum,
        msg => this.log('warn', msg), { allowUnverified: allowsUnauthenticatedContent(manifest) });
    }
    const mismatched = [];
    for (const file of files) {
      const expected = requireContentChecksum(manifest, file.checksum, file.path);
      if (!expected) continue;
      if (await this.calculateChecksum(path.join(remoteStage.root, file.path)) !== expected) mismatched.push(file.path);
    }
    if (mismatched.length > 0) {
      throw new rsyncRestore.RestoreRemoteError('RESTORE_REMOTE_CHECKSUM_MISMATCH',
        `${mismatched.length} of ${files.length} file(s) downloaded from the rsync destination do not match the checksum `
        + `recorded in the backup manifest; nothing was restored: ${mismatched.slice(0, 5).join(', ')}`);
    }
    this.log('info', 'Downloaded files match the manifest checksums', { files: total });
  }

  /**
   * Download backup from S3
   */
  async downloadFromS3(s3Url, manifest, options) {
    const s3PathMatch = s3Url.match(/^s3:\/\/([^/]+)\/(.+)$/);
    if (!s3PathMatch) {
      throw new Error('Invalid S3 URL format');
    }

    const [, bucket, prefix] = s3PathMatch;
    // testConnection() only vets the endpoint hostname once; the SDK would
    // resolve it again for every download below. Pin the client to the
    // validated address, as downloadFileFromS3 does.
    const pinnedAgents = await this.pinnedS3Agents(options.s3Config);
    const s3Client = new S3StorageAdapter({
      ...options.s3Config,
      bucket,
      ...pinnedAgents
    });

    const localPath = path.join(this.tempDir, 'restore-download');
    await fs.mkdir(localPath, { recursive: true });
    const maxBytes = await getRestoreMaxFileBytes();

    try {
      // Test S3 connection
      await s3Client.testConnection();

      // Download database backup if needed
      if (options.restoreType === 'full' || options.restoreType === 'database') {
        if (manifest.database.backup_file) {
          const dbS3Key = path.posix.join(prefix, 'database', path.basename(manifest.database.backup_file));
          const localDbPath = path.join(localPath, 'database', path.basename(manifest.database.backup_file));

          await fs.mkdir(path.dirname(localDbPath), { recursive: true });

          this.log('info', 'Downloading database backup from S3...', { key: dbS3Key });
          await downloadS3ObjectBounded(s3Client, dbS3Key, localDbPath, maxBytes, {
            label: 'Database backup',
            expectedSize: manifest.database.size,
            onProgress: (loaded, total) => {
              const percent = Math.round((loaded / total) * 100);
              this.updateProgress(`Downloading database backup: ${percent}%`);
            }
          });
        }
      }

      // Download files if needed
      if (['full', 'files', 'selective'].includes(options.restoreType)) {
        const filesToDownload = resolveRestoreFiles(manifest, options);

        let downloaded = 0;
        for (const file of filesToDownload) {
          const expectedChecksum = requireContentChecksum(manifest, file.checksum, file.path);
          const s3Key = path.posix.join(prefix, file.path);
          const localFilePath = path.join(localPath, file.path);

          // Containment guard (GHSA-fm58): reject a manifest path that would
          // write outside the download staging dir.
          if (pathEscapes(localPath, localFilePath)) {
            this.log('error', `Refusing unsafe manifest path on download: ${file.path}`);
            continue;
          }

          await fs.mkdir(path.dirname(localFilePath), { recursive: true });

          try {
            await downloadS3ObjectBounded(s3Client, s3Key, localFilePath, maxBytes, {
              label: file.path,
              expectedSize: file.size,
              onProgress: (loaded, total) => {
                const filePercent = Math.round((loaded / total) * 100);
                const totalPercent = Math.round(((downloaded + (loaded / total)) / filesToDownload.length) * 100);
                this.updateProgress(`Downloading files: ${totalPercent}% (${file.path}: ${filePercent}%)`);
              }
            });
            
            // Verify checksum if available
            if (expectedChecksum) {
              const downloadedChecksum = await this.calculateChecksum(localFilePath);
              if (downloadedChecksum !== expectedChecksum) {
                throw new Error(`Checksum mismatch for ${file.path}`);
              }
            }
            
            downloaded++;
          } catch (error) {
            this.log('error', `Failed to download ${file.path}`, { error: error.message });
            throw error;
          }
        }
      }

      return localPath;

    } catch (error) {
      // Clean up on failure
      await fs.rmdir(localPath, { recursive: true }).catch(() => {});
      throw new Error(`Failed to download from S3: ${error.message}`);
    }
  }

  /**
   * Perform full restore (database + files)
   */
  /**
   * Requeue face detection after a restore (#1074).
   *
   * Face data is deliberately excluded from backups — it is derived, and
   * biometric data should not travel in an archive. But photos.face_status
   * DOES restore, so without this the restored install claims every photo is
   * scanned while photo_faces is empty, and the worker never picks them up
   * because it only claims 'pending'. The gallery shows a finished scan and
   * no people, forever, with nothing to indicate why.
   *
   * MUST run after the FILES are restored, not merely after the database.
   * The face worker is live throughout a restore; queued earlier it races the
   * file copy and either scans the previous instance's originals or marks
   * photos failed for files that are not there yet — and nothing re-queues
   * them afterwards.
   *
   * Only touches rows that had been scanned; NULL stays NULL, so this never
   * switches the feature on for anyone.
   */
  async requeueFaceScans() {
    try {
      const { db: restoredDb } = require('../database/db');
      const requeued = await restoredDb('photos')
        .whereNotNull('face_status')
        .update({
          face_status: 'pending',
          face_count: null,
          face_started_at: null,
          face_error: null,
        });
      if (requeued > 0) {
        this.log('info', `Requeued ${requeued} photo(s) for face detection after restore`);
      }
    } catch (err) {
      // Runs only after the post-restore migrations, so the column exists;
      // a failure here only leaves the restored face state as it was.
      this.log('info', `Face state reset skipped: ${err.message}`);
    }
  }

  /** Start the watcher a move-aside stopped (this run or an earlier failed one), once. */
  async resumeHeldWatcher(when) {
    if (await require('./restoreRecovery').resumeHeldWatcher()) {
      this.log('info', `File watcher started again ${when}`);
    }
  }

  /**
   * After a restore that replaced the database (full or database-only): the
   * files under events/active/ that the backup does not hold and no restored
   * row names, uploads made after the backup, go to
   * events/active/.restore-recovery/<time>/
   * (issue 2699). Left in place, the watcher's boot scan imports each one as
   * a visible photo, even one that was hidden, under review or in the trash.
   * Runs in the same step as the file restore, before the restore ends and
   * anything can restart the watcher.
   * Throws when one cannot be moved; the restore then rolls back. The file
   * watcher stays stopped from here until a restore has succeeded or this
   * run has rolled back (resumeHeldWatcher), also across runs.
   * Files-only and selective restores keep the live rows and move nothing.
   */
  async moveAsideUnknownFiles(manifest) {
    this.updateProgress('Moving files the backup does not hold out of the gallery folders...');
    const knownKeys = new Set(((manifest.files && manifest.files.manifest) || []).map(file => file.path));
    // Kept for a rollback, which puts these files back (attemptRollback).
    this.recoveryMoves = { folder: null, keys: [] };
    return require('./restoreRecovery').moveAsideUnknownEventFiles({
      knownKeys, moves: this.recoveryMoves, log: (level, message, data) => this.log(level, message, data),
    });
  }

  async performFullRestore(backupPath, manifest, options) {
    const result = {
      databaseRestored: false,
      filesRestored: 0,
      errors: []
    };

    try {
      // Restore database first
      const dbResult = await this.performDatabaseRestore(backupPath, manifest, options);
      result.databaseRestored = dbResult.success;

      // Then restore files
      const filesResult = await this.performFilesRestore(backupPath, manifest, options);
      result.filesRestored = filesResult.filesRestored;

      // Last, before anything can restart the watcher: see moveAsideUnknownFiles.
      result.recoveredFiles = await this.moveAsideUnknownFiles(manifest);

      return result;

    } catch (error) {
      result.errors.push(error.message);
      throw Object.assign(new Error(`Full restore failed: ${error.message}`),
        { code: error.code, beforeDestinationChange: error.beforeDestinationChange });
    }
  }

  /**
   * Perform database-only restore
   */
  async performDatabaseRestore(backupPath, manifest, _options) {
    this.updateProgress('Restoring database...');

    const dbBackupFile = manifest.database.backup_file;
    if (!dbBackupFile) {
      throw new Error('No database backup file found in manifest');
    }

    // Layered resolution for the database dump path:
    //
    //   1. Manifest stores the absolute path the dumper wrote to
    //      (e.g. `/backup/database/picpeak-db-postgresql-<ts>.sql.gz`).
    //      That's the truth — try it first.
    //   2. Some older manifests store a path RELATIVE to the file-backup
    //      destination root (`database/<file>.sql.gz`). Reconstruct that
    //      way as a fallback.
    //   3. Final fallback: `<backupPath>/database/<basename>`, the
    //      historical reconstruction used before this fix. Preserved so
    //      no existing valid path breaks.
    //
    // The original code used (3) exclusively, which meant the restore
    // service ignored the absolute path the manifest recorded and
    // looked under a synthetic `<backupPath>/database/<file>` root —
    // which on Ralf's install became `local/database/<file>` because
    // `backupPath` was the source type string, not a directory. Caused
    // the canonical disaster-recovery flow to fail with
    // `Database backup file not found: local/database/...sql.gz`
    // even though the file existed at exactly the path the manifest
    // recorded.
    // GHSA-xfvx: `dbBackupFile` comes straight out of the manifest, which is
    // attacker-influenceable (hand-crafted or tampered backup). Neither
    // candidate (1) nor (2) below used to be checked for containment, so a
    // manifest could point `.restore` at an arbitrary file anywhere on disk
    // (absolute path, or `../../` traversal through the path.join). Resolve
    // each candidate and drop any that escape the configured backup roots
    // BEFORE it's ever fs.access'd/candidate-listed. Candidate (3) is
    // inherently safe (path.basename() strips any directory component) and
    // is always inside `backupPath`, which is itself always one of the
    // allowed roots below.
    let candidates = await resolveContainedDbBackupCandidates(
      backupPath, dbBackupFile, (msg, meta) => this.log('warn', msg, meta), manifest.database.source_file
    );
    // A downloaded S3 dump takes precedence over an old absolute filename
    // still present on this host. Never replay a different local artifact.
    if (_options?.source?.startsWith('s3://') || _options?.source === 's3') {
      const stagedCandidate = path.join(backupPath, 'database', path.basename(dbBackupFile));
      candidates = candidates.filter(candidate => path.resolve(candidate) === path.resolve(stagedCandidate));
    } else if (_options?.source === 'rsync') {
      // Only the dump just downloaded from the rsync destination, never a
      // file of that name still on this host (database.source_file).
      const stagedCandidate = path.join(backupPath, rsyncRestore.assertMirrorRelativePath(dbBackupFile, 'database dump path'));
      candidates = candidates.filter(candidate => path.resolve(candidate) === path.resolve(stagedCandidate));
    }

    if (candidates.length === 0) {
      throw new Error(
        'Database backup file path is not inside a configured backup location. ' +
        `Manifest recorded path: ${dbBackupFile}.`
      );
    }

    let dbBackupPath = null;
    for (const candidate of candidates) {
      try {
        await fs.access(candidate);
        dbBackupPath = candidate;
        break;
      } catch (_) {
        // try next candidate
      }
    }

    if (!dbBackupPath) {
      throw new Error(
        `Database backup file not found. Tried: ${candidates.join(', ')}. ` +
        `Manifest recorded path: ${dbBackupFile}. ` +
        'Hint: this usually means the manifest\'s database.backup_file path no longer ' +
        'exists on disk (deleted? moved? volume not mounted?). Check ' +
        '~/<your-compose-dir>/backup/database/ on the host.'
      );
    }

    // Before anything is decompressed or replayed: the dump must be the one
    // the manifest describes.
    const dumpOptions = { allowUnverified: allowsUnauthenticatedContent(manifest), warn: msg => this.log('warn', msg) };
    const staged = _options?.source === 'rsync' && this.remoteStageDir
      ? await adoptDownloadedDump(dbBackupPath, this.remoteStageDir, manifest.database.checksum, dumpOptions)
      : await stageDatabaseDump(dbBackupPath, manifest.database.checksum, this.tempDir, dumpOptions);
    dbBackupPath = staged.dump;
    this.log('info', 'Database dump checksum checked against the manifest');
    // Before the dump replaces anything: a ledger from the other release
    // line with migrations this code does not ship is refused (issue 2480).
    try {
      await this.assertDumpLedgerKnown(dbBackupPath);
    } catch (error) {
      await staged.cleanup();
      throw error;
    }

    // Decompress if needed
    let restoreFile = dbBackupPath;
    // Native dumps may contain a foreign runtime map, or predate its schema.
    // Preserve the target representation across success AND rollback. Never
    // initialize storage from the archive's physical object names.
    const s3Index = require('./storage/generationIndex');
    let targetIndex;
    let targetRuntime;
    let indexReplayed = false;
    try {
      targetIndex = await s3Index.snapshotDatabaseIndex(db);
      this.generationIndexSnapshot = targetIndex;
      targetRuntime = await portableRuntime.snapshot(db);
      this.portableRuntimeSnapshot = targetRuntime;
      if (dbBackupPath.endsWith('.gz')) {
        this.log('info', 'Decompressing database backup...');
        await assertDecompressSpace(dbBackupPath, bytes => this.formatBytes(bytes));
        const decompressedPath = dbBackupPath.slice(0, -3);
        await this.decompressFile(dbBackupPath, decompressedPath);
        restoreFile = decompressedPath;
      }

      // Snapshot of operator-meta keys captured BEFORE the DROP.
      // Stashed onto `this.preservedMetaSnapshot` so the parent
      // `restore()` method can drain + apply it AFTER post-restore
      // verification passes. Order matters here:
      //
      //   - PR #596 round 1: lifted the declaration above the
      //     SQLite/PG split to fix a ReferenceError when the replay
      //     was inline at the bottom of this method.
      //   - PR #596 round 3: moved the REPLAY itself out of here and
      //     into restore(), because the round-1 in-method replay ran
      //     BEFORE post-restore verification — which then counted the
      //     replayed row and flagged
      //       Table app_settings row count mismatch: expected 190, got 191
      //     as a verification failure even though both Stage A and
      //     the replay had succeeded. Verification now sees the
      //     as-restored DB (matches the backup exactly), replay layers
      //     on top after verification has signed off.
      //
      // SQLite branch leaves `preservedMetaSnapshot` empty — verification
      // and replay both no-op for it, unchanged behaviour.
      const PRESERVED_META_KEYS = [
        'restore_allow_force',
        'restore_allow_force_auto_upgraded',
      ];

      if (this.dbType === 'sqlite') {
        // SQLite restore
        const dbPath = knexConfig.connection.filename;
        
        // Close all database connections
        await db.destroy();
        
        // Backup current database
        const currentBackup = `${dbPath}.restore-backup`;
        await fs.copyFile(dbPath, currentBackup);
        
        try {
          // Restore from backup. `restoreFile` is contained-checked above,
          // but the FILENAME component still comes from the manifest — a
          // quote in it would break out of the `.restore '<path>'` dot-
          // command sqlite3 parses (GHSA-xfvx). Charset-validate right
          // before use as the final gate.
          assertSafeSqlitePath(restoreFile);
          await spawnAsync('sqlite3', liveSqliteArgs(dbPath, `.restore '${restoreFile}'`));

          // Verify integrity
          const integrityCheck = await spawnAsync('sqlite3', liveSqliteArgs(dbPath, 'PRAGMA integrity_check'));
          if (!integrityCheck.stdout.includes('ok')) {
            throw new Error('Database integrity check failed after restore');
          }
          
          // Remove backup of previous database
          await fs.unlink(currentBackup);
          
        } catch (error) {
          // Rollback on failure
          await fs.copyFile(currentBackup, dbPath);
          await fs.unlink(currentBackup);
          throw error;
        }
        
      } else {
        // PostgreSQL restore
        const { host, port, user, password, database } = knexConfig.connection;
        const env = { ...process.env, PGPASSWORD: password };

        // Snapshot operator-meta settings BEFORE the DROP so we can
        // restore them after the psql load. These keys are about how
        // the operator wants the install to behave (force-restore
        // permission, auto-upgrade tracking), not user-facing state —
        // they should NOT be overwritten by whatever values the backup
        // happens to contain.
        //
        // Chicken-and-egg this closes: `restore_allow_force` defaults
        // to true (post tonight's migration 032 edit), but every
        // restore would overwrite it with whatever the backup carried.
        // Admin sets it to true → restores → wakes up with the row
        // back to whatever was in the backup. Two consecutive restores
        // needed the SQL workaround again. With this snapshot/replay,
        // the operator's policy persists across restores.
        //
        // PRESERVED_META_KEYS is declared above the SQLite/PG split.
        // The snapshot READ happens here in the PG branch
        // (must run before DROP), but is stashed on
        // `this.preservedMetaSnapshot` for the parent `restore()`
        // method to consume AFTER verification — see the round-3
        // notes there.
        try {
          this.preservedMetaSnapshot = await db('app_settings')
            .whereIn('setting_key', PRESERVED_META_KEYS)
            .select('setting_key', 'setting_value', 'setting_type');
          this.log('info', `Snapshotted ${this.preservedMetaSnapshot.length} restore-meta setting(s) for post-restore replay`, {
            keys: this.preservedMetaSnapshot.map(r => r.setting_key),
          });
        } catch (err) {
          this.log('warn', `Could not snapshot restore-meta settings (continuing): ${err.message}`);
        }

        // Asks the server about the dump's header settings, so it runs while
        // the database still exists. A failure here has changed nothing, so
        // it is marked as such: a rollback would drop the untouched database
        // and lose what was written since the safety backup.
        try {
          await this.preparePostgresDump(restoreFile, knexConfig.connection, env);
        } catch (error) {
          throw Object.assign(new Error(`The database dump could not be prepared, nothing was changed: ${error.message}`),
            { beforeDestinationChange: true });
        }
        await this.recreatePostgresDatabase(knexConfig.connection, env);

        // Restore from backup — this one DOES connect to the target DB. One
        // transaction that stops at the first failing statement: a dump that
        // does not load leaves the new database empty and fails the restore
        // (which rolls back to the safety backup), instead of counting a
        // partial load as a success.
        try {
          await this.loadPostgresDump(restoreFile, knexConfig.connection, env);
        } catch (error) {
          throw new Error(`The database dump did not load, nothing of it was kept: ${error.message}`);
        }

        // Re-sync every SERIAL / IDENTITY sequence in the public schema
        // to MAX(id)+1 of its owning table. pg_dump emits setval()
        // statements, but they don't always land cleanly when:
        //   - the dump has `--clean` (the setval may execute before
        //     the rebuilt rows, depending on dump ordering)
        //   - the in-process knex pool had a cached sequence value
        //     before db.destroy() (already mitigated, but defensive)
        //   - rows were inserted mid-restore (the pre-restore safety
        //     backup creates a database_backup_runs row before DROP)
        // Result if skipped: every subsequent INSERT into a serial-id
        // table fails with `duplicate key value violates unique
        // constraint "<table>_pkey"`. Surfaced on Ralf's install as
        // "A record with this value already exists" on every CRUD
        // action AND `database_backup_runs_pkey` violation on the
        // next Run Backup Now. Fix is a single DO block that walks
        // pg_class + pg_attribute and setval()s each sequence to
        // GREATEST(MAX(<col>), 1). Cheap (a few ms even on large
        // schemas), safe (doesn't touch row data), idempotent.
        this.log('info', 'Re-syncing PostgreSQL sequences to MAX(id) of each table...');
        await spawnAsync('psql', [
          '-h', host, '-p', String(port), '-U', user, '-d', database,
          '-c',
          `DO $$
DECLARE
  r RECORD;
  max_id BIGINT;
BEGIN
  FOR r IN
    SELECT n.nspname AS schema_name, t.relname AS table_name, a.attname AS column_name,
           pg_get_serial_sequence(quote_ident(n.nspname) || '.' || quote_ident(t.relname), a.attname) AS seq_name
    FROM pg_class t
    JOIN pg_namespace n ON n.oid = t.relnamespace
    JOIN pg_attribute a ON a.attrelid = t.oid
    WHERE n.nspname = 'public'
      AND t.relkind = 'r'
      AND a.attnum > 0
      AND NOT a.attisdropped
      AND pg_get_serial_sequence(quote_ident(n.nspname) || '.' || quote_ident(t.relname), a.attname) IS NOT NULL
  LOOP
    EXECUTE format('SELECT COALESCE(MAX(%I), 0) FROM %I.%I', r.column_name, r.schema_name, r.table_name) INTO max_id;
    EXECUTE format('SELECT setval(%L, %s, true)', r.seq_name, GREATEST(max_id, 1));
  END LOOP;
END $$;`
        ], { env });
        this.log('info', 'Sequence resync completed');
      }

      // Re-initialize the in-process knex pool. The DROP/CREATE
      // DATABASE pair above destroyed our connections and the recreated
      // database has a different pg_database OID — any pooled
      // connection from before would either be dead or pointed at a
      // ghost. Without explicit reinit, every query in the process
      // after restore returns `Error: Unable to acquire a connection`
      // until the container is manually restarted (and admin sees
      // "An error occurred" on the login screen even after the restore
      // technically succeeded). reinitPool destroys + rebuilds the
      // pool and probes the new one with `SELECT 1` so failures here
      // surface immediately instead of polluting the next request.
      const { reinitPool } = require('../database/db');
      this.log('info', 'Re-initializing knex pool against the restored database...');
      await reinitPool();
      await s3Index.restoreDatabaseIndex(db, targetIndex);
      await portableRuntime.restore(db, targetRuntime);
      indexReplayed = true;
      this.log('info', 'Knex pool re-initialized');


      // NOTE: we deliberately do NOT call `db.migrate.latest()` here.
      //
      // The picpeak migrations directory contains `helpers.js` (a
      // shared helper module, not a migration), plus `core/` and
      // `legacy/` subdirectories. Knex's built-in migrator scans the
      // top-level directory and rejects any file without `up`/`down`
      // exports — so `db.migrate.latest()` throws
      //   Invalid migration: helpers.js must have both an up and down function
      // every time it runs in this codebase. The production code path
      // runs run-migrations-safe.js (`migrate:safe`) which
      // knows to skip helpers.js + walks core/ explicitly.
      //
      // The safe runner gets invoked AFTER verification in restore()
      // (see step 7c) to apply any post-backup migrations to the
      // restored DB. This closes the contract "backup must restore
      // completely even when new features have been added in the
      // meantime" — without this step, restoring an old backup on a
      // newer image would leave the running process serving a
      // mismatched schema until the next container restart.
      this.log('info', 'Schema migrations deferred to restore() step 7c (npm run migrate:safe subprocess)');

      // NOTE: operator-meta REPLAY does NOT happen here any more.
      // PR #596 round 3: if the replay runs inside performDatabaseRestore,
      // it lands BEFORE post-restore verification — and verification
      // then counts the replayed row as a mismatch (e.g. "expected 190,
      // got 191" because the fresh-install seeded
      // `restore_allow_force_auto_upgraded` that wasn't in the backup).
      // Replay is now drained by the parent `restore()` method AFTER
      // verification passes. Snapshot lives on
      // `this.preservedMetaSnapshot` for that drain.

      return { success: true };

    } catch (error) {
      if (!indexReplayed && targetIndex && targetRuntime) {
        try {
          await require('../database/db').reinitPool();
          await s3Index.restoreDatabaseIndex(db, targetIndex);
          await portableRuntime.restore(db, targetRuntime);
        } catch (preserveError) {
          // Keeps beforeDestinationChange: a failure before the DROP stays
          // one, or the caller would roll back an untouched database.
          throw Object.assign(
            new Error(`${error.message}; target S3 generation index preservation failed: ${preserveError.message}`),
            { beforeDestinationChange: error.beforeDestinationChange });
        }
      }
      this.log('error', 'Database restore failed', { error: error.message });
      throw error;
    } finally {
      // Clean up decompressed file
      if (restoreFile !== dbBackupPath) {
        await fs.unlink(restoreFile).catch(() => {});
      }
      await staged.cleanup();
    }
  }

  /**
   * Drops the target PostgreSQL database and creates it again, empty. Closes
   * this process's pool and ends every other session on it first. Used by the
   * restore and by the rollback, which loads its safety dump into an empty
   * database too: that dump is written without --clean and would otherwise
   * meet the tables it is about to create.
   */
  async recreatePostgresDatabase(connection, env) {
    const { host, port, user, database } = connection;
    // `psql` with no `-d` defaults to a database whose name matches
    // the connecting user, NOT a maintenance DB. So on installs
    // where the user's home DB doesn't exist (e.g. user=`picpeak`,
    // target DB=`picpeak_prod`, no `picpeak` DB), the next two
    // statements failed with:
    //   FATAL: database "picpeak" does not exist
    // even though the actual target DB was alive and connectable.
    //
    // Fix: explicitly connect to `postgres` (the maintenance DB
    // every PG cluster ships with) for the DROP/CREATE. We can't
    // connect to the target DB itself anyway — DROP DATABASE
    // refuses to run while a connection is open to it.
    //
    // Use `DB_CHECK_DB` env var as an override hook (matches the
    // pattern wait-for-db.sh already exposes) for installs where
    // the `postgres` DB is restricted to superusers.
    const maintenanceDb = process.env.DB_CHECK_DB || 'postgres';

    // The backend's own knex pool holds N active connections to
    // the target database (default 5-25 per knexfile.js). PostgreSQL
    // refuses DROP DATABASE while any session is connected:
    //   ERROR: database "X" is being accessed by other users
    //   DETAIL: There are N other sessions using the database.
    // We have to evict those sessions ourselves before issuing the
    // DROP. Two-step approach:
    //   1. Close knex's own pool so we don't fight ourselves.
    //   2. pg_terminate_backend() the rest (other server replicas,
    //      pg_stat_activity stragglers, leftover idle txns).
    //
    // After CREATE DATABASE, knex will lazily re-open the pool on
    // the next query — handled by db.js's connection retry logic.
    this.log('warn', 'Closing knex pool before dropping target database...');
    try { await db.destroy(); } catch (poolErr) {
      this.log('warn', `Pool destroy threw (continuing): ${poolErr.message}`);
    }

    this.log('warn', 'Terminating any remaining sessions on target database...', {
      target: database,
    });
    // pg_terminate_backend takes a pid. Kill every session against
    // the target DB except our own connection (which is to the
    // maintenance DB anyway). Wrapped in `SELECT ... FROM ... WHERE`
    // so we get one psql round-trip instead of N.
    await spawnAsync('psql', [
      '-h', host, '-p', String(port), '-U', user, '-d', maintenanceDb,
      '-c',
      'SELECT pg_terminate_backend(pid) FROM pg_stat_activity ' +
      `WHERE datname = '${database.replace(/'/g, '\'\'')}' AND pid <> pg_backend_pid()`,
    ], { env });

    // Drop and recreate database (extremely dangerous!)
    this.log('warn', 'Dropping and recreating PostgreSQL database...', {
      target: database, via: maintenanceDb,
    });

    // WITH (FORCE) on Postgres 13+ kills any remaining connections
    // atomically with the DROP. On older Postgres the FORCE option
    // doesn't exist, so we fall back to plain DROP IF EXISTS — by
    // which point pg_terminate_backend should have cleared the
    // table. Try FORCE first, fall back to plain on syntax error.
    try {
      await spawnAsync('psql', ['-h', host, '-p', String(port), '-U', user, '-d', maintenanceDb,
        '-c', `DROP DATABASE IF EXISTS "${database}" WITH (FORCE)`], { env });
    } catch (forceErr) {
      // PG < 13: WITH (FORCE) is a syntax error. Plain DROP after
      // our pg_terminate_backend pass should now succeed.
      this.log('info', 'DROP DATABASE WITH (FORCE) not supported — falling back to plain DROP', {
        error: forceErr.message,
      });
      await spawnAsync('psql', ['-h', host, '-p', String(port), '-U', user, '-d', maintenanceDb,
        '-c', `DROP DATABASE IF EXISTS "${database}"`], { env });
    }

    await spawnAsync('psql', ['-h', host, '-p', String(port), '-U', user, '-d', maintenanceDb, '-c', `CREATE DATABASE "${database}"`], { env });
  }

  /**
   * Readies a plain dump for the target PostgreSQL server: header settings
   * the server lacks are commented out and logged. `file` is a private copy
   * in the restore temp directory; its header is edited in place. Runs
   * before the database is dropped, since it asks the server.
   */
  async preparePostgresDump(file, connection, env) {
    const skipped = await prepareDump(file, {
      target: pgTarget(connection), env, workDir: this.tempDir,
    });
    if (skipped.length) {
      this.log('warn', `Skipped dump settings this server does not have: ${skipped.join(', ')}`);
    }
  }

  /**
   * Loads a dump preparePostgresDump readied into the target database in one
   * transaction that stops at the first failing statement.
   */
  async loadPostgresDump(file, connection, env) {
    await loadPreparedDump(file, { target: pgTarget(connection), env, singleTransaction: true });
  }

  /**
   * The migration ledger in the dump about to be restored, sorted against
   * this code (classifyLedger, issue 2480). Names this code neither ships nor
   * has a counterpart of are refused before the dump replaces anything:
   * restored verbatim, they would stand in for this line's own migrations of
   * the same number range and the runner would skip those. A dump whose
   * ledger cannot be read is not refused here; reconcileRestoredLedger reads
   * the restored table after the swap and rolls back instead.
   */
  async assertDumpLedgerKnown(dumpPath) {
    let names;
    try {
      if (this.dbType === 'sqlite' && dumpPath.endsWith('.gz')) {
        await assertDecompressSpace(dumpPath, bytes => this.formatBytes(bytes));
      }
      names = await require('./nativeDumpLedger').readDumpLedger(dumpPath, this.dbType);
    } catch (err) {
      // Past the decompression cap the restore itself would refuse the dump
      // (decompressFile); refuse it here, before anything changes.
      if (err instanceof DecompressLimitError) throw Object.assign(err, { beforeDestinationChange: true });
      this.log('warn', `Could not read the migration ledger in the database dump (${err.message}); `
        + 'it is checked in the restored database instead');
      return;
    }
    const refusal = require('./picpeakImportService').ledgerRefusal(names);
    if (refusal) throw ledgerRefusalError(refusal, { beforeDestinationChange: true });
    if (!names) {
      this.log('warn', 'The database dump holds no migrations table');
      return;
    }
    const { twins } = classifyLedger(names);
    if (twins.length) {
      this.log('info', `The dump's ledger records ${twins.length} migration(s) of the other release line; `
        + 'they are dropped after the restore so this version\'s counterparts run');
    }
  }

  /**
   * After the swap, before the post-restore migrations: the restored ledger
   * loses the other release line's twins, so the runner applies this code's
   * own counterparts, as on a promote upgrade. Unknown names (a dump the
   * check above could not read) fail the restore, which rolls it back.
   */
  async reconcileRestoredLedger() {
    if (!(await db.schema.hasTable('migrations'))) return;
    const names = Array.from(await db('migrations').select('filename'), row => row.filename);
    const refusal = require('./picpeakImportService').ledgerRefusal(names);
    if (refusal) throw ledgerRefusalError(refusal);
    const { twins } = classifyLedger(names);
    for (let i = 0; i < twins.length; i += 500) {
      await db('migrations').whereIn('filename', twins.slice(i, i + 500)).del();
    }
    if (twins.length) {
      this.log('info', `Dropped ${twins.length} migration(s) of the other release line from the restored ledger; `
        + 'their counterparts run now');
    }
  }

  /**
   * After the post-restore migrations failed: the core migrations the
   * restored ledger does not record (the portable restore's check), or []
   * when the ledger cannot be read. While any are missing the restored
   * database lags the running code, so the site goes into maintenance mode
   * (admins keep access) and stays there until an admin turns it off once
   * the migrations have run (issue 2480). Returns null when nothing is
   * missing: the failure then cost nothing.
   */
  async holdForPendingMigrations() {
    let pending = [];
    try {
      pending = await require('./portableRestoreCoordinator').pendingCoreMigrations(db);
      if (pending.length === 0) return null;
    } catch (err) {
      this.log('warn', `Could not read the migration ledger of the restored database: ${err.message}`);
    }
    const now = new Date().toISOString();
    await db('app_settings')
      .insert({ setting_key: 'general_maintenance_mode', setting_value: JSON.stringify(true), setting_type: 'general', updated_at: now })
      .onConflict('setting_key')
      .merge({ setting_value: JSON.stringify(true), updated_at: now });
    require('../middleware/maintenance').clearMaintenanceCache();
    return pending;
  }

  /**
   * A files-only or selective restore can put back thumbnails, previews or
   * heroes from before EXIF stripping over clean ones while the live rows
   * still say they are clean (issue 2096). Those photos go back to
   * rendition_version 0 and the background refresh runs again. A full or
   * database restore brings its own rows: a pre-311 database is set to 0 by
   * the migration that runs after it. Never fails the restore.
   */
  async markRestoredRenditions(options, restoreResult) {
    if (options.restoreType !== 'files' && options.restoreType !== 'selective') return;
    if (!restoreResult || !restoreResult.restoredPaths || !restoreResult.restoredPaths.length) return;
    try {
      if (await db.schema.hasColumn('photos', 'rendition_version')) {
        await require('./renditionRefresh').invalidateRestoredRenditions(restoreResult.restoredPaths);
      }
    } catch (err) {
      this.log('warn', `Could not mark restored renditions for regeneration: ${err.message}`);
    }
  }

  /**
   * Perform files-only restore
   */
  async performFilesRestore(backupPath, manifest, options) {
    this.updateProgress('Restoring files...');

    const storagePath = getStoragePath();
    const filesToRestore = resolveRestoreFiles(manifest, options);

    let restoredCount = 0;
    // Storage keys put back, for the rendition check after the restore.
    const restoredPaths = [];
    const errors = [];
    const maxBytes = await getRestoreMaxFileBytes();
    // Symlink checks below compare against the REAL root (macOS keeps
    // /var -> /private/var, for one).
    const realBackupRoot = await fs.realpath(backupPath);

    for (const file of filesToRestore) {
      try {
        const sourcePath = path.join(backupPath, file.path);
        const targetPath = path.join(storagePath, file.path);

        // Containment guard (GHSA-fm58): a crafted manifest path like
        // `../../etc/cron.d/x` would otherwise escape the storage root and
        // overwrite arbitrary files. Skip any entry that escapes.
        if (pathEscapes(backupPath, sourcePath) || pathEscapes(storagePath, targetPath)) {
          errors.push(`Refusing unsafe manifest path: ${file.path}`);
          continue;
        }

        if (Number.isFinite(Number(file.size)) && Number(file.size) > maxBytes) {
          errors.push(`Refusing ${file.path}: recorded at ${file.size} bytes, above the restore size limit`);
          continue;
        }
        const expectedChecksum = requireContentChecksum(manifest, file.checksum, file.path);

        // Validates the key, so it runs before a descriptor is open: a
        // throw here must not leave one behind.
        const remote = recoveryFiles.remoteDestination(file.path);

        // Check that the source exists, is a regular file (no symlinks, no
        // devices) and really lives under the backup root — then keep the
        // open descriptor for the copy.
        let sourceHandle;
        try {
          sourceHandle = await openRestoreSource(realBackupRoot, file.path, maxBytes);
        } catch (error) {
          errors.push(error.code === 'ENOENT'
            ? `Source file not found: ${file.path}`
            : `Refusing source ${file.path}: ${error.message}`);
          continue;
        }

        // Capture and authenticate store bytes BEFORE touching the live
        // target. A failed checksum must not publish a new file that the
        // pre-restore tar rollback would leave behind.
        let stageDir = null;
        let targetBackup = null;
        if (remote) {
          let captured;
          try {
            captured = await recoveryFiles.captureStream(sourceHandle.createReadStream(), {
              maxBytes, expectedSize: file.size, checksum: file.checksum, label: file.path,
            });
            const metadata = recoveryFiles.restoreObjectOptions(file.path, file.object_metadata);
            await getStorage().putFromFile(file.path, captured.path, metadata);
            await recoveryFiles.verifyAdapter(file.path, captured.checksum, metadata, maxBytes);
            restoredCount++;
            restoredPaths.push(file.path);
            continue;
          } finally {
            await sourceHandle.close().catch(() => {});
            if (captured) await captured.cleanup();
          }
        }
        try {
          await fs.mkdir(this.tempDir, { recursive: true });
          stageDir = await fs.mkdtemp(path.join(this.tempDir, 'verified-file-'));
          await fs.chmod(stageDir, 0o700);
          const stagedPath = path.join(stageDir, 'file');
          // The stream owns/closes the vetted descriptor once created.
          await writeBounded(sourceHandle.createReadStream(), stagedPath, maxBytes, file.path);
          if (expectedChecksum && await this.calculateChecksum(stagedPath) !== expectedChecksum) {
            throw new Error('Checksum verification failed');
          }

          // Create target directory
          await fs.mkdir(path.dirname(targetPath), { recursive: true });

          // Check if target exists and create backup
          try {
            await fs.access(targetPath);
            targetBackup = `${targetPath}.restore-backup`;
            await fs.copyFile(targetPath, targetBackup);
          } catch (error) {
            if (error.code !== 'ENOENT') throw error;
            targetBackup = null; // Target doesn't exist, no backup needed.
          }

          // Publish only the private, verified copy, never reopen store bytes.
          await fs.copyFile(stagedPath, targetPath);

          // Set file permissions if available
          if (file.permissions) {
            await fs.chmod(targetPath, file.permissions);
          }

          // Set modification time
          if (file.modified) {
            const mtime = new Date(file.modified);
            await fs.utimes(targetPath, mtime, mtime);
          }

          // Remove backup of previous file
          if (targetBackup) {
            await fs.unlink(targetBackup);
          }

          restoredCount++;
          restoredPaths.push(file.path);
          
          if (restoredCount % 100 === 0) {
            this.updateProgress(`Restored ${restoredCount}/${filesToRestore.length} files`);
          }

        } catch (error) {
          // Rollback on failure
          if (targetBackup) {
            await fs.copyFile(targetBackup, targetPath);
            await fs.unlink(targetBackup);
          }
          throw error;
        } finally {
          // Also covers failures before a read stream takes the handle.
          await sourceHandle.close().catch(() => {});
          if (stageDir) await fs.rm(stageDir, { recursive: true, force: true });
        }

      } catch (error) {
        errors.push(`Failed to restore ${file.path}: ${error.message}`);
        this.log('error', `Failed to restore file ${file.path}`, { error: error.message });
      }
    }

    // Every entry in the manifest (or in the selection) is required. A single
    // missing, unsafe or checksum-failing file used to be tolerated as long as
    // one other file copied, and the run was then recorded as a successful
    // restore with storage and database out of step. Fail the run instead so
    // the caller's rollback runs.
    if (errors.length > 0) {
      throw new Error(
        `${errors.length} of ${filesToRestore.length} file restorations failed: ${errors.slice(0, 5).join('; ')}`
      );
    }

    return {
      filesRestored: restoredCount,
      totalFiles: filesToRestore.length,
      restoredPaths,
      errors
    };
  }

  /**
   * Perform selective restore
   */
  async performSelectiveRestore(backupPath, manifest, options) {
    const result = {
      itemsRestored: 0,
      errors: []
    };

    // Separate selected items by type
    const databaseItems = options.selectedItems.filter(item => item.type === 'database');
    const fileItems = options.selectedItems.filter(item => item.type === 'file');

    // Restore database items (tables)
    if (databaseItems.length > 0) {
      this.log('warn', 'Selective database restore not implemented yet');
      result.errors.push('Selective database restore not implemented');
    }

    // Restore file items
    if (fileItems.length > 0) {
      const filesResult = await this.performFilesRestore(backupPath, manifest, {
        ...options,
        selectedItems: fileItems
      });
      result.itemsRestored += filesResult.filesRestored;
      result.restoredPaths = filesResult.restoredPaths;
      result.errors.push(...filesResult.errors);
    }

    return result;
  }

  /**
   * Perform post-restore verification
   */
  async performPostRestoreVerification(manifest, options) {
    const verification = {
      isValid: true,
      errors: [],
      checksums: {}
    };

    try {
      // Verify database
      if (options.restoreType === 'full' || options.restoreType === 'database') {
        // Check database connectivity
        try {
          await db.raw('SELECT 1');
        } catch (error) {
          verification.errors.push('Database connection failed after restore');
          verification.isValid = false;
        }

        // Compare table checksums if available
        if (manifest.database.row_counts) {
          for (const [table, expected] of Object.entries(manifest.database.row_counts)) {
            try {
              const result = await db(table).count('* as count').first();
              // pg-driver serialises `bigint` as string to preserve
              // precision for huge counts, so `result.count` on PG is
              // e.g. `"16"` while the manifest's `expected.rowCount`
              // is the JS number `16`. Strict `!==` flagged every
              // match as a mismatch on PG. Caught on PR #596 review:
              //   `Table activity_logs row count mismatch:
              //    expected 16, got 16`
              // every table, all "matching". Coerce both sides to
              // Number to compare reliably across SQLite (number) and
              // PG (string).
              const actual = Number(result.count);
              if (actual !== expected.rowCount) {
                verification.errors.push(
                  `Table ${table} row count mismatch: expected ${expected.rowCount}, got ${actual}`
                );
              }
            } catch (error) {
              verification.errors.push(`Failed to verify table ${table}: ${error.message}`);
            }
          }
        }
      }

      // Verify files. The whole required set, not a prefix: the first 100
      // entries used to be sampled "for performance", so a crafted manifest
      // only had to order the bad entry after them to pass.
      if (options.restoreType === 'full' || options.restoreType === 'files' || options.restoreType === 'selective') {
        const storagePath = getStoragePath();
        const filesToVerify = resolveRestoreFiles(manifest, options);

        for (const file of filesToVerify) {
          const filePath = path.join(storagePath, file.path);
          // Same containment guard as performFilesRestore: a traversal
          // manifest entry (e.g. `../../etc/passwd`) was skipped during the
          // restore, so it must not be fs.access'd/hashed here either —
          // otherwise an existing outside file makes the skipped entry look
          // "verified" (and we'd read an arbitrary file off disk).
          if (pathEscapes(storagePath, filePath)) {
            verification.errors.push(`Refusing unsafe manifest path on verification: ${file.path}`);
            continue;
          }
          try {
            if (recoveryFiles.remoteDestination(file.path)) {
              const actual = await recoveryFiles.verifyAdapter(file.path, file.checksum,
                recoveryFiles.restoreObjectOptions(file.path, file.object_metadata), await getRestoreMaxFileBytes());
              if (file.checksum && actual !== file.checksum) verification.errors.push(`Checksum mismatch for ${file.path}`);
              verification.checksums[file.path] = { expected: file.checksum, actual, match: !file.checksum || actual === file.checksum };
              continue;
            }
            await fs.access(filePath);
            
            if (file.checksum) {
              const actualChecksum = await this.calculateChecksum(filePath);
              verification.checksums[file.path] = {
                expected: file.checksum,
                actual: actualChecksum,
                match: actualChecksum === file.checksum
              };
              
              if (actualChecksum !== file.checksum) {
                verification.errors.push(`Checksum mismatch for ${file.path}`);
              }
            }
          } catch (error) {
            verification.errors.push(`File not found after restore: ${file.path}`);
          }
        }
      }

    } catch (error) {
      verification.errors.push(`Verification error: ${error.message}`);
      verification.isValid = false;
    }

    verification.isValid = verification.errors.length === 0;
    return verification;
  }

  /**
   * Attempt rollback using pre-restore backup
   */
  async attemptRollback(preRestoreBackupPath) {
    this.log('warn', 'Attempting rollback to pre-restore state...');

    try {
      const s3Index = require('./storage/generationIndex');
      const targetIndex = this.generationIndexSnapshot || await s3Index.snapshotDatabaseIndex(db);
      const targetRuntime = this.portableRuntimeSnapshot || await portableRuntime.snapshot(db);
      // Read backup manifest
      const manifestPath = path.join(preRestoreBackupPath, 'backup-manifest.json');
      // Parsed for its side effect: throws if the manifest is missing/corrupt.
      JSON.parse(await fs.readFile(manifestPath, 'utf8'));

      // Restore database if backed up
      const dbBackupPath = path.join(preRestoreBackupPath, 'database.sql.gz');
      if (await fs.access(dbBackupPath).then(() => true).catch(() => false)) {
        const decompressedPath = dbBackupPath.replace('.gz', '');
        await this.decompressFile(dbBackupPath, decompressedPath);

        if (this.dbType === 'sqlite') {
          const dbPath = knexConfig.connection.filename;
          // Defense in depth: same dot-command injection surface as the
          // main restore path (GHSA-xfvx), even though this path is
          // internally generated rather than manifest-controlled.
          assertSafeSqlitePath(decompressedPath);
          await spawnAsync('sqlite3', liveSqliteArgs(dbPath, `.restore '${decompressedPath}'`));
        } else {
          const env = { ...process.env, PGPASSWORD: knexConfig.connection.password };
          // Before the DROP, as in the restore: a failure here leaves the
          // database as it is.
          await this.preparePostgresDump(decompressedPath, knexConfig.connection, env);
          try {
            await this.recreatePostgresDatabase(knexConfig.connection, env);
            try {
              await this.loadPostgresDump(decompressedPath, knexConfig.connection, env);
            } catch (error) {
              throw new Error(`The safety backup did not load, the database is left empty: ${error.message}`);
            }
          } catch (error) {
            // The recreate closed this process's pool before its DROP. When
            // the DROP is refused the database is intact, and without a new
            // pool every later query would fail until a restart.
            await require('../database/db').reinitPool().catch(() => {});
            throw error;
          }
        }

        await require('../database/db').reinitPool();
        await s3Index.restoreDatabaseIndex(db, targetIndex);
        await portableRuntime.restore(db, targetRuntime);

        await fs.unlink(decompressedPath);
        // The identity tables changed again; see step 7a in restore().
        await invalidateSessionsIssuedSoFar();
      }

      // The files a restore moved out of the gallery folders (issue 2699)
      // go back now that the rows naming them are: a database-only safety
      // backup has no copy of them. Before the safety copy of a full
      // restore's files, which then finds them in place. A file that cannot
      // be put back fails the rollback, which keeps the safety backup.
      await require('./restoreRecovery').moveBackRecoveredFiles(this.recoveryMoves, {
        log: (level, message, data) => this.log(level, message, data),
      });

      // Restore files if backed up
      const adapterIndex = path.join(preRestoreBackupPath, 'adapter-files.json');
      if (await fs.access(adapterIndex).then(() => true).catch(error => {
        if (error.code === 'ENOENT') return false; throw error;
      })) {
        if (getStorage().kind() !== 's3') throw new Error('Primary storage changed since the safety backup');
        for (const file of JSON.parse(await fs.readFile(adapterIndex, 'utf8'))) {
          const key = recoveryFiles.validKey(file.path);
          if (!recoveryFiles.remoteDestination(key)) throw new Error(`Invalid S3 rollback key: ${key}`);
          if (!file.existed) { await getStorage().delete(key); continue; }
          const root = await fs.realpath(path.join(preRestoreBackupPath, 'adapter-files'));
          // The capture accepted this object under the limit in force then;
          // its recorded size keeps it restorable if the limit is lower now.
          const maxBytes = Math.max(await getRestoreMaxFileBytes(), Number(file.size) || 0);
          const handle = await openRestoreSource(root, key, maxBytes);
          let captured;
          try {
            captured = await recoveryFiles.captureStream(handle.createReadStream(), {
              maxBytes, expectedSize: file.size, checksum: file.checksum, label: key,
            });
            await getStorage().putFromFile(key, captured.path, recoveryFiles.objectOptions(file.object_metadata));
            await recoveryFiles.verifyAdapter(key, file.checksum, file.object_metadata, maxBytes);
          } finally { await handle.close().catch(() => {}); if (captured) await captured.cleanup(); }
        }
      }
      const filesBackupPath = path.join(preRestoreBackupPath, 'files.tar.gz');
      if (await fs.access(filesBackupPath).then(() => true).catch(() => false)) {
        const storagePath = getStoragePath();
        await spawnAsync('tar', ['-xzf', filesBackupPath, '-C', path.dirname(storagePath)]);
      }

      this.log('info', 'Rollback completed successfully');

    } catch (error) {
      this.log('error', 'Rollback failed', { error: error.message, safetyBackup: preRestoreBackupPath });
      throw new Error(`Rollback failed: ${error.message}. Manual intervention may be required: `
        + `the pre-restore safety backup is kept in ${preRestoreBackupPath} `
        + '(copy it somewhere safe before restarting the container or starting another restore).');
    }
  }

  // Utility methods

  /**
   * Calculate file checksum
   */
  async calculateChecksum(filePath) {
    return sha256File(filePath);
  }

  /**
   * Compress file using gzip
   */
  async compressFile(inputPath, outputPath) {
    const gzip = zlib.createGzip({ level: 6 });
    const source = createReadStream(inputPath);
    const destination = createWriteStream(outputPath);
    await pipeline(source, gzip, destination);
  }

  /**
   * Decompress gzip file
   */
  async decompressFile(inputPath, outputPath) {
    // Bound the EXPANDED size (GHSA-h652, see decompressLimit.js) and fail
    // the pipeline the moment the limit is crossed.
    const limiter = decompressLimiter();

    const gunzip = zlib.createGunzip();
    const source = createReadStream(inputPath);
    const destination = createWriteStream(outputPath);
    await pipeline(source, gunzip, limiter, destination);
  }

  /**
   * Pinned http/https agents for an S3 client, built from the endpoint's
   * validated addresses. Every restore download from S3 goes through this.
   *
   * SSRF guard: an admin-configured S3 endpoint could point at a
   * private/internal or cloud-metadata address for unauthenticated egress
   * via the server, so the endpoint is resolved and vetted first.
   * Prod-only, matching S3StorageAdapter's own gate (dev points at
   * localhost MinIO deliberately). No custom endpoint (default AWS) means
   * nothing to pin.
   *
   * A boolean isHostAllowed() preflight is check-then-connect: the AWS
   * SDK re-resolves the endpoint hostname on its own when it actually
   * connects, so a DNS-rebinding attacker (or an infra rebinding
   * condition) could answer the preflight lookup with a public address
   * and the SDK's own later lookup with a private/metadata one.
   * validateExternalUrlAsync's resolved addresses get pinned into the
   * S3Client's requestHandler via pinnedRequestOptions — the same
   * primitive webhookDeliveryWorker.js/emailWebhookTransport.js use for
   * outbound HTTP — so the connection can only land on an address that
   * was actually vetted.
   */
  async pinnedS3Agents(s3Config) {
    if (process.env.NODE_ENV !== 'production' || !s3Config || !s3Config.endpoint) return {};
    const { validateExternalUrlAsync } = require('../utils/networkValidation');
    const { pinnedRequestOptions } = require('../utils/pinnedRequest');
    const endpointUrl = /^https?:\/\//.test(s3Config.endpoint)
      ? s3Config.endpoint
      : `https://${s3Config.endpoint}`;
    const urlCheck = await validateExternalUrlAsync(endpointUrl);
    if (!urlCheck.valid) {
      const approved = urlCheck.reason === 'private' && await this.approvedPrivateS3Agents(s3Config);
      if (approved) return approved;
      throw new Error('S3 endpoint resolves to a private or internal network address');
    }
    const { httpAgent, httpsAgent } = pinnedRequestOptions(urlCheck);
    return { httpAgent, httpsAgent };
  }

  /**
   * A private endpoint a Super Admin approved for backups (issue 1641) is
   * restorable from too. Its agents re-validate every connection instead of
   * pinning, which holds the same line against rebinding; link-local and
   * metadata answers stay refused. Null when not approved, including when the
   * approval cannot be read.
   */
  async approvedPrivateS3Agents(s3Config) {
    const policy = require('../utils/s3EndpointPolicy');
    let approval = null;
    try {
      const row = await db('app_settings').where({ setting_key: policy.APPROVAL_SETTING }).first();
      approval = row ? row.setting_value : null;
      try { approval = JSON.parse(approval); } catch (_) { /* stored unquoted */ }
    } catch (error) {
      logger.warn('Could not read the S3 private endpoint approval; treating it as absent', { error: error.message });
      return null;
    }
    const sslEnabled = s3Config.sslEnabled !== false;
    if (!policy.isPrivateEndpointApproved(s3Config.endpoint, sslEnabled, approval)) return null;
    const access = { sslEnabled, allowPrivate: true };
    await policy.assertS3EndpointAllowed(s3Config.endpoint, access);
    return { ...policy.s3EndpointAgents(s3Config.endpoint, access), allowPrivateEndpoint: true };
  }

  /**
   * Download file from S3
   */
  async downloadFileFromS3(s3Url, localPath, s3Config) {
    const s3PathMatch = s3Url.match(/^s3:\/\/([^/]+)\/(.+)$/);
    if (!s3PathMatch) {
      throw new Error('Invalid S3 URL format');
    }

    // This method calls S3StorageAdapter.download() directly rather than
    // going through testConnection(), so it depends entirely on the vetted,
    // pinned agents.
    const pinnedAgents = await this.pinnedS3Agents(s3Config);

    const [, bucket, key] = s3PathMatch;
    const s3Client = new S3StorageAdapter({
      ...s3Config,
      bucket,
      ...pinnedAgents
    });

    // Only the manifest comes through here; it is read whole into memory.
    await downloadS3ObjectBounded(s3Client, key, localPath, MAX_MANIFEST_BYTES, { label: 'Backup manifest' });
  }

  /**
   * Calculate current storage usage
   */
  async calculateCurrentStorageUsage() {
    const storagePath = getStoragePath();
    
    let totalSize = 0;
    async function calculateDirSize(dirPath) {
      const entries = await fs.readdir(dirPath, { withFileTypes: true });
      
      for (const entry of entries) {
        const fullPath = path.join(dirPath, entry.name);
        if (entry.isDirectory()) {
          await calculateDirSize(fullPath);
        } else if (entry.isFile()) {
          const stats = await fs.stat(fullPath);
          totalSize += stats.size;
        }
      }
    }

    await calculateDirSize(storagePath);
    return totalSize;
  }

  /**
   * Format bytes to human readable
   */
  formatBytes(bytes, decimals = 2) {
    return formatBytes(bytes, decimals);
  }

  /**
   * Update progress
   */
  updateProgress(message, details = {}) {
    this.currentProgress = {
      message,
      details,
      timestamp: new Date()
    };
    logger.info(`Restore progress: ${message}`, details);
  }

  /**
   * Get current progress
   */
  getProgress() {
    return this.currentProgress;
  }

  /**
   * Log message
   */
  log(level, message, details = {}) {
    // The entries reach API responses and the stored restore log: a stack
    // trace names server paths and internals, and goes to the server log only.
    const { stack: _stack, ...publicDetails } = details || {};
    const logEntry = {
      timestamp: new Date().toISOString(),
      level,
      message,
      details: publicDetails
    };
    
    this.restoreLog.push(logEntry);
    logger[level](message, details);
  }

  /**
   * Sanitize options for logging
   */
  sanitizeOptions(options) {
    const sanitized = { ...options };
    if (sanitized.rsyncConfig) {
      sanitized.rsyncConfig = { host: sanitized.rsyncConfig.backup_rsync_host, path: sanitized.rsyncConfig.backup_rsync_path };
    }
    if (sanitized.s3Config) {
      sanitized.s3Config = {
        ...sanitized.s3Config,
        accessKeyId: sanitized.s3Config.accessKeyId ? '***' : undefined,
        secretAccessKey: sanitized.s3Config.secretAccessKey ? '***' : undefined
      };
    }
    return sanitized;
  }

  /**
   * Send restore notification
   */
  async sendRestoreNotification(type, details) {
    try {
      const admins = await db('admin_users').where('is_active', formatBoolean(true));
      
      for (const admin of admins) {
        if (type === 'success') {
          await queueEmail(null, admin.email, 'restore_completed', {
            restore_type: details.restoreType,
            duration: `${details.duration} seconds`,
            files_restored: details.filesRestored,
            backup_id: details.backupId,
            timestamp: new Date().toISOString()
          });
        } else {
          await queueEmail(null, admin.email, 'restore_failed', {
            restore_type: details.restoreType,
            error_message: details.error,
            timestamp: new Date().toISOString()
          });
        }
      }
    } catch (error) {
      this.log('error', 'Failed to send restore notification', { error: error.message });
    }
  }

  /**
   * Get restore history
   */
  async getRestoreHistory(limit = 10) {
    return await db('restore_runs')
      .orderBy('started_at', 'desc')
      .limit(limit);
  }
}

// Create singleton instance
const restoreService = new RestoreService();

module.exports = {
  restoreService,
  RestoreService, // Export class for testing
  // Exposed for tests: the manifest `database.backup_file` containment +
  // sqlite dot-command charset rules (GHSA-xfvx) are worth pinning directly.
  _internal: {
    getConfiguredBackupRoots,
    isContainedInRoots,
    assertSafeSqlitePath,
    pathEscapes,
    resolveContainedDbBackupCandidates,
    stageDatabaseDump,
    resolveRestoreFiles,
    requireContentChecksum,
    verifyDatabaseDumpChecksum,
    getRestoreMaxFileBytes,
    nextSessionCutoff,
    assessBackupVersion,
    openRestoreSource,
    writeBounded,
    downloadS3ObjectBounded,
    MAX_MANIFEST_BYTES,
    rsyncDownloadPlan,
    assertDecompressSpace,
  },
};
