/**
 * Migration 405: a Share button in the gallery header, switchable per gallery.
 *
 * events.allow_sharing: on by default. The button hands out the gallery's own
 * share link, the one the photographer sends the client, so it gives nobody
 * access the link does not already give; it only makes passing the link on
 * easier. A photographer who does not want a gallery passed around turns it
 * off there, and the gallery payload then carries no link.
 *
 * Additive, hasColumn-guarded, safe to re-run.
 */
exports.up = async function (knex) {
  if (await knex.schema.hasTable('events')
    && !(await knex.schema.hasColumn('events', 'allow_sharing'))) {
    await knex.schema.alterTable('events', (t) => {
      t.boolean('allow_sharing').notNullable().defaultTo(true);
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
