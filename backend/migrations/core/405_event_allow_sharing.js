/**
 * Migration 405: a Share button in the gallery header, switchable per gallery.
 *
 * events.allow_sharing: off by default, so existing galleries look exactly
 * as before and no live gallery gains a "post to Facebook" menu its
 * photographer never chose. New galleries take the Settings > Events default
 * (app_settings `event_default_allow_sharing`), applied at creation like the
 * other `event_default_*` keys. No app_settings row is seeded: the settings
 * save upserts, and a missing key reads as off.
 *
 * The button hands out the gallery's guest share link, so it gives nobody
 * access the link does not already give; it only makes passing it on easier.
 *
 * Additive, hasColumn-guarded, safe to re-run.
 */
exports.up = async function (knex) {
  if (await knex.schema.hasTable('events')
    && !(await knex.schema.hasColumn('events', 'allow_sharing'))) {
    await knex.schema.alterTable('events', (t) => {
      t.boolean('allow_sharing').notNullable().defaultTo(false);
    });
  }
};

exports.down = async function (knex) {
  if (await knex.schema.hasTable('events')
    && await knex.schema.hasColumn('events', 'allow_sharing')) {
    await knex.schema.alterTable('events', (t) => {
      t.dropColumn('allow_sharing');
    });
  }
};
