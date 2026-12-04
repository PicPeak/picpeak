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

exports.up = async function up(knex) {
  for (const row of await legacyRows(knex, 'share_token')) {
    await knex('events').where({ id: row.id, share_link: row.share_link })
      .update({ share_link: `/gallery/${row.share_token}` });
  }
};

exports.down = async function down(knex) {
  // Only a 64-hex token can be in the rewritten shape: every other gallery
  // has a 32-hex one.
  for (const row of await legacyRows(knex, '\'/gallery/\' || share_token')) {
    await knex('events').where({ id: row.id, share_link: row.share_link })
      .update({ share_link: row.share_token });
  }
};
