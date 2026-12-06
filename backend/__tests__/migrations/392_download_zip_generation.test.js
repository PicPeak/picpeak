/**
 * Migration 392 (issue 2698): events.download_zip_generation, integer, 0 for
 * every event; idempotent, and down() drops it again.
 */
const { bootCrmDb } = require('../integration/helpers/crmDb');
const m392 = require('../../migrations/core/392_download_zip_generation');

let db; let cleanup;
beforeAll(async () => { ({ db, cleanup } = await bootCrmDb()); });
afterAll(async () => { if (cleanup) await cleanup(); });

test('adds the column with 0 for existing events, re-runs cleanly, and rolls back', async () => {
  await m392.down(db);
  expect(await db.schema.hasColumn('events', 'download_zip_generation')).toBe(false);
  await m392.down(db);

  await db('events').insert({
    slug: 'gen-before', event_type: 'wedding', event_name: 'Before', event_date: '2026-08-01',
    host_email: 'h@example.com', password_hash: 'x', share_link: '/gallery/gen-before/s', share_token: 'gen-before-s',
    expires_at: new Date(Date.now() + 864e5).toISOString(), created_at: new Date().toISOString(),
  });
  await m392.up(db);
  await m392.up(db);
  const row = await db('events').where({ slug: 'gen-before' }).first('download_zip_generation');
  expect(Number(row.download_zip_generation)).toBe(0);

  await db('events').where({ slug: 'gen-before' }).increment('download_zip_generation', 1);
  const bumped = await db('events').where({ slug: 'gen-before' }).first('download_zip_generation');
  expect(Number(bumped.download_zip_generation)).toBe(1);
});
