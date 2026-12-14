/**
 * Rule-based auto-categorisation from face counts (#1074 phase 3).
 *
 * Once faces are detected, `photos.face_count` is a free
 * input for the sorting @bluecow94 asked for in discussion #1069. This is a
 * small rule list, not a classifier — the point is that it is predictable and
 * explainable, which a photographer can work with.
 *
 * THREE NON-NEGOTIABLE RULES, in order of importance:
 *
 *   1. It only ever fills an EMPTY category. It never overwrites a category
 *      a photographer set, because a human assignment is a decision and this
 *      is a heuristic. There is no configuration that changes this.
 *
 *   2. Everything it does is marked `auto_categorized = true`, so "undo all
 *      automatic categories" is one query rather than an archaeology
 *      exercise.
 *
 *   3. It is a separate step from detection and separately enableable. Some
 *      photographers want the sorting and not the people strip.
 *
 * With several categories per photo on (issue 2742), a photo whose primary
 * category a person set gets the rule's category ON TOP, as an extra marked
 * `auto_assigned` — the person's category stays where it is, so rule 1
 * holds — and undo removes those rows too. Off, only empty photos are
 * touched, as before.
 */

const { db } = require('../database/db');
const logger = require('../utils/logger');
const { getThresholds } = require('./faceSettings');
const extraCategories = require('./photoExtraCategories');

/**
 * Category slugs this engine manages, in evaluation order. First match wins.
 *
 * `minFaceAreaRatio` on Portraits is what separates "a portrait of someone"
 * from "someone happens to be in this landscape" — one face in the frame
 * means nothing without knowing how much of the frame it occupies.
 */
const RULES = [
  {
    slug: 'details',
    name: 'Details',
    match: (photo) => photo.face_count === 0,
  },
  {
    slug: 'portraits',
    name: 'Portraits',
    match: (photo, ctx) => photo.face_count === 1 && ctx.largestFaceAreaRatio >= 0.08,
  },
  {
    slug: 'small-groups',
    name: 'Small groups',
    match: (photo) => photo.face_count >= 2 && photo.face_count <= 5,
  },
  {
    slug: 'groups',
    name: 'Groups',
    match: (photo) => photo.face_count > 5,
  },
];

/**
 * Find or create the event-scoped category for a rule.
 *
 * Event-scoped rather than global: these are generated categories, and
 * polluting every gallery's category list with them would be worse than the
 * duplication. An existing GLOBAL category with the same slug is reused when
 * present, so an operator who already has "Portraits" keeps one.
 */
async function resolveCategory(eventId, rule, cache) {
  if (cache.has(rule.slug)) return cache.get(rule.slug);

  const inScope = function () {
    this.where('event_id', eventId).orWhere('is_global', true);
  };
  // Filter categories only (codex review of issue 2742): a folder with the
  // rule's slug is no category a photo can carry, and its slug is taken, so
  // the rule has nothing to assign in this gallery.
  let category = await db('photo_categories')
    .where('slug', rule.slug)
    .where(inScope)
    .where((q) => q.where('is_folder', false).orWhereNull('is_folder'))
    .first();

  if (!category && await db('photo_categories').where('slug', rule.slug).where(inScope).first('id')) {
    cache.set(rule.slug, null);
    return null;
  }

  if (!category) {
    const [inserted] = await db('photo_categories').insert({
      name: rule.name,
      slug: rule.slug,
      is_global: false,
      event_id: eventId,
      created_at: new Date().toISOString(),
    }).returning('id');
    const id = typeof inserted === 'object' ? inserted.id : inserted;
    category = { id, slug: rule.slug };
  }

  cache.set(rule.slug, category);
  return category;
}

/** auto_categorized is false or (rows from before its default) NULL. */
function notAutoCategorized() {
  this.where('auto_categorized', false).orWhereNull('auto_categorized');
}

/**
 * Several categories per photo: add `categoryId` to a photo a person
 * categorised, as an automatic extra. Guarded like the primary update in
 * categorizeEvent — the scan result it was matched against, and the photo
 * still holding a person's primary category — and left alone when the
 * photo already carries the category in any way. True when it added one.
 */
async function addExtra(photo, categoryId) {
  return db.transaction(async (trx) => {
    const query = trx('photos')
      .where({ id: photo.id, face_status: 'done' })
      .modify((q) => {
        if (photo.face_count == null) q.whereNull('face_count');
        else q.where('face_count', photo.face_count);
      })
      .whereNotNull('category_id')
      .whereNot('category_id', categoryId)
      .where(notAutoCategorized)
      .first('id', 'event_id');
    // Locked on PostgreSQL (codex review): a changed-file refresh or a manual
    // category change between this check and the insert would otherwise
    // leave a category matched against the previous state.
    if (trx.client.config.client === 'pg') query.forUpdate();
    const current = await query;
    if (!current) return false;
    const held = await trx(extraCategories.TABLE).where({ photo_id: photo.id, category_id: categoryId }).first('id');
    if (held) return false;
    // A second writer racing on PostgreSQL meets the unique index instead.
    await trx(extraCategories.TABLE)
      .insert({ photo_id: photo.id, category_id: categoryId, event_id: current.event_id, auto_assigned: true })
      .onConflict(['photo_id', 'category_id']).ignore();
    return true;
  });
}

/**
 * Apply the rules to one event.
 *
 * Only touches photos that have been face-scanned (`face_status = 'done'`)
 * and have no category. Returns a per-slug tally.
 */
async function categorizeEvent(eventId, { photoIds = null } = {}) {
  const thresholds = await getThresholds();
  if (!thresholds.face_auto_categorize_enabled) {
    return { skipped: true, reason: 'disabled' };
  }

  // Read before any transaction below: on SQLite that holds the only connection.
  const multiCategory = await extraCategories.isMultiCategoryEnabled();
  const photos = await db('photos')
    .where({ event_id: eventId, face_status: 'done' })
    // Rule 1, enforced in the query rather than trusted to a later branch.
    // With several categories, a photo a person categorised takes the rule's
    // category as an extra (addExtra), never in place of theirs. One this
    // engine categorised is left alone, as before.
    .modify((q) => {
      // After a scan only the scanned photos take an extra (codex review): a
      // photo a person categorised stays eligible for good, and reading them
      // all again after every scan made a gallery's scans quadratic. The
      // explicit run (no photoIds) still covers the whole gallery.
      if (multiCategory) {
        q.where((w) => {
          w.whereNull('category_id');
          w.orWhere((m) => {
            m.where(notAutoCategorized).whereNotNull('category_id');
            if (photoIds) m.whereIn('id', photoIds);
          });
        });
      } else q.whereNull('category_id');
    })
    .select('id', 'event_id', 'category_id', 'face_count', 'width', 'height');

  if (!photos.length) return { assigned: 0, byCategory: {} };

  // One query for every face box in the event, rather than one per photo.
  // In batches (codex review): an explicit run can take thousands of photos.
  const faceRows = [];
  const photoIdList = photos.map((p) => p.id);
  for (let i = 0; i < photoIdList.length; i += 500) {
    faceRows.push(...await db('photo_faces')
      .where({ event_id: eventId })
      .whereIn('photo_id', photoIdList.slice(i, i + 500))
      .select('photo_id', 'bbox_w', 'bbox_h'));
  }

  const largestByPhoto = new Map();
  for (const row of faceRows) {
    const area = (row.bbox_w || 0) * (row.bbox_h || 0);
    if (area > (largestByPhoto.get(row.photo_id) || 0)) {
      largestByPhoto.set(row.photo_id, area);
    }
  }

  // The extras these photos already carry, read once: a photo that has the
  // rule's category needs no transaction (codex review).
  const heldExtras = new Set();
  // And which of them this engine added, per photo: a new scan result makes
  // the others stale (codex review).
  const autoExtrasOf = new Map();
  const categorised = photos.filter((p) => p.category_id != null).map((p) => p.id);
  for (let i = 0; i < categorised.length; i += 500) {
    (await db(extraCategories.TABLE).whereIn('photo_id', categorised.slice(i, i + 500)).select('photo_id', 'category_id', 'auto_assigned'))
      .forEach((r) => {
        heldExtras.add(`${r.photo_id}:${r.category_id}`);
        if (r.auto_assigned === true || Number(r.auto_assigned) === 1) {
          const key = Number(r.photo_id);
          if (!autoExtrasOf.has(key)) autoExtrasOf.set(key, []);
          autoExtrasOf.get(key).push(Number(r.category_id));
        }
      });
  }
  // Drop the automatic extras of a photo the rules now put elsewhere, or
  // nowhere: the rules are exclusive, so one scan result has one category.
  const dropStaleAutoExtras = async (photo, keepCategoryId) => {
    const stale = (autoExtrasOf.get(Number(photo.id)) || []).filter((id) => id !== keepCategoryId);
    if (!stale.length) return;
    // Only while the photo still has the scan result this run read (codex
    // review): a newer scan has its own result, and its own run.
    await db(extraCategories.TABLE).where({ photo_id: photo.id, auto_assigned: true }).whereIn('category_id', stale)
      .whereExists(function () {
        this.select(db.raw('1')).from('photos')
          .where({ 'photos.id': photo.id, 'photos.face_status': 'done' })
          .modify((q) => {
            if (photo.face_count == null) q.whereNull('photos.face_count');
            else q.where('photos.face_count', photo.face_count);
          });
      })
      .del();
    stale.forEach((id) => heldExtras.delete(`${photo.id}:${id}`));
  };

  const cache = new Map();
  const byCategory = {};
  let assigned = 0;

  for (const photo of photos) {
    const frameArea = (photo.width || 0) * (photo.height || 0);
    const ctx = {
      largestFaceAreaRatio: frameArea > 0
        ? (largestByPhoto.get(photo.id) || 0) / frameArea
        : 0,
    };

    const rule = RULES.find((r) => r.match(photo, ctx));
    const category = rule ? await resolveCategory(eventId, rule, cache) : null;
    if (photo.category_id != null) await dropStaleAutoExtras(photo, category ? Number(category.id) : null);
    if (!rule || !category) continue;

    if (photo.category_id != null) {
      if (Number(photo.category_id) === Number(category.id)) continue;
      if (heldExtras.has(`${photo.id}:${category.id}`)) continue;
      if (await addExtra(photo, category.id)) {
        assigned += 1;
        byCategory[rule.slug] = (byCategory[rule.slug] || 0) + 1;
      }
      continue;
    }

    // Guard the UPDATE on category_id still being NULL. Between the SELECT
    // above and here a photographer may have set one by hand, and their
    // choice wins — rule 1 is not a best-effort.
    //
    // And on the scan result the rule was matched against (issue 2108): a
    // purge or a re-queue since the SELECT took the photo out of 'done', and
    // a re-scan that has finished since may have found other faces.
    const updated = await db('photos')
      .where({ id: photo.id, face_status: 'done' })
      .modify((q) => {
        if (photo.face_count == null) q.whereNull('face_count');
        else q.where('face_count', photo.face_count);
      })
      .whereNull('category_id')
      .update({ category_id: category.id, auto_categorized: true });

    if (updated > 0) {
      assigned += updated;
      byCategory[rule.slug] = (byCategory[rule.slug] || 0) + updated;
    }
  }

  logger.info(
    `faceAutoCategories: assigned ${assigned} photo(s) in event ${eventId} `
    + `(${Object.entries(byCategory).map(([k, v]) => `${k}=${v}`).join(', ') || 'none'})`
  );
  return { assigned, byCategory };
}

/**
 * Undo every automatic assignment for an event.
 *
 * Clears only rows this engine set — a photographer's own categories are
 * untouched, which is the entire reason `auto_categorized` exists.
 */
async function undoEvent(eventId) {
  // Read before the transaction: on SQLite that holds the only connection.
  const multiCategory = await extraCategories.isMultiCategoryEnabled();
  const { cleared, clearedExtras } = await db.transaction(async (trx) => {
    // The automatic extras go whichever way the flag is set: off, they
    // would only come back with the flag.
    const removedExtras = await extraCategories.deleteAutoExtras(trx, { eventId });
    const clearedPrimaries = await trx('photos')
      .where({ event_id: eventId, auto_categorized: true })
      .update({ category_id: null, auto_categorized: false });
    // A photo left with a person's extra category but no primary: the
    // oldest extra moves up, so it keeps one (off, the flag's switch-on
    // does this).
    if (multiCategory) await extraCategories.promoteOrphanExtras(trx, { eventId });
    return { cleared: clearedPrimaries, clearedExtras: removedExtras };
  });

  logger.info(`faceAutoCategories: cleared ${cleared} automatic category assignment(s) and ${clearedExtras} automatic extra category(ies) in event ${eventId}`);
  return { cleared, clearedExtras };
}

module.exports = { categorizeEvent, undoEvent };
