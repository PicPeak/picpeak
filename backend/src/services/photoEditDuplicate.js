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
 *     (edit_reveal, which the gallery's visibility rules honour, for lists
 *     and single photos alike); the write that publishes a revision clears
 *     it (photoEditPass), so it is shown with its edit and never stays held
 *     after one was published. It has the original's visibility, so a copy
 *     of a hidden photo stays hidden;
 *   - sits next to the original in every order of the gallery: the same
 *     upload and capture time (the id breaks the tie, so it comes right after
 *     the original in ascending order and right before it in descending
 *     order), and a stored name that sorts right after the original's;
 *   - is stored under a name of its own, `stem_edit_<random>.ext`, so two
 *     copies made at once never share a file and a refused one removes only
 *     the file it wrote; it is shown as `name-edit.ext`, numbered when that
 *     is taken in the gallery (a name for people, not a key);
 *   - is under review when its original is (a team upload not approved
 *     yet), and is not offered in the duplicates view as an accidental
 *     duplicate upload of it (photoDuplicates.js), though its bytes match;
 *   - keeps the category, folder, credit, curated selection and a focal
 *     point an admin set (taken back to the original's pixels when it was set
 *     on an edited picture: the copy starts unedited); it has no comments,
 *     ratings or drawings of its own (those were given to the original), and
 *     its faces are detected again by the pipeline (the pixels are the same,
 *     so are the people).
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
const { maxPixels, appliedParamsOf, storedEditParams } = require('./photoEditRows');
const { claimPromotion } = require('./watchFolderClaims');

// How many numbered names are tried before the shown name takes a random tag.
const NAME_TRIES = 50;
// A file name may have 255 bytes on most file systems, and local storage
// writes a sibling `<name>.tmp.<pid>.<hex>` first: the stored name keeps
// well under that. A reference-mode import keeps a source name of any length.
const STORED_NAME_BYTES = 200;

/** The longest start of `text` that fits in `bytes` bytes of UTF-8, never splitting a character. */
function shortenUtf8(text, bytes) {
  if (Buffer.byteLength(text) <= bytes) return text;
  let out = '';
  for (const char of text) {
    if (Buffer.byteLength(out + char) > bytes) break;
    out += char;
  }
  return out;
}

const refusal = (message, status, code) => Object.assign(new Error(message), { status, code });

// A copy's stored name: `<stem>_edit_<12 hex>.<ext>`, the 12 random, with at
// least one letter and one digit among them (copyTag draws again until they
// have both), so a 12-digit timestamp or a word of hex letters is never
// taken for one.
const COPY_NAME = /_edit_(?=[0-9a-f]*[a-f])(?=[0-9a-f]*[0-9])[0-9a-f]{12}(?:\.[^./\\]*)?$/;

/** The random part of a copy's stored name: 12 hex, a letter and a digit among them. */
function copyTag() {
  for (;;) {
    const tag = crypto.randomBytes(6).toString('hex');
    if (/[a-f]/.test(tag) && /[0-9]/.test(tag)) return tag;
  }
}

/**
 * Whether a stored file name is a copy's. The importers leave such a file
 * alone when it has no row (a crash between the copy and the insert): it is
 * the copy of a photo that may be hidden, under review or in the trash, and
 * imported it would be public, unedited and not held.
 */
function isEditorCopyName(name) {
  return COPY_NAME.test(path.basename(String(name || '')));
}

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
async function duplicatePhoto(photo, asked, { adminId }) {
  // As every writer stores an edit: a RAW's copy is developed from its sensor data.
  const params = storedEditParams(photo, asked);
  if (!params) throw refusal('There is no edit to save as a duplicate', 400, 'NO_EDIT');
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
  // Trashed photos' names too: one may come back.
  const taken = new Set((await db('photos').where({ event_id: photo.event_id }).pluck('original_filename')).filter(Boolean));
  let n = 1;
  while (n <= NAME_TRIES && taken.has(editedName(shownName, n))) n++;
  const originalFilename = n <= NAME_TRIES ? editedName(shownName, n)
    : editedName(shownName, 1).replace(/-edit(?=\.[^.]*$|$)/, `-edit-${crypto.randomBytes(3).toString('hex')}`);
  // The stored name is random, so two copies made at once never get one
  // file; `stem_edit_` sorts it right after the original's own name.
  const filename = `${shortenUtf8(stem, STORED_NAME_BYTES - Buffer.byteLength(`_edit_${'0'.repeat(12)}${ext}`))}_edit_${copyTag()}${ext}`;
  const finalKey = path.posix.join('events/active', event.slug, filename);
  // Held until the row is committed or what was written is removed again, so
  // the file watcher does not import the copy first (as the uploads do,
  // watchFolderClaims.js): it would be public, unedited and not held.
  const releaseClaim = claimPromotion(finalKey);
  try {
    const storage = getStorage();
    try {
      if (sourceKey) await storage.copy(sourceKey, finalKey);
      else await storage.putFromFile(finalKey, resolvePhotoFilePath(event, original), { contentType: photo.mime_type || undefined });
    } catch (err) {
      // A copy that failed half way is this request's alone (its name is random).
      await storage.delete(finalKey).catch(() => {});
      throw err;
    }

    const size2 = photo.width > 0 && photo.height > 0 ? math.outputSize(params, Number(photo.width), Number(photo.height), { maxPixels: maxPixels() }) : null;
    // A point set by hand describes the picture the admin saw: the source's
    // applied edit. The copy starts unedited, so the point goes back to the
    // original's pixels; the pass carries it into the copy's edit.
    const manualFocal = photo.focal_source === 'manual' && photo.focal_x != null && photo.focal_y != null;
    const focal = manualFocal
      ? require('./photoEditPass').focalAfterEdit(photo, appliedParamsOf(photo), null) || { focal_x: photo.focal_x, focal_y: photo.focal_y, focal_source: 'manual' }
      : { focal_x: null, focal_y: null, focal_source: null };
    const row = {
      event_id: photo.event_id,
      filename,
      original_filename: originalFilename,
      // The camera's name of the picture: the copy is one of the same shot,
      // so a capture-time sort breaking a same-second tie on it
      // (captureDateSql.captureNameTieBreakSql) and the id keep the copy
      // right next to its original, and a Lightroom match by camera name
      // finds the master.
      source_filename: photo.source_filename || photo.original_filename || photo.filename || null,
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
      credit_visible_to_guests: photo.credit_visible_to_guests ?? false,
      // The named guest the credit is of: erasing the guest clears it on the
      // copy as on the original (photoCredit.clearGuestCredits matches by it).
      uploader_guest_id: photo.uploader_guest_id ?? null,
      // Its own price in a priced gallery, a free photo (0) included; null
      // leaves the gallery's price to apply, as for the original.
      photo_price: photo.photo_price ?? null,
      // In or out of a curated selection as its original is: every recompute
      // keeps a copy with its original (externalSelection.recomputeSelection).
      selection_hidden: photo.selection_hidden ?? false,
      ...focal,
      uploaded_by: 'admin',
      uploaded_by_admin_id: adminId ?? null,
      // The original's time, so every order of the gallery puts the copy beside it.
      uploaded_at: photo.uploaded_at,
      upload_id: crypto.randomBytes(16).toString('hex'),
      processing_status: 'pending',
      duplicate_of_photo_id: photo.id,
      // Seen by whom the original is: its visibility, and its review (a team
      // upload not approved yet stays under review as a copy too).
      visibility: photo.visibility || 'visible',
      moderation_status: photo.moderation_status ?? null,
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
      await storage.delete(finalKey).catch(() => {});
      throw err;
    }
    if (!inserted) {
      await storage.delete(finalKey).catch(() => {});
      throw refusal(capMessage, 409, 'PHOTO_CAP_REACHED');
    }
    const id = typeof inserted[0] === 'object' ? inserted[0].id : inserted[0];
    // A guest erased or merged while the copy was made: the original's
    // credit and link were changed after the copy read them. Read again
    // now the copy's row is in, the copy takes them as they are, whatever
    // the source (a name corrected by hand included). While the original
    // still names the guest, an erasure under way reaches the copy by its
    // link; one that marked the guest gone first is settled here.
    if (row.uploader_guest_id) {
      const now = await db('photos').where({ id: photo.id })
        .first('credit_name', 'credit_source', 'credit_visible_to_guests', 'uploader_guest_id');
      if (now && Number(now.uploader_guest_id) !== Number(row.uploader_guest_id)) {
        await db('photos').where({ id, uploader_guest_id: row.uploader_guest_id }).update({
          credit_name: now.credit_name, credit_source: now.credit_source,
          credit_visible_to_guests: now.credit_visible_to_guests, uploader_guest_id: now.uploader_guest_id,
        });
      } else {
        await require('./photoCredit').settleGuestCredit(id, { uploader_guest_id: row.uploader_guest_id });
      }
    }
    return livePhotos(db).where({ id }).first();
  } finally {
    releaseClaim();
  }
}

module.exports = { duplicatePhoto, isEditorCopyName };
