/**
 * The rows that point at a photo and that no photo delete removed by hand:
 * transfer_files, photo_admin_marks and event_download_grants declare ON
 * DELETE CASCADE on photo_id, and photo_purchases.photo_id (migration 395,
 * a sold line item is kept), events.hero_photo_id and
 * photo_categories.hero_photo_id ON DELETE SET NULL.
 * SQLite only honours that with `PRAGMA foreign_keys = ON`, which PicPeak does
 * not set, so a gone photo left them behind. PostgreSQL runs the declared
 * actions itself, so this does nothing there.
 *
 * @param {import('knex').Knex.Transaction} trx
 * @param {Array<number>|import('knex').Knex.QueryBuilder} photoIds ids, or a
 *   subquery that selects them (read it before the photos go)
 */
async function clearPhotoDependents(trx, photoIds) {
  if (trx.client.config.client === 'pg') return;
  for (const table of ['transfer_files', 'photo_admin_marks', 'event_download_grants']) {
    await trx(table).whereIn('photo_id', photoIds).del();
  }
  await trx('photo_purchases').whereIn('photo_id', photoIds).update({ photo_id: null });
  await trx('events').whereIn('hero_photo_id', photoIds).update({ hero_photo_id: null });
  await trx('photo_categories').whereIn('hero_photo_id', photoIds).update({ hero_photo_id: null });
}

module.exports = { clearPhotoDependents };
