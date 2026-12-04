import React, { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Pencil, Trash2 } from 'lucide-react';
import { Button, useConfirm } from '../../components/common';
import { photoEditorService, type PhotoEditPreset } from '../../services/photoEditor.service';
import { Section } from './controls';
import { type EditParams, type EditPart, toParams } from './editMath';
import { PRESET_NAME_MAX } from './limits';
import { notify } from './notify';

interface PresetsSectionProps {
  /** The working edit: what "Save" stores as a preset. */
  params: EditParams;
  /** A preset was picked: its light, colour and detail go onto the photo. */
  onApply: (params: EditParams) => void;
  /** The pointer is on a preset (or left it: null): the stage shows what it would do. */
  onPreview: (params: EditParams | null) => void;
}

const byName = (a: PhotoEditPreset, b: PhotoEditPreset) => a.name.localeCompare(b.name);

/**
 * What applying a preset changes: light, colour and detail, and the masks
 * when it holds gradients (a preset never holds brush strokes, spots or red
 * eyes: the server leaves them out). Its masks replace the photo's, as a
 * copy of the masks does.
 */
export const presetParts = (params: Partial<EditParams>): EditPart[] => (params.masks?.length ? ['tone', 'masks'] : ['tone']);

/** The panel's presets: the studio's saved edits, shared by every admin. */
export const PresetsSection: React.FC<PresetsSectionProps> = ({ params, onApply, onPreview }) => {
  const { t } = useTranslation();
  const confirm = useConfirm();
  const [presets, setPresets] = useState<PhotoEditPreset[]>([]);
  const [name, setName] = useState('');
  const [renaming, setRenaming] = useState<{ id: number; name: string } | null>(null);
  useEffect(() => {
    photoEditorService.listPresets().then(setPresets).catch(() => setPresets([]));
  }, []);

  const savePreset = async () => {
    const trimmed = name.trim();
    if (!trimmed) return;
    try {
      const preset = await photoEditorService.createPreset(trimmed, params);
      setPresets((prev) => [...prev, preset].sort(byName));
      setName('');
      notify.success(t('photoEditor.presets.saved', 'Preset saved'));
    } catch (error) {
      notify.failure(error, t('common.error'));
    }
  };
  const rename = async () => {
    const target = renaming;
    setRenaming(null);
    const trimmed = target?.name.trim();
    if (!target || !trimmed || presets.find((p) => p.id === target.id)?.name === trimmed) return;
    try {
      const renamed = await photoEditorService.renamePreset(target.id, trimmed);
      setPresets((prev) => prev.map((p) => (p.id === renamed.id ? renamed : p)).sort(byName));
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
      <ul className="space-y-1" onPointerLeave={() => onPreview(null)}>
        {presets.map((preset) => (
          <li key={preset.id} className="flex items-center gap-1">
            {renaming?.id === preset.id ? (
              <input
                autoFocus
                value={renaming.name}
                maxLength={PRESET_NAME_MAX}
                aria-label={t('photoEditor.presets.renameField', { name: preset.name, defaultValue: 'New name for {{name}}' })}
                onChange={(e) => setRenaming({ id: preset.id, name: e.target.value })}
                onBlur={() => void rename()}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') { e.preventDefault(); void rename(); }
                  if (e.key === 'Escape') { e.stopPropagation(); setRenaming(null); }
                }}
                className="input min-w-0 flex-1 text-sm"
              />
            ) : (
              <button
                type="button"
                className="min-w-0 flex-1 truncate rounded-lg px-2 py-1 text-left text-sm text-body hover:bg-hover"
                onPointerEnter={() => onPreview(toParams(preset.params))}
                onPointerLeave={() => onPreview(null)}
                onFocus={() => onPreview(toParams(preset.params))}
                onBlur={() => onPreview(null)}
                onClick={() => { onPreview(null); onApply(toParams(preset.params)); }}
              >
                {preset.name}
              </button>
            )}
            {/* Its maker or settings.edit renames and deletes it; everyone applies it. */}
            {preset.can_manage !== false && (
              <>
                <Button size="icon-sm" variant="ghost" aria-label={t('photoEditor.presets.rename', { name: preset.name, defaultValue: 'Rename {{name}}' })} title={t('photoEditor.presets.rename', { name: preset.name, defaultValue: 'Rename {{name}}' })} onClick={() => setRenaming({ id: preset.id, name: preset.name })}><Pencil className="w-4 h-4" /></Button>
                <Button size="icon-sm" variant="ghost" aria-label={t('photoEditor.presets.delete', { name: preset.name, defaultValue: 'Delete {{name}}' })} title={t('photoEditor.presets.delete', { name: preset.name, defaultValue: 'Delete {{name}}' })} onClick={() => void deletePreset(preset)}><Trash2 className="w-4 h-4" /></Button>
              </>
            )}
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
      {(params.masks.some((mask) => mask.kind === 'brush') || params.spots.length > 0 || params.redEye.length > 0) && (
        <p className="text-xs text-muted">{t('photoEditor.presets.localLeftOut', 'A preset keeps gradients, not brush strokes, spots or red eyes: those belong to this photo.')}</p>
      )}
    </Section>
  );
};
