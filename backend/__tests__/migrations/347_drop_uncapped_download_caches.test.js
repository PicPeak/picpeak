/**
 * Migration 347: archives built before issues 2382 and 2383 were fixed can
 * hold an original past the size cap or an unwatermarked photo. On a main
 * install the cached gallery ZIP is dropped and ready download jobs expire,
 * once. Stable ran the same migration as 252_drop_uncapped_download_caches.js;
 * an install upgraded from stable did that already, and its ready jobs since
 * were built by fixed code with links that may sit in a guest's inbox.
 */
const knex = require('knex');

const migration = require('../../migrations/core/347_drop_uncapped_download_caches');

describe('migration 347 on SQLite', () => {
  let db;
  const future = new Date(Date.now() + 864e5).toISOString();
  const cachedZip = 'events/active/cached/.download-cache/all.zip';

  beforeEach(async () => {
    db = knex({ client: 'sqlite3', connection: { filename: ':memory:' }, useNullAsDefault: true });
    await db.schema.createTable('migrations', (t) => {
      t.increments('id').primary();
      t.string('filename').notNullable().unique();
    });
    await db.schema.createTable('events', (t) => {
      t.increments('id').primary();
      t.string('slug');
      t.text('download_zip_path');
      t.string('download_zip_generated_at');
    });
    await db.schema.createTable('download_jobs', (t) => {
      t.increments('id').primary();
      t.string('status');
      t.string('expires_at');
    });
    await db('events').insert([
      { slug: 'cached', download_zip_path: cachedZip, download_zip_generated_at: '2026-11-01T00:00:00.000Z' },
      { slug: 'none', download_zip_path: null, download_zip_generated_at: null },
    ]);
    await db('download_jobs').insert([
      { status: 'ready', expires_at: future },
      { status: 'building', expires_at: future },
    ]);
  });

  afterEach(async () => { await db.destroy(); });

  it('on a main install drops the cached archive and expires ready download jobs', async () => {
    await migration.up(db);
    const cached = await db('events').where({ slug: 'cached' }).first();
    expect(cached.download_zip_path).toBeNull();
    expect(cached.download_zip_generated_at).toBeNull();
    const [ready, building] = await db('download_jobs').orderBy('id');
    expect(new Date(ready.expires_at).getTime()).toBeLessThanOrEqual(Date.now());
    expect(building.expires_at).toBe(future);
  });

  it('on an install upgraded from stable, where 252 did this already, changes nothing', async () => {
    await db('migrations').insert({ filename: '252_drop_uncapped_download_caches.js' });
    await migration.up(db);
    const cached = await db('events').where({ slug: 'cached' }).first();
    expect(cached.download_zip_path).toBe(cachedZip);
    expect(cached.download_zip_generated_at).toBe('2026-11-01T00:00:00.000Z');
    const jobs = await db('download_jobs').orderBy('id');
    expect(jobs.map((j) => j.expires_at)).toEqual([future, future]);
  });

  it('runs on a database without the tables', async () => {
    const bare = knex({ client: 'sqlite3', connection: { filename: ':memory:' }, useNullAsDefault: true });
    await expect(migration.up(bare)).resolves.toBeUndefined();
    await expect(migration.down(bare)).resolves.toBeUndefined();
    await bare.destroy();
  });
});
