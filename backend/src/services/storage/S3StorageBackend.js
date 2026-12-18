const path = require('path');
const fs = require('fs');
const fsp = fs.promises;
const crypto = require('crypto');
const { HeadObjectCommand } = require('@aws-sdk/client-s3');

const S3StorageAdapter = require('./s3Storage');
const logger = require('../../utils/logger');
const generationIndex = require('./generationIndex');
const RenditionDiskCache = require('./renditionDiskCache');

/**
 * StorageBackend wrapper around the existing S3StorageAdapter.
 *
 * S3StorageAdapter was originally written for the backup service and exposes
 * upload/download/uploadStream/etc. This thin layer maps that surface onto the
 * canonical put/get/exists/delete/list/rename/copy/signedUrl interface used by
 * the rest of the codebase, and applies an optional `prefix` so a single bucket
 * can host multiple deployments without collisions.
 *
 * Atomicity: S3 has no rename. `rename()` is implemented as `copy()` + `delete()`.
 * If the process crashes between the two, the source object remains.
 */
class S3StorageBackend {
  constructor(config) {
    if (!config || !config.bucket) {
      throw new Error('S3StorageBackend requires a bucket name');
    }
    this.adapter = new S3StorageAdapter(config);
    this.prefix = (config.prefix || '').replace(/^\/+|\/+$/g, '');
    if (this.prefix) generationIndex.logicalKey(this.prefix);
    this.namespace = crypto.createHash('sha256').update(JSON.stringify(S3StorageBackend.storeIdentity(config, this.prefix))).digest('hex');
    this.readOnly = false;
    this.indexDatabase = config.indexDatabase; // Explicit isolated test DBs.
    this.mapping = new Map();
    this.revision = null;
    this.indexLoaded = false;
    // Optional local-disk cache of derived renditions (thumbnails, previews,
    // heroes): STORAGE_S3_CACHE_DIR. Off unless configured.
    this.cache = config.cache instanceof RenditionDiskCache ? config.cache : null;
  }

  kind() {
    return 's3';
  }

  // What identifies the object store, not how its endpoint happens to be
  // spelled: scheme, letter case, a default port, a trailing slash or dot and
  // AWS's own endpoint (the SDK default) all name the same store.
  static storeIdentity(config, prefix) {
    let endpoint = null;
    if (config.endpoint) {
      const url = new URL(config.endpoint.includes('://') ? config.endpoint : `https://${config.endpoint}`);
      const host = url.hostname.toLowerCase().replace(/\.$/, '');
      if (!/^s3([.-][a-z0-9-]+)?\.amazonaws\.com$/.test(host)) {
        endpoint = `${host}${url.port ? `:${url.port}` : ''}${url.pathname.replace(/\/+$/, '')}`;
      }
    }
    return [endpoint, String(config.region || 'us-east-1').trim().toLowerCase(), config.bucket, prefix];
  }

  // Keys are normalised exactly as before the generation index existed
  // (backslashes become slashes, a leading "./" or "/" is dropped) and only
  // then checked, so callers that always passed such keys keep working.
  _logical(relPath) {
    if (!relPath || typeof relPath !== 'string') {
      throw new Error(`S3StorageBackend: invalid relative path: ${relPath}`);
    }
    const normalized = relPath.replace(/\\/g, '/').replace(/^\.?\/+/, '');
    if (normalized.startsWith('..') || normalized.includes('/../')) {
      throw new Error(`S3StorageBackend: path traversal rejected: ${relPath}`);
    }
    if (normalized === generationIndex.INTERNAL_ROOT || normalized.startsWith(`${generationIndex.INTERNAL_ROOT}/`)) {
      throw new Error('Reserved S3 generation namespace');
    }
    return normalized;
  }

  _key(relPath) {
    this._assertIndexLoaded();
    const logical = this._logical(relPath);
    return this._physicalKey(this.mapping.get(logical) || logical);
  }

  _assertWritable() {
    if (!this.readOnly) return;
    throw Object.assign(new Error('S3 storage is read-only: its restore generation index was written for a different endpoint, region, bucket or prefix. '
      + 'Set the previous STORAGE_S3_* values again, or see docs/PORTABLE_RESTORE.md'), { code: 'STORAGE_INDEX_MISMATCH', statusCode: 503 });
  }

  _physicalKey(key) { return this.prefix ? `${this.prefix}/${key}` : key; }

  _assertIndexLoaded() {
    if (!this.indexLoaded) throw new Error('S3 generation index has not been initialized');
  }

  async init() {
    this.indexLoaded = false;
    const database = this.indexDatabase || require('../../database/db').db;
    const rows = await generationIndex.readRows(database);
    let loaded;
    this.readOnly = false;
    if (rows.length && rows[0].namespace !== this.namespace) {
      // The index of an earlier restore names another store. Whether the
      // configuration was re-spelled or really moved, refusing to start would
      // take the whole application down: keep reading through the index, and
      // refuse writes that could diverge from it, until the operator decides.
      loaded = generationIndex.validateRows(rows, undefined, this.prefix);
      this.readOnly = true;
      logger.error('[storage] The S3 restore generation index belongs to a different endpoint, region, bucket or prefix than the configured one. '
        + 'Storage continues READ-ONLY. Set the previous STORAGE_S3_* values again, or see docs/PORTABLE_RESTORE.md.');
    } else loaded = generationIndex.validateRows(rows, this.namespace, this.prefix);
    await this.adapter.testConnection();
    this.mapping = loaded.mapping;
    this.revision = loaded.revision;
    this.indexLoaded = true;
    logger.info(`[storage] S3StorageBackend initialized bucket=${this.adapter.bucket} prefix=${this.prefix || '(none)'}`);
    if (this.cache) {
      try {
        await this.cache.init();
      } catch (error) {
        logger.warn(`[storage-cache] disabled, could not prepare ${this.cache.dir}: ${error.message}`);
        this.cache = null;
      }
    }
  }

  // The physical key when relPath is a cached rendition, else null.
  _cacheKey(relPath) {
    if (!this.cache) return null;
    return this.cache.covers(this._logical(relPath)) ? this._key(relPath) : null;
  }

  async _cacheInvalidate(relPath) {
    const key = this._cacheKey(relPath);
    if (key) await this.cache.invalidate(key);
  }

  // A cached entry for relPath, filling it from the bucket on a miss. Null
  // when relPath is not cached, absent, too large, or the cache failed.
  async _cached(relPath) {
    const key = this._cacheKey(relPath);
    if (!key) return null;
    const hit = await this.cache.lookup(key);
    if (hit) { this.cache.stats.hits += 1; return hit; }
    this.cache.stats.misses += 1;
    return this.cache.fill(key, async () => this.cache.recentHead(key) || this._statRemote(relPath),
      etag => this.adapter.downloadStream(key, etag ? { ifMatch: etag } : {}));
  }

  async put(relPath, body, options = {}) {
    this._assertWritable();
    await this._cacheInvalidate(relPath);
    try {
      await this._put(relPath, body, options);
    } finally {
      await this._cacheInvalidate(relPath);
    }
  }

  async _put(relPath, body, options) {
    const key = this._key(relPath);
    let stream = null;
    if (Buffer.isBuffer(body)) {
      const { Readable } = require('stream');
      stream = Readable.from(body);
    } else if (body && typeof body.pipe === 'function') {
      stream = body;
    }
    if (stream) {
      await this.adapter.uploadStream(stream, key, {
        contentType: options.contentType,
        contentDisposition: options.contentDisposition,
        cacheControl: options.cacheControl,
        metadata: options.metadata,
        ...(options.signal ? { signal: options.signal } : {}),
      });
      return;
    }
    throw new Error('S3StorageBackend.put: body must be a Buffer or Readable stream');
  }

  async putFromFile(relPath, localPath, options = {}) {
    this._assertWritable();
    await this._cacheInvalidate(relPath);
    try {
      await this.adapter.upload(localPath, this._key(relPath), {
        contentType: options.contentType,
        contentDisposition: options.contentDisposition,
        cacheControl: options.cacheControl,
        metadata: options.metadata,
      });
    } finally {
      await this._cacheInvalidate(relPath);
    }
  }

  // A read stream over the cached copy of relPath, or null to go to the
  // bucket. The file is opened before the stream is handed out: eviction or a
  // write can delete it between the lookup and the read, and an fs stream
  // opens lazily, so that would otherwise surface as an error mid-response.
  // Once open, a deletion no longer matters (the inode lives until closed).
  async _cachedStream(relPath, range) {
    const cached = await this._cached(relPath);
    if (!cached?.file) return null;
    if (range && range.end >= cached.stat.size) return null;
    let handle;
    try {
      handle = await fsp.open(cached.file, 'r');
    } catch (error) {
      this.cache._fail('open', error);
      return null;
    }
    return handle.createReadStream(range ? { start: range.start, end: range.end } : {});
  }

  async get(relPath, options = {}) {
    // A conditional or versioned read asks the bucket about one exact
    // version: answer it from the bucket.
    if (!options.ifMatch && !options.versionId) {
      const stream = await this._cachedStream(relPath);
      if (stream) return stream;
    }
    return this.adapter.downloadStream(this._key(relPath), { ifMatch: options.ifMatch, versionId: options.versionId,
      ...(options.signal ? { signal: options.signal } : {}) });
  }

  async getRange(relPath, start, end) {
    const stream = await this._cachedStream(relPath, { start, end });
    if (stream) return stream;
    return this.adapter.downloadStream(this._key(relPath), { range: `bytes=${start}-${end}` });
  }

  async getToFile(relPath, localPath) {
    await fsp.mkdir(path.dirname(localPath), { recursive: true });
    const cached = await this._cached(relPath);
    if (cached?.file) {
      try {
        await fsp.copyFile(cached.file, localPath);
        return;
      } catch (error) {
        // Evicted or replaced since the lookup: fetch it from the bucket.
        this.cache._fail('copy', error);
      }
    }
    await this.adapter.download(this._key(relPath), localPath);
  }

  async exists(relPath) {
    const key = this._cacheKey(relPath);
    if (key && await this.cache.lookup(key)) return true;
    return this.adapter.exists(this._key(relPath));
  }

  async stat(relPath) {
    // A stat never downloads: bulk jobs stat every rendition and must not
    // pull them all into the cache. A miss asks the bucket once and keeps the
    // answer for a few seconds, so the route's second stat and the read's
    // fill that follow in the same request cost no further HEAD.
    const key = this._cacheKey(relPath);
    if (!key) return this._statRemote(relPath);
    const hit = await this.cache.lookup(key);
    if (hit) { this.cache.stats.hits += 1; return { ...hit.stat }; }
    const recent = this.cache.recentHead(key);
    if (recent) return recent;
    const head = await this._statRemote(relPath);
    this.cache.rememberHead(key, head);
    return head;
  }

  async _statRemote(relPath) {
    try {
      const head = await this.adapter.s3Client.send(
        new HeadObjectCommand({ Bucket: this.adapter.bucket, Key: this._key(relPath) })
      );
      return {
        size: head.ContentLength,
        mtime: head.LastModified,
        contentType: head.ContentType,
        contentDisposition: head.ContentDisposition,
        cacheControl: head.CacheControl,
        metadata: head.Metadata,
        etag: head.ETag,
        versionId: head.VersionId,
      };
    } catch (err) {
      if (err.name === 'NotFound' || err.$metadata?.httpStatusCode === 404) return null;
      throw err;
    }
  }

  async delete(relPath) {
    this._assertWritable();
    await this._cacheInvalidate(relPath);
    try {
      await this.adapter.delete(this._key(relPath));
    } catch (err) {
      if (err.name === 'NoSuchKey' || err.$metadata?.httpStatusCode === 404) return;
      throw err;
    } finally {
      await this._cacheInvalidate(relPath);
    }
  }

  async list(prefix) {
    this._assertIndexLoaded();
    const rootList = !prefix || prefix === '.';
    // A prefix names a directory, as on the local backend: listing
    // 'events/active/x' returns keys under 'events/active/x/' only, never
    // those of a sibling such as 'events/active/x-1/'.
    const logicalDir = rootList ? '' : this._logical(prefix);
    const logicalPrefix = !logicalDir || logicalDir.endsWith('/') ? logicalDir : `${logicalDir}/`;
    const fullPrefix = rootList ? (this.prefix ? `${this.prefix}/` : '') : this._physicalKey(logicalPrefix);
    const entries = await this._listPhysical(fullPrefix);
    const selected = key => rootList || key.startsWith(logicalPrefix);
    const internal = key => key === generationIndex.INTERNAL_ROOT || key.startsWith(`${generationIndex.INTERNAL_ROOT}/`);
    const visible = entries.filter(entry => !internal(entry.key) && !this.mapping.has(entry.key) && selected(entry.key));
    if (!this.mapping.size) return visible;
    const wanted = [...this.mapping].filter(([logical]) => selected(logical));
    if (!wanted.length) return visible;
    const reverse = new Map(wanted.map(([logical, physical]) => [physical, logical]));
    // Only the restored objects under this prefix are looked up, never the
    // whole generation store on every call: a root listing already has them,
    // a handful is one HEAD each, more is one listing per generation.
    let staged = [];
    if (rootList) staged = entries.filter(entry => internal(entry.key));
    else if (wanted.length <= 32) {
      for (const [logical] of wanted) {
        const stat = await this.stat(logical);
        if (stat) visible.push({ key: logical, size: stat.size, mtime: stat.mtime });
      }
    } else {
      const generations = new Set(wanted.map(([, physical]) => physical.split('/').slice(0, 2).join('/')));
      for (const generation of generations) staged.push(...await this._listPhysical(this._physicalKey(`${generation}/`)));
    }
    for (const entry of staged) {
      const logical = reverse.get(entry.key);
      if (logical) visible.push({ ...entry, key: logical });
    }
    return visible;
  }

  async _listPhysical(fullPrefix) {
    const entries = [];
    const tokens = new Set();
    let continuationToken;
    do {
      const result = await this.adapter.list(fullPrefix, { continuationToken });
      for (const obj of result.Contents || []) {
        if (this.prefix && !obj.Key.startsWith(`${this.prefix}/`)) continue;
        const stripped = this.prefix && obj.Key.startsWith(`${this.prefix}/`)
          ? obj.Key.slice(this.prefix.length + 1)
          : obj.Key;
        entries.push({ key: stripped, size: obj.Size, mtime: obj.LastModified });
      }
      continuationToken = result.NextContinuationToken;
      if (result.IsTruncated && !continuationToken) throw new Error('S3 object listing was truncated without a continuation token');
      if (continuationToken) {
        if (typeof continuationToken !== 'string' || tokens.has(continuationToken)) throw new Error('S3 object listing has an invalid/repeated continuation token');
        tokens.add(continuationToken);
      }
    } while (continuationToken);
    return entries;
  }

  /**
   * Stage an EXACT restore plan. Each write has its own opaque physical key,
   * so even a failed request that finishes remotely later cannot replace old
   * bytes or a successful retry. Only publish(trx) exposes completed keys.
   * Cache activation is deliberately absent: all replicas must restart after
   * the enclosing restore transaction commits, before resuming any work.
   */
  createRestoreGeneration(attemptId, expectedKeys) {
    this._assertIndexLoaded();
    this._assertWritable();
    if (!generationIndex.ATTEMPT.test(attemptId) || !Array.isArray(expectedKeys)
        || expectedKeys.length > generationIndex.maxEntries()) throw new Error('Invalid S3 restore generation plan');
    const expected = new Set();
    let planBytes = 64;
    for (const key of expectedKeys) {
      generationIndex.logicalKey(key, { prefix: this.prefix });
      planBytes += Buffer.byteLength(JSON.stringify(key)) + 256;
      if (planBytes > generationIndex.MAX_ENCODED_BYTES) throw new Error('S3 restore plan exceeds its byte limit');
      expected.add(key);
    }
    if (expected.size !== expectedKeys.length) throw new Error('Duplicate S3 restore generation key');
    const baseMapping = new Map(this.mapping);
    const baseRevision = this.revision;
    const publishRevision = crypto.randomUUID();
    const thisNamespace = this.namespace;
    const thisPrefix = this.prefix;
    const completed = new Map();
    const verified = new Map();
    const writes = [];
    const pendingKeys = new Set();
    let verifiedBytes = 0;
    let pending = 0;
    let publishing = false;
    const staged = Object.create(this);
    // Staged writes go to fresh physical keys nobody reads yet; keep them out
    // of the cache so an aborted restore leaves nothing behind in it.
    staged.cache = null;
    staged.mapping = new Map(baseMapping);
    staged._key = key => {
      if (expected.has(key) && !completed.has(key)) throw new Error('S3 restore object is not staged');
      return S3StorageBackend.prototype._key.call(staged, key);
    };
    const write = async (key, operation) => {
      generationIndex.logicalKey(key, { prefix: this.prefix });
      if (publishing || !expected.has(key)) throw new Error('S3 restore write is outside the frozen plan');
      if (pendingKeys.has(key)) throw new Error('Concurrent S3 stage writes to one logical key are forbidden');
      if (writes.length >= generationIndex.maxEntries() * 2) throw new Error('S3 restore generation exceeds its write limit');
      const physical = `${generationIndex.INTERNAL_ROOT}/${attemptId}/${crypto.randomUUID()}`;
      if (Buffer.byteLength(this._physicalKey(physical)) > 1024) throw new Error('S3 staging key exceeds 1024 bytes');
      pending += 1;
      pendingKeys.add(key);
      const record = { logical: key, physical, status: 'in-flight' };
      writes.push(record);
      try {
        await operation(this._physicalKey(physical));
        completed.set(key, physical);
        if (verified.has(key)) verifiedBytes -= Buffer.byteLength(JSON.stringify(verified.get(key)));
        verified.delete(key);
        staged.mapping.set(key, physical);
        record.status = 'completed';
      } catch (error) {
        record.status = 'uncertain'; // A remote write may still finish later.
        throw error;
      } finally { pending -= 1; pendingKeys.delete(key); }
    };
    staged.put = (key, body, options = {}) => write(key, async physical => {
      if (!Buffer.isBuffer(body) && !(body && typeof body.pipe === 'function')) throw new Error('Invalid S3 staging body');
      const { Readable } = require('stream');
      await this.adapter.uploadStream(Buffer.isBuffer(body) ? Readable.from(body) : body, physical, options);
    });
    staged.putFromFile = (key, file, options = {}) => write(key, physical => this.adapter.upload(file, physical, options));
    for (const method of ['delete', 'copy', 'rename', 'signedUrl', 'createRestoreGeneration', 'init']) {
      staged[method] = async () => { throw new Error('Unsupported operation on S3 restore staging storage'); };
    }
    return {
      id: attemptId,
      storage: staged,
      stagedKeys: () => [...completed.keys()],
      recordVerified(key, evidence) {
        if (publishing || pendingKeys.has(key) || !completed.has(key) || !evidence || !/^[a-f0-9]{64}$/.test(evidence.checksum)
            || !Number.isSafeInteger(evidence.size) || evidence.size < 0) throw new Error('Invalid verified S3 stage evidence');
        // Use the same header/custom-metadata validation as recovery capture.
        const metadata = require('../recoveryFiles').objectOptions(evidence.object_metadata);
        const record = { logical: key, physical: completed.get(key), checksum: evidence.checksum,
          size: evidence.size, object_metadata: metadata };
        const bytes = Buffer.byteLength(JSON.stringify(record));
        const previousBytes = verified.has(key) ? Buffer.byteLength(JSON.stringify(verified.get(key))) : 0;
        if (bytes > 16384 || verifiedBytes - previousBytes + bytes > generationIndex.MAX_ENCODED_BYTES) {
          throw new Error('S3 stage evidence exceeds its metadata limit');
        }
        verifiedBytes = verifiedBytes - previousBytes + bytes;
        verified.set(key, record);
      },
      manifest() {
        const result = { version: 1, id: attemptId, namespace: thisNamespace, baseRevision, revision: publishRevision,
          files: [...verified.values()], writes: writes.map(record => ({ ...record })) };
        const encoded = JSON.stringify(result);
        if (Buffer.byteLength(encoded) > generationIndex.MAX_ENCODED_BYTES) throw new Error('S3 stage manifest exceeds its byte limit');
        return JSON.parse(encoded);
      },
      async publish(trx) {
        if (!trx?.isTransaction) throw new Error('S3 generation publication requires the restore transaction');
        if (publishing || pending || completed.size !== expected.size || verified.size !== expected.size) {
          throw new Error('S3 restore generation is incomplete, unverified or already frozen');
        }
        publishing = true;
        const current = generationIndex.validateRows(await generationIndex.readRows(trx), thisNamespace, thisPrefix);
        if (current.revision !== baseRevision) throw new Error('S3 generation changed while restore was staged');
        const merged = new Map([...baseMapping, ...completed]);
        const rows = generationIndex.encodeRows(thisNamespace, merged, publishRevision);
        generationIndex.validateRows(rows, thisNamespace, thisPrefix);
        if (baseRevision) {
          // CAS also protects a second transaction that read the old revision
          // before this transaction committed (including PostgreSQL replicas).
          const changed = await trx(generationIndex.TABLE).where({ id: 1, namespace: thisNamespace, revision: baseRevision }).update(rows[0]);
          if (changed !== 1) throw new Error('S3 generation changed during publication');
        } else {
          // The singleton PK arbitrates concurrent first publications.
          await trx(generationIndex.TABLE).insert(rows);
        }
        return { revision: rows[0].revision, stagedKeys: completed.size };
      },
    };
  }

  async copy(srcRelPath, dstRelPath) {
    this._assertWritable();
    await this._cacheInvalidate(dstRelPath);
    try {
      await this.adapter.copy(this._key(srcRelPath), this._key(dstRelPath));
    } finally {
      await this._cacheInvalidate(dstRelPath);
    }
  }

  async rename(srcRelPath, dstRelPath) {
    await this.copy(srcRelPath, dstRelPath);
    await this.delete(srcRelPath);
  }

  async signedUrl(relPath, ttlSeconds = 300) {
    return this.adapter.getSignedUrl('getObject', this._key(relPath), { expiresIn: ttlSeconds });
  }

  // S3 has no local path; consumers that need one must use getToFile to a
  // temp location first. Returning null here makes the contract explicit so
  // legacy code using `storage.resolveLocalPath` fails fast instead of
  // silently constructing a bad path.
  resolveLocalPath(_relPath) {
    return null;
  }
}

module.exports = S3StorageBackend;
