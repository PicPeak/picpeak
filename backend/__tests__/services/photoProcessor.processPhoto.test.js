/**
 * Unit tests for photoProcessor.processPhoto — the worker-mode entry
 * point that runs after a row has been claimed by the background
 * processor. Mocks every external dependency and validates the
 * happy-path DB updates and side-effect ordering.
 *
 * jest.mock factories are evaluated before any local variables exist,
 * so collaborators are kept inside the mock factories themselves and
 * the test reaches into them via require() once they're set up.
 */

const path = require('path');
jest.mock('../../src/services/mediaAttemptService', () => ({
  current: () => ({ id: '11111111-1111-4111-8111-111111111111', assertCurrent: async () => {} }),
  outputName: name => name,
  guard: (_attempt, db) => db('photos').where({ id: db.__photoId || 1 }),
  dropSuperseded: jest.fn(async () => {}),
}));
jest.mock('../../src/services/publicUploadQuota', () => ({ processingComplete: jest.fn().mockResolvedValue(undefined) }));
jest.mock('../../src/utils/ingestMetadata', () => ({
  readIngestMetadata: jest.fn(async () => ({ exif: {}, capture: null, credit: {} })),
}));

jest.mock('../../src/database/db', () => {
  const recorded = { whereCalls: [], updateCalls: [] };
  let pendingWhere = null;
  const photosState = { row: null };
  const eventsState = { row: null };

  function makePhotoQuery() {
    return {
      where(args) {
        pendingWhere = args;
        recorded.whereCalls.push(args);
        return this;
      },
      async first() {
        return photosState.row;
      },
      async update(data) {
        recorded.updateCalls.push({ where: pendingWhere, data });
        return 1;
      },
    };
  }

  function makeEventsQuery() {
    return {
      where() {
        return this;
      },
      async first() {
        return eventsState.row;
      },
    };
  }

  function dbFn(table) {
    if (table === 'photos') return makePhotoQuery();
    if (table === 'events') return makeEventsQuery();
    throw new Error(`Unexpected table: ${table}`);
  }
  dbFn.client = { config: { client: 'pg' } };

  return {
    db: dbFn,
    __setPhoto: (row) => { photosState.row = row; },
    __setEvent: (row) => { eventsState.row = row; },
    __reset: () => {
      recorded.whereCalls = [];
      recorded.updateCalls = [];
      photosState.row = null;
      eventsState.row = null;
    },
    __recorded: () => recorded,
  };
});

jest.mock('../../src/services/imageProcessor', () => {
  const mockGenerateThumbnail = jest.fn();
  const mockExtractCaptureDate = jest.fn();
  return {
    generateThumbnail: mockGenerateThumbnail,
    generateVideoPlaceholder: jest.fn(async (filename) => `thumbnails/thumb_${filename.replace(/\.[^.]+$/, '')}.jpg`),
    extractCaptureDate: mockExtractCaptureDate,
    extractCapture: jest.fn(),
    captureWallColumn: (c) => (c ? { captured_at_wall: c.wall || '' } : {}),
    // processPhoto routes stored dimensions through this to get the displayed
    // ones (#1185). Mirrored rather than requireActual'd, because pulling the
    // real module in here would drag its database dependency into the mock
    // factory. Kept faithful to imageProcessor.orientedDimensions.
    orientedDimensions: jest.fn((m) => {
      if (!m || !m.width || !m.height) return { width: null, height: null };
      const swap = m.orientation >= 5 && m.orientation <= 8;
      return { width: swap ? m.height : m.width, height: swap ? m.width : m.height };
    }),
    withLocalCopy: jest.fn(async (key, fn) =>
      fn(`/tmp/local-copy-${require('path').basename(key)}`)
    ),
    // Pass-through for ordinary (non-RAW) images: returns the path unchanged
    // with a no-op cleanup, matching the real helper's behaviour for jpg/png.
    withProcessableImage: jest.fn(async (localPath) => ({
      path: localPath,
      outputBasename: undefined,
      cleanup: () => {},
    })),
  };
});

jest.mock('../../src/services/videoProcessor', () => ({
  processUploadedVideo: jest.fn(),
  extractVideoMetadata: jest.fn(),
  isVideoMimeType: (mime) => typeof mime === 'string' && mime.startsWith('video/'),
  posterFrameError: (reason) => `No poster frame: ${reason}`,
}));

jest.mock('../../src/services/storage', () => ({ getStorage: jest.fn() }));

jest.mock('../../src/services/videoRenditionService', () => ({
  queuesVideos: jest.fn(async () => false),
}));

jest.mock('../../src/services/photoResolver', () => ({
  resolvePhotoStorageKey: jest.fn(
    (event, photo) => `events/active/${event.slug}/${photo.filename}`
  ),
  resolvePhotoFilePath: jest.fn(
    (event, photo) => `/mnt/media/${photo.external_relpath}`
  ),
}));

jest.mock('../../src/utils/filenameSanitizer', () => ({
  generatePhotoFilename: jest.fn(() => 'whatever.jpg'),
}));

jest.mock('../../src/services/watermarkGeneratorService', () => ({
  generateForPhoto: jest.fn(() => Promise.resolve()),
}));

jest.mock('../../src/services/webhookService', () => ({
  fire: jest.fn(() => Promise.resolve()),
}));

jest.mock('../../src/utils/logger', () => ({
  warn: jest.fn(),
  error: jest.fn(),
  info: jest.fn(),
  debug: jest.fn(),
}));

// Stub sharp so we don't actually read any image off disk.
jest.mock('../../src/services/isolatedSharp', () => {
  const mock = jest.fn(() => ({
    metadata: jest.fn(async () => ({ width: 1920, height: 1080 })),
  }));
  return mock;
});

const dbModule = require('../../src/database/db');
const imageProcessor = require('../../src/services/imageProcessor');
const videoProcessor = require('../../src/services/videoProcessor');
const photoResolver = require('../../src/services/photoResolver');
const watermarkService = require('../../src/services/watermarkGeneratorService');
const webhookService = require('../../src/services/webhookService');

beforeEach(() => {
  dbModule.__reset();
  jest.clearAllMocks();
});

describe('photoProcessor.processPhoto', () => {
  it('marks an image complete with thumbnail and dimensions', async () => {
    dbModule.__setPhoto({
      id: 101,
      event_id: 5,
      filename: 'wedding-001.jpg',
      original_filename: 'IMG_0001.jpg',
      mime_type: 'image/jpeg',
      media_type: 'image',
      size_bytes: 12345,
      captured_at: null,
      processing_status: 'processing',
    });
    dbModule.__setEvent({ id: 5, slug: 'wedding', event_name: 'Wedding' });

    const { readIngestMetadata } = require('../../src/utils/ingestMetadata');
    readIngestMetadata.mockResolvedValueOnce({
      exif: { exif_json: '{"make":"Canon"}' },
      capture: { capturedAt: '2026-04-25T12:00:00Z', wall: '2026-04-25T14:00:00' },
      credit: {},
    });
    imageProcessor.generateThumbnail.mockResolvedValueOnce('thumbnails/thumb_wedding-001.jpg');

    const { processPhoto } = require('../../src/services/photoProcessor');
    await processPhoto(101);
    expect(require('../../src/services/publicUploadQuota').processingComplete).toHaveBeenCalledWith(101);

    const finalUpdate = dbModule.__recorded().updateCalls.pop();
    expect(finalUpdate.data.processing_status).toBe('complete');
    expect(finalUpdate.data.processing_error).toBeNull();
    expect(finalUpdate.data.thumbnail_path).toBe('thumbnails/thumb_wedding-001.jpg');
    expect(finalUpdate.data.width).toBe(1920);
    expect(finalUpdate.data.height).toBe(1080);
    expect(finalUpdate.data.captured_at).toBe('2026-04-25T12:00:00Z');
    // And the camera clock as written (issue 2305).
    expect(finalUpdate.data.captured_at_wall).toBe('2026-04-25T14:00:00');

    expect(watermarkService.generateForPhoto).toHaveBeenCalledWith(101);
    expect(webhookService.fire).toHaveBeenCalledWith(
      'photo.uploaded',
      expect.objectContaining({
        event: expect.objectContaining({ slug: 'wedding' }),
        photo: expect.objectContaining({ id: 101, filename: 'wedding-001.jpg' }),
      })
    );
  });

  it('handles videos with ffmpeg metadata path', async () => {
    dbModule.__setPhoto({
      id: 202,
      event_id: 9,
      filename: 'wedding-video-001.mp4',
      original_filename: 'movie.mp4',
      mime_type: 'video/mp4',
      media_type: 'video',
      size_bytes: 99999,
      captured_at: null,
    });
    dbModule.__setEvent({ id: 9, slug: 'wedding', event_name: 'Wedding' });

    videoProcessor.processUploadedVideo.mockResolvedValueOnce({
      thumbnailKey: 'thumbnails/thumb_wedding-video-001.jpg',
      metadata: {
        duration: 12.5,
        videoCodec: 'h264',
        audioCodec: 'aac',
        width: 1280,
        height: 720,
      },
    });

    const { processPhoto } = require('../../src/services/photoProcessor');
    await processPhoto(202);

    const finalUpdate = dbModule.__recorded().updateCalls.pop();
    expect(finalUpdate.data.processing_status).toBe('complete');
    expect(finalUpdate.data.duration).toBe(12.5);
    expect(finalUpdate.data.video_codec).toBe('h264');
    expect(finalUpdate.data.thumbnail_path).toBe('thumbnails/thumb_wedding-video-001.jpg');
    // A real poster frame: no note on the row.
    expect(finalUpdate.data.processing_error).toBeNull();

    // Watermark queue is image-only.
    expect(watermarkService.generateForPhoto).not.toHaveBeenCalled();
    // No date in this clip's container: nothing written.
    expect(finalUpdate.data).not.toHaveProperty('captured_at');
  });

  it('writes a video\'s capture date from its container, and never over one already set (issue 2263)', async () => {
    const row = {
      id: 203, event_id: 9, filename: 'portrait.mov', mime_type: 'video/quicktime', media_type: 'video',
      size_bytes: 1, captured_at: null,
    };
    dbModule.__setEvent({ id: 9, slug: 'wedding', event_name: 'Wedding' });
    const result = {
      thumbnailKey: 'thumbnails/thumb_portrait.jpg',
      metadata: { duration: 3, videoCodec: 'hevc', width: 1080, height: 1920, capturedAt: '2025-06-15T12:30:00.000Z' },
    };
    const { processPhoto } = require('../../src/services/photoProcessor');

    dbModule.__setPhoto(row);
    videoProcessor.processUploadedVideo.mockResolvedValueOnce(result);
    await processPhoto(203);
    let finalUpdate = dbModule.__recorded().updateCalls.pop();
    expect(finalUpdate.data.captured_at).toBe('2025-06-15T12:30:00.000Z');
    // Read, no clock of its own in this clip (issue 2705).
    expect(finalUpdate.data.captured_at_wall).toBe('');
    expect(finalUpdate.data).toMatchObject({ width: 1080, height: 1920 });
    // The EXIF reader is for images.
    expect(imageProcessor.extractCapture).not.toHaveBeenCalled();

    dbModule.__setPhoto({ ...row, captured_at: '2024-01-01T00:00:00.000Z' });
    videoProcessor.processUploadedVideo.mockResolvedValueOnce(result);
    await processPhoto(203);
    finalUpdate = dbModule.__recorded().updateCalls.pop();
    expect(finalUpdate.data).not.toHaveProperty('captured_at');
  });

  it('writes an iPhone clip\'s own clock, and never over one already read (issue 2705)', async () => {
    const row = {
      id: 205, event_id: 9, filename: 'iphone.mov', mime_type: 'video/quicktime', media_type: 'video',
      size_bytes: 1, captured_at: null, captured_at_wall: null,
    };
    dbModule.__setEvent({ id: 9, slug: 'wedding', event_name: 'Wedding' });
    const result = {
      thumbnailKey: 'thumbnails/thumb_iphone.jpg',
      metadata: { duration: 3, width: 1080, height: 1920, capturedAt: '2026-06-14T20:00:00.000Z', capturedWall: '2026-06-14T14:00:00-06:00' },
    };
    const { processPhoto } = require('../../src/services/photoProcessor');

    dbModule.__setPhoto(row);
    videoProcessor.processUploadedVideo.mockResolvedValueOnce(result);
    await processPhoto(205);
    let finalUpdate = dbModule.__recorded().updateCalls.pop();
    expect(finalUpdate.data).toMatchObject({ captured_at: '2026-06-14T20:00:00.000Z', captured_at_wall: '2026-06-14T14:00:00-06:00' });

    dbModule.__setPhoto({ ...row, captured_at_wall: '' });
    videoProcessor.processUploadedVideo.mockResolvedValueOnce(result);
    await processPhoto(205);
    finalUpdate = dbModule.__recorded().updateCalls.pop();
    expect(finalUpdate.data).not.toHaveProperty('captured_at_wall');
  });

  it('records why a video completed on the placeholder tile (issue 1430, item 6)', async () => {
    dbModule.__setPhoto({
      id: 205,
      event_id: 9,
      filename: 'phone-clip.mov',
      mime_type: 'video/quicktime',
      media_type: 'video',
      size_bytes: 12345,
    });
    dbModule.__setEvent({ id: 9, slug: 'wedding', event_name: 'Wedding' });

    // processUploadedVideo's own fallback: metadata read, poster frame not.
    videoProcessor.processUploadedVideo.mockResolvedValueOnce({
      success: true,
      thumbnailKey: 'thumbnails/thumb_phone-clip.jpg',
      placeholder: true,
      thumbnailError: 'ffmpeg seek failed',
      metadata: { duration: 8, videoCodec: 'hevc', audioCodec: 'aac', width: 1920, height: 1080 },
    });

    const { processPhoto } = require('../../src/services/photoProcessor');
    await processPhoto(205);

    const finalUpdate = dbModule.__recorded().updateCalls.pop();
    // Still complete — the guest gallery lists only complete rows — but with
    // the note the admin grid shows next to its Retry.
    expect(finalUpdate.data.processing_status).toBe('complete');
    expect(finalUpdate.data.processing_error).toBe('No poster frame: ffmpeg seek failed');
    expect(finalUpdate.data.thumbnail_path).toBe('thumbnails/thumb_phone-clip.jpg');
    expect(finalUpdate.data.video_codec).toBe('hevc');
  });

  it('retries an external video off the mount, under the key its import used', async () => {
    // The import writes external rows complete without this worker; the only
    // way one gets here is the grid's Retry. resolvePhotoStorageKey is null
    // for it, which used to be handed straight to withLocalCopy.
    dbModule.__setPhoto({
      id: 204,
      event_id: 9,
      filename: 'clip.mp4',
      external_relpath: 'shoot/clip.mp4',
      source_origin: 'external',
      mime_type: 'video/mp4',
      media_type: 'video',
      processing_status: 'processing',
      processing_error: 'No poster frame: ffmpeg seek failed',
    });
    dbModule.__setEvent({ id: 9, slug: 'wedding', event_name: 'Wedding', source_mode: 'reference' });
    photoResolver.resolvePhotoStorageKey.mockReturnValueOnce(null);

    videoProcessor.processUploadedVideo.mockResolvedValueOnce({
      success: true,
      thumbnailKey: 'thumbnails/thumb_ext204_clip.jpg',
      placeholder: false,
      metadata: { duration: 3 },
    });

    const { processPhoto } = require('../../src/services/photoProcessor');
    await processPhoto(204);

    expect(imageProcessor.withLocalCopy).not.toHaveBeenCalled();
    expect(videoProcessor.processUploadedVideo).toHaveBeenCalledWith(
      '/mnt/media/shoot/clip.mp4',
      'thumbnails/thumb_ext204_clip.jpg',
      { offsetSeconds: null }
    );
    const finalUpdate = dbModule.__recorded().updateCalls.pop();
    expect(finalUpdate.data.processing_status).toBe('complete');
    // The retry produced a real frame: the note is cleared.
    expect(finalUpdate.data.processing_error).toBeNull();
    expect(finalUpdate.data.thumbnail_path).toBe('thumbnails/thumb_ext204_clip.jpg');
  });

  it('takes a retried video poster at the frame an admin picked (issue 2263)', async () => {
    dbModule.__setPhoto({
      id: 205,
      event_id: 9,
      filename: 'clip.mp4',
      external_relpath: 'shoot/clip.mp4',
      source_origin: 'external',
      mime_type: 'video/mp4',
      media_type: 'video',
      processing_status: 'processing',
      poster_offset_seconds: 4.2,
    });
    dbModule.__setEvent({ id: 9, slug: 'wedding', event_name: 'Wedding', source_mode: 'reference' });
    photoResolver.resolvePhotoStorageKey.mockReturnValueOnce(null);
    videoProcessor.processUploadedVideo.mockResolvedValueOnce({
      success: true, thumbnailKey: 'thumbnails/thumb_ext205_clip.jpg', placeholder: false, metadata: { duration: 9 },
    });

    const { processPhoto } = require('../../src/services/photoProcessor');
    await processPhoto(205);

    expect(videoProcessor.processUploadedVideo).toHaveBeenCalledWith(
      expect.any(String), expect.any(String), { offsetSeconds: 4.2 }
    );
  });

  it('keeps a video complete with a placeholder thumbnail when ffmpeg fails', async () => {
    dbModule.__setPhoto({
      id: 203,
      event_id: 9,
      filename: 'drone-clip.mp4',
      original_filename: 'drone.mp4',
      mime_type: 'video/mp4',
      media_type: 'video',
      size_bytes: 12345,
      captured_at: null,
    });
    dbModule.__setEvent({ id: 9, slug: 'wedding', event_name: 'Wedding' });

    // ffmpeg thumbnail pipeline throws (e.g. unsupported pixel format)…
    videoProcessor.processUploadedVideo.mockRejectedValueOnce(new Error('ffmpeg exited with code 1'));
    // …but a plain probe still works.
    videoProcessor.extractVideoMetadata.mockResolvedValueOnce({
      duration: 42,
      videoCodec: 'hevc',
      audioCodec: 'aac',
      width: 3840,
      height: 2160,
    });

    const { processPhoto } = require('../../src/services/photoProcessor');
    await processPhoto(203);

    const finalUpdate = dbModule.__recorded().updateCalls.pop();
    // The row must complete — 'failed' rows are invisible to guests.
    expect(finalUpdate.data.processing_status).toBe('complete');
    // Placeholder instead of NULL: a completed video without thumbnail would
    // make the grid fetch the original video file for the tile (#845 review).
    expect(finalUpdate.data.thumbnail_path).toBe('thumbnails/thumb_drone-clip.jpg');
    expect(imageProcessor.generateVideoPlaceholder).toHaveBeenCalledWith('drone-clip.mp4');
    expect(finalUpdate.data.duration).toBe(42);
    expect(finalUpdate.data.video_codec).toBe('hevc');
    // The reason stays on the row (issue 1430, item 6).
    expect(finalUpdate.data.processing_error).toBe('No poster frame: ffmpeg exited with code 1');
  });

  it('queues a completed video only while a video setting (copies, metadata stripping) is on (issues 1430, 2102)', async () => {
    const { queuesVideos: isEnabled } = require('../../src/services/videoRenditionService');
    const videoRow = {
      id: 204, event_id: 9, filename: 'reel.mov', mime_type: 'video/quicktime', media_type: 'video', size_bytes: 1,
    };
    dbModule.__setEvent({ id: 9, slug: 'wedding', event_name: 'Wedding' });
    videoProcessor.processUploadedVideo.mockResolvedValue({ thumbnailKey: 'thumbnails/thumb_reel.jpg', metadata: null });
    const { processPhoto } = require('../../src/services/photoProcessor');

    dbModule.__setPhoto(videoRow);
    await processPhoto(204);
    expect(dbModule.__recorded().updateCalls.pop().data).not.toHaveProperty('web_status');

    isEnabled.mockResolvedValueOnce(true);
    dbModule.__setPhoto(videoRow);
    await processPhoto(204);
    // Same UPDATE as the completion, so a crash in between cannot leave a
    // complete video unqueued.
    expect(dbModule.__recorded().updateCalls.pop().data).toMatchObject({ processing_status: 'complete', web_status: 'pending' });

    // Never for a photo, whatever the setting says.
    isEnabled.mockResolvedValueOnce(true);
    dbModule.__setPhoto({ id: 205, event_id: 9, filename: 'still.jpg', mime_type: 'image/jpeg', media_type: 'image', size_bytes: 1 });
    imageProcessor.generateThumbnail.mockResolvedValueOnce('thumbnails/thumb_still.jpg');
    await processPhoto(205);
    expect(dbModule.__recorded().updateCalls.pop().data).not.toHaveProperty('web_status');
  });

  it('keeps completed media complete when its quota work-hold release fails', async () => {
    dbModule.__setPhoto({ id: 102, event_id: 5, filename: 'ordinary.jpg', original_filename: 'ordinary.jpg',
      mime_type: 'image/jpeg', media_type: 'image', size_bytes: 12, captured_at: '2026-04-25T12:00:00Z' });
    dbModule.__setEvent({ id: 5, slug: 'owned', event_name: 'Owned' });
    imageProcessor.generateThumbnail.mockResolvedValueOnce('thumbnails/ordinary.jpg');
    require('../../src/services/publicUploadQuota').processingComplete.mockRejectedValueOnce(new Error('owned accounting failure'));
    const result = await require('../../src/services/photoProcessor').processPhoto(102);
    expect(result.processing_status).toBe('complete');
    expect(require('../../src/utils/logger').warn).toHaveBeenCalledWith('Public upload processing settled but quota hold remains',
      expect.objectContaining({ photoId: 102 }));
  });

  it('throws when the photo row no longer exists', async () => {
    dbModule.__setPhoto(null);
    dbModule.__setEvent({ id: 1 });
    const { processPhoto } = require('../../src/services/photoProcessor');
    await expect(processPhoto(999)).rejects.toThrow(/Photo 999 not found/);
    expect(require('../../src/services/publicUploadQuota').processingComplete).not.toHaveBeenCalled();
  });
});

void path; // referenced indirectly via mocks
