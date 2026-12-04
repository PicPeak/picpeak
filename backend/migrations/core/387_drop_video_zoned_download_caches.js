'use strict';

// A download ZIP now shows a video's UTC instant in the studio's time zone
// (business_profile.timezone) instead of the server's (issue 2705). A cached
// gallery archive built before shows those videos in the server's zone, so
// it is dropped once and rebuilt on the next download, as migration 377 did:
// only where the studio has a zone other than the server's, and only for a
// gallery holding such a video (a captured_at and no recorded clock of its
// own). A video whose clock the capture backfill reads later drops its
// archive then. Ready download jobs are left alone, as in 377.
//
// Irreversible by design: there is nothing to restore.

function studioZoneDiffers(timezone) {
  const zone = String(timezone || '').trim();
  if (!zone) return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: zone });
  } catch (_) {
    return false;
  }
  return zone !== Intl.DateTimeFormat().resolvedOptions().timeZone;
}

exports.up = async function (db) {
  for (const [table, column] of [
    ['events', 'download_zip_path'], ['photos', 'captured_at_wall'], ['business_profile', 'timezone'],
  ]) {
    if (!await db.schema.hasTable(table) || !await db.schema.hasColumn(table, column)) return;
  }
  const profile = await db('business_profile').where({ id: 1 }).first('timezone');
  if (!studioZoneDiffers(profile && profile.timezone)) return;

  const zonedVideoEvents = db('photos')
    .where(function () {
      this.where('media_type', 'video').orWhere('type', 'video').orWhere('mime_type', 'like', 'video/%');
    })
    .whereNotNull('captured_at')
    .where(function () {
      this.whereNull('captured_at_wall').orWhere('captured_at_wall', '');
    })
    .select('event_id');
  await db('events').whereNotNull('download_zip_path').whereIn('id', zonedVideoEvents)
    .update({ download_zip_path: null, download_zip_generated_at: null });
};

exports.down = async function () {};
