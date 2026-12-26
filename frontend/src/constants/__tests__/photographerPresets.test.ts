import { describe, expect, it } from 'vitest';
import {
  PHOTOGRAPHER_PRESETS,
  VALID_PROTECTION_LEVELS,
  applyPhotographerPreset,
  getPhotographerPreset,
  type PhotographerPresetFieldKey,
  type PresetApplicableForm,
} from '../photographerPresets';
import { GALLERY_THEME_PRESETS } from '../../types/theme.types';

function createInitialForm(): PresetApplicableForm {
  return {
    event_type: 'wedding',
    expires_in_days: 30,
    require_password: true,
    allow_downloads: true,
    download_limit: 0,
    watermark_downloads: false,
    watermark_text: '',
    protection_level: 'standard',
    disable_right_click: false,
    welcome_message: '',
    custom_theme_enabled: false,
    theme_preset: 'default',
    theme_config: { ...GALLERY_THEME_PRESETS.default.config },
    feedback_settings: {
      feedback_enabled: false,
      allow_ratings: true,
      allow_likes: true,
      allow_comments: true,
      allow_favorites: true,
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
  };
}

describe('photographerPresets', () => {
  it('defines all 6 expected photographer presets with valid backend-compatible fields', () => {
    const ids = PHOTOGRAPHER_PRESETS.map((p) => p.id);
    expect(ids).toEqual(['wedding', 'event', 'portrait', 'corporate', 'school', 'product']);

    for (const preset of PHOTOGRAPHER_PRESETS) {
      expect(GALLERY_THEME_PRESETS[preset.theme_preset]).toBeDefined();
      expect(VALID_PROTECTION_LEVELS).toContain(preset.protection_level);
      expect(preset.expires_in_days).toBeGreaterThanOrEqual(1);
      expect(preset.expires_in_days).toBeLessThanOrEqual(365);
      expect(preset.download_limit).toBeGreaterThanOrEqual(0);
      expect(typeof preset.allow_downloads).toBe('boolean');
      expect(typeof preset.watermark_downloads).toBe('boolean');
      expect(typeof preset.disable_right_click).toBe('boolean');
      expect(typeof preset.require_password).toBe('boolean');
      expect(preset.default_welcome_message.length).toBeGreaterThan(10);
      expect(preset.preferred_event_types.length).toBeGreaterThan(0);
    }
  });

  it('applies all preset fields when dirtyFields is empty and only matches existing event types', () => {
    const form = createInitialForm();
    const school = getPhotographerPreset('school')!;
    const availableEventTypes = [{ value: 'wedding' }, { value: 'corporate' }];

    const { nextForm, preservedFields, appliedFields } = applyPhotographerPreset(
      form,
      school,
      new Set(),
      { availableEventTypes },
    );

    expect(preservedFields).toEqual([]);
    expect(appliedFields).toContain('expires_in_days');
    expect(appliedFields).toContain('protection_level');
    // 'school' is not in availableEventTypes, so event_type stays valid ('wedding')
    expect(nextForm.event_type).toBe('wedding');
    expect(nextForm.expires_in_days).toBe(45);
    expect(nextForm.allow_downloads).toBe(false);
    expect(nextForm.watermark_downloads).toBe(true);
    expect(nextForm.watermark_text).toBe('PREVIEW');
    expect(nextForm.protection_level).toBe('maximum');
    expect(nextForm.disable_right_click).toBe(true);
    expect(nextForm.feedback_settings.feedback_enabled).toBe(true);
    expect(nextForm.feedback_settings.allow_selection_submit).toBe(true);
    expect(nextForm.welcome_message).toBe(school.default_welcome_message);
  });

  it('preserves manually edited dirty fields by default and overwrites them when forceOverwrite is true', () => {
    const form: PresetApplicableForm = {
      ...createInitialForm(),
      expires_in_days: 14,
      welcome_message: 'Custom studio greeting',
      watermark_text: 'MY STUDIO',
    };
    const portrait = getPhotographerPreset('portrait')!;
    const dirty = new Set<PhotographerPresetFieldKey>([
      'expires_in_days',
      'welcome_message',
      'watermark_text',
    ]);

    const nonDestructive = applyPhotographerPreset(form, portrait, dirty, {
      availableEventTypes: [{ value: 'portrait' }, { value: 'wedding' }],
    });

    expect(nonDestructive.preservedFields).toEqual([
      'expires_in_days',
      'watermark_text',
      'welcome_message',
    ]);
    expect(nonDestructive.nextForm.expires_in_days).toBe(14);
    expect(nonDestructive.nextForm.welcome_message).toBe('Custom studio greeting');
    expect(nonDestructive.nextForm.watermark_text).toBe('MY STUDIO');
    // Non-dirty fields were applied
    expect(nonDestructive.nextForm.event_type).toBe('portrait');
    expect(nonDestructive.nextForm.download_limit).toBe(20);
    expect(nonDestructive.nextForm.protection_level).toBe('enhanced');
    expect(nonDestructive.nextForm.theme_preset).toBe('galleryPremium');
    expect(nonDestructive.nextForm.custom_theme_enabled).toBe(true);

    const forced = applyPhotographerPreset(form, portrait, dirty, {
      forceOverwrite: true,
      availableEventTypes: [{ value: 'portrait' }, { value: 'wedding' }],
    });

    expect(forced.preservedFields).toEqual([]);
    expect(forced.nextForm.expires_in_days).toBe(90);
    expect(forced.nextForm.welcome_message).toBe(portrait.default_welcome_message);
    expect(forced.nextForm.watermark_text).toBe('PROOF');
  });
});
