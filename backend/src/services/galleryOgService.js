const { db } = require('../database/db');
const { parseSettingValue } = require('../utils/appSettings');
const { applyPhotoVisibilityFilter, livePhotos, wherePhotoProcessed } = require('../utils/photoVisibility');
const logger = require('../utils/logger');
const { ensureThumbnail } = require('./imageProcessor');
const { isPresentationRenditionKey } = require('./galleryAssetPolicy');
const { getStorage } = require('./storage');
const renditionRefresh = require('./renditionRefresh');
const { pipeStreamToResponse } = require('../utils/streamResponse');
const { getAbsoluteFrontendUrl } = require('../utils/frontendUrl');
const { isGalleryAvailable } = require('../utils/galleryLifecycle');
const { isPotentialShareToken } = require('../utils/shareLinkUtils');
const { toDateOnly } = require('../utils/dateOnly');
const { previewLanguage, ogText, ogLocale } = require('./ogText');

const SOCIAL_CRAWLER_PATTERNS = [
  /facebookexternalhit/i,
  /facebot/i,
  /Twitterbot/i,
  // WhatsApp's main app crawler is "WhatsApp/X.Y.Z"; the Business
  // API and some Cloud API senders use "WhatsAppBot" or "wa-bot/" —
  // detect both so API-driven sends get the rich preview too (#521).
  // /WhatsApp/i also matches "WhatsAppBot".
  /WhatsApp/i,
  /wa-bot/i,
  /Slackbot/i,
  /TelegramBot/i,
  /SkypeUriPreview/i,
  /Discordbot/i,
  /LinkedInBot/i,
  /Pinterest/i,
  /vkShare/i,
  /redditbot/i,
  /Embedly/i,
  /iframely/i,
  /Snapchat/i,
  /Applebot/i,
  /quora link preview/i,
  /Mastodon/i,
  /Bluesky/i,
  /OpenGraph/i,
  // Generic preview/scrape services commonly used in business
  // messaging stacks (Twilio, LinkPreview.net, etc.). Match the
  // canonical lowercase substring; the /i flag handles case.
  /LinkPreview/i,
  /Slack-ImgProxy/i,
  // Viber's link-preview fetcher — was never detected, so shared links
  // showed no rich preview in Viber (#699 follow-up). Keep in sync with the
  // UA list in frontend/nginx.conf.
  /Viber/i,
  // Broader crawler coverage (#699 follow-up, from alexvaltchev's field list).
  // IMPORTANT: only CRAWLER-EXCLUSIVE tokens are added here. Our OG response is
  // meta-only (no client redirect), so a UA shared with a real human in-app
  // browser would serve that human the bare stub. That rules out WeChat
  // (MicroMessenger), LINE (Line/), Zalo, and generic strings like
  // "InAppBrowser"/"preview"/"unfurl" — deliberately NOT added.
  /Cardyb/i, // Bluesky's link-card service (the actual fetcher UA)
  /facebookcatalog/i, // Facebook catalog crawler
  /Signal/i, // Signal link preview
  /Misskey/i, // fediverse (server-side preview fetch)
  /Pleroma/i, // fediverse
  /Synapse/i, // Matrix homeserver URL preview
  /Nextcloud/i, // Nextcloud Talk/News link crawler
  /Rocket\.Chat/i, // Rocket.Chat server preview
  /kakaotalk-scrap/i, // KakaoTalk's scraper (NOT the in-app browser UA)
  /Google-PageRenderer/i, // Google Chat previews (not Search)
  /OdklBot/i, // Odnoklassniki
  /ZoomBot/i // Zoom Team Chat
];

function isSocialCrawler(userAgent) {
  if (!userAgent) return false;
  return SOCIAL_CRAWLER_PATTERNS.some((re) => re.test(userAgent));
}

async function fetchBranding() {
  const rows = await db('app_settings')
    .whereIn('setting_key', [
      'branding_company_name',
      'branding_company_tagline',
      'branding_logo_url'
    ]);

  const branding = { companyName: null, companyTagline: null, logoUrl: null };
  for (const row of rows) {
    const parsed = parseSettingValue(row.setting_value);
    switch (row.setting_key) {
    case 'branding_company_name':
      branding.companyName = parsed || null;
      break;
    case 'branding_company_tagline':
      branding.companyTagline = parsed || null;
      break;
    case 'branding_logo_url':
      branding.logoUrl = parsed || null;
      break;
    default:
      break;
    }
  }
  return branding;
}

async function resolveSlug(slug) {
  let event = await db('events').where('slug', slug).first();
  if (event) return event;
  // Honour slug redirects so renamed galleries still get rich previews.
  const redirect = await db('slug_redirects').where('old_slug', slug).first();
  if (redirect) {
    event = await db('events').where('slug', redirect.new_slug).first();
  }
  if (event) return event;
  // Fall back to share-token lookup (#699). Operators share both
  // forms — the slug-based URL (`/gallery/<slug>` after #525's
  // short-URLs option strips the slug into the token-only form) AND
  // the historical token URL (`/gallery/<32-hex>`). The token URL
  // would otherwise route here with `slug=<token>`, fail the slug
  // lookup, and serve the fallback site-wide OG — which is what
  // alex hit when he ran the Cloudflare Worker as a workaround.
  // Same token shape as everywhere else (32 hex, or 64 from an older quote
  // or contract conversion): shareLinkUtils.isPotentialShareToken.
  if (isPotentialShareToken(slug)) {
    event = await db('events').where('share_token', slug).first();
    if (event) return event;
  }
  return null;
}

function escapeHtml(value) {
  if (value === null || value === undefined) return '';
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#039;');
}

function absoluteUrl(maybeRelative, base) {
  if (!maybeRelative) return null;
  if (/^https?:\/\//i.test(maybeRelative)) return maybeRelative;
  try {
    return new URL(maybeRelative, base).toString();
  } catch {
    return null;
  }
}

// Render the event date for the OG preview card respecting the
// admin-configured `general_date_format` (defaults to DD.MM.YYYY when
// unset). Previously hardcoded en-US "May 20, 2026" which ignored the
// operator's locale.
async function formatEventDate(value, language) {
  if (!value) return null;
  try {
    // A calendar day, handed over as 'YYYY-MM-DD': SQLite's text would be
    // midnight UTC as a Date (the day before west of UTC), and pg's Date is
    // the server's local midnight, whose local day toDateOnly reads.
    const day = toDateOnly(typeof value === 'number' ? new Date(value) : value);
    if (!day || Number.isNaN(new Date(day).getTime())) return null;
    const { formatDate } = require('../utils/dateFormatter');
    return await formatDate(day, language, { monthNames: true });
  } catch {
    return null;
  }
}

// Draft, archived, deactivated and expired galleries are refused by /info;
// the OG preview must not leak their name, date and welcome message to
// crawlers. Same predicate as gallery access, so the two never disagree.
async function buildOgMetadata(slug, requestPath) {
  const resolved = await resolveSlug(slug);
  const event = isGalleryAvailable(resolved) ? resolved : null;
  const branding = await fetchBranding();
  const base = await getAbsoluteFrontendUrl();
  const language = await previewLanguage();
  const siteName = branding.companyName || 'PicPeak';
  const logoUrl = absoluteUrl(branding.logoUrl, base) || `${base}/picpeak-logo-transparent.png`;

  if (!event) {
    return {
      title: siteName,
      description: branding.companyTagline || ogText(language, 'shared'),
      image: logoUrl,
      url: `${base}${requestPath}`,
      siteName,
      language,
      linkLabel: ogText(language, 'viewGallery')
    };
  }

  const eventName = event.event_name || ogText(language, 'untitled');
  const eventDate = await formatEventDate(event.event_date, language);
  const titleParts = [eventName];
  if (siteName && siteName !== eventName) titleParts.push(siteName);
  const title = titleParts.join(' — ');

  let description;
  // Only explicitly password-free galleries may publish their welcome text.
  // Missing/legacy values default to private, as they do in gallery auth.
  const isPasswordFree = [false, 0, '0'].includes(event.require_password);
  const { isGalleryHidden } = require('../utils/revealMode');
  if (isPasswordFree && !isGalleryHidden(event) && event.welcome_message) {
    // The welcome message's Markdown (issue 2701) as the plain text it reads as.
    const { welcomeMarkdownToText } = require('../utils/welcomeMarkdown');
    description = welcomeMarkdownToText(String(event.welcome_message)).slice(0, 200);
  } else if (eventDate) {
    description = ogText(language, 'galleryOn', { name: eventName, date: eventDate });
  } else {
    description = ogText(language, 'gallery', { name: eventName });
  }

  // Per-event hero-photo opt-in (#474). When the admin has flipped
  // events.og_image_share_enabled AND a hero_photo_id is set AND that
  // photo has a generated thumbnail, point og:image at the public
  // cover endpoint instead of the brand logo. Falls back silently to
  // the logo on any of those misses so a half-configured event still
  // gets a polished link preview rather than a broken image.
  let image = logoUrl;
  // Reveal mode (#838): while the gallery is hidden from guests, social
  // crawlers must not get the hero photo either — fall back to the brand
  // logo like the opt-out case.
  // A gallery from a booking that waits for payment (issue 2440) shows no
  // photo either, like a hidden one.
  const awaitingPayment = Boolean(event.payment_lock) && !event.payment_unlocked_at;
  if (event.og_image_share_enabled && event.hero_photo_id && !isGalleryHidden(event) && !awaitingPayment) {
    // Only a photo an ordinary guest may see: not hidden, and inside the
    // selection (issue 2356); the preview goes to anyone with the link.
    const heroPhoto = await applyPhotoVisibilityFilter(wherePhotoProcessed(livePhotos(db)), 'guest')
      .where({ id: event.hero_photo_id, event_id: event.id })
      // Never a team upload still under review (issue 743), nor a photo the
      // worker has not finished, which the gallery itself does not show.
      .whereNull('moderation_status')
      .select('id', 'thumbnail_path', 'media_type', 'mime_type', 'edit_params', 'edit_rev', 'edit_applied_rev', 'edit_applied_params', 'edit_failed_rev')
      .first();
    // Nor one withheld while a crop or turn fails to render:
    // the default image instead.
    if (heroPhoto && heroPhoto.thumbnail_path && !(await require('./photoEdits').withheldFromGuests(heroPhoto))) {
      image = `${base}/og/gallery/${event.slug}/cover`;
    }
  }

  return {
    title,
    description,
    image,
    url: `${base}/gallery/${event.slug}`,
    siteName,
    eventName,
    eventDate,
    language,
    linkLabel: ogText(language, 'viewGallery')
  };
}

// The preview page is for link unfurlers, never for a search index: robots.txt
// leaves gallery and short links crawlable (the app shell answers noindex),
// and some crawlers that index, Applebot for one, are served this page
// instead of the shell. Hence the robots meta here, for every caller.
function renderOgHtml(meta) {
  const t = escapeHtml(meta.title);
  const d = escapeHtml(meta.description);
  const i = escapeHtml(meta.image);
  const u = escapeHtml(meta.url);
  const s = escapeHtml(meta.siteName);
  const l = escapeHtml(meta.linkLabel || ogText('en', 'viewGallery'));
  const lang = escapeHtml(meta.language || 'en');
  const locale = escapeHtml(ogLocale(meta.language));

  return `<!DOCTYPE html>
<html lang="${lang}">
<head>
  <meta charset="utf-8" />
  <meta name="robots" content="noindex" />
  <title>${t}</title>
  <meta name="description" content="${d}" />
  <meta property="og:type" content="website" />
  <meta property="og:locale" content="${locale}" />
  <meta property="og:site_name" content="${s}" />
  <meta property="og:title" content="${t}" />
  <meta property="og:description" content="${d}" />
  <meta property="og:url" content="${u}" />
  <meta property="og:image" content="${i}" />
  <meta name="twitter:card" content="summary_large_image" />
  <meta name="twitter:title" content="${t}" />
  <meta name="twitter:description" content="${d}" />
  <meta name="twitter:image" content="${i}" />
  <link rel="canonical" href="${u}" />
</head>
<body>
  <h1>${t}</h1>
  <p>${d}</p>
  <p><a href="${u}">${l}</a></p>
</body>
</html>`;
}

async function handleGalleryOgRequest(req, res) {
  try {
    const { slug } = req.params;
    if (!slug || !/^[a-zA-Z0-9_-]{1,255}$/.test(slug)) {
      res.status(400).type('text/plain').send('Invalid gallery slug');
      return;
    }
    const meta = await buildOgMetadata(slug, req.originalUrl);
    res.set('Cache-Control', 'public, max-age=300');
    res.set('Content-Type', 'text/html; charset=utf-8');
    res.set('X-Robots-Tag', 'noindex');
    res.send(renderOgHtml(meta));
  } catch (error) {
    logger.error('Failed to render gallery OG page', { error: error.message });
    res.status(500).type('text/plain').send('Internal server error');
  }
}

/**
 * Public cover-image endpoint for OG/Twitter Card previews (#474).
 *
 * Streams the gallery's hero-photo thumbnail unauthenticated — but
 * ONLY when the admin has flipped events.og_image_share_enabled on
 * that event. Any miss (slug not found, opt-in not set, no hero, no
 * thumbnail) returns 404; buildOgMetadata above falls back to the
 * brand logo for the og:image when this would 404, so callers never
 * see a broken-image preview.
 *
 * Why a dedicated endpoint instead of reusing /api/gallery/:slug/
 * thumbnail/:photoId — the latter is gated by verifyGalleryAccess
 * (gallery JWT or per-event password). Social crawlers don't carry
 * either, so we need a separate, explicitly-public path that the
 * admin opted into.
 */
async function handleGalleryOgCover(req, res) {
  try {
    const { slug } = req.params;
    if (!slug || !/^[a-zA-Z0-9_-]{1,255}$/.test(slug)) {
      res.status(400).type('text/plain').send('Invalid gallery slug');
      return;
    }
    const event = await resolveSlug(slug);
    const { isGalleryHidden } = require('../utils/revealMode');
    // Lifecycle first: a draft, archived, deactivated or expired gallery has
    // no public cover, however the opt-in is set.
    if (!isGalleryAvailable(event) || !event.og_image_share_enabled || !event.hero_photo_id || isGalleryHidden(event)
      || (event.payment_lock && !event.payment_unlocked_at)) {
      res.status(404).type('text/plain').send('Cover not available');
      return;
    }

    const coverQuery = () => applyPhotoVisibilityFilter(wherePhotoProcessed(livePhotos(db)), 'guest')
      .where({ id: event.hero_photo_id, event_id: event.id })
      .whereNull('moderation_status')
      .first();
    let photo = await coverQuery();
    if (!photo) {
      res.status(404).type('text/plain').send('Cover not available');
      return;
    }
    // A photo withheld from guests while a crop or turn fails to render
    // is no public cover either; the preview names none.
    if (await require('./photoEdits').withheldFromGuests(photo)) {
      res.set('Cache-Control', 'no-store');
      res.status(404).type('text/plain').send('Cover not available');
      return;
    }

    // Renditions from before EXIF stripping (issue 2096) still carry the
    // photo's GPS position. This is the one rendition reachable without the
    // gallery password, so it is regenerated before it is served, not when the
    // background pass gets to it. If that fails the old file is not served.
    if (renditionRefresh.needsRefresh(photo)) {
      if (!(await renditionRefresh.refreshCover(photo))) {
        res.status(404).type('text/plain').send('Cover not available');
        return;
      }
      photo = await coverQuery();
      if (!photo) {
        res.status(404).type('text/plain').send('Cover not available');
        return;
      }
    }

    // This endpoint is public, so the row's pointer gets the same check as
    // the gallery thumbnail route: a legacy-shaped one is rebuilt, and only a
    // key in the thumbnail namespace is ever read. The rebuild is checked
    // against a concurrent settings change like the gallery route's (issue
    // 2140).
    let thumbnailPath = await ensureThumbnail(photo);
    if (thumbnailPath && !isPresentationRenditionKey(thumbnailPath, 'thumbnail')) {
      thumbnailPath = await ensureThumbnail(photo, { force: true, checkSettings: true });
    }
    if (!isPresentationRenditionKey(thumbnailPath, 'thumbnail')) {
      res.status(404).type('text/plain').send('Cover not available');
      return;
    }

    const storage = getStorage();
    const stat = await storage.stat(thumbnailPath);
    if (!stat) {
      res.status(404).type('text/plain').send('Cover not available');
      return;
    }

    // ETag = thumbnail mtime + photo id so a regenerated thumb (e.g.
    // after the admin changes thumbnail fit mode) busts crawler
    // caches. Keep the cache window short on the response itself —
    // crawlers like WhatsApp re-fetch eagerly; admins shouldn't have
    // to wait an hour for a swap to land in chat previews.
    const mtimeMs = stat.mtime ? stat.mtime.getTime() : 0;
    const etag = `"og-cover-${photo.id}-${mtimeMs}"`;
    if (req.headers['if-none-match'] === etag) {
      return res.status(304).end();
    }
    res.set({
      'Content-Type': 'image/jpeg',
      'Cache-Control': 'public, max-age=300',
      'X-Content-Type-Options': 'nosniff',
      'ETag': etag,
    });
    if (stat.size) res.setHeader('Content-Length', stat.size);
    const stream = await storage.get(thumbnailPath);
    pipeStreamToResponse(stream, res, { context: `gallery OG cover for photo ${photo.id}` });
  } catch (error) {
    logger.error('Failed to stream gallery OG cover', { error: error.message });
    res.status(500).type('text/plain').send('Internal server error');
  }
}

module.exports = {
  isSocialCrawler,
  fetchBranding,
  absoluteUrl,
  buildOgMetadata,
  renderOgHtml,
  handleGalleryOgRequest,
  handleGalleryOgCover,
  formatEventDate
};
