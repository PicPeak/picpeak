/**
 * A video replaced by a new clip takes the new clip's recording time and
 * clock (issue 2705), never the old one's; where ffprobe could not read the
 * new clip both are left NULL for the capture backfill. ffmpeg is stood in
 * for: what is under test is the row.
 */
const fs = require('fs');
const path = require('path');

const mockVideo = { metadata: null };
jest.mock('../../src/services/videoProcessor', () => {
  const actual = jest.requireActual('../../src/services/videoProcessor');
  return {
    ...actual,
    processUploadedVideo: jest.fn(async (_tempPath, thumbnailKey) => ({
      success: true, metadata: mockVideo.metadata, thumbnailKey, placeholder: false, thumbnailError: null, thumbHash: null,
    })),
    extractVideoMetadata: jest.fn(async () => mockVideo.metadata),
  };
});

const { bootCrmDb, seedMinimal } = require('./helpers/crmDb');

describe('replacing a video (issue 2705)', () => {
  let db; let cleanup; let event; let counter = 0;

  beforeAll(async () => {
    ({ db, cleanup } = await bootCrmDb());
    await seedMinimal(db);
    const inserted = await db('events').insert({
      slug: 'video-replace', event_type: 'wedding', event_name: 'Video Replace', event_date: '2026-08-01',
      host_email: 'h@example.com', admin_email: 'a@example.com', password_hash: 'x',
      share_link: '/gallery/video-replace/share', share_token: 'video-replace-share',
      expires_at: new Date(Date.now() + 7 * 24 * 3600 * 1000).toISOString(),
      is_active: 1, is_archived: 0, is_draft: 0, created_at: new Date().toISOString(),
    }).returning('id');
    event = await db('events').where({ id: inserted[0]?.id ?? inserted[0] }).first();
  }, 180000);

  afterAll(async () => { if (cleanup) await cleanup(); });

  async function replace(metadata) {
    counter += 1;
    const key = `events/active/${event.slug}/individual/old-${counter}.mov`;
    await fs.promises.mkdir(path.dirname(path.join(process.env.STORAGE_PATH, key)), { recursive: true });
    await fs.promises.writeFile(path.join(process.env.STORAGE_PATH, key), 'old clip');
    const inserted = await db('photos').insert({
      event_id: event.id, filename: `old-${counter}.mov`, path: key, type: 'individual',
      media_type: 'video', mime_type: 'video/quicktime', size_bytes: 8, source_origin: 'managed',
      uploaded_at: new Date().toISOString(),
      // The old clip's time, as the backfill read it.
      captured_at: '2025-01-01T10:00:00.000Z', captured_at_wall: '2025-01-01T04:00:00-06:00',
    }).returning('id');
    const existing = await db('photos').where({ id: inserted[0]?.id ?? inserted[0] }).first();

    mockVideo.metadata = metadata;
    const temp = path.join(process.env.STORAGE_PATH, `new-${counter}.mov`);
    await fs.promises.writeFile(temp, 'new clip bytes');
    const { replacePhoto } = require('../../src/services/photoReplacementService');
    const result = await replacePhoto(existing, temp, { originalFilename: `new-${counter}.mov`, mimeType: 'video/quicktime', event });
    expect(result.success).toBe(true);
    return db('photos').where({ id: existing.id }).first();
  }

  it('takes the new clip\'s recording time and clock', async () => {
    const row = await replace({
      duration: 3, width: 1080, height: 1920, capturedAt: '2026-06-14T20:00:00.000Z', capturedWall: '2026-06-14T14:00:00-06:00',
    });
    expect(new Date(row.captured_at).toISOString()).toBe('2026-06-14T20:00:00.000Z');
    expect(row.captured_at_wall).toBe('2026-06-14T14:00:00-06:00');
  });

  it('marks a new clip without a date as read', async () => {
    const row = await replace({ duration: 3, width: 1920, height: 1080, capturedAt: null, capturedWall: null });
    expect(row.captured_at).toBeNull();
    expect(row.captured_at_wall).toBe('');
  });

  it('leaves both for the backfill when the new clip could not be probed', async () => {
    const row = await replace(null);
    expect(row.captured_at).toBeNull();
    expect(row.captured_at_wall).toBeNull();
  });
});
