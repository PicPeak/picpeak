'use strict';

/**
 * Shared `photos` row builder and cross-dialect insert helper for upload and
 * import paths.
 *
 * Writes the common identity, storage, media, capture, and `source_filename`
 * columns consistently while letting each caller supply its own path-specific
 * columns via `extra` (placement, credit, EXIF, thumbnails, focal points,
 * review hold, pending status, etc.).
 */
function buildPhotoRow({
  eventId,
  filename,
  originalFilename,
  sourceFilename = originalFilename,
  relativePath,
  type = 'individual',
  sizeBytes,
  contentSha256,
  mediaType,
  mimeType,
  capturedAt = null,
  extra = {},
}) {
  return {
    event_id: eventId,
    filename,
    original_filename: originalFilename,
    source_filename: sourceFilename,
    path: relativePath,
    type,
    size_bytes: sizeBytes,
    content_sha256: contentSha256,
    captured_at: capturedAt,
    media_type: mediaType,
    mime_type: mimeType,
    ...extra,
  };
}

function supportsReturning(knex) {
  const clientName = knex?.client?.config?.client;
  return ['pg', 'postgres', 'postgresql'].includes(clientName);
}

/**
 * Insert a `photos` row on SQLite or PostgreSQL and return its inserted ID.
 */
async function insertPhotoRow(knex, row) {
  const query = knex('photos').insert(row);
  const rows = supportsReturning(knex) ? await query.returning('id') : await query;
  const insertedId = Array.isArray(rows) ? (rows[0]?.id ?? rows[0]) : rows;
  const photoId = typeof insertedId === 'object' && insertedId !== null ? insertedId.id : insertedId;
  if (photoId === undefined || photoId === null) {
    throw new Error('Failed to determine inserted photo ID');
  }
  return photoId;
}

module.exports = { buildPhotoRow, insertPhotoRow, supportsReturning };
