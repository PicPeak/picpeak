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
        // Pull the first non-empty chunk before binding res to pipeline() so a
        // pre-stream storage error returns a clean HTTP error instead of
        // destroying the socket or leaving artwork headers attached.
        const toBuffer = (chunk) => (Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        const iterator = stream[Symbol.asyncIterator]();
        let pending = null;
        let step = await iterator.next();
        while (!step.done) {
          const buf = toBuffer(step.value);
          if (buf.length > 0) {
            pending = buf;
            break;
          }
          step = await iterator.next();
        }
        setArtworkHeaders(res, grant);
        if (!pending) {
          await grants.recordDownload(db, grant.id);
          res.end();
        } else {
          const remaining = Readable.from((async function* () {
            let next = await iterator.next();
            while (!next.done) {
              const nextBuf = toBuffer(next.value);
              if (nextBuf.length > 0) {
                yield pending;
                pending = nextBuf;
              }
              next = await iterator.next();
            }
            // Hold back the final byte until recordDownload commits so
            // clients tracking Content-Length cannot observe a completed
            // 200 before download_count is persisted.
            if (pending.length > 1) {
              yield pending.subarray(0, pending.length - 1);
              pending = pending.subarray(pending.length - 1);
            }
            await grants.recordDownload(db, grant.id);
            yield pending;
          })(), { objectMode: false });
          await pipeline(remaining, res, { signal: controller.signal });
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
