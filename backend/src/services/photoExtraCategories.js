/**
 * Several filter categories per photo (issue 2742, step 2; migration 396).
 *
 * A photo's primary category stays `photos.category_id`; the categories it
 * carries on top of that live in `photo_extra_categories`. Its effective
 * categories are the primary followed by the extras, without repeats.
 *
 * Behind the multiCategory feature flag, which needs separateFolders: while
 * either is off, readers see the primary category only and the extra rows
 * stay stored untouched.
 *
 * Writes keep one rule: a photo with any category has a primary one. Adding
 * a category to a photo without one makes it the primary; removing the
 * primary promotes the oldest extra.
 */
const { db } = require('../database/db');
const { isFeatureEnabled } = require('../middleware/requireFeatureFlag');

const TABLE = 'photo_extra_categories';
const CHUNK = 500;
const INSERT_BATCH = 100;

/** A missing table: SQLite says so in the message, PostgreSQL with 42P01. */
function isMissingTable(error) {
  return error?.code === '42P01' || /no such table/i.test(String(error?.message || ''));
}

async function isMultiCategoryEnabled() {
  try {
    return (await isFeatureEnabled('separateFolders')) && (await isFeatureEnabled('multiCategory'));
  } catch (error) {
    // No feature_flags table yet (a half-migrated database): one category
    // per photo, as before migration 396, rather than a failing photo list.
    // Any other failure is passed on (codex review): download permission
    // reads this, and a lookup that failed must not read as "off" there.
    if (isMissingTable(error)) return false;
    throw error;
  }
}

function chunks(ids) {
  const out = [];
  for (let i = 0; i < ids.length; i += CHUNK) out.push(ids.slice(i, i + CHUNK));
  return out;
}

const toIds = (values) => [...new Set((values || []).map(Number).filter((n) => Number.isInteger(n) && n > 0))];

/** Map photo id → extra category ids, oldest first. */
async function extrasByPhoto(photoIds, conn = db) {
  const map = new Map();
  const ids = toIds(photoIds);
  for (const part of chunks(ids)) {
    const rows = await conn(TABLE).whereIn('photo_id', part).orderBy('id', 'asc').select('photo_id', 'category_id');
    for (const row of rows) {
      const key = Number(row.photo_id);
      if (!map.has(key)) map.set(key, []);
      map.get(key).push(Number(row.category_id));
    }
  }
  return map;
}

/** Primary first, then the extras, without repeats or nulls. */
function effectiveIds(primaryId, extras = []) {
  const out = [];
  for (const id of [primaryId, ...extras]) {
    const n = Number(id);
    if (Number.isInteger(n) && n > 0 && !out.includes(n)) out.push(n);
  }
  return out;
}

/**
 * Narrow a photos query to photos in `categoryId`, primary or extra.
 * `column` is the qualified primary-category column of the query.
 */
function whereInCategory(query, categoryId, column = 'photos.category_id') {
  const photoIdColumn = column.replace(/category_id$/, 'id');
  return query.where(function () {
    this.where(column, categoryId).orWhereExists(function () {
      this.select(db.raw('1')).from(TABLE)
        .whereRaw(`${TABLE}.photo_id = ${photoIdColumn}`)
        .where(`${TABLE}.category_id`, categoryId);
    });
  });
}

/**
 * A subquery for whereExists / whereNotExists: the photo at `photoIdColumn`
 * carries an extra category whose downloads are off. Per-category download
 * permission (#640) with several categories: the most restrictive wins.
 */
function extraBlocksDownloads(photoIdColumn = 'photos.id') {
  return function () {
    this.select(db.raw('1')).from(`${TABLE} as xd`)
      .join('photo_categories as xdc', 'xdc.id', 'xd.category_id')
      .whereRaw(`xd.photo_id = ${photoIdColumn}`)
      // Every spelling parseBooleanInput reads as off (codex review): SQLite
      // keeps a string the categories route accepted, such as "false".
      .whereRaw("lower(trim(cast(xdc.allow_downloads as text))) in ('false', 'f', '0', 'no', 'off', '')");
  };
}

/**
 * Replace one photo's extra categories; the caller has set its primary
 * (photos.category_id) in the same transaction.
 */
async function setExtras(trx, photo, extraIds) {
  const ids = toIds(extraIds);
  await trx(TABLE).where('photo_id', photo.id).del();
  const rows = ids.map((categoryId) => ({ photo_id: photo.id, category_id: categoryId, event_id: photo.event_id }));
  for (let i = 0; i < rows.length; i += INSERT_BATCH) await trx(TABLE).insert(rows.slice(i, i + INSERT_BATCH));
  return ids;
}

/**
 * Add `categoryId` to each photo: the primary where a photo has none, an
 * extra otherwise. Photos already in it are left alone. Returns the ids of
 * the photos it changed.
 */
async function addCategory(trx, photos, categoryId) {
  const without = photos.filter((p) => p.category_id == null).map((p) => p.id);
  for (const part of chunks(without)) {
    await trx('photos').whereIn('id', part).update({ category_id: categoryId });
  }
  const withPrimary = photos.filter((p) => p.category_id != null && Number(p.category_id) !== Number(categoryId));
  const result = [...without];
  // Only these got a new primary: the automatic marker is about the primary.
  result.primaryChanged = new Set(without.map(Number));
  if (!withPrimary.length) return result;
  const existing = new Set();
  for (const part of chunks(withPrimary.map((p) => p.id))) {
    const rows = await trx(TABLE).whereIn('photo_id', part).where('category_id', categoryId).select('photo_id');
    rows.forEach((r) => existing.add(Number(r.photo_id)));
  }
  // An extra the automatic face categories added is a person's choice now:
  // their undo leaves it alone.
  for (const part of chunks([...existing])) {
    await trx(TABLE).whereIn('photo_id', part).where({ category_id: categoryId, auto_assigned: true })
      .update({ auto_assigned: false });
  }
  const added = withPrimary.filter((p) => !existing.has(Number(p.id)));
  const rows = added.map((p) => ({ photo_id: p.id, category_id: categoryId, event_id: p.event_id }));
  // Small batches: SQLite compiles a multi-row insert into one compound
  // SELECT, which it caps at 500 terms.
  for (let i = 0; i < rows.length; i += INSERT_BATCH) await trx(TABLE).insert(rows.slice(i, i + INSERT_BATCH));
  added.forEach((p) => result.push(p.id));
  return result;
}

/**
 * Take `categoryId` off each photo. Where it was the primary, the oldest
 * extra moves up; a photo without extras ends up uncategorised. Returns the
 * ids of the photos it changed.
 */
async function removeCategory(trx, photos, categoryId) {
  const ids = photos.map((p) => p.id);
  const hadExtra = new Set();
  for (const part of chunks(ids)) {
    const rows = await trx(TABLE).whereIn('photo_id', part).where('category_id', categoryId).select('photo_id');
    rows.forEach((r) => hadExtra.add(Number(r.photo_id)));
    await trx(TABLE).whereIn('photo_id', part).where('category_id', categoryId).del();
  }
  const primaries = photos.filter((p) => Number(p.category_id) === Number(categoryId));
  const changed = new Set([...hadExtra, ...primaries.map((p) => Number(p.id))]);
  // Photos whose new primary is an automatic extra (codex review): it moves
  // up still automatic (auto_categorized), so the face categories' undo
  // finds it, and the caller leaves their marker alone.
  const autoPromoted = new Set();
  for (const photo of primaries) {
    const next = await trx(TABLE).where('photo_id', photo.id).orderBy('id', 'asc').first('category_id', 'auto_assigned');
    const auto = Boolean(next) && (next.auto_assigned === true || Number(next.auto_assigned) === 1);
    await trx('photos').where('id', photo.id).update({ category_id: next ? Number(next.category_id) : null, auto_categorized: auto });
    if (next) await trx(TABLE).where({ photo_id: photo.id, category_id: Number(next.category_id) }).del();
    if (auto) autoPromoted.add(Number(photo.id));
  }
  const result = [...changed];
  result.autoPromoted = autoPromoted;
  // A new primary that is not automatic (codex review): only these lose the
  // marker, which is about the primary category.
  result.primaryChanged = new Set(primaries.map((p) => Number(p.id)).filter((id) => !autoPromoted.has(id)));
  return result;
}

/** Drop the extras of these photos (a legacy "set the category" replaces them all). */
async function clearExtras(trx, photoIds) {
  for (const part of chunks(toIds(photoIds))) await trx(TABLE).whereIn('photo_id', part).del();
}

/**
 * Photos without a primary category that still carry extras (the primary
 * was cleared while several categories were off): the oldest extra becomes
 * the primary, so every reader agrees on the photo's categories again.
 * `eventId` / `photoIds` narrow it to those photos. An automatic extra
 * (auto_assigned) moves up as an automatic primary (auto_categorized).
 */
async function promoteOrphanExtras(conn = db, { eventId = null, photoIds = null } = {}) {
  const query = conn(`${TABLE} as x`)
    .join('photos as p', 'p.id', 'x.photo_id')
    .whereNull('p.category_id')
    .orderBy('x.id', 'asc')
    .select('x.photo_id', 'x.category_id', 'x.auto_assigned');
  if (eventId != null) query.where('x.event_id', eventId);
  if (photoIds) query.whereIn('x.photo_id', toIds(photoIds));
  const rows = photoIds && !photoIds.length ? [] : await query;
  const first = new Map();
  for (const row of rows) if (!first.has(Number(row.photo_id))) first.set(Number(row.photo_id), row);
  for (const [photoId, row] of first) {
    const auto = row.auto_assigned === true || row.auto_assigned === 1 || row.auto_assigned === '1';
    // Only where the promotion won: a photo given a primary meanwhile keeps
    // this one as an extra (codex review).
    const promoted = await conn('photos').where('id', photoId).whereNull('category_id')
      .update({ category_id: Number(row.category_id), auto_categorized: auto });
    if (promoted) await conn(TABLE).where({ photo_id: photoId, category_id: Number(row.category_id) }).del();
  }
  return first.size;
}

/**
 * Remove the extras the automatic face categories added: those of an event
 * (`eventId`) or of some photos (`photoIds`). Returns how many went.
 */
async function deleteAutoExtras(conn, { eventId = null, photoIds = null } = {}) {
  if (eventId != null) return conn(TABLE).where({ event_id: eventId, auto_assigned: true }).del();
  let removed = 0;
  for (const part of chunks(toIds(photoIds))) {
    removed += await conn(TABLE).whereIn('photo_id', part).where('auto_assigned', true).del();
  }
  return removed;
}

async function deleteForPhotos(conn, photoIds) {
  await clearExtras(conn, photoIds);
}

async function deleteForCategory(conn, categoryId) {
  await conn(TABLE).where('category_id', categoryId).del();
}

async function deleteForEvent(conn, eventId) {
  await conn(TABLE).where('event_id', eventId).del();
}

module.exports = {
  TABLE,
  isMultiCategoryEnabled,
  extrasByPhoto,
  effectiveIds,
  whereInCategory,
  extraBlocksDownloads,
  setExtras,
  addCategory,
  removeCategory,
  clearExtras,
  promoteOrphanExtras,
  deleteAutoExtras,
  deleteForPhotos,
  deleteForCategory,
  deleteForEvent,
};
