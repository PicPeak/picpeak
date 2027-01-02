/**
 * Migration 423: an internal delivery deadline per gallery.
 *
 * events.internal_deadline is the day the photographer means to deliver by,
 * for the admin area only: the events list, the event header and a dashboard
 * tile count down to it. It is not delivery_due_at (migration 265), which is
 * the partial-delivery promise the guest gallery shows ("the rest is coming
 * by ..."). Nothing that guests, customers, emails, PDFs or webhooks read
 * names this column; their payloads are built from explicit field lists.
 *
 * Stored as 'YYYY-MM-DD' text on both engines rather than a `date` column:
 * node-pg reads a `date` as a Date at local midnight of the server process,
 * which serialises as the previous day west of UTC (see utils/dateOnly). A
 * calendar day has no time and no zone, so it stays a string end to end, and
 * the text sorts in date order.
 *
 * Nullable, no default: existing galleries have no deadline. Additive,
 * hasColumn-guarded, safe to re-run.
 */
exports.up = async function (knex) {
  if (await knex.schema.hasTable('events')
    && !(await knex.schema.hasColumn('events', 'internal_deadline'))) {
    await knex.schema.alterTable('events', (t) => {
      t.string('internal_deadline', 10).nullable();
    });
  }
};

exports.down = async function (knex) {
  if (await knex.schema.hasTable('events')
    && await knex.schema.hasColumn('events', 'internal_deadline')) {
    await knex.schema.alterTable('events', (t) => {
      t.dropColumn('internal_deadline');
    });
  }
};
