import React from 'react';
import { useTranslation } from 'react-i18next';
import {
  Briefcase,
  Camera,
  Check,
  GraduationCap,
  Heart,
  Info,
  Package,
  PartyPopper,
  Sparkles,
  X,
} from 'lucide-react';
import { Button, Card } from '../common';
import {
  PHOTOGRAPHER_PRESETS,
  PRESET_FIELD_LABEL_KEYS,
  type PhotographerPreset,
  type PhotographerPresetFieldKey,
  type PhotographerPresetId,
} from '../../constants/photographerPresets';
import { GALLERY_THEME_PRESETS } from '../../types/theme.types';
import { radioGroupKeyDown } from '../../utils/ariaKeyboard';

const PRESET_ICONS: Record<PhotographerPresetId, React.ReactNode> = {
  wedding: <Heart className="w-4 h-4 shrink-0" />,
  event: <PartyPopper className="w-4 h-4 shrink-0" />,
  portrait: <Camera className="w-4 h-4 shrink-0" />,
  corporate: <Briefcase className="w-4 h-4 shrink-0" />,
  school: <GraduationCap className="w-4 h-4 shrink-0" />,
  product: <Package className="w-4 h-4 shrink-0" />,
};

interface PhotographerPresetPickerProps {
  selectedPresetId: PhotographerPresetId | null;
  preservedFields: PhotographerPresetFieldKey[];
  onSelectPreset: (preset: PhotographerPreset) => void;
  onForceApplyPreset: (preset: PhotographerPreset) => void;
  onClearPreset: () => void;
}

export const PhotographerPresetPicker: React.FC<PhotographerPresetPickerProps> = ({
  selectedPresetId,
  preservedFields,
  onSelectPreset,
  onForceApplyPreset,
  onClearPreset,
}) => {
  const { t } = useTranslation();
  const activePreset = PHOTOGRAPHER_PRESETS.find((p) => p.id === selectedPresetId) || null;

  return (
    <Card>
      <div className="p-6 space-y-4">
        <div className="flex flex-col sm:flex-row sm:items-start justify-between gap-3">
          <div className="min-w-0 flex-1">
            <h2 className="text-lg font-semibold text-heading flex items-center gap-2">
              <Sparkles className="w-5 h-5 text-accent shrink-0" />
              {t('photographerPresets.title', 'Photographer Presets')}
            </h2>
            <p className="text-sm text-soft mt-1">
              {t(
                'photographerPresets.subtitle',
                'Start with curated defaults for expiration, downloads, watermarks, image protection, proofing, welcome text, and layout. Every setting stays editable below.',
              )}
            </p>
          </div>
          {selectedPresetId && (
            <div className="shrink-0">
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={onClearPreset}
                leftIcon={<X className="w-3.5 h-3.5" />}
              >
                {t('photographerPresets.clearPreset', 'Deselect preset')}
              </Button>
            </div>
          )}
        </div>

        <div
          role="radiogroup"
          aria-label={t('photographerPresets.title', 'Photographer Presets')}
          onKeyDown={radioGroupKeyDown}
          className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3"
        >
          {PHOTOGRAPHER_PRESETS.map((preset, index) => {
            const isSelected = selectedPresetId === preset.id;
            const layoutName = GALLERY_THEME_PRESETS[preset.theme_preset]?.config.galleryLayout || 'grid';
            const pillClass = isSelected
              ? 'inline-flex items-center rounded bg-accent-fg-soft px-2 py-0.5 text-[11px] font-medium'
              : 'inline-flex items-center rounded border border-line bg-subtle px-2 py-0.5 text-[11px] font-medium text-body';
            return (
              <button
                key={preset.id}
                type="button"
                role="radio"
                aria-checked={isSelected}
                tabIndex={isSelected || (!selectedPresetId && index === 0) ? 0 : -1}
                onClick={() => onSelectPreset(preset)}
                className={`p-4 rounded-lg border-2 text-left transition-all flex flex-col justify-between gap-3 focus:outline-none focus:ring-2 focus:ring-accent ${
                  isSelected
                    ? 'tile-selected border-accent'
                    : 'border-line hover:border-line-strong bg-panel'
                }`}
              >
                <div>
                  <div className="flex items-center justify-between gap-2">
                    <span className="inline-flex items-center gap-2 font-semibold text-sm text-heading">
                      <span className={isSelected ? '' : 'text-muted'}>
                        {PRESET_ICONS[preset.id]}
                      </span>
                      {t(preset.labelKey, preset.defaultLabel)}
                    </span>
                    {isSelected && (
                      <span className="inline-flex items-center justify-center w-5 h-5 rounded-full bg-accent-fg-soft shrink-0">
                        <Check className="w-3 h-3" />
                      </span>
                    )}
                  </div>
                  <p className="text-xs text-soft mt-1.5 leading-relaxed">
                    {t(preset.descriptionKey, preset.defaultDescription)}
                  </p>
                </div>

                <div className={`flex flex-wrap gap-1.5 pt-2 border-t ${isSelected ? 'border-accent-fg-line' : 'border-line'}`}>
                  <span className={pillClass}>
                    {t('photographerPresets.badges.days', '{{days}}d', { days: preset.expires_in_days })}
                  </span>
                  <span className={pillClass}>
                    {!preset.allow_downloads
                      ? t('photographerPresets.badges.noDownloads', 'No downloads')
                      : preset.download_limit > 0
                        ? t('photographerPresets.badges.downloadCap', 'Max {{count}} downloads', { count: preset.download_limit })
                        : t('photographerPresets.badges.downloadsOn', 'Downloads')}
                  </span>
                  {preset.allow_downloads && preset.watermark_downloads && (
                    <span className={pillClass}>
                      {t('photographerPresets.badges.watermark', 'Watermark')}
                    </span>
                  )}
                  {preset.feedback_settings.allow_selection_submit && (
                    <span className={pillClass}>
                      {t('photographerPresets.badges.proofing', 'Proofing')}
                    </span>
                  )}
                  <span className={isSelected ? pillClass : 'inline-flex items-center rounded border border-line bg-subtle px-2 py-0.5 text-[11px] font-medium text-muted'}>
                    {t(`branding.layoutNames.${layoutName}`, layoutName)}
                  </span>
                </div>
              </button>
            );
          })}
        </div>

        {activePreset && preservedFields.length > 0 && (
          <div className="rounded-lg border border-line bg-subtle p-3 flex flex-wrap items-center justify-between gap-3">
            <div className="flex items-start gap-2 text-sm text-body min-w-0">
              <Info className="w-4 h-4 mt-0.5 text-accent shrink-0" />
              <p className="min-w-0">
                {t(
                  'photographerPresets.preservedNotice',
                  'Kept your custom edits for: {{fields}}.',
                  {
                    fields: preservedFields
                      .map((field) => {
                        const meta = PRESET_FIELD_LABEL_KEYS[field];
                        return t(meta.key, meta.fallback);
                      })
                      .join(', '),
                  },
                )}
              </p>
            </div>
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => onForceApplyPreset(activePreset)}
            >
              {t('photographerPresets.applyAllDefaults', 'Apply all preset defaults')}
            </Button>
          </div>
        )}
      </div>
    </Card>
  );
};
