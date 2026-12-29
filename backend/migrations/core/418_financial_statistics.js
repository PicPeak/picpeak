/**
 * Migration 418: statistics and yearly goals in Accounting.
 *
 *   expenses.expense_date    the day an own expense was incurred. NULL on
 *                            every existing row, which keeps reporting under
 *                            the day it was entered (created_at), the same
 *                            fallback incoming invoices have.
 *   financial_goals          one row per year: revenue and profit goal in
 *                            minor units of `currency`, the holidays as JSON
 *                            [{ from, to, label }], and `reminder_month`
 *                            ('YYYY-MM'), the send-once stamp of the mail.
 *   feature_flags            `financialStatistics`, off.
 *   app_settings             the reminder switch (off) and its recipients.
 *
 * Guarded and safe to re-run. down() drops what up() added.
 */

const SETTINGS = [
  { setting_key: 'accounting_goal_reminder_enabled', setting_value: JSON.stringify(false), setting_type: 'accounting' },
  { setting_key: 'accounting_goal_reminder_admin_ids', setting_value: JSON.stringify([]), setting_type: 'accounting' },
];

exports.up = async function up(knex) {
  if (await knex.schema.hasTable('expenses') && !(await knex.schema.hasColumn('expenses', 'expense_date'))) {
    await knex.schema.alterTable('expenses', (t) => {
      t.date('expense_date').nullable();
      t.index(['expense_date']);
    });
  }

  if (!(await knex.schema.hasTable('financial_goals'))) {
    await knex.schema.createTable('financial_goals', (t) => {
      t.increments('id').primary();
      t.integer('year').notNullable().unique();
      t.string('currency', 3).notNullable();
      t.bigInteger('revenue_goal_minor').nullable();
      t.bigInteger('profit_goal_minor').nullable();
      t.text('holidays').notNullable().defaultTo('[]');
      t.string('reminder_month', 7).nullable();
      t.timestamp('created_at').defaultTo(knex.fn.now());
      t.timestamp('updated_at').defaultTo(knex.fn.now());
    });
  }

  if (await knex.schema.hasTable('feature_flags')) {
    await knex('feature_flags').insert({ key: 'financialStatistics', value: false }).onConflict('key').ignore();
  }

  if (await knex.schema.hasTable('app_settings')) {
    for (const row of SETTINGS) {
      const exists = await knex('app_settings').where('setting_key', row.setting_key).first();
      if (!exists) await knex('app_settings').insert(row);
    }
  }
};

exports.down = async function down(knex) {
  if (await knex.schema.hasTable('app_settings')) {
    await knex('app_settings').whereIn('setting_key', SETTINGS.map((s) => s.setting_key)).del();
  }
  if (await knex.schema.hasTable('feature_flags')) {
    await knex('feature_flags').where({ key: 'financialStatistics' }).del();
  }
  await knex.schema.dropTableIfExists('financial_goals');
  if (await knex.schema.hasTable('expenses') && await knex.schema.hasColumn('expenses', 'expense_date')) {
    await knex.schema.alterTable('expenses', (t) => {
      t.dropIndex(['expense_date']);
      t.dropColumn('expense_date');
    });
  }
};
