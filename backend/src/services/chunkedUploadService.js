const path = require('path');
const fs = require('fs').promises;
const crypto = require('crypto');
const logger = require('../utils/logger');
const quota = () => require('./publicUploadQuota');
const admitted = () => require('./adminChunkedAdmission');

const { mergedUploadName } = require('../utils/mergedUploadName');

// In-memory store for active uploads (in production, consider Redis)
const activeUploads = new Map();

// Chunk size: 10MB
const CHUNK_SIZE = 10 * 1024 * 1024;

// The most chunks a single upload may announce: the 10 GB hard ceiling on the
// per-file cap (uploadSettings.MAX_ALLOWED_FILE_SIZE_MB) in CHUNK_SIZE pieces.
const MAX_EXPECTED_CHUNKS = Math.ceil((10 * 1024 * 1024 * 1024) / CHUNK_SIZE);

// Upload expiration: 24 hours
const UPLOAD_EXPIRATION_MS = 24 * 60 * 60 * 1000;
// An admitted session holds a concurrency slot and staging room. A closed tab
// never aborts, so one with no chunk for this long is released: its chunks
// live in the admission's own staging directory and go with it.
const ADMITTED_IDLE_MS = 15 * 60 * 1000;

function totalReceivedBytes(uploadMeta) {
  let total = 0;
  for (const size of uploadMeta.chunkSizes.values()) total += size;
  return total;
}

// Tagged errors so the routes can answer 413/400 instead of a blanket 500.
function fileTooLargeError(maxFileSizeBytes) {
  const err = new Error(`File too large. Maximum size is ${Math.floor(maxFileSizeBytes / (1024 * 1024))} MB per file.`);
  err.code = 'FILE_TOO_LARGE';
  err.statusCode = 413;
  return err;
}

// A client-supplied upload id that is unknown, finished or expired is the
// client's mistake, not the server's. These used to be plain Errors, so the
// routes answered 500 — which reads as a backend fault in monitoring and
// invites the client to retry something that will never succeed.
function uploadStateError(message, statusCode) {
  const err = new Error(message);
  err.code = 'UPLOAD_STATE';
  err.statusCode = statusCode;
  return err;
}

function invalidChunkError(message) {
  const err = new Error(message);
  err.code = 'INVALID_CHUNK';
  err.statusCode = 400;
  return err;
}

/**
 * The upload behind `uploadId`, if it belongs to `owner`.
 *
 * Every operation after init is addressed by the opaque upload id, and the
 * route can only authorise the event in its own URL. The id is therefore
 * bound to the event and the admin that initialised it, and each later call
 * has to present both: a scoped admin who learned another upload's id could
 * otherwise read its progress, overwrite its chunks, abort it, or complete
 * its bytes into an event of their own. A mismatch is reported exactly like
 * an unknown id, so a guessed id confirms nothing.
 *
 * Gallery guests have no admin id: their owner is `{ eventId, guestKey }`.
 *
 * `owner` is optional for callers that hold no principal (the expiry sweep,
 * the service's own abort on a tripped cap); the routes always pass one.
 */
function findOwnedUpload(uploadId, owner) {
  const uploadMeta = activeUploads.get(uploadId);
  if (!uploadMeta) return null;
  if (owner) {
    // A PicTransfer upload is bound to its transfer instead of an event. An
    // event owner never reaches a transfer's upload, nor the other way round.
    if (owner.transferId !== undefined || uploadMeta.transferId !== undefined) {
      if (owner.transferId === undefined || Number(owner.transferId) !== Number(uploadMeta.transferId)) return null;
    } else if (Number(owner.eventId) !== Number(uploadMeta.eventId)) return null;
    // A gallery guest's upload is bound to its guest key instead (issue
    // 2315), a file request client's to its link (`uploadKey`). Either side
    // carrying one means both must, and match: an admin owner never reaches
    // a public upload, nor a public caller an admin's.
    const publicOwner = owner.guestKey !== undefined || owner.uploadKey !== undefined;
    const publicUpload = uploadMeta.guestKey !== undefined || uploadMeta.uploadKey !== undefined;
    if (publicOwner || publicUpload) {
      if (owner.guestKey !== uploadMeta.guestKey || owner.uploadKey !== uploadMeta.uploadKey) return null;
    } else if (Number(owner.adminId) !== Number(uploadMeta.adminId)) return null;
  }
  return uploadMeta;
}

/**
 * Initialize a new admitted chunked upload.
 *
 * Every session must opt into upload admission (`admission: true` for admin
 * uploads, or the public admission descriptor object for guest/transfer-link
 * uploads) so no caller can bypass concurrency, staging, or disk headroom
 * reservations.
 *
 * @param {Object} options - Upload options
 * @returns {Promise<Object>} - Upload metadata
 */
async function initializeUpload(options) {
  if (!options || !options.admission) {
    throw new Error('Upload admission is required');
  }
  const {
    filename,
    fileSize,
    mimeType,
    eventId,
    transferId,
    adminId,
    guestKey,
    uploadKey,
    totalChunks,
    maxFileSizeBytes,
    // Bytes stored and handed back untouched (PicTransfer): no media content
    // guard on the first chunk, as the multipart transfer routes have none.
    opaque = false
  } = options;

  // Strip any directory components from the client-supplied filename. It is
  // later joined onto the temp merge dir (path.join(tempDir, filename)), and
  // path.join does NOT neutralise `../` — a filename like `../../uploads/
  // logos/evil.svg` would escape the temp dir and overwrite arbitrary files
  // (GHSA-pc72-jf53-w28j). basename() collapses it to the leaf name only.
  const safeFilename = path.basename(String(filename || ''));
  if (!safeFilename || safeFilename === '.' || safeFilename === '..') {
    throw new Error('Invalid filename');
  }

  // The chunk geometry is fixed by the declared size: every chunk but the
  // last is exactly CHUNK_SIZE and the last is the remainder, so totalChunks
  // has to be ceil(fileSize / CHUNK_SIZE). It used to be taken from the
  // client as given — `totalChunks: 1` for any fileSize — which let one chunk
  // carry the whole per-file allowance and made the merge below read it into
  // memory in one piece.
  const size = Number(fileSize);
  if (!Number.isSafeInteger(size) || size <= 0) {
    throw invalidChunkError('fileSize must be a positive integer');
  }
  // The per-file cap is enforced on declared size here and on the running
  // received-bytes total in uploadChunk; adminChunkedAdmission enforces each
  // chunk's exact geometry and the merged file size.
  const cap = Number(maxFileSizeBytes);
  const sizeCap = Number.isFinite(cap) && cap > 0 ? cap : Infinity;
  // A cap above the gallery's 10 GB ceiling (PicTransfer allows up to
  // 100000 MB) raises the chunk limit with it, so every allowed file fits.
  const chunkLimit = Number.isFinite(sizeCap) ? Math.max(MAX_EXPECTED_CHUNKS, Math.ceil(sizeCap / CHUNK_SIZE)) : MAX_EXPECTED_CHUNKS;
  if (size > sizeCap) throw fileTooLargeError(sizeCap);
  const expectedChunks = Math.ceil(size / CHUNK_SIZE);
  if (expectedChunks > chunkLimit) {
    throw invalidChunkError(`fileSize exceeds the ${chunkLimit} chunk limit`);
  }
  if (totalChunks !== undefined && totalChunks !== null && Number(totalChunks) !== expectedChunks) {
    throw invalidChunkError(`totalChunks must be ${expectedChunks} for a ${size} byte file in ${CHUNK_SIZE} byte chunks`);
  }

  // Generate unique upload ID
  const uploadId = crypto.randomUUID();

  // `admission: true` is the admin's; an object is a gallery guest's public
  // admission (issue 2315), charged to the same gallery and guest allowances
  // as the single-request guest upload, with the declared size as its body.
  // A transfer upload is admitted against its transfer (`transferId`), the
  // same target the multipart transfer routes charge.
  const admission = await quota().begin(options.admission === true
    ? { eventId, transferId, mode: 'admin', accountId: adminId, maxFiles: 1, requestedBytes: size, stagedCopies: 2 }
    : { ...options.admission, eventId, transferId, maxFiles: 1, maxFileBytes: Number(maxFileSizeBytes), declaredBytes: size, stagedCopies: 2 });
  const uploadDir = path.join(admission.dir, 'chunks');
  try {
    await fs.mkdir(uploadDir, { recursive: true, mode: 0o700 });
  } catch (err) {
    await quota().finish(admission);
    throw err;
  }

  // Store upload metadata
  const uploadMeta = {
    uploadId,
    filename: safeFilename,
    fileSize: size,
    mimeType,
    eventId,
    transferId,
    // Who started it; see findOwnedUpload.
    adminId,
    guestKey,
    uploadKey,
    opaque: Boolean(opaque),
    // The merged file's name on disk. An opaque upload keeps the client's
    // name as metadata only: a valid name can exceed the filesystem's
    // 255-byte limit (100 CJK characters do) and would fail the merge after
    // every chunk had arrived.
    mergeName: opaque ? 'merged.bin' : mergedUploadName(safeFilename),
    expectedChunks,
    receivedChunks: new Set(),
    // Bytes per chunk index, so a re-sent chunk replaces rather than adds.
    chunkSizes: new Map(),
    maxFileSizeBytes: sizeCap,
    admission,
    uploadDir,
    createdAt: Date.now(),
    lastActivityAt: Date.now(),
    expiresAt: Date.now() + UPLOAD_EXPIRATION_MS,
    status: 'in_progress'
  };
  admission.isCancelled = () => !!uploadMeta.cancelled;

  activeUploads.set(uploadId, uploadMeta);

  logger.info('Initialized chunked upload', {
    uploadId,
    filename: safeFilename,
    fileSize: size,
    expectedChunks,
    eventId,
    transferId
  });

  return {
    uploadId,
    chunkSize: CHUNK_SIZE,
    expectedChunks,
    expiresAt: uploadMeta.expiresAt
  };
}

/**
 * Upload a single chunk
 * @param {string} uploadId - Upload ID
 * @param {number} chunkIndex - Chunk index (0-based)
 * @param {Buffer|import('stream').Readable} source - Chunk bytes, or a stream
 *   of them (the request). A stream is never read until every check below has
 *   passed, so a rejected request costs nothing (#1403).
 * @param {Object} [options]
 * @param {number} [options.declaredBytes] - Content-Length, when the caller
 *   has one. Checked against the remaining allowance before the body is read.
 * @param {{eventId: number, adminId: number}} [options.owner] - The event the
 *   route authorised and the acting admin; see findOwnedUpload.
 * @returns {Promise<Object>} - Chunk upload result
 */
async function uploadChunk(uploadId, chunkIndex, source, { declaredBytes, owner } = {}) {
  const uploadMeta = findOwnedUpload(uploadId, owner);

  if (!uploadMeta) {
    throw uploadStateError('Upload not found or expired', 404);
  }

  if (uploadMeta.status !== 'in_progress') {
    throw uploadStateError(`Upload is ${uploadMeta.status}`, 409);
  }

  // Check expiration
  if (Date.now() > uploadMeta.expiresAt) {
    await abortUpload(uploadId);
    throw uploadStateError('Upload expired', 410);
  }

  if (!Number.isSafeInteger(chunkIndex) || chunkIndex < 0 || chunkIndex >= uploadMeta.expectedChunks) {
    throw invalidChunkError(`Invalid chunk index ${chunkIndex}: expected 0-${uploadMeta.expectedChunks - 1}`);
  }
  const banked = totalReceivedBytes(uploadMeta) - (uploadMeta.chunkSizes.get(chunkIndex) || 0);
  const announced = Buffer.isBuffer(source) ? source.length : declaredBytes;
  if (Number.isFinite(announced) && announced > uploadMeta.maxFileSizeBytes - banked) {
    await abortUpload(uploadId);
    throw fileTooLargeError(uploadMeta.maxFileSizeBytes);
  }
  uploadMeta.lastActivityAt = Date.now();
  try {
    return await admitted().upload(uploadMeta, chunkIndex, source, declaredBytes, CHUNK_SIZE);
  } finally {
    uploadMeta.lastActivityAt = Date.now();
  }
}

/**
 * Complete the upload by merging all chunks
 * @param {string} uploadId - Upload ID
 * @param {Object} [options]
 * @param {{eventId: number, adminId: number}} [options.owner] - see findOwnedUpload
 * @returns {Promise<Object>} - Merged file info
 */
async function completeUpload(uploadId, { owner } = {}) {
  const uploadMeta = findOwnedUpload(uploadId, owner);

  if (!uploadMeta) {
    throw uploadStateError('Upload not found or expired', 404);
  }

  // Only an in-progress upload can start merging, and the transition happens
  // right here with nothing awaited in between (inside adminChunkedAdmission's
  // exclusive gate), so of several concurrent completions exactly one merges.
  if (uploadMeta.status !== 'in_progress') {
    throw uploadStateError(`Upload is ${uploadMeta.status}`, 409);
  }
  if (Date.now() > uploadMeta.expiresAt) {
    await abortUpload(uploadId);
    throw uploadStateError('Upload expired', 410);
  }
  try {
    return await admitted().complete(uploadMeta);
  } catch (err) {
    if (uploadMeta.status === 'failed') await abortUpload(uploadId);
    throw err;
  }
}

/**
 * Abort and clean up an upload
 * @param {string} uploadId - Upload ID
 * @param {Object} [options]
 * @param {{eventId: number, adminId: number}} [options.owner] - see findOwnedUpload
 * @returns {Promise<boolean>} whether there was an upload of the caller's to abort
 */
async function abortUpload(uploadId, { owner } = {}) {
  const uploadMeta = findOwnedUpload(uploadId, owner);

  if (!uploadMeta) return false;

  await admitted().abort(uploadMeta);
  activeUploads.delete(uploadId);
  return true;
}

// The route calls this only in its processor's finally block. Abort/expiry
// can request cancellation earlier, but cannot release a live processor.
async function finishUpload(uploadId, { owner } = {}) {
  const meta = findOwnedUpload(uploadId, owner);
  if (!meta) return false;
  admitted().processingSettled(meta);
  return abortUpload(uploadId, { owner });
}

/**
 * Get upload status
 * @param {string} uploadId - Upload ID
 * @param {Object} [options]
 * @param {{eventId: number, adminId: number}} [options.owner] - see findOwnedUpload
 * @returns {Object|null} - Upload status or null if not found
 */
function getUploadStatus(uploadId, { owner } = {}) {
  const uploadMeta = findOwnedUpload(uploadId, owner);

  if (!uploadMeta) {
    return null;
  }

  return {
    uploadId,
    filename: uploadMeta.filename,
    fileSize: uploadMeta.fileSize,
    receivedChunks: uploadMeta.receivedChunks.size,
    expectedChunks: uploadMeta.expectedChunks,
    progress: (uploadMeta.receivedChunks.size / uploadMeta.expectedChunks) * 100,
    status: uploadMeta.status,
    createdAt: uploadMeta.createdAt,
    expiresAt: uploadMeta.expiresAt
  };
}

/**
 * Clean up expired uploads
 */
async function cleanupExpiredUploads() {
  const now = Date.now();
  const expiredIds = [];

  for (const [uploadId, meta] of activeUploads.entries()) {
    const idle = meta.status === 'in_progress' && !meta.busy && now - meta.lastActivityAt > ADMITTED_IDLE_MS;
    if (now > meta.expiresAt || idle) {
      expiredIds.push(uploadId);
    }
  }

  for (const uploadId of expiredIds) {
    await abortUpload(uploadId).catch(err => logger.warn('Expired upload cleanup failed; reservation retained', { uploadId, error: err.message }));
  }

  if (expiredIds.length > 0) {
    logger.info(`Cleaned up ${expiredIds.length} expired uploads`);
  }

  return expiredIds.length;
}

// Every minute: the idle release above is what frees an abandoned slot.
const cleanupTask = require('./scheduledTask').scheduledTask(cleanupExpiredUploads, {
  interval: 60 * 1000
});

module.exports = {
  start: () => cleanupTask.start(),
  stop: () => cleanupTask.stop(),
  initializeUpload,
  uploadChunk,
  completeUpload,
  abortUpload,
  finishUpload,
  getUploadStatus,
  cleanupExpiredUploads,
  CHUNK_SIZE,
  ADMITTED_IDLE_MS
};
