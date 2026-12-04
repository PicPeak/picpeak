/**
 * Migration 387: a gallery archive built before issue 2705 shows a video's
 * UTC instant in the server's zone; it now shows it in the studio's. Only
 * where the two zones differ, and only galleries holding such a video, lose
 * their cached archive, which is rebuilt on the next download.
 */
const knex = require('knex');

const migration = require('../../migrations/core/387_drop_video_zoned_download_caches');

describe('migration 387 on SQLite', () => {
  let db;
  const serverZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const otherZone = serverZone === 'Pacific/Kiritimati' ? 'America/Denver' : 'Pacific/Kiritimati';
  const zip = (slug) => `events/active/${slug}/.download-cache/all.zip`;

  beforeEach(async () => {
    db = knex({ client: 'sqlite3', connection: { filename: ':memory:' }, useNullAsDefault: true });
    await db.schema.createTable('events', (t) => {
      t.increments('id').primary();
      t.string('slug');
      t.text('download_zip_path');
      t.string('download_zip_generated_at');
    });
    await db.schema.createTable('photos', (t) => {
      t.increments('id').primary();
      t.integer('event_id');
      t.string('type');
      t.string('media_type');
      t.string('mime_type');
      t.string('captured_at');
      t.string('captured_at_wall');
    });
    await db.schema.createTable('business_profile', (t) => {
      t.integer('id').primary();
      t.string('timezone');
    });
    await db('business_profile').insert({ id: 1, timezone: otherZone });
    const built = '2026-11-01T00:00:00.000Z';
    for (const slug of ['utc-video', 'mime-video', 'walled-video', 'undated-video', 'photos', 'uncached']) {
      await db('events').insert({ slug, download_zip_path: slug === 'uncached' ? null : zip(slug), download_zip_generated_at: slug === 'uncached' ? null : built });
    }
    const id = async (slug) => (await db('events').where({ slug }).first()).id;
    const at = '2026-06-14T20:00:00.000Z';
    await db('photos').insert([
      { event_id: await id('utc-video'), type: 'individual', media_type: 'video', mime_type: 'video/mp4', captured_at: at, captured_at_wall: null },
      { event_id: await id('mime-video'), type: 'individual', media_type: 'image', mime_type: 'video/mp4', captured_at: at, captured_at_wall: '' },
      { event_id: await id('walled-video'), type: 'individual', media_type: 'video', mime_type: 'video/quicktime', captured_at: at, captured_at_wall: '2026-06-14T14:00:00-06:00' },
      { event_id: await id('undated-video'), type: 'individual', media_type: 'video', mime_type: 'video/mp4', captured_at: null, captured_at_wall: null },
      { event_id: await id('photos'), type: 'individual', media_type: 'image', mime_type: 'image/jpeg', captured_at: at, captured_at_wall: '' },
      { event_id: await id('uncached'), type: 'individual', media_type: 'video', mime_type: 'video/mp4', captured_at: at, captured_at_wall: null },
    ]);
  });

  afterEach(async () => { await db.destroy(); });

  const cached = async () => (await db('events').whereNotNull('download_zip_path').orderBy('slug')).map((e) => e.slug);

  it('drops the archives holding a video shown in the studio zone, and only those', async () => {
    await migration.up(db);
    expect(await cached()).toEqual(['photos', 'undated-video', 'walled-video']);
    const dropped = await db('events').where({ slug: 'utc-video' }).first();
    expect(dropped.download_zip_generated_at).toBeNull();
  });

  it('drops nothing without a studio zone, with one it does not know, or with the server\'s own', async () => {
    for (const timezone of [null, '', 'Not/AZone', serverZone]) {
      await db('business_profile').where({ id: 1 }).update({ timezone });
      await migration.up(db);
      expect(await cached()).toEqual(['mime-video', 'photos', 'undated-video', 'utc-video', 'walled-video']);
    }
  });

  it('is safe to run twice and on a database without the tables', async () => {
    await migration.up(db);
    await migration.up(db);
    expect(await cached()).toEqual(['photos', 'undated-video', 'walled-video']);
    const bare = knex({ client: 'sqlite3', connection: { filename: ':memory:' }, useNullAsDefault: true });
    await expect(migration.up(bare)).resolves.toBeUndefined();
    await expect(migration.down(bare)).resolves.toBeUndefined();
    await bare.destroy();
  });
});
