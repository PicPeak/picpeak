/**
 * Settings, Editor: the studio's photo editor presets (issue 2619): rename,
 * delete, and moving them between installs as a JSON file (every preset
 * out, a file's presets in, each checked by the server as it is saved).
 * Presets are made in the editor, from the edit on the stage.
 */
import React, { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Download, Pencil, SlidersHorizontal, Trash2, Upload } from 'lucide-react';
import { Button, Card, Notice, useConfirm } from '../../../components/common';
import { type PhotoEditPreset, photoEditorService } from '../../../services/photoEditor.service';
import { saveBlob } from '../../../utils/saveBlob';
import { apiErrorText } from '../../../utils/apiErrorText';
import { blobText } from '../../../utils/blobText';

/** What an export holds, and what an import takes. */
export const PRESETS_FORMAT = 'picpeak-photo-edit-presets';

export const EditorPresetsCard: React.FC = () => {
  const { t } = useTranslation();
  const confirm = useConfirm();
  const [presets, setPresets] = useState<PhotoEditPreset[] | null>(null);
  const [renaming, setRenaming] = useState<{ id: number; name: string } | null>(null);
  const [report, setReport] = useState<{ tone: 'success' | 'warning'; text: string } | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const load = () => photoEditorService.listPresets().then(setPresets).catch(() => setPresets(null));
  useEffect(() => { void load(); }, []);
  if (!presets) return null;

  const rename = async () => {
    const target = renaming;
    setRenaming(null);
    const name = target?.name.trim();
    if (!target || !name) return;
    try {
      await photoEditorService.renamePreset(target.id, name);
      await load();
    } catch (error) {
      setReport({ tone: 'warning', text: apiErrorText(error) });
    }
  };
  const remove = async (preset: PhotoEditPreset) => {
    if (!(await confirm({ message: t('photoEditor.presets.confirmDelete', { name: preset.name, defaultValue: 'Delete the preset “{{name}}”?' }), variant: 'danger' }))) return;
    await photoEditorService.deletePreset(preset.id).catch((error) => setReport({ tone: 'warning', text: apiErrorText(error) }));
    await load();
  };
  const exportAll = () => {
    const body = JSON.stringify({ format: PRESETS_FORMAT, version: 1, presets: presets.map(({ name, params }) => ({ name, params })) }, null, 2);
    saveBlob(new Blob([body], { type: 'application/json' }), 'photo-editor-presets.json');
  };
  const importFile = async (file: File) => {
    let entries: Array<{ name?: unknown; params?: unknown }>;
    try {
      const parsed = JSON.parse(await blobText(file));
      if (parsed?.format !== PRESETS_FORMAT || !Array.isArray(parsed.presets)) throw new Error('format');
      entries = parsed.presets;
    } catch {
      setReport({ tone: 'warning', text: t('settings.editor.presets.notAFile', 'This is not a presets file exported from PicPeak.') });
      return;
    }
    const failed: string[] = [];
    let added = 0;
    for (const entry of entries) {
      try {
        await photoEditorService.createPreset(String(entry.name ?? ''), entry.params as never);
        added++;
      } catch (error) {
        failed.push(`${String(entry.name ?? '?')}: ${apiErrorText(error)}`);
      }
    }
    await load();
    setReport({
      tone: failed.length ? 'warning' : 'success',
      text: [t('settings.editor.presets.imported', { count: added, defaultValue: '{{count}} presets added.' }), ...failed].join(' '),
    });
  };

  return (
    <Card padding="md">
      <div className="mb-1 flex flex-wrap items-center justify-between gap-2">
        <h2 className="flex items-center gap-2 text-lg font-semibold text-heading">
          <SlidersHorizontal className="h-5 w-5 text-accent" />
          {t('photoEditor.sections.presets', 'Presets')}
        </h2>
        <div className="flex gap-2">
          <Button size="sm" variant="ghost" leftIcon={<Download className="h-4 w-4" />} disabled={!presets.length} onClick={exportAll}>{t('settings.editor.presets.export', 'Export')}</Button>
          <Button size="sm" variant="ghost" leftIcon={<Upload className="h-4 w-4" />} onClick={() => fileRef.current?.click()}>{t('settings.editor.presets.import', 'Import')}</Button>
          <input ref={fileRef} type="file" accept="application/json,.json" className="hidden" aria-label={t('settings.editor.presets.importFile', 'Presets file')}
            onChange={(e) => { const file = e.target.files?.[0]; e.target.value = ''; if (file) void importFile(file); }} />
        </div>
      </div>
      <p className="mb-4 text-sm text-muted">{t('settings.editor.presets.help', 'Saved edits every admin can apply in the photo editor. They are made there, from the photo on the stage.')}</p>
      {report && <Notice tone={report.tone} size="sm" className="mb-3">{report.text}</Notice>}
      {presets.length === 0 ? (
        <p className="text-sm text-muted">{t('photoEditor.presets.empty', 'No presets yet. Save the current settings as one.')}</p>
      ) : (
        <ul className="divide-y divide-line">
          {presets.map((preset) => (
            <li key={preset.id} className="flex items-center gap-2 py-2">
              {renaming?.id === preset.id ? (
                <input autoFocus value={renaming.name} maxLength={80} className="input min-w-0 flex-1 text-sm"
                  aria-label={t('photoEditor.presets.renameField', { name: preset.name, defaultValue: 'New name for {{name}}' })}
                  onChange={(e) => setRenaming({ id: preset.id, name: e.target.value })}
                  onBlur={() => void rename()}
                  onKeyDown={(e) => { if (e.key === 'Enter') void rename(); if (e.key === 'Escape') setRenaming(null); }} />
              ) : (
                <span className="min-w-0 flex-1 truncate text-sm text-body">{preset.name}</span>
              )}
              <Button size="icon-sm" variant="ghost" aria-label={t('photoEditor.presets.rename', { name: preset.name, defaultValue: 'Rename {{name}}' })} onClick={() => setRenaming({ id: preset.id, name: preset.name })}><Pencil className="h-4 w-4" /></Button>
              <Button size="icon-sm" variant="ghost" aria-label={t('photoEditor.presets.delete', { name: preset.name, defaultValue: 'Delete {{name}}' })} onClick={() => void remove(preset)}><Trash2 className="h-4 w-4" /></Button>
            </li>
          ))}
        </ul>
      )}
    </Card>
  );
};
