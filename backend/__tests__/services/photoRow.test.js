'use strict';

const { buildPhotoRow, insertPhotoRow, supportsReturning } = require('../../src/services/photoRow');

describe('photoRow helper', () => {
  describe('buildPhotoRow', () => {
    it('sets common columns and defaults source_filename to originalFilename', () => {
      const row = buildPhotoRow({
        eventId: 7,
        filename: 'stored-123.jpg',
        originalFilename: 'IMG_0001.JPG',
        relativePath: 'events/active/demo/stored-123.jpg',
        sizeBytes: 2048,
        contentSha256: 'abc123',
        mediaType: 'image',
        mimeType: 'image/jpeg',
        capturedAt: '2026-10-01T12:00:00.000Z',
        extra: {
          uploaded_by: 'guest',
          processing_status: 'pending',
        },
      });

      expect(row).toEqual({
        event_id: 7,
        filename: 'stored-123.jpg',
        original_filename: 'IMG_0001.JPG',
        source_filename: 'IMG_0001.JPG',
        path: 'events/active/demo/stored-123.jpg',
        type: 'individual',
        size_bytes: 2048,
        content_sha256: 'abc123',
        captured_at: '2026-10-01T12:00:00.000Z',
        media_type: 'image',
        mime_type: 'image/jpeg',
        uploaded_by: 'guest',
        processing_status: 'pending',
      });
    });

    it('allows explicit sourceFilename and type overrides', () => {
      const row = buildPhotoRow({
        eventId: 3,
        filename: 'f.jpg',
        originalFilename: 'renamed.jpg',
        sourceFilename: 'camera.jpg',
        relativePath: 'events/active/e/f.jpg',
        type: 'collage',
        sizeBytes: 512,
        contentSha256: 'def456',
        mediaType: 'image',
        mimeType: 'image/jpeg',
      });

      expect(row.original_filename).toBe('renamed.jpg');
      expect(row.source_filename).toBe('camera.jpg');
      expect(row.type).toBe('collage');
      expect(row.captured_at).toBeNull();
    });

    it('preserves explicit null sourceFilename and prevents extra from overriding core columns', () => {
      const row = buildPhotoRow({
        eventId: 5,
        filename: 'safe.jpg',
        originalFilename: 'orig.jpg',
        sourceFilename: null,
        relativePath: 'events/active/e/safe.jpg',
        sizeBytes: 100,
        contentSha256: 'hash',
        mediaType: 'image',
        mimeType: 'image/jpeg',
        extra: {
          filename: 'clobbered.jpg',
          event_id: 999,
          uploaded_by: 'admin',
        },
      });

      expect(row.source_filename).toBeNull();
      expect(row.filename).toBe('safe.jpg');
      expect(row.event_id).toBe(5);
      expect(row.uploaded_by).toBe('admin');
    });
  });

  describe('supportsReturning', () => {
    it.each([
      ['pg', true],
      ['postgres', true],
      ['postgresql', true],
      ['sqlite3', false],
      ['better-sqlite3', false],
      [undefined, false],
    ])('client %s -> %s', (client, expected) => {
      expect(supportsReturning({ client: { config: { client } } })).toBe(expected);
    });
  });

  describe('insertPhotoRow', () => {
    it('handles PostgreSQL returning([{ id }]) and returning([id])', async () => {
      const returningObj = jest.fn(async () => [{ id: 42 }]);
      const insertObj = jest.fn(() => ({ returning: returningObj }));
      const pgKnexObj = Object.assign(() => ({ insert: insertObj }), { client: { config: { client: 'pg' } } });
      expect(await insertPhotoRow(pgKnexObj, { filename: 'a.jpg' })).toBe(42);
      expect(returningObj).toHaveBeenCalledWith('id');

      const returningScalar = jest.fn(async () => [99]);
      const insertScalar = jest.fn(() => ({ returning: returningScalar }));
      const pgKnexScalar = Object.assign(() => ({ insert: insertScalar }), { client: { config: { client: 'postgresql' } } });
      expect(await insertPhotoRow(pgKnexScalar, { filename: 'b.jpg' })).toBe(99);
    });

    it('handles SQLite array return without calling .returning()', async () => {
      const insert = jest.fn(async () => [17]);
      const sqliteKnex = Object.assign(() => ({ insert }), { client: { config: { client: 'better-sqlite3' } } });
      expect(await insertPhotoRow(sqliteKnex, { filename: 'c.jpg' })).toBe(17);
      expect(insert).toHaveBeenCalledWith({ filename: 'c.jpg' });
    });

    it('throws when inserted ID cannot be determined', async () => {
      for (const result of [[], [{ id: null }], [undefined]]) {
        const insert = jest.fn(async () => result);
        const sqliteKnex = Object.assign(() => ({ insert }), { client: { config: { client: 'better-sqlite3' } } });
        await expect(insertPhotoRow(sqliteKnex, { filename: 'd.jpg' }))
          .rejects.toThrow('Failed to determine inserted photo ID');
      }
    });

    it('handles non-array scalar return', async () => {
      const insert = jest.fn(async () => 88);
      const sqliteKnex = Object.assign(() => ({ insert }), { client: { config: { client: 'better-sqlite3' } } });
      expect(await insertPhotoRow(sqliteKnex, { filename: 'e.jpg' })).toBe(88);
    });
  });
});
