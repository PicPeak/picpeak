const logger = require('./logger');

const ADMIN_COOKIE_NAME = 'admin_token';
const GALLERY_COOKIE_NAME = 'gallery_token';
const GALLERY_COOKIE_PREFIX = 'gallery_token_';
const GUEST_COOKIE_PREFIX = 'guest_token_';
// Live Slideshow session cookie (issue 2438). A slideshow session is
// display-only; kept in the guest cookie it either shadowed a guest login in
// the same browser or was overwritten by one. Its own name keeps both alive.
// Deliberately not under GALLERY_COOKIE_PREFIX, so no guest lookup (and no
// prefix sweep in clearGalleryAuthCookies) ever picks it up.
const SLIDESHOW_COOKIE_PREFIX = 'gallery_show_token_';
// Query marker on the image URLs a slideshow session is handed. <img> cannot
// send a header, so this is how an image request says which session cookie
// it means. It selects, it never authorizes: the cookie is verified as usual.
const SLIDESHOW_QUERY_PARAM = 'slideshow';
// Customer-account session cookie (#354). Distinct name from the admin
// cookie so a single browser can hold both an admin and a customer
// session without one clobbering the other (e.g. for the admin
// dogfooding the customer dashboard).
const CUSTOMER_COOKIE_NAME = 'customer_token';

const DEFAULT_MAX_AGE_MS = 24 * 60 * 60 * 1000; // 24 hours
// "Remember me" (#1186). Opt-in only: the default stays 24h, so a stolen
// cookie is worth a day unless the operator explicitly asked for longer.
const REMEMBER_ME_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000; // 30 days

/**
 * Cookie "Secure" flag mode:
 *   - true   → always set Secure (HTTPS-only — cookie won't be sent over HTTP at all)
 *   - false  → never set Secure (allow plain HTTP — cookie has no in-flight protection)
 *   - 'auto' → decide per-request based on req.secure (X-Forwarded-Proto
 *              via Express `trust proxy`). Emits Secure when actual HTTPS is
 *              detected, omits it on plain HTTP. Right for deployments
 *              reachable via both HTTPS (reverse proxy) and LAN HTTP, and
 *              for installs that have no reverse proxy yet.
 *
 * COOKIE_SECURE is trimmed and case-insensitive; 1/yes/on mean true and
 * 0/no/off mean false.
 *
 * Default (unset):
 *   - production → 'auto'  (#427: a hard `true` causes silent login loops
 *                  over HTTP because the browser drops the Secure cookie.
 *                  On real HTTPS req.secure is true, so Secure is still
 *                  emitted. HTTPS-only deployments should set
 *                  COOKIE_SECURE=true.)
 *   - dev → false (allow http://localhost in browsers without HSTS gymnastics)
 *
 * An unrecognised value also means 'auto', with one warning at load: a typo
 * must neither lock an HTTP install out nor silently drop Secure on HTTPS.
 */
function parseCookieSecureMode(env = process.env, { warn = false } = {}) {
  const raw = typeof env.COOKIE_SECURE === 'string'
    ? env.COOKIE_SECURE.trim().toLowerCase()
    : '';
  if (raw === 'auto') return 'auto';
  if (['true', '1', 'yes', 'on'].includes(raw)) return true;
  if (['false', '0', 'no', 'off'].includes(raw)) return false;
  if (raw !== '') {
    if (warn) {
      logger.warn(`COOKIE_SECURE="${env.COOKIE_SECURE}" is not one of true, false or auto; using auto.`);
    }
    return 'auto';
  }
  return env.NODE_ENV === 'production' ? 'auto' : false;
}

const secureCookieMode = parseCookieSecureMode(process.env, { warn: true });
const sameSiteDefault = process.env.COOKIE_SAMESITE || 'Lax';
const cookieDomain = process.env.COOKIE_DOMAIN;

/**
 * Resolve the Secure flag for a specific response. When in 'auto' mode,
 * checks req.secure (which reflects the X-Forwarded-Proto header when the
 * proxy is in the trust list set by `app.set('trust proxy', ...)`). When
 * called without a `res`, falls back to false — this only happens in code
 * paths that don't yet have a response object, which we avoid.
 */
function resolveSecureFlag(res) {
  if (secureCookieMode === 'auto') {
    return Boolean(res?.req?.secure);
  }
  return secureCookieMode;
}

function buildCookieBaseOptions(res) {
  const options = {
    httpOnly: true,
    secure: resolveSecureFlag(res),
    sameSite: sameSiteDefault,
    path: '/',
  };

  if (cookieDomain) {
    options.domain = cookieDomain;
  }

  return options;
}

function buildCookieOptionsWithExpiry(res, maxAgeMs = DEFAULT_MAX_AGE_MS) {
  return {
    ...buildCookieBaseOptions(res),
    maxAge: maxAgeMs,
  };
}

/**
 * Options for clearing a cookie. We deliberately omit `secure` here: when
 * a cookie was set over HTTPS (Secure=true) and we later need to clear it
 * from a response on an HTTP path (or vice versa, in mixed-protocol
 * deployments with COOKIE_SECURE=auto), specifying `secure` in the clear
 * options causes some browsers to reject the Set-Cookie delete header.
 * Browsers match the cookie by (name, domain, path) for deletion, so
 * leaving Secure off produces a header the browser always accepts.
 */
function buildClearCookieOptions() {
  const options = {
    httpOnly: true,
    sameSite: sameSiteDefault,
    path: '/',
  };

  if (cookieDomain) {
    options.domain = cookieDomain;
  }

  return options;
}

function sanitizeSlugForCookie(slug = '') {
  return String(slug).replace(/[^A-Za-z0-9_-]/g, '_');
}

function setAdminAuthCookie(res, token, { rememberMe = false } = {}) {
  if (!token) return;
  // The cookie's lifetime has to track the JWT's, or one outlives the other:
  // a 30-day cookie carrying a 24h token means a silent 401 the next morning,
  // and a 24h cookie carrying a 30-day token throws away the session the user
  // asked to keep.
  const maxAge = rememberMe ? REMEMBER_ME_MAX_AGE_MS : DEFAULT_MAX_AGE_MS;
  res.cookie(ADMIN_COOKIE_NAME, token, buildCookieOptionsWithExpiry(res, maxAge));
}

function clearAdminAuthCookie(res) {
  res.clearCookie(ADMIN_COOKIE_NAME, buildClearCookieOptions());
}

function setCustomerAuthCookie(res, token) {
  if (!token) return;
  res.cookie(CUSTOMER_COOKIE_NAME, token, buildCookieOptionsWithExpiry(res));
}

function clearCustomerAuthCookie(res) {
  res.clearCookie(CUSTOMER_COOKIE_NAME, buildClearCookieOptions());
}

function setGalleryAuthCookies(res, token, slug, maxAgeMs = DEFAULT_MAX_AGE_MS) {
  if (!token) return;
  const options = buildCookieOptionsWithExpiry(res, maxAgeMs);
  res.cookie(GALLERY_COOKIE_NAME, token, options);
  if (slug) {
    const cookieName = `${GALLERY_COOKIE_PREFIX}${sanitizeSlugForCookie(slug)}`;
    res.cookie(cookieName, token, options);
  }
}

function setSlideshowAuthCookie(res, token, slug, maxAgeMs) {
  if (!token || !slug) return;
  res.cookie(`${SLIDESHOW_COOKIE_PREFIX}${sanitizeSlugForCookie(slug)}`, token,
    buildCookieOptionsWithExpiry(res, maxAgeMs));
}

/** Does this request name the slideshow session cookie (see SLIDESHOW_QUERY_PARAM)? */
function wantsSlideshowSession(req) {
  return req?.query?.[SLIDESHOW_QUERY_PARAM] === '1';
}

function clearGalleryAuthCookies(res, slug) {
  const clearOptions = buildClearCookieOptions();
  res.clearCookie(GALLERY_COOKIE_NAME, clearOptions);

  const cookies = res.req?.cookies || {};

  if (slug) {
    const cookieName = `${GALLERY_COOKIE_PREFIX}${sanitizeSlugForCookie(slug)}`;
    res.clearCookie(cookieName, clearOptions);
  } else {
    Object.keys(cookies).forEach((name) => {
      if (name.startsWith(GALLERY_COOKIE_PREFIX)) {
        res.clearCookie(name, clearOptions);
      }
    });
  }
}

function getAdminTokenFromRequest(req) {
  const header = req.headers?.authorization;
  if (header && header.startsWith('Bearer ')) {
    return header.substring(7);
  }
  return req.cookies?.[ADMIN_COOKIE_NAME] || null;
}

/**
 * Customer JWT (#354). Cookie-only — deliberately no Authorization
 * header fallback so an admin Bearer token attached by the shared
 * events.service.ts auto-auth path can't accidentally satisfy a
 * customer-only endpoint and trigger "wrong token type" downstream.
 */
function getCustomerTokenFromRequest(req) {
  return req.cookies?.[CUSTOMER_COOKIE_NAME] || null;
}

function getGalleryTokenFromRequest(req, slug) {
  const header = req.headers?.authorization;
  if (header && header.startsWith('Bearer ')) {
    return header.substring(7);
  }

  if (!req.cookies) {
    return null;
  }

  // A slideshow image asks for the slideshow cookie. Without one it falls
  // through to the guest lookup: a kiosk opened before this cookie existed
  // still holds its session in the guest cookie until it reloads.
  if (slug && wantsSlideshowSession(req)) {
    const showCookie = req.cookies[`${SLIDESHOW_COOKIE_PREFIX}${sanitizeSlugForCookie(slug)}`];
    if (showCookie) {
      return showCookie;
    }
  }

  if (slug) {
    const cookieName = `${GALLERY_COOKIE_PREFIX}${sanitizeSlugForCookie(slug)}`;
    if (req.cookies[cookieName]) {
      return req.cookies[cookieName];
    }
  }

  if (req.cookies[GALLERY_COOKIE_NAME]) {
    return req.cookies[GALLERY_COOKIE_NAME];
  }

  const prefixed = Object.keys(req.cookies).find((name) => name.startsWith(GALLERY_COOKIE_PREFIX));
  if (prefixed) {
    return req.cookies[prefixed];
  }

  return null;
}

function getGuestTokenFromRequest(req, slug) {
  // Primary transport: custom header (set by frontend axios interceptor).
  const headerToken = req.headers?.['x-guest-token'];
  if (headerToken) {
    return headerToken;
  }

  if (!req.cookies) {
    return null;
  }

  if (slug) {
    const cookieName = `${GUEST_COOKIE_PREFIX}${sanitizeSlugForCookie(slug)}`;
    if (req.cookies[cookieName]) {
      return req.cookies[cookieName];
    }
  }

  const prefixed = Object.keys(req.cookies).find((name) => name.startsWith(GUEST_COOKIE_PREFIX));
  if (prefixed) {
    return req.cookies[prefixed];
  }

  return null;
}

module.exports = {
  ADMIN_COOKIE_NAME,
  // The dashboard boundary must use the same startup-time domain as cookies,
  // not a writable setting or a port-sensitive browser origin comparison.
  getAuthCookieDomain: () => cookieDomain || null,
  buildCookieOptionsWithExpiry,
  DEFAULT_MAX_AGE_MS,
  REMEMBER_ME_MAX_AGE_MS,
  buildClearCookieOptions,
  GALLERY_COOKIE_NAME,
  GALLERY_COOKIE_PREFIX,
  GUEST_COOKIE_PREFIX,
  SLIDESHOW_COOKIE_PREFIX,
  SLIDESHOW_QUERY_PARAM,
  CUSTOMER_COOKIE_NAME,
  sanitizeSlugForCookie,
  setAdminAuthCookie,
  clearAdminAuthCookie,
  setCustomerAuthCookie,
  clearCustomerAuthCookie,
  setGalleryAuthCookies,
  clearGalleryAuthCookies,
  setSlideshowAuthCookie,
  wantsSlideshowSession,
  getAdminTokenFromRequest,
  getCustomerTokenFromRequest,
  getGalleryTokenFromRequest,
  getGuestTokenFromRequest,
  parseCookieSecureMode,
};
