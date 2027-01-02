'use strict';

/**
 * Migration 421: remove the rows of deleted galleries and photos that SQLite
 * left behind.
 *
 * The seven tables below declare their foreign keys ON DELETE CASCADE (and
 * two columns ON DELETE SET NULL), but SQLite only honours that with
 * `PRAGMA foreign_keys = ON`, which PicPeak does not set. The gallery delete
 * (deleteEventRows), the photo purge (photoTrash), the folder watcher's
 * removePhoto, the category delete and the admin delete did not remove or
 * clear them by hand, so a backup restore drill (`PRAGMA foreign_key_check`)
 * reported "rows point at missing parents". Those paths now do it; this
 * removes what earlier deletes left, the way the declared actions would have:
 *
 *   event_customer_assignments  event_id, customer_account_id: delete;
 *                               assigned_by_admin_id: set null
 *   image_access_logs           photo_id, event_id: delete
 *   event_category_order        event_id, category_id (photo_categories): delete
 *   event_feedback_settings     event_id: delete
 *   feedback_identity_adoptions event_id: delete
 *   photo_feedback              photo_id, event_id: delete;
 *                               guest_id (gallery_guests): set null
 *   external_import_exclusions  event_id: delete
 *
 * IDs are AUTOINCREMENT, so no orphan ever re-attached to a new gallery or
 * photo: this is dead weight, not a leak. PostgreSQL enforces the cascades,
 * so the migration skips it. Idempotent: a second run finds no orphans.
 */

const CASCADE = [
  ['event_customer_assignments', 'event_id', 'events'],
  ['event_customer_assignments', 'customer_account_id', 'customer_accounts'],
  ['image_access_logs', 'photo_id', 'photos'],
  ['image_access_logs', 'event_id', 'events'],
  ['event_category_order', 'event_id', 'events'],
  ['event_category_order', 'category_id', 'photo_categories'],
  ['event_feedback_settings', 'event_id', 'events'],
  ['feedback_identity_adoptions', 'event_id', 'events'],
  ['photo_feedback', 'photo_id', 'photos'],
  ['photo_feedback', 'event_id', 'events'],
  ['external_import_exclusions', 'event_id', 'events'],
];

const SET_NULL = [
  ['event_customer_assignments', 'assigned_by_admin_id', 'admin_users'],
  ['photo_feedback', 'guest_id', 'gallery_guests'],
];

async function applies(knex, table, column, parent) {
  return (await knex.schema.hasTable(table))
    && (await knex.schema.hasColumn(table, column))
    && (await knex.schema.hasTable(parent));
}

const orphaned = (knex, table, column, parent) => function () {
  this.select(knex.raw('1')).from(parent).whereRaw(`${parent}.id = ${table}.${column}`);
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

// No-op by design: the removed rows pointed at galleries, photos and
// accounts that are gone, and there is nothing to put back.
exports.down = async function down() {};
