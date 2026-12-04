/**
 * Pure-logic tests for the #493 download-filename helpers that don't depend
 * on the DB (those are covered by the route integration suite).
 */

const {
  pickRawDownloadName,
  getZipEntryNames,
  zipEntryDate,
  zipEntryDateFor,
} = require('../../src/services/downloadFilenameService');

describe('pickRawDownloadName', () => {
  it('returns the storage filename when the toggle is off', () => {
    expect(
      pickRawDownloadName({ id: 1, filename: 'slug_001.jpg', original_filename: 'DSC_1.jpg' }, false)
    ).toBe('slug_001.jpg');
  });

  it('returns original_filename when the toggle is on', () => {
    expect(
      pickRawDownloadName({ id: 1, filename: 'slug_001.jpg', original_filename: 'DSC_1.jpg' }, true)
    ).toBe('DSC_1.jpg');
  });

  it('falls back to storage filename when original_filename is missing', () => {
    expect(
      pickRawDownloadName({ id: 1, filename: 'slug_001.jpg', original_filename: null }, true)
    ).toBe('slug_001.jpg');
  });

  it('produces a stable last-resort name when both are missing', () => {
    expect(pickRawDownloadName({ id: 42 }, true)).toBe('photo-42.jpg');
  });
});

describe('getZipEntryNames', () => {
  it('uses original filenames with deterministic suffixes on collision', () => {
    const photos = [
      { id: 1, filename: 'slug_001.jpg', original_filename: 'DSC_1234.jpg' },
      { id: 2, filename: 'slug_002.jpg', original_filename: 'DSC_1234.jpg' },
      { id: 3, filename: 'slug_003.jpg', original_filename: 'DSC_1235.jpg' },
    ];
    expect(getZipEntryNames(photos, true)).toEqual([
      'DSC_1234.jpg',
      'DSC_1234_1.jpg',
      'DSC_1235.jpg',
    ]);
  });

  it('falls back to storage filename per-photo when original is missing', () => {
    const photos = [
      { id: 1, filename: 'slug_001.jpg', original_filename: 'DSC_1.jpg' },
      { id: 2, filename: 'slug_002.jpg', original_filename: null },
    ];
    expect(getZipEntryNames(photos, true)).toEqual([
      'DSC_1.jpg',
      'slug_002.jpg',
    ]);
  });

  it('returns storage filenames when the toggle is off, dedup still applies', () => {
    const photos = [
      { id: 1, filename: 'a.jpg', original_filename: 'DSC_1.jpg' },
      { id: 2, filename: 'a.jpg', original_filename: 'DSC_2.jpg' },
    ];
    expect(getZipEntryNames(photos, false)).toEqual(['a.jpg', 'a_1.jpg']);
  });

  it('sanitizes path-traversal attempts that sneak into original_filename', () => {
    const photos = [
      { id: 1, filename: 'slug_001.jpg', original_filename: '../etc/passwd' },
    ];
    const [name] = getZipEntryNames(photos, true);
    expect(name).not.toContain('..');
    expect(name).not.toContain('/');
  });
});

describe('zipEntryDate (issue 2617)', () => {
  // archiver writes the Date's UTC fields as the entry's zone-less time.
  const shown = (date) => date.toISOString().slice(0, 19);
  const serverWall = (iso) => {
    const d = new Date(iso);
    return shown(new Date(Date.UTC(d.getFullYear(), d.getMonth(), d.getDate(), d.getHours(), d.getMinutes(), d.getSeconds())));
  };

  it('prefers the camera clock as written, offset dropped', () => {
    expect(shown(zipEntryDate({
      captured_at_wall: '2025-06-01T09:45:04+02:00', captured_at: '2025-06-01T06:45:04.000Z', uploaded_at: '2026-01-01T10:00:00.000Z',
    }))).toBe('2025-06-01T09:45:04');
  });

  it('falls back to captured_at, then uploaded_at, in the server zone', () => {
    expect(shown(zipEntryDate({ captured_at_wall: '', captured_at: '2024-12-24T17:00:10.000Z', uploaded_at: '2026-01-01T10:00:00.000Z' })))
      .toBe(serverWall('2024-12-24T17:00:10.000Z'));
    expect(shown(zipEntryDate({ captured_at_wall: null, captured_at: null, uploaded_at: '2023-03-04 05:06:08' })))
      .toBe(serverWall('2023-03-04T05:06:08.000Z'));
  });

  it('skips a malformed camera clock instead of writing a zero or rolled-over date', () => {
    const fallback = '2024-12-24T17:00:10.000Z';
    for (const wall of ['2025-00-01T09:45:03', '2025-13-01T09:45:03', '2025-02-30T09:45:03', '2025-06-31T09:45:03', '2025-06-01T24:00:00', '2025-06-01T09:60:00']) {
      expect(shown(zipEntryDate({ captured_at_wall: wall, captured_at: fallback, uploaded_at: null }))).toBe(serverWall(fallback));
    }
    expect(shown(zipEntryDate({ captured_at_wall: '2025-00-01T09:45:03', captured_at: null, uploaded_at: '2023-03-04 05:06:08' })))
      .toBe(serverWall('2023-03-04T05:06:08.000Z'));
    expect(zipEntryDate({ captured_at_wall: '2025-00-01T09:45:03', captured_at: null, uploaded_at: null })).toBeUndefined();
  });

  it('dates an undated imported file by its mtime, kept in the row when the file is unreadable', async () => {
    // An external or reference row's uploaded_at is the import time; the file
    // itself says more (the ZIP paths are covered in downloadZipEntryDates).
    // The file cannot be reached here, so the stored mtime stands in, then
    // the upload time.
    for (const source_origin of ['external', 'reference']) {
      const row = { source_origin, external_relpath: '../outside/x.jpg', captured_at_wall: null, captured_at: null, uploaded_at: '2023-03-04 05:06:08' };
      expect((await zipEntryDateFor({ ...row, source_mtime_ms: Date.parse('2020-02-03T04:05:06.000Z') })).toISOString())
        .toBe('2020-02-03T04:05:06.000Z');
      expect(shown(await zipEntryDateFor({ ...row, source_mtime_ms: null }))).toBe(serverWall('2023-03-04T05:06:08.000Z'));
      expect(shown(await zipEntryDateFor({ ...row, captured_at_wall: '2025-06-01T09:45:04', source_mtime_ms: 1 })))
        .toBe('2025-06-01T09:45:04');
    }
    expect(shown(await zipEntryDateFor({ source_origin: 'managed', captured_at_wall: null, captured_at: null, uploaded_at: '2023-03-04 05:06:08', source_mtime_ms: 1 })))
      .toBe(serverWall('2023-03-04T05:06:08.000Z'));
  });

  it('dates an edited imported photo, delivered as its managed render, as the imported file (merge of PR 2697)', async () => {
    const { DELIVERED_FROM, DELIVERY_KEY } = require('../../src/services/photoResolver');
    const delivered = {
      source_origin: 'managed', external_relpath: null, captured_at_wall: null, captured_at: null, uploaded_at: '2023-03-04 05:06:08',
      [DELIVERY_KEY]: 'edits/edit_p1_r1_s0123456789_0123456789ab.jpg',
      [DELIVERED_FROM]: { source_origin: 'external', external_relpath: '../outside/x.jpg', source_mtime_ms: Date.parse('2020-02-03T04:05:06.000Z') },
    };
    expect((await zipEntryDateFor(delivered)).toISOString()).toBe('2020-02-03T04:05:06.000Z');
  });

  it('leaves the date to archiver when the row has none', () => {
    expect(zipEntryDate({ captured_at_wall: null, captured_at: null, uploaded_at: null })).toBeUndefined();
  });
});

// A video's instant has no camera clock behind it (issue 2705): its entry
// shows the recording's own wall clock where the file carried one, else the
// instant in the studio's time zone, else in the server's.
describe('zipEntryDate for a video (issue 2705)', () => {
  const shown = (date) => date.toISOString().slice(0, 19);
  const serverWall = (iso) => {
    const d = new Date(iso);
    return shown(new Date(Date.UTC(d.getFullYear(), d.getMonth(), d.getDate(), d.getHours(), d.getMinutes(), d.getSeconds())));
  };
  const instant = '2026-06-14T20:00:00.000Z';
  const upload = '2026-07-01T10:00:00.000Z';

  it('shows an iPhone clip\'s own clock, whatever the studio zone', () => {
    const clip = { media_type: 'video', mime_type: 'video/quicktime', captured_at_wall: '2026-06-14T14:00:00-06:00', captured_at: instant, uploaded_at: upload };
    expect(shown(zipEntryDate(clip))).toBe('2026-06-14T14:00:00');
    expect(shown(zipEntryDate(clip, 'Asia/Tokyo'))).toBe('2026-06-14T14:00:00');
  });

  it('shows a UTC-only clip in the studio zone when one is given', () => {
    for (const marker of [{ media_type: 'video' }, { type: 'video', media_type: 'image' }, { media_type: 'image', mime_type: 'video/mp4' }]) {
      for (const captured_at_wall of [null, '']) {
        expect(shown(zipEntryDate({ ...marker, captured_at_wall, captured_at: instant, uploaded_at: upload }, 'America/Denver')))
          .toBe('2026-06-14T14:00:00');
      }
    }
    // Winter: the zone's own offset on that day, not today's.
    expect(shown(zipEntryDate({ media_type: 'video', captured_at_wall: '', captured_at: '2026-01-14T20:00:00.000Z' }, 'America/Denver')))
      .toBe('2026-01-14T13:00:00');
  });

  it('shows a UTC-only clip in the server zone without a studio zone', () => {
    expect(shown(zipEntryDate({ media_type: 'video', captured_at_wall: '', captured_at: instant, uploaded_at: upload })))
      .toBe(serverWall(instant));
    expect(shown(zipEntryDate({ media_type: 'video', captured_at_wall: '', captured_at: instant, uploaded_at: upload }, null)))
      .toBe(serverWall(instant));
  });

  it('leaves photos as they were: their instant is the camera clock read in the server zone', () => {
    expect(shown(zipEntryDate({ media_type: 'image', mime_type: 'image/jpeg', captured_at_wall: '', captured_at: instant, uploaded_at: upload }, 'America/Denver')))
      .toBe(serverWall(instant));
    expect(shown(zipEntryDate({ media_type: 'image', captured_at_wall: null, captured_at: null, uploaded_at: upload }, 'America/Denver')))
      .toBe(serverWall(upload));
  });

  it('dates an imported clip by its own time, in the studio zone, not by the file\'s mtime', async () => {
    for (const source_origin of ['external', 'reference']) {
      expect(shown(await zipEntryDateFor({ source_origin, media_type: 'video', captured_at_wall: '', captured_at: instant, uploaded_at: upload }, 'America/Denver')))
        .toBe('2026-06-14T14:00:00');
      expect(shown(await zipEntryDateFor({ source_origin, media_type: 'video', captured_at_wall: '2026-06-14T15:00:00-05:00', captured_at: instant, uploaded_at: upload }, 'Asia/Tokyo')))
        .toBe('2026-06-14T15:00:00');
    }
  });

  it('keeps the upload-time fallback of an undated clip in the server zone', () => {
    expect(shown(zipEntryDate({ media_type: 'video', captured_at_wall: '', captured_at: null, uploaded_at: upload }, 'America/Denver')))
      .toBe(serverWall(upload));
  });
});
