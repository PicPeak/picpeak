/**
 * DownloadZipService
 *
 * Pre-generates ZIP archives for "Download All" so guests get instant
 * downloads with Content-Length instead of on-the-fly streaming that
 * crashes mobile browsers.
 *
 * Pattern follows watermarkGeneratorService.js — singleton with
 * in-memory locking and debounced background regeneration.
 *
 * Storage: zips are written to a local tmp file then uploaded to the
 * configured storage backend (local fs or S3) via storage.putFromFile.
 * The cached zip is served via the storage backend on download.
 */

const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const archiver = require('archiver');
const { buildZipFile, canUseFastZipWriter, resolveLocalStorageFile, toDateMs } = require('../utils/bulkZip');
const { db } = require('../database/db');
const { applyPhotoVisibilityFilter, livePhotos, wherePhotoProcessed } = require('../utils/photoVisibility');
const { resolvePhotoStorageKey, resolvePhotoFilePath } = require('./photoResolver');
const { getStorage } = require('./storage');
const { getUseOriginalFilenames, getZipEntryNames, zipEntryPath, zipEntryDateFor } = require('./downloadFilenameService');
const { uniquifyZipNames } = require('../utils/filenameSanitizer');
const { getInstanceTimeZone } = require('../utils/galleryExpiry');
const {
  renderPhotoForDownload, renderPreviewForDownload, previewDownloadName, renderedDownloadType, resolveWatermarkSettings, isVideo,
} = require('./downloadRendition');
const { isGalleryPriced, resolveForcedWatermarkSettingsForPhoto } = require('../modules/photoSales/priceRules');
const { resolveEventDownloadPolicy } = require('../utils/downloadResolutions');
const logger = require('../utils/logger');
const dependencyHealth = require('./dependencyHealth');

const DEBOUNCE_MS = 5000;
// How often a generation write is tried before the invalidation gives up on
// it and removes the published archive regardless (issue 2698).
const GENERATION_WRITE_ATTEMPTS = 3;

// Prefix of the per-build tmp directory, and how long an unowned one must sit
// untouched before the startup sweep treats it as the remains of an
// interrupted build. Generous on purpose: a build in another process sharing
// this tmp dir (PM2 cluster mode) is invisible to liveTmpDirs, and while it
// uploads the finished zip nothing in its directory changes.
const BUILD_DIR_PREFIX = 'picpeak-zipbuild-';
const STALE_BUILD_DIR_AGE_MS = 60 * 60 * 1000;

// Newest modification time of a directory and of what is in it. A build that
// is still writing its zip keeps the file's mtime moving, which the
// directory's own mtime does not.
async function newestMtimeMs(dir) {
  let newest = (await fsp.stat(dir)).mtimeMs;
  for (const name of await fsp.readdir(dir)) {
    try {
      newest = Math.max(newest, (await fsp.stat(path.join(dir, name))).mtimeMs);
    } catch (_) { /* removed while we looked */ }
  }
  return newest;
}

// How many storage reads may be open at once while the archive is built.
// archiver drains its queue one entry at a time, so a stream appended ahead of
// its turn just parks an S3 socket with a full receive buffer. The SDK agent
// pool is 50 sockets wide and shared with uploads, thumbnails and gallery
// reads, so an unbounded loop over a large event starves the whole process.
// Two keeps the next photo's round trip overlapped with the current write
// without ever leaving more than one socket idle.
const MAX_INFLIGHT_READS = 2;
// How many cached zips may be REBUILT at once in the background (#1399).
//
// invalidateAll() invalidates every event that has a cached zip, and each
// invalidate() arms its own debounce timer in the same tick — so they all fire
// together and, before this, every one of them started building at once. Each
// build opens its own storage reads, so 25 events was enough to exhaust the S3
// agent pool and stall uploads, thumbnails and gallery reads until the burst
// finished.
//
// This caps the BACKGROUND path only. A foreground generateZip() — a guest
// actually waiting for a download — is never queued behind a rebuild.
const MAX_CONCURRENT_REGENS = 2;

class DownloadZipService {
  constructor() {
    this.activeBuilds = new Map();   // eventId -> { promise, version }
    this.debounceTimers = new Map();  // eventId -> setTimeout handle
    this.versions = new Map();        // eventId -> generation counter
    this.buildCancellers = new Map(); // eventId -> abort the in-flight build
    this.pendingCleanups = new Map(); // eventId -> invalidate()'s cleanup, until it settles
    this.regenActive = 0;             // background rebuilds running right now
    this.regenWaiters = [];           // resolvers parked waiting for a slot
    this.liveTmpDirs = new Set();     // tmp build dirs owned by a running build
    this.stopped = false;
  }

  /**
   * Remove tmp build directories that no running build owns.
   *
   * A build the process died in the middle of (container restart, VM reboot,
   * OOM kill) never reaches its `finally`, so its partial zip stays in the tmp
   * dir for good — on Docker that is the container's writable layer, which
   * nothing else cleans. Meant to run once at startup. Directories of builds
   * in this process are skipped, as is any directory (or file in it) modified
   * within `minAgeMs`, which may belong to a build in another process.
   * Returns how many directories were removed.
   */
  async sweepStaleBuildDirs({ minAgeMs = STALE_BUILD_DIR_AGE_MS } = {}) {
    const root = os.tmpdir();
    let entries;
    try {
      entries = await fsp.readdir(root, { withFileTypes: true });
    } catch (err) {
      logger.warn('downloadZipService.sweepStaleBuildDirs: cannot read tmp dir', { dir: root, error: err.message });
      return 0;
    }

    let removed = 0;
    for (const entry of entries) {
      if (!entry.isDirectory() || !entry.name.startsWith(BUILD_DIR_PREFIX)) continue;
      const dir = path.join(root, entry.name);
      if (this.liveTmpDirs.has(dir)) continue;
      try {
        if (Date.now() - await newestMtimeMs(dir) < minAgeMs) continue;
        await fsp.rm(dir, { recursive: true, force: true });
        removed += 1;
        logger.info('Removed stale pre-zip build directory', { dir });
      } catch (err) {
        logger.warn('downloadZipService.sweepStaleBuildDirs: could not remove directory', { dir, error: err.message });
      }
    }
    return removed;
  }

  /**
   * Run a BACKGROUND rebuild under the concurrency cap (#1399). Foreground
   * callers deliberately do not go through here: someone is waiting on that
   * response, and making them queue behind a settings-change burst would trade
   * one stall for another.
   */
  async _withRegenSlot(fn) {
    if (this.stopped) return undefined;
    if (this.regenActive >= MAX_CONCURRENT_REGENS) {
      await new Promise((resolve) => this.regenWaiters.push(resolve));
      // Shutdown can drain the queue while we were parked.
      if (this.stopped) return undefined;
    }
    this.regenActive += 1;
    try {
      return await fn();
    } finally {
      this.regenActive -= 1;
      const next = this.regenWaiters.shift();
      if (next) next();
    }
  }

  async stop() {
    this.stopped = true;
    for (const timer of this.debounceTimers.values()) clearTimeout(timer);
    this.debounceTimers.clear();
    // Release anything parked for a slot so shutdown can't hang on a queue
    // that will never drain — they check `stopped` and return without building.
    const waiters = this.regenWaiters.splice(0);
    for (const resume of waiters) resume();
    await Promise.allSettled([...this.activeBuilds.values()].map(build => build.promise));
    await Promise.allSettled([...this.pendingCleanups.values()]);
    this.versions.clear();
    this.buildCancellers.clear();
    this.pendingCleanups.clear();
  }

  /**
   * Relative storage key for the cached zip of a generation (issue 2698).
   * Each generation has a key of its own, so a build that lost the race to
   * an invalidation never overwrites, or deletes, the archive of a newer
   * one; two builds of the same generation write the same bytes. Without a
   * generation: the single key every version before that published to.
   */
  getCacheKey(slug, generation) {
    const name = generation === undefined ? 'all.zip' : `all-${generation}.zip`;
    return path.posix.join('events/active', slug, '.download-cache', name);
  }

  // The key a row's download_zip_path points at: a key in the event's own
  // cache folder as written, anything else as the old fixed key.
  _publishedKey(event) {
    const dir = path.posix.dirname(this.getCacheKey(event.slug));
    const stored = event.download_zip_path;
    return typeof stored === 'string' && stored.startsWith(`${dir}/`) ? stored : this.getCacheKey(event.slug);
  }

  /**
   * Move the event's shared generation on (issue 2698). The in-process
   * version only reaches builds of this process; a build on another replica
   * publishes only while the generation it read at its start is still the
   * row's. A failed write (SQLITE_BUSY, a dropped connection) is retried
   * briefly; resolves false when it never landed, and the caller then treats
   * whatever is published as stale.
   */
  async _bumpGeneration(eventId) {
    return this._retryWrite(() => this._writeGeneration(eventId), { eventId });
  }

  async _retryWrite(write, context) {
    for (let attempt = 1; ; attempt += 1) {
      try {
        await write();
        return true;
      } catch (err) {
        if (attempt >= GENERATION_WRITE_ATTEMPTS) {
          logger.warn('downloadZipService: could not move the archive generation on', { ...context, error: err.message });
          return false;
        }
        await new Promise((resolve) => setTimeout(resolve, 50 * attempt));
      }
    }
  }

  // The increment itself (a seam for tests that inject a failed write).
  _writeGeneration(eventId) {
    return db('events').where({ id: eventId }).increment('download_zip_generation', 1);
  }

  /**
   * Delete the event's prebuilt zips of generations below `below`, and the
   * old fixed key, except `keep` (issue 2698). Catches what clearing a row
   * without its object leaves behind: a delete that failed, a process that
   * died between upload and publication, a migration that cleared the row.
   * A key of the current generation or later may be a build in flight on
   * another replica and is never touched.
   */
  async sweepArchives(slug, { below = Infinity, keep = null } = {}) {
    const storage = getStorage();
    for (const key of await this.archiveKeys(slug)) {
      if (key === keep) continue;
      const generation = /^all-(\d+)\.zip$/.exec(path.posix.basename(key));
      if (generation && !(Number(generation[1]) < below)) continue;
      await storage.delete(key).catch((err) =>
        logger.warn('downloadZipService: could not delete a stale pre-zip', { key, error: err.message })
      );
    }
  }

  // Every prebuilt zip stored for the event, of any generation.
  async archiveKeys(slug) {
    const dir = path.posix.dirname(this.getCacheKey(slug));
    const entries = await getStorage().list(dir);
    return entries.map((entry) => entry.key).filter((key) =>
      path.posix.dirname(key) === dir && /^all(-\d+)?\.zip$/.test(path.posix.basename(key)));
  }

  // Whether `generation` is still the event's current one.
  async _isCurrent(eventId, generation) {
    const row = await db('events').where({ id: eventId }).first('download_zip_generation');
    return !!row && Number(row.download_zip_generation) === generation;
  }

  /**
   * Check if a valid cached zip exists.
   * Returns { key, size, generatedAt } or null. The key is a relative storage
   * key — callers stream it via storage.get() rather than reading directly.
   */
  async getZipInfo(eventId) {
    try {
      const event = await db('events')
        .where({ id: eventId })
        .select('download_zip_path', 'download_zip_generated_at', 'slug')
        .first();

      if (!event || !event.download_zip_path) return null;

      const storage = getStorage();
      const key = this._publishedKey(event);
      const stat = await storage.stat(key);
      if (!stat) {
        // File gone — clear stale DB record, unless a newer one replaced it.
        await db('events').where({ id: eventId, download_zip_path: event.download_zip_path }).update({
          download_zip_path: null,
          download_zip_generated_at: null,
        });
        return null;
      }
      return {
        key,
        size: stat.size,
        generatedAt: event.download_zip_generated_at,
      };
    } catch (err) {
      logger.warn('downloadZipService.getZipInfo error', { eventId, error: err.message });
      return null;
    }
  }

  /**
   * Generate the pre-zip for an event. Returns { success, key, size } or { success: false }.
   * Concurrent calls for the same eventId share one in-flight build.
   */
  async generateZip(eventId) {
    // If already building, return the existing promise — unless an
    // invalidate() has moved the version on since that build started: its
    // result is going to be discarded, so the debounced regeneration that
    // lands while it is still uploading needs a fresh build. Wait for the
    // stale one to settle first rather than overlapping it: both would write
    // the same key and share one canceller slot, and the stale build's
    // discard would remove the replacement's zip.
    for (;;) {
      const existing = this.activeBuilds.get(eventId);
      if (existing) {
        if (existing.version === (this.versions.get(eventId) || 0)) return existing.promise;
        await existing.promise.catch(() => {});
        if (this.activeBuilds.get(eventId) === existing) this.activeBuilds.delete(eventId);
        // stop() may have drained everything while we waited: a build
        // started now would never be awaited by anyone.
        if (this.stopped) return { success: false, error: 'Service stopped' };
        continue;
      }
      // invalidate() runs its cleanup fire-and-forget. Still pending, it
      // would delete the shared key and clear the row AFTER this build
      // published its fresh zip; let it finish first, then look again.
      const cleaning = this.pendingCleanups.get(eventId);
      if (!cleaning) break;
      await cleaning;
      if (this.stopped) return { success: false, error: 'Service stopped' };
    }

    const version = (this.versions.get(eventId) || 0) + 1;
    this.versions.set(eventId, version);

    const promise = this._build(eventId, version);
    this.activeBuilds.set(eventId, { promise, version });

    try {
      return await promise;
    } finally {
      // Only clear if this is still the active build
      const current = this.activeBuilds.get(eventId);
      if (current && current.version === version) {
        this.activeBuilds.delete(eventId);
      }
    }
  }

  async _build(eventId, version) {
    const storage = getStorage();
    let tmpDir;
    // The tmp zip being written. Kept out here so `finally` can close it: an
    // archive that was aborted never does (see the comment there).
    let output = null;

    // Storage reads appended to the archive but not yet drained. A failed or
    // invalidated build must destroy them: archiver's own abort() leaves the
    // source streams alone, and an unread S3 response body holds its socket
    // open for the life of the process (the SDK arms its socketTimeout on a
    // 3s delay and clears it as soon as the response headers land, so
    // nothing ever reclaims the socket).
    const openReads = new Set();
    let cancelled = false;
    let slotWaiter = null;

    const wakeSlotWaiter = () => {
      if (!slotWaiter) return;
      const resume = slotWaiter;
      slotWaiter = null;
      resume();
    };
    const releaseRead = (stream) => {
      openReads.delete(stream);
      wakeSlotWaiter();
    };
    // Assigned once the archive exists. Bumping the generation counter only
    // stops the build the next time the loop looks at it, and the loop can be
    // parked waiting for a read slot that a stalled archive will never free,
    // so invalidation cancels the build directly instead of leaving a note.
    let failBuild = null;

    const trackRead = (stream) => {
      openReads.add(stream);
      stream.once('end', () => releaseRead(stream));
      stream.once('close', () => releaseRead(stream));
      stream.once('error', () => releaseRead(stream));
      return stream;
    };

    try {
      const event = await db('events').where({ id: eventId }).first();
      if (!event) return { success: false, error: 'Event not found' };

      // The prebuilt zip is served to ordinary gallery guests (the
      // download-all fast path), so it must exclude hidden/client-only
      // photos — NULL visibility counts as visible (pre-migration rows).
      // PIN-clients bypass this cache and stream a full archive instead.
      // Photos still processing (or failed) are not in the gallery list either.
      // The selection only (issue 2356), as an ordinary guest sees it.
      // Edited photos go in as their edited render, drawn with
      // their entry below; saving an edit invalidates this archive
      // (photoEdits.applyPhoto).
      const photoEdits = require('./photoEdits');
      const photos = await applyPhotoVisibilityFilter(wherePhotoProcessed(livePhotos(db))
        .where({ event_id: eventId }), 'guest')
        .select('*')
        .orderBy('type', 'asc')
        .orderBy('uploaded_at', 'desc');

      if (photos.length === 0) return { success: false, error: 'No photos' };

      // Same watermark rule as the streamed download-all.
      const effectiveSettings = await resolveWatermarkSettings(event);

      // The cached archive is built AT the gallery's standard resolution
      // (#858) — 'original' keeps the historical behaviour. Any change to the
      // standard invalidates this zip via the settings write paths, so a
      // cached archive always matches the currently configured size.
      const { standardBox } = await resolveEventDownloadPolicy(event);

      // Read with the event, before the photo set: an invalidation after
      // this moves the generation on, and the publication below then fails.
      const generation = Number(event.download_zip_generation) || 0;
      const finalKey = this.getCacheKey(event.slug, generation);

      tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), BUILD_DIR_PREFIX));
      this.liveTmpDirs.add(tmpDir);
      const tmpPath = path.join(tmpDir, `${crypto.randomBytes(4).toString('hex')}-all.zip`);

      // #493: resolve display filenames (with collision suffix) before the
      // streaming starts so the loop just indexes the precomputed array.
      const useOriginal = await getUseOriginalFilenames();
      const entryNames = getZipEntryNames(photos.map(photoEdits.namedAsDelivered), useOriginal);
      // The studio's zone for a video's instant (issue 2705), read once.
      const timeZone = await getInstanceTimeZone();
      // A converted entry takes the new format's extension, which can give it
      // the name of another entry: uniquify the final names as they ship.
      const finalNames = new Map();
      const finalName = (name) => uniquifyZipNames([name], finalNames)[0];

      this.buildCancellers.set(eventId, () => {
        if (failBuild) failBuild(new Error('Build invalidated'));
      });

      // Build zip — store only since photos are already compressed
      let usedFastZip = false;
      const canProbeFastZip = Boolean(canUseFastZipWriter() && storage.kind?.() === 'local' && !Object.prototype.hasOwnProperty.call(storage, 'get'));
      if (canProbeFastZip) {
        const zipEntries = [];
        const uniqueTypes = new Set(photos.map(p => p.type)).size;
        const hasMultipleTypes = uniqueTypes > 1;
        let fallbackToArchiver = false;
        const buildAbort = new AbortController();
        failBuild = (err) => {
          cancelled = true;
          buildAbort.abort(err || new Error('Build invalidated'));
        };

        for (let i = 0; i < photos.length; i += 1) {
          if (cancelled || this.versions.get(eventId) !== version) {
            throw new Error('Build invalidated');
          }
          const listed = photos[i];
          const entryName = entryNames[i];
          const archiveName = zipEntryPath(listed, entryName, hasMultipleTypes);

          if (isGalleryPriced(event) && !isVideo(listed)) {
            try {
              const photoSettings = await resolveForcedWatermarkSettingsForPhoto(event, listed);
              const preview = await renderPreviewForDownload(listed, photoSettings);
              if (!preview) throw new Error('No sales preview of this photo');
              zipEntries.push({
                name: finalName(previewDownloadName(archiveName, preview.extension)),
                data: preview.buffer,
                dateMs: toDateMs(await zipEntryDateFor(listed, timeZone)),
              });
            } catch (err) {
              logger.warn('Skipping photo in pre-zip', { photoId: listed.id, error: err.message });
            }
            continue;
          }

          const photo = await photoEdits.deliveredForArchive(listed);
          if (!photo) {
            logger.warn('Skipping photo in pre-zip', { photoId: listed.id, error: 'its edit could not be rendered' });
            continue;
          }

          const storageKey = resolvePhotoStorageKey(event, photo);
          if (storageKey && storage.kind() === 'local' && !(await storage.stat(storageKey).catch(() => null))) {
            logger.warn('Skipping photo in pre-zip', { photoId: photo.id, error: 'missing in storage' });
            continue;
          }

          let rendered = null;
          try {
            rendered = await renderPhotoForDownload(event, photo, standardBox, effectiveSettings);
          } catch (err) {
            logger.warn('Skipping photo in pre-zip', { photoId: photo.id, error: err.message });
            continue;
          }

          if (rendered) {
            zipEntries.push({
              name: finalName(renderedDownloadType(rendered, photo, archiveName).name),
              data: rendered,
              dateMs: toDateMs(await zipEntryDateFor(photo, timeZone)),
            });
          } else if (storageKey) {
            const localPath = resolveLocalStorageFile(storage, storageKey);
            if (!localPath) {
              fallbackToArchiver = true;
              break;
            }
            zipEntries.push({
              name: finalName(archiveName),
              path: localPath,
              dateMs: toDateMs(await zipEntryDateFor(photo, timeZone)),
            });
          } else {
            zipEntries.push({
              name: finalName(archiveName),
              path: resolvePhotoFilePath(event, photo),
              dateMs: toDateMs(await zipEntryDateFor(photo, timeZone)),
            });
          }
        }

        if (!fallbackToArchiver) {
          if (cancelled || this.versions.get(eventId) !== version) {
            throw new Error('Build invalidated');
          }
          await buildZipFile(tmpPath, zipEntries, {
            store: true,
            skipMissing: true,
            signal: buildAbort.signal,
          });
          if (cancelled || this.versions.get(eventId) !== version) {
            throw new Error('Build invalidated');
          }
          usedFastZip = true;
        }
      }

      if (!usedFastZip) await new Promise((resolve, reject) => {
        output = fs.createWriteStream(tmpPath);
        const archive = archiver('zip', { store: true });

        failBuild = (err) => {
          if (cancelled) return;
          cancelled = true;
          wakeSlotWaiter();
          // abort() throws if archiver already tore itself down.
          try { archive.abort(); } catch (_) { /* already aborted */ }
          reject(err);
        };

        output.on('close', resolve);
        // A write error (ENOSPC on the tmp file) is also followed by 'close';
        // failing first keeps that from reading as a finished zip.
        output.on('error', failBuild);
        archive.on('error', failBuild);
        archive.pipe(output);

        // Block until archiver has drained enough of its queue for another
        // read. Also returns when the build is cancelled, so a stalled
        // archive cannot park the loop here forever.
        const waitForReadSlot = async () => {
          while (!cancelled && openReads.size >= MAX_INFLIGHT_READS) {
            await new Promise((resume) => { slotWaiter = resume; });
          }
        };

        const uniqueTypes = new Set(photos.map(p => p.type)).size;
        const hasMultipleTypes = uniqueTypes > 1;

        const addPhotos = async () => {
          for (let i = 0; i < photos.length; i += 1) {
            // Check if build was invalidated
            if (cancelled) return;
            if (this.versions.get(eventId) !== version) {
              return failBuild(new Error('Build invalidated'));
            }
            const listed = photos[i];
            const entryName = entryNames[i];
            const archiveName = zipEntryPath(listed, entryName, hasMultipleTypes);

            // Photo sales: before the checkout every photo of a priced
            // gallery ships only as the watermarked low-quality preview, of
            // the applied revision; free photos and non-priced galleries keep
            // the historical build unchanged. Videos have no preview tier.
            if (isGalleryPriced(event) && !isVideo(listed)) {
              try {
                const photoSettings = await resolveForcedWatermarkSettingsForPhoto(event, listed);
                const preview = await renderPreviewForDownload(listed, photoSettings);
                // No preview means no photo: the original must never stand in.
                if (!preview) throw new Error('No sales preview of this photo');
                archive.append(preview.buffer, {
                  name: finalName(previewDownloadName(archiveName, preview.extension)),
                  date: await zipEntryDateFor(listed, timeZone),
                });
              } catch (err) {
                logger.warn('Skipping photo in pre-zip', { photoId: listed.id, error: err.message });
              }
              continue;
            }

            // An edited photo as its render, drawn here when missing; one that
            // cannot be rendered is skipped below, never shipped as its original.
            const photo = await photoEdits.deliveredForArchive(listed);
            if (!photo) {
              logger.warn('Skipping photo in pre-zip', { photoId: listed.id, error: 'its edit could not be rendered' });
              continue;
            }

            // External-mode photos still live on local disk; managed photos go
            // through the storage backend. resolvePhotoStorageKey returns null
            // for external, in which case fall back to resolvePhotoFilePath.
            const storageKey = resolvePhotoStorageKey(event, photo);
            // A file that is not there is skipped, like a source that cannot
            // be rendered: a lazy local read would fail the whole archive
            // after it started.
            if (storageKey && storage.kind() === 'local' && !(await storage.stat(storageKey).catch(() => null))) {
              logger.warn('Skipping photo in pre-zip', { photoId: photo.id, error: 'missing in storage' });
              continue;
            }

            // Resize to the gallery's standard resolution (#858) and/or
            // watermark. Returns null when neither applies, so an
            // original-size unwatermarked gallery still streams straight
            // from storage with nothing buffered.
            let rendered = null;
            try {
              rendered = await renderPhotoForDownload(event, photo, standardBox, effectiveSettings);
            } catch (err) {
              logger.warn('Skipping photo in pre-zip', { photoId: photo.id, error: err.message });
              continue;
            }

            if (rendered) {
              // A capped HEIC/AVIF/RAW comes back as JPEG: name it so.
              archive.append(rendered, { name: finalName(renderedDownloadType(rendered, photo, archiveName).name), date: await zipEntryDateFor(photo, timeZone) });
            } else if (storageKey) {
              await waitForReadSlot();
              if (cancelled) return;
              const stream = await storage.get(storageKey);
              // The build can be cancelled while the read is in flight, and a
              // stream nobody appends is a stream nobody closes.
              if (cancelled || this.versions.get(eventId) !== version) {
                stream.destroy();
                if (cancelled) return;
                return failBuild(new Error('Build invalidated'));
              }
              archive.append(trackRead(stream), { name: finalName(archiveName), date: await zipEntryDateFor(photo, timeZone) });
            } else {
              const filePath = resolvePhotoFilePath(event, photo);
              archive.file(filePath, { name: finalName(archiveName), date: await zipEntryDateFor(photo, timeZone) });
            }
          }

          // A cancel that landed during the last photo's await has already
          // aborted the archive; finalize() would reject with ABORTED.
          if (cancelled) return;
          archive.finalize().catch(failBuild);
        };

        addPhotos().catch(failBuild);
      });

      // Check version again — another invalidation may have arrived, here or
      // on another replica: no upload of an archive nobody will publish.
      if (this.versions.get(eventId) !== version || !(await this._isCurrent(eventId, generation))) {
        return { success: false, error: 'Build invalidated' };
      }

      // Upload to storage (atomic from caller's perspective: storage.put writes
      // to a tmp file/object first then commits in LocalFs; in S3 the key only
      // exists after the multipart upload completes).
      await storage.putFromFile(finalKey, tmpPath, { contentType: 'application/zip' });

      // An invalidate() that arrived during the upload has already run its
      // cleanup; publishing now would put a zip built under the old settings
      // back into the row. Drop the object instead.
      if (this.versions.get(eventId) !== version) {
        await storage.delete(finalKey).catch(() => {});
        return { success: false, error: 'Build invalidated' };
      }

      const stat = await storage.stat(finalKey);

      // Published only while the generation is still the one this build
      // read (issue 2698): an invalidation on any replica moved it on, and
      // this archive holds the photo set from before that change. Its key
      // belongs to that old generation, so deleting it touches no newer
      // archive.
      const won = Number(await db('events')
        .where({ id: eventId, download_zip_generation: generation })
        .update({
          download_zip_path: finalKey,
          download_zip_generated_at: new Date().toISOString(),
        })) > 0;
      if (!won) {
        await storage.delete(finalKey).catch(() => {});
        return { success: false, error: 'Build invalidated' };
      }
      // The archive this one replaces, if its cleanup has not removed it,
      // older ones nothing points at any more, and the old fixed key.
      await this.sweepArchives(event.slug, { below: generation, keep: finalKey }).catch((err) =>
        logger.warn('downloadZipService: stale pre-zip sweep failed', { eventId, error: err.message })
      );

      // The stat and the row write are awaits too: an invalidate() landing
      // in either window has run its cleanup already, and the write above
      // just put the stale zip back. Undo exactly that — only while the row
      // still points at this key, so a newer build's publication is left
      // alone.
      if (this.versions.get(eventId) !== version) {
        await db('events')
          .where({ id: eventId, download_zip_path: finalKey })
          .update({ download_zip_path: null, download_zip_generated_at: null });
        await storage.delete(finalKey).catch(() => {});
        return { success: false, error: 'Build invalidated' };
      }

      logger.info('Pre-zip generated', { eventId, slug: event.slug, size: stat.size, photos: photos.length });
      return { success: true, key: finalKey, size: stat.size };
    } catch (err) {
      if (err.message === 'Build invalidated') {
        return { success: false, error: 'Build invalidated' };
      }
      logger.error('downloadZipService._build error', { eventId, error: err.message });
      return { success: false, error: err.message };
    } finally {
      this.buildCancellers.delete(eventId);
      for (const stream of openReads) {
        stream.destroy();
      }
      openReads.clear();
      // archiver only closes `output` once its active queue entry finishes,
      // and an entry whose source was destroyed above never does. A cancelled
      // or failed build would then unlink the partial zip but keep it open, and
      // its disk blocks stay allocated until the process exits — a bulk upload
      // cancels one build per batch, so that adds up to tens of GB. After a
      // successful build the stream has already closed and this does nothing.
      if (output && !output.destroyed) output.destroy();
      if (tmpDir) {
        await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
        this.liveTmpDirs.delete(tmpDir);
      }
    }
  }

  /**
   * Invalidate the cached zip for an event.
   * Deletes the file, clears DB, debounces regeneration.
   */
  invalidate(eventId) {
    // Bump version to signal any in-flight build is stale
    this.versions.set(eventId, (this.versions.get(eventId) || 0) + 1);

    // Stop the in-flight build now so it releases its storage reads, rather
    // than when it next reaches the top of its loop.
    const cancelBuild = this.buildCancellers.get(eventId);
    if (cancelBuild) cancelBuild();

    // Cancel pending debounce
    const timer = this.debounceTimers.get(eventId);
    if (timer) clearTimeout(timer);

    // Fire-and-forget cleanup — tracked until it settles, so generateZip can
    // wait for it instead of publishing underneath it. A second invalidate()
    // keeps the first one's cleanup in the tracked promise. The shared
    // generation moves on first, so a build on another replica cannot
    // publish after the cleanup looked at the row.
    const previous = this.pendingCleanups.get(eventId);
    const run = this._bumpGeneration(eventId).then((bumped) => this._cleanup(eventId, { all: !bumped })).catch(err =>
      logger.warn('downloadZipService.invalidate cleanup error', { eventId, error: err.message })
    );
    const tracked = Promise.all([previous, run]).then(() => {
      if (this.pendingCleanups.get(eventId) === tracked) this.pendingCleanups.delete(eventId);
    });
    this.pendingCleanups.set(eventId, tracked);

    // Debounce regeneration
    const newTimer = setTimeout(() => {
      this.debounceTimers.delete(eventId);
      // Through the cap (#1399): invalidateAll arms every one of these in the
      // same tick, so without it they all start building together.
      this._withRegenSlot(() => {
        // Checked once the slot is free, not when the timer fires: a rebuild
        // can wait behind others for a while. While paused it waits for the
        // next download, which streams or rebuilds it; a running build ends.
        if (dependencyHealth.evaluate('downloads.archive').paused) return undefined;
        return this.generateZip(eventId);
      }).catch(err =>
        logger.warn('downloadZipService debounced regen error', { eventId, error: err.message })
      );
    }, DEBOUNCE_MS);
    this.debounceTimers.set(eventId, newTimer);
  }

  /**
   * invalidate(), only when this event has an archive to drop: one published,
   * or one being built from a photo set read before the caller's change. A
   * build that starts after the change reads it, so nothing else is stale.
   * For per-photo callers (processing finished), so a large upload does not
   * run a cleanup and re-arm the rebuild for every photo. The shared
   * generation moves on every time, before the row is read: a build on
   * another replica is in neither place (issue 2698).
   */
  async invalidateIfBuilt(eventId) {
    await this._bumpGeneration(eventId);
    if (this.activeBuilds.has(eventId)) return this.invalidate(eventId);
    const row = await db('events').where({ id: eventId }).first('download_zip_path');
    if (row && row.download_zip_path) this.invalidate(eventId);
  }

  /**
   * Invalidate the archives a change of the studio's time zone re-dates
   * (issue 2705): those holding a video whose entry shows its instant in
   * that zone, as it has no recorded clock of its own. Builds in flight are
   * taken before the query, as in invalidateAll.
   */
  async invalidateZonedVideoArchives() {
    const building = [...this.activeBuilds.keys()];
    // Live rows only: a trashed video is in no archive. Every such event, so
    // the generation of each moves on: another replica may be building one
    // that has no archive yet (issue 2698).
    const rows = await livePhotos(db)
      .join('events', 'photos.event_id', 'events.id')
      .where(function () {
        this.where('photos.media_type', 'video').orWhere('photos.type', 'video')
          .orWhere('photos.mime_type', 'like', 'video/%');
      })
      .whereNotNull('photos.captured_at')
      .where(function () {
        this.whereNull('photos.captured_at_wall').orWhere('photos.captured_at_wall', '');
      })
      .distinct('photos.event_id', 'events.download_zip_path');
    const ids = rows.map((row) => row.event_id);
    if (ids.length) await this._bumpGenerations(ids);
    for (const { event_id: eventId, download_zip_path: zipPath } of rows) {
      if (zipPath || building.includes(eventId)) this.invalidate(eventId);
    }
  }

  // _bumpGeneration for many events in one statement; all of them without ids.
  async _bumpGenerations(ids) {
    await this._retryWrite(() => {
      const query = db('events');
      if (ids) query.whereIn('id', ids);
      return query.increment('download_zip_generation', 1);
    }, { events: ids ? ids.length : 'all' });
  }

  /**
   * Invalidate all events (e.g., global watermark settings changed).
   */
  async invalidateAll() {
    try {
      // A first build still in flight has no download_zip_path yet, so the
      // query misses it — and it read its settings when it started. Left
      // alone, its version checks pass and it publishes a zip built under
      // the old settings. Taken BEFORE the query: a build that finishes
      // while the SELECT runs leaves activeBuilds and writes the row after
      // the query read it, so it would be in neither set afterwards.
      const building = [...this.activeBuilds.keys()];
      // Every event: a build on another replica has no row to find yet.
      await this._bumpGenerations();
      const events = await db('events')
        .whereNotNull('download_zip_path')
        .select('id');
      const ids = new Set([...events.map((event) => event.id), ...building]);
      for (const id of ids) {
        this.invalidate(id);
      }
    } catch (err) {
      logger.error('downloadZipService.invalidateAll error', { error: err.message });
    }
  }

  /**
   * Full cleanup — delete file and clear DB. Used on event deletion/archival.
   */
  async cleanup(eventId) {
    this.versions.set(eventId, (this.versions.get(eventId) || 0) + 1);
    const timer = this.debounceTimers.get(eventId);
    if (timer) {
      clearTimeout(timer);
      this.debounceTimers.delete(eventId);
    }
    await this._bumpGeneration(eventId);
    await this._cleanup(eventId, { all: true });
    try {
      const event = await db('events').where({ id: eventId }).first('slug', 'download_zip_generation');
      if (event) await this.sweepArchives(event.slug, { below: Number(event.download_zip_generation) || 0 });
    } catch (err) {
      logger.warn('downloadZipService.cleanup sweep error', { eventId, error: err.message });
    }
  }

  // Runs after the generation moved on. An archive of the current generation
  // was built after that, by a replica that read the change: an invalidation
  // leaves it alone, and the row is cleared only while it still points at
  // the archive removed here. `all` (cleanup(), or an invalidation whose
  // generation write failed) removes whatever is there.
  async _cleanup(eventId, { all = false } = {}) {
    try {
      const event = await db('events')
        .where({ id: eventId })
        .select('slug', 'download_zip_path', 'download_zip_generation')
        .first();
      if (!event || !event.download_zip_path) return;

      const key = this._publishedKey(event);
      if (!all && key === this.getCacheKey(event.slug, Number(event.download_zip_generation) || 0)) return;
      await getStorage().delete(key).catch(() => {});

      await db('events').where({ id: eventId, download_zip_path: event.download_zip_path }).update({
        download_zip_path: null,
        download_zip_generated_at: null,
      });
    } catch (err) {
      logger.warn('downloadZipService._cleanup error', { eventId, error: err.message });
    }
  }
}

module.exports = new DownloadZipService();
