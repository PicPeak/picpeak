const fs = require('fs');
const fsp = fs.promises;
const os = require('os');
const path = require('path');
const { Readable } = require('stream');

jest.mock('../../../utils/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

const S3StorageBackend = require('../S3StorageBackend');
const RenditionDiskCache = require('../renditionDiskCache');

/**
 * An in-memory bucket standing in for S3StorageAdapter: counts every remote
 * call, so the tests can say how many round trips a request costs.
 */
function fakeBucket() {
  const objects = new Map();
  const calls = { head: 0, get: 0, put: 0, delete: 0, copy: 0, exists: 0 };
  let version = 0;
  let getDelay = null;
  const put = (key, buf) => objects.set(key, { buf, etag: `"v${++version}"`, mtime: new Date(1700000000000 + version) });
  const adapter = {
    bucket: 'test',
    s3Client: {
      async send(command) {
        calls.head += 1;
        const obj = objects.get(command.input.Key);
        if (!obj) throw Object.assign(new Error('NotFound'), { name: 'NotFound', $metadata: { httpStatusCode: 404 } });
        return { ContentLength: obj.buf.length, LastModified: obj.mtime, ContentType: 'image/jpeg', ETag: obj.etag };
      },
    },
    async downloadStream(key, options = {}) {
      calls.get += 1;
      if (getDelay) await getDelay();
      const obj = objects.get(key);
      if (!obj) throw Object.assign(new Error('NoSuchKey'), { name: 'NoSuchKey' });
      if (options.ifMatch && options.ifMatch !== obj.etag) throw Object.assign(new Error('PreconditionFailed'), { name: 'PreconditionFailed' });
      let buf = obj.buf;
      if (options.range) {
        const [, s, e] = /bytes=(\d+)-(\d+)/.exec(options.range);
        buf = buf.subarray(Number(s), Number(e) + 1);
      }
      return Readable.from([buf]);
    },
    async download(key, localPath) {
      calls.get += 1;
      await fsp.writeFile(localPath, objects.get(key).buf);
    },
    async uploadStream(stream, key) {
      calls.put += 1;
      const chunks = [];
      for await (const c of stream) chunks.push(c);
      put(key, Buffer.concat(chunks));
    },
    async upload(localPath, key) { calls.put += 1; put(key, await fsp.readFile(localPath)); },
    async delete(key) { calls.delete += 1; objects.delete(key); },
    async copy(src, dst) { calls.copy += 1; put(dst, objects.get(src).buf); },
    async exists(key) { calls.exists += 1; return objects.has(key); },
  };
  return { adapter, objects, calls, put, setGetDelay: (fn) => { getDelay = fn; } };
}

async function readAll(stream) {
  const chunks = [];
  for await (const c of stream) chunks.push(c);
  return Buffer.concat(chunks);
}

const THUMB = 'thumbnails/thumb_w300_IMG_0001.jpg';
const ORIGINAL = 'events/active/wedding/IMG_0001.jpg';

describe('RenditionDiskCache with S3StorageBackend', () => {
  let dir;
  let bucket;

  async function makeBackend(cacheOptions = {}) {
    const backend = new S3StorageBackend({
      bucket: 'test', region: 'auto', accessKeyId: 'x', secretAccessKey: 'y',
      cache: cacheOptions === null ? undefined : new RenditionDiskCache({ dir, ...cacheOptions }),
    });
    backend.adapter = bucket.adapter;
    backend.indexLoaded = true; // what init() does after reading the generation index
    if (backend.cache) await backend.cache.init();
    return backend;
  }

  beforeEach(async () => {
    dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'rendition-cache-'));
    bucket = fakeBucket();
    bucket.put(THUMB, Buffer.from('thumbnail-bytes-v1'));
    bucket.put(ORIGINAL, Buffer.from('original-bytes'));
  });

  afterEach(async () => {
    await fsp.rm(dir, { recursive: true, force: true });
  });

  it('is off unless STORAGE_S3_CACHE_DIR is set', async () => {
    expect(RenditionDiskCache.fromEnv({})).toBeNull();
    const backend = await makeBackend(null);
    await backend.stat(THUMB);
    await backend.stat(THUMB);
    await readAll(await backend.get(THUMB));
    expect(bucket.calls).toMatchObject({ head: 2, get: 1 });
  });

  it('reads the STORAGE_S3_CACHE_* settings', () => {
    const cache = RenditionDiskCache.fromEnv({
      STORAGE_S3_CACHE_DIR: dir, STORAGE_S3_CACHE_MAX_MB: '8192',
      STORAGE_S3_CACHE_TTL_HOURS: '24', STORAGE_S3_CACHE_PREFIXES: 'thumbnails/, previews/',
    });
    expect(cache.maxBytes).toBe(8192 * 1024 ** 2);
    expect(cache.ttlMs).toBe(24 * 3600 * 1000);
    expect(cache.prefixes).toEqual(['thumbnails/', 'previews/']);
  });

  it('defaults to a 24 hour TTL and treats every prefix as a directory', () => {
    const cache = RenditionDiskCache.fromEnv({ STORAGE_S3_CACHE_DIR: dir, STORAGE_S3_CACHE_PREFIXES: 'thumbnails,/previews/' });
    expect(cache.ttlMs).toBe(24 * 3600 * 1000);
    expect(cache.prefixes).toEqual(['thumbnails/', 'previews/']);
    expect(cache.covers('thumbnails/thumb_a.jpg')).toBe(true);
    expect(cache.covers('thumbnailsX/thumb_a.jpg')).toBe(false);
  });

  it('serves a thumbnail\'s second and later requests from disk: no round trips', async () => {
    const backend = await makeBackend();
    // First request, as the thumbnail route makes it: stat (isThumbnailValid), stat, get.
    expect((await backend.stat(THUMB)).size).toBe(18);
    await backend.stat(THUMB);
    expect((await readAll(await backend.get(THUMB))).toString()).toBe('thumbnail-bytes-v1');
    expect(bucket.calls).toMatchObject({ head: 1, get: 1 });

    for (let i = 0; i < 5; i += 1) {
      const stat = await backend.stat(THUMB);
      expect(stat).toMatchObject({ size: 18, contentType: 'image/jpeg', etag: '"v1"' });
      expect(stat.mtime).toBeInstanceOf(Date);
      await backend.stat(THUMB);
      expect((await readAll(await backend.get(THUMB))).toString()).toBe('thumbnail-bytes-v1');
    }
    expect(bucket.calls).toMatchObject({ head: 1, get: 1 });
    expect(backend.cache.stats.hits).toBeGreaterThanOrEqual(15);
  });

  it('a stat never downloads: bulk jobs that stat every rendition fill nothing', async () => {
    const backend = await makeBackend();
    for (let n = 0; n < 50; n += 1) bucket.put(`thumbnails/bulk_${n}.jpg`, Buffer.from(`b${n}`));
    for (let n = 0; n < 50; n += 1) expect((await backend.stat(`thumbnails/bulk_${n}.jpg`)).size).toBeGreaterThan(0);
    expect(bucket.calls.get).toBe(0);
    expect(backend.cache.entries.size).toBe(0);
  });

  it('never caches originals or anything outside the prefixes', async () => {
    const backend = await makeBackend();
    await backend.stat(ORIGINAL);
    await readAll(await backend.get(ORIGINAL));
    await readAll(await backend.get(ORIGINAL));
    expect(bucket.calls).toMatchObject({ head: 1, get: 2 });
    expect(backend.cache.entries.size).toBe(0);
  });

  it('a put through this process replaces the cached copy', async () => {
    const backend = await makeBackend();
    await readAll(await backend.get(THUMB));
    await backend.put(THUMB, Buffer.from('thumbnail-bytes-v2'));
    expect((await readAll(await backend.get(THUMB))).toString()).toBe('thumbnail-bytes-v2');
    expect((await backend.stat(THUMB)).size).toBe(18);
    expect((await backend.stat(THUMB)).etag).toBe(bucket.objects.get(THUMB).etag);
  });

  it('putFromFile, copy onto and delete drop the cached copy', async () => {
    const backend = await makeBackend();
    await readAll(await backend.get(THUMB));
    const file = path.join(dir, 'upload.jpg');
    await fsp.writeFile(file, 'from-file');
    await backend.putFromFile(THUMB, file);
    expect((await readAll(await backend.get(THUMB))).toString()).toBe('from-file');

    bucket.put('thumbnails/thumb_other.jpg', Buffer.from('other'));
    await backend.copy('thumbnails/thumb_other.jpg', THUMB);
    expect((await readAll(await backend.get(THUMB))).toString()).toBe('other');

    await backend.delete(THUMB);
    expect(await backend.stat(THUMB)).toBeNull();
    expect(await backend.exists(THUMB)).toBe(false);
  });

  it('another process sharing the directory sees a write as a miss', async () => {
    const server = await makeBackend();
    const script = await makeBackend(); // e.g. `docker exec … regenerate-thumbnails.js`
    await readAll(await server.get(THUMB));
    await script.put(THUMB, Buffer.from('rebuilt-by-script'));
    expect((await readAll(await server.get(THUMB))).toString()).toBe('rebuilt-by-script');
  });

  it('discards a download that a write overtook', async () => {
    const backend = await makeBackend();
    let release;
    const gate = new Promise((r) => { release = r; });
    bucket.setGetDelay(() => gate);
    const slow = backend.get(THUMB).then(readAll); // starts a fill, stalls in the GET
    await new Promise((r) => setImmediate(r));
    bucket.setGetDelay(null);
    await backend.put(THUMB, Buffer.from('newer-version-bytes'));
    release();
    await slow;
    expect(backend.cache.entries.size).toBe(0);
    expect((await readAll(await backend.get(THUMB))).toString()).toBe('newer-version-bytes');
  });

  it('concurrent first requests share one download', async () => {
    const backend = await makeBackend();
    const results = await Promise.all(Array.from({ length: 10 }, () => backend.get(THUMB).then(readAll)));
    expect(results.every((b) => b.toString() === 'thumbnail-bytes-v1')).toBe(true);
    expect(bucket.calls).toMatchObject({ head: 1, get: 1 });
  });

  it('keeps under the size cap, least recently used out first', async () => {
    const backend = await makeBackend({ maxBytes: 100 });
    for (const n of [1, 2, 3, 4]) bucket.put(`thumbnails/t${n}.jpg`, Buffer.alloc(24, n));
    await readAll(await backend.get('thumbnails/t1.jpg'));
    await readAll(await backend.get('thumbnails/t2.jpg'));
    await readAll(await backend.get('thumbnails/t3.jpg'));
    await new Promise((r) => setTimeout(r, 5));
    await readAll(await backend.get('thumbnails/t1.jpg')); // t1 used again: t2 is now oldest
    await readAll(await backend.get('thumbnails/t4.jpg')); // 96 bytes: still fits
    bucket.put('thumbnails/t5.jpg', Buffer.alloc(24, 5));
    await readAll(await backend.get('thumbnails/t5.jpg')); // 120 > 100: evict to <= 90
    expect(backend.cache.totalBytes).toBeLessThanOrEqual(90);
    const before = bucket.calls.get;
    await readAll(await backend.get('thumbnails/t1.jpg'));
    expect(bucket.calls.get).toBe(before); // recently used: still cached
    await readAll(await backend.get('thumbnails/t2.jpg'));
    expect(bucket.calls.get).toBe(before + 1); // oldest: evicted
  });

  it('does not cache objects too large for it', async () => {
    const backend = await makeBackend({ maxObjectBytes: 10 });
    expect((await backend.stat(THUMB)).size).toBe(18);
    await readAll(await backend.get(THUMB));
    await readAll(await backend.get(THUMB));
    expect(backend.cache.entries.size).toBe(0);
    expect(bucket.calls.get).toBe(2);
  });

  it('fetches an entry again once it is older than the TTL', async () => {
    const backend = await makeBackend({ ttlMs: 1000 });
    await readAll(await backend.get(THUMB));
    const realNow = Date.now;
    try {
      Date.now = () => realNow() + 2000;
      await readAll(await backend.get(THUMB));
    } finally {
      Date.now = realNow;
    }
    expect(bucket.calls.get).toBe(2);
  });

  it('serves ranges and getToFile from the cached copy', async () => {
    const backend = await makeBackend();
    await backend.stat(THUMB);
    expect((await readAll(await backend.getRange(THUMB, 0, 8))).toString()).toBe('thumbnail');
    const out = path.join(dir, 'out', 'copy.jpg');
    await backend.getToFile(THUMB, out);
    expect(await fsp.readFile(out, 'utf8')).toBe('thumbnail-bytes-v1');
    expect(bucket.calls.get).toBe(1);
  });

  it('answers conditional and versioned reads from the bucket', async () => {
    const backend = await makeBackend();
    await readAll(await backend.get(THUMB));
    await readAll(await backend.get(THUMB, { ifMatch: '"v1"' }));
    expect(bucket.calls.get).toBe(2);
  });

  it('a later run counts what an earlier one left, and ignores half-written files', async () => {
    const first = await makeBackend();
    await readAll(await first.get(THUMB));
    const [sub] = (await fsp.readdir(dir)).filter((n) => /^[0-9a-f]{2}$/.test(n));
    await fsp.writeFile(path.join(dir, sub, 'leftover.bin.tmp-1-abc'), 'partial');

    const second = await makeBackend();
    expect(second.cache.entries.size).toBe(1);
    expect(second.cache.totalBytes).toBe(18);
    expect((await fsp.readdir(path.join(dir, sub))).some((n) => n.includes('.tmp-'))).toBe(false);
    expect((await readAll(await second.get(THUMB))).toString()).toBe('thumbnail-bytes-v1');
    expect(bucket.calls.get).toBe(1);
  });

  it('treats a data file without metadata, or with a wrong size, as a miss', async () => {
    const backend = await makeBackend();
    await readAll(await backend.get(THUMB));
    const hash = backend.cache._hash(THUMB);
    const { data, meta } = backend.cache._paths(hash);
    await fsp.writeFile(data, 'truncated');
    expect((await readAll(await backend.get(THUMB))).toString()).toBe('thumbnail-bytes-v1');
    await fsp.rm(meta);
    expect((await readAll(await backend.get(THUMB))).toString()).toBe('thumbnail-bytes-v1');
    expect(bucket.calls.get).toBe(3);
  });

  it('switches itself off at startup when its directory cannot be used', async () => {
    const generationIndex = require('../generationIndex');
    jest.spyOn(generationIndex, 'readRows').mockResolvedValue([]);
    const blocker = path.join(dir, 'file');
    await fsp.writeFile(blocker, 'x');
    const backend = new S3StorageBackend({ bucket: 'test', region: 'auto', accessKeyId: 'x', secretAccessKey: 'y',
      cache: new RenditionDiskCache({ dir: path.join(blocker, 'cache') }), indexDatabase: {} });
    backend.adapter = { ...bucket.adapter, testConnection: async () => {} };
    await backend.init();
    expect(backend.cache).toBeNull();
    expect((await readAll(await backend.get(THUMB))).toString()).toBe('thumbnail-bytes-v1');
    expect((await backend.stat(THUMB)).size).toBe(18);
    generationIndex.readRows.mockRestore();
  });

  it('a failing cache never fails the request', async () => {
    const backend = await makeBackend();
    jest.spyOn(fsp, 'writeFile').mockRejectedValueOnce(Object.assign(new Error('ENOSPC: no space left'), { code: 'ENOSPC' }));
    expect((await readAll(await backend.get(THUMB))).toString()).toBe('thumbnail-bytes-v1');
    expect(backend.cache.stats.errors).toBe(1);
    fsp.writeFile.mockRestore();
  });

  it('falls back to the bucket when the cached file vanishes between lookup and read', async () => {
    const backend = await makeBackend();
    await readAll(await backend.get(THUMB)); // fill
    const original = backend._cached.bind(backend);
    // Eviction or a write deleting the file right after the lookup found it.
    jest.spyOn(backend, '_cached').mockImplementation(async (relPath) => {
      const hit = await original(relPath);
      if (hit?.file) await fsp.rm(hit.file, { force: true });
      return hit;
    });
    const before = bucket.calls.get;
    expect((await readAll(await backend.get(THUMB))).toString()).toBe('thumbnail-bytes-v1');
    expect((await readAll(await backend.getRange(THUMB, 0, 8))).toString()).toBe('thumbnail');
    const local = path.join(dir, 'out', 'copy.jpg');
    await backend.getToFile(THUMB, local);
    expect((await fsp.readFile(local)).toString()).toBe('thumbnail-bytes-v1');
    expect(bucket.calls.get).toBeGreaterThan(before);
    expect(backend.cache.stats.errors).toBeGreaterThan(0);
  });

  it('a stream handed out keeps reading after the file is deleted', async () => {
    const backend = await makeBackend();
    await readAll(await backend.get(THUMB));
    const stream = await backend.get(THUMB);
    const hit = await backend.cache.lookup(backend._key(THUMB));
    await fsp.rm(hit.file);
    expect((await readAll(stream)).toString()).toBe('thumbnail-bytes-v1');
  });

  it('warns about cache errors at most once an hour, not only once', async () => {
    const logger = require('../../../utils/logger');
    const cache = new RenditionDiskCache({ dir });
    logger.warn.mockClear();
    cache._fail('fill', new Error('ENOSPC'));
    cache._fail('fill', new Error('ENOSPC'));
    expect(logger.warn).toHaveBeenCalledTimes(1);
    cache.lastWarnAt -= cache.warnEveryMs; // an hour later
    cache._fail('fill', new Error('ENOSPC'));
    expect(logger.warn).toHaveBeenCalledTimes(2);
    expect(cache.stats.errors).toBe(3);
  });

  it('trims old write generations without touching keys still being filled', async () => {
    const cache = new RenditionDiskCache({ dir });
    await cache.init();
    for (let i = 0; i < 6; i += 1) await cache.invalidate(`thumbnails/${i}.jpg`);
    const busy = cache._hash('thumbnails/0.jpg');
    cache.inflight.set(busy, Promise.resolve());
    cache._trimWriteGenerations(4);
    expect(cache.writeGeneration.size).toBeLessThanOrEqual(3);
    expect(cache.writeGeneration.get(busy)).toBe(1);
  });

  it('keys entries by the physical key, so a restore that remaps a key is a miss', async () => {
    const backend = await makeBackend();
    await readAll(await backend.get(THUMB));
    bucket.put('.picpeak-generations/a1/remapped', Buffer.from('restored-bytes'));
    backend.mapping = new Map([[THUMB, '.picpeak-generations/a1/remapped']]);
    expect((await readAll(await backend.get(THUMB))).toString()).toBe('restored-bytes');
  });
});
