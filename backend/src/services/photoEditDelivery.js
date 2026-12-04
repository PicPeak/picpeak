/**
 * An edited photo as guests receive it (issue 2619): the delivered row, its
 * name and size, and what image URLs and their caching say about the
 * revision. Part of photoEdits.js, which re-exports what other modules call.
 */

const { db } = require('../database/db');
const logger = require('../utils/logger');
// DELIVERY_KEY marks a delivered copy of a row (deliveredPhoto).
const { DELIVERY_KEY, DELIVERED_FROM } = require('./photoResolver');
const { ensureEditedSource } = require('./photoEditRender');
const { isVideoRow, withEditColumns, paramsOf } = require('./photoEditRows');

/** A file name with `.jpg` in place of its extension. */
const asJpegName = (name) => (name ? `${String(name).replace(/\.[^./\\]*$/, '')}.jpg` : name);

/**
 * The row as guests receive it: for an edited photo, a copy naming the
 * edited render (resolvePhotoStorageKey returns it), a JPEG type and name,
 * the edited size, and no pre-generated watermark copy unless that copy was
 * made from this revision. Unchanged for a photo without an edit.
 */
async function deliveredPhoto(photo, options = {}) {
  if (!photo || isVideoRow(photo)) return photo;
  const row = await withEditColumns(photo);
  // Not edited in this view (never, reset, or a first edit still pending):
  // only an untagged watermark copy shows it, not one cut from an edit.
  if (!paramsOf(row)) return !photo.watermark_path || watermarkCopyCurrent(row, photo.watermark_path) ? photo : { ...photo, watermark_path: null };
  const key = await ensureEditedSource(row, options);
  if (!key) return photo;
  const current = await db('photos').where({ id: row.id }).first(['edit_rev', 'edit_width', 'edit_height', 'watermark_path']);
  return {
    ...row,
    [DELIVERY_KEY]: key,
    [DELIVERED_FROM]: { source_origin: row.source_origin, external_relpath: row.external_relpath, source_mtime_ms: row.source_mtime_ms },
    edit_rev: current?.edit_rev ?? row.edit_rev,
    filename: asJpegName(row.filename),
    original_filename: asJpegName(row.original_filename),
    mime_type: 'image/jpeg',
    media_type: 'image',
    source_origin: 'managed',
    external_relpath: null,
    size_bytes: null,
    width: current?.edit_width ?? row.edit_width ?? row.width,
    height: current?.edit_height ?? row.edit_height ?? row.height,
    watermark_path: watermarkCopyCurrent(row, current?.watermark_path) ? current.watermark_path : null,
  };
}

/**
 * The row an archive entry is made from: as deliveredPhoto, drawn here when
 * its render is missing. Null when the edit cannot be rendered: the builder
 * skips the photo like any other unreadable file, and never ships its
 * original in its place.
 */
async function deliveredForArchive(photo) {
  try {
    return await deliveredPhoto(photo);
  } catch (err) {
    logger.warn(`Photo edit: photo ${photo.id} could not be rendered for a download: ${err.message}`);
    return null;
  }
}

/**
 * The row named as deliveredPhoto will name it, without rendering: an
 * edited photo as the JPEG it is delivered as. For archive entry names
 * worked out before the renders run one entry at a time.
 */
function namedAsDelivered(photo) {
  if (!photo || isVideoRow(photo) || !paramsOf(photo)) return photo;
  return { ...photo, filename: asJpegName(photo.filename), original_filename: asJpegName(photo.original_filename) };
}

// The edit tag watermarkService.watermarkKey puts after the source hash.
const WATERMARK_EDIT_TAG = /_watermarked_[0-9a-f]{12}_e\d+_/;

/**
 * Whether a stored watermark copy shows the picture of this row (or view,
 * renditionView): for an edited one, a copy cut from the edit of its
 * revision (watermarkService.watermarkKey tags it); for one not edited, an
 * untagged copy only.
 */
function watermarkCopyCurrent(photo, key) {
  if (!key) return false;
  if (!paramsOf(photo)) return !WATERMARK_EDIT_TAG.test(String(key));
  return String(key).includes(`_e${photo.edit_rev}_`);
}

/**
 * The size listings give a photo, the size of its previews: the applied
 * edit's, which they show until a newer edit is applied, or
 * the original's when no edit is applied.
 */
function deliveredDimensions(photo) {
  if (photo.edit_applied_params && photo.edit_applied_width && photo.edit_applied_height) {
    return { width: Number(photo.edit_applied_width), height: Number(photo.edit_applied_height) };
  }
  return { width: photo.width || null, height: photo.height || null };
}

/**
 * The `e=` part of a guest image URL: the revision whose renditions are in
 * place, so the URL changes when the rebuilt ones land and not before. Empty
 * for a photo never edited, so its URLs stay as they were.
 */
function editQuery(photo) {
  const applied = Number(photo?.edit_applied_rev) || 0;
  return applied > 0 && !isVideoRow(photo) ? `e=${applied}` : '';
}

/**
 * Whether an image request names another revision than the one whose
 * renditions are in place: the answer must not be cached under that URL
 * (as a stale focal point, routes/gallery/media.js).
 */
function editVersionStale(photo, asked) {
  if (isVideoRow(photo)) return false;
  const applied = Number(photo.edit_applied_rev) || 0;
  // A newer edit being applied: nothing is kept under any URL until it lands
  // and the URL moves on (the pass rebuilds the renditions just before).
  if (Number(photo.edit_rev) > applied) return true;
  return String(typeof asked === 'string' ? asked : '') !== (applied > 0 ? String(applied) : '');
}

/**
 * Cache-Control of an image answered under `e=<asked>`: kept by the browser
 * (for `seconds`) only under the URL naming the revision whose renditions
 * are in place.
 */
const editCacheControl = (photo, asked, seconds) => (editVersionStale(photo, asked) ? 'no-store' : `private, max-age=${seconds}`);

/**
 * Whether guests' full image of the photo is its applied edit: a JPEG
 * render whatever the original is, a camera RAW or HEIC included, so it can
 * be shown and zoomed into like any JPEG. Reads the applied columns on the
 * row (the gallery listing has them); see appliedEditDelivered for a row
 * that may lack them.
 */
function deliversAppliedEdit(photo) {
  return Boolean(photo) && !isVideoRow(photo) && Boolean(paramsOf({ edit_params: photo.edit_applied_params }));
}

/** deliversAppliedEdit for a row that may not carry the edit columns. */
async function appliedEditDelivered(photo) {
  if (!photo || isVideoRow(photo)) return false;
  if ('edit_applied_params' in photo) return deliversAppliedEdit(photo);
  const row = await db('photos').where({ id: photo.id }).first('edit_applied_params');
  return deliversAppliedEdit({ ...photo, edit_applied_params: row?.edit_applied_params ?? null });
}

module.exports = {
  deliversAppliedEdit,
  appliedEditDelivered,
  deliveredPhoto,
  deliveredForArchive,
  namedAsDelivered,
  watermarkCopyCurrent,
  deliveredDimensions,
  editQuery,
  editVersionStale,
  editCacheControl,
};
