const Joi = require('joi');
const eventTypes = require('./eventTypeService');
const { AppError } = require('../utils/errors');
const { normaliseEventTimeTriple } = require('./eventService');
const { PROTECTION_LEVELS, HERO_LOGO_SIZES, HERO_LOGO_POSITIONS } = require('./eventSettings');
const { codePointLength } = require('../utils/textLength');
const { MIN_NOTIFY_MARKS_DELAY_SECONDS, MAX_NOTIFY_MARKS_DELAY_SECONDS } = require('./feedbackDefaults');
const { isInternalDeadlineInput } = require('../utils/internalDeadline');
const optionalText = Joi.string().allow('', null);
// Same cap as the welcome message's translations (contentTranslations.js);
// the renderer runs synchronously wherever the message is shown (issue 2701).
const WELCOME_MESSAGE_MAX = 10000;
const schema = Joi.object({
  // NFC, like every other stored name: macOS input arrives decomposed.
  event_name: Joi.string().trim().normalize('NFC').min(1).max(255).required(),
  event_type: Joi.string().trim().min(1).max(255).required(),
  event_date: Joi.string().isoDate().raw().allow('', null),
  expires_at: Joi.string().isoDate().raw().allow('', null),
  expiration_days: Joi.number().integer().min(1).max(365),
  customer_email: Joi.string().email({ tlds: { allow: false } }).allow('', null),
  admin_email: Joi.string().email({ tlds: { allow: false } }).allow('', null),
  customer_name: optionalText,
  customer_phone: optionalText.max(32),
  password: Joi.string().max(1024).allow('', null),
  // Six-character floor, the same as the admin route's; '' still means none.
  client_password: Joi.string().min(6).max(1024).allow('', null),
  color_theme: optionalText,
  // Counted in code points, like the admin routes and the editor.
  welcome_message: optionalText.custom((value, helpers) => (
    typeof value === 'string' && codePointLength(value) > WELCOME_MESSAGE_MAX
      ? helpers.error('string.max', { limit: WELCOME_MESSAGE_MAX })
      : value
  )),
  photo_cap: Joi.number().integer().min(1).allow(null),
  download_limit: Joi.number().integer().min(1).max(2147483647).allow(null),
  guest_name_mode: Joi.string().valid('off', 'optional', 'required'),
  image_quality: Joi.number().integer().min(1).max(100),
  protection_level: Joi.string().valid(...PROTECTION_LEVELS),
  hero_logo_size: Joi.string().valid(...HERO_LOGO_SIZES).allow(null),
  hero_logo_position: Joi.string().valid(...HERO_LOGO_POSITIONS),
  customer_account_ids: Joi.array().items(Joi.number().integer().min(1)),
  // Team members (issue 743); eventAdminAssignmentsService checks they exist.
  assigned_admin_ids: Joi.array().items(Joi.number().integer().min(1)),
  source_mode: Joi.string().valid('managed', 'reference'),
  external_path: Joi.string().max(1024).allow('', null),
  ...Object.fromEntries(['is_draft', 'require_password', 'allow_downloads', 'allow_user_uploads',
    'disable_right_click', 'watermark_downloads', 'enable_devtools_protection', 'use_canvas_rendering',
    'feedback_enabled', 'allow_ratings', 'allow_likes', 'allow_comments', 'allow_favorites',
    'allow_reactions', 'allow_color_labels', 'allow_decisions', 'allow_favorite_lists', 'allow_selection_submit', 'allow_annotations', 'require_name_email', 'moderate_comments',
    'show_feedback_to_guests', 'notify_marks_changed', 'client_access_enabled', 'client_pin_entry_enabled', 'og_image_share_enabled', 'show_credits_to_guests', 'walkthrough_enabled', 'allow_sharing', 'allow_licence_requests',
    'custom_theme_enabled', 'external_watch', 'import_now', 'review_contributor_uploads', 'require_guest_for_download']
    .map(key => [key, Joi.boolean().truthy(1, '1').falsy(0, '0')])),
  notify_marks_delay_seconds: Joi.number().integer().min(MIN_NOTIFY_MARKS_DELAY_SECONDS).max(MAX_NOTIFY_MARKS_DELAY_SECONDS),
  // The guest prompt's privacy note (issue 2503), as feedback settings take it.
  guest_privacy_text: Joi.string().trim().max(1000).allow('', null),
  hero_logo_visible: Joi.boolean().truthy(1, '1').falsy(0, '0').allow(null),
  // The admin-only delivery deadline (migration 423): a bare date or empty.
  internal_deadline: Joi.any().custom((value, helpers) => {
    try {
      isInternalDeadlineInput(value);
      return value;
    } catch {
      return helpers.error('any.invalid');
    }
  }),
}).unknown(true);

async function validateCreationInput(data) {
  const { value, error } = schema.validate(data, { abortEarly: false });
  if (error) {
    const err = new AppError('Invalid event', 400, 'EVENT_INVALID');
    // Never return Joi's submitted value/context: it can contain passwords.
    err.responseBody = { errors: error.details.map(item => ({ path: item.path.join('.'), msg: item.message })) };
    throw err;
  }
  if (!await eventTypes.isValidEventType(value.event_type)) throw new AppError('Invalid event type', 400, 'EVENT_TYPE_INVALID');
  normaliseEventTimeTriple(value); // Reject before password hashing or filesystem writes.
  return value;
}
module.exports = { validateCreationInput, WELCOME_MESSAGE_MAX };
