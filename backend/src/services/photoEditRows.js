/**
 * A photo row and its edit (issue 2619): the columns, the row as one of its
 * revisions, and its render keys. What the rest of the photo edit code
 * (photoEdits.js and its render, delivery and pass modules) stands on.
 * The columns' meaning and what holds between them: photoEditState.js.
 */

const crypto = require('crypto');
const { db } = require('../database/db');
const logger = require('../utils/logger');
const math = require('../utils/photoEditMath');
const { getStorage } = require('./storage');
const { intEnv } = require('../utils/intEnv');
const editState = require('./photoEditState');
// RENDER_KEY: the only keys an edited render is ever read from or deleted at;
// a row is no authority for anything else (a crafted import could name an
// original).
const { RENDER_KEY } = require('./photoResolver');

const EDIT_COLUMNS = ['edit_params', 'edit_rev', 'edit_applied_rev', 'edit_render_path', 'edit_width', 'edit_height'];

// Hex digits of a source tag (photoResolver's RENDER_KEY names the same length).
const SOURCE_TAG_LENGTH = 10;

const maxPixels = () => intEnv('PHOTO_EDIT_MAX_PIXELS', 36000000);
// The memory one spot's retouch may take on the render's worker thread (photoEditLocal.spotWorkspace).
const retouchBudgetBytes = () => intEnv('PHOTO_EDIT_RETOUCH_MAX_MB', 512) * 2 ** 20;
// A sensor with more than this many times the pixel limit is developed at half size.
const HALF_SIZE_OVER = 1.5;

const jpegQuality = () => Math.min(100, Math.max(60, intEnv('PHOTO_EDIT_JPEG_QUALITY', 92)));

const concurrency = () => Math.min(8, intEnv('PREVIEW_REGEN_CONCURRENCY', 1));

const isVideoRow = (photo) => photo.media_type === 'video' || photo.type === 'video'
  || String(photo.mime_type || '').startsWith('video/');

// Every column that names an edit file (migration 380): what a delete collects.
const EDIT_FILE_COLUMNS = ['edit_render_path', 'edit_applied_render_path'];

// The applied revision's edit, size and render (migration 380).
const APPLIED_COLUMNS = ['edit_applied_params', 'edit_applied_width', 'edit_applied_height', 'edit_applied_render_path'];

/** The row as its applied revision: what its renditions show while a newer edit is pending. */
function appliedView(row, { headOnly = false } = {}) {
  return editState.withContext({
    ...row,
    edit_params: row.edit_applied_params ?? null,
    edit_rev: Number(row.edit_applied_rev) || 0,
    edit_render_path: row.edit_applied_render_path ?? null,
    edit_width: row.edit_applied_width ?? null,
    edit_height: row.edit_applied_height ?? null,
  }, { view: 'applied', headOnly });
}

/**
 * The row renditions (thumbnails, previews, hero, their tiers) are cut for
 *: while a newer save is still being applied, its applied
 * revision, which guests' URLs (e=) and face boxes name; the pending edit
 * shows once the background pass applies it. A row with a context
 * (photoEditState: an applied view already, or the pass building the saved
 * revision's renditions) stays as it is.
 */
async function renditionView(photo, { headOnly = false } = {}) {
  // Marked applied whenever an edit was ever applied, not only while a newer
  // one is pending: a render rebuilt for this view stays of the applied
  // revision even when a save lands meanwhile (ensureEditedSource retries).
  if (!photo || editState.contextOf(photo) || isVideoRow(photo)) return photo;
  if (!(Number(photo.edit_rev) > Number(photo.edit_applied_rev)) && !(Number(photo.edit_applied_rev) > 0)) return photo;
  const missing = APPLIED_COLUMNS.filter((column) => !(column in photo));
  const row = missing.length ? await db('photos').where({ id: photo.id }).first(missing) : {};
  return appliedView({ ...photo, ...(row || {}) }, { headOnly });
}

/**
 * The row a rendition route (thumbnail, preview, hero) hands the rendition
 * code: for a HEAD, its applied view marked so the edit is never rendered
 * (photoEditRender.ensureEditedSource has the matrix); else the row.
 */
async function renditionRequestRow(photo, method) {
  if (method !== 'HEAD') return photo;
  return renditionView(await withEditColumns(photo), { headOnly: true });
}

/**
 * Whether guests are kept from this photo's picture for now: a
 * saved edit that changes its geometry (a crop, a turn, a flip, a
 * straighten) failed to render, so its previews still show what the crop
 * may have been made to remove, and keep doing so while the apply keeps
 * failing. Guests get 503 until it renders; the admin sees it as it is.
 * A pending edit that has not failed yet keeps serving the applied one.
 */
async function withheldFromGuests(photo) {
  if (!photo || photo.id == null || isVideoRow(photo)) return false;
  const columns = ['edit_params', 'edit_rev', 'edit_applied_rev', 'edit_applied_params', 'edit_failed_rev'];
  const missing = columns.filter((column) => !(column in photo));
  const row = missing.length ? { ...photo, ...(await db('photos').where({ id: photo.id }).first(missing)) } : photo;
  if (row.edit_failed_rev == null || Number(row.edit_failed_rev) !== Number(row.edit_rev)) return false;
  if (!(Number(row.edit_rev) > Number(row.edit_applied_rev))) return false;
  const geometry = (stored) => {
    const params = math.parseStoredParams(stored);
    return JSON.stringify(math.GEOMETRY_KEYS.map((key) => (params ? params[key] : math.DEFAULT_PARAMS[key])));
  };
  return geometry(row.edit_params) !== geometry(row.edit_applied_params);
}

/** The row with its edit columns, read once when a caller's select left them out. */
async function withEditColumns(photo, { source = false } = {}) {
  if (!photo || photo.id == null || isVideoRow(photo)) return photo;
  // `source`: the columns sourceTag reads too, for whoever checks a render.
  const missing = [...EDIT_COLUMNS, ...(source ? SOURCE_COLUMNS : [])].filter((column) => !(column in photo));
  if (!missing.length) return photo;
  const row = await db('photos').where({ id: photo.id }).first(missing);
  return row ? { ...photo, ...Object.fromEntries(missing.map((column) => [column, row[column]])) } : photo;
}

// What identifies the original's bytes: a replaced file moves the path, a
// file rewritten on a share keeps it but changes size and mtime, a new
// processing attempt reads it again.
const SOURCE_COLUMNS = ['path', 'external_relpath', 'size_bytes', 'source_mtime_ms', 'processing_attempt_id'];

/**
 * A short tag of the original a render or develop preview was made from. It
 * is in their names, so one of other bytes (an external file rewritten in
 * place, which keeps the edit) is never served: it is rendered again.
 */
function sourceTag(photo) {
  const identity = [photo.id, ...SOURCE_COLUMNS.map((column) => photo[column] ?? null)].map((v) => (v == null ? null : String(v)));
  return crypto.createHash('sha256').update(JSON.stringify(identity)).digest('hex').slice(0, SOURCE_TAG_LENGTH);
}

/** The photo's edit, or null for none. */
const paramsOf = (photo) => (photo && !isVideoRow(photo) ? math.parseStoredParams(photo.edit_params) : null);

/** The edit guests see (the applied one), from a row or its edit_applied_params alone; null for none. */
const appliedParamsOf = (photo) => paramsOf({ edit_params: photo?.edit_applied_params });

/** Whether the row (with its edit columns) shows guests an edit. */
const isEdited = (photo) => Boolean(paramsOf(photo));

/** Whether `key` is an edited render of this photo; with `rev`, of that revision and the current source. */
function isRenderKeyOf(photo, key, rev) {
  const match = typeof key === 'string' && RENDER_KEY.exec(key);
  return Boolean(match && Number(match[1]) === Number(photo.id)
    && (rev === undefined || key.startsWith(`edits/edit_p${photo.id}_r${rev}_s${sourceTag(photo)}_`)));
}

/**
 * Deletes one render file of the photo that nothing names any more. Only a
 * key of its own render namespace is ever deleted; a download still
 * streaming it keeps its handle. Best effort, and the log says when not.
 */
async function dropRender(photo, key) {
  if (!key || !isRenderKeyOf(photo, key)) return;
  await getStorage().delete(key).catch((err) => {
    logger.warn(`Could not remove the edited render ${key} of photo ${photo.id}: ${err.message}`);
  });
}

/**
 * The edit as it is stored for this photo: the one rule every writer goes
 * through (a save, a batch copy of a preset, filter or pasted settings, the
 * default develop, a duplicate, an archive restore). Develop and noise
 * reduction mean nothing for a photo that is no camera RAW and are left out;
 * any change to a RAW is a develop from its sensor data, as the editor's
 * Save makes it: on the camera's preview, a render where LibRaw is missing
 * (a host without it, a restore onto one) would quietly edit that preview
 * instead of failing. Null for no edit.
 */
function storedEditParams(photo, params) {
  if (!params) return null;
  const raw = require('./rawDevelop').isRawPhoto(photo);
  const asked = raw ? params : { ...params, develop: false, nr: 0 };
  if (math.isIdentity(asked)) return null;
  return raw ? { ...asked, develop: true } : asked;
}

/**
 * The picture the render retouches, as far as the row tells, and the
 * budget a spot has there: a RAW's develop (at half size past
 * HALF_SIZE_OVER times the pixel limit), anything else decoded within the
 * pixel limit. Null without the photo's size.
 */
function retouchFrame(photo) {
  const width = Number(photo.width);
  const height = Number(photo.height);
  if (!(width > 0 && height > 0)) return null;
  const limit = maxPixels();
  let size = { width, height };
  if (require('./rawDevelop').isRawPhoto(photo)) {
    if (width * height > HALF_SIZE_OVER * limit) size = { width: Math.floor(width / 2), height: Math.floor(height / 2) };
  } else if (width * height > limit) {
    const scale = Math.sqrt(limit / (width * height));
    size = { width: Math.max(1, Math.floor(width * scale)), height: Math.max(1, Math.floor(height * scale)) };
  }
  return { ...size, budget_bytes: retouchBudgetBytes() };
}

/** Why an edit's retouch cannot be saved for this photo (a spot over the budget), or null. */
function retouchRefusal(photo, params) {
  const frame = params && params.spots && params.spots.length ? retouchFrame(photo) : null;
  const over = frame && require('../utils/photoEditLocal').retouchOverBudget(params, frame.width, frame.height, frame.budget_bytes);
  if (!over) return null;
  return {
    error: `Spot ${over.index + 1} needs ${Math.ceil(over.bytes / 2 ** 20)} MiB to be worked out on the server, more than the ${Math.floor(frame.budget_bytes / 2 ** 20)} MiB a retouch may take: make it smaller or split it into shorter strokes`,
    code: 'RETOUCH_TOO_LARGE',
    spot: over.index + 1,
  };
}

module.exports = {
  storedEditParams,
  EDIT_COLUMNS,
  maxPixels,
  retouchBudgetBytes,
  HALF_SIZE_OVER,
  retouchFrame,
  retouchRefusal,
  jpegQuality,
  concurrency,
  isVideoRow,
  EDIT_FILE_COLUMNS,
  APPLIED_COLUMNS,
  appliedView,
  renditionView,
  renditionRequestRow,
  withheldFromGuests,
  withEditColumns,
  SOURCE_COLUMNS,
  sourceTag,
  paramsOf,
  appliedParamsOf,
  isEdited,
  isRenderKeyOf,
  dropRender,
};
