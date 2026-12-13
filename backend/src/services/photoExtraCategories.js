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

async function isMultiCategoryEnabled() {
  return (await isFeatureEnabled('separateFolders')) && (await isFeatureEnabled('multiCategory'));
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
 * Replace one photo's categories: the first id becomes the primary, the rest
 * extras. An empty list clears them all.
 */
async function setPhotoCategories(trx, photo, categoryIds) {
  const ids = toIds(categoryIds);
  const [primary = null, ...extras] = ids;
  await trx('photos').where('id', photo.id).update({ category_id: primary });
  await trx(TABLE).where('photo_id', photo.id).del();
  if (extras.length) {
    await trx(TABLE).insert(extras.map((categoryId) => ({
      photo_id: photo.id, category_id: categoryId, event_id: photo.event_id,
    })));
  }
  return ids;
}

/**
 * Add `categoryId` to each photo: the primary where a photo has none, an
 * extra otherwise. Photos already in it are left alone.
 */
async function addCategory(trx, photos, categoryId) {
  const without = photos.filter((p) => p.category_id == null).map((p) => p.id);
  for (const part of chunks(without)) {
    await trx('photos').whereIn('id', part).update({ category_id: categoryId });
  }
  const withPrimary = photos.filter((p) => p.category_id != null && Number(p.category_id) !== Number(categoryId));
  if (!withPrimary.length) return;
  const existing = new Set();
  for (const part of chunks(withPrimary.map((p) => p.id))) {
    const rows = await trx(TABLE).whereIn('photo_id', part).where('category_id', categoryId).select('photo_id');
    rows.forEach((r) => existing.add(Number(r.photo_id)));
  }
  const rows = withPrimary
    .filter((p) => !existing.has(Number(p.id)))
    .map((p) => ({ photo_id: p.id, category_id: categoryId, event_id: p.event_id }));
  for (const part of chunks(rows)) await trx(TABLE).insert(part);
}

/**
 * Take `categoryId` off each photo. Where it was the primary, the oldest
 * extra moves up; a photo without extras ends up uncategorised.
 */
async function removeCategory(trx, photos, categoryId) {
  const ids = photos.map((p) => p.id);
  for (const part of chunks(ids)) {
    await trx(TABLE).whereIn('photo_id', part).where('category_id', categoryId).del();
  }
  const primaries = photos.filter((p) => Number(p.category_id) === Number(categoryId));
  if (!primaries.length) return;
  const extras = await extrasByPhoto(primaries.map((p) => p.id), trx);
  for (const photo of primaries) {
    const [next = null] = extras.get(Number(photo.id)) || [];
    await trx('photos').where('id', photo.id).update({ category_id: next });
    if (next != null) await trx(TABLE).where({ photo_id: photo.id, category_id: next }).del();
  }
}

/** Drop the extras of these photos (a legacy "set the category" replaces them all). */
async function clearExtras(trx, photoIds) {
  for (const part of chunks(toIds(photoIds))) await trx(TABLE).whereIn('photo_id', part).del();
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
  setPhotoCategories,
  addCategory,
  removeCategory,
  clearExtras,
  deleteForPhotos,
  deleteForCategory,
  deleteForEvent,
};
