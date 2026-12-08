/**
 * The analytics collector `read(key)` describes, as { provider, site, base },
 * or null. Pure and free of the database and logger modules: the tracker
 * proxy passes getAppSetting, the usage report its own injected database
 * (src/usage/expandedSnapshot.js).
 */
async function upstreamFrom(read, { warn = () => {} } = {}) {
  const explicit = await read('analytics_tracker_provider');
  const legacy = !explicit && await read('analytics_umami_enabled');
  const provider = explicit || ((legacy === true || legacy === 'true') ? 'umami' : 'none');
  if (provider !== 'umami' && provider !== 'rybbit') return null;
  const raw = await read('analytics_' + provider + '_url');
  const site = await read('analytics_' + provider + '_website_id');
  // No collector configured yet is a normal state, not a warning per request.
  if (!raw) return null;
  try {
    const url = new URL(raw);
    const insecureDev = process.env.NODE_ENV !== 'production' && process.env.ANALYTICS_ALLOW_INSECURE_HTTP === 'true';
    if ((url.protocol === 'https:' || (url.protocol === 'http:' && insecureDev))
      && typeof site === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(site)) {
      // Strip userinfo, query and fragment. Existing base subpaths survive.
      return { provider, site, base: url.origin + url.pathname.replace(/\/+$/, '') };
    }
    warn('Analytics: configure an HTTPS collector and valid site ID; custom scripts are disabled');
  } catch (_) { warn('Analytics: invalid collector URL'); }
  return null;
}

module.exports = { upstreamFrom };
