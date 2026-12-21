/**
 * A rejected chunk must not cost its own size in memory (#1403) — exercised on
 * the admitted chunked-upload path (`chunkedUploadService` +
 * `adminChunkedAdmission`).
 */
const path = require('path');
const os = require('os');
const fs = require('fs').promises;
const fsSync = require('fs');
const { Readable } = require('stream');

process.env.STORAGE_PATH = path.join(os.tmpdir(), `picpeak-chunk-stream-test-${process.pid}`);

const { createMockUploadQuota } = require('../helpers/mockUploadQuota');
const mockQuota = createMockUploadQuota(process.env.STORAGE_PATH);
jest.mock('../../src/services/publicUploadQuota', () => mockQuota);

const chunkedUpload = require('../../src/services/chunkedUploadService');

const MB = 1024 * 1024;
const { CHUNK_SIZE } = chunkedUpload;

const init = (overrides = {}) => chunkedUpload.initializeUpload({
  filename: 'clip.mp4',
  fileSize: 1 * MB,
  mimeType: 'video/mp4',
  eventId: 1,
  maxFileSizeBytes: 1 * MB,
  opaque: true,
  admission: true,
  ...overrides,
});

const latestStagingDir = () => {
  const values = [...mockQuota.sessions.values()];
  return values.length ? values[values.length - 1].dir : null;
};

function countingSource(totalBytes, sliceSize = 64 * 1024) {
  let remaining = totalBytes;
  const source = new Readable({
    read() {
      if (remaining <= 0) return this.push(null);
      const n = Math.min(sliceSize, remaining);
      remaining -= n;
      source.bytesRead += n;
      this.push(Buffer.alloc(n));
    },
  });
  source.bytesRead = 0;
  return source;
}

describe('chunked upload streams the body under a cap (admitted, #1403)', () => {
  afterAll(async () => {
    await fs.rm(process.env.STORAGE_PATH, { recursive: true, force: true }).catch(() => {});
  });

  describe('refused before the body is read', () => {
    it('reads nothing for an unknown upload id', async () => {
      const source = countingSource(8 * MB);
      await expect(chunkedUpload.uploadChunk('does-not-exist', 0, source, { declaredBytes: 8 * MB }))
        .rejects.toThrow('Upload not found or expired');
      expect(source.bytesRead).toBe(0);
    });

    it('reads nothing for an out-of-range chunk index', async () => {
      const { uploadId } = await init();
      const source = countingSource(8 * MB);
      await expect(chunkedUpload.uploadChunk(uploadId, 99, source, { declaredBytes: 8 * MB }))
        .rejects.toMatchObject({ code: 'INVALID_CHUNK', statusCode: 400 });
      expect(source.bytesRead).toBe(0);
      await chunkedUpload.abortUpload(uploadId);
    });

    it('reads nothing when Content-Length already exceeds the cap', async () => {
      const { uploadId } = await init();
      const source = countingSource(8 * MB);
      await expect(chunkedUpload.uploadChunk(uploadId, 0, source, { declaredBytes: 8 * MB }))
        .rejects.toMatchObject({ code: 'FILE_TOO_LARGE', statusCode: 413 });
      expect(source.bytesRead).toBe(0);
      expect(chunkedUpload.getUploadStatus(uploadId)).toBeNull();
    });

    it('counts what earlier chunks already banked when checking Content-Length', async () => {
      const { uploadId } = await init({ fileSize: 2 * CHUNK_SIZE, maxFileSizeBytes: 2 * CHUNK_SIZE });
      await chunkedUpload.uploadChunk(uploadId, 0, Buffer.alloc(CHUNK_SIZE));
      const source = countingSource(CHUNK_SIZE + 1);
      // 10MB banked + (10MB + 1) declared > the 20MB cap.
      await expect(chunkedUpload.uploadChunk(uploadId, 1, source, { declaredBytes: CHUNK_SIZE + 1 }))
        .rejects.toMatchObject({ code: 'FILE_TOO_LARGE', statusCode: 413 });
      expect(source.bytesRead).toBe(0);
    });
  });

  describe('a sender that lies, or says nothing', () => {
    it('stops at the chunk allowance instead of reading the whole body and leaves no .part file', async () => {
      const { uploadId } = await init();
      const chunksDir = path.join(latestStagingDir(), 'chunks');
      const source = countingSource(8 * MB);
      await expect(chunkedUpload.uploadChunk(uploadId, 0, source))
        .rejects.toMatchObject({ code: 'INVALID_CHUNK', statusCode: 400 });
      expect(source.bytesRead).toBeLessThan(2 * MB);
      expect(source.destroyed).toBe(false);
      await new Promise((r) => setTimeout(r, 50));
      expect(fsSync.readdirSync(chunksDir)).toEqual([]);
      await chunkedUpload.abortUpload(uploadId);
    });
  });

  describe('failure paths on the admitted streaming writer', () => {
    it('rejects an already-destroyed request instead of hanging forever', async () => {
      const { uploadId } = await init();
      const source = countingSource(1024);
      source.destroy();
      await expect(chunkedUpload.uploadChunk(uploadId, 0, source))
        .rejects.toMatchObject({ statusCode: 400 });
      await chunkedUpload.abortUpload(uploadId);
    });

    it('leaves a previously banked chunk intact when a re-send fails', async () => {
      const { uploadId } = await init({ fileSize: 1000 });
      const chunkPath = path.join(latestStagingDir(), 'chunks', 'chunk_000000');
      await chunkedUpload.uploadChunk(uploadId, 0, Buffer.alloc(1000));
      expect((await fs.stat(chunkPath)).size).toBe(1000);

      const source = new Readable({ read() {} });
      const pending = chunkedUpload.uploadChunk(uploadId, 0, source);
      // Wait for exclusive() to enter writePart so the client drops mid-stream.
      await new Promise((r) => setImmediate(r));
      source.push(Buffer.alloc(10));
      source.destroy(new Error('client went away'));
      await expect(pending).rejects.toThrow();

      expect((await fs.stat(chunkPath)).size).toBe(1000);
      expect(chunkedUpload.getUploadStatus(uploadId).receivedChunks).toBe(1);
      await chunkedUpload.abortUpload(uploadId);
    });

    it('serialises overlapping sends of the same upload with 409 instead of colliding on staging files', async () => {
      const { uploadId } = await init({ fileSize: 10 });
      const chunkPath = path.join(latestStagingDir(), 'chunks', 'chunk_000000');

      const slow = new Readable({ read() {} });
      const second = new Readable({ read() {} });
      const slowDone = chunkedUpload.uploadChunk(uploadId, 0, slow);
      await expect(chunkedUpload.uploadChunk(uploadId, 0, second))
        .rejects.toMatchObject({ code: 'UPLOAD_STATE', statusCode: 409 });

      slow.push(Buffer.alloc(10));
      slow.push(null);
      await expect(slowDone).resolves.toBeTruthy();

      expect((await fs.stat(chunkPath)).size).toBe(10);
      await chunkedUpload.abortUpload(uploadId);
    });

    it('removes incoming.part when publishing it fails', async () => {
      const { uploadId } = await init({ fileSize: 1024 });
      const dir = path.join(latestStagingDir(), 'chunks');
      await fs.mkdir(path.join(dir, 'chunk_000000'), { recursive: true });

      await expect(chunkedUpload.uploadChunk(uploadId, 0, countingSource(1024)))
        .rejects.toThrow();

      const leftovers = (await fs.readdir(dir)).filter((f) => f.endsWith('.part'));
      expect(leftovers).toEqual([]);
      await chunkedUpload.abortUpload(uploadId);
    });
  });

  describe('client-caused states carry their own status code', () => {
    it('404s an unknown upload id rather than 500', async () => {
      await expect(chunkedUpload.uploadChunk('does-not-exist', 0, Buffer.alloc(10)))
        .rejects.toMatchObject({ statusCode: 404 });
    });

    it('404s completing an unknown upload rather than 500', async () => {
      await expect(chunkedUpload.completeUpload('does-not-exist'))
        .rejects.toMatchObject({ statusCode: 404 });
    });

    it('400s completing an upload that is missing chunks', async () => {
      const { uploadId } = await init({ fileSize: 2 * CHUNK_SIZE, maxFileSizeBytes: 25 * MB });
      await chunkedUpload.uploadChunk(uploadId, 0, Buffer.alloc(CHUNK_SIZE));
      await expect(chunkedUpload.completeUpload(uploadId))
        .rejects.toMatchObject({ statusCode: 400 });
      await chunkedUpload.abortUpload(uploadId);
    });
  });

  describe('the happy path still works', () => {
    it('writes a streamed chunk and reports progress', async () => {
      const { uploadId } = await init({ fileSize: CHUNK_SIZE + 0.25 * MB, maxFileSizeBytes: 25 * MB });
      const chunkPath = path.join(latestStagingDir(), 'chunks', 'chunk_000001');
      const result = await chunkedUpload.uploadChunk(uploadId, 1, countingSource(0.25 * MB), {
        declaredBytes: 0.25 * MB,
      });
      expect(result).toMatchObject({ chunkIndex: 1, received: 1, expected: 2, complete: false });
      expect((await fs.stat(chunkPath)).size).toBe(0.25 * MB);
      await chunkedUpload.abortUpload(uploadId);
    });

    it('still accepts a Buffer', async () => {
      const { uploadId } = await init({ fileSize: 0.25 * MB });
      const result = await chunkedUpload.uploadChunk(uploadId, 0, Buffer.alloc(0.25 * MB));
      expect(result).toMatchObject({ chunkIndex: 0, received: 1 });
      await chunkedUpload.abortUpload(uploadId);
    });

    it('lets a re-sent chunk replace itself without double-counting', async () => {
      const size = 600 * 1024;
      const { uploadId } = await init({ fileSize: size });
      await chunkedUpload.uploadChunk(uploadId, 0, countingSource(size), { declaredBytes: size });
      await expect(
        chunkedUpload.uploadChunk(uploadId, 0, countingSource(size), { declaredBytes: size }),
      ).resolves.toBeTruthy();
      await chunkedUpload.abortUpload(uploadId);
    });
  });
});
