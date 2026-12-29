'use strict';

const fs = require('fs');
const fsp = fs.promises;
const os = require('os');
const path = require('path');
const { PassThrough } = require('stream');
const { once } = require('events');
const StreamZip = require('node-stream-zip');
const {
  buildZipFile,
  createZipStream,
  shouldStoreEntry,
  sanitizeZipPath,
  dateMsToDos,
} = require('../../src/utils/bulkZip');

async function readZipEntries(zipPath) {
  const zip = new StreamZip.async({ file: zipPath });
  try {
    const entries = await zip.entries();
    const out = {};
    for (const [name, entry] of Object.entries(entries)) {
      const data = await zip.entryData(name);
      out[name] = { entry, data };
    }
    return out;
  } finally {
    await zip.close();
  }
}

describe('bulkZip pure-JS engine', () => {
  let tmpDir;

  beforeEach(async () => {
    tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'picpeak-bulkzip-'));
  });

  afterEach(async () => {
    await fsp.rm(tmpDir, { recursive: true, force: true });
  });

  test('sanitizeZipPath matches archiver double-pass normalization', () => {
    expect(sanitizeZipPath('photos/img.jpg')).toBe('photos/img.jpg');
    expect(sanitizeZipPath('../../../etc/passwd')).toBe('etc/passwd');
    expect(sanitizeZipPath('C:\\..\\secret\\a.jpg')).toBe('secret/a.jpg');
    expect(sanitizeZipPath('/leading//slashes\\mix.png')).toBe('leading/slashes/mix.png');
    expect(sanitizeZipPath('\\\\?\\C:\\dir\\file.jpg')).toBe('?/C:/dir/file.jpg');
  });

  test('dateMsToDos clamps out-of-range dates and encodes UTC accurately', () => {
    expect(dateMsToDos(-1000)).toBe(0x00210000);
    expect(dateMsToDos(Date.UTC(1975, 0, 1))).toBe(0x00210000);
    expect(dateMsToDos(Date.UTC(2050, 0, 1))).toBe(2141175677);
    const dos = dateMsToDos(Date.UTC(2025, 5, 15, 14, 30, 12));
    const dosDate = (dos >>> 16) & 0xffff;
    const dosTime = dos & 0xffff;
    expect(((dosDate >>> 9) & 0x7f) + 1980).toBe(2025);
    expect((dosDate >>> 5) & 0x0f).toBe(6);
    expect(dosDate & 0x1f).toBe(15);
    expect((dosTime >>> 11) & 0x1f).toBe(14);
    expect((dosTime >>> 5) & 0x3f).toBe(30);
    expect((dosTime & 0x1f) * 2).toBe(12);
  });

  test('shouldStoreEntry classifies precompressed media vs compressible text', () => {
    expect(shouldStoreEntry('album/photo.JPG')).toBe(true);
    expect(shouldStoreEntry('clip.mp4')).toBe(true);
    expect(shouldStoreEntry('shot.heic')).toBe(true);
    expect(shouldStoreEntry('manifest.json')).toBe(false);
    expect(shouldStoreEntry('feedback.csv')).toBe(false);
    expect(shouldStoreEntry('raw/IMG_0001.dng')).toBe(false);
  });

  test('buildZipFile packs files and buffers with smartStore, UTF-8 names, and manifest offsets', async () => {
    const jpgPath = path.join(tmpDir, 'photo.jpg');
    const jsonPath = path.join(tmpDir, 'manifest.json');
    const emptyPath = path.join(tmpDir, 'empty.txt');
    const jpgBytes = Buffer.alloc(128 * 1024, 0xab);
    const jsonBytes = Buffer.from(JSON.stringify({ hello: 'world'.repeat(500) }), 'utf8');
    await fsp.writeFile(jpgPath, jpgBytes);
    await fsp.writeFile(jsonPath, jsonBytes);
    await fsp.writeFile(emptyPath, Buffer.alloc(0));

    const outZip = path.join(tmpDir, 'out.zip');
    const fixedDate = Date.UTC(2024, 2, 10, 8, 20, 4);
    const result = await buildZipFile(outZip, [
      { name: 'café/photo.jpg', path: jpgPath, dateMs: fixedDate, photoId: 101 },
      { name: 'manifest.json', path: jsonPath, dateMs: fixedDate, photoId: 102 },
      { name: 'empty.txt', path: emptyPath, dateMs: fixedDate, photoId: 103 },
      { name: 'notes.txt', data: Buffer.from('hello '.repeat(200), 'utf8'), dateMs: fixedDate, photoId: 104 },
    ], { level: 9 });

    expect(result.entryCount).toBe(4);
    expect(result.skipped).toEqual([]);
    expect(result.entries[0].offset).toBe(0);
    expect(result.entries[1].offset).toBe(result.entries[0].endOffset);
    expect(result.entries[2].offset).toBe(result.entries[1].endOffset);
    expect(result.entries[3].offset).toBe(result.entries[2].endOffset);
    expect(result.entries[3].endOffset).toBe(result.centralDirectoryOffset);

    const parsed = await readZipEntries(outZip);
    expect(parsed['café/photo.jpg'].data.equals(jpgBytes)).toBe(true);
    expect(parsed['café/photo.jpg'].entry.method).toBe(0); // STORE via smartStore
    expect(parsed['manifest.json'].data.equals(jsonBytes)).toBe(true);
    expect(parsed['manifest.json'].entry.method).toBe(8); // DEFLATE
    expect(parsed['empty.txt'].data.length).toBe(0);
    expect(parsed['notes.txt'].data.toString('utf8')).toBe('hello '.repeat(200));
    expect(parsed['notes.txt'].entry.method).toBe(8);
  });

  test('buildZipFile respects skipMissing and forceZip64', async () => {
    const outZip = path.join(tmpDir, 'zip64.zip');
    const result = await buildZipFile(outZip, [
      { name: 'missing.jpg', path: path.join(tmpDir, 'nope.jpg') },
      { name: 'present.txt', data: Buffer.from('zip64-payload', 'utf8') },
    ], { store: true, skipMissing: true, forceZip64: true });

    expect(result.entryCount).toBe(1);
    expect(result.skipped).toHaveLength(1);
    expect(result.skipped[0].name).toBe('missing.jpg');

    const parsed = await readZipEntries(outZip);
    expect(parsed['present.txt'].data.toString('utf8')).toBe('zip64-payload');
  });

  test('createZipStream streams files and buffers into a real Writable with smartStore', async () => {
    const jpgPath = path.join(tmpDir, 'pic.jpg');
    const txtPath = path.join(tmpDir, 'readme.txt');
    const jpgBytes = Buffer.alloc(150 * 1024, 0xcd);
    const txtBytes = Buffer.from('line\n'.repeat(1000), 'utf8');
    await fsp.writeFile(jpgPath, jpgBytes);
    await fsp.writeFile(txtPath, txtBytes);

    const outZip = path.join(tmpDir, 'streamed.zip');
    const chunks = [];
    const pass = new PassThrough();
    pass.on('data', (c) => chunks.push(Buffer.from(c)));
    const ended = once(pass, 'end');

    const stream = createZipStream(pass, { options: { level: 5 } });
    stream.addFile('pic.jpg', jpgPath, new Date(Date.UTC(2025, 0, 2, 3, 4, 6)));
    stream.addFile('readme.txt', txtPath);
    stream.addBuffer('inline.json', Buffer.from('{"ok":true}', 'utf8'));
    await stream.finalize();
    await ended;

    await fsp.writeFile(outZip, Buffer.concat(chunks));
    const parsed = await readZipEntries(outZip);
    expect(parsed['pic.jpg'].data.equals(jpgBytes)).toBe(true);
    expect(parsed['pic.jpg'].entry.method).toBe(0);
    expect(parsed['readme.txt'].data.equals(txtBytes)).toBe(true);
    expect(parsed['readme.txt'].entry.method).toBe(8);
    expect(parsed['inline.json'].data.toString('utf8')).toBe('{"ok":true}');
  });

  test('createZipStream enforces maxBytes with ZIP_TOO_LARGE', async () => {
    const bigPath = path.join(tmpDir, 'big.jpg');
    await fsp.writeFile(bigPath, Buffer.alloc(200 * 1024, 0xef));

    const pass = new PassThrough();
    pass.resume();
    let capturedErr = null;

    const stream = createZipStream(pass, {
      options: { store: true },
      maxBytes: 64 * 1024,
      onError: (err) => { capturedErr = err; },
    });
    stream.addFile('big.jpg', bigPath);
    await stream.finalize();

    expect(capturedErr).toBeTruthy();
    expect(capturedErr.code).toBe('ZIP_TOO_LARGE');
    expect(stream.isStopped()).toBe(true);
    expect(stream.getEmittedBytes()).toBeLessThanOrEqual(64 * 1024);
  });

  test('sanitizeZipPath neutralizes interior traversal, bare .., null bytes, and nested drives', () => {
    expect(sanitizeZipPath('photos/../../etc/passwd')).toBe('etc/passwd');
    expect(sanitizeZipPath('..')).toBe('');
    expect(sanitizeZipPath('foo/..')).toBe('');
    expect(sanitizeZipPath('dir/file\0.jpg')).toBe('dir/file.jpg');
    expect(sanitizeZipPath('A:/B:/C:/nested/pic.jpg')).toBe('nested/pic.jpg');
  });

  test('forceZip64 file entry writes 20-byte ZIP64 extra field in LFH and 24-byte Data Descriptor (APPNOTE 4.3.9.2)', async () => {
    const filePath = path.join(tmpDir, 'z64.jpg');
    const payload = Buffer.from('zip64-file-payload', 'utf8');
    await fsp.writeFile(filePath, payload);

    const outZip = path.join(tmpDir, 'z64-file.zip');
    await buildZipFile(outZip, [{ name: 'z64.jpg', path: filePath }], { store: true, forceZip64: true });

    const raw = await fsp.readFile(outZip);
    // LFH signature, versionNeeded=45, extraLen=20, extraId=0x0001
    expect(raw.readUInt32LE(0)).toBe(0x04034b50);
    expect(raw.readUInt16LE(4)).toBe(45);
    const nameLen = raw.readUInt16LE(26);
    const extraLen = raw.readUInt16LE(28);
    expect(extraLen).toBe(20);
    expect(raw.readUInt16LE(30 + nameLen)).toBe(0x0001);
    expect(raw.readUInt16LE(30 + nameLen + 2)).toBe(16);

    // Data Descriptor immediately after payload must be 24 bytes with 64-bit sizes
    const ddOffset = 30 + nameLen + extraLen + payload.length;
    expect(raw.readUInt32LE(ddOffset)).toBe(0x08074b50);
    expect(raw.readBigUInt64LE(ddOffset + 8)).toBe(BigInt(payload.length));
    expect(raw.readBigUInt64LE(ddOffset + 16)).toBe(BigInt(payload.length));

    const parsed = await readZipEntries(outZip);
    expect(parsed['z64.jpg'].data.equals(payload)).toBe(true);
  });

  test('createZipStream room() does not deadlock on large DEFLATE buffers exceeding maxPendingBufferBytes', async () => {
    const pass = new PassThrough();
    pass.resume();
    const stream = createZipStream(pass, {
      options: { level: 6 },
      maxPendingBufferBytes: 32 * 1024,
    });
    // 128 KiB of highly compressible JSON deflates to < 1 KiB
    const bigJson = Buffer.from('{"a":"bbbbbbbbbbbbbbbbbbbb"}'.repeat(4600), 'utf8');
    stream.addBuffer('first.json', bigJson);
    const ok = await stream.room();
    expect(ok).toBe(true);
    stream.addBuffer('second.json', bigJson);
    await stream.finalize();
  });

  test('createZipStream abort() mid-DEFLATE settles finalize() cleanly without hanging', async () => {
    const txtPath = path.join(tmpDir, 'large.txt');
    await fsp.writeFile(txtPath, Buffer.from('compressible line\n'.repeat(50000), 'utf8'));

    const pass = new PassThrough();
    pass.resume();
    const stream = createZipStream(pass, { options: { level: 9 } });
    stream.addFile('large.txt', txtPath);
    stream.abort();
    await stream.finalize();
    expect(stream.isStopped()).toBe(true);
  });

  test('createZipStream does not corrupt multi-chunk PassThrough output when consumer buffers slices without copying', async () => {
    const filePath = path.join(tmpDir, 'pattern.jpg');
    const payload = Buffer.alloc(256 * 1024);
    for (let i = 0; i < payload.length; i += 1) payload[i] = (i * 31) & 0xff;
    await fsp.writeFile(filePath, payload);

    const pass = new PassThrough();
    const chunks = [];
    // Deliberately push chunks WITHOUT Buffer.from(c) copy to catch buffer aliasing!
    pass.on('data', (c) => chunks.push(c));
    const ended = once(pass, 'end');

    const stream = createZipStream(pass, { options: { store: true }, chunkSize: 16 * 1024 });
    stream.addFile('pattern.jpg', filePath);
    await stream.finalize();
    await ended;

    const outZip = path.join(tmpDir, 'passthrough-nocopy.zip');
    await fsp.writeFile(outZip, Buffer.concat(chunks));
    const parsed = await readZipEntries(outZip);
    expect(parsed['pattern.jpg'].data.equals(payload)).toBe(true);
  });

  test('buildZipFile respects AbortSignal and removes partial output file on abort', async () => {
    const filePath = path.join(tmpDir, 'part.jpg');
    await fsp.writeFile(filePath, Buffer.alloc(64 * 1024, 0x11));
    const outZip = path.join(tmpDir, 'aborted.zip');
    const ac = new AbortController();
    let progressCalls = 0;

    await expect(buildZipFile(outZip, [
      { name: 'a.jpg', path: filePath },
      { name: 'b.jpg', path: filePath },
    ], {
      store: true,
      signal: ac.signal,
      onProgress: () => {
        progressCalls += 1;
        ac.abort(new Error('cancelled-mid-build'));
      },
    })).rejects.toThrow('cancelled-mid-build');

    expect(progressCalls).toBe(1);
    await expect(fsp.access(outZip)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  test('createZipStream handles already-destroyed response and skipMissing', async () => {
    const destroyedPass = new PassThrough();
    destroyedPass.destroy();
    const dead = createZipStream(destroyedPass, { options: { store: true } });
    expect(dead.isStopped()).toBe(true);
    expect(await dead.room()).toBe(false);

    const pass = new PassThrough();
    const chunks = [];
    pass.on('data', (c) => chunks.push(c));
    const ended = once(pass, 'end');
    const live = createZipStream(pass, { options: { store: true, skipMissing: true } });
    live.addFile('gone.jpg', path.join(tmpDir, 'does-not-exist.jpg'));
    live.addBuffer('ok.txt', Buffer.from('ok', 'utf8'));
    await live.finalize();
    await ended;

    const outZip = path.join(tmpDir, 'skip-missing-stream.zip');
    await fsp.writeFile(outZip, Buffer.concat(chunks));
    const parsed = await readZipEntries(outZip);
    expect(Object.keys(parsed)).toEqual(['ok.txt']);
  });

  test('createZipStream destroys stalled client on small STORE writes and DEFLATE writes within idleMs', async () => {
    const { Writable } = require('stream');
    // Stalled Writable that accepts the first write (never invoking its callback)
    // so writableNeedDrain stays false on <16 KiB chunks.
    const makeStalledSink = () => new Writable({
      highWaterMark: 64 * 1024,
      write(_chunk, _enc, _cb) {
        // Intentionally never call _cb() to simulate a client that stopped reading
      },
    });

    const smallJpg = path.join(tmpDir, 'stall-10k.jpg');
    await fsp.writeFile(smallJpg, Buffer.alloc(10 * 1024, 0x42));
    const sinkStore = makeStalledSink();
    const zsStore = createZipStream(sinkStore, {
      options: { store: true },
      idleMs: 120,
    });
    const t0 = Date.now();
    zsStore.addFile('stall-10k.jpg', smallJpg);
    await zsStore.finalize();
    expect(sinkStore.destroyed).toBe(true);
    expect(zsStore.isStopped()).toBe(true);
    expect(Date.now() - t0).toBeLessThan(1500);

    const bigTxt = path.join(tmpDir, 'stall-deflate.txt');
    await fsp.writeFile(bigTxt, Buffer.from('compressible text '.repeat(4000), 'utf8'));
    const sinkDeflate = makeStalledSink();
    const zsDeflate = createZipStream(sinkDeflate, {
      options: { level: 5 },
      idleMs: 120,
    });
    const t1 = Date.now();
    zsDeflate.addFile('stall-deflate.txt', bigTxt);
    await zsDeflate.finalize();
    expect(sinkDeflate.destroyed).toBe(true);
    expect(zsDeflate.isStopped()).toBe(true);
    expect(Date.now() - t1).toBeLessThan(1500);
  });

  test('sanitizeZipPath strips trailing slashes and bulkZip deduplicates post-sanitization collisions', async () => {
    expect(sanitizeZipPath('dir/file.jpg/')).toBe('dir/file.jpg');
    expect(sanitizeZipPath('IMG_1:2.jpg')).toBe('2.jpg');

    const outZip = path.join(tmpDir, 'dedup-sanitized.zip');
    const res = await buildZipFile(outZip, [
      { name: 'IMG_1:2.jpg', data: Buffer.from('first', 'utf8') },
      { name: '2.jpg', data: Buffer.from('second', 'utf8') },
      { name: 'folder/pic.jpg/', data: Buffer.from('third', 'utf8') },
    ], { store: true });

    expect(res.entries.map((e) => e.name)).toEqual(['2.jpg', '2_1.jpg', 'folder/pic.jpg']);
    const parsed = await readZipEntries(outZip);
    expect(parsed['2.jpg'].data.toString('utf8')).toBe('first');
    expect(parsed['2_1.jpg'].data.toString('utf8')).toBe('second');
    expect(parsed['folder/pic.jpg'].data.toString('utf8')).toBe('third');
  });
});
