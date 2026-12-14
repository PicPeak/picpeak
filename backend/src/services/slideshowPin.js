/**
 * What a Live Slideshow pinned with events.show_category_id may show (#202).
 *
 * A filter category pins the slideshow to its photos; a folder (issue 1786)
 * to the folder and everything below it. A global (pre-265) folder has no
 * event tree, so just itself. Rows that still carry their folder in
 * category_id (an older backup restored) match on that column only while
 * they have no folder_id, the way the grid reads them (folderIdOf): once
 * moved, the explicit folder decides.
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

/** The event's pin: { folderIds } or { categoryId }, null without one. */
async function slideshowPinScope(event) {
  if (!event?.show_category_id) return null;
  const pinned = await db('photo_categories').where('id', event.show_category_id).first('id', 'is_folder', 'event_id');
  if (pinned && parseBooleanInput(pinned.is_folder, false)) {
    const ids = pinned.event_id ? await folderTree.subtreeIds(event.id, pinned.id) : [Number(pinned.id)];
    return { folderIds: ids.map(Number) };
  }
  return { categoryId: Number(event.show_category_id) };
}

/** Narrow a photos query to the pin. */
function whereInSlideshowPin(query, scope) {
  if (!scope) return query;
  if (scope.folderIds) {
    return query.where((q) => q.whereIn('photos.folder_id', scope.folderIds)
      .orWhere((legacy) => legacy.whereNull('photos.folder_id').whereIn('photos.category_id', scope.folderIds)));
  }
  return query.where('photos.category_id', scope.categoryId);
}

/** Whether a photo row ({ folder_id, category_id }) lies inside the pin. */
function photoInSlideshowPin(photo, scope) {
  if (!scope) return true;
  if (scope.folderIds) {
    if (photo.folder_id != null) return scope.folderIds.includes(Number(photo.folder_id));
    return scope.folderIds.includes(Number(photo.category_id));
  }
  return Number(photo.category_id) === scope.categoryId;
}

module.exports = { slideshowPinScope, whereInSlideshowPin, photoInSlideshowPin };
