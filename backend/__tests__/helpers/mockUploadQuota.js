'use strict';

const fs = require('fs').promises;
const path = require('path');
const crypto = require('crypto');

/**
 * Lightweight DB-free stub for `services/publicUploadQuota` used by unit tests
 * that exercise `chunkedUploadService` + `adminChunkedAdmission` directly.
 */
function createMockUploadQuota(rootDir) {
  const sessions = new Map();
  return {
    sessions,
    begin: jest.fn(async (opts) => {
      const id = crypto.randomUUID();
      const dir = path.join(rootDir, 'staging', id);
      await fs.mkdir(dir, { recursive: true, mode: 0o700 });
      const session = {
        id,
        dir,
        receivedBytes: 0,
        limits: { requestTimeoutMs: 30000 },
        ...opts,
      };
      sessions.set(id, session);
      return session;
    }),
    finish: jest.fn(async (session) => {
      if (!session) return true;
      await fs.rm(session.dir, { recursive: true, force: true }).catch(() => {});
      sessions.delete(session.id);
      return true;
    }),
    recheckStaging: jest.fn(async () => {}),
    growRate: jest.fn(async () => {}),
  };
}

module.exports = { createMockUploadQuota };
