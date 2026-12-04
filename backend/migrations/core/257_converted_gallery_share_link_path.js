/**
 * Migration: store the share link of galleries converted from a quote or a
 * contract as a path, like every other gallery's (issue 2707).
 *
 * Until that fix, quoteService.convertToEvent and the standalone contract
 * conversion stored a bare 64-hex token in both share_token and share_link.
 * The admin turned the bare value into /gallery/<token> for display, copy,
 * QR and emails; the gallery page did not take 64 hex for a token and showed
 * "Gallery not found". The token stays as it is (the token checks now accept
 * 64 hex), so every link already mailed or printed keeps working; this only
 * writes the /gallery/<token> path the admin already showed into share_link,
 * so code that expects a stored path gets one.
 *
 * Only rows whose share_link is exactly their 64-hex share_token are touched.
 *
 * Second step, SQLite only: the same conversions wrote expires_at,
 * created_at and updated_at as Date objects, which SQLite stores as epoch-ms
 * integers. The create form writes ISO text, and the gallery page could not
 * read a number (it crashed in parseISO). Integers of epoch-ms size in those
 * columns are rewritten as the same instant in ISO form; anything else
 * (a seconds-sized number, text) is left as it is. PostgreSQL has real
 * timestamp columns and nothing to repair.
 *
 * Slugs with "/" (a conversion under custom numbering such as
 * Q/{YEAR}/{SEQ:04d}) are not repaired here: such a gallery never opened by
 * its slug (the gallery routes take one segment), but the slug is also its
 * storage folder, so changing it means moving files. They are listed in the
 * log; renaming the gallery in the admin gives it a clean slug.
 *
 * Idempotent: a rewritten row no longer matches. The main line runs the same
 * change under another number; re-running it is a no-op.
 */
const LEGACY_TOKEN = /^[0-9a-fA-F]{64}$/;

async function legacyRows(knex, storedLink) {
  if (!(await knex.schema.hasTable('events'))) return [];
  if (!(await knex.schema.hasColumn('events', 'share_token'))) return [];
  const rows = await knex('events').select('id', 'share_link', 'share_token')
    .whereRaw(`share_link = ${storedLink}`);
  return rows.filter((row) => LEGACY_TOKEN.test(row.share_token || ''));
}

// Epoch ms from 2001-09-09 on; a Date always stores this many digits.
const MIN_EPOCH_MS = 1e12;
const DATE_COLUMNS = ['expires_at', 'created_at', 'updated_at'];

async function repairEpochMsDates(knex) {
  if (knex.client.config.client === 'pg') return;
  if (!(await knex.schema.hasTable('events'))) return;
  for (const column of DATE_COLUMNS) {
    if (!(await knex.schema.hasColumn('events', column))) continue;
    const rows = await knex('events').select('id', column)
      .whereRaw(`typeof(${column}) IN ('integer', 'real') AND ${column} >= ?`, [MIN_EPOCH_MS]);
    for (const row of rows) {
      const date = new Date(Number(row[column]));
      if (Number.isNaN(date.getTime())) continue;
      await knex('events').where({ id: row.id }).update({ [column]: date.toISOString() });
    }
  }
}

exports.up = async function up(knex) {
  for (const row of await legacyRows(knex, 'share_token')) {
    await knex('events').where({ id: row.id, share_link: row.share_link })
      .update({ share_link: `/gallery/${row.share_token}` });
  }
  await repairEpochMsDates(knex);
  if (await knex.schema.hasTable('events')) {
    const slashed = await knex('events').where('slug', 'like', '%/%').pluck('id');
    if (slashed.length) {
      // eslint-disable-next-line no-console -- migration output, as in the other core migrations
      console.log(`Migration 257: galleries ${slashed.join(', ')} have a "/" in their slug and do not open; rename them in the admin`);
    }
  }
};

exports.down = async function down(knex) {
  // The date repair is not undone: ISO text is what every other writer
  // stores, and the instant is the same.
  // Only a 64-hex token can be in the rewritten shape: every other gallery
  // has a 32-hex one.
  for (const row of await legacyRows(knex, '\'/gallery/\' || share_token')) {
    await knex('events').where({ id: row.id, share_link: row.share_link })
      .update({ share_link: row.share_token });
  }
};
