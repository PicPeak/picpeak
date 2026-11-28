import React, { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Trash2 } from 'lucide-react';
import { Button, useConfirm } from '../../components/common';
import { photoEditorService, type PhotoEditPreset } from '../../services/photoEditor.service';
import { Section } from './controls';
import type { EditParams } from './editMath';
import { PRESET_NAME_MAX } from './limits';
import { notify } from './notify';

interface PresetsSectionProps {
  /** The working edit: what "Save" stores as a preset. */
  params: EditParams;
  /** A preset was picked: its light, colour and detail go onto the photo. */
  onApply: (params: EditParams) => void;
}

/** The panel's presets: the studio's saved edits, shared by every admin (issue 2619). */
export const PresetsSection: React.FC<PresetsSectionProps> = ({ params, onApply }) => {
  const { t } = useTranslation();
  const confirm = useConfirm();
  const [presets, setPresets] = useState<PhotoEditPreset[]>([]);
  const [name, setName] = useState('');
  useEffect(() => {
    photoEditorService.listPresets().then(setPresets).catch(() => setPresets([]));
  }, []);

  const savePreset = async () => {
    const trimmed = name.trim();
    if (!trimmed) return;
    try {
      const preset = await photoEditorService.createPreset(trimmed, params);
      setPresets((prev) => [...prev, preset].sort((a, b) => a.name.localeCompare(b.name)));
      setName('');
      notify.success(t('photoEditor.presets.saved', 'Preset saved'));
    } catch (error) {
      notify.failure(error, t('common.error'));
    }
  };
  const deletePreset = async (preset: PhotoEditPreset) => {
    if (!(await confirm({ message: t('photoEditor.presets.confirmDelete', { name: preset.name, defaultValue: 'Delete the preset “{{name}}”?' }), variant: 'danger' }))) return;
    try {
      await photoEditorService.deletePreset(preset.id);
      setPresets((prev) => prev.filter((p) => p.id !== preset.id));
    } catch (error) {
      notify.failure(error, t('common.error'));
    }
  };

  return (
    <Section title={t('photoEditor.sections.presets', 'Presets')}>
      {presets.length === 0 && <p className="text-xs text-muted">{t('photoEditor.presets.empty', 'No presets yet. Save the current settings as one.')}</p>}
      <ul className="space-y-1">
        {presets.map((preset) => (
          <li key={preset.id} className="flex items-center gap-1">
            <button type="button" className="min-w-0 flex-1 truncate rounded-lg px-2 py-1 text-left text-sm text-body hover:bg-hover" onClick={() => onApply(preset.params)}>
              {preset.name}
            </button>
            <Button size="icon-sm" variant="ghost" aria-label={t('photoEditor.presets.delete', { name: preset.name, defaultValue: 'Delete {{name}}' })} onClick={() => void deletePreset(preset)}><Trash2 className="w-4 h-4" /></Button>
          </li>
        ))}
      </ul>
      <form className="flex gap-2" onSubmit={(e) => { e.preventDefault(); void savePreset(); }}>
        <input
          value={name}
          onChange={(e) => setName(e.target.value)}
          maxLength={PRESET_NAME_MAX}
          placeholder={t('photoEditor.presets.namePlaceholder', 'Preset name')}
          aria-label={t('photoEditor.presets.namePlaceholder', 'Preset name')}
          className="input min-w-0 flex-1 text-sm"
        />
        <Button type="submit" size="sm" variant="secondary" disabled={!name.trim()}>{t('photoEditor.presets.save', 'Save')}</Button>
      </form>
    </Section>
  );
};
