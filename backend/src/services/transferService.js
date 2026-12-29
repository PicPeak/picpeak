/**
 * transferService — PicTransfer (#997).
 *
 * A "transfer" is a share link that bundles ORIGINAL photos picked from any
 * number of events and hands them to a recipient as a download link. It can
 * also open a short (10-char) upload code so the client can send files back
 * (logos etc.).
 *
 * Design decisions (from the issue):
 *   - Downloads always serve ORIGINAL files, never watermarked — a transfer is
 *     a deliberate hand-off, not a preview.
 *   - The ZIP is built on demand by replicating the gallery download-selected
 *     loop (resolvePhotoStorageKey → storage.get → archiver), generalised to
 *     span multiple events. No pre-generation / caching.
 *   - The link is simply disabled after `expires_at`; an optional max-downloads
 *     cap can disable it earlier. Files are kept `grace_days` days past disable
 *     (retention), then the cleanup sweep hard-deletes them.
 */

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const archiver = require('archiver');
const { createArchiveStreamGuard } = require('../utils/archiveStreamGuard');
const { canUseFastZipWriter, isLocalStorageUnstubbed, resolveLocalStorageFile, createZipStream } = require('../utils/bulkZip');

const { db } = require('../database/db');
const { joinLivePhotos, livePhotos, wherePhotoLive, wherePhotoProcessed } = require('../utils/photoVisibility');
const logger = require('../utils/logger');
const applicationWork = require('./activeApplicationWork');
const { pipeStreamToResponse } = require('../utils/streamResponse');
const { adminThumbnailUrl, ADMIN_THUMBNAIL_COLUMNS } = require('../utils/adminThumbnailUrl');
const { formatBoolean } = require('../utils/dbCompat');
const { getAppSetting } = require('../utils/appSettings');
const { getStorage } = require('./storage');
const photoEdits = require('./photoEdits');
const { resolvePhotoStorageKey, resolvePhotoFilePath } = require('./photoResolver');
const { getUseOriginalFilenames, getZipEntryNames, zipEntryDateFor } = require('./downloadFilenameService');
const { getInstanceTimeZone } = require('../utils/galleryExpiry');
const { sanitizeForZipEntry, buildContentDisposition } = require('../utils/filenameSanitizer');
const {
  setAttachmentHeaders, opaqueStoredName, normalizeMaxFiles, getTransferUploadPolicy, effectiveMaxFiles,
} = require('./transferUploadPolicy');
const { filterOwnedEventIds } = require('../middleware/ownership');
const { MAX_BATCH_ROWS, MAX_BATCH_BINDINGS } = require('./portableImportRows');

// Unambiguous alphabet for the client upload token — no 0/O/1/I/L to keep it
// easy to read aloud / type from an email. 31 characters, so 10 of them give
// about 49.6 bits. Legacy shorter codes are rotated by migration 272 and the
// public route rejects them afterward. Guessing is further slowed by the
// per-route rate limiter and the per-network lockout on the upload endpoint.
const UPLOAD_TOKEN_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
const UPLOAD_TOKEN_LENGTH = 10;

const DAY_MS = 24 * 60 * 60 * 1000;

// How long after a "files received" notice the next one is suppressed. See
// notifyFilesReceived — the upload route is unauthenticated, so this is what
// stops a request link being turned into a mail cannon.
const UPLOAD_NOTICE_COOLDOWN_MS = 15 * 60 * 1000;
// How long a send's ready mail waits for files the page is still uploading
// (transfers.delivery_held_until): as long as a chunked upload may live.
const DELIVERY_HOLD_MS = 24 * 60 * 60 * 1000;

/**
 * Truncate to `max` UTF-16 units without splitting a surrogate pair.
 *
 * A plain `.slice(512)` can cut an emoji or an astral-plane character in half
 * and leave a lone surrogate on the row. That value survives the insert, and
 * then `encodeURIComponent` throws URIError on it inside buildContentDisposition
 * — at download time, AFTER the byte stream is open, so the client gets a
 * truncated 200 rather than an error.
 */
function truncateSafely(value, max) {
  const str = String(value);
  if (str.length <= max) return str;
  let end = max;
  // A high surrogate (D800–DBFF) at the cut means its pair is being severed.
  const code = str.charCodeAt(end - 1);
  if (code >= 0xd800 && code <= 0xdbff) end -= 1;
  return str.slice(0, end);
}

// The two kinds a transfer can be (#1544, migration 257). Mutually exclusive:
// a send hands files out behind `token`, a request takes files in behind
// `token` (with `upload_token` as a short read-aloud alternative). Every public
// lookup below filters on the kind it serves, so a send token handed to the
// upload route — or a request token handed to the download route — is a 404
// rather than a cross-flow leak.
const KIND_SEND = 'send';
const KIND_REQUEST = 'request';

function normalizeKind(value) {
  return String(value || '').toLowerCase() === KIND_REQUEST ? KIND_REQUEST : KIND_SEND;
}

/** Trimmed, well-formed, de-duplicated recipient addresses. */
function cleanEmails(emails) {
  return [...new Set((emails || [])
    .map((e) => String(e || '').trim())
    .filter((e) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e)))];
}

function isRequestRow(row) {
  return row && normalizeKind(row.kind) === KIND_REQUEST;
}

async function getFrontendUrl() {
  const { getAbsoluteFrontendUrl } = require('../utils/frontendUrl');
  return getAbsoluteFrontendUrl();
}

function generateDownloadToken() {
  return crypto.randomBytes(32).toString('hex'); // 64 hex chars
}

function generateUploadTokenCandidate(length = UPLOAD_TOKEN_LENGTH) {
  let out = '';
  for (let i = 0; i < length; i += 1) {
    // crypto.randomInt is unbiased over [0, len); a plain byte % len would
    // over-represent the first (256 % len) characters of the alphabet.
    out += UPLOAD_TOKEN_ALPHABET[crypto.randomInt(0, UPLOAD_TOKEN_ALPHABET.length)];
  }
  return out;
}

/**
 * Return the subset of `photoIds` whose event the admin may act on. Mirrors the
 * event-ownership rule used everywhere else (super_admin unrestricted; others
 * get events they created plus ownerless legacy events) so a scoped admin can
 * never bundle — and then hand out via a public token — originals from an event
 * they don't own. Foreign and non-existent ids are both dropped.
 */
async function filterOwnedPhotoIds(admin, photoIds) {
  const ids = [...new Set((photoIds || []).map((n) => parseInt(n, 10)).filter(Boolean))];
  if (!ids.length) return [];
  const photos = await livePhotos(db).whereIn('id', ids).select('id', 'event_id');
  const eventIds = [...new Set(photos.map((p) => p.event_id))];
  if (!eventIds.length) return [];
  const { allowed } = await filterOwnedEventIds(admin, eventIds);
  const allowedEvents = new Set(allowed.map(Number));
  return photos.filter((p) => allowedEvents.has(Number(p.event_id))).map((p) => p.id);
}

async function generateUniqueUploadToken(conn = db) {
  for (let attempt = 0; attempt < 12; attempt += 1) {
    const candidate = generateUploadTokenCandidate();
    const clash = await conn('transfers').where({ upload_token: candidate }).first('id');
    if (!clash) return candidate;
  }
  // Astronomically unlikely; fall back to a longer token so we never loop,
  // still within the 16 characters the public route accepts.
  return generateUploadTokenCandidate(UPLOAD_TOKEN_LENGTH + 4);
}

/** Storage-relative directory that holds a transfer's client uploads. */
function uploadDirKey(transferId) {
  return path.posix.join('uploads/transfers', String(transferId));
}

/**
 * Storage-relative directory for the admin's own deliverable files — the files
 * dropped straight into a transfer at creation (transfer_extra_files), as
 * opposed to the gallery photos it references or the client's return uploads.
 */
function extraFilesDirKey(transferId) {
  return path.posix.join('transfers', String(transferId), 'files');
}

/**
 * Storage key for a newly stored transfer file.
 *
 * The client's extension is dropped on purpose — see `opaqueStoredName`. Keys
 * written before #1544 keep their original names; nothing resolves a stored
 * file by name, so the two shapes coexist without a rename migration reaching
 * into S3 for files that expire on their own anyway.
 */
function newUploadFileKey(transferId) {
  return path.posix.join(uploadDirKey(transferId), opaqueStoredName(crypto.randomBytes(16).toString('hex')));
}

/** As `newUploadFileKey`, for the admin's own deliverable files. */
function newExtraFileKey(transferId) {
  return path.posix.join(extraFilesDirKey(transferId), opaqueStoredName(crypto.randomBytes(16).toString('hex')));
}

/**
 * Derive the recipient-facing/admin status of a transfer row.
 * Never mutates — the cleanup sweep flips is_active. Nothing writes
 * deleted_at today (deleteTransfer is a hard delete); the 'deleted' branch
 * and the deleted_at filters are kept as defence.
 */
function computeStatus(transfer) {
  if (transfer.deleted_at) return 'deleted';
  const expired = !transfer.is_active || !stillInFuture(transfer.expires_at);
  if (expired) return 'expired';
  return 'active';
}

/**
 * Milliseconds for a stored timestamp, or NaN.
 *
 * Every expiry check below compares against this and treats a non-finite
 * result as EXPIRED. `new Date(x).getTime() <= Date.now()` is false for an
 * unparseable stamp, so the old shape failed OPEN — a row whose expires_at was
 * corrupted, or written by a path that stored something other than a date,
 * stayed downloadable (or kept accepting uploads) forever.
 */
function timestampMs(value) {
  if (value === null || value === undefined) return NaN;
  if (value instanceof Date) return value.getTime();
  if (typeof value === 'number') return value;
  return new Date(value).getTime();
}

/** True when `value` is a usable timestamp that has not yet been reached. */
function stillInFuture(value) {
  const ms = timestampMs(value);
  return Number.isFinite(ms) && ms > Date.now();
}

/** ISO date (YYYY-MM-DD) for an email variable, or '' for an unusable stamp. */
function isoDateOrEmpty(value) {
  const ms = timestampMs(value);
  return Number.isFinite(ms) ? new Date(ms).toISOString().slice(0, 10) : '';
}

function downloadsRemaining(transfer) {
  const cap = Number(transfer.max_downloads) || 0;
  if (cap <= 0) return null; // unlimited
  return Math.max(0, cap - (Number(transfer.download_count) || 0));
}

// ---------------------------------------------------------------------------
// Admin CRUD
// ---------------------------------------------------------------------------

async function createTransfer(input, admin) {
  const adminId = admin && admin.id ? admin.id : null;
  const {
    title = '',
    message = null,
    expiresInDays,
    maxDownloads,
    graceDays,
    photoIds = [],
    deliveryMethod = 'link',
    maxFilesPerUpload,
  } = input || {};

  // A transfer is one thing or the other (#1544). A send never accepts uploads;
  // a request never serves a download. Anything unrecognised is a send, which
  // is the shape every pre-257 caller meant.
  const kind = normalizeKind(input && input.kind);
  const isRequest = kind === KIND_REQUEST;

  const defaultExpiry = await getAppSetting('transfer_default_expiry_days', 14);
  const defaultGrace = await getAppSetting('transfer_default_grace_days', 7);
  const defaultMax = await getAppSetting('transfer_default_max_downloads', 0);

  const expiryDays = Number.isFinite(Number(expiresInDays)) && Number(expiresInDays) > 0
    ? Number(expiresInDays) : Number(defaultExpiry) || 14;
  const grace = Number.isFinite(Number(graceDays)) && Number(graceDays) >= 0
    ? Number(graceDays) : Number(defaultGrace) || 7;
  const cap = Number.isFinite(Number(maxDownloads)) && Number(maxDownloads) > 0
    ? Number(maxDownloads) : (Number(defaultMax) > 0 ? Number(defaultMax) : null);

  const now = new Date();
  const expiresAt = new Date(now.getTime() + expiryDays * DAY_MS);

  const row = {
    token: generateDownloadToken(),
    kind,
    title: String(title || '').slice(0, 255),
    message: message || null,
    created_by: adminId || null,
    // For a request this single deadline IS the upload deadline — there is no
    // second `upload_expires_at` to drift out of sync with it.
    expires_at: expiresAt,
    max_downloads: isRequest ? null : cap,
    download_count: 0,
    is_active: formatBoolean(true),
    grace_days: grace,
    allow_uploads: formatBoolean(isRequest),
    delivery_method: deliveryMethod === 'email' ? 'email' : 'link',
    created_at: now,
    updated_at: now,
  };

  if (isRequest) {
    // The 64-hex `token` is the request link. The short code stays on as the
    // optional read-aloud alternative, with its own per-network lockout.
    row.upload_token = await generateUniqueUploadToken();
    // Only written when the request has its own limit, so nothing changes
    // for a create that does not ask for one (issue 1914).
    const ownLimit = normalizeMaxFiles(maxFilesPerUpload);
    if (ownLimit) row.max_files_per_upload = ownLimit;
  }

  const [id] = await db('transfers').insert(row).returning('id');
  const transferId = typeof id === 'object' && id !== null ? id.id : id;

  // Photos are outbound content; a request has none by definition.
  if (!isRequest && Array.isArray(photoIds) && photoIds.length) {
    await addFiles(transferId, photoIds, admin);
  }

  return getTransfer(transferId);
}

async function listTransfers({ search = '', admin } = {}) {
  let query = db('transfers').whereNull('deleted_at');

  // Non-super_admins only see their own transfers (plus ownerless legacy rows).
  // Otherwise the list — which used to carry each transfer's download token —
  // handed every admin a public link to everyone else's originals.
  if (admin && admin.roleName !== 'super_admin') {
    query = query.where((q) => q.whereNull('created_by').orWhere('created_by', admin.id));
  }
  if (search) {
    query = query.where('title', 'like', `%${search}%`);
  }
  query = query.orderBy('created_at', 'desc');

  const rows = await query;
  const ids = rows.map((r) => r.id);

  // File + upload counts in two grouped queries rather than N+1.
  const fileCounts = ids.length
    ? await db('transfer_files').modify(wherePhotoLive, 'transfer_files.photo_id').whereIn('transfer_id', ids)
      .select('transfer_id').count('* as count').groupBy('transfer_id')
    : [];
  const uploadCounts = ids.length
    ? await db('transfer_uploads').whereIn('transfer_id', ids)
      .select('transfer_id').count('* as count').groupBy('transfer_id')
    : [];
  // Admin-uploaded deliverable files count toward file_count alongside photos.
  const extraCounts = ids.length
    ? await db('transfer_extra_files').whereIn('transfer_id', ids)
      .select('transfer_id').count('* as count').groupBy('transfer_id')
    : [];
  const fileCountMap = new Map(fileCounts.map((r) => [r.transfer_id, Number(r.count)]));
  const uploadCountMap = new Map(uploadCounts.map((r) => [r.transfer_id, Number(r.count)]));
  const extraCountMap = new Map(extraCounts.map((r) => [r.transfer_id, Number(r.count)]));

  return rows.map((r) => {
    // The list view never needs the secrets — a row is a summary, and the
    // recipient/upload links live on the detail response. Strip them so the
    // list can't be used to read another (or one's own, over-broadly) token.
    const safe = serializeTransfer(r);
    delete safe.token;
    delete safe.upload_token;
    delete safe.download_url;
    delete safe.upload_url;
    delete safe.upload_code;
    delete safe.upload_code_url;
    safe.file_count = (fileCountMap.get(r.id) || 0) + (extraCountMap.get(r.id) || 0);
    safe.upload_count = uploadCountMap.get(r.id) || 0;
    return safe;
  });
}

function serializeTransfer(row) {
  const kind = normalizeKind(row.kind);
  const request = kind === KIND_REQUEST;
  return {
    id: row.id,
    token: row.token,
    kind,
    title: row.title,
    message: row.message,
    created_by: row.created_by,
    expires_at: row.expires_at,
    max_downloads: row.max_downloads || null,
    download_count: row.download_count || 0,
    downloads_remaining: downloadsRemaining(row),
    is_active: row.is_active === true || row.is_active === 1,
    disabled_at: row.disabled_at || null,
    grace_days: row.grace_days,
    deleted_at: row.deleted_at || null,
    allow_uploads: row.allow_uploads === true || row.allow_uploads === 1,
    delivery_method: row.delivery_method === 'email' ? 'email' : 'link',
    upload_token: row.upload_token || null,
    upload_expires_at: row.upload_expires_at || null,
    // Requests only: this request's own files-per-upload limit, or null when
    // it follows the global default (issue 1914).
    max_files_per_upload: request ? normalizeMaxFiles(row.max_files_per_upload) : null,
    created_at: row.created_at,
    updated_at: row.updated_at,
    status: computeStatus(row),
    // Exactly one of these is real. A request's primary link is the 64-hex
    // token on the upload route; the short code is the same page reached by a
    // code someone can read down a phone.
    download_url: request ? null : `/transfer/${row.token}`,
    upload_url: request ? `/transfer-upload/${row.token}` : null,
    upload_code: request && row.upload_token ? row.upload_token : null,
    upload_code_url: request && row.upload_token ? `/transfer-upload/${row.upload_token}` : null,
  };
}

/** Full detail: transfer + its files (with photo/event info) + client uploads. */
async function getTransfer(id) {
  const row = await db('transfers').where({ id }).first();
  if (!row) return null;

  const files = await db('transfer_files')
    .modify(joinLivePhotos, 'photos.id', 'transfer_files.photo_id')
    .join('events', 'events.id', 'photos.event_id')
    .where('transfer_files.transfer_id', id)
    .orderBy('transfer_files.sort_order', 'asc')
    .orderBy('transfer_files.id', 'asc')
    .select(
      'transfer_files.id as file_id',
      'transfer_files.sort_order',
      'photos.id as photo_id',
      'photos.filename',
      'photos.original_filename',
      'photos.type',
      'photos.size_bytes',
      'photos.event_id',
      'events.event_name',
      'events.slug as event_slug',
      ...ADMIN_THUMBNAIL_COLUMNS,
    );

  const uploads = await db('transfer_uploads')
    .where('transfer_id', id)
    .orderBy('uploaded_at', 'desc')
    .select('id', 'original_filename', 'size_bytes', 'mime_type', 'uploader_ip', 'uploaded_at');

  // Admin-uploaded deliverable files (no photo/event — the operator's own bytes).
  const extraFiles = await db('transfer_extra_files')
    .where('transfer_id', id)
    .orderBy('sort_order', 'asc')
    .orderBy('id', 'asc')
    .select('id', 'original_filename', 'size_bytes', 'mime_type', 'created_at');

  const recipients = await db('transfer_recipients')
    .where('transfer_id', id)
    .orderBy('id', 'asc')
    .select('id', 'email', 'last_sent_at');

  // What the upload page will be told, so the admin sees the number in force
  // whether or not this request overrides the default.
  const effectiveLimit = normalizeKind(row.kind) === KIND_REQUEST
    ? effectiveMaxFiles(row, await getTransferUploadPolicy()) : null;

  return {
    ...serializeTransfer(row),
    effective_max_files_per_upload: effectiveLimit,
    file_count: files.length + extraFiles.length,
    upload_count: uploads.length,
    extra_files: extraFiles.map((f) => ({
      id: f.id,
      filename: f.original_filename,
      size_bytes: f.size_bytes == null ? null : Number(f.size_bytes),
      mime_type: f.mime_type,
    })),
    // held: the ready mail waits for a downloadable file (issue 2061).
    recipients: recipients.map((r) => ({
      id: r.id, email: r.email, last_sent_at: r.last_sent_at || null, held: r.last_sent_at == null,
    })),
    files: files.map((f) => ({
      file_id: f.file_id,
      photo_id: f.photo_id,
      filename: f.original_filename || f.filename,
      type: f.type,
      size_bytes: f.size_bytes == null ? null : Number(f.size_bytes),
      event_id: f.event_id,
      event_name: f.event_name,
      event_slug: f.event_slug,
      // Admin picker previews thumbnails via the existing admin photo
      // endpoint, versioned like the photo grid's (issue 2276).
      thumbnail_url: adminThumbnailUrl(f.event_id, { ...f, id: f.photo_id }),
    })),
    uploads: uploads.map((u) => ({ ...u, size_bytes: u.size_bytes == null ? null : Number(u.size_bytes) })),
  };
}

/** Minimal row for the ownership guard: { id, created_by } or undefined. */
async function getTransferOwner(id) {
  return db('transfers').where({ id }).whereNull('deleted_at').first('id', 'created_by');
}

async function updateTransfer(id, fields) {
  const row = await db('transfers').where({ id }).first();
  if (!row) return null;

  const update = { updated_at: new Date() };
  if (fields.title !== undefined) update.title = String(fields.title || '').slice(0, 255);
  if (fields.message !== undefined) update.message = fields.message || null;
  if (fields.maxDownloads !== undefined) {
    const cap = Number(fields.maxDownloads);
    update.max_downloads = Number.isFinite(cap) && cap > 0 ? cap : null;
  }
  if (fields.graceDays !== undefined) {
    const grace = Number(fields.graceDays);
    if (Number.isFinite(grace) && grace >= 0) update.grace_days = grace;
  }
  if (fields.expiresAt !== undefined) {
    update.expires_at = new Date(fields.expiresAt);
  } else if (fields.expiresInDays !== undefined) {
    const days = Number(fields.expiresInDays);
    if (Number.isFinite(days) && days > 0) {
      update.expires_at = new Date(Date.now() + days * DAY_MS);
    }
  }
  // null clears the override, so the request follows the global default again.
  if (fields.maxFilesPerUpload !== undefined && normalizeKind(row.kind) === KIND_REQUEST) {
    update.max_files_per_upload = normalizeMaxFiles(fields.maxFilesPerUpload);
  }
  if (fields.isActive !== undefined) {
    update.is_active = formatBoolean(!!fields.isActive);
    // Re-activating clears the retention clock; disabling starts it.
    if (fields.isActive) {
      update.disabled_at = null;
      update.admin_notified_at = null;
    } else if (!row.disabled_at) {
      update.disabled_at = new Date();
    }
  }

  await db('transfers').where({ id }).update(update);
  return getTransfer(id);
}

async function deleteTransfer(id) {
  const row = await db('transfers').where({ id }).first();
  if (!row) return false;
  await removeUploadedFiles(id);
  await removeExtraFiles(id);
  // transfer_files / transfer_uploads / transfer_downloads / transfer_extra_files
  // / transfer_recipients cascade on the FK, but we delete explicitly too so the
  // feature works even where SQLite FK enforcement is off.
  await db('transfer_files').where({ transfer_id: id }).del();
  await db('transfer_uploads').where({ transfer_id: id }).del();
  await db('transfer_downloads').where({ transfer_id: id }).del();
  await db('transfer_extra_files').where({ transfer_id: id }).del();
  await db('transfer_recipients').where({ transfer_id: id }).del();
  await db('transfers').where({ id }).del();
  return true;
}

async function addFiles(transferId, photoIds, admin) {
  const ids = [...new Set((photoIds || []).map((n) => parseInt(n, 10)).filter(Boolean))];
  if (!ids.length) return getTransfer(transferId);

  // Only photos whose event the caller owns (ownership implies existence).
  // Without this a scoped admin could bundle any event's originals and hand
  // them out through the public download token — every ownership control
  // bypassed. Mirrors the GHSA-wrg5 fix pattern.
  const ownedIds = await filterOwnedPhotoIds(admin, ids);
  const validIds = new Set(ownedIds);

  // Skip photos already attached (the unique index would reject them anyway).
  const already = await db('transfer_files')
    .where('transfer_id', transferId)
    .whereIn('photo_id', ids)
    .select('photo_id');
  const alreadySet = new Set(already.map((r) => r.photo_id));

  const maxOrderRow = await db('transfer_files')
    .where('transfer_id', transferId)
    .max('sort_order as max')
    .first();
  let order = (maxOrderRow && Number(maxOrderRow.max)) || 0;

  const now = new Date().toISOString();
  const rows = ids
    .filter((pid) => validIds.has(pid) && !alreadySet.has(pid))
    .map((pid) => {
      order += 1;
      return { transfer_id: transferId, photo_id: pid, sort_order: order, created_at: now };
    });

  if (rows.length) {
    // In chunks (issue 2751): one multi-row insert compiles on SQLite to
    // INSERT ... SELECT ... UNION ALL, capped at 500 terms, and the routes
    // accept up to 5,000 photos. Sized as the portable import sizes its
    // batches. One transaction keeps it all-or-nothing, as the single insert
    // was; nothing in it touches the global db.
    const perChunk = Math.min(MAX_BATCH_ROWS, Math.floor(MAX_BATCH_BINDINGS / Object.keys(rows[0]).length));
    await db.transaction(async (trx) => {
      for (let i = 0; i < rows.length; i += perChunk) {
        await trx('transfer_files').insert(rows.slice(i, i + perChunk));
      }
      await trx('transfers').where({ id: transferId }).update({ updated_at: now });
    });
  }
  return getTransfer(transferId);
}

async function removeFile(transferId, fileId) {
  await db('transfer_files').where({ id: fileId, transfer_id: transferId }).del();
  await db('transfers').where({ id: transferId }).update({ updated_at: new Date() });
  return getTransfer(transferId);
}

/**
 * Issue (or re-issue) the short read-aloud upload code for a request.
 *
 * Pre-257 this turned an upload channel on for any transfer. There is no such
 * thing now — a request is born with uploads open and its 64-hex `token` is the
 * link — so this only manages the optional short code, and refuses on a send.
 * Passing `{ rotate: true }` replaces a code that has leaked.
 */
async function enableUploadCode(transferId, { rotate = false } = {}) {
  const row = await db('transfers').where({ id: transferId }).first();
  if (!row) return null;
  if (!isRequestRow(row)) return { error: 'NOT_A_REQUEST' };
  const keepExisting = row.upload_token && !rotate;
  await db('transfers').where({ id: transferId }).update({
    allow_uploads: formatBoolean(true),
    upload_token: keepExisting ? row.upload_token : await generateUniqueUploadToken(),
    updated_at: new Date(),
  });
  return getTransfer(transferId);
}

/**
 * Withdraw the short code. The request stays open on its 64-hex link —
 * `allow_uploads` is what a request IS, so it is not cleared here; closing a
 * request for good is `updateTransfer({ isActive: false })`.
 */
async function disableUploadCode(transferId) {
  const row = await db('transfers').where({ id: transferId }).first();
  if (!row) return null;
  if (!isRequestRow(row)) return { error: 'NOT_A_REQUEST' };
  await db('transfers').where({ id: transferId }).update({
    upload_token: null,
    updated_at: new Date(),
  });
  return getTransfer(transferId);
}

// ---------------------------------------------------------------------------
// Public lookups (token-authenticated)
// ---------------------------------------------------------------------------

/**
 * Resolve a recipient DOWNLOAD token. Filtered to sends: a request's token
 * addresses the same column but must never open a download, so handing a
 * request link to /transfer/:token is an ordinary 404.
 */
async function getTransferByToken(token) {
  return db('transfers')
    .where({ token, kind: KIND_SEND })
    .whereNull('deleted_at')
    .first();
}

/**
 * Resolve the 64-hex REQUEST token — the primary link on a request. Filtered to
 * requests for the same reason in reverse: a send's download token must not
 * open an upload page.
 */
async function getRequestByToken(token) {
  return db('transfers')
    .where({ token, kind: KIND_REQUEST })
    .whereNull('deleted_at')
    .first();
}

/**
 * Resolve the short read-aloud upload code. Also request-only — post-257 no
 * send row carries an `upload_token` at all, but filtering here means a stray
 * legacy row can't reopen the old combined behaviour.
 */
async function getTransferByUploadToken(uploadToken) {
  return db('transfers')
    .where({ upload_token: uploadToken, kind: KIND_REQUEST })
    .whereNull('deleted_at')
    .first();
}

/**
 * Recipient-facing projection — filenames + sizes only. The download page has
 * NO thumbnails by design, so we deliberately don't expose any image URLs.
 */
async function getPublicView(transfer) {
  const files = await wherePhotoProcessed(db('transfer_files')
    .modify(joinLivePhotos, 'photos.id', 'transfer_files.photo_id'))
    .where('transfer_files.transfer_id', transfer.id)
    .orderBy('transfer_files.sort_order', 'asc')
    .orderBy('transfer_files.id', 'asc')
    .select(
      'transfer_files.id as file_id',
      'photos.filename',
      'photos.original_filename',
      'photos.size_bytes',
    );

  const extraFiles = await db('transfer_extra_files')
    .where('transfer_id', transfer.id)
    .orderBy('sort_order', 'asc')
    .orderBy('id', 'asc')
    .select('id', 'original_filename', 'size_bytes');

  const useOriginal = await getUseOriginalFilenames();
  const totalBytes = files.reduce((sum, f) => sum + (Number(f.size_bytes) || 0), 0)
    + extraFiles.reduce((sum, f) => sum + (Number(f.size_bytes) || 0), 0);

  // Public file ids are prefixed so the single-file route knows which table to
  // read: `p<id>` = a referenced gallery photo, `x<id>` = an admin-uploaded file.
  const photoEntries = files.map((f) => ({
    file_id: `p${f.file_id}`,
    filename: (useOriginal && f.original_filename) ? f.original_filename : f.filename,
    size_bytes: Number(f.size_bytes) || null,
  }));
  const extraEntries = extraFiles.map((f) => ({
    file_id: `x${f.id}`,
    filename: f.original_filename,
    size_bytes: Number(f.size_bytes) || null,
  }));

  return {
    title: transfer.title || 'Transfer',
    message: transfer.message || null,
    expires_at: transfer.expires_at,
    file_count: files.length + extraFiles.length,
    total_bytes: totalBytes,
    downloads_remaining: downloadsRemaining(transfer),
    files: [...photoEntries, ...extraEntries],
  };
}

/**
 * Whether a transfer can currently be downloaded. Returns a reason code so the
 * route can map it to a clean 403/410.
 */
function assertDownloadable(transfer) {
  if (!transfer || transfer.deleted_at) return { ok: false, code: 'NOT_FOUND', status: 404 };
  // Defence in depth behind getTransferByToken's kind filter: a request holds
  // received files that belong to the admin, never to whoever has the link.
  if (isRequestRow(transfer)) return { ok: false, code: 'NOT_FOUND', status: 404 };
  const isActive = transfer.is_active === true || transfer.is_active === 1;
  if (!isActive) return { ok: false, code: 'TRANSFER_DISABLED', status: 410 };
  // Fail closed: an absent or unparseable expiry is expired, not eternal.
  if (!stillInFuture(transfer.expires_at)) {
    return { ok: false, code: 'TRANSFER_EXPIRED', status: 410 };
  }
  const remaining = downloadsRemaining(transfer);
  if (remaining !== null && remaining <= 0) {
    return { ok: false, code: 'DOWNLOAD_LIMIT_REACHED', status: 410 };
  }
  return { ok: true };
}

/**
 * Claim one download before anything is streamed. The count and the cap are
 * compared in the same UPDATE, so concurrent requests cannot all pass a cap
 * they read from the same snapshot. Returns false when the link is disabled or
 * its cap is used up; the caller answers 410 without streaming. A claimed
 * download counts even if the client disconnects mid-stream, which is the
 * "disable after N downloads" intent.
 */
async function claimDownload(transfer, { kind = 'all', ip = null } = {}) {
  const claimed = await db('transfers')
    .where({ id: transfer.id, is_active: formatBoolean(true) })
    .whereNull('deleted_at')
    .andWhere((q) => q.whereNull('max_downloads')
      .orWhere('max_downloads', '<=', 0)
      .orWhere('download_count', '<', db.ref('max_downloads')))
    .increment('download_count', 1);
  if (!claimed) return false;
  await db('transfer_downloads').insert({
    transfer_id: transfer.id,
    kind,
    photo_id: null,
    ip,
    downloaded_at: new Date(),
  });

  const cap = Number(transfer.max_downloads) || 0;
  if (cap > 0) {
    // Evaluate the cap against the freshly-incremented persisted count, not the
    // stale in-memory `transfer.download_count` — two concurrent downloads
    // reading the same snapshot would otherwise both think they're under the
    // cap and blow past it. The disable is idempotent, so a double-trip here is
    // harmless.
    const fresh = await db('transfers').where({ id: transfer.id })
      .first('download_count', 'is_active');
    const count = Number(fresh && fresh.download_count) || 0;
    const stillActive = fresh && (fresh.is_active === true || fresh.is_active === 1);
    if (count >= cap && stillActive) {
      // Cap reached — disable and start the retention clock.
      await db('transfers').where({ id: transfer.id }).update({
        is_active: formatBoolean(false),
        disabled_at: new Date(),
        updated_at: new Date(),
      });
    }
  }
  return true;
}

// ---------------------------------------------------------------------------
// ZIP building — cross-event, originals only
// ---------------------------------------------------------------------------

/**
 * Load the ordered photos for a transfer, each joined to its event. Like every
 * recipient-facing read here, only photos the background worker has finished:
 * one still processing (or failed) is left out until it completes, as the
 * gallery leaves it out of its list and its downloads.
 */
async function loadTransferPhotos(transferId) {
  const rows = await wherePhotoProcessed(db('transfer_files')
    .modify(joinLivePhotos, 'photos.id', 'transfer_files.photo_id'))
    .join('events', 'events.id', 'photos.event_id')
    .where('transfer_files.transfer_id', transferId)
    .orderBy('transfer_files.sort_order', 'asc')
    .orderBy('transfer_files.id', 'asc')
    .select(
      'photos.*',
      'events.slug as event_slug',
      'events.event_name as event_name',
      'events.source_mode as event_source_mode',
      'events.external_path as event_external_path',
    );
  return rows;
}

function setTransferZipHeaders(res, archiveName) {
  // A ZIP we built ourselves, so the type is known rather than echoed — but it
  // still carries the same nosniff/sandbox guarantees as every other transfer
  // download, and an RFC 6266 disposition so a title with umlauts survives.
  res.setHeader('Content-Type', 'application/zip');
  res.setHeader('Content-Disposition', buildContentDisposition(archiveName));
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Content-Security-Policy', 'default-src \'none\'; sandbox');
}

function openTransferArchive(res, { archiveName, transferId, errorContext }) {
  setTransferZipHeaders(res, archiveName);

  // Reads go through the archive stream guard: two open at a time instead of
  // one S3 body per file parked behind archiver, and a disconnect releases
  // what is open instead of leaving it on a pooled socket (issue 2130).
  const archive = archiver('zip', { zlib: { level: 5 } });
  let stopped = false;
  // Every way out releases the open reads; abort() throws if archiver has
  // already torn itself down.
  const stop = () => {
    stopped = true;
    guard.destroyAll();
    archive.unpipe(res);
    try { archive.abort(); } catch (_) { /* already aborted */ }
    // Keep the aborted archive flowing, or the entry it was compressing
    // never ends and its file stays open (as the gallery ZIP routes do).
    archive.resume();
  };
  const fail = (err) => {
    if (stopped) return;
    logger.error(errorContext, { transferId, error: err.message });
    stop();
    try { res.destroy(err); } catch (_) { /* noop */ }
  };
  const guard = createArchiveStreamGuard({ onFatalError: fail });
  archive.on('error', fail);
  res.on('close', () => { if (!res.writableFinished && !stopped) stop(); });
  archive.pipe(res);

  return { archive, guard, isStopped: () => stopped };
}

/**
 * Stream a ZIP of a transfer's ORIGINAL files to `res`. Mirrors the gallery
 * download-selected loop but spans events: each photo carries its own event
 * fields (aliased above) so the resolver gets the right event. Photos are
 * grouped into per-event subfolders to keep same-named files apart.
 *
 * Returns the number of files successfully appended.
 */
async function streamTransferArchive(transfer, res) {
  // Edited photos go out as their edited render, drawn with
  // their entry below so a missing one never holds back the first bytes.
  const photos = await loadTransferPhotos(transfer.id);

  // Left while the rows were being read: 'close' has fired already and will
  // not fire again for the listener below (issue 2130).
  if (res.destroyed) return 0;

  const archiveName = `${sanitizeForZipEntry(transfer.title || 'transfer') || 'transfer'}.zip`;
  const storage = getStorage();
  const useFastZip = canUseFastZipWriter() && isLocalStorageUnstubbed(storage);
  let zipStream = null;
  let archive = null;
  let guard = null;
  let isStopped;

  if (useFastZip) {
    setTransferZipHeaders(res, archiveName);
    zipStream = createZipStream(res, {
      options: { level: 5 },
      onError: (err) => {
        logger.error('transferService: archive error', { transferId: transfer.id, error: err.message });
        try { res.destroy(err); } catch (_) { /* noop */ }
      },
    });
  }
  if (zipStream) {
    isStopped = () => zipStream.isStopped();
  } else {
    ({ archive, guard, isStopped } = openTransferArchive(res, {
      archiveName,
      transferId: transfer.id,
      errorContext: 'transferService: archive error',
    }));
  }

  const useOriginal = await getUseOriginalFilenames();
  const entryNames = getZipEntryNames(photos.map(photoEdits.namedAsDelivered), useOriginal);
  // The studio's zone for a video's instant (issue 2705), read once.
  const timeZone = await getInstanceTimeZone();
  const multiEvent = new Set(photos.map((p) => p.event_id)).size > 1;

  let appended = 0;
  try {
    for (let i = 0; i < photos.length; i += 1) {
      if (isStopped()) break;
      if (zipStream && !await zipStream.room()) break;
      // One whose edit cannot be rendered is skipped, never shipped as its original.
      const photo = await photoEdits.deliveredForArchive(photos[i]);
      if (isStopped()) break;
      if (!photo) continue;
      const event = {
        id: photo.event_id,
        slug: photo.event_slug,
        source_mode: photo.event_source_mode,
        external_path: photo.event_external_path,
      };
      let name = entryNames[i] || `photo-${photo.id}.jpg`;
      // Only foldered when the transfer actually spans multiple events, so a
      // single-event transfer stays flat.
      if (multiEvent) {
        const folder = sanitizeForZipEntry(photo.event_name || photo.event_slug || `event-${photo.event_id}`);
        name = `${folder}/${name}`;
      }
      try {
        const storageKey = resolvePhotoStorageKey(event, photo);
        const localPath = storageKey
          ? resolveLocalStorageFile(storage, storageKey)
          : resolvePhotoFilePath(event, photo);
        if (storageKey && storage.kind() === 'local') {
          const srcStat = await storage.stat(storageKey);
          if (!srcStat) throw new Error(`Photo missing in storage: ${storageKey}`);
        } else if (!storageKey && !fs.existsSync(localPath)) {
          throw new Error('Photo file missing on disk');
        }

        if (zipStream) {
          if (!localPath) throw new Error('Photo file missing on disk');
          if (isStopped()) break;
          zipStream.addFile(name, localPath, await zipEntryDateFor(photo, timeZone));
        } else if (storageKey) {
          if (!await guard.acquire()) break;
          const stream = await storage.get(storageKey);
          // Listen first: the download may have ended during the await, and a
          // lazy read destroyed unread can still fail to open.
          stream.on('error', () => {});
          if (isStopped()) {
            stream.destroy();
            break;
          }
          archive.append(guard.track(stream), { name, date: await zipEntryDateFor(photo, timeZone) });
        } else {
          archive.file(localPath, { name, date: await zipEntryDateFor(photo, timeZone) });
        }
        appended += 1;
      } catch (err) {
        logger.warn('transferService: skipping photo in transfer archive', {
          transferId: transfer.id, photoId: photo.id, error: err.message,
        });
      }
    }

    // Admin-uploaded deliverable files. Foldered under files/ only when the
    // transfer also spans multiple events, to match the photo foldering above.
    const extraFiles = await loadTransferExtraFiles(transfer.id);
    const usedNames = new Set();
    for (const extra of extraFiles) {
      if (isStopped()) break;
      if (zipStream && !await zipStream.room()) break;
      let base = sanitizeForZipEntry(extra.original_filename) || `file-${extra.id}`;
      if (usedNames.has(base)) base = `${extra.id}-${base}`; // keep same-named uploads apart
      usedNames.add(base);
      const name = multiEvent ? `files/${base}` : base;
      try {
        const srcStat = storage.kind() === 'local' ? await storage.stat(extra.stored_path) : true;
        if (!srcStat) throw new Error(`Extra file missing in storage: ${extra.stored_path}`);
        if (zipStream) {
          const localPath = resolveLocalStorageFile(storage, extra.stored_path);
          if (!localPath) throw new Error(`Extra file path unavailable: ${extra.stored_path}`);
          if (isStopped()) break;
          zipStream.addFile(name, localPath);
        } else {
          if (!await guard.acquire()) break;
          const stream = await storage.get(extra.stored_path);
          stream.on('error', () => {});
          if (isStopped()) {
            stream.destroy();
            break;
          }
          archive.append(guard.track(stream), { name });
        }
        appended += 1;
      } catch (err) {
        logger.warn('transferService: skipping extra file in transfer archive', {
          transferId: transfer.id, extraId: extra.id, error: err.message,
        });
      }
    }

    if (isStopped()) return appended;
    if (zipStream) {
      await zipStream.finalize();
      return appended;
    }
  } catch (err) {
    if (zipStream) zipStream.abort();
    throw err;
  }
  // finalize() settles on the archive's end or error, and an aborted archive
  // may emit neither; the response closing ends the wait too.
  const finalized = archive.finalize();
  finalized.catch(() => {}); // reported through fail()
  await Promise.race([finalized, new Promise((resolve) => res.once('close', resolve))]);
  return appended;
}

// Windows also ignores spaces before the extension here, and counts the
// superscript digits as device numbers.
const WINDOWS_RESERVED_NAME = /^(con|prn|aux|nul|com[0-9\u00b9\u00b2\u00b3]|lpt[0-9\u00b9\u00b2\u00b3])\s*(\.|$)/i;

// The longest file name common file systems accept, in bytes.
const MAX_FILENAME_BYTES = 255;

/**
 * `prefix` + `name`, shortened to fit a file name: a name that is already at
 * the limit would otherwise leave the ZIP with an entry that cannot be
 * unpacked (ENAMETOOLONG). The stem gives way, whole characters at a time,
 * and the extension stays.
 */
function prefixedZipName(prefix, name) {
  if (Buffer.byteLength(prefix + name) <= MAX_FILENAME_BYTES) return prefix + name;
  const ext = path.extname(name);
  const extension = Buffer.byteLength(ext) <= 32 ? ext : '';
  const stem = Array.from(name.slice(0, name.length - extension.length));
  while (stem.length > 1 && Buffer.byteLength(prefix + stem.join('') + extension) > MAX_FILENAME_BYTES) stem.pop();
  // Cutting can leave a dot or space at the end, which Windows drops again.
  return (prefix + stem.join('') + extension).replace(/[. ]+$/, '');
}

/**
 * Stream a ZIP of everything a client sent through a file request to `res`
 * (issue 1914): every upload round, oldest first, under the name the client
 * gave each file. A name already taken gets the upload's id in front, and a
 * counter if even that is taken. Names are compared the way a case-insensitive,
 * normalising file system (macOS, Windows) would see them, so the archive
 * unpacks intact there too: "a.JPG" and "A.jpg" clash, and so do the composed
 * and decomposed spellings of "Müller.jpg".
 *
 * The bytes are stored exactly as received and are not opened here either.
 *
 * Reads go through the archive stream guard: two open at a time rather than
 * one per file, a source that fails while still queued ends the download
 * instead of the process, and a cancelled download releases what it holds.
 *
 * Returns the number of files appended.
 */
async function streamUploadsArchive(transfer, res) {
  const uploads = await db('transfer_uploads')
    .where('transfer_id', transfer.id)
    .orderBy('uploaded_at', 'asc')
    .orderBy('id', 'asc')
    .select('id', 'original_filename', 'stored_path');

  // Cancelled while the rows were being read: 'close' has fired already and
  // will not fire again for the listener below, so nothing would ever release
  // the reads opened from here on.
  if (res.destroyed) return 0;

  const archiveName = `${sanitizeForZipEntry(transfer.title || 'uploads') || 'uploads'}.zip`;
  const storage = getStorage();
  const useFastZip = canUseFastZipWriter() && isLocalStorageUnstubbed(storage);
  let zipStream = null;
  let archive = null;
  let guard = null;
  let isStopped;

  if (useFastZip) {
    setTransferZipHeaders(res, archiveName);
    zipStream = createZipStream(res, {
      options: { level: 5 },
      onError: (err) => {
        logger.error('transferService: uploads archive error', { transferId: transfer.id, error: err.message });
        try { res.destroy(err); } catch (_) { /* noop */ }
      },
    });
  }
  if (zipStream) {
    isStopped = () => zipStream.isStopped();
  } else {
    ({ archive, guard, isStopped } = openTransferArchive(res, {
      archiveName,
      transferId: transfer.id,
      errorContext: 'transferService: uploads archive error',
    }));
  }

  const usedNames = new Set();
  let appended = 0;
  try {
    for (const upload of uploads) {
      // As it will exist once unpacked: Windows drops trailing dots and spaces
      // ("report.pdf." lands on "report.pdf"), and no file system takes a name
      // over the byte limit, duplicate or not.
      let cleaned = sanitizeForZipEntry(upload.original_filename).replace(/[. ]+$/, '');
      // Device names to Windows whatever the extension: such an entry cannot be
      // unpacked there.
      if (WINDOWS_RESERVED_NAME.test(cleaned)) cleaned = `_${cleaned}`;
      const base = prefixedZipName('', cleaned || `file-${upload.id}`);
      // Upper- then lower-cased, which folds the letters a plain lowercase
      // keeps apart ("σ" and final "ς", "ß" and "ss") the way a
      // case-insensitive file system does.
      const seenAs = (candidate) => candidate.normalize('NFC').toUpperCase().toLowerCase();
      let name = base;
      for (let attempt = 1; usedNames.has(seenAs(name)); attempt += 1) {
        name = prefixedZipName(attempt === 1 ? `${upload.id}-` : `${upload.id}-${attempt}-`, base);
      }
      usedNames.add(seenAs(name));
      if (zipStream) {
        if (isStopped()) break;
        if (!await zipStream.room()) break;
        try {
          const srcStat = await storage.stat(upload.stored_path);
          if (!srcStat) throw new Error(`Upload missing in storage: ${upload.stored_path}`);
          const localPath = resolveLocalStorageFile(storage, upload.stored_path);
          if (!localPath) throw new Error(`Upload path unavailable: ${upload.stored_path}`);
          if (isStopped()) break;
          zipStream.addFile(name, localPath);
          appended += 1;
        } catch (err) {
          logger.warn('transferService: skipping upload in uploads archive', {
            transferId: transfer.id, uploadId: upload.id, error: err.message,
          });
        }
        continue;
      }
      if (!await guard.acquire()) break;
      try {
        const srcStat = storage.kind() === 'local' ? await storage.stat(upload.stored_path) : true;
        if (!srcStat) throw new Error(`Upload missing in storage: ${upload.stored_path}`);
        const source = await storage.get(upload.stored_path);
        // The download may have ended during either await. The guard destroys
        // a source handed to it after that without listening to it, and a lazy
        // read that then fails to open (the file was deleted meanwhile) would
        // be an error nobody handles. So: listen first, then stop here.
        source.on('error', () => {});
        if (isStopped()) {
          source.destroy();
          break;
        }
        archive.append(guard.track(source), { name });
        appended += 1;
      } catch (err) {
        logger.warn('transferService: skipping upload in uploads archive', {
          transferId: transfer.id, uploadId: upload.id, error: err.message,
        });
      }
    }

    if (isStopped()) return appended;
    if (zipStream) {
      await zipStream.finalize();
      return appended;
    }
  } catch (err) {
    if (zipStream) zipStream.abort();
    throw err;
  }
  // finalize() settles on the archive's end or error, and an aborted archive
  // may emit neither; the response closing ends the wait too.
  const finalized = archive.finalize();
  finalized.catch(() => {}); // reported through fail()
  await Promise.race([finalized, new Promise((resolve) => res.once('close', resolve))]);
  return appended;
}

/**
 * How many files the recipient can download right now: finished photos (the
 * set getPublicView lists and the ZIP holds) plus admin-uploaded files.
 */
async function countRecipientFiles(transferId) {
  const photoRow = await wherePhotoProcessed(db('transfer_files')
    .modify(joinLivePhotos, 'photos.id', 'transfer_files.photo_id'))
    .where('transfer_files.transfer_id', transferId)
    .count('* as c').first();
  const extraRow = await db('transfer_extra_files').where('transfer_id', transferId).count('* as c').first();
  return (Number(photoRow?.c) || 0) + (Number(extraRow?.c) || 0);
}

/** Load the admin-uploaded deliverable files for a transfer, in order. */
async function loadTransferExtraFiles(transferId) {
  return db('transfer_extra_files')
    .where('transfer_id', transferId)
    .orderBy('sort_order', 'asc')
    .orderBy('id', 'asc')
    .select('id', 'original_filename', 'stored_path', 'size_bytes', 'mime_type');
}

/**
 * Run the caller's pre-stream check (the download claim) for a source that is
 * already open. A refused claim or a claim that throws (a failed DB write)
 * closes the source, so it never holds a file descriptor or S3 connection.
 */
async function allowStream(beforeStream, openStream) {
  if (!beforeStream) return true;
  const close = () => {
    if (openStream && typeof openStream.destroy === 'function') openStream.destroy();
  };
  let allowed;
  try {
    allowed = await beforeStream();
  } catch (err) {
    close();
    throw err;
  }
  if (!allowed) close();
  return Boolean(allowed);
}

/**
 * Stream a single ORIGINAL file from a transfer to `res`. Returns false when
 * the file id isn't part of this transfer or the bytes are missing.
 */
async function streamTransferFile(transfer, rawFileId, res, { beforeStream = null } = {}) {
  // Public file ids are prefixed (see getPublicView): `p<id>` = referenced
  // gallery photo, `x<id>` = admin-uploaded file. Tolerate a bare number as a
  // photo id for safety.
  const idStr = String(rawFileId || '');
  const prefix = /^[a-z]/i.test(idStr) ? idStr[0].toLowerCase() : 'p';
  const numId = parseInt(/^[a-z]/i.test(idStr) ? idStr.slice(1) : idStr, 10);
  if (!Number.isFinite(numId) || numId <= 0) return false;

  if (prefix === 'x') {
    return streamTransferExtraFile(transfer, numId, res, { beforeStream });
  }

  const row = await wherePhotoProcessed(db('transfer_files')
    .modify(joinLivePhotos, 'photos.id', 'transfer_files.photo_id'))
    .join('events', 'events.id', 'photos.event_id')
    .where('transfer_files.transfer_id', transfer.id)
    .where('transfer_files.id', numId)
    .select(
      'photos.*',
      'events.slug as event_slug',
      'events.source_mode as event_source_mode',
      'events.external_path as event_external_path',
    )
    .first()
    // An edited photo goes out as its edited render.
    // A HEAD request never starts a render.
    .then((found) => photoEdits.deliveredPhoto(found, { headOnly: res.req?.method === 'HEAD' }));
  if (!row) return false;

  const event = {
    id: row.event_id,
    slug: row.event_slug,
    source_mode: row.event_source_mode,
    external_path: row.event_external_path,
  };
  const useOriginal = await getUseOriginalFilenames();
  const [name] = getZipEntryNames([row], useOriginal);
  const filename = name || row.filename || `photo-${row.id}.jpg`;

  // Resolve + verify the source exists BEFORE writing any response header, so a
  // missing file yields a clean 404 rather than a truncated 200. The joined row
  // carries photos.* (path / source_origin / external_relpath), so it is a
  // valid photo object for the resolver as-is.
  const storage = getStorage();
  const storageKey = resolvePhotoStorageKey(event, row);
  let source; // { type: 'stream' | 'file', value }
  if (storageKey) {
    if (storage.kind() === 'local') {
      const srcStat = await storage.stat(storageKey);
      if (!srcStat) return false;
    }
    source = { type: 'stream', value: await storage.get(storageKey) };
  } else {
    const abs = resolvePhotoFilePath(event, row);
    if (!fs.existsSync(abs)) return false;
    source = { type: 'file', value: abs };
  }
  // The file exists: let the caller claim the download before any byte goes
  // out. A refused claim leaves the response untouched.
  if (!(await allowStream(beforeStream, source.type === 'stream' ? source.value : null))) return false;

  setAttachmentHeaders(res, filename, row.mime_type);
  // Through the helper, never a bare pipe: the local read stream opens lazily
  // and an S3 body can drop mid-transfer, and a source 'error' with no
  // listener is an uncaught throw that ends the process. This route is
  // public, so that would be an unauthenticated crash.
  const body = source.type === 'stream' ? source.value : fs.createReadStream(source.value);
  pipeStreamToResponse(body, res, { context: `transfer ${transfer.id} photo ${row.id}` });
  return true;
}

/** Stream a single admin-uploaded deliverable file from storage to `res`. */
async function streamTransferExtraFile(transfer, extraId, res, { beforeStream = null } = {}) {
  const row = await db('transfer_extra_files')
    .where({ id: extraId, transfer_id: transfer.id })
    .first();
  if (!row) return false;

  const storage = getStorage();
  if (storage.kind() === 'local') {
    const srcStat = await storage.stat(row.stored_path);
    if (!srcStat) return false;
  }
  const stream = await storage.get(row.stored_path);
  if (!(await allowStream(beforeStream, stream))) return false;
  setAttachmentHeaders(res, row.original_filename, row.mime_type);
  pipeStreamToResponse(stream, res, { context: `transfer ${transfer.id} extra file ${row.id}` });
  return true;
}

// ---------------------------------------------------------------------------
// Admin-uploaded deliverable files
// ---------------------------------------------------------------------------

/** Record an admin-uploaded deliverable file (bytes already written to storage). */
async function addExtraFile(transferId, { originalFilename, storedPath, sizeBytes, mimeType }) {
  const maxOrderRow = await db('transfer_extra_files')
    .where('transfer_id', transferId)
    .max('sort_order as max')
    .first();
  const order = ((maxOrderRow && Number(maxOrderRow.max)) || 0) + 1;
  const [id] = await db('transfer_extra_files').insert({
    transfer_id: transferId,
    original_filename: truncateSafely(originalFilename || 'file', 512),
    stored_path: storedPath,
    size_bytes: sizeBytes || null,
    // mime_type is varchar(100). A longer client-supplied type (they exist —
    // some Office types are 90+ characters and a bogus one can be anything)
    // fails the INSERT on PostgreSQL, after the bytes are already in storage.
    mime_type: mimeType ? truncateSafely(mimeType, 100) : null,
    sort_order: order,
    created_at: new Date(),
  }).returning('id');
  // The file is stored and recorded at this point. Failing it for a missed
  // timestamp would report a landed file as lost, and a retry would store it
  // twice.
  await db('transfers').where({ id: transferId }).update({ updated_at: new Date() }).catch((err) => {
    logger.warn('transferService: updated_at not bumped after adding a file', { transferId, error: err.message });
  });
  return typeof id === 'object' && id !== null ? id.id : id;
}

/** Remove one admin-uploaded deliverable file (row + bytes). */
async function removeExtraFile(transferId, extraId) {
  const row = await db('transfer_extra_files').where({ id: extraId, transfer_id: transferId }).first();
  if (!row) return getTransfer(transferId);
  try {
    await getStorage().delete(row.stored_path);
  } catch (err) {
    logger.warn('transferService: failed to delete extra file', {
      transferId, path: row.stored_path, error: err.message,
    });
  }
  await db('transfer_extra_files').where({ id: extraId, transfer_id: transferId }).del();
  await db('transfers').where({ id: transferId }).update({ updated_at: new Date() });
  return getTransfer(transferId);
}

/** Delete all admin-uploaded deliverable bytes for a transfer (hard delete). */
async function removeExtraFiles(transferId) {
  const rows = await db('transfer_extra_files').where({ transfer_id: transferId }).select('stored_path');
  const storage = getStorage();
  for (const r of rows) {
    if (!r.stored_path) continue;
    try {
      await storage.delete(r.stored_path);
    } catch (err) {
      logger.warn('transferService: failed to delete extra file', {
        transferId, path: r.stored_path, error: err.message,
      });
    }
  }
  try {
    if (storage.kind() === 'local') {
      const dir = storage.resolveLocalPath(extraFilesDirKey(transferId));
      if (fs.existsSync(dir)) fs.rmSync(dir, { recursive: true, force: true });
    }
  } catch (_) { /* noop */ }
}

// ---------------------------------------------------------------------------
// Email delivery
// ---------------------------------------------------------------------------

/**
 * Email the download link to one or more recipients and record them. Sending is
 * best-effort per address (a bad SMTP config must not fail the whole create);
 * `sendTemplateEmail` is required lazily to avoid a service-load cycle.
 *
 * While nothing is downloadable yet (every photo still processing, issue 2061)
 * no "ready" mail goes out: the recipients are recorded with no last_sent_at,
 * and sendHeldReadyEmails sends to them once the transfer has a file.
 *
 * `onlyUnsent` (the API v1 deliver, issue 2586) makes the call safe to retry
 * and to overlap: an address already mailed is skipped and left untouched
 * (reported in `already_sent`), every other address is claimed with a guarded
 * update before it is mailed so only one caller mails it, and an address
 * whose mail could not be sent goes back to unsent (reported in `failed`) so
 * the next call retries it. Off, an explicit call mails every address again:
 * the admin "Send again".
 *
 * `trackFailures` gives a send that mails everyone again (resend through the
 * API v1) the same failure bookkeeping: a failed address goes back to unsent
 * and is reported in `failed`, so it is not counted as delivered later.
 * onlyUnsent always does this. Both off is the admin path, unchanged.
 */
async function sendTransferEmails(transferId, emails, { onlyUnsent = false, trackFailures = false } = {}) {
  let clean = cleanEmails(emails);
  if (!clean.length) return { sent: 0, recipients: [], failed: [], already_sent: [] };

  const transfer = await db('transfers').where({ id: transferId }).first();
  if (!transfer) return { sent: 0, recipients: [], failed: [], already_sent: [] };

  // Read before the count: a held row that a finishing photo claims (and
  // mails) after the count must not be put back on hold below, or it is
  // claimed and mailed a second time.
  const before = await db('transfer_recipients')
    .where({ transfer_id: transferId }).whereIn('email', clean)
    .select('id', 'email', 'last_sent_at');
  let alreadySent = [];
  if (onlyUnsent) {
    // Neither mailed nor put back on hold below: they are not ours to touch.
    const mailed = new Set(before.filter((r) => r.last_sent_at != null).map((r) => r.email));
    alreadySent = clean.filter((e) => mailed.has(e));
    clean = clean.filter((e) => !mailed.has(e));
    if (!clean.length) return { sent: 0, recipients: [], failed: [], already_sent: alreadySent };
  }
  // An explicit send ends a hold for files still arriving (the page calls
  // this once they have, the admin's "Send again" any time). Only after the
  // snapshot above: while the hold stands no automatic path claims a held
  // row, so each one the snapshot shows held is claimed below by exactly one
  // sender — this one or a photo finishing — and mailed once.
  if (transfer.delivery_held_until != null) {
    await db('transfers').where({ id: transferId }).update({ delivery_held_until: null });
  }
  const fileCount = await countRecipientFiles(transferId);

  if (fileCount === 0) {
    for (const email of clean) {
      const existing = before.find((r) => r.email === email);
      if (existing) {
        if (existing.last_sent_at != null) {
          await db('transfer_recipients').where({ id: existing.id }).whereNotNull('last_sent_at')
            .update({ last_sent_at: null });
        }
      } else if (onlyUnsent) {
        // A held duplicate would be mailed once per row when a file lands.
        await recordUnsentRecipient(transferId, email);
      } else {
        await db('transfer_recipients').insert({
          transfer_id: transferId, email, created_at: new Date(), last_sent_at: null,
        });
      }
    }
    // A photo that finished between the count above and these rows found
    // nothing held, so ask once more.
    const late = await sendHeldReadyEmails(transferId);
    return { sent: late.sent, recipients: clean, held: late.sent === 0, failed: [], already_sent: alreadySent };
  }

  const vars = await readyEmailVars(transfer, fileCount);
  let sent = 0;
  const failed = [];
  for (const email of clean) {
    if (onlyUnsent) {
      if (!before.some((r) => r.email === email)) await recordUnsentRecipient(transferId, email);
      const stamp = await claimRecipient(transferId, email);
      if (stamp === null) continue; // another caller is mailing it, or has
      if (await sendReadyEmail(transferId, email, vars)) {
        sent += 1;
      } else {
        await releaseRecipient(transferId, email, stamp);
        failed.push(email);
      }
      continue;
    }
    // Record the recipient regardless of delivery so the detail panel shows who
    // it was addressed to (and a future resend has the list).
    // Decided from the snapshot read before the count, not a fresh read: a
    // held row a finishing photo claims meanwhile would otherwise look sent
    // and be mailed again here.
    const existing = before.find((r) => r.email === email);
    const stamp = new Date();
    if (existing && existing.last_sent_at == null) {
      // Held: claimed like sendHeldReadyEmails does, so a photo finishing
      // meanwhile does not mail it too. Lost means it is being sent already.
      const claimed = await db('transfer_recipients').where({ id: existing.id }).whereNull('last_sent_at')
        .update({ last_sent_at: stamp });
      if (claimed !== 1) continue;
    } else if (existing) {
      await db('transfer_recipients').where({ id: existing.id }).update({ last_sent_at: stamp });
    } else {
      await db('transfer_recipients').insert({
        transfer_id: transferId, email, created_at: new Date(), last_sent_at: stamp,
      });
    }
    if (await sendReadyEmail(transferId, email, vars)) {
      sent += 1;
    } else if (trackFailures) {
      await releaseRecipient(transferId, email, stamp);
      failed.push(email);
    }
  }
  return { sent, recipients: clean, failed, already_sent: alreadySent };
}

/**
 * The one recipient row for an address, created unsent when there is none.
 * transfer_recipients has no unique (transfer_id, email) index, so two callers
 * can both insert one: the lowest id is kept and a caller whose own insert is
 * not that row removes it again. Claims are per address (claimRecipient), so
 * a duplicate that lives on briefly is still mailed once.
 */
async function recordUnsentRecipient(transferId, email) {
  const [inserted] = await db('transfer_recipients').insert({
    transfer_id: transferId, email, created_at: new Date(), last_sent_at: null,
  }).returning('id');
  const ownId = typeof inserted === 'object' && inserted !== null ? inserted.id : inserted;
  const canonical = await db('transfer_recipients').where({ transfer_id: transferId, email })
    .orderBy('id', 'asc').first('id');
  if (canonical.id !== ownId) await db('transfer_recipients').where({ id: ownId }).del();
  return canonical;
}

/**
 * Record a send's recipients without mailing them yet: each row is held
 * (last_sent_at NULL), as sendTransferEmails leaves a recipient while nothing
 * is downloadable, and the transfer carries delivery_held_until so no
 * automatic path (a photo finishing, files added) mails them meanwhile. Used
 * on create when the admin's own files still follow in further requests or
 * chunks. sendTransferEmails (the resend route) ends the hold and sends; a
 * page that never gets there leaves the hold to lapse, after which the held
 * recipients go out on the next automatic trigger. The detail panel shows
 * them as held throughout, with "Send again".
 */
async function holdTransferRecipients(transferId, emails) {
  const clean = cleanEmails(emails);
  // The hold goes on BEFORE the first held row exists: a photo of this send
  // finishing in between would otherwise find a held recipient and no hold,
  // and mail it ahead of the files (sendHeldReadyEmailsForPhotos).
  if (clean.length) {
    await db('transfers').where({ id: transferId }).update({ delivery_held_until: Date.now() + DELIVERY_HOLD_MS });
  }
  for (const email of clean) {
    const existing = await db('transfer_recipients').where({ transfer_id: transferId, email }).first('id');
    if (!existing) {
      await db('transfer_recipients').insert({
        transfer_id: transferId, email, created_at: new Date().toISOString(), last_sent_at: null,
      });
    }
  }
  return { held: clean.length, recipients: clean };
}

async function readyEmailVars(transfer, fileCount) {
  return {
    transfer_title: transfer.title || `Transfer #${transfer.id}`,
    message: transfer.message || '',
    download_url: `${await getFrontendUrl()}/transfer/${transfer.token}`,
    file_count: String(fileCount),
    expiry_date: isoDateOrEmpty(transfer.expires_at),
  };
}

/** One transfer_ready mail; false (logged) when it could not be sent. */
async function sendReadyEmail(transferId, email, vars) {
  const { sendTemplateEmail } = require('./emailProcessor');
  try {
    await sendTemplateEmail(email, 'transfer_ready', vars);
    return true;
  } catch (err) {
    logger.warn('transferService: failed to send transfer_ready email', {
      transferId, email, error: err.message,
    });
    return false;
  }
}

/**
 * Send the ready mail held back by sendTransferEmails, once the transfer has
 * something to download. Each held recipient is claimed by turning its NULL
 * last_sent_at into a time in one guarded UPDATE, so only one caller (worker,
 * replica, request) sends it, and only once.
 */
async function sendHeldReadyEmails(transferId) {
  const transfer = await db('transfers').where({ id: transferId }).first();
  // A link that was disabled or ran out meanwhile announces nothing; the admin
  // can still send again from the detail panel.
  if (!assertDownloadable(transfer).ok) return { sent: 0 };
  // The page is still uploading this send's files; it sends the mail itself.
  if (transfer.delivery_held_until != null && Number(transfer.delivery_held_until) > Date.now()) return { sent: 0 };
  const fileCount = await countRecipientFiles(transferId);
  if (fileCount === 0) return { sent: 0 };
  const held = await db('transfer_recipients')
    .where({ transfer_id: transferId }).whereNull('last_sent_at')
    .orderBy('id', 'asc').select('id', 'email');
  if (!held.length) return { sent: 0 };

  const vars = await readyEmailVars(transfer, fileCount);
  let sent = 0;
  // Per address, not per row: transfer_recipients has no unique
  // (transfer_id, email) index, so one address can briefly have two held rows.
  for (const email of [...new Set(held.map((r) => r.email))]) {
    const stamp = await claimRecipient(transferId, email);
    if (stamp === null) continue;
    if (await sendReadyEmail(transferId, email, vars)) sent += 1;
    // Held again, so the next trigger or an explicit send retries it.
    else await releaseRecipient(transferId, email, stamp);
  }
  return { sent };
}

/**
 * Claim every held row of one address with one guarded update, so whichever
 * caller (worker, replica, request) wins mails it once. Resolves the claim's
 * stamp, or null when another caller holds it. A send that then fails is
 * handed to releaseRecipient, which makes the address held again.
 */
async function claimRecipient(transferId, email) {
  const stamp = new Date();
  const claimed = await db('transfer_recipients')
    .where({ transfer_id: transferId, email }).whereNull('last_sent_at')
    .update({ last_sent_at: stamp });
  return claimed > 0 ? stamp : null;
}

/** Undo one claim, and only that one: a later claim carries another stamp. */
async function releaseRecipient(transferId, email, stamp) {
  await db('transfer_recipients')
    .where({ transfer_id: transferId, email, last_sent_at: stamp })
    .update({ last_sent_at: null });
}

/**
 * Photos became downloadable (the background worker finished them, or they
 * came back from the trash): send any ready mail that was held back for a
 * transfer holding one. Driven from the held recipients, which are few,
 * rather than from transfer_files, which has no photo_id index.
 */
function sendHeldReadyEmailsForPhotos(photoIds) {
  // Tracked so shutdown and a coordinated restore wait for a send the photo
  // worker did not wait for.
  return applicationWork.track('transfer ready email', () => sendHeldReadyEmailsForPhotosInternal(photoIds));
}

async function sendHeldReadyEmailsForPhotosInternal(photoIds) {
  if (!photoIds.length) return;
  const rows = await db('transfer_recipients')
    .join('transfer_files', 'transfer_files.transfer_id', 'transfer_recipients.transfer_id')
    .whereNull('transfer_recipients.last_sent_at')
    .whereIn('transfer_files.photo_id', photoIds)
    .distinct('transfer_recipients.transfer_id as transfer_id');
  for (const row of rows) await sendHeldReadyEmails(row.transfer_id);
}

/**
 * Email the upload link for a REQUEST to one or more clients, and record them.
 * Mirrors sendTransferEmails: best-effort per address so a bad SMTP config
 * cannot fail the create, recipients recorded either way.
 */
async function sendTransferRequestEmails(transferId, emails) {
  const clean = cleanEmails(emails);
  if (!clean.length) return { sent: 0, recipients: [] };

  const transfer = await db('transfers').where({ id: transferId }).first();
  if (!transfer || !isRequestRow(transfer)) return { sent: 0, recipients: [] };

  const { sendTemplateEmail } = require('./emailProcessor');
  const uploadUrl = `${await getFrontendUrl()}/transfer-upload/${transfer.token}`;
  const vars = {
    transfer_title: transfer.title || `Request #${transferId}`,
    message: transfer.message || '',
    upload_url: uploadUrl,
    upload_code: transfer.upload_token || '',
    expiry_date: isoDateOrEmpty(transfer.expires_at),
  };

  let sent = 0;
  for (const email of clean) {
    try {
      await sendTemplateEmail(email, 'transfer_request', vars);
      sent += 1;
    } catch (err) {
      logger.warn('transferService: failed to send transfer_request email', {
        transferId, email, error: err.message,
      });
    }
    const existing = await db('transfer_recipients').where({ transfer_id: transferId, email }).first();
    if (existing) {
      await db('transfer_recipients').where({ id: existing.id }).update({ last_sent_at: new Date() });
    } else {
      await db('transfer_recipients').insert({
        transfer_id: transferId, email, created_at: new Date(), last_sent_at: new Date(),
      });
    }
  }
  return { sent, recipients: clean };
}

/**
 * Tell the admin that files landed on one of their requests.
 *
 * Addressed to the admin who created the request; a legacy row with no
 * `created_by` falls back to every active admin, matching the expiry notice.
 * Best-effort throughout — a client's upload has already succeeded by the time
 * this runs and must not be failed by a mail problem.
 */
function notifyFilesReceived(transferId, receivedCount) {
  return applicationWork.track('transfer upload notification', () => notifyFilesReceivedInternal(transferId, receivedCount));
}

async function notifyFilesReceivedInternal(transferId, receivedCount) {
  try {
    const transfer = await db('transfers').where({ id: transferId }).first();
    if (!transfer || !isRequestRow(transfer)) return;

    // Coalesce. The upload endpoint is unauthenticated — the link IS the
    // secret — and its limiter allows 10 POSTs a minute per /64, so one mail
    // per batch lets anyone holding a request link put hundreds of messages an
    // hour into the creator's inbox. One notice per cooldown is enough: it
    // says files arrived, and the detail panel carries the running count.
    //
    // Compare-and-swap on the value we just read, so two uploads racing here
    // produce one mail rather than two.
    const lastMs = timestampMs(transfer.uploads_notified_at);
    if (Number.isFinite(lastMs) && Date.now() - lastMs < UPLOAD_NOTICE_COOLDOWN_MS) return;
    const claim = db('transfers').where({ id: transferId });
    if (transfer.uploads_notified_at === null || transfer.uploads_notified_at === undefined) {
      claim.whereNull('uploads_notified_at');
    } else {
      claim.where('uploads_notified_at', transfer.uploads_notified_at);
    }
    const claimed = await claim.update({ uploads_notified_at: new Date() });
    if (!claimed) return;

    // Addressed to the admin who owns the request. The fan-out to every admin
    // is ONLY for a legacy row with no creator: if the named creator is
    // inactive or has no address, telling every other admin instead would
    // hand the request's title to people the ownership guard 404s from it.
    let recipients;
    if (transfer.created_by) {
      recipients = await db('admin_users')
        .where('id', transfer.created_by)
        .where('is_active', formatBoolean(true))
        .whereNotNull('email')
        .select('email');
    } else {
      recipients = await db('admin_users')
        .where('is_active', formatBoolean(true))
        .whereNotNull('email')
        .select('email');
    }
    if (!recipients.length) return;

    const totalRow = await db('transfer_uploads').where('transfer_id', transferId).count('* as c').first();
    const { sendTemplateEmail } = require('./emailProcessor');
    const vars = {
      transfer_title: transfer.title || `Request #${transferId}`,
      file_count: String(receivedCount),
      total_count: String(Number(totalRow?.c) || receivedCount),
      received_at: new Date().toISOString().slice(0, 16).replace('T', ' '),
      admin_url: `${await getFrontendUrl()}/admin/transfers`,
    };

    for (const { email } of recipients) {
      try {
        await sendTemplateEmail(email, 'transfer_files_received', vars);
      } catch (err) {
        logger.warn('transferService: failed to send transfer_files_received email', {
          transferId, email, error: err.message,
        });
      }
    }
  } catch (err) {
    logger.warn('transferService: files-received notification failed', {
      transferId, error: err.message,
    });
  }
}

// ---------------------------------------------------------------------------
// Client uploads
// ---------------------------------------------------------------------------

function assertUploadable(transfer) {
  if (!transfer || transfer.deleted_at) return { ok: false, code: 'NOT_FOUND', status: 404 };
  // Only a request takes uploads. Post-257 nothing else can even reach here.
  if (!isRequestRow(transfer)) return { ok: false, code: 'NOT_FOUND', status: 404 };
  const allow = transfer.allow_uploads === true || transfer.allow_uploads === 1;
  if (!allow) return { ok: false, code: 'UPLOADS_DISABLED', status: 403 };
  const isActive = transfer.is_active === true || transfer.is_active === 1;
  if (!isActive) return { ok: false, code: 'UPLOADS_DISABLED', status: 403 };
  // A request has one deadline (`expires_at`); migration 257 cleared
  // `upload_expires_at` on every row it converted and nothing writes it since.
  if (!stillInFuture(transfer.expires_at)) {
    return { ok: false, code: 'UPLOAD_EXPIRED', status: 410 };
  }
  return { ok: true };
}

/** Record a client-uploaded file (bytes already written by the route/multer). */
async function addUpload(transferId, { originalFilename, storedPath, sizeBytes, mimeType, ip }, conn = db) {
  const [id] = await conn('transfer_uploads').insert({
    transfer_id: transferId,
    original_filename: truncateSafely(originalFilename || 'file', 512),
    stored_path: storedPath,
    size_bytes: sizeBytes || null,
    // varchar(100) — see addExtraFile.
    mime_type: mimeType ? truncateSafely(mimeType, 100) : null,
    uploader_ip: ip || null,
    uploaded_at: new Date(),
  }).returning('id');
  await conn('transfers').where({ id: transferId }).update({ updated_at: new Date() });
  return typeof id === 'object' && id !== null ? id.id : id;
}

/** Resolve the on-disk path of a stored upload for admin download / deletion. */
async function getUpload(transferId, uploadId) {
  const upload = await db('transfer_uploads')
    .where({ id: uploadId, transfer_id: transferId })
    .first();
  if (!upload) return null;
  const storage = getStorage();
  let localPath = null;
  try {
    localPath = storage.kind() === 'local' ? storage.resolveLocalPath(upload.stored_path) : null;
  } catch (_) {
    localPath = null;
  }
  return { ...upload, localPath };
}

/** Delete all client-uploaded bytes for a transfer (retention / hard delete). */
async function removeUploadedFiles(transferId) {
  const uploads = await db('transfer_uploads').where({ transfer_id: transferId }).select('stored_path');
  const storage = getStorage();
  for (const u of uploads) {
    if (!u.stored_path) continue;
    try {
      await storage.delete(u.stored_path);
    } catch (err) {
      logger.warn('transferService: failed to delete upload file', {
        transferId, path: u.stored_path, error: err.message,
      });
    }
  }
  // Best-effort directory cleanup.
  //
  // This used to be an unconditional recursive delete, which is wrong since
  // migration 257: splitting a combined transfer leaves the REQUEST's
  // `stored_path` values pointing inside the SEND's directory, so deleting the
  // send would take the request's received files with it.
  //
  // Only dropping an already-empty directory would be safe but leaks: bytes
  // written by a `putFromFile` that succeeded before its DB insert failed have
  // no row, so the per-file loop above never sees them and they outlive the
  // retention promise on every install.
  //
  // So: ask whether any OTHER transfer still references a path under this
  // prefix. None does → sweep the prefix, orphans included. One does → leave
  // it alone entirely.
  //
  // Both backends are swept, not just local: on S3 the same failed-insert case
  // leaves an object with no row, and it has no retention of its own.
  try {
    const prefix = `${uploadDirKey(transferId)}/`;
    const foreign = await db('transfer_uploads')
      .whereNot('transfer_id', transferId)
      .where('stored_path', 'like', `${prefix}%`)
      .first('id');
    if (foreign) return;

    if (storage.kind() === 'local') {
      const dir = storage.resolveLocalPath(uploadDirKey(transferId));
      if (fs.existsSync(dir)) fs.rmSync(dir, { recursive: true, force: true });
      return;
    }

    // S3 has no directories: list the prefix and delete what is left.
    const remaining = await storage.list(uploadDirKey(transferId));
    for (const entry of remaining || []) {
      if (!entry || !entry.key) continue;
      try {
        await storage.delete(entry.key);
      } catch (err) {
        logger.warn('transferService: failed to delete orphaned transfer object', {
          transferId, key: entry.key, error: err.message,
        });
      }
    }
  } catch (err) {
    logger.warn('transferService: could not clean transfer upload directory', {
      transferId, error: err.message,
    });
  }
}

module.exports = {
  // constants / helpers
  UPLOAD_TOKEN_LENGTH,
  KIND_SEND,
  KIND_REQUEST,
  normalizeKind,
  getFrontendUrl,
  newUploadFileKey,
  newExtraFileKey,
  computeStatus,
  downloadsRemaining,
  stillInFuture,
  // admin CRUD
  createTransfer,
  listTransfers,
  getTransfer,
  getTransferOwner,
  filterOwnedPhotoIds,
  updateTransfer,
  deleteTransfer,
  addFiles,
  removeFile,
  addExtraFile,
  removeExtraFile,
  enableUploadCode,
  disableUploadCode,
  sendTransferEmails,
  holdTransferRecipients,
  sendHeldReadyEmails,
  sendHeldReadyEmailsForPhotos,
  sendTransferRequestEmails,
  notifyFilesReceived,
  // public
  getTransferByToken,
  getRequestByToken,
  getTransferByUploadToken,
  generateUniqueUploadToken,
  getPublicView,
  assertDownloadable,
  claimDownload,
  countRecipientFiles,
  streamTransferArchive,
  streamUploadsArchive,
  streamTransferFile,
  streamTransferExtraFile,
  // uploads
  assertUploadable,
  addUpload,
  getUpload,
  removeUploadedFiles,
};
