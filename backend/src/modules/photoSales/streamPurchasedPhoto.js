'use strict';

const fs = require('fs');
const logger = require('../../utils/logger');
const { getStorage } = require('../../services/storage');
const { resolvePhotoStorageKey, resolvePhotoFilePath } = require('../../services/photoResolver');
const { resolvePhotoContentType } = require('../../utils/photoContentType');
const { getUseOriginalFilenames, pickRawDownloadName } = require('../../services/downloadFilenameService');
const { buildContentDisposition } = require('../../utils/filenameSanitizer');
const { pipeStreamToResponse } = require('../../utils/streamResponse');

/**
 * Stream a verified purchased photo's original (or edited render) file to an
 * HTTP response from either the configured storage backend (local/S3) or a
 * local reference mount. Shared between public `/purchased-downloads/:token`
 * and authenticated `/api/customer/photo-orders/:orderId/...`.
 */
async function streamPurchasedPhoto(res, event, photo, { context = `purchased download of photo ${photo.id}` } = {}) {
  const headers = {
    'Content-Type': resolvePhotoContentType(photo),
    'Content-Disposition': buildContentDisposition(pickRawDownloadName(photo, await getUseOriginalFilenames())),
    'Cache-Control': 'private, no-store',
  };

  const storageKey = resolvePhotoStorageKey(event, photo);
  if (storageKey) {
    const storage = getStorage();
    const stat = await storage.stat(storageKey);
    if (!stat) return res.status(404).json({ error: 'Photo file not found' });
    const stream = await storage.get(storageKey);
    res.set({ ...headers, 'Content-Length': stat.size });
    return pipeStreamToResponse(stream, res, { context });
  }

  const filePath = resolvePhotoFilePath(event, photo);
  if (!fs.existsSync(filePath)) return res.status(404).json({ error: 'Photo file not found' });
  res.set(headers);
  return res.sendFile(filePath, (error) => {
    if (error && !res.headersSent) {
      logger.warn(`${context} failed: ${error.message}`);
      res.status(500).json({ error: 'Failed to download photo' });
    }
  });
}

module.exports = { streamPurchasedPhoto };
