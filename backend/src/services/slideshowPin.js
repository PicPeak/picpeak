/**
 * What a Live Slideshow pinned with events.show_category_id may show (#202).
 *
 * A filter category pins the slideshow to its photos; a folder (issue 1786)
 * to the folder and everything below it. A global (pre-265) folder has no
 * event tree, so just itself. Rows that still carry their folder in
 * category_id (an older backup restored) match on that column only while
 * they have no folder_id, the way the grid reads them (folderIdOf): once
 * moved, the explicit folder decides. With several categories per photo
 * (issue 2742, multiCategory) a category pin takes the photos that carry it
 * as an extra category too.
 *
 * One reading for the photo list (galleryQueryService), the session and
 * state counts (routes/gallery/slideshow.js) and the media routes
 * (routes/gallery/media.js): the counts and the by-id check used to read
 * category_id only, so a folder pin counted nothing and refused every photo
 * the list showed.
 */
const { db } = require('../database/db');
const { parseBooleanInput } = require('../utils/parsers');
const folderTree = require('./folderTreeService');
const extraCategories = require('./photoExtraCategories');

/** The event's pin: { folderIds } or { categoryId, multiCategory }, null without one. */
async function slideshowPinScope(event) {
  if (!event?.show_category_id) return null;
  const pinned = await db('photo_categories').where('id', event.show_category_id).first('id', 'is_folder', 'event_id');
  if (pinned && parseBooleanInput(pinned.is_folder, false)) {
    const ids = pinned.event_id ? await folderTree.subtreeIds(event.id, pinned.id) : [Number(pinned.id)];
    return { folderIds: ids.map(Number) };
  }
  return { categoryId: Number(event.show_category_id), multiCategory: await extraCategories.isMultiCategoryEnabled() };
}

/** Narrow a photos query to the pin. */
function whereInSlideshowPin(query, scope) {
  if (!scope) return query;
  if (scope.folderIds) {
    return query.where((q) => q.whereIn('photos.folder_id', scope.folderIds)
      .orWhere((legacy) => legacy.whereNull('photos.folder_id').whereIn('photos.category_id', scope.folderIds)));
  }
  if (scope.multiCategory) return extraCategories.whereInCategory(query, scope.categoryId, 'photos.category_id');
  return query.where('photos.category_id', scope.categoryId);
}

/** Whether a photo row ({ id, folder_id, category_id }) lies inside the pin. */
async function photoInSlideshowPin(photo, scope) {
  if (!scope) return true;
  if (scope.folderIds) {
    if (photo.folder_id != null) return scope.folderIds.includes(Number(photo.folder_id));
    return scope.folderIds.includes(Number(photo.category_id));
  }
  if (Number(photo.category_id) === scope.categoryId) return true;
  if (!scope.multiCategory) return false;
  const extra = await db(extraCategories.TABLE)
    .where({ photo_id: photo.id, category_id: scope.categoryId })
    .first('id');
  return Boolean(extra);
}

module.exports = { slideshowPinScope, whereInSlideshowPin, photoInSlideshowPin };
