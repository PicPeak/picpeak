/**
 * Settings, Editor: the photo editor's filters (issue 2619). Our own looks
 * can be offered or hidden; the studio's (imported .cube files and looks
 * saved in the editor) renamed, given the strength they start at, another
 * LUT, exported as .cube, or deleted. A photo keeps the look it was saved
 * with whatever happens here: its edit names the LUT's data, which stays.
 */
import React, { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Download, Palette, Pencil, Replace, Trash2, Upload } from 'lucide-react';
import { Badge, Button, Card, Notice, Switch, useConfirm } from '../../../components/common';
import { type PhotoEditFilter, photoEditorService } from '../../../services/photoEditor.service';
import { saveBlob } from '../../../utils/saveBlob';
import { apiErrorText } from '../../../utils/apiErrorText';
import { blobText } from '../../../utils/blobText';
import { LUT_LIMITS } from '../../photo-editor/limits';

interface EditorFiltersCardProps {
  /** The built-ins the studio does not offer, and whether this admin may change that. */
  hidden: string[];
  canEditSettings: boolean;
  /** Hide one built-in (true) or offer it again; worked out over the studio's settings as they are when it is saved. */
  onHidden: (id: string, hide: boolean) => Promise<void>;
}

const fileName = (name: string) => name.replace(/\.cube$/i, '');

export const EditorFiltersCard: React.FC<EditorFiltersCardProps> = ({ hidden, canEditSettings, onHidden }) => {
  const { t } = useTranslation();
  const confirm = useConfirm();
  const [filters, setFilters] = useState<PhotoEditFilter[] | null>(null);
  const [renaming, setRenaming] = useState<{ id: string; name: string } | null>(null);
  const [report, setReport] = useState<{ tone: 'success' | 'warning'; text: string } | null>(null);
  const importRef = useRef<HTMLInputElement>(null);
  const replaceRef = useRef<HTMLInputElement>(null);
  const replacing = useRef<string | null>(null);
  const load = () => photoEditorService.listFilters().then(setFilters).catch(() => setFilters(null));
  useEffect(() => { void load(); }, []);
  if (!filters) return null;

  const attempt = async (work: () => Promise<unknown>, done?: string) => {
    try {
      await work();
      await load();
      setReport(done ? { tone: 'success', text: done } : null);
    } catch (error) {
      setReport({ tone: 'warning', text: apiErrorText(error) });
    }
  };
  const readCube = async (file: File) => {
    if (file.size > LUT_LIMITS.cubeBytes) throw new Error(t('settings.editor.filters.tooLarge', 'A .cube file may be at most 8 MB.'));
    return blobText(file);
  };
  const importCube = (file: File) => attempt(async () => {
    const text = await readCube(file);
    // The file's TITLE names it; without one, its file name.
    await photoEditorService.importCube(text, /^\s*TITLE\s/im.test(text) ? undefined : fileName(file.name));
  }, t('settings.editor.filters.imported', { name: file.name, defaultValue: '{{name}} imported.' }));
  const replace = (id: string, file: File) => attempt(async () => {
    await photoEditorService.replaceFilterLut(id, await readCube(file));
  }, t('settings.editor.filters.replaced', 'The filter has its new LUT. Photos saved with the old one keep their look until they are saved again.'));
  const exportCube = async (filter: PhotoEditFilter) => {
    try {
      saveBlob(await photoEditorService.exportCube(filter.id), `${filter.name.replace(/[^\p{L}\p{N} _-]+/gu, '').trim() || 'filter'}.cube`);
    } catch (error) {
      setReport({ tone: 'warning', text: apiErrorText(error) });
    }
  };
  const remove = async (filter: PhotoEditFilter) => {
    const usage = await photoEditorService.filterUsage(filter.id).catch(() => ({ photos: 0, presets: 0 }));
    const message = usage.photos || usage.presets
      ? t('settings.editor.filters.confirmDeleteUsed', { name: filter.name, photos: usage.photos, presets: usage.presets, defaultValue: 'Delete the filter “{{name}}”? {{photos}} photos and {{presets}} presets use it; they keep its look, it is no longer offered.' })
      : t('settings.editor.filters.confirmDelete', { name: filter.name, defaultValue: 'Delete the filter “{{name}}”?' });
    if (await confirm({ message, variant: 'danger' })) await attempt(() => photoEditorService.deleteFilter(filter.id));
  };
  const rename = async () => {
    const target = renaming;
    setRenaming(null);
    const name = target?.name.trim();
    if (target && name) await attempt(() => photoEditorService.updateFilter(target.id, { name }));
  };
  const nameOf = (filter: PhotoEditFilter) => (filter.builtin ? t(`photoEditor.filters.builtin.${filter.id}`, filter.name) : filter.name);
  const builtins = filters.filter((filter) => filter.builtin);
  const own = filters.filter((filter) => !filter.builtin);

  return (
    <Card padding="md">
      <div className="mb-1 flex flex-wrap items-center justify-between gap-2">
        <h2 className="flex items-center gap-2 text-lg font-semibold text-heading">
          <Palette className="h-5 w-5 text-accent" />
          {t('settings.editor.filters.title', 'Filters')}
        </h2>
        <Button size="sm" variant="ghost" leftIcon={<Upload className="h-4 w-4" />} onClick={() => importRef.current?.click()}>{t('settings.editor.filters.import', 'Import .cube')}</Button>
        <input ref={importRef} type="file" accept=".cube,text/plain" className="hidden" aria-label={t('settings.editor.filters.importFile', '.cube file to import')}
          onChange={(e) => { const file = e.target.files?.[0]; e.target.value = ''; if (file) void importCube(file); }} />
        <input ref={replaceRef} type="file" accept=".cube,text/plain" className="hidden" aria-label={t('settings.editor.filters.replaceFile', '.cube file for the filter')}
          onChange={(e) => { const file = e.target.files?.[0]; e.target.value = ''; if (file && replacing.current) void replace(replacing.current, file); }} />
      </div>
      <p className="mb-4 text-sm text-muted">{t('settings.editor.filters.help', 'Film looks for the photo editor, as 3D LUTs (Adobe / Resolve .cube, 2 to 65 points). A filter lies over the picture the sliders make, at a strength. Save the light and colour of an edit as a filter in the editor.')}</p>
      {report && <Notice tone={report.tone} size="sm" className="mb-3">{report.text}</Notice>}

      <h3 className="mb-2 text-sm font-medium text-heading">{t('settings.editor.filters.ours', 'Built in')}</h3>
      <ul className="mb-4 grid gap-x-6 gap-y-1 sm:grid-cols-2">
        {builtins.map((filter) => (
          <li key={filter.id}>
            <Switch
              size="sm"
              checked={!hidden.includes(filter.id)}
              disabled={!canEditSettings}
              onChange={(offered) => void onHidden(filter.id, !offered).catch((error) => setReport({ tone: 'warning', text: apiErrorText(error) }))}
              label={nameOf(filter)}
            />
          </li>
        ))}
      </ul>

      <h3 className="mb-2 text-sm font-medium text-heading">{t('settings.editor.filters.own', 'The studio’s')}</h3>
      {own.length === 0 ? (
        <p className="text-sm text-muted">{t('settings.editor.filters.none', 'None yet: import a .cube file, or save a look in the editor.')}</p>
      ) : (
        <ul className="divide-y divide-line">
          {own.map((filter) => (
            <li key={filter.id} className="flex flex-wrap items-center gap-2 py-2">
              {renaming?.id === filter.id ? (
                <input autoFocus value={renaming.name} maxLength={80} className="input min-w-0 flex-1 text-sm"
                  aria-label={t('settings.editor.filters.renameField', { name: filter.name, defaultValue: 'New name for {{name}}' })}
                  onChange={(e) => setRenaming({ id: filter.id, name: e.target.value })}
                  onBlur={() => void rename()}
                  onKeyDown={(e) => { if (e.key === 'Enter') void rename(); if (e.key === 'Escape') setRenaming(null); }} />
              ) : (
                <span className="min-w-0 flex-1 truncate text-sm text-body">
                  {filter.name}
                  <Badge tone="neutral" className="ml-2">{filter.source === 'look' ? t('settings.editor.filters.fromLook', 'Saved look') : t('settings.editor.filters.fromCube', '.cube, {{size}} points', { size: filter.size })}</Badge>
                </span>
              )}
              <label className="flex items-center gap-1 text-xs text-muted">
                {t('photoEditor.filters.amount', 'Strength')}
                <input type="number" min={1} max={100} defaultValue={filter.default_amount} className="input w-16 py-1 text-sm" disabled={filter.can_manage === false}
                  aria-label={t('settings.editor.filters.amountOf', { name: filter.name, defaultValue: 'Strength {{name}} starts at' })}
                  onBlur={(e) => {
                    const amount = Math.round(Number(e.target.value));
                    if (amount !== filter.default_amount && amount >= 1 && amount <= 100) void attempt(() => photoEditorService.updateFilter(filter.id, { default_amount: amount }));
                  }} />
              </label>
              {/* Its maker or settings.edit changes it; export is for everyone. */}
              {filter.can_manage !== false && (
                <>
                  <Button size="icon-sm" variant="ghost" aria-label={t('settings.editor.filters.rename', { name: filter.name, defaultValue: 'Rename {{name}}' })} onClick={() => setRenaming({ id: filter.id, name: filter.name })}><Pencil className="h-4 w-4" /></Button>
                  <Button size="icon-sm" variant="ghost" aria-label={t('settings.editor.filters.replace', { name: filter.name, defaultValue: 'Another LUT for {{name}}' })} onClick={() => { replacing.current = filter.id; replaceRef.current?.click(); }}><Replace className="h-4 w-4" /></Button>
                </>
              )}
              <Button size="icon-sm" variant="ghost" aria-label={t('settings.editor.filters.export', { name: filter.name, defaultValue: 'Export {{name}} as .cube' })} onClick={() => void exportCube(filter)}><Download className="h-4 w-4" /></Button>
              {filter.can_manage !== false ? (
                <Button size="icon-sm" variant="ghost" aria-label={t('settings.editor.filters.delete', { name: filter.name, defaultValue: 'Delete {{name}}' })} onClick={() => void remove(filter)}><Trash2 className="h-4 w-4" /></Button>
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
