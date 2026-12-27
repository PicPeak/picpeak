import { GALLERY_THEME_PRESETS, type ThemeConfig } from '../types/theme.types';

export type ProtectionLevel = 'basic' | 'standard' | 'enhanced' | 'maximum';

export const VALID_PROTECTION_LEVELS: readonly ProtectionLevel[] = [
  'basic',
  'standard',
  'enhanced',
  'maximum',
] as const;

export type PhotographerPresetId =
  | 'wedding'
  | 'event'
  | 'portrait'
  | 'corporate'
  | 'school'
  | 'product';

export type PhotographerPresetFieldKey =
  | 'event_type'
  | 'expires_in_days'
  | 'require_password'
  | 'allow_downloads'
  | 'download_limit'
  | 'watermark_downloads'
  | 'watermark_text'
  | 'protection_level'
  | 'disable_right_click'
  | 'welcome_message'
  | 'theme_preset'
  | 'feedback_settings';

export interface PresetFeedbackSettings {
  feedback_enabled: boolean;
  allow_favorites: boolean;
  allow_ratings: boolean;
  allow_likes: boolean;
  allow_comments: boolean;
  allow_reactions: boolean;
  allow_color_labels: boolean;
  allow_decisions: boolean;
  allow_favorite_lists: boolean;
  allow_selection_submit: boolean;
  allow_annotations: boolean;
  require_name_email: boolean;
  moderate_comments: boolean;
  show_feedback_to_guests: boolean;
  identity_mode: 'simple' | 'guest' | 'shared';
}

export interface PhotographerPreset {
  id: PhotographerPresetId;
  labelKey: string;
  defaultLabel: string;
  descriptionKey: string;
  defaultDescription: string;
  preferred_event_types: string[];
  expires_in_days: number;
  require_password: boolean;
  allow_downloads: boolean;
  download_limit: number;
  watermark_downloads: boolean;
  watermark_text: string;
  protection_level: ProtectionLevel;
  disable_right_click: boolean;
  theme_preset: keyof typeof GALLERY_THEME_PRESETS;
  welcome_message_key: string;
  default_welcome_message: string;
  feedback_settings: PresetFeedbackSettings;
}

export const PHOTOGRAPHER_PRESETS: readonly PhotographerPreset[] = [
  {
    id: 'wedding',
    labelKey: 'photographerPresets.presets.wedding.label',
    defaultLabel: 'Wedding',
    descriptionKey: 'photographerPresets.presets.wedding.description',
    defaultDescription: 'Long 180-day access, full downloads, guest favorites & comments, elegant wedding styling.',
    preferred_event_types: ['wedding'],
    expires_in_days: 180,
    require_password: true,
    allow_downloads: true,
    download_limit: 0,
    watermark_downloads: false,
    watermark_text: '',
    protection_level: 'standard',
    disable_right_click: false,
    theme_preset: 'elegantWedding',
    welcome_message_key: 'photographerPresets.presets.wedding.welcomeMessage',
    default_welcome_message:
      'Welcome to your wedding gallery! Browse your favorite moments, heart the photos you love for your album, and download full-resolution memories to share with family and friends.',
    feedback_settings: {
      feedback_enabled: true,
      allow_favorites: true,
      allow_ratings: true,
      allow_likes: true,
      allow_comments: true,
      allow_reactions: true,
      allow_color_labels: false,
      allow_decisions: false,
      allow_favorite_lists: true,
      allow_selection_submit: true,
      allow_annotations: false,
      require_name_email: false,
      moderate_comments: true,
      show_feedback_to_guests: true,
      identity_mode: 'simple',
    },
  },
  {
    id: 'event',
    labelKey: 'photographerPresets.presets.event.label',
    defaultLabel: 'Event / Party',
    descriptionKey: 'photographerPresets.presets.event.description',
    defaultDescription: '60-day masonry gallery with easy downloads, likes, reactions, and moderated comments.',
    preferred_event_types: ['birthday', 'event', 'party', 'celebration'],
    expires_in_days: 60,
    require_password: true,
    allow_downloads: true,
    download_limit: 0,
    watermark_downloads: false,
    watermark_text: '',
    protection_level: 'basic',
    disable_right_click: false,
    theme_preset: 'modernMasonry',
    welcome_message_key: 'photographerPresets.presets.event.welcomeMessage',
    default_welcome_message:
      'Thanks for celebrating with us! Browse the event photos, react to your favorite candid moments, and download copies to keep.',
    feedback_settings: {
      feedback_enabled: true,
      allow_favorites: true,
      allow_ratings: false,
      allow_likes: true,
      allow_comments: true,
      allow_reactions: true,
      allow_color_labels: false,
      allow_decisions: false,
      allow_favorite_lists: false,
      allow_selection_submit: false,
      allow_annotations: false,
      require_name_email: false,
      moderate_comments: true,
      show_feedback_to_guests: true,
      identity_mode: 'simple',
    },
  },
  {
    id: 'portrait',
    labelKey: 'photographerPresets.presets.portrait.label',
    defaultLabel: 'Portrait / Family',
    descriptionKey: 'photographerPresets.presets.portrait.description',
    defaultDescription: 'Client proofing with watermarked downloads (limit 20), enhanced protection, and selection submit.',
    preferred_event_types: ['portrait', 'family', 'session'],
    expires_in_days: 90,
    require_password: true,
    allow_downloads: true,
    download_limit: 20,
    watermark_downloads: true,
    watermark_text: 'PROOF',
    protection_level: 'enhanced',
    disable_right_click: true,
    theme_preset: 'artisticMosaic',
    welcome_message_key: 'photographerPresets.presets.portrait.welcomeMessage',
    default_welcome_message:
      'Your portrait proofs are ready! Mark your favorites and submit your final selection for retouching and high-resolution delivery.',
    feedback_settings: {
      feedback_enabled: true,
      allow_favorites: true,
      allow_ratings: true,
      allow_likes: false,
      allow_comments: true,
      allow_reactions: false,
      allow_color_labels: true,
      allow_decisions: true,
      allow_favorite_lists: true,
      allow_selection_submit: true,
      allow_annotations: true,
      require_name_email: true,
      moderate_comments: false,
      show_feedback_to_guests: false,
      identity_mode: 'guest',
    },
  },
  {
    id: 'corporate',
    labelKey: 'photographerPresets.presets.corporate.label',
    defaultLabel: 'Corporate / Commercial',
    descriptionKey: 'photographerPresets.presets.corporate.description',
    defaultDescription: 'Clean 90-day delivery with unlimited downloads, ratings, annotations, and team proofing.',
    preferred_event_types: ['corporate', 'commercial', 'conference'],
    expires_in_days: 90,
    require_password: true,
    allow_downloads: true,
    download_limit: 0,
    watermark_downloads: false,
    watermark_text: '',
    protection_level: 'standard',
    disable_right_click: false,
    theme_preset: 'corporateTimeline',
    welcome_message_key: 'photographerPresets.presets.corporate.welcomeMessage',
    default_welcome_message:
      'Your commercial photo gallery is ready for review and download. Use favorites, comments, or annotations to flag selects for your team.',
    feedback_settings: {
      feedback_enabled: true,
      allow_favorites: true,
      allow_ratings: true,
      allow_likes: false,
      allow_comments: true,
      allow_reactions: false,
      allow_color_labels: true,
      allow_decisions: true,
      allow_favorite_lists: true,
      allow_selection_submit: true,
      allow_annotations: true,
      require_name_email: true,
      moderate_comments: false,
      show_feedback_to_guests: false,
      identity_mode: 'guest',
    },
  },
  {
    id: 'school',
    labelKey: 'photographerPresets.presets.school.label',
    defaultLabel: 'School / Kindergarten',
    descriptionKey: 'photographerPresets.presets.school.description',
    defaultDescription: 'Privacy-first proofing: password required, downloads off, maximum protection, selection submit.',
    preferred_event_types: ['school', 'kindergarten', 'graduation'],
    expires_in_days: 45,
    require_password: true,
    allow_downloads: false,
    download_limit: 0,
    watermark_downloads: true,
    watermark_text: 'PREVIEW',
    protection_level: 'maximum',
    disable_right_click: true,
    theme_preset: 'default',
    welcome_message_key: 'photographerPresets.presets.school.welcomeMessage',
    default_welcome_message:
      'Welcome! This private gallery is password-protected for families. Select your favorite photos to submit your order.',
    feedback_settings: {
      feedback_enabled: true,
      allow_favorites: true,
      allow_ratings: false,
      allow_likes: false,
      allow_comments: false,
      allow_reactions: false,
      allow_color_labels: false,
      allow_decisions: false,
      allow_favorite_lists: true,
      allow_selection_submit: true,
      allow_annotations: false,
      require_name_email: true,
      moderate_comments: true,
      show_feedback_to_guests: false,
      identity_mode: 'guest',
    },
  },
  {
    id: 'product',
    labelKey: 'photographerPresets.presets.product.label',
    defaultLabel: 'Product / Editorial',
    descriptionKey: 'photographerPresets.presets.product.description',
    defaultDescription: 'Clean dark editorial layout with watermarked review downloads, enhanced protection, color labels & annotations.',
    preferred_event_types: ['product', 'editorial', 'commercial', 'studio'],
    expires_in_days: 60,
    require_password: true,
    allow_downloads: true,
    download_limit: 0,
    watermark_downloads: true,
    watermark_text: 'REVIEW',
    protection_level: 'enhanced',
    disable_right_click: true,
    theme_preset: 'darkClassic',
    welcome_message_key: 'photographerPresets.presets.product.welcomeMessage',
    default_welcome_message:
      'Review gallery for your product & editorial shoot. Use ratings, color labels, and annotations to approve final selects.',
    feedback_settings: {
      feedback_enabled: true,
      allow_favorites: true,
      allow_ratings: true,
      allow_likes: false,
      allow_comments: true,
      allow_reactions: false,
      allow_color_labels: true,
      allow_decisions: true,
      allow_favorite_lists: true,
      allow_selection_submit: true,
      allow_annotations: true,
      require_name_email: true,
      moderate_comments: false,
      show_feedback_to_guests: false,
      identity_mode: 'guest',
    },
  },
];

export const PRESET_FIELD_LABEL_KEYS: Record<PhotographerPresetFieldKey, { key: string; fallback: string }> = {
  event_type: { key: 'photographerPresets.fields.eventType', fallback: 'Event type' },
  expires_in_days: { key: 'photographerPresets.fields.expiration', fallback: 'Expiration' },
  require_password: { key: 'photographerPresets.fields.password', fallback: 'Password protection' },
  allow_downloads: { key: 'photographerPresets.fields.downloads', fallback: 'Downloads' },
  download_limit: { key: 'photographerPresets.fields.downloadLimit', fallback: 'Download limit' },
  watermark_downloads: { key: 'photographerPresets.fields.watermark', fallback: 'Download watermark' },
  watermark_text: { key: 'photographerPresets.fields.watermarkText', fallback: 'Watermark text' },
  protection_level: { key: 'photographerPresets.fields.protectionLevel', fallback: 'Protection level' },
  disable_right_click: { key: 'photographerPresets.fields.disableRightClick', fallback: 'Right-click protection' },
  welcome_message: { key: 'photographerPresets.fields.welcomeMessage', fallback: 'Welcome message' },
  theme_preset: { key: 'photographerPresets.fields.theme', fallback: 'Gallery theme' },
  feedback_settings: { key: 'photographerPresets.fields.proofing', fallback: 'Proofing & feedback' },
};

export interface PresetApplicableForm {
  event_type: string;
  expires_in_days: number;
  require_password: boolean;
  allow_downloads: boolean;
  download_limit: number;
  watermark_downloads: boolean;
  watermark_text: string;
  protection_level: ProtectionLevel;
  disable_right_click: boolean;
  welcome_message: string;
  custom_theme_enabled: boolean;
  theme_preset: string;
  theme_config: ThemeConfig;
  feedback_settings: {
    feedback_enabled: boolean;
    allow_ratings: boolean;
    allow_likes: boolean;
    allow_comments: boolean;
    allow_favorites: boolean;
    allow_reactions: boolean;
    allow_color_labels: boolean;
    allow_decisions?: boolean;
    allow_favorite_lists?: boolean;
    allow_selection_submit?: boolean;
    allow_annotations?: boolean;
    require_name_email: boolean;
    moderate_comments: boolean;
    show_feedback_to_guests: boolean;
    identity_mode?: 'simple' | 'guest' | 'shared';
    [key: string]: unknown;
  };
}

export type PrePresetSnapshot = Pick<
  PresetApplicableForm,
  | 'event_type'
  | 'expires_in_days'
  | 'require_password'
  | 'allow_downloads'
  | 'download_limit'
  | 'watermark_downloads'
  | 'watermark_text'
  | 'protection_level'
  | 'disable_right_click'
  | 'welcome_message'
  | 'custom_theme_enabled'
  | 'theme_preset'
  | 'theme_config'
  | 'feedback_settings'
>;

export interface ApplyPresetOptions {
  forceOverwrite?: boolean;
  availableEventTypes?: ReadonlyArray<{ value: string }>;
  resolveWelcomeMessage?: (preset: PhotographerPreset) => string;
  /** Install-wide `event_default_require_password` setting; when explicitly `false`, presets will not force password protection on unless `forceOverwrite` is true. */
  installDefaultRequirePassword?: boolean;
}

export interface ApplyPresetResult<T extends PresetApplicableForm> {
  nextForm: T;
  appliedFields: PhotographerPresetFieldKey[];
  preservedFields: PhotographerPresetFieldKey[];
}

export function getPhotographerPreset(id: PhotographerPresetId | string | null | undefined): PhotographerPreset | undefined {
  if (!id) return undefined;
  return PHOTOGRAPHER_PRESETS.find((preset) => preset.id === id);
}

/**
 * Snapshot all preset-controlled fields before the first preset is applied so
 * deselecting a preset restores the pre-preset form state while keeping any
 * fields the user edited manually.
 */
export function capturePresetSnapshot<T extends PresetApplicableForm>(form: T): PrePresetSnapshot {
  return {
    event_type: form.event_type,
    expires_in_days: form.expires_in_days,
    require_password: form.require_password,
    allow_downloads: form.allow_downloads,
    download_limit: form.download_limit,
    watermark_downloads: form.watermark_downloads,
    watermark_text: form.watermark_text,
    protection_level: form.protection_level,
    disable_right_click: form.disable_right_click,
    welcome_message: form.welcome_message,
    custom_theme_enabled: form.custom_theme_enabled,
    theme_preset: form.theme_preset,
    theme_config: { ...form.theme_config },
    feedback_settings: { ...form.feedback_settings },
  };
}

/**
 * Restore pre-preset values for every field the user has not manually edited.
 */
export function restorePresetSnapshot<T extends PresetApplicableForm>(
  currentForm: T,
  snapshot: PrePresetSnapshot,
  dirtyFields: ReadonlySet<PhotographerPresetFieldKey>,
): T {
  const nextForm: T = {
    ...currentForm,
    feedback_settings: { ...currentForm.feedback_settings },
  };

  if (!dirtyFields.has('event_type')) nextForm.event_type = snapshot.event_type;
  if (!dirtyFields.has('expires_in_days')) nextForm.expires_in_days = snapshot.expires_in_days;
  if (!dirtyFields.has('require_password')) nextForm.require_password = snapshot.require_password;
  if (!dirtyFields.has('allow_downloads')) nextForm.allow_downloads = snapshot.allow_downloads;
  if (!dirtyFields.has('download_limit')) nextForm.download_limit = snapshot.download_limit;
  if (!dirtyFields.has('watermark_downloads')) nextForm.watermark_downloads = snapshot.watermark_downloads;
  if (!dirtyFields.has('watermark_text')) nextForm.watermark_text = snapshot.watermark_text;
  if (!dirtyFields.has('protection_level')) nextForm.protection_level = snapshot.protection_level;
  if (!dirtyFields.has('disable_right_click')) nextForm.disable_right_click = snapshot.disable_right_click;
  if (!dirtyFields.has('welcome_message')) nextForm.welcome_message = snapshot.welcome_message;
  if (!dirtyFields.has('theme_preset')) {
    nextForm.custom_theme_enabled = snapshot.custom_theme_enabled;
    nextForm.theme_preset = snapshot.theme_preset;
    nextForm.theme_config = { ...snapshot.theme_config };
  }
  if (!dirtyFields.has('feedback_settings')) {
    nextForm.feedback_settings = { ...snapshot.feedback_settings };
  }

  return nextForm;
}

/**
 * Pure, non-destructive preset merge for the Create Event form.
 *
 * Any field listed in `dirtyFields` is preserved unless `options.forceOverwrite`
 * is true. `event_type` is only updated if one of the preset's
 * `preferred_event_types` exists in `options.availableEventTypes` so the
 * backend `isValidEventType` check never fails.
 */
export function applyPhotographerPreset<T extends PresetApplicableForm>(
  currentForm: T,
  preset: PhotographerPreset,
  dirtyFields: ReadonlySet<PhotographerPresetFieldKey>,
  options: ApplyPresetOptions = {},
): ApplyPresetResult<T> {
  const {
    forceOverwrite = false,
    availableEventTypes = [],
    resolveWelcomeMessage,
    installDefaultRequirePassword,
  } = options;
  const nextForm: T = {
    ...currentForm,
    feedback_settings: { ...currentForm.feedback_settings },
  };
  const appliedFields: PhotographerPresetFieldKey[] = [];
  const preservedFields: PhotographerPresetFieldKey[] = [];

  const shouldApply = (field: PhotographerPresetFieldKey): boolean => {
    if (!forceOverwrite && dirtyFields.has(field)) {
      preservedFields.push(field);
      return false;
    }
    appliedFields.push(field);
    return true;
  };

  // Match preferred_event_types against the live catalog only
  if (availableEventTypes.length > 0) {
    const matchedType = preset.preferred_event_types.find((slug) =>
      availableEventTypes.some((et) => et.value === slug),
    );
    if (matchedType && shouldApply('event_type')) {
      nextForm.event_type = matchedType;
    }
  }

  if (shouldApply('expires_in_days')) {
    nextForm.expires_in_days = preset.expires_in_days;
  }
  if (
    (forceOverwrite || installDefaultRequirePassword !== false)
    && shouldApply('require_password')
  ) {
    nextForm.require_password = preset.require_password;
  }
  if (shouldApply('allow_downloads')) {
    nextForm.allow_downloads = preset.allow_downloads;
  }
  if (shouldApply('download_limit')) {
    nextForm.download_limit = preset.download_limit;
  }
  if (shouldApply('watermark_downloads')) {
    nextForm.watermark_downloads = preset.watermark_downloads;
  }
  if (shouldApply('watermark_text')) {
    nextForm.watermark_text = preset.watermark_text;
  }
  if (shouldApply('protection_level')) {
    nextForm.protection_level = preset.protection_level;
  }
  if (shouldApply('disable_right_click')) {
    nextForm.disable_right_click = preset.disable_right_click;
  }
  if (shouldApply('welcome_message')) {
    nextForm.welcome_message = resolveWelcomeMessage
      ? resolveWelcomeMessage(preset)
      : preset.default_welcome_message;
  }
  if (shouldApply('theme_preset')) {
    const themeEntry = GALLERY_THEME_PRESETS[preset.theme_preset];
    if (themeEntry) {
      nextForm.custom_theme_enabled = preset.theme_preset !== 'default';
      nextForm.theme_preset = preset.theme_preset;
      nextForm.theme_config = { ...themeEntry.config };
    }
  }
  if (shouldApply('feedback_settings')) {
    nextForm.feedback_settings = {
      ...nextForm.feedback_settings,
      ...preset.feedback_settings,
    };
  }

  return { nextForm, appliedFields, preservedFields };
}
