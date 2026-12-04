'use strict';

/**
 * Migration 258: release branded short URLs whose gallery no longer exists
 * (issue 2708).
 *
 * gallery_short_urls.event_id declares ON DELETE CASCADE (migration 150), but
 * SQLite only honours that with `PRAGMA foreign_keys = ON`, which PicPeak does
 * not set. So on SQLite every gallery delete before this fix left its short
 * URLs behind: the slug stayed taken ("Short slug is already in use") and no
 * admin screen listed it, since short URLs are listed per gallery. The gallery
 * delete now removes them itself (galleryShortUrlService.releaseForEvent);
 * this removes the ones earlier deletes left, soft-deleted rows included, the
 * same way. On PostgreSQL the cascade has always fired, so it normally finds
 * nothing there; it runs on both engines all the same, for a database that
 * was moved over from SQLite.
 *
 * Idempotent: a second run finds no orphans.
 */
exports.up = async function up(knex) {
  if (!(await knex.schema.hasTable('gallery_short_urls'))) return;
  await knex('gallery_short_urls')
    .whereNotExists(function () {
      this.select(knex.raw('1')).from('events').whereRaw('events.id = gallery_short_urls.event_id');
    })
    .del();
};

// No-op by design: the removed rows pointed at galleries that are gone, and
// there is nothing to put back.
exports.down = async function down() {};
