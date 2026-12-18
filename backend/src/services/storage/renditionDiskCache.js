const path = require('path');
const fs = require('fs');
const fsp = fs.promises;
const crypto = require('crypto');
const { pipeline } = require('stream/promises');

const logger = require('../../utils/logger');

/**
 * A local-disk read-through cache for the small files PicPeak derives from
 * each photo (thumbnails, lightbox previews, hero crops) when photos live in
 * S3-compatible storage.
 *
 * Why: every thumbnail request does a HEAD (isThumbnailValid), another HEAD
 * (the route's stat) and a GET. Against a remote bucket each is a network
 * round trip (~150-300 ms from a European VPS to Cloudflare R2), so a 70 KB
 * thumbnail took ~0.65 s on the server before a byte left it. With the cache
 * the second and later requests touch only the local disk.
 *
 * Only keys under the configured prefixes are cached; originals never are.
 * Entries are keyed by the PHYSICAL object key (after the restore generation
 * index), so a restore that remaps a key never serves the old bytes.
 *
 * Staleness:
 * - put/putFromFile/delete/copy/rename through this process drop the entry,
 *   before and after the write, and a fill that raced a write is discarded.
 * - Other processes on the same host that share the directory (maintenance
 *   scripts run with `docker exec`) drop the same files, since the entry is
 *   just a file there.
 * - Anything that writes the bucket WITHOUT going through a process that
 *   shares this directory (another backend host or replica, a script run in
 *   a separate container) cannot reach this disk. Regeneration rewrites
 *   rendition keys in place, so such a process sees the old bytes until the
 *   entry expires after `ttlMs` (default 24 hours). Intended for a single
 *   backend host; with several, keep the TTL short or leave the cache off.
 *
 * Failure: the cache is an optimisation. Any error reading or filling it is
 * logged once and the request goes to the bucket as before.
 */
class RenditionDiskCache {
  constructor({ dir, maxBytes, ttlMs, prefixes, maxObjectBytes } = {}) {
    if (!dir) throw new Error('RenditionDiskCache requires a directory');
    this.dir = path.resolve(dir);
    this.maxBytes = maxBytes > 0 ? maxBytes : 2 * 1024 ** 3;
    this.ttlMs = ttlMs > 0 ? ttlMs : 24 * 3600 * 1000;
    this.prefixes = (prefixes && prefixes.length ? prefixes : RenditionDiskCache.DEFAULT_PREFIXES)
      .map(p => p.replace(/^\/+/, '').replace(/\/*$/, '/'))
      .filter(p => p !== '/');
    this.maxObjectBytes = maxObjectBytes > 0 ? maxObjectBytes : 25 * 1024 ** 2;
    this.entries = new Map(); // hash -> { size, lastUsed }
    this.totalBytes = 0;
    this.writeGeneration = new Map(); // hash -> counter, bumped by every write
    this.inflight = new Map(); // hash -> Promise of a fill
    // HEAD results of the last few seconds: a rendition is stat'ed twice and
    // then read within one request, so the read's fill reuses the first HEAD
    // instead of asking the bucket again.
    this.recentHeads = new Map(); // hash -> { head, at }
    this.recentHeadMs = 10000;
    this.stats = { hits: 0, misses: 0, fills: 0, evictions: 0, errors: 0 };
    this.ready = false;
    this.lastWarnAt = 0;
    this.warnEveryMs = 3600 * 1000;
  }

  static get DEFAULT_PREFIXES() {
    return ['thumbnails/', 'previews/', 'heroes/'];
  }

  /** Build from STORAGE_S3_CACHE_* env vars, or null when the cache is off. */
  static fromEnv(env = process.env) {
    const dir = (env.STORAGE_S3_CACHE_DIR || '').trim();
    if (!dir) return null;
    const mb = parseInt(env.STORAGE_S3_CACHE_MAX_MB || '', 10);
    const hours = parseFloat(env.STORAGE_S3_CACHE_TTL_HOURS || '');
    const prefixes = env.STORAGE_S3_CACHE_PREFIXES
      ? env.STORAGE_S3_CACHE_PREFIXES.split(',').map(s => s.trim()).filter(Boolean)
      : undefined;
    return new RenditionDiskCache({
      dir,
      maxBytes: Number.isFinite(mb) && mb > 0 ? mb * 1024 ** 2 : undefined,
      ttlMs: Number.isFinite(hours) && hours > 0 ? hours * 3600 * 1000 : undefined,
      prefixes,
    });
  }

  /** Whether a LOGICAL key is a rendition this cache holds. */
  covers(logicalKey) {
    return typeof logicalKey === 'string' && this.prefixes.some(p => logicalKey.startsWith(p));
  }

  _hash(physicalKey) {
    return crypto.createHash('sha256').update(physicalKey).digest('hex');
  }

  _paths(hash) {
    const sub = path.join(this.dir, hash.slice(0, 2));
    return { sub, data: path.join(sub, `${hash}.bin`), meta: path.join(sub, `${hash}.json`) };
  }

  _fail(where, error) {
    this.stats.errors += 1;
    // At most one warning an hour, so a disk that fills up days later is
    // still reported without flooding the log on every request.
    const now = Date.now();
    if (now - this.lastWarnAt >= this.warnEveryMs) {
      this.lastWarnAt = now;
      logger.warn(`[storage-cache] ${where} failed, falling back to the bucket: ${error.message} `
        + `(${this.stats.errors} cache errors since start)`);
    }
  }

  /** Scan the directory once so the size cap counts what an earlier run left. */
  async init() {
    await fsp.mkdir(this.dir, { recursive: true });
    this.entries.clear();
    this.totalBytes = 0;
    let subs = [];
    try { subs = await fsp.readdir(this.dir); } catch { subs = []; }
    for (const sub of subs) {
      if (!/^[0-9a-f]{2}$/.test(sub)) continue;
      let names = [];
      try { names = await fsp.readdir(path.join(this.dir, sub)); } catch { continue; }
      for (const name of names) {
        const full = path.join(this.dir, sub, name);
        if (name.includes('.tmp-')) { await fsp.rm(full, { force: true }); continue; }
        const m = /^([0-9a-f]{64})\.bin$/.exec(name);
        if (!m) continue;
        try {
          const st = await fsp.stat(full);
          this.entries.set(m[1], { size: st.size, lastUsed: st.mtimeMs });
          this.totalBytes += st.size;
        } catch { /* removed meanwhile */ }
      }
    }
    this.ready = true;
    await this._evictIfNeeded();
    logger.info(`[storage-cache] ${this.dir}: ${this.entries.size} entries, `
      + `${Math.round(this.totalBytes / 1024 ** 2)} of ${Math.round(this.maxBytes / 1024 ** 2)} MB`);
  }

  /**
   * The cached entry for a physical key, or null. A stale, partial or
   * foreign entry is dropped and reported as a miss.
   */
  async lookup(physicalKey) {
    if (!this.ready) return null;
    const hash = this._hash(physicalKey);
    const { data, meta } = this._paths(hash);
    let info;
    try {
      info = JSON.parse(await fsp.readFile(meta, 'utf8'));
    } catch (error) {
      if (error.code !== 'ENOENT') this._fail('read', error);
      this._forget(hash);
      return null;
    }
    try {
      const st = await fsp.stat(data);
      if (info.key !== physicalKey || st.size !== info.size || Date.now() - info.cachedAt > this.ttlMs) {
        await this._drop(hash);
        return null;
      }
    } catch (error) {
      if (error.code !== 'ENOENT') this._fail('read', error);
      await this._drop(hash);
      return null;
    }
    const entry = this.entries.get(hash);
    if (entry) entry.lastUsed = Date.now();
    else { this.entries.set(hash, { size: info.size, lastUsed: Date.now() }); this.totalBytes += info.size; }
    return {
      file: data,
      stat: {
        size: info.size,
        mtime: info.mtime ? new Date(info.mtime) : undefined,
        contentType: info.contentType,
        contentDisposition: info.contentDisposition,
        cacheControl: info.cacheControl,
        metadata: info.metadata,
        etag: info.etag,
        versionId: info.versionId,
      },
    };
  }

  /**
   * Fill the entry for a physical key from the bucket: `headFn()` returns the
   * object's stat (or null when absent) and `getFn(etag)` a readable stream of
   * exactly that version. Concurrent fills of one key share one download.
   * Resolves to the entry, or null when the object is absent, too large, or
   * the fill failed or raced a write (the caller then reads the bucket).
   */
  async fill(physicalKey, headFn, getFn) {
    if (!this.ready) return null;
    const hash = this._hash(physicalKey);
    if (this.inflight.has(hash)) return this.inflight.get(hash);
    const promise = this._fill(hash, physicalKey, headFn, getFn)
      .catch((error) => { this._fail('fill', error); return null; })
      .finally(() => this.inflight.delete(hash));
    this.inflight.set(hash, promise);
    return promise;
  }

  async _fill(hash, physicalKey, headFn, getFn) {
    const generation = this.writeGeneration.get(hash) || 0;
    const head = await headFn();
    if (!head) return null;
    if (!(head.size >= 0) || head.size > this.maxObjectBytes || head.size > this.maxBytes / 4) {
      return { file: null, stat: head };
    }
    const { sub, data, meta } = this._paths(hash);
    await fsp.mkdir(sub, { recursive: true });
    const tag = `${process.pid}-${crypto.randomBytes(6).toString('hex')}`;
    const tmpData = `${data}.tmp-${tag}`;
    const tmpMeta = `${meta}.tmp-${tag}`;
    try {
      const body = await getFn(head.etag);
      await pipeline(body, fs.createWriteStream(tmpData));
      const st = await fsp.stat(tmpData);
      if (st.size !== head.size) throw new Error(`size mismatch for ${physicalKey}: ${st.size} != ${head.size}`);
      // A write to this key while we downloaded: what we hold may be the old
      // version. Serve nothing from it; the next request fills again.
      if ((this.writeGeneration.get(hash) || 0) !== generation) {
        return { file: null, stat: head };
      }
      const info = {
        key: physicalKey,
        size: head.size,
        mtime: head.mtime ? new Date(head.mtime).toISOString() : null,
        contentType: head.contentType,
        contentDisposition: head.contentDisposition,
        cacheControl: head.cacheControl,
        metadata: head.metadata,
        etag: head.etag,
        versionId: head.versionId,
        cachedAt: Date.now(),
      };
      await fsp.writeFile(tmpMeta, JSON.stringify(info));
      // Data first, then the metadata that makes it visible: a crash between
      // the two leaves data without metadata, which lookup treats as a miss.
      await fsp.rename(tmpData, data);
      await fsp.rename(tmpMeta, meta);
      if ((this.writeGeneration.get(hash) || 0) !== generation) {
        await this._drop(hash);
        return { file: null, stat: head };
      }
      const previous = this.entries.get(hash);
      if (previous) this.totalBytes -= previous.size;
      this.entries.set(hash, { size: head.size, lastUsed: Date.now() });
      this.totalBytes += head.size;
      this.stats.fills += 1;
      await this._evictIfNeeded(hash);
      return { file: data, stat: { ...head } };
    } finally {
      await fsp.rm(tmpData, { force: true });
      await fsp.rm(tmpMeta, { force: true });
    }
  }

  rememberHead(physicalKey, head) {
    if (!head) return;
    if (this.recentHeads.size >= 1000) this.recentHeads.delete(this.recentHeads.keys().next().value);
    this.recentHeads.set(this._hash(physicalKey), { head: { ...head }, at: Date.now() });
  }

  recentHead(physicalKey) {
    const hash = this._hash(physicalKey);
    const entry = this.recentHeads.get(hash);
    if (!entry) return null;
    if (Date.now() - entry.at > this.recentHeadMs) { this.recentHeads.delete(hash); return null; }
    return { ...entry.head };
  }

  /** Forget a physical key: called around every write or delete of it. */
  async invalidate(physicalKey) {
    const hash = this._hash(physicalKey);
    this.recentHeads.delete(hash);
    const next = (this.writeGeneration.get(hash) || 0) + 1;
    this.writeGeneration.delete(hash); // re-insert: the Map stays oldest-first
    this.writeGeneration.set(hash, next);
    this._trimWriteGenerations();
    try { await this._drop(hash); } catch (error) { this._fail('invalidate', error); }
  }

  // Bound the generation map without resetting a counter a fill is still
  // comparing against: drop the oldest entries, skipping in-flight keys.
  _trimWriteGenerations(limit = 100000) {
    if (this.writeGeneration.size <= limit) return;
    for (const hash of this.writeGeneration.keys()) {
      if (this.writeGeneration.size <= limit / 2) break;
      if (!this.inflight.has(hash)) this.writeGeneration.delete(hash);
    }
  }

  _forget(hash) {
    const entry = this.entries.get(hash);
    if (entry) { this.totalBytes -= entry.size; this.entries.delete(hash); }
  }

  async _drop(hash) {
    const { data, meta } = this._paths(hash);
    this._forget(hash);
    // Metadata first: without it the data file is never served.
    await fsp.rm(meta, { force: true });
    await fsp.rm(data, { force: true });
  }

  /** Least recently used first, down to 90% of the cap. */
  async _evictIfNeeded(keep) {
    if (this.totalBytes <= this.maxBytes) return;
    const target = this.maxBytes * 0.9;
    const order = [...this.entries].filter(([h]) => h !== keep).sort((a, b) => a[1].lastUsed - b[1].lastUsed);
    for (const [hash] of order) {
      if (this.totalBytes <= target) break;
      try { await this._drop(hash); this.stats.evictions += 1; } catch (error) { this._fail('evict', error); }
    }
  }
}

module.exports = RenditionDiskCache;
