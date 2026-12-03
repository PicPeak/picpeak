/**
 * A video with only a UTC instant shows it in the studio's time zone in a
 * ZIP (issue 2705), so changing that zone re-dates those entries. The
 * prebuilt Download All archive of a gallery holding such a video is
 * dropped then; every other gallery keeps its archive.
 */
const { bootCrmDb, seedMinimal } = require('./helpers/crmDb');

describe('studio time zone change and prebuilt archives (issue 2705)', () => {
  let db; let cleanup; let zips; let profile; let invalidate;
  let sequence = 0;
  const idOf = (rows) => rows[0]?.id ?? rows[0];

  beforeAll(async () => {
    ({ db, cleanup } = await bootCrmDb());
    await seedMinimal(db);
    zips = require('../../src/services/downloadZipService');
    profile = require('../../src/services/businessProfileService');
  }, 120000);

  afterAll(async () => {
    await zips.stop();
    if (cleanup) await cleanup();
  });

  beforeEach(async () => {
    await db('photos').del();
    await db('events').del();
    await db('business_profile').where({ id: 1 }).update({ timezone: null });
    invalidate = jest.spyOn(zips, 'invalidate').mockImplementation(() => {});
  });
  afterEach(() => invalidate.mockRestore());

  async function gallery(rows, { cached = true } = {}) {
    const slug = `zone-${++sequence}`;
    const id = idOf(await db('events').insert({
      slug, event_type: 'wedding', event_name: slug, event_date: '2026-08-01',
      host_email: 'h@example.com', admin_email: 'a@example.com', password_hash: 'x',
      share_link: `/gallery/${slug}/share`, expires_at: new Date(Date.now() + 864e5).toISOString(),
      download_zip_path: cached ? `events/active/${slug}/.download-cache/all.zip` : null,
    }).returning('id'));
    for (const [i, row] of rows.entries()) {
      await db('photos').insert({
        event_id: id, filename: `f${i}`, path: `${slug}/f${i}`, type: 'individual',
        uploaded_at: '2026-07-01T10:00:00.000Z', ...row,
      });
    }
    return id;
  }

  const utcClip = { media_type: 'video', mime_type: 'video/mp4', captured_at: '2026-06-14T20:00:00.000Z', captured_at_wall: '' };

  it('drops the archives whose video entries the new zone re-dates, and only those', async () => {
    const zoned = await gallery([utcClip]);
    // Read before its clock was: captured_at_wall NULL, marked by mime only.
    const unread = await gallery([{ ...utcClip, media_type: 'image', captured_at_wall: null }]);
    const walled = await gallery([{ ...utcClip, captured_at_wall: '2026-06-14T14:00:00-06:00' }]);
    const undated = await gallery([{ ...utcClip, captured_at: null }]);
    const photos = await gallery([{ media_type: 'image', mime_type: 'image/jpeg', captured_at: '2026-06-14T20:00:00.000Z', captured_at_wall: '' }]);
    const uncached = await gallery([utcClip], { cached: false });
    // In the trash: not in the archive.
    const trashed = await gallery([{ ...utcClip, deleted_at: '2026-11-01T00:00:00.000Z' }]);

    await profile.updateProfile({ timezone: 'America/Denver' }, 1);

    const dropped = invalidate.mock.calls.map(([id]) => id).sort();
    expect(dropped).toEqual([zoned, unread].sort());
    for (const id of [walled, undated, photos, uncached, trashed]) expect(dropped).not.toContain(id);
  });

  it('leaves every archive alone when the zone stays the same, or another field changes', async () => {
    await gallery([utcClip]);
    await db('business_profile').where({ id: 1 }).update({ timezone: 'America/Denver' });

    await profile.updateProfile({ timezone: 'America/Denver' }, 1);
    await profile.updateProfile({ company_name: 'Studio' }, 1);

    expect(invalidate).not.toHaveBeenCalled();
  });
});
