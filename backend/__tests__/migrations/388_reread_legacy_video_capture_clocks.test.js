/**
 * Migration 388: before issue 2705 no code stored a video's recording clock,
 * but replacePhoto ran the photo EXIF reader on a replacement video and
 * wrote '' (read, none) to captured_at_wall. The capture backfill reads a
 * video only while that is NULL, so those videos were never probed. Every
 * video's '' is put back to NULL once, so the backfill reads it.
 */
const knex = require('knex');

const migration = require('../../migrations/core/388_reread_legacy_video_capture_clocks');

describe('migration 388 on SQLite', () => {
  let db;

  beforeEach(async () => {
    db = knex({ client: 'sqlite3', connection: { filename: ':memory:' }, useNullAsDefault: true });
    await db.schema.createTable('photos', (t) => {
      t.increments('id').primary();
      t.string('filename');
      t.string('type');
      t.string('media_type');
      t.string('mime_type');
      t.string('captured_at');
      t.string('captured_at_wall');
    });
    await db('photos').insert([
      { filename: 'replaced.mov', type: 'individual', media_type: 'video', mime_type: 'video/quicktime', captured_at: null, captured_at_wall: '' },
      { filename: 'watched.mp4', type: 'video', media_type: 'image', mime_type: 'video/mp4', captured_at: null, captured_at_wall: '' },
      { filename: 'mime.mp4', type: 'individual', media_type: 'image', mime_type: 'video/mp4', captured_at: '2025-01-01T10:00:00.000Z', captured_at_wall: '' },
      { filename: 'walled.mov', type: 'individual', media_type: 'video', mime_type: 'video/quicktime', captured_at: '2026-06-14T20:00:00.000Z', captured_at_wall: '2026-06-14T14:00:00-06:00' },
      { filename: 'unread.mp4', type: 'individual', media_type: 'video', mime_type: 'video/mp4', captured_at: null, captured_at_wall: null },
      { filename: 'photo.jpg', type: 'individual', media_type: 'image', mime_type: 'image/jpeg', captured_at: null, captured_at_wall: '' },
    ]);
  });

  afterEach(async () => { await db.destroy(); });

  const walls = async () => Object.fromEntries((await db('photos').orderBy('id')).map((p) => [p.filename, p.captured_at_wall]));

  it('puts every video\'s empty clock back to NULL and leaves the rest', async () => {
    await migration.up(db);
    expect(await walls()).toEqual({
      'replaced.mov': null,
      'watched.mp4': null,
      'mime.mp4': null,
      'walled.mov': '2026-06-14T14:00:00-06:00',
      'unread.mp4': null,
      // A photo's '' is the EXIF reader's own answer.
      'photo.jpg': '',
    });
    // The dates are left alone; the backfill fills a missing one.
    expect((await db('photos').where({ filename: 'mime.mp4' }).first()).captured_at).toBe('2025-01-01T10:00:00.000Z');
  });

  it('is safe to run twice and on a database without the column', async () => {
    await migration.up(db);
    await migration.up(db);
    expect((await walls())['photo.jpg']).toBe('');
    const bare = knex({ client: 'sqlite3', connection: { filename: ':memory:' }, useNullAsDefault: true });
    await expect(migration.up(bare)).resolves.toBeUndefined();
    await bare.schema.createTable('photos', (t) => { t.increments('id').primary(); });
    await expect(migration.up(bare)).resolves.toBeUndefined();
    await expect(migration.down(bare)).resolves.toBeUndefined();
    await bare.destroy();
  });
});
