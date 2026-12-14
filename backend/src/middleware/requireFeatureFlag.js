/**
 * requireFeatureFlag(key, code?) — 403 when the named `feature_flags` row is off.
 *
 * Belt-and-braces gate for admin routes whose feature can be toggled in
 * Settings → Features. The frontend hides disabled surfaces, but a direct API
 * hit must still be refused so a disabled feature is never actable. Mirrors the
 * truthy logic feature_flags uses everywhere (true | 1 | '1').
 *
 * Cached: the accounting area alone is 10+ gated endpoints and the dashboard
 * polls several, so a per-request DB read is wasteful. Flags change rarely and
 * only via `PUT /admin/feature-flags`, which calls invalidateFeatureFlagCache()
 * — so a short TTL is belt-and-braces against any other mutation path.
 *
 * A beta-only flag (utils/releaseChannel.js) reads off on a stable build,
 * whatever is stored: every reader goes through isFeatureEnabled, so the
 * feature behaves exactly as with its flag off.
 */
const { db } = require('../database/db');
const { isFlagAvailable } = require('../utils/releaseChannel');

const TTL_MS = 10_000;
const cache = new Map(); // key -> { enabled, expires }

/**
 * Flags that are on when their row is missing, as DEFAULT_FLAGS in
 * routes/adminFeatureFlags.js reports them. Every other flag reads off
 * without a row. Their migrations insert the row; this covers an install
 * where it went missing, so enforcement and the Features page agree (codex
 * review of issue 2742). Kept in step with DEFAULT_FLAGS by a test.
 */
const ON_WITHOUT_ROW = new Set(['separateFolders', 'multiCategory']);

function flagEnabledFromRow(row, key) {
  if (!row) return ON_WITHOUT_ROW.has(key);
  return row.value === true || row.value === 1 || row.value === '1';
}

async function isFeatureEnabled(key) {
  if (!isFlagAvailable(key)) return false;
  const now = Date.now();
  const hit = cache.get(key);
  if (hit && hit.expires > now) return hit.enabled;
  const row = await db('feature_flags').where({ key }).first();
  const enabled = flagEnabledFromRow(row, key);
  cache.set(key, { enabled, expires: now + TTL_MS });
  return enabled;
}

/** Clear the flag cache — call after any write to feature_flags. */
function invalidateFeatureFlagCache() {
  cache.clear();
}

function requireFeatureFlag(key, code) {
  return async (req, res, next) => {
    try {
      if (await isFeatureEnabled(key)) return next();
      return res.status(403).json({
        error: `${key} feature is disabled`,
        code: code || `${key.replace(/([a-z])([A-Z])/g, '$1_$2').toUpperCase()}_DISABLED`,
      });
    } catch (err) {
      return next(err);
    }
  };
}

module.exports = { requireFeatureFlag, isFeatureEnabled, invalidateFeatureFlagCache, ON_WITHOUT_ROW };
