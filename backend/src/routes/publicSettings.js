const express = require('express');
const { db, withRetry } = require('../database/db');
const logger = require('../utils/logger');
const { normaliseDownloadLimit } = require('../services/downloadQuota');
const { normalizeStatusColors } = require('../utils/statusColors');
const { configuration } = require('../modules/photoSales/providers');
const { parseLightboxMaxZoomPercent, DEFAULT_LIGHTBOX_ZOOM_PERCENT } = require('../utils/lightboxZoom');
const { publicWebsiteUrl } = require('../utils/websiteUrl');
const {
  DEFAULT_NOTIFY_MARKS_DELAY_SECONDS,
  parseMarksDelaySetting,
} = require('../services/feedbackDefaults');
const router = express.Router();

// nginx uses an internal subrequest so gallery HTML gets exactly one policy.
router.get('/photo-sales-policy', require('../modules/photoSales/galleryCsp').galleryPolicy, (req, res) => {
  res.set('Cache-Control', 'no-store');
  res.set('X-PicPeak-Gallery-CSP', res.get('Content-Security-Policy'));
  res.status(204).end();
});

// Embed pages (issue 1112): nginx asks with the page URI in X-Original-URI
// whether /gallery/:slug/embed/:token may be framed, and by whom. 204 with the
// frame-ancestors source list, or 404, on which nginx serves the page with
// the site's usual SAMEORIGIN headers.
router.get('/embed-frame-policy', async (req, res) => {
  res.set('Cache-Control', 'no-store');
  try {
    const embed = require('../services/galleryEmbed');
    const parts = embed.embedPathParts(req.get('X-Original-URI'));
    const event = parts && await embed.resolveEmbed(decodeURIComponent(parts.slug), parts.token);
    if (!event) return res.status(404).end();
    res.set('X-PicPeak-Embed-Ancestors', embed.frameAncestors(event));
    return res.status(204).end();
  } catch (error) {
    logger.warn('Embed frame policy lookup failed', { error: error.message });
    return res.status(404).end();
  }
});

// Get public settings (branding and theme)
router.get('/', async (req, res) => {
  try {
    // Fetch branding, theme, general, security, analytics, and event settings
    // Note: We include analytics in the query but it might not exist yet
    const settings = await withRetry(async () => {
      return await db('app_settings')
        .where(function() {
          this.whereIn('setting_type', ['branding', 'theme', 'general', 'security', 'analytics', 'boolean'])
            .orWhere('setting_key', 'like', 'analytics_%')
            .orWhere('setting_key', 'like', 'event_require_%')
            .orWhereIn('setting_key', [
              'seo_meta_noindex', 'seo_meta_nofollow', 'seo_meta_noai',
              'event_default_require_password',
              'event_default_feedback_enabled',
              // Per-type feedback defaults (#1044) — the create form seeds
              // its feedback panel from these, the same way it seeds the
              // master toggle above.
              'event_default_allow_ratings',
              'event_default_allow_likes',
              'event_default_allow_favorites',
              'event_default_allow_comments',
              'event_default_allow_reactions',
              'event_default_allow_color_labels',
              'event_default_allow_decisions',
              'event_default_allow_favorite_lists',
              'event_default_keybind_mode',
              'event_default_notify_marks_changed',
              'event_default_notify_marks_delay_seconds',
              // Download limit default (issue 1560) — pre-fills the create form.
              'event_default_download_limit',
              // Uploader names (#1561), for the create form.
              'event_default_guest_name_mode',
              'event_default_show_credits_to_guests',
              // Folder structure default (issue 1786), for the create form.
              'event_default_folder_structure',
              // Photo order for new galleries, for the create form.
              'event_default_photo_sort',
              'gallery_show_filter_bar',
              // Maximum lightbox zoom (issue 2281).
              'gallery_lightbox_max_zoom_percent',
              'event_phone_field_enabled',
              // #613 — guest upload UI needs to know the per-batch file
              // count limit so it can render a real number in the
              // "fileRequirements" hint (`{{limit}}` was showing literal)
              // and short-circuit before posting too many files. The
              // backend route also enforces it via getMaxFilesPerUpload,
              // but a client-side guard saves a 4MB+ round-trip when the
              // limit is small.
              'general_max_files_per_upload',
              // Same rationale for the per-file size limit — the gallery upload
              // component renders it in the requirements hint and guards
              // client-side before posting an oversized file. Backend enforces
              // via getMaxFileSizeBytes regardless.
              'general_max_file_size_mb',
              // And the video one, which guest uploads honour since issue 2315.
              'general_max_video_size_mb',
              // #798 — the admin login page needs to know whether to show
              // the "Sign in with SSO" button (and its label). Only these
              // two oidc_* keys are public; issuer/client stay admin-only.
              'oidc_enabled',
              'oidc_button_label',
              // Event codes (issue 2495), by key like the backend resolver:
              // a generic settings writer may have stored them under
              // another setting_type.
              'general_event_codes_enabled',
              'general_root_event_code_page'
            ]);
        })
        .select('setting_key', 'setting_value');
    });
    
    // Convert to object format
    const settingsObject = {};
    settings.forEach(setting => {
      // Handle null/undefined values
      if (setting.setting_value === null || setting.setting_value === undefined) {
        settingsObject[setting.setting_key] = null;
        return;
      }
      // If value is already a primitive (boolean, number), use it directly
      if (typeof setting.setting_value === 'boolean' || typeof setting.setting_value === 'number') {
        settingsObject[setting.setting_key] = setting.setting_value;
        return;
      }
      // Try to parse string values as JSON
      try {
        settingsObject[setting.setting_key] = JSON.parse(setting.setting_value);
      } catch (e) {
        // If parsing fails, use the raw value
        settingsObject[setting.setting_key] = setting.setting_value;
      }
    });

    // Return only safe public settings
    const checkout = await configuration();
    const publicSettings = {
      branding_company_name: settingsObject.branding_company_name || '',
      branding_company_tagline: settingsObject.branding_company_tagline || '',
      branding_support_email: settingsObject.branding_support_email || '',
      branding_footer_text: settingsObject.branding_footer_text || '',
      branding_watermark_enabled: settingsObject.branding_watermark_enabled || false,
      branding_watermark_logo_url: settingsObject.branding_watermark_logo_url || '',
      branding_watermark_position: settingsObject.branding_watermark_position || 'bottom-right',
      branding_watermark_opacity: settingsObject.branding_watermark_opacity || 50,
      branding_watermark_size: settingsObject.branding_watermark_size || 15,
      branding_favicon_url: settingsObject.branding_favicon_url || '',
      branding_logo_url: settingsObject.branding_logo_url || '',
      branding_logo_url_dark: settingsObject.branding_logo_url_dark || '',
      branding_logo_size: settingsObject.branding_logo_size || 'medium',
      branding_logo_max_height: settingsObject.branding_logo_max_height || 48,
      branding_logo_position: settingsObject.branding_logo_position || 'left',
      branding_logo_display_header: settingsObject.branding_logo_display_header !== false,
      branding_logo_display_hero: settingsObject.branding_logo_display_hero !== false,
      branding_logo_display_mode: settingsObject.branding_logo_display_mode || 'logo_and_text',
      branding_hide_powered_by: settingsObject.branding_hide_powered_by === true,
      // Footer overhaul (#441 + #440). Empty strings hide each social
      // icon individually; promo_markdown empty hides the slot for
      // events in 'inherit' mode.
      // Studio website the gallery's logo and name link to; empty = no link.
      // Only an http(s) address goes out: it becomes a link on every gallery.
      branding_website_url: publicWebsiteUrl(settingsObject.branding_website_url),
      branding_facebook_url: settingsObject.branding_facebook_url || '',
      branding_instagram_url: settingsObject.branding_instagram_url || '',
      branding_whatsapp_url: settingsObject.branding_whatsapp_url || '',
      branding_twitter_url: settingsObject.branding_twitter_url || '',
      branding_youtube_url: settingsObject.branding_youtube_url || '',
      branding_promo_markdown: settingsObject.branding_promo_markdown || '',
      // Info banner (#932). Rendered ABOVE the photo grid, unlike the promo
      // banner by the footer — an onboarding hint is useless below a gallery
      // the guest has to scroll past. Empty = off everywhere.
      branding_info_markdown: settingsObject.branding_info_markdown || '',
      branding_promo_position: settingsObject.branding_promo_position === 'below_footer'
        ? 'below_footer'
        : 'above_footer',
      // Promo content alignment (#482). Defaults to center so the
      // banner aligns with the gallery footer; admin can flip to
      // left or right via Settings → Branding.
      branding_promo_alignment: ['left', 'center', 'right'].includes(settingsObject.branding_promo_alignment)
        ? settingsObject.branding_promo_alignment
        : 'center',
      // Force a specific color mode site-wide. When set, the user toggle
      // is hidden and the value overrides per-theme/system preference.
      // Allowed values: 'dark' | 'light' | null (null = no force).
      branding_force_color_mode: settingsObject.branding_force_color_mode === 'dark'
        ? 'dark'
        : settingsObject.branding_force_color_mode === 'light'
          ? 'light'
          : null,
      // Status colours (Branding › Colours). Only the hues the studio picked;
      // the frontend falls back to tokens.css for the rest.
      branding_status_colors: normalizeStatusColors(settingsObject.branding_status_colors),
      // Login-page-only branding (#354 follow-up). Applies exclusively
      // to /admin/login and /customer/login — the rest of the app keeps
      // using branding_logo_size / branding_logo_max_height. Default
      // true / 'medium' preserves the visual state shipped before the
      // toggles existed.
      branding_login_logo_frame_enabled: settingsObject.branding_login_logo_frame_enabled !== false,
      branding_login_logo_size: ['small', 'medium', 'large', 'xlarge'].includes(settingsObject.branding_login_logo_size)
        ? settingsObject.branding_login_logo_size
        : 'medium',
      theme_config: settingsObject.theme_config || null,
      default_language: settingsObject.general_default_language || 'en',
      enable_analytics: settingsObject.general_enable_analytics !== false,
      general_date_format: settingsObject.general_date_format || 'PPP',
      // '12h' / '24h' — controls how times are rendered in admin +
      // customer views via the useLocalizedDate hook. The underlying
      // storage is always HH:mm (24h); only the displayed form toggles.
      // Default '24h' to match the operator's CH/DE locale.
      general_time_format: settingsObject.general_time_format === '12h' ? '12h' : '24h',
      // The instance time zone a date-only gallery expiry ends its day in
      // (utils/galleryExpiry): every view shows an expiry as its day there.
      expiry_time_zone: await require('../utils/galleryExpiry').getInstanceTimeZone(),
      // CRM overview tile visibility (admin-only — these are surfaced
      // via the public-settings endpoint because the dashboard reads
      // them on mount and the value never depends on auth state. All
      // four default ON; only explicit false hides the tile.
      crm_overview_show_revenue: settingsObject.crm_overview_show_revenue !== false,
      crm_overview_show_outstanding: settingsObject.crm_overview_show_outstanding !== false,
      crm_overview_show_quotes: settingsObject.crm_overview_show_quotes !== false,
      crm_overview_show_invoices: settingsObject.crm_overview_show_invoices !== false,
      // OIDC SSO (#798): the admin login page renders the "Sign in with
      // SSO" button from these. Issuer/client/secret are never public.
      oidc_enabled: settingsObject.oidc_enabled === true,
      oidc_button_label: settingsObject.oidc_button_label || '',
      // EFFECTIVE flag (phase 2): true only while the backend would actually
      // refuse a password login (SSO enabled + configured + policy on, no
      // break-glass env) — the login page hides the password form from this,
      // so it must never claim "disabled" when the API would still allow it.
      // Cached (10s TTL): this endpoint is unauthenticated and hit by every
      // new client; the login route itself always checks uncached.
      oidc_local_login_disabled: await require('../services/oidcService').isLocalLoginDisabledCached().catch(() => false),
      // Passkey login (issue 1733): the origin passkeys are bound to, or null
      // when the login page should not offer one (no valid relying party for
      // this install, SSO-only mode, or nobody has registered a passkey). The
      // page compares it with its own origin before showing the button.
      passkey_origin: await (async () => {
        const passkeyService = require('../services/passkeyService');
        const rp = await passkeyService.getRelyingParty();
        if (!rp.available || !(await passkeyService.anyRegistered())) return null;
        if (await require('../services/oidcService').isLocalLoginDisabledCached()) return null;
        return rp.origin;
      })().catch(() => null),
      // The public address (issue 2630): links an admin copies for guests are
      // built on it, so an admin panel opened on an internal domain still
      // hands out the public one. Same resolver as emails; null when nothing
      // usable is configured (the frontend then uses its own origin). It is
      // in every share link and email already, so it is no secret.
      public_site_url: await (async () => {
        const { getFrontendBaseUrl, isLoopbackBase } = require('../utils/frontendUrl');
        const base = await getFrontendBaseUrl();
        return base && !isLoopbackBase(base) ? base : null;
      })().catch(() => null),
      enable_recaptcha: settingsObject.security_enable_recaptcha === true || settingsObject.security_enable_recaptcha === 'true',
      recaptcha_site_key: settingsObject.security_recaptcha_site_key || null,
      maintenance_mode: settingsObject.general_maintenance_mode === true || settingsObject.general_maintenance_mode === 'true',
      // Legacy Umami flag. Part of the public response, so it stays; the
      // bundled client reads the resolved `analytics_tracker_provider` below
      // instead. The collector URLs and site IDs stay server-side; the client
      // only needs to know which provider is on.
      umami_enabled: settingsObject.analytics_umami_enabled === true || settingsObject.analytics_umami_enabled === 'true',
      // The share URL is the bearer link to the whole Umami dashboard, not
      // tracker bootstrap; the admin analytics page reads it from
      // /admin/settings, so it never leaves the authenticated API.
      // Only supported, data-only collectors are public. Legacy custom mode
      // stays disabled, even if its old enable flag is still true.
      analytics_tracker_provider: (() => {
        const explicit = settingsObject.analytics_tracker_provider;
        if (typeof explicit === 'string' && ['none', 'umami', 'rybbit'].includes(explicit)) {
          return explicit;
        }
        if (explicit) return 'none';
        // Back-compat with installs that haven't picked yet.
        return (settingsObject.analytics_umami_enabled === true || settingsObject.analytics_umami_enabled === 'true')
          ? 'umami'
          : 'none';
      })(),
      // Whether the client drops events for a browser that sends Do Not Track
      // (issue 1921). On unless switched off; Global Privacy Control is
      // always honoured and has no switch.
      analytics_honor_do_not_track: settingsObject.analytics_honor_do_not_track !== false
        && settingsObject.analytics_honor_do_not_track !== 'false',
      // Never distribute administrator-supplied executable HTML, including
      // legacy rows written through another generic settings endpoint.
      analytics_custom_head_html: '',
      // Event field requirements
      event_require_customer_name: settingsObject.event_require_customer_name !== false,
      event_require_customer_email: settingsObject.event_require_customer_email !== false,
      event_require_admin_email: settingsObject.event_require_admin_email !== false,
      event_require_event_date: settingsObject.event_require_event_date !== false,
      event_require_expiration: settingsObject.event_require_expiration !== false,
      // Default value for "Require password" toggle in event creation form
      event_default_require_password: settingsObject.event_default_require_password !== false,
      // Default value for the "Guest Feedback enabled" toggle (#520).
      // Defaults to false (matches the prior hard-coded form default), so
      // existing installs see no behaviour change until an admin flips it.
      event_default_feedback_enabled: settingsObject.event_default_feedback_enabled === true,
      // Uploader names (#1561). Off by default; the backend applies the same
      // fallbacks when a create request omits them.
      event_default_guest_name_mode: ['off', 'optional', 'required'].includes(settingsObject.event_default_guest_name_mode)
        ? settingsObject.event_default_guest_name_mode
        : 'off',
      event_default_show_credits_to_guests: settingsObject.event_default_show_credits_to_guests === true,
      // Folder structure (issue 1786): on unless turned off, as on create.
      event_default_folder_structure: settingsObject.event_default_folder_structure !== false,
      // Per-type feedback defaults (#1044). The fallbacks mirror
      // FEEDBACK_TOGGLES in services/feedbackDefaults.js — the backend is
      // still the authority; these only pre-fill the create form.
      event_default_allow_ratings: settingsObject.event_default_allow_ratings !== false,
      event_default_allow_likes: settingsObject.event_default_allow_likes !== false,
      event_default_allow_favorites: settingsObject.event_default_allow_favorites !== false,
      event_default_allow_comments: settingsObject.event_default_allow_comments !== false,
      event_default_allow_reactions: settingsObject.event_default_allow_reactions !== false,
      event_default_allow_color_labels: settingsObject.event_default_allow_color_labels === true,
      event_default_allow_decisions: settingsObject.event_default_allow_decisions === true,
      event_default_allow_favorite_lists: settingsObject.event_default_allow_favorite_lists === true,
      event_default_keybind_mode: settingsObject.event_default_keybind_mode === 'lightroom' ? 'lightroom' : 'colors',
      event_default_notify_marks_changed: settingsObject.event_default_notify_marks_changed === true,
      event_default_notify_marks_delay_seconds: parseMarksDelaySetting(settingsObject.event_default_notify_marks_delay_seconds)
        ?? DEFAULT_NOTIFY_MARKS_DELAY_SECONDS,
      // Download limit default (issue 1560). null = unlimited; the backend
      // applies the same value when a create request omits the field.
      event_default_download_limit: normaliseDownloadLimit(settingsObject.event_default_download_limit),
      // Photo order for new galleries; the backend applies the same value
      // when a create request omits the field.
      event_default_photo_sort: require('../services/eventSettings').newGalleryPhotoSort(settingsObject.event_default_photo_sort),
      // Phone-number field on events is opt-in (#322).
      event_phone_field_enabled: settingsObject.event_phone_field_enabled === true,
      // Whether to show the search/sort filter bar in public galleries (default: true)
      gallery_show_filter_bar: settingsObject.gallery_show_filter_bar !== false,
      // Maximum lightbox zoom in percent of the original's pixels (issue
      // 2281). 100 unless a valid value is stored: today's ceiling.
      gallery_lightbox_max_zoom_percent: parseLightboxMaxZoomPercent(settingsObject.gallery_lightbox_max_zoom_percent)
        ?? DEFAULT_LIGHTBOX_ZOOM_PERCENT,
      // Upload settings (safe to expose - needed for client-side validation)
      allowed_file_types: settingsObject.general_allowed_file_types || 'jpg,jpeg,png,webp',
      // #613 — per-batch file count limit. The guest UserPhotoUpload modal
      // reads this both to render the "{{limit}} files per upload" hint
      // (showed `{{limit}}` literal before this) and to refuse a batch
      // before posting it. Backend route enforces the same value via
      // getMaxFilesPerUpload(), so the client-side check is purely a UX
      // optimisation. Default mirrors uploadSettings.js
      // DEFAULT_MAX_FILES_PER_UPLOAD so the UI shows a sensible number
      // even on installs that have never explicitly set the value.
      general_max_files_per_upload: Number.isFinite(Number(settingsObject.general_max_files_per_upload))
        ? Number(settingsObject.general_max_files_per_upload)
        : 500,
      // Per-file size limit (MB). Default mirrors uploadSettings.js
      // DEFAULT_MAX_FILE_SIZE_MB so the gallery UI shows a sensible number on
      // installs that never set it explicitly.
      general_max_file_size_mb: Number.isFinite(Number(settingsObject.general_max_file_size_mb))
        ? Number(settingsObject.general_max_file_size_mb)
        : 50,
      // Per-file video limit (MB), issue 2315. Default mirrors uploadSettings.js
      // DEFAULT_MAX_VIDEO_SIZE_MB.
      general_max_video_size_mb: Number.isFinite(Number(settingsObject.general_max_video_size_mb))
        ? Number(settingsObject.general_max_video_size_mb)
        : 500,
      // SEO meta tag flags (safe to expose - these are intended for crawlers)
      seo_meta_noindex: settingsObject.seo_meta_noindex === true,
      seo_meta_nofollow: settingsObject.seo_meta_nofollow === true,
      seo_meta_noai: settingsObject.seo_meta_noai === true,
      // Event codes (issue 2495): opt-in; the root leads to /code only while
      // they are on.
      general_event_codes_enabled: settingsObject.general_event_codes_enabled === true,
      general_root_event_code_page: settingsObject.general_event_codes_enabled === true
        && settingsObject.general_root_event_code_page === true,
      // Public integration capabilities only; secret credentials stay server-side.
      photo_sales_checkout_configured: checkout.available.length > 0,
      photo_sales_providers: checkout.available,
      photo_sales_preferred_provider: checkout.preferred,
      snipcart_api_key: checkout.snipcart_public_key,
    };

    res.json(publicSettings);
  } catch (error) {
    logger.error('Public settings fetch error:', error);
    res.status(500).json({ error: 'Failed to fetch settings' });
  }
});

module.exports = router;
