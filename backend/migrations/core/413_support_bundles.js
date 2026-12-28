'use strict';

exports.up = async function (knex) {
  if (!(await knex.schema.hasTable('support_bundles'))) {
    await knex.schema.createTable('support_bundles', (t) => {
      t.string('id', 64).primary();
      t.integer('created_by_admin_id')
        .nullable()
        .references('id')
        .inTable('admin_users')
        .onDelete('SET NULL');
      t.string('status', 20).notNullable().defaultTo('pending');
      t.text('options_json').notNullable().defaultTo('{}');
      t.text('manifest_json').nullable();
      t.string('file_path', 512).nullable();
      t.integer('size_bytes').nullable();
      t.integer('redaction_count').notNullable().defaultTo(0);
      t.string('error_message', 500).nullable();
      t.timestamp('created_at').defaultTo(knex.fn.now());
      t.timestamp('expires_at').notNullable();
      t.timestamp('downloaded_at').nullable();
      t.timestamp('deleted_at').nullable();

      t.index(['status']);
      t.index(['expires_at']);
      t.index(['created_at']);
    });
  }

  await knex.raw(
    'CREATE UNIQUE INDEX IF NOT EXISTS support_bundles_single_pending_idx ON support_bundles (status) WHERE status = \'pending\'',
  );
};

exports.down = async function (knex) {
  await knex.schema.dropTableIfExists('support_bundles');
};
