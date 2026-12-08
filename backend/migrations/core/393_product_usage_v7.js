/**
 * usage.v7 (issue 1636): two additive columns.
 *
 * product_usage_markers.last_used_day — the UTC day (YYYY-MM-DD) a use signal
 * was last observed, so a v7 report can say whether a feature was used in
 * the last 30 days (`used_30d`). This widens migration 201's contract on
 * purpose and only by this much: a marker keeps a capability name and the
 * DAY of its last observation, never a time of day, an admin, an event or a
 * count. Markers written before this column exist have no day and report
 * `used_30d: false` until they are observed again.
 *
 * product_usage_state.consent_prompt_version — the schema version whose
 * one-time upgrade invitation an admin has already been shown, so an
 * installation still on an older consent is asked about v7 exactly once.
 *
 * Both guarded and idempotent; down() drops them.
 */
const COLUMNS = [
  ['product_usage_markers', 'last_used_day', (t) => t.string('last_used_day', 10).nullable()],
  ['product_usage_state', 'consent_prompt_version', (t) => t.string('consent_prompt_version', 16).nullable()],
];

exports.up = async function up(knex) {
  for (const [table, column, add] of COLUMNS) {
    if (await knex.schema.hasTable(table) && !(await knex.schema.hasColumn(table, column))) {
      await knex.schema.alterTable(table, add);
    }
  }
};

exports.down = async function down(knex) {
  for (const [table, column] of COLUMNS) {
    if (await knex.schema.hasTable(table) && await knex.schema.hasColumn(table, column)) {
      await knex.schema.alterTable(table, (t) => t.dropColumn(column));
    }
  }
};
