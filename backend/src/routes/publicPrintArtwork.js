'use strict';

const express = require('express');
const rateLimit = require('express-rate-limit');
const { Readable } = require('stream');
const { pipeline } = require('stream/promises');
const { rateLimitKey } = require('../utils/rateLimitKey');
const { noStoreCache } = require('../middleware/noStoreCache');
const { handleAsync } = require('../utils/routeHelpers');
const { db } = require('../database/db');
const contract = require('../services/printSales/connectorContract');
const grants = require('../services/printSales/artworkGrants');

const router = express.Router();

const artworkLimiter = rateLimit({
  windowMs: 60_000,
  max: 120,
  keyGenerator: rateLimitKey,
  standardHeaders: true,
  legacyHeaders: false,
});

router.use(artworkLimiter, noStoreCache);

function setArtworkHeaders(res, grant) {
  res.set('Content-Type', grant.mime_type);
  res.set('Content-Length', String(grant.size));
  res.set('ETag', `"${grant.sha256}"`);
  res.set('X-Content-SHA256', grant.sha256);
  res.set('X-Content-Type-Options', 'nosniff');
}

function clearArtworkHeaders(res) {
  res.removeHeader('Content-Type');
  res.removeHeader('Content-Length');
  res.removeHeader('ETag');
  res.removeHeader('X-Content-SHA256');
  res.removeHeader('X-Content-Type-Options');
}

router.head('/:token', handleAsync(async (req, res) => {
  const signatureHeader = req.get(contract.SIGNATURE_HEADER);
  const { grant } = await grants.resolveGrant(db, req.params.token, {
    signatureHeader,
    method: req.method,
    path: req.originalUrl.split('?')[0],
  });
  setArtworkHeaders(res, grant);
  res.status(200).end();
}));

router.get('/:token', handleAsync(async (req, res) => {
  const signatureHeader = req.get(contract.SIGNATURE_HEADER);
  const { grant, asset } = await grants.resolveGrant(db, req.params.token, {
    signatureHeader,
    method: req.method,
    path: req.originalUrl.split('?')[0],
  });
  const storage = require('../services/storage').getStorage();

  const controller = new AbortController();
  const abort = () => {
    if (!res.writableFinished) controller.abort();
  };
  res.once('close', abort);

  try {
    await grants.withConnectorDownloadSlot(async () => {
      const stream = grants.openVerifiedStream(storage, asset, { signal: controller.signal });
      try {
        // Pull the first chunk before binding res to pipeline() so a pre-stream
        // storage error returns a clean HTTP error instead of destroying the socket
        // or leaving artwork headers attached.
        const iterator = stream[Symbol.asyncIterator]();
        const first = await iterator.next();
        setArtworkHeaders(res, grant);
        if (first.done) {
          await grants.recordDownload(db, grant.id);
          res.end();
        } else {
          const remaining = Readable.from((async function* () {
            yield first.value;
            while (true) {
              const next = await iterator.next();
              if (next.done) break;
              yield next.value;
            }
          })(), { objectMode: false });
          // Record the download before closing the HTTP response so callers
          // and tests observing the completed 200 always see the updated count.
          await pipeline(remaining, res, { signal: controller.signal, end: false });
          await grants.recordDownload(db, grant.id);
          res.end();
        }
      } catch (err) {
        if (res.headersSent) {
          res.destroy(err);
          return;
        }
        clearArtworkHeaders(res);
        throw err;
      } finally {
        stream.destroy();
      }
    });
  } finally {
    res.removeListener('close', abort);
  }
}));

module.exports = router;
