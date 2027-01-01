'use strict';

// NULL keeps existing accounts on browser detection until they explicitly choose.
exports.up = async function (knex) {
  if (!await knex.schema.hasColumn('admin_users', 'preferred_language')) {
    await knex.schema.alterTable('admin_users', table => table.string('preferred_language', 8).nullable());
  }
};

exports.down = async function (knex) {
  if (await knex.schema.hasColumn('admin_users', 'preferred_language')) {
    await knex.schema.alterTable('admin_users', table => table.dropColumn('preferred_language'));
  }
};
