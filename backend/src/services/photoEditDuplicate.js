/**
 * "Save as duplicate" in the photo editor (issue 2619): the edit goes onto a
 * new photo of the same gallery, a copy of the original, and the original
 * stays as it was. Part of photoEdits.js, which re-exports it.
 *
 * The copy:
 *   - is a file of its own: the original's bytes copied in storage (a
 *     RAW's too, so it keeps its RAW and its develop), so deleting either
 *     photo never touches the other;
 *   - is a photo like an upload: it counts against the gallery's photo
 *     cap and needs room on a local disk, goes through the normal pipeline
 *     (thumbnails, previews, EXIF, face detection, the photo.uploaded
 *     webhook) and then has its edit applied by the background pass like
 *     any saved edit;
 *   - is kept from guests and the client until that edit is applied
 *     (edit_reveal, which the gallery's visibility rule honours), then
 *     shown; it has the original's visibility, so a copy of a hidden photo
 *     stays hidden;
 *   - sits next to the original in every order of the gallery: the same
 *     upload and capture time (the id breaks the tie, so it comes right after
 *     the original in ascending order and right before it in descending
 *     order), and a stored name that sorts right after the original's;
 *   - is named after the original: `name-edit.ext`, numbered when that is
 *     taken in the gallery;
 *   - keeps the category, folder, credit, curated selection and a focal
 *     point an admin set; it has no comments, ratings or drawings of its own
 *     (those were given to the original), and its faces are detected again
 *     by the pipeline (the pixels are the same, so are the people).
 */

const path = require('path');
const crypto = require('crypto');
const fsp = require('fs/promises');
const { db } = require('../database/db');
const math = require('../utils/photoEditMath');
const { getStorage } = require('./storage');
const { getStoragePath } = require('../config/storage');
const { livePhotos } = require('../utils/photoVisibility');
const { insertPhotoWithinCap, photoCapError, photoCapOf } = require('./photoCap');
const { maxPixels } = require('./photoEditRows');

// How many numbered names are tried before the copy gets a random one.
const NAME_TRIES = 50;

const refusal = (message, status, code) => Object.assign(new Error(message), { status, code });

/** `IMG_1.CR3` -> `IMG_1-edit.CR3`, then `IMG_1-edit-2.CR3`, ... */
const editedName = (name, n) => {
  const ext = path.extname(name);
  return `${name.slice(0, name.length - ext.length)}-edit${n > 1 ? `-${n}` : ''}${ext}`;
};

/** Free bytes on the volume of a local storage, or null where it cannot be measured (S3, some mounts). */
async function freeBytes() {
  if (getStorage().kind() !== 'local') return null;
  let directory = getStoragePath();
  for (;;) {
    try {
      const stat = await fsp.statfs(directory);
      const free = Number(stat.bavail) * Number(stat.bsize);
      return Number.isSafeInteger(free) && Number(stat.blocks) > 0 ? free : null;
    } catch (err) {
      if (err.code !== 'ENOENT' || path.dirname(directory) === directory) return null;
      directory = path.dirname(directory);
    }
  }
}

/**
 * Copy `photo` with `params` (validated, not the identity) as a new photo
 * right after it. Returns the new row. Throws with `status` 409 when the
 * gallery is at its photo cap, 507 when the disk has no room.
 */
async function duplicatePhoto(photo, params, { adminId }) {
  const event = await db('events').where({ id: photo.event_id }).first();
  const cap = photoCapOf(event);
  const { error: capMessage } = photoCapError(cap || 0);
  // The disk keeps the admin uploads' headroom free (ADMIN_UPLOAD_LIMITS_JSON).
  const { headroomBytes } = require('./publicUploadQuota').configuration('admin');
  const size = Number(photo.size_bytes) || 0;
  const free = await freeBytes();
  if (free !== null && free - size < headroomBytes) throw refusal('The server has no room for a copy of this photo', 507, 'UPLOAD_STORAGE_LOW');

  const { resolvePhotoStorageKey, resolvePhotoFilePath, DELIVERY_KEY } = require('./photoResolver');
  const original = { ...photo };
  delete original[DELIVERY_KEY];
  const sourceKey = resolvePhotoStorageKey(event, original);
  const storedName = photo.filename || path.basename(photo.path || 'photo');
  const ext = path.extname(storedName);
  const stem = storedName.slice(0, storedName.length - ext.length);
  const shownName = photo.original_filename || storedName;
  const taken = new Set((await db('photos').where({ event_id: photo.event_id }).select('filename', 'original_filename'))
    .flatMap((row) => [row.filename, row.original_filename]));
  // The stored name sorts right after the original's own; numbered, then random once the numbers run out.
  const stored = (tag) => `${stem}_edit${tag}${ext}`;
  let n = 1;
  while (n <= NAME_TRIES && (taken.has(stored(n > 1 ? n : '')) || taken.has(editedName(shownName, n)))) n++;
  const tag = n <= NAME_TRIES ? (n > 1 ? String(n) : '') : crypto.randomBytes(4).toString('hex');
  const filename = stored(tag);
  const originalFilename = n <= NAME_TRIES ? editedName(shownName, n) : editedName(shownName, 1).replace(/-edit(?=\.|$)/, `-edit-${tag}`);
  const key = path.posix.join('events/active', event.slug, filename);

  const storage = getStorage();
  if (sourceKey) await storage.copy(sourceKey, key);
  else await storage.putFromFile(key, resolvePhotoFilePath(event, original), { contentType: photo.mime_type || undefined });

  const size2 = photo.width > 0 && photo.height > 0 ? math.outputSize(params, Number(photo.width), Number(photo.height), { maxPixels: maxPixels() }) : null;
  const manualFocal = photo.focal_source === 'manual';
  const row = {
    event_id: photo.event_id,
    filename,
    original_filename: originalFilename,
    path: path.posix.join(event.slug, filename),
    source_origin: 'managed',
    thumbnail_path: null,
    type: photo.type || 'individual',
    category_id: photo.category_id ?? null,
    folder_id: photo.folder_id ?? null,
    size_bytes: photo.size_bytes ?? null,
    content_sha256: photo.content_sha256 ?? null,
    media_type: photo.media_type || 'image',
    mime_type: photo.mime_type || null,
    width: photo.width ?? null,
    height: photo.height ?? null,
    captured_at: photo.captured_at ?? null,
    captured_at_wall: photo.captured_at_wall ?? null,
    exif_json: photo.exif_json ?? null,
    credit_name: photo.credit_name ?? null,
    credit_source: photo.credit_source ?? null,
    selection_hidden: photo.selection_hidden ?? false,
    focal_x: manualFocal ? photo.focal_x : null,
    focal_y: manualFocal ? photo.focal_y : null,
    focal_source: manualFocal ? 'manual' : null,
    uploaded_by: 'admin',
    uploaded_by_admin_id: adminId ?? null,
    // The original's time, so every order of the gallery puts the copy beside it.
    uploaded_at: photo.uploaded_at,
    upload_id: crypto.randomBytes(16).toString('hex'),
    processing_status: 'pending',
    duplicate_of_photo_id: photo.id,
    visibility: photo.visibility || 'visible',
    edit_reveal: true,
    edit_params: math.canonicalJson(params),
    edit_rev: 1,
    edit_applied_rev: 0,
    edit_width: size2 ? size2.width : null,
    edit_height: size2 ? size2.height : null,
  };
  let inserted;
  try {
    inserted = await insertPhotoWithinCap(row, cap);
  } catch (err) {
    await storage.delete(key).catch(() => {});
    throw err;
  }
  if (!inserted) {
    await storage.delete(key).catch(() => {});
    throw refusal(capMessage, 409, 'PHOTO_CAP_REACHED');
  }
  const id = typeof inserted[0] === 'object' ? inserted[0].id : inserted[0];
  return livePhotos(db).where({ id }).first();
}

/** A copy held back until its edit is applied is shown now (photoEditPass, after it published the revision). */
async function revealIfApplied(photoId, appliedRev) {
  if (!(Number(appliedRev) > 0)) return;
  await db('photos').where({ id: photoId, edit_reveal: true }).update({ edit_reveal: false });
}

module.exports = { duplicatePhoto, revealIfApplied };
