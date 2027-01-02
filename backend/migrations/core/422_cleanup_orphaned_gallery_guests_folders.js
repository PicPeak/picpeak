'use strict';

/**
 * Migration 422: remove the guests, folders and other rows of deleted
 * galleries and photos that SQLite left behind (follow-up of migration 421).
 *
 * These foreign keys declare ON DELETE CASCADE or SET NULL, but SQLite only
 * honours that with `PRAGMA foreign_keys = ON`, which PicPeak does not set.
 * `PRAGMA foreign_key_check` after a gallery delete and a photo purge found
 * the rows below; the gallery delete (deleteEventRows), the photo purge
 * (photoTrash) and the folder watcher's removePhoto now remove or clear them
 * by hand. This does the same for what earlier deletes left, the way the
 * declared actions would have.
 *
 * Parents first, so their own orphans go in the same run: a guest, folder
 * or download job of a gone gallery, then what points at them. Global
 * categories carry no event_id and are never touched.
 *
 * IDs are AUTOINCREMENT, so no orphan ever re-attached to a new gallery,
 * photo, guest or folder: this is dead weight, not a leak. PostgreSQL
 * enforces the actions, so the migration skips it. Idempotent: a second run
 * finds no orphans.
 */

const CASCADE = [
  ['gallery_guests', 'event_id', 'events'],
  ['photo_categories', 'event_id', 'events'],
  ['download_jobs', 'event_id', 'events'],
  ['download_job_recipients', 'job_id', 'download_jobs'],
  ['download_job_recipients', 'guest_id', 'gallery_guests'],
  ['guest_invites', 'event_id', 'events'],
  ['guest_invites', 'guest_id', 'gallery_guests'],
  ['guest_verification_codes', 'event_id', 'events'],
  ['folder_requests', 'event_id', 'events'],
  ['slug_redirects', 'event_id', 'events'],
  ['export_jobs', 'event_id', 'events'],
  ['event_payment_plans', 'event_id', 'events'],
  ['photo_checkout_verifications', 'gallery_id', 'events'],
  ['photo_purchases', 'gallery_id', 'events'],
  ['photo_purchases', 'photo_id', 'photos'],
  ['transfer_files', 'photo_id', 'photos'],
  ['photo_admin_marks', 'photo_id', 'photos'],
  ['event_download_grants', 'photo_id', 'photos'],
  ['event_category_chapters', 'category_id', 'photo_categories'],
  ['event_category_order', 'category_id', 'photo_categories'],
  ['photo_extra_categories', 'category_id', 'photo_categories'],
];

const SET_NULL = [
  ['customer_documents', 'event_id', 'events'],
  ['customer_document_requests', 'event_id', 'events'],
  ['photo_purchase_orders', 'gallery_id', 'events'],
  ['photo_purchase_orders', 'promo_gallery_id', 'events'],
  ['licence_requests', 'gallery_id', 'events'],
  ['image_licences', 'gallery_id', 'events'],
  ['events', 'hero_photo_id', 'photos'],
  ['photo_categories', 'hero_photo_id', 'photos'],
  ['favorite_lists', 'guest_id', 'gallery_guests'],
  ['guest_mark_snapshots', 'guest_id', 'gallery_guests'],
  ['photo_feedback', 'guest_id', 'gallery_guests'],
  ['photos', 'uploader_guest_id', 'gallery_guests'],
  ['selection_submissions', 'guest_id', 'gallery_guests'],
];

async function applies(knex, table, column, parent) {
  return (await knex.schema.hasTable(table))
    && (await knex.schema.hasColumn(table, column))
    && (await knex.schema.hasTable(parent));
}

// Aliased: events, photos and photo_categories are parents and children here.
const orphaned = (knex, table, column, parent) => function () {
  this.select(knex.raw('1')).from(`${parent} as p`).whereRaw(`p.id = ${table}.${column}`);
};

exports.up = async function up(knex) {
  if (knex.client.config.client === 'pg') return;
  for (const [table, column, parent] of CASCADE) {
    if (!(await applies(knex, table, column, parent))) continue;
    await knex(table).whereNotNull(column)
      .whereNotExists(orphaned(knex, table, column, parent))
      .del();
  }
  for (const [table, column, parent] of SET_NULL) {
    if (!(await applies(knex, table, column, parent))) continue;
    await knex(table).whereNotNull(column)
      .whereNotExists(orphaned(knex, table, column, parent))
      .update({ [column]: null });
  }
};

// No-op by design: the removed rows pointed at galleries, photos, guests and
// folders that are gone, and there is nothing to put back.
exports.down = async function down() {};
