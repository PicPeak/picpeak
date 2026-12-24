'use strict';

exports.up = async function (db) {
  if (!(await db.schema.hasTable('print_lab_connections'))) {
    await db.schema.createTable('print_lab_connections', (t) => {
      t.string('id', 36).primary();
      t.string('name', 120).notNullable();
      t.string('mode', 16).notNullable(); // 'test' | 'live' (immutable once created)
      t.string('status', 16).notNullable().defaultTo('active'); // 'active' | 'disabled'
      t.string('contract_version', 16).notNullable().defaultTo('1.0');
      t.string('base_url', 512).notNullable();
      t.string('secret_source', 24).notNullable(); // 'env_ref' | 'encrypted_db'
      t.string('secret_env_name', 128).nullable();
      t.text('outbound_secret_enc').nullable();
      t.text('webhook_secret_enc').nullable();
      t.text('capabilities_json').nullable();
      t.timestamp('last_tested_at').nullable();
      t.string('last_test_status', 32).nullable();
      t.string('last_test_error', 300).nullable();
      t.string('last_conformance_version', 64).nullable();
      t.integer('created_by_admin_id').nullable().references('id').inTable('admin_users').onDelete('SET NULL');
      t.timestamp('created_at').notNullable();
      t.timestamp('updated_at').notNullable();
      t.timestamp('disabled_at').nullable();
      t.index(['status', 'mode']);
    });
  }

  if (!(await db.schema.hasTable('print_lab_profile_mappings'))) {
    await db.schema.createTable('print_lab_profile_mappings', (t) => {
      t.string('id', 36).primary();
      t.string('connection_id', 36).notNullable()
        .references('id').inTable('print_lab_connections').onDelete('RESTRICT');
      t.string('profile_id', 36).notNullable();
      t.integer('profile_revision').notNullable();
      t.string('profile_version_hash', 64).notNullable();
      t.string('external_product_code', 200).notNullable();
      t.text('external_options_json').notNullable().defaultTo('{}');
      t.string('shipping_zone_key', 64).nullable();
      t.string('shipping_service_code', 200).notNullable();
      t.boolean('active').notNullable().defaultTo(true);
      t.timestamp('created_at').notNullable();
      t.timestamp('updated_at').notNullable();
      t.unique(
        ['connection_id', 'profile_id', 'profile_revision', 'shipping_zone_key'],
        { indexName: 'uq_print_lab_mapping_conn_profile_rev_zone' }
      );
      t.index(['profile_id', 'profile_revision']);
    });
  }

  // Standard UNIQUE constraints treat NULL shipping_zone_key values as distinct
  // in both SQLite and PostgreSQL; enforce at most one default-zone mapping per revision.
  await db.raw(
    'CREATE UNIQUE INDEX IF NOT EXISTS uq_print_lab_mapping_default_zone ' +
    'ON print_lab_profile_mappings (connection_id, profile_id, profile_revision) ' +
    'WHERE shipping_zone_key IS NULL'
  );

  // Connection mode ('test' | 'live') is immutable once created.
  if (db.client.config.client === 'pg') {
    await db.raw(`CREATE OR REPLACE FUNCTION print_lab_connection_mode_guard() RETURNS trigger AS $$ BEGIN
      IF NEW.mode IS DISTINCT FROM OLD.mode THEN
        RAISE EXCEPTION 'Print lab connection mode is immutable';
      END IF;
      RETURN NEW;
    END; $$ LANGUAGE plpgsql`);
    await db.raw('DROP TRIGGER IF EXISTS print_lab_connection_mode_guard ON print_lab_connections');
    await db.raw(
      'CREATE TRIGGER print_lab_connection_mode_guard BEFORE UPDATE ON print_lab_connections ' +
      'FOR EACH ROW EXECUTE FUNCTION print_lab_connection_mode_guard()'
    );
  } else {
    await db.raw(`CREATE TRIGGER IF NOT EXISTS print_lab_connection_mode_guard
      BEFORE UPDATE ON print_lab_connections
      WHEN NEW.mode IS NOT OLD.mode
      BEGIN
        SELECT RAISE(ABORT, 'Print lab connection mode is immutable');
      END`);
  }

  await db('feature_flags').insert({ key: 'printLabApi', value: false }).onConflict('key').ignore();
};

exports.down = async function (db) {
  if (
    (await db.schema.hasTable('print_lab_connections') && await db('print_lab_connections').first()) ||
    (await db.schema.hasTable('print_lab_profile_mappings') && await db('print_lab_profile_mappings').first())
  ) {
    throw new Error('Retained print lab connections prevent destructive rollback');
  }
  await db.raw('DROP INDEX IF EXISTS uq_print_lab_mapping_default_zone');
  await db.schema.dropTableIfExists('print_lab_profile_mappings');
  if (db.client.config.client === 'pg') {
    await db.raw('DROP TRIGGER IF EXISTS print_lab_connection_mode_guard ON print_lab_connections');
    await db.raw('DROP FUNCTION IF EXISTS print_lab_connection_mode_guard()');
  } else {
    await db.raw('DROP TRIGGER IF EXISTS print_lab_connection_mode_guard');
  }
  await db.schema.dropTableIfExists('print_lab_connections');
  await db('feature_flags').where({ key: 'printLabApi' }).del();
};
