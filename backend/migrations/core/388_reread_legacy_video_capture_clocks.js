'use strict';

// A video's captured_at_wall holds its recording clock since issue 2705, and
// the capture backfill probes a video while that is NULL. Before, no code
// stored one: replacePhoto ran the photo EXIF reader on a replacement video
// and wrote '' (read, none), with no date, so the backfill would skip that
// video for good. No video '' written before this release comes from a probe
// of its tags, so every one is put back to NULL once, and the next capture
// backfill run reads it (and fills a missing date). A photo's '' is the EXIF
// reader's own answer and stays.
//
// Irreversible by design: which '' was there before cannot be told apart
// from one the backfill writes afterwards, and NULL only means "read again".

exports.up = async function (db) {
  if (!await db.schema.hasTable('photos')) return;
  for (const column of ['captured_at_wall', 'media_type', 'type', 'mime_type']) {
    if (!await db.schema.hasColumn('photos', column)) return;
  }
  await db('photos')
    .where('captured_at_wall', '')
    .where(function () {
      this.where('media_type', 'video').orWhere('type', 'video').orWhere('mime_type', 'like', 'video/%');
    })
    .update({ captured_at_wall: null });
};

exports.down = async function () {};
