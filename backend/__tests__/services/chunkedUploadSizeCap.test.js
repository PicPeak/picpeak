/**
 * The chunked-upload per-file cap has to hold on both the declared `fileSize`
 * and the bytes actually received, exercised on the admitted upload path.
 */
const path = require('path');
const os = require('os');
const fs = require('fs').promises;

process.env.STORAGE_PATH = path.join(os.tmpdir(), `picpeak-chunk-cap-test-${process.pid}`);

const { createMockUploadQuota } = require('../helpers/mockUploadQuota');
const mockQuota = createMockUploadQuota(process.env.STORAGE_PATH);
jest.mock('../../src/services/publicUploadQuota', () => mockQuota);

const chunkedUpload = require('../../src/services/chunkedUploadService');

const MB = 1024 * 1024;
const { CHUNK_SIZE } = chunkedUpload;

const init = (overrides = {}) => chunkedUpload.initializeUpload({
  filename: 'clip.mp4',
  fileSize: 1,
  mimeType: 'video/mp4',
  eventId: 1,
  totalChunks: 1,
  maxFileSizeBytes: 1 * MB,
  opaque: true,
  admission: true,
  ...overrides,
});

describe('chunkedUploadService per-file size cap (admitted)', () => {
  afterAll(async () => {
    await fs.rm(process.env.STORAGE_PATH, { recursive: true, force: true }).catch(() => {});
  });

  it('rejects a declared fileSize over the cap at init', async () => {
    await expect(init({ fileSize: 2 * MB, maxFileSizeBytes: 1 * MB }))
      .rejects.toMatchObject({ code: 'FILE_TOO_LARGE', statusCode: 413 });
  });

  it('rejects a single chunk over the cap even when the declared fileSize is tiny', async () => {
    const { uploadId } = await init();
    await expect(chunkedUpload.uploadChunk(uploadId, 0, Buffer.alloc(2 * MB)))
      .rejects.toMatchObject({ code: 'FILE_TOO_LARGE', statusCode: 413 });
    // Aborted, not merely rejected: the upload can no longer be completed.
    expect(chunkedUpload.getUploadStatus(uploadId)).toBeNull();
  });

  it('counts a re-sent chunk once, not twice', async () => {
    // 10.3 MB in two chunks under an 11 MB cap: counting the re-sent first
    // chunk twice would read as 20.3 MB and trip it.
    const tail = 300 * 1024;
    const { uploadId } = await init({ fileSize: CHUNK_SIZE + tail, totalChunks: 2, maxFileSizeBytes: 11 * MB });
    await chunkedUpload.uploadChunk(uploadId, 0, Buffer.alloc(CHUNK_SIZE));
    // Same index again — replaces the earlier bytes, so the total stays 10 MB.
    await expect(chunkedUpload.uploadChunk(uploadId, 0, Buffer.alloc(CHUNK_SIZE))).resolves.toBeTruthy();
    await expect(chunkedUpload.uploadChunk(uploadId, 1, Buffer.alloc(tail))).resolves.toBeTruthy();
    await chunkedUpload.abortUpload(uploadId);
  });

  it('rejects chunk indices outside the announced range', async () => {
    const { uploadId } = await init();
    await expect(chunkedUpload.uploadChunk(uploadId, 1, Buffer.alloc(10)))
      .rejects.toMatchObject({ code: 'INVALID_CHUNK', statusCode: 400 });
    await expect(chunkedUpload.uploadChunk(uploadId, -1, Buffer.alloc(10)))
      .rejects.toMatchObject({ code: 'INVALID_CHUNK' });
    await expect(chunkedUpload.uploadChunk(uploadId, NaN, Buffer.alloc(10)))
      .rejects.toMatchObject({ code: 'INVALID_CHUNK' });
    await chunkedUpload.abortUpload(uploadId);
  });

  it('merges an upload under the cap and reports the real size', async () => {
    const { uploadId } = await init({ fileSize: 800 * 1024 });
    await chunkedUpload.uploadChunk(uploadId, 0, Buffer.alloc(800 * 1024, 0x41));
    const merged = await chunkedUpload.completeUpload(uploadId);
    expect(merged.size).toBe(800 * 1024);
    await chunkedUpload.finishUpload(uploadId);
  });

  it('applies no per-file cap when none is given', async () => {
    const { uploadId } = await init({ maxFileSizeBytes: undefined, fileSize: 3 * MB });
    await expect(chunkedUpload.uploadChunk(uploadId, 0, Buffer.alloc(3 * MB))).resolves.toBeTruthy();
    await chunkedUpload.abortUpload(uploadId);
  });
});
