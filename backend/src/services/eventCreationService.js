const { db, logActivity } = require('../database/db');
const bcrypt = require('bcrypt');
const crypto = require('crypto');
const fs = require('fs').promises;
const path = require('path');
const logger = require('../utils/logger');
const applicationWork = require('./activeApplicationWork');
const { AppError } = require('../utils/errors');
const { formatBoolean } = require('../utils/dbCompat');
const { getInstanceTimeZone, endOfDayInZone, addDaysToDate, dateInZone, parseExpiryInput } = require('../utils/galleryExpiry');
const { slugify } = require('../utils/slug');
const { findSlugHolder } = require('./slugRedirects');
const { validatePasswordInContext, getBcryptRounds } = require('../utils/passwordValidation');
const { newShareLink } = require('./shareLinkService');
const { ensureAccessCode } = require('./eventAccessCode');
const { parseBooleanInput } = require('../utils/parsers');
const { normaliseEventTimeTriple } = require('./eventService');
const { getAppSetting } = require('../utils/appSettings');
const { galleryPasswordColumns, dropCopiesIfStorageOff } = require('../utils/galleryPasswordVault');
const { clampIntOrUndefined } = require('../utils/numericHelpers');
const { getFrontendBaseUrl } = require('../utils/frontendUrl');
const {
  notifyGalleryRecipients, resolveGalleryRecipients, reachableAccountsByIds,
  galleryLinkFor, galleryCreatedEmailData,
} = require('./galleryNotificationService');
const { resolveEventFeedbackDefaults, applyFeedbackDefaults } = require('./feedbackDefaults');
const { getStoragePath, getEventFieldRequirements, readBooleanSetting,
  getImageSecurityDefaults, resolveImageSecurityColumns, getCustomerNameFromPayload,
  getCustomerEmailFromPayload, getCustomerPhoneFromPayload, isPhoneFieldEnabled,
  SLIDESHOW_TRANSITIONS, SLIDESHOW_COLORFILTERS, BANNER_MODES, newGalleryPhotoSort } = require('./eventSettings');
const { validateCreationInput } = require('./eventCreationValidation');
const { normaliseDownloadLimit } = require('./downloadQuota');
const { guestNameModeOf } = require('./photoCredit');
const externalAccess = require('./externalMediaAccess');
const { importExternalFolder } = require('./externalImportService');
const { userHasAllPermissions } = require('../middleware/permissions');
const { toInternalDeadline } = require('../utils/internalDeadline');
function creationError(body) {
  const error = new AppError(body.error || 'Invalid event', 400, 'EVENT_INVALID');
  error.responseBody = body;
  return error;
}

/**
 * A flag a new gallery takes from the request body, else from its boolean
 * app setting (Settings > Event defaults), else `defaultValue`. The setting
 * is only read when the body leaves the flag out.
 */
async function bodyOrSettingBoolean(value, settingKey, defaultValue) {
  let fallback = defaultValue;
  if (value === undefined) {
    const setting = await readBooleanSetting(settingKey);
    if (setting !== undefined) fallback = setting;
  }
  return parseBooleanInput(value, fallback);
}

/**
 * A free slug for a new gallery: `<type>-<name>-<date or random>`, with a
 * counter appended while it is taken. Uses the shared slugify so accented
 * names (Família, Decoração, etc.) are transliterated instead of dropped
 * (#525). A renamed gallery's old slug counts as taken: its links still lead
 * to it.
 */
async function mintEventSlug(eventType, eventName, eventDate) {
  const processedEventName = slugify(eventName);
  // Use event_date in slug if provided, otherwise use random suffix
  const slugSuffix = eventDate || crypto.randomBytes(3).toString('hex');
  const baseSlug = `${eventType}-${processedEventName}-${slugSuffix}`;
  let slug = baseSlug;
  let counter = 1;
  while (await findSlugHolder(slug)) {
    slug = `${baseSlug}-${counter}`;
    counter++;
  }
  return slug;
}

/** The storage folders every new gallery starts with. */
async function createEventFolders(slug) {
  const eventPath = path.join(getStoragePath(), 'events/active', slug);
  await fs.mkdir(path.join(eventPath, 'collages'), { recursive: true });
  await fs.mkdir(path.join(eventPath, 'individual'), { recursive: true });
}

/** Shared creation operation. v1 publishes immediately unless it sends
 * is_draft: true, and accepts an optional absolute expiry; admin/legacy use
 * configured field requirements.
 */
async function createEvent(data, { actor, source = 'admin', frontendUrl } = {}) {
  const input = await validateCreationInput(data);
  require('./galleryPinEntryService').validateEnrollment({
    enabled: parseBooleanInput(input.client_pin_entry_enabled, false),
    clientAccessEnabled: parseBooleanInput(input.client_access_enabled, false), password: input.client_password,
  });
  // v1 publishes unless the caller sends is_draft: true; admin defaults to draft.
  if (source === 'v1') input.is_draft = parseBooleanInput(input.is_draft, false);
  if (!actor || !Number.isInteger(actor.id)) throw new AppError('Event owner required', 400, 'EVENT_OWNER_REQUIRED');
  // Get field requirements from settings
  const fieldRequirements = source === 'v1'
    ? { require_expiration: false } : await getEventFieldRequirements();

  const {
    event_type,
    event_name,
    event_date,
    // Migration 137 — calendar time fields. is_full_day defaults to
    // true at the service layer when undefined (legacy form payloads).
    event_time_start,
    event_time_end,
    is_full_day,
    admin_email,
    password,
    welcome_message = '',
    color_theme = null,
    expiration_days = 30,
    allow_user_uploads = false,
    upload_category_id = null,
    // Uploader names (#1561). undefined = take the Event Defaults value.
    guest_name_mode: guestNameModeInput,
    show_credits_to_guests: showCreditsInput,
    // First-visit walkthrough (issue 2551). undefined = take the Event Defaults value.
    walkthrough_enabled: walkthroughInput,
    // Share button in the gallery header. undefined = take the Event Defaults value.
    allow_sharing: allowSharingInput,
    allow_licence_requests = false,
    allow_downloads = true,
    disable_right_click = false,
    enable_devtools_protection: enableDevtoolsProtectionInput,
    is_priced = false,
    free_photo_count = 0,
    photo_price = null,
    purchase_access_days = 30,
    watermark_downloads = false,
    watermark_text = null,
    require_password: requirePasswordInput,
    // Feedback settings. The allow_* sub-toggles deliberately have NO
    // destructuring defaults: `undefined` means "the caller didn't say",
    // which inherits the global Settings > Events default (#1044). The
    // admin create form posts explicit values (it seeds its own panel
    // from the same globals), so inheritance here is what covers the v1
    // API and any other caller that omits them.
    feedback_enabled: feedbackEnabledInput,
    allow_ratings: allowRatingsInput,
    allow_likes: allowLikesInput,
    allow_comments: allowCommentsInput,
    allow_favorites: allowFavoritesInput,
    allow_reactions: allowReactionsInput,
    allow_color_labels: allowColorLabelsInput,
    allow_decisions: allowDecisionsInput,
    allow_favorite_lists: allowFavoriteListsInput,
    keybind_mode: keybindModeInput,
    notify_marks_changed: notifyMarksChangedInput,
    notify_marks_delay_seconds: notifyMarksDelayInput,
    // "Finish selection" (issue 1733): off unless the form switches it on.
    allow_selection_submit = false,
    // Drawing on a comment (issue 1733): no global default, off unless sent.
    allow_annotations = false,
    require_name_email = false,
    moderate_comments = true,
    show_feedback_to_guests = true,
    // The create form has always shown the identity-mode chooser and this
    // route has never read it, so a gallery created as 'guest' quietly came
    // out 'simple' and the photographer had to set it again on the event.
    // Surfaced by adding a third mode (#1197); the fix is the same for all
    // three. Unknown values fall back rather than reaching the column,
    // which on Postgres is guarded by a CHECK constraint.
    identity_mode: identityModeInput,
    // CSS Template
    css_template_id = null,
    // Hero logo settings
    hero_logo_visible = true,
    // Header style settings
    header_style = 'standard',
    hero_divider_style = 'wave',
    // Hero image anchor position (#162)
    hero_image_anchor = 'center',
    // Photo cap
    photo_cap = null,
    // Download limit (issue 1560). undefined = take the Event Defaults value.
    download_limit: downloadLimitInput,
    // Client access settings (#172)
    client_access_enabled = false,
    client_pin_entry_enabled = false,
    client_password = null,
    // Draft mode
    is_draft = source !== 'v1',
    // Default photo sort; Settings > Events presets it when omitted.
    default_photo_sort,
    // Banner overrides (#440 / #932) — see the insert below.
    promo_mode = 'inherit',
    promo_markdown = null,
    info_mode = 'inherit',
    info_markdown = null,
    // Photo source: upload, or reference an external folder. With
    // import_now the folder's first import starts right after the insert,
    // so a gallery is ready from the create form alone.
    source_mode = 'managed',
    external_path = null,
    external_watch = false,
    import_now = false,
  } = input;

  // Custom styling (services/galleryTheme). Callers that do not send the
  // switch (the v1 API, older clients) keep the old meaning: a theme or CSS
  // template sent with the gallery is the gallery's own.
  const customThemeEnabled = input.custom_theme_enabled !== undefined && input.custom_theme_enabled !== null
    ? parseBooleanInput(input.custom_theme_enabled, false)
    : Boolean(color_theme) || (css_template_id !== undefined && css_template_id !== null);

  const photoSource = await resolveCreationSource({
    source_mode, external_path, external_watch, import_now, actor,
  });

  // Folder structure (issue 1786): mirror the subfolders of uploads and
  // external imports. New galleries follow Settings → Event defaults (on
  // unless turned off); an explicit body value wins. Existing galleries were
  // pinned off by migration 265.
  const folderStructure = await bodyOrSettingBoolean(input.folder_structure, 'event_default_folder_structure', true);

  const customerName = getCustomerNameFromPayload(input);
  const customerEmail = getCustomerEmailFromPayload(input);
  // Phone field is opt-in via the global setting (#322). If disabled,
  // ignore whatever the client posted — defence in depth against form
  // bypass.
  const phoneEnabled = await isPhoneFieldEnabled();
  const customerPhone = phoneEnabled ? getCustomerPhoneFromPayload(input) : null;

  // Customer accounts to assign (#354) — only while the customer portal is
  // on; the frontend hides the picker otherwise, but a stale tab could still
  // POST customer_account_ids, and those are ignored rather than 403ing the
  // whole create.
  const customerAccountsService = require('./customerAccountsService');
  const customerAccountIds = Array.isArray(input.customer_account_ids)
    && await customerAccountsService.isCustomerPortalEnabled()
    ? input.customer_account_ids.map(Number).filter((n) => Number.isFinite(n) && n > 0)
    : null;
  // Announcing a gallery to customer accounts — and letting them stand in for
  // the customer email — is customers.events, the permission that governs
  // assigning them; and only to accounts the portal email can reach (active,
  // able to sign in), the same rule notifyGalleryRecipients applies.
  const announcesToAccounts = Boolean(customerAccountIds && customerAccountIds.length > 0
    && await userHasAllPermissions(actor.id, ['customers.events']));
  const reachableAccounts = announcesToAccounts ? await reachableAccountsByIds(customerAccountIds) : [];
  // Announced only through the customer portal: nobody receives the standard
  // gallery email, and the portal opens the gallery without its password.
  const portalOnly = !customerEmail && reachableAccounts.length > 0;

  // Team members (issue 743), checked before anything is written. The
  // creator owns the gallery, so leaving them in the list changes nothing.
  const eventAdminAssignments = require('./eventAdminAssignmentsService');
  const assignedAdminIds = Array.isArray(input.assigned_admin_ids)
    ? await eventAdminAssignments.resolveAssignableIds(input.assigned_admin_ids, actor.id)
    : [];

  // Conditional validation based on settings
  const validationErrors = [];
  if (fieldRequirements.require_customer_name && !customerName) {
    validationErrors.push({ path: 'customer_name', msg: 'Customer name is required' });
  }
  // A reachable assigned account is a recipient too, so it satisfies the
  // requirement.
  if (fieldRequirements.require_customer_email && !customerEmail && reachableAccounts.length === 0) {
    validationErrors.push({ path: 'customer_email', msg: 'Customer email is required' });
  }
  if (fieldRequirements.require_admin_email && !admin_email) {
    validationErrors.push({ path: 'admin_email', msg: 'Admin email is required' });
  }
  if (fieldRequirements.require_event_date && !event_date) {
    validationErrors.push({ path: 'event_date', msg: 'Event date is required' });
  }

  if (validationErrors.length > 0) {
    throw creationError({ errors: validationErrors });
  }

  // Default require_password from global "event_default_require_password"
  // setting when the body omits it (#317 — admins want to flip the default).
  const requirePassword = await bodyOrSettingBoolean(requirePasswordInput, 'event_default_require_password', true);

  // Default feedback_enabled from global "event_default_feedback_enabled"
  // setting when the body omits it (#520 — same pattern as require_password
  // above, lets admins make Guest Feedback ON the out-of-box default for
  // new events instead of toggling it on every time).
  const feedback_enabled = await bodyOrSettingBoolean(feedbackEnabledInput, 'event_default_feedback_enabled', false);

  // Default download limit from Settings > Event Defaults when the body omits
  // it (issue 1560). An explicit null still means unlimited.
  const download_limit = downloadLimitInput === undefined
    ? normaliseDownloadLimit(await getAppSetting('event_default_download_limit', null))
    : normaliseDownloadLimit(downloadLimitInput);

  // Uploader-name defaults from Settings > Event Defaults (#1561); an
  // explicitly-sent body value still wins.
  const guest_name_mode = guestNameModeOf({
    guest_name_mode: guestNameModeInput === undefined
      ? await getAppSetting('event_default_guest_name_mode', 'off')
      : guestNameModeInput,
  });
  const show_credits_to_guests = await bodyOrSettingBoolean(showCreditsInput, 'event_default_show_credits_to_guests', false);

  // Photo order for new galleries from Settings > Events; an explicitly-sent
  // body value still wins.
  const photoSort = default_photo_sort
    || newGalleryPhotoSort(await getAppSetting('event_default_photo_sort', null));

  // First-visit walkthrough (issue 2551): Settings > Events default when the
  // body omits it, off when that is unset too.
  const walkthrough_enabled = await bodyOrSettingBoolean(walkthroughInput, 'event_default_walkthrough_enabled', false);

  // Share button in the gallery header: Settings > Events default when the
  // body omits it, off when that is unset too.
  const allow_sharing = await bodyOrSettingBoolean(allowSharingInput, 'event_default_allow_sharing', false);

  // Sub-toggle defaults from the global Settings > Events values (#1044).
  // One batched read; an explicitly-sent body value still wins.
  const feedbackDefaults = applyFeedbackDefaults({
    allow_ratings: allowRatingsInput,
    allow_likes: allowLikesInput,
    allow_comments: allowCommentsInput,
    allow_favorites: allowFavoritesInput,
    allow_reactions: allowReactionsInput,
    allow_color_labels: allowColorLabelsInput,
    allow_decisions: allowDecisionsInput,
    allow_favorite_lists: allowFavoriteListsInput,
    keybind_mode: keybindModeInput,
    notify_marks_changed: notifyMarksChangedInput,
    notify_marks_delay_seconds: notifyMarksDelayInput,
  }, await resolveEventFeedbackDefaults());

  let passwordValidation = null;

  // A portal-only gallery still keeps its share link locked, with a strong
  // password nobody is shown or mailed (migration 264). Adding a customer
  // email later asks the admin for a real one.
  const passwordGenerated = requirePassword && portalOnly
    && (typeof password !== 'string' || password.length === 0);

  if (requirePassword && !passwordGenerated) {
    // The v1 route validator marks password optional; the admin route's
    // custom() guard is not shared, so enforce presence here for every path.
    if (typeof password !== 'string' || password.length === 0) {
      throw creationError({ error: 'Password is required when require_password is true' });
    }
    passwordValidation = await validatePasswordInContext(password, 'gallery', {
      eventName: event_name
    });

    if (!passwordValidation.valid) {
      throw creationError({ 
        error: 'Password does not meet security requirements',
        details: passwordValidation.errors,
        score: passwordValidation.score,
        feedback: passwordValidation.feedback
      });
    }
  }
    
  const slug = await mintEventSlug(event_type, event_name, event_date);

  // Generate share link respecting configured format
  const { shareToken, shareUrl, shareLinkToStore } = await newShareLink({ slug });
    
  // Hash password with configurable rounds (random placeholder when not required)
  const password_hash = requirePassword && !passwordGenerated
    ? await bcrypt.hash(password, getBcryptRounds())
    : await bcrypt.hash(crypto.randomBytes(32).toString('hex'), getBcryptRounds());
    
  // Calculate expiration date (days after event date)
  // If expiration is not required, expires_at will be null (never expires)
  // If event_date is not provided, use current date as base for expiration
  // A text value goes through the same parser as the update path: a
  // zone-less date-time is UTC there (what SQLite's julianday() reads the
  // stored row as), where `new Date()` would read it in the server's zone
  // and POST and PUT would store different instants for the same input.
  // A bare date, and the day count below, end at the end of that day in
  // the instance time zone.
  let expires_at = null;
  const expiryTimeZone = (input.expires_at || fieldRequirements.require_expiration)
    ? await getInstanceTimeZone() : null;
  if (input.expires_at) {
    expires_at = typeof input.expires_at === 'string'
      ? parseExpiryInput(input.expires_at, expiryTimeZone)
      : new Date(input.expires_at);
    if (!expires_at || Number.isNaN(expires_at.getTime())) {
      throw new AppError('expires_at must be an ISO 8601 date-time such as 2026-10-06T12:00:00Z', 400);
    }
  }
  if (!expires_at && fieldRequirements.require_expiration) {
    const baseDate = event_date || dateInZone(new Date(), expiryTimeZone);
    if (baseDate.match(/^\d{4}-\d{2}-\d{2}$/)) {
      expires_at = endOfDayInZone(addDaysToDate(baseDate, parseInt(expiration_days, 10)), expiryTimeZone);
    } else {
      expires_at = new Date(baseDate);
      expires_at.setDate(expires_at.getDate() + parseInt(expiration_days, 10));
    }
  }
    
  await createEventFolders(slug);
    
  // Sync header_style / hero_divider_style from color_theme JSON when not
  // explicitly provided in the request body (#158).
  let effectiveHeaderStyle = header_style;
  let effectiveDividerStyle = hero_divider_style;
  if (color_theme && (!input.header_style || !input.hero_divider_style)) {
    try {
      if (typeof color_theme === 'string' && color_theme.startsWith('{')) {
        const parsed = JSON.parse(color_theme);
        if (!input.header_style && parsed.headerStyle) {
          effectiveHeaderStyle = parsed.headerStyle;
        }
        if (!input.hero_divider_style && parsed.heroDividerStyle) {
          effectiveDividerStyle = parsed.heroDividerStyle;
        }
      }
    } catch (_) {
      // color_theme is not JSON – nothing to extract
    }
  }

  // hero_logo_visible: store NULL ("inherit") unless the admin explicitly
  // set it, so the global branding_logo_display_hero toggle keeps
  // controlling this gallery afterwards (#756). Only an explicit per-event
  // choice overrides the global. `!= null` treats an explicit null the same
  // as omitted (both → inherit); otherwise formatBoolean(null) would coerce
  // to 0/false on SQLite instead of NULL (the PUT handler already does this).
  const effectiveHeroLogoVisible = input.hero_logo_visible != null
    ? formatBoolean(hero_logo_visible)
    : null;
  // NULL = inherit the global branding_logo_size (#756), resolved at read
  // time. Only an explicit per-event size overrides it.
  const effectiveHeroLogoSize = input.hero_logo_size || null;
  const effectiveHeroLogoPosition = input.hero_logo_position || 'top';

  // Inherit "Detect dev tools" from the global Image Security setting unless
  // the request explicitly overrides it (#317 — admin disabled it globally
  // but new events still got it ON because the column default is true).
  const devtoolsProtectionDefault = await readBooleanSetting('enable_devtools_protection');
  // #1296 — the other four Image-security settings, which were written,
  // rendered as controls, and read by nothing. Same inheritance rule as
  // the devtools setting below. Creation-time only; see
  // getImageSecurityDefaults for why existing events are left alone.
  const imageSecurityColumns = resolveImageSecurityColumns(
    input,
    await getImageSecurityDefaults(),
  );
  const effectiveEnableDevtoolsProtection =
      enableDevtoolsProtectionInput !== undefined
        ? enableDevtoolsProtectionInput
        : devtoolsProtectionDefault !== undefined
          ? devtoolsProtectionDefault
          : true;

  // Migration 137 — normalise calendar time triple. Throws AppError
  // 400 when is_full_day=false but times are malformed/inverted.
  const calendarTriple = normaliseEventTimeTriple({
    event_time_start, event_time_end, is_full_day,
  });

  // Insert into database
  // Seed the new event's Live Slideshow display style from the PICPEAK-WIDE
  // preset (app_settings, Settings → Slideshow). New events inherit it and the
  // admin can still override per event. Watermark is left NULL = inherit the
  // global watermark; the share token is minted on demand, not seeded.
  let slideshowSeed = {};
  try {
    // parseInt-first: the previous `Number.isFinite(+v)` pre-check let
    // NaN through for null/''/true (+null is 0, parseInt(null) is NaN),
    // producing show_interval_ms=NaN in the INSERT — PG rejects that
    // with "invalid input syntax for type integer" while SQLite
    // silently stores NULL, so event creation 500'd on PG whenever the
    // slideshow app_settings rows were absent.
    const intP = (v, min, max) => clampIntOrUndefined(v, min, max);
    const oneOf = (v, allowed) => (allowed.includes(v) ? v : undefined);
    const i = intP(await getAppSetting('slideshow_interval_ms', undefined), 1000, 120000);
    const tr = oneOf(await getAppSetting('slideshow_transition', undefined), SLIDESHOW_TRANSITIONS);
    const tms = intP(await getAppSetting('slideshow_transition_ms', undefined), 100, 5000);
    const cf = oneOf(await getAppSetting('slideshow_colorfilter', undefined), SLIDESHOW_COLORFILTERS);
    if (i !== undefined) slideshowSeed.show_interval_ms = i;
    if (tr) slideshowSeed.show_transition = tr;
    if (tms !== undefined) slideshowSeed.show_transition_ms = tms;
    if (cf) slideshowSeed.show_colorfilter = cf;
  } catch (e) {
    logger.warn('Failed to seed slideshow settings from global preset', { error: e.message });
  }

  const insertData = {
    slug,
    event_type,
    event_name,
    ...slideshowSeed,
    event_date: event_date || null,
    event_time_start: calendarTriple.event_time_start,
    event_time_end: calendarTriple.event_time_end,
    is_full_day: formatBoolean(calendarTriple.is_full_day),
    customer_name: customerName,
    customer_email: customerEmail,
    ...(customerPhone ? { customer_phone: customerPhone } : {}),
    host_name: customerName || null,
    host_email: customerEmail || null,
    admin_email: admin_email || null,
    password_hash,
    // Opt-in recoverable copy (#1271), written with the hash so the two
    // can never disagree. Empty unless the security setting is on.
    ...(await galleryPasswordColumns({
      ...(requirePassword && password ? { password } : {}),
      ...(client_access_enabled && client_password ? { clientPassword: client_password } : {}),
    })),
    password_generated: formatBoolean(passwordGenerated),
    welcome_message,
    color_theme,
    share_link: shareLinkToStore,
    share_token: shareToken,
    expires_at: expires_at ? expires_at.toISOString() : null,
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
    created_by: actor.id,
    allow_user_uploads: formatBoolean(allow_user_uploads),
    upload_category_id,
    guest_name_mode,
    show_credits_to_guests: formatBoolean(show_credits_to_guests),
    walkthrough_enabled: formatBoolean(walkthrough_enabled),
    allow_sharing: formatBoolean(allow_sharing),
    allow_licence_requests: formatBoolean(Boolean(allow_licence_requests)),
    allow_downloads: formatBoolean(allow_downloads !== undefined ? allow_downloads : true),
    disable_right_click: formatBoolean(disable_right_click !== undefined ? disable_right_click : false),
    enable_devtools_protection: formatBoolean(effectiveEnableDevtoolsProtection),
    is_priced: formatBoolean(is_priced !== undefined ? is_priced : false),
    free_photo_count: Number.isFinite(Number(free_photo_count)) ? Math.max(0, Number(free_photo_count)) : 0,
    photo_price: photo_price !== undefined && photo_price !== null && photo_price !== '' ? Number(photo_price) : null,
    purchase_access_days: Number.isFinite(Number(purchase_access_days)) ? Math.max(1, Number(purchase_access_days)) : 30,
    // Request value, else the global default, else the column default —
    // a key absent here is one the database fills in (#1296).
    ...imageSecurityColumns,
    watermark_downloads: formatBoolean(watermark_downloads !== undefined ? watermark_downloads : false),
    watermark_text,
    require_password: formatBoolean(requirePassword),
    css_template_id: css_template_id || null,
    // Already formatBoolean-coerced above, or null = inherit global (#756).
    hero_logo_visible: effectiveHeroLogoVisible,
    hero_logo_size: effectiveHeroLogoSize,
    hero_logo_position: effectiveHeroLogoPosition,
    // Banner overrides. Both were accepted by the validators above and
    // then dropped here, so an API client could POST info_mode:'off' or a
    // custom banner, get 201, and find the row still on 'inherit'.
    // Markdown is only stored for 'custom' — same rule the PUT applies.
    promo_mode: BANNER_MODES.includes(promo_mode) ? promo_mode : 'inherit',
    promo_markdown: promo_mode === 'custom' && typeof promo_markdown === 'string' && promo_markdown.trim()
      ? promo_markdown.trim() : null,
    info_mode: BANNER_MODES.includes(info_mode) ? info_mode : 'inherit',
    info_markdown: info_mode === 'custom' && typeof info_markdown === 'string' && info_markdown.trim()
      ? info_markdown.trim() : null,
    header_style: effectiveHeaderStyle || 'standard',
    hero_divider_style: effectiveDividerStyle || 'wave',
    hero_image_anchor: hero_image_anchor || 'center',
    photo_cap: photo_cap || null,
    download_limit,
    is_draft: formatBoolean(parseBooleanInput(is_draft, true)),
    default_photo_sort: photoSort,
    // Client access (#172)
    client_access_enabled: formatBoolean(client_access_enabled),
    client_pin_entry_enabled: formatBoolean(parseBooleanInput(client_pin_entry_enabled, false)),
    ...(client_access_enabled && client_password ? {
      client_password_hash: await bcrypt.hash(client_password, getBcryptRounds()),
      client_share_token: crypto.randomBytes(32).toString('hex')
    } : {}),
    // Per-event opt-in for hero-photo OG share image (#474). Defaults
    // false on create — admin opts in from the event detail page once
    // they've picked a hero they're comfortable surfacing publicly.
    og_image_share_enabled: formatBoolean(input.og_image_share_enabled === true),
    custom_theme_enabled: formatBoolean(customThemeEnabled),
    source_mode: photoSource.source_mode,
    external_path: photoSource.external_path,
    external_watch: formatBoolean(photoSource.external_watch),
    folder_structure: formatBoolean(folderStructure),
    // Hold team members' uploads for review (issue 743). Off unless asked.
    review_contributor_uploads: formatBoolean(parseBooleanInput(input.review_contributor_uploads, false)),
    // The admin-only delivery deadline (migration 423); none unless given.
    internal_deadline: toInternalDeadline(input.internal_deadline),
  };
    
  // The gallery row and its feedback configuration commit together.
  const eventId = await db.transaction(async trx => {
    const result = await trx('events').insert(insertData).returning('id');
    const eventId = result[0]?.id ?? result[0];
    // Insert feedback settings if feedback is enabled
    if (feedback_enabled) {
      await trx('event_feedback_settings').insert({
        event_id: eventId,
        feedback_enabled: formatBoolean(feedback_enabled),
        allow_ratings: formatBoolean(feedbackDefaults.allow_ratings),
        allow_likes: formatBoolean(feedbackDefaults.allow_likes),
        allow_comments: formatBoolean(feedbackDefaults.allow_comments),
        allow_favorites: formatBoolean(feedbackDefaults.allow_favorites),
        allow_reactions: formatBoolean(feedbackDefaults.allow_reactions),
        allow_color_labels: formatBoolean(feedbackDefaults.allow_color_labels),
        allow_decisions: formatBoolean(feedbackDefaults.allow_decisions),
        allow_favorite_lists: formatBoolean(feedbackDefaults.allow_favorite_lists),
        allow_selection_submit: formatBoolean(allow_selection_submit),
        keybind_mode: feedbackDefaults.keybind_mode,
        allow_annotations: formatBoolean(allow_annotations),
        require_name_email: formatBoolean(require_name_email),
        moderate_comments: formatBoolean(moderate_comments),
        show_feedback_to_guests: formatBoolean(show_feedback_to_guests),
        identity_mode: ['simple', 'guest', 'shared'].includes(identityModeInput)
          ? identityModeInput
          : 'simple',
        // Guest identity before downloading and the prompt's privacy note
        // (issue 2503); validateCreationInput has checked and trimmed both.
        require_guest_for_download: formatBoolean(input.require_guest_for_download === true),
        guest_privacy_text: input.guest_privacy_text || null,
        notify_marks_changed: formatBoolean(feedbackDefaults.notify_marks_changed),
        notify_marks_delay_seconds: feedbackDefaults.notify_marks_delay_seconds,
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString()
      });
    }
    if (assignedAdminIds.length > 0) {
      await eventAdminAssignments.setAssignedAdmins(eventId, assignedAdminIds, actor.id, trx);
    }
    
    return eventId;
  });
  // #1271 — the setting was read before the hashes; re-check after the write
  await dropCopiesIfStorageOff(eventId);
  // The event code (issue 2495), after the commit: a collision retry needs a
  // statement outside the transaction.
  const accessCode = await ensureAccessCode(eventId);

  // Apply customer-account assignments (#354); null while the portal is off.
  if (customerAccountIds) {
    try {
      await customerAccountsService.setAssignmentsForEvent(eventId, customerAccountIds, actor.id);
    } catch (e) {
      logger.error('Failed to set customer assignments on event create', {
        eventId, error: e.message,
      });
    }
  }

  // Log activity
  await logActivity('event_created',
    { event_type, expires_at, require_password: requirePassword, password_strength: passwordValidation?.score },
    eventId,
    { type: 'admin', id: actor.id, name: actor.username }
  );
  if (assignedAdminIds.length > 0) {
    await logActivity('event_team_changed',
      { added: assignedAdminIds, removed: [], eventName: event_name },
      eventId,
      { type: 'admin', id: actor.id, name: actor.username }
    );
  }

  // Fire event.created webhook (#327). If the event is being published
  // immediately (not a draft), event.published also fires below.
  // Payload uses canonical event subject (#341) so receivers always see
  // the same shape (id/slug/event_name + customer contact + share_*).
  try {
    const webhookService = require('./webhookService');
    await webhookService.fire('event.created', {
      event: {
        ...webhookService.buildEventSubject({
          id: eventId,
          slug,
          event_name,
          event_type,
          event_date,
          share_url: shareUrl,
          share_token: shareToken,
          customer_name: customerName,
          customer_email: customerEmail,
          customer_phone: customerPhone,
        }),
        is_draft: parseBooleanInput(is_draft, true),
      },
    });
  } catch (e) { /* webhookService.fire never throws but be defensive */ }

  // Announce the gallery (only when it is not a draft): the standard email to
  // the inline address, the portal email to every assigned account. Language
  // detection is handled by the email processor.
  const isDraft = parseBooleanInput(is_draft, true);

  if (!isDraft) {
    const buildInlineEmailData = async (recipient) => {
      // Dates go out raw / as ISO; the email processor formats them.
      const emailData = await galleryCreatedEmailData({
        customer_name: customerName, host_name: customerName, event_name, event_date,
        expires_at, welcome_message,
      }, {
        recipientEmail: recipient,
        shareUrl,
        galleryPassword: requirePassword ? password : 'No password required',
      });

      // Include client access info in email when enabled (#172)
      if (client_access_enabled && client_password) {
        const createdEvent = await db('events').where('id', eventId).first();
        // Same FRONTEND_URL-before-APP_URL order as before: APP_URL is
        // passed as the override so it still outranks the general_site_url
        // setting and the request origin. Chaining it after the resolver
        // would make it dead code, because the resolver only returns falsy
        // when NOTHING is configured (#1104).
        const resolvedFrontendUrl = frontendUrl || await getFrontendBaseUrl();
        emailData.client_link = `${resolvedFrontendUrl}/gallery/${slug}/client-access?token=${createdEvent.client_share_token}`;
        emailData.client_password = client_password;
      }
      return emailData;
    };

    // Best-effort, as the v1 route always was: the event, folder, activity
    // log and webhook are committed by now, so a queue failure must not 500.
    try {
      const announced = {
        id: eventId,
        slug,
        customer_email: customerEmail,
        host_email: customerEmail,
        welcome_message,
        client_access_enabled: Boolean(client_access_enabled && client_password),
      };
      await notifyGalleryRecipients(announced, {
        buildInlineEmailData,
        // Without customers.events the accounts are assigned (as before)
        // but not mailed, and the customer email gets the gallery email.
        recipients: await resolveGalleryRecipients(announced, { includeAccounts: announcesToAccounts }),
      });
    } catch (queueError) {
      logger.warn('Failed to queue gallery notification on create', { eventId, error: queueError.message });
    }
  }

  // WhatsApp gallery_ready notification (#640D). Fires when the event is
  // created NOT as a draft, the `whatsapp` flag is on, a config exists, and
  // the customer supplied a phone number. Non-fatal: a queue failure should
  // never block gallery creation.
  // Skipped for a generated password: nobody could use the link it sends.
  if (!isDraft && customerPhone && !passwordGenerated) {
    try {
      const { queueWhatsapp, getWhatsAppConfig } = require('./whatsappProcessor');
      const waConfig = await getWhatsAppConfig();
      if (waConfig && waConfig.enabled) {
        await queueWhatsapp(eventId, customerPhone, 'gallery_created', {
          customer_name: customerName || '',
          event_name,
          // A CRM customer gets their portal link here too (galleryLinkFor).
          gallery_link: await galleryLinkFor({ id: eventId, slug }, customerEmail, shareUrl),
          gallery_password: requirePassword ? password : '',
          expiry_date: expires_at ? expires_at.toISOString() : null,
          language: null, // resolved by processor via general_default_language
        });
      }
    } catch (waError) {
      logger.warn('Failed to queue WhatsApp notification on create', { error: waError.message });
    }
  }

  // Fire event.published when the event is created NOT as a draft. The
  // separate /publish endpoint fires it for the draft → live transition;
  // this covers the "create-and-publish in one shot" path.
  if (!isDraft) {
    try {
      const webhookService = require('./webhookService');
      await webhookService.fire('event.published', {
        event: webhookService.buildEventSubject({
          id: eventId,
          slug,
          event_name,
          event_type,
          event_date,
          share_url: shareUrl,
          share_token: shareToken,
          customer_name: customerName,
          customer_email: customerEmail,
          customer_phone: customerPhone,
        }),
      });
    } catch (e) { /* non-fatal */ }
  }

  if (!isDraft) {
    await require('./workflows').emitWorkflowEvent('gallery.published', {
      entityType: 'event', entityId: eventId,
      payload: { eventId, slug, eventName: event_name, eventDate: event_date,
        customerEmail, adminEmail: admin_email, galleryLink: shareUrl,
        expiresAt: expires_at ? expires_at.toISOString() : null },
    }).catch(error => logger.warn('Failed to emit gallery.published', { eventId, error: error.message }));
  }

  if (photoSource.import_now) startInitialImport(eventId, photoSource.external_path, actor);

  return {
    id: eventId,
    slug,
    event_name,
    event_type,
    customer_name: customerName,
    customer_email: customerEmail,
    require_password: requirePassword,
    photo_cap: photo_cap || null,
    download_limit,
    is_draft: isDraft,
    share_link: shareUrl,
    share_token: shareToken,
    access_code: accessCode,
    expires_at: expires_at ? expires_at.toISOString() : null,
    created_at: new Date().toISOString(),
    source_mode: photoSource.source_mode,
    import_started: photoSource.import_now,
  };
}

/**
 * The photo source a new gallery starts with, held to the rules the edit route
 * applies (routes/adminEvents/crud.js PUT /:id): a referenced folder needs a
 * path that resolves under EXTERNAL_MEDIA_ROOT, and anything that makes the
 * server import on the creator's behalf (watching, or importing right away)
 * needs photos.upload, like the manual import endpoint.
 */
async function resolveCreationSource({ source_mode, external_path, external_watch, import_now, actor }) {
  if (source_mode !== 'reference') {
    return { source_mode: 'managed', external_path: null, external_watch: false, import_now: false };
  }
  const inputPath = typeof external_path === 'string' ? external_path.trim() : '';
  // '', '.', './' and 'a/..' all name EXTERNAL_MEDIA_ROOT itself: a gallery
  // gets a folder under the root, never the whole mount.
  if (!inputPath || ['.', '', '/'].includes(path.posix.normalize(inputPath).replace(/\/+$/, ''))) {
    throw new AppError('external_path is required when source_mode is reference', 400, 'EXTERNAL_PATH_REQUIRED');
  }
  const relPath = externalAccess.normalizeSourcePath(inputPath);
  let resolved;
  const watch = parseBooleanInput(external_watch, false);
  const importNow = parseBooleanInput(import_now, false);
  try {
    resolved = (await externalAccess.authorizeSource(actor.id, relPath, (watch || importNow) ? 'photos.upload' : 'photos.view')).target;
  } catch (error) {
    if (error instanceof externalAccess.ExternalMediaAccessError) throw new AppError(error.message, error.statusCode, 'EXTERNAL_SOURCE_DENIED');
    throw new AppError('Invalid external media path', 400, 'EXTERNAL_PATH_INVALID');
  }
  const stat = await fs.stat(resolved).catch(() => null);
  if (!stat || !stat.isDirectory()) {
    throw new AppError('The external folder does not exist', 400, 'EXTERNAL_PATH_NOT_FOUND');
  }
  if ((watch || importNow) && !(await userHasAllPermissions(actor.id, ['photos.upload']))) {
    throw new AppError('The photos.upload permission is required to import from this folder', 403, 'FORBIDDEN');
  }
  return { source_mode: 'reference', external_path: relPath, external_watch: watch, import_now: importNow };
}

/**
 * Starts the first import of a new gallery's folder without holding up the
 * create response. The Photos tab follows it through the import status
 * endpoint; a failure is logged and the admin can press Rescan.
 */
function startInitialImport(eventId, externalPath, actor) {
  applicationWork.defer('initial external import', () => {
    return importExternalFolder({
      eventId,
      externalPath,
      recursive: true,
      actor: { type: 'admin', id: actor?.id, name: actor?.username },
    }).catch((error) => {
      logger.error('Initial external import failed', { eventId, error: error.message });
    });
  });
}

module.exports = { createEvent, mintEventSlug, createEventFolders };
