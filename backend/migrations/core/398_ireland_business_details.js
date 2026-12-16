'use strict';
/**
 * Migration 398: Irish company director disclosures on business_profile.
 *
 * Companies Act 2014 s.151 requires an Irish limited company (LTD, DAC, CLG)
 * to list directors' names (and nationality if non-Irish) on business letters
 * and order forms. All other Irish disclosures (legal_form, registered_name,
 * company_number as CRO number, registered_office, proprietor_name) reuse the
 * columns added by migration 352.
 */

exports.up = async function up(knex) {
  if (!(await knex.schema.hasTable('business_profile'))) return;
  if (await knex.schema.hasColumn('business_profile', 'director_names')) return;
  await knex.schema.alterTable('business_profile', (t) => {
    t.text('director_names').nullable();
  });
};

exports.down = async function down(knex) {
  if (!(await knex.schema.hasTable('business_profile'))) return;
  if (!(await knex.schema.hasColumn('business_profile', 'director_names'))) return;
  await knex.schema.alterTable('business_profile', (t) => {
    t.dropColumn('director_names');
  });
};
