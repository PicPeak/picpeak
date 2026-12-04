/**
 * Issue 2619, round 4: filters (film looks) and "save as duplicate" for the
 * photo editor.
 *
 * photo_edit_luts holds the 3D LUTs of filters by the SHA-256 of their data
 * (`hash`): `size` points per axis, `data` the RGB values as little-endian
 * 16-bit integers (0..65535 for 0..1), base64. A row is never changed: an
 * edit names the LUT it was saved with by its hash, so a filter renamed,
 * given another LUT or deleted later never changes or breaks a photo that
 * uses it (photoEditFilters.js). The built-in looks are written here the
 * first time an edit uses them, so a backup carries every LUT an edit names.
 *
 * photo_edit_filters are the studio's own filters (imported .cube files and
 * looks saved from the editor), shared by every admin: a name, the LUT the
 * filter has now and the strength it starts at.
 *
 * photos.duplicate_of_photo_id names the photo a "Save as duplicate" copy
 * was made from (no foreign key: the original may be deleted, the copy
 * stays). photos.edit_reveal marks a copy that is kept from guests until its
 * edit is applied, and then shown (photoEditPass.js), so guests never see
 * an unedited second copy of the original.
 *
 * Additive only; down() drops what up() added.
 */
exports.up = async function up(knex) {
  if (!(await knex.schema.hasTable('photo_edit_luts'))) {
    await knex.schema.createTable('photo_edit_luts', (t) => {
      t.string('hash', 64).primary();
      t.integer('size').notNullable();
      t.text('data').notNullable();
      t.timestamp('created_at').defaultTo(knex.fn.now());
    });
  }
  if (!(await knex.schema.hasTable('photo_edit_filters'))) {
    await knex.schema.createTable('photo_edit_filters', (t) => {
      t.increments('id').primary();
      t.string('name', 80).notNullable();
      t.string('lut_hash', 64).notNullable();
      t.integer('default_amount').notNullable().defaultTo(100);
      // 'cube' (imported) or 'look' (saved from the editor's sliders).
      t.string('source', 16).notNullable().defaultTo('cube');
      t.integer('created_by_admin_id').nullable();
      t.timestamp('created_at').defaultTo(knex.fn.now());
      t.timestamp('updated_at').defaultTo(knex.fn.now());
    });
  }
  if (await knex.schema.hasTable('photos')) {
    if (!(await knex.schema.hasColumn('photos', 'duplicate_of_photo_id'))) {
      await knex.schema.alterTable('photos', (t) => t.integer('duplicate_of_photo_id').nullable());
    }
    if (!(await knex.schema.hasColumn('photos', 'edit_reveal'))) {
      await knex.schema.alterTable('photos', (t) => t.boolean('edit_reveal').notNullable().defaultTo(false));
    }
  }
};

exports.down = async function down(knex) {
  if (await knex.schema.hasTable('photos')) {
    for (const column of ['edit_reveal', 'duplicate_of_photo_id']) {
      if (await knex.schema.hasColumn('photos', column)) await knex.schema.alterTable('photos', (t) => t.dropColumn(column));
    }
  }
  await knex.schema.dropTableIfExists('photo_edit_filters');
  await knex.schema.dropTableIfExists('photo_edit_luts');
};
