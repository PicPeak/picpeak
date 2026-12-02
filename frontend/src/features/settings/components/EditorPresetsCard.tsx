/**
 * Settings, Editor: the studio's photo editor presets (issue 2619): rename,
 * delete, and moving them between installs as a JSON file (every preset
 * out, a file's presets in, each checked by the server as it is saved).
 * Presets are made in the editor, from the edit on the stage.
 */
import React, { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Download, Pencil, SlidersHorizontal, Trash2, Upload } from 'lucide-react';
import { Badge, Button, Card, Notice, useConfirm } from '../../../components/common';
import { type PhotoEditFilter, type PhotoEditPreset, photoEditorService } from '../../../services/photoEditor.service';
import { type Lut } from '../../photo-editor/editMath';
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
  // A preset that uses one of the studio's own filters names its LUT by a hash
  // another install does not have: the LUT travels in the file as .cube text.
  // Built-in LUTs are on every install and stay out.
  const exportAll = async () => {
    const filters = await photoEditorService.listFilters().catch(() => [] as PhotoEditFilter[]);
    const builtin = new Set(filters.filter((filter) => filter.builtin).map((filter) => filter.lut));
    const hashes = [...new Set(presets.map(({ params }) => params.filter?.lut).filter((hash): hash is string => !!hash && !builtin.has(hash)))];
    const luts: Array<{ hash: string; name: string; cube: string }> = [];
    for (const hash of hashes) {
      try {
        const name = filters.find((filter) => filter.lut === hash)?.name ?? presets.find((preset) => preset.params.filter?.lut === hash)?.name ?? 'Filter';
        luts.push({ hash, name, cube: lutToCube(await photoEditorService.lut(hash), name) });
      } catch (error) {
        setReport({ tone: 'warning', text: apiErrorText(error) });
        return;
      }
    }
    const body = JSON.stringify({ format: PRESETS_FORMAT, version: 1, presets: presets.map(({ name, params }) => ({ name, params })), ...(luts.length ? { luts } : {}) }, null, 2);
    saveBlob(new Blob([body], { type: 'application/json' }), 'photo-editor-presets.json');
  };
  const importFile = async (file: File) => {
    let entries: Array<{ name?: unknown; params?: unknown }>;
    let carried: Array<{ hash?: unknown; name?: unknown; cube?: unknown }>;
    try {
      const parsed = JSON.parse(await blobText(file));
      if (parsed?.format !== PRESETS_FORMAT || !Array.isArray(parsed.presets)) throw new Error('format');
      entries = parsed.presets;
      carried = Array.isArray(parsed.luts) ? parsed.luts : [];
    } catch {
      setReport({ tone: 'warning', text: t('settings.editor.presets.notAFile', 'This is not a presets file exported from PicPeak.') });
      return;
    }
    const failed: string[] = [];
    // The filters the file carries: one this install already has is used as it
    // is, the others are imported; either way the presets are pointed at them.
    const filters = await photoEditorService.listFilters().catch(() => [] as PhotoEditFilter[]);
    const moved = new Map<string, { id: string; lut: string }>();
    for (const entry of carried) {
      if (typeof entry.hash !== 'string' || typeof entry.cube !== 'string') continue;
      const known = filters.find((filter) => filter.lut === entry.hash);
      try {
        const filter = known ?? await photoEditorService.importCube(entry.cube, typeof entry.name === 'string' ? entry.name : undefined);
        moved.set(entry.hash, { id: filter.id, lut: filter.lut });
      } catch (error) {
        failed.push(`${String(entry.name ?? '?')}: ${apiErrorText(error)}`);
      }
    }
    let added = 0;
    for (const entry of entries) {
      try {
        const params = entry.params as PhotoEditPreset['params'] | undefined;
        const target = params?.filter ? moved.get(params.filter.lut) : undefined;
        await photoEditorService.createPreset(String(entry.name ?? ''), (target ? { ...params, filter: { ...params!.filter!, ...target } } : params) as never);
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
          <Button size="sm" variant="ghost" leftIcon={<Download className="h-4 w-4" />} disabled={!presets.length} onClick={() => void exportAll()}>{t('settings.editor.presets.export', 'Export')}</Button>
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
              {/* Its maker or settings.edit changes it; the others apply it only. */}
              {preset.can_manage !== false ? (
                <>
                  <Button size="icon-sm" variant="ghost" aria-label={t('photoEditor.presets.rename', { name: preset.name, defaultValue: 'Rename {{name}}' })} onClick={() => setRenaming({ id: preset.id, name: preset.name })}><Pencil className="h-4 w-4" /></Button>
                  <Button size="icon-sm" variant="ghost" aria-label={t('photoEditor.presets.delete', { name: preset.name, defaultValue: 'Delete {{name}}' })} onClick={() => void remove(preset)}><Trash2 className="h-4 w-4" /></Button>
                </>
              ) : (
                <Badge tone="neutral" title={t('settings.editor.othersHelp', 'Only the admin who made it, or one who may change the settings, can change it.')}>{t('settings.editor.others', 'Made by another admin')}</Badge>
              )}
            </li>
          ))}
        </ul>
      )}
    </Card>
  );
};

/** A LUT as .cube text (Adobe / Resolve 3D LUT), red fastest, as the import reads it. */
export function lutToCube(lut: Lut, title: string): string {
  const lines = [`TITLE ${JSON.stringify(title.replace(/["\r\n]/g, ' '))}`, `LUT_3D_SIZE ${lut.size}`];
  for (let i = 0; i < lut.data.length; i += 3) lines.push(`${lut.data[i].toFixed(6)} ${lut.data[i + 1].toFixed(6)} ${lut.data[i + 2].toFixed(6)}`);
  return `${lines.join('\n')}\n`;
}
