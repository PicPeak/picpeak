/**
 * The studio website (`branding_website_url`) becomes a link around the logo
 * and studio name on every gallery, so only an absolute http(s) address with a
 * host counts. Same rule as the Branding page (frontend isAbsoluteHttpUrl).
 *
 *   PUT /admin/settings/branding  refuses anything else (400)
 *   GET /api/public/settings      sends '' for anything else, so a value that
 *                                 reached the table another way (an older
 *                                 build, a restore, a hand edit) never goes
 *                                 out as a link
 */
const WEBSITE_URL_MAX_LENGTH = 2048;

function isHttpWebsiteUrl(value) {
  if (typeof value !== 'string') return false;
  const website = value.trim();
  if (!website || website.length > WEBSITE_URL_MAX_LENGTH) return false;
  if (!/^https?:\/\//i.test(website)) return false;
  try {
    return !!new URL(website).hostname;
  } catch {
    return false;
  }
}

function publicWebsiteUrl(value) {
  return isHttpWebsiteUrl(value) ? value.trim() : '';
}

module.exports = { WEBSITE_URL_MAX_LENGTH, isHttpWebsiteUrl, publicWebsiteUrl };
