'use strict';

// The sidebar changes only this person's portal UI. NULL falls back to
// preferred_language, which remains the preference for correspondence.
const tables = ['customer_accounts', 'customer_contacts'];

exports.up = async function (knex) {
  for (const name of tables) {
    if (!(await knex.schema.hasColumn(name, 'portal_language'))) {
      await knex.schema.alterTable(name, table => table.string('portal_language', 8).nullable());
    }
  }
};

exports.down = async function (knex) {
  for (const name of tables) {
    if (await knex.schema.hasColumn(name, 'portal_language')) {
      await knex.schema.alterTable(name, table => table.dropColumn('portal_language'));
    }
  }
};
