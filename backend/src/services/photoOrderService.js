/**
 * The photographer's own photo order (migration 406, photos.sort_order).
 *
 * A gallery's order is one sequence across the whole event, so "All photos",
 * every category and every folder show that sequence, filtered. Arranging is
 * usually done one category or folder at a time, so saving a new order for a
 * SUBSET of photos must not move anything else: the subset keeps exactly the
 * slots it already held and is refilled in the new order ("reslot"). Photos
 * never arranged (NULL) are first given the positions after the arranged
 * ones, oldest upload first, which is where the gallery already shows them.
 *
 *   today      a1 a2 b1 b2 n1 n2     (a = Ceremony, b = Reception, n = new)
 *   send       [b2, n1, b1]          (Reception, in its new order)
 *   slots      3, 4, 5               (where b1 b2 n1 are today)
 *   result     a1 a2 b2 n1 b1 n2     (Ceremony and n2 did not move)
 *
 * A photo can be in several categories (primary + photo_extra_categories).
 * It has one slot, so arranging Reception also moves a Reception photo that
 * is in Ceremony too, among the Ceremony photos; photos only in Ceremony keep
 * their order. A per-category order would avoid that, at the price of a
 * second order table and an "All photos" that disagrees with the categories.
 *
 * Photos in the trash keep the number they had; only live photos are
 * numbered, so a save renumbers the live ones 1..N.
 */
const { db } = require('../database/db');
const { livePhotos } = require('../utils/photoVisibility');

/** The most ids one save may name. */
const MAX_ORDER_IDS = 50000;
// Rows per UPDATE … CASE statement: well under SQLite's 999 bound parameters
// (two per row plus the IN list).
const UPDATE_CHUNK = 250;
/** The event default that shows guests the photographer's order. */
const CUSTOM_DEFAULT = 'custom_asc';

/**
 * The photographer's order on a photos query: arranged photos by sort_order,
 * then the rest oldest upload first, photos.id last (#1172: ties are normal
 * after a bulk import). The CASE keeps NULLs last on both engines. One
 * direction only: a hand-made order is not something to reverse.
 */
function orderByPhotographer(query, table = 'photos') {
  return query
    .orderByRaw(`CASE WHEN ${table}.sort_order IS NULL THEN 1 ELSE 0 END`)
    .orderBy(`${table}.sort_order`, 'asc')
    .orderBy(`${table}.uploaded_at`, 'asc')
    .orderBy(`${table}.id`, 'asc');
}

class PhotoOrderError extends Error {
  constructor(message, { code, photoIds } = {}) {
    super(message);
    this.code = code;
    this.photoIds = photoIds;
  }
}

/**
 * Pure: the new position for every photo of the event.
 *
 * @param {number[]} currentOrder   every live photo id of the event, in today's order
 * @param {number[]} subsetNewOrder the ids being arranged, in their new order
 * @returns {Map<number, number>}   id -> 1-based position, for the whole event
 */
function reslot(currentOrder, subsetNewOrder) {
  const index = new Map(currentOrder.map((id, i) => [id, i]));
  if (new Set(subsetNewOrder).size !== subsetNewOrder.length) {
    throw new PhotoOrderError('photo ids repeat');
  }
  const unknown = subsetNewOrder.filter((id) => !index.has(id));
  if (unknown.length) {
    // Usually a photo deleted while the dialog was open: the code and the ids
    // let the dialog reload and keep the rest of the arrangement.
    throw new PhotoOrderError(`photos not in this gallery: ${unknown.slice(0, 5).join(', ')}`,
      { code: 'PHOTOS_NOT_IN_GALLERY', photoIds: unknown });
  }

  const slots = subsetNewOrder.map((id) => index.get(id)).sort((a, b) => a - b);
  const next = currentOrder.slice();
  subsetNewOrder.forEach((id, i) => { next[slots[i]] = id; });
  return new Map(next.map((id, i) => [id, i + 1]));
}

/** Every live photo of the event in today's photographer's order. */
async function currentOrder(eventId, conn = db) {
  return orderByPhotographer(livePhotos(conn).where({ event_id: eventId }))
    .select('id', 'sort_order');
}

/**
 * Save a new order for `photoIds` (all or part of the event), in one
 * transaction. Only rows whose position changes are written. Download
 * archives are not touched: their entries do not depend on the order.
 *
 * The event row is locked first (PostgreSQL; SQLite has one writer anyway),
 * so two saves of the same gallery run one after the other: the second one
 * reads the order the first one wrote instead of mixing the two.
 *
 * `makeDefault` also makes "Photographer's order" the gallery's default sort.
 * It is the photographer's choice (a checkbox in the dialog), never implied:
 * a gallery that defaults to, say, capture date keeps it. `defaultChangedFrom`
 * is the previous default when this save changed it, for the activity log.
 */
async function saveOrder(eventId, photoIds, { makeDefault = false } = {}) {
  return db.transaction(async (trx) => {
    const eventQuery = trx('events').where({ id: eventId }).first('id', 'default_photo_sort');
    if (trx.client.config.client === 'pg') eventQuery.forUpdate();
    const event = await eventQuery;
    const rows = await currentOrder(eventId, trx);
    const positions = reslot(rows.map((r) => r.id), photoIds);
    const changed = rows
      .filter((r) => r.sort_order == null || Number(r.sort_order) !== positions.get(r.id))
      .map((r) => [r.id, positions.get(r.id)]);
    for (let start = 0; start < changed.length; start += UPDATE_CHUNK) {
      const chunk = changed.slice(start, start + UPDATE_CHUNK);
      await livePhotos(trx)
        .where({ event_id: eventId })
        .whereIn('id', chunk.map(([id]) => id))
        .update({
          // The cast: PostgreSQL would otherwise type the bare parameters as text.
          sort_order: trx.raw(`CASE id ${chunk.map(() => 'WHEN ? THEN CAST(? AS INTEGER)').join(' ')} END`, chunk.flat()),
        });
    }
    const before = event?.default_photo_sort || null;
    let defaultChangedFrom = null;
    if (makeDefault && before !== CUSTOM_DEFAULT) {
      await trx('events').where({ id: eventId }).update({ default_photo_sort: CUSTOM_DEFAULT });
      defaultChangedFrom = before || 'upload_date_desc';
    }
    return {
      updated: changed.length,
      total: rows.length,
      default_photo_sort: defaultChangedFrom ? CUSTOM_DEFAULT : before,
      defaultChangedFrom,
    };
  });
}

module.exports = {
  MAX_ORDER_IDS, CUSTOM_DEFAULT, PhotoOrderError, orderByPhotographer, reslot, currentOrder, saveOrder,
};
