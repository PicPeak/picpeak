/**
 * Issue 2708: deleting a gallery has to free its branded short URLs.
 *
 * gallery_short_urls.event_id declares ON DELETE CASCADE (migration 150),
 * but SQLite only honours that with `PRAGMA foreign_keys = ON`, which
 * PicPeak does not set. So on SQLite the short URL row outlived its event:
 * the slug stayed taken ("Short slug is already in use"), and no admin
 * screen listed it any more, since short URLs are listed per event.
 *
 * Every path that removes an event row is covered here with the pragma
 * off, as in production: the single delete, the bulk delete and the
 * archive delete. Plus the repair migration for installs that already
 * carry orphaned rows, and re-claiming a released slug.
 */
const request = require('supertest');
const helpers = require('./helpers/crmDb');

jest.setTimeout(120000);

// Runs on SQLite by default. With PICPEAK_PG_TEST_URL set it runs the same
// cases on PostgreSQL in a throwaway schema (not in CI), where the cascade
// fires on its own and the migration has to parse.
const pgUrl = process.env.PICPEAK_PG_TEST_URL;

let db; let cleanup; let service; let adminId; let token; let owner; let schema;

beforeAll(async () => {
  if (pgUrl) {
    schema = `short_url_release_${require('crypto').randomUUID().replace(/-/g, '')}`;
    owner = require('knex')({ client: 'pg', connection: pgUrl });
    await owner.schema.createSchema(schema);
    process.env.DATABASE_CLIENT = 'pg';
    jest.doMock('../../knexfile', () => ({ client: 'pg', connection: pgUrl, searchPath: [schema] }));
  }
  ({ db, cleanup } = await helpers.bootCrmDb());
  ({ adminId } = await helpers.seedMinimal(db));
  await helpers.assignAdminRole(db, adminId);
  require('../../src/middleware/permissions').clearPermissionCache();
  token = helpers.mintAdminToken(adminId);
  service = require('../../src/services/galleryShortUrlService');
  if (db.client.config.client !== 'pg') {
    await db.raw('PRAGMA foreign_keys = OFF');
    expect((await db.raw('PRAGMA foreign_keys'))[0].foreign_keys).toBe(0);
  }
}, 120000);

afterAll(async () => {
  if (cleanup) await cleanup();
  if (owner) { await owner.schema.dropSchema(schema, true); await owner.destroy(); }
});

let seq = 0;
async function seedEvent(overrides = {}) {
  seq += 1;
  const slug = overrides.slug || `release-${seq}-${Math.random().toString(36).slice(2, 6)}`;
  const inserted = await db('events').insert({
    slug,
    event_type: 'wedding',
    event_name: `Release test ${seq}`,
    event_date: '2026-06-05',
    host_email: 'client@example.com',
    admin_email: 'studio@example.com',
    password_hash: 'x',
    expires_at: new Date(Date.now() + 365 * 86400000).toISOString(),
    is_active: !overrides.is_archived,
    is_archived: !!overrides.is_archived,
    archived_at: overrides.is_archived ? new Date().toISOString() : null,
    share_link: `/gallery/${slug}`,
    share_token: `tok${Math.random().toString(36).slice(2, 12)}`,
    created_by: adminId,
  }).returning('id');
  const id = inserted[0]?.id ?? inserted[0];
  return db('events').where({ id }).first();
}

async function expectReleased(eventId, slugs) {
  expect(await db('gallery_short_urls').where({ event_id: eventId })).toEqual([]);
  for (const slug of slugs) {
    // The public resolver maps "no row" to 404 (server.js), not a redirect
    // into whatever gallery now carries the old slug.
    expect(await service.findByShortSlug(slug)).toBeNull();
  }
}

describe('deleting a gallery releases its short URLs (SQLite foreign keys off)', () => {
  it('single delete: the custom slug can be claimed by a new gallery', async () => {
    const event = await seedEvent({ slug: 'my-name' });
    await service.createShortUrl({ eventId: event.id, customSlug: 'my-name-link', createdBy: adminId });
    // A slug the admin had already removed: it goes with the gallery too.
    const removed = await service.createShortUrl({ eventId: event.id, customSlug: 'my-name-old', createdBy: adminId });
    await service.softDelete(removed.id, adminId);

    await require('../../src/routes/adminEvents/helpers').deleteEventCascade(
      event.id, { id: adminId, username: 'tester' });

    await expectReleased(event.id, ['my-name-link', 'my-name-old']);
    const again = await seedEvent({ slug: 'my-name' });
    const row = await service.createShortUrl({ eventId: again.id, customSlug: 'my-name-link', createdBy: adminId });
    expect(row.short_slug).toBe('my-name-link');
    expect(row.target_path).toBe('/gallery/my-name');
  });

  it('single delete: an auto-generated slug is free again for a gallery with the same name', async () => {
    const event = await seedEvent({ slug: 'auto-wedding' });
    const first = await service.createShortUrl({ eventId: event.id, createdBy: adminId });
    expect(first.short_slug).toBe('auto-wedding');

    await require('../../src/routes/adminEvents/helpers').deleteEventCascade(
      event.id, { id: adminId, username: 'tester' });

    await expectReleased(event.id, ['auto-wedding']);
    const again = await seedEvent({ slug: 'auto-wedding' });
    const row = await service.createShortUrl({ eventId: again.id, createdBy: adminId });
    expect(row.short_slug).toBe('auto-wedding');
  });

  it('bulk delete releases the short URLs of every deleted gallery', async () => {
    const a = await seedEvent();
    const b = await seedEvent();
    await service.createShortUrl({ eventId: a.id, customSlug: 'bulk-a', createdBy: adminId });
    await service.createShortUrl({ eventId: b.id, customSlug: 'bulk-b', createdBy: adminId });
    const kept = await seedEvent();
    await service.createShortUrl({ eventId: kept.id, customSlug: 'bulk-kept', createdBy: adminId });

    const app = helpers.buildRouteApp('/api/admin/events', require('../../src/routes/adminEvents'));
    const res = await request(app).post('/api/admin/events/bulk-delete')
      .set('Authorization', `Bearer ${token}`)
      .send({ eventIds: [a.id, b.id] });
    expect(res.status).toBe(200);
    expect(res.body.results.successful).toHaveLength(2);

    await expectReleased(a.id, ['bulk-a']);
    await expectReleased(b.id, ['bulk-b']);
    expect((await service.findByShortSlug('bulk-kept')).event_id).toBe(kept.id);
  });

  it('archive delete releases the short URLs of the archived gallery', async () => {
    const event = await seedEvent({ is_archived: true });
    await service.createShortUrl({ eventId: event.id, customSlug: 'archived-link', createdBy: adminId });

    const app = helpers.buildRouteApp('/api/admin/archives', require('../../src/routes/adminArchives'));
    const res = await request(app).delete(`/api/admin/archives/${event.id}`)
      .set('Authorization', `Bearer ${token}`);
    expect(res.status).toBe(200);
    expect(await db('events').where({ id: event.id }).first()).toBeUndefined();

    await expectReleased(event.id, ['archived-link']);
  });
});

describe('migration 258: release short URLs whose gallery is gone', () => {
  it('removes orphaned rows, live and soft-deleted, and keeps the rest; re-runs are no-ops', async () => {
    const migration = require('../../migrations/core/258_release_orphaned_short_urls');
    const live = await seedEvent();
    await service.createShortUrl({ eventId: live.id, customSlug: 'still-here', createdBy: adminId });
    const gone = await seedEvent();
    await service.createShortUrl({ eventId: gone.id, customSlug: 'orphan-live', createdBy: adminId });
    const old = await service.createShortUrl({ eventId: gone.id, customSlug: 'orphan-removed', createdBy: adminId });
    await service.softDelete(old.id, adminId);
    // What a gallery delete before the fix left behind on SQLite. On
    // PostgreSQL the same state needs the FK triggers off (a database moved
    // over from SQLite).
    if (pgUrl) {
      await db.transaction(async (trx) => {
        await trx.raw('SET LOCAL session_replication_role = replica');
        await trx('events').where({ id: gone.id }).del();
      });
    } else {
      await db('events').where({ id: gone.id }).del();
    }

    await expect(service.createShortUrl({ eventId: live.id, customSlug: 'orphan-live' }))
      .rejects.toMatchObject({ code: 'SLUG_TAKEN' });

    await migration.up(db);
    await migration.up(db);

    expect(await db('gallery_short_urls').where({ event_id: gone.id })).toEqual([]);
    expect((await service.findByShortSlug('still-here')).event_id).toBe(live.id);
    const reclaimed = await service.createShortUrl({ eventId: live.id, customSlug: 'orphan-live' });
    expect(reclaimed.short_slug).toBe('orphan-live');

    await migration.down(db);
    expect((await service.findByShortSlug('orphan-live')).event_id).toBe(live.id);
  });
});
