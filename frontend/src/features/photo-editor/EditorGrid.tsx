/**
 * The editor's grid (issue 2619), as Lightroom's: every photo of the gallery
 * as a tile with the state of its edit, for choosing many and changing them
 * at once. Click chooses one, Shift a range, Ctrl or ⌘ adds or removes one;
 * a double click (or Enter) opens the photo in the single view.
 *
 * What a choice can get: a preset, a filter, the settings copied in the
 * single view (the parts asked for), the RAW develop, or the original back.
 * Each goes to the server in parts of BATCH_SIZE photos; the photos it
 * could not change are named.
 */
import React, { useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Check } from 'lucide-react';
import { Button, Notice, useConfirm } from '../../components/common';
import type { AdminPhoto } from '../../services/photos.service';
import { type PhotoEditPreset, photoEditorService } from '../../services/photoEditor.service';
import { type EditParams, type EditPart, DEFAULT_PARAMS, toParams } from './editMath';
import { useFilterName, useFilters } from './FilterSection';
import { BATCH_SIZE } from './limits';
import { PhotoThumb, tileLabel, useStatusLabels } from './PhotoThumb';

interface EditorGridProps {
  eventId: number;
  /** The gallery's photos the editor works on (no videos), in order. */
  photos: AdminPhoto[];
  /** The photo open in the single view: chosen when the grid opens. */
  currentId: number;
  /** The settings copied in the single view, if any. */
  clipboard: EditParams | null;
  /** Open a photo in the single view. */
  onOpen: (photoId: number) => void;
  /** These photos' saved edits changed on the server. */
  onChanged: (photoIds: number[]) => void;
}

type Outcome = { done: number; skipped: number[]; failed: string | null; total: number };


export const EditorGrid: React.FC<EditorGridProps> = ({ eventId, photos, currentId, clipboard, onOpen, onChanged }) => {
  const { t } = useTranslation();
  const confirm = useConfirm();
  const labels = useStatusLabels();
  const nameOf = useFilterName();
  const { filters } = useFilters();
  const [presets, setPresets] = useState<PhotoEditPreset[]>([]);
  useEffect(() => { photoEditorService.listPresets().then(setPresets).catch(() => setPresets([])); }, []);

  const [selected, setSelected] = useState<Set<number>>(() => new Set([currentId]));
  const [anchor, setAnchor] = useState<number>(currentId);
  const [presetId, setPresetId] = useState('');
  const [filterId, setFilterId] = useState('');
  const [amount, setAmount] = useState(100);
  const [parts, setParts] = useState<Record<'tone' | 'geometry', boolean>>({ tone: true, geometry: false });
  const [progress, setProgress] = useState<{ done: number; total: number } | null>(null);
  const [outcome, setOutcome] = useState<Outcome | null>(null);
  // Photos that left the list are no longer chosen.
  const ids = useMemo(() => photos.map((photo) => photo.id), [photos]);
  const chosen = ids.filter((id) => selected.has(id));
  const offeredFilters = filters.filter((filter) => !filter.hidden);

  const choose = (event: React.MouseEvent | React.KeyboardEvent, id: number) => {
    if (event.shiftKey) {
      const from = ids.indexOf(anchor);
      const to = ids.indexOf(id);
      const range = ids.slice(Math.min(from, to), Math.max(from, to) + 1);
      setSelected((prev) => new Set([...((event.ctrlKey || event.metaKey) ? prev : []), ...range]));
      return;
    }
    setAnchor(id);
    if (event.ctrlKey || event.metaKey) {
      setSelected((prev) => {
        const next = new Set(prev);
        if (next.has(id)) next.delete(id); else next.add(id);
        return next;
      });
    } else {
      setSelected(new Set([id]));
    }
  };

  /** Send the chosen photos in parts; the outcome names what was not changed. */
  const run = async (send: (part: number[]) => Promise<{ changed: number; skipped: number[] }>) => {
    const targets = [...chosen];
    const result: Outcome = { done: 0, skipped: [], failed: null, total: targets.length };
    const sent: number[] = [];
    setOutcome(null);
    try {
      for (let start = 0; start < targets.length; start += BATCH_SIZE) {
        setProgress({ done: start, total: targets.length });
        const part = targets.slice(start, start + BATCH_SIZE);
        const answer = await send(part);
        result.done += answer.changed;
        result.skipped.push(...answer.skipped);
        sent.push(...part);
      }
    } catch (error) {
      const response = (error as { response?: { data?: { error?: string } } }).response;
      result.failed = response?.data?.error || (error as Error).message || t('common.error');
      // The parts not sent are not changed.
      result.skipped.push(...targets.filter((id) => !sent.includes(id)));
    } finally {
      setProgress(null);
      setOutcome(result);
      if (sent.length) onChanged(sent.filter((id) => !result.skipped.includes(id)));
    }
  };
  const copy = (params: EditParams, copied: EditPart[]) => run(async (part) => {
    const answer = await photoEditorService.copyTo(eventId, part, params, copied);
    return { changed: answer.queued, skipped: answer.skipped };
  });

  const applyPreset = () => {
    const preset = presets.find((p) => String(p.id) === presetId);
    if (preset) void copy(toParams(preset.params), ['tone']);
  };
  const applyFilter = () => {
    const filter = filters.find((f) => f.id === filterId);
    const ref = filter ? { id: filter.id, lut: filter.lut, amount } : null;
    void copy({ ...DEFAULT_PARAMS, filter: ref }, ['filter']);
  };
  const paste = () => {
    const copied = (['tone', 'geometry'] as const).filter((part) => parts[part]);
    if (clipboard && copied.length) void copy(clipboard, copied);
  };
  const develop = () => run(async (part) => {
    const answer = await photoEditorService.developRaw(eventId, { photoIds: part });
    return { changed: answer.queued, skipped: part.filter((id) => !answer.photo_ids.includes(id)) };
  });
  const reset = async () => {
    const ok = await confirm({
      message: t('photoEditor.grid.confirmReset', { count: chosen.length, defaultValue: 'Put {{count}} photos back to their original? Their edits are removed.' }),
      variant: 'danger',
    });
    if (ok) void copy(DEFAULT_PARAMS, ['tone', 'geometry']);
  };

  const busy = progress !== null;
  const none = chosen.length === 0 || busy;
  const nameById = new Map(photos.map((photo) => [photo.id, photo.original_filename || photo.filename]));
  const rawCount = photos.filter((photo) => selected.has(photo.id) && photo.is_raw).length;

  return (
    <section className="flex min-h-0 flex-1 flex-col" aria-label={t('photoEditor.grid.label', 'All photos')}>
      <div className="flex flex-wrap items-center gap-2 border-b border-line bg-shell px-4 py-2 text-sm">
        <Button size="sm" variant="ghost" disabled={busy} onClick={() => setSelected(new Set(ids))}>{t('photoEditor.batch.selectAll', 'Select all')}</Button>
        <Button size="sm" variant="ghost" disabled={busy} onClick={() => setSelected(new Set())}>{t('photoEditor.batch.selectNone', 'Select none')}</Button>
        <span className="text-muted" aria-live="polite">{t('photoEditor.batch.selected', { count: chosen.length, defaultValue: '{{count}} selected' })}</span>
        <span className="mx-1 h-5 w-px bg-line" aria-hidden="true" />
        <label className="flex items-center gap-1">
          <span className="sr-only">{t('photoEditor.grid.preset', 'Preset')}</span>
          <select className="input w-auto py-1 text-sm" value={presetId} onChange={(e) => setPresetId(e.target.value)} aria-label={t('photoEditor.grid.preset', 'Preset')}>
            <option value="">{t('photoEditor.grid.choosePreset', 'Preset…')}</option>
            {presets.map((preset) => <option key={preset.id} value={preset.id}>{preset.name}</option>)}
          </select>
        </label>
        <Button size="sm" variant="secondary" disabled={none || !presetId} onClick={applyPreset}>{t('photoEditor.grid.applyPreset', 'Apply preset')}</Button>
        <select className="input w-auto py-1 text-sm" value={filterId} onChange={(e) => {
          setFilterId(e.target.value);
          const filter = filters.find((f) => f.id === e.target.value);
          if (filter) setAmount(filter.default_amount);
        }} aria-label={t('photoEditor.sections.filter', 'Filter')}>
          <option value="">{t('photoEditor.grid.noFilter', 'No filter')}</option>
          {offeredFilters.map((filter) => <option key={filter.id} value={filter.id}>{nameOf(filter)}</option>)}
        </select>
        {filterId && (
          <input type="number" min={1} max={100} value={amount} onChange={(e) => setAmount(Math.min(100, Math.max(1, Math.round(Number(e.target.value) || 1))))} className="input w-16 py-1 text-sm" aria-label={t('photoEditor.filters.amount', 'Strength')} />
        )}
        <Button size="sm" variant="secondary" disabled={none} onClick={applyFilter}>{filterId ? t('photoEditor.grid.applyFilter', 'Apply filter') : t('photoEditor.grid.removeFilter', 'Remove filter')}</Button>
        <span className="mx-1 h-5 w-px bg-line" aria-hidden="true" />
        {(['tone', 'geometry'] as const).map((part) => (
          <label key={part} className="flex items-center gap-1 text-body">
            <input type="checkbox" checked={parts[part]} onChange={(e) => setParts((prev) => ({ ...prev, [part]: e.target.checked }))} className="h-4 w-4 accent-[var(--ui-accent-strong)]" />
            {part === 'tone' ? t('photoEditor.batch.tone', 'Light, colour and detail') : t('photoEditor.batch.geometry', 'Crop and rotation')}
          </label>
        ))}
        <Button size="sm" variant="secondary" disabled={none || !clipboard || !(parts.tone || parts.geometry)} title={clipboard ? undefined : t('photoEditor.grid.nothingCopied', 'Copy the settings of a photo first (Copy settings in the single view).')} onClick={paste}>
          {t('photoEditor.grid.paste', 'Paste settings')}
        </Button>
        <span className="mx-1 h-5 w-px bg-line" aria-hidden="true" />
        <Button size="sm" variant="ghost" disabled={none || rawCount === 0} onClick={() => void develop()}>{t('photoEditor.grid.develop', { count: rawCount, defaultValue: 'Develop RAW ({{count}})' })}</Button>
        <Button size="sm" variant="ghost" disabled={none} onClick={() => void reset()}>{t('photoEditor.actions.reset', 'Reset to original')}</Button>
      </div>
      {(progress || outcome) && (
        <div className="px-4 pt-3">
          {progress ? (
            <p role="status" className="text-sm text-muted">{t('photoEditor.grid.progress', { done: progress.done, total: progress.total, defaultValue: 'Working… {{done}} of {{total}}' })}</p>
          ) : outcome && (
            <Notice tone={outcome.failed ? 'danger' : outcome.skipped.length ? 'warning' : 'success'} size="sm">
              <p>{t('photoEditor.grid.done', { count: outcome.done, total: outcome.total, defaultValue: '{{count}} of {{total}} photos changed. Previews update in the background.' })}</p>
              {outcome.failed && <p>{outcome.failed}</p>}
              {outcome.skipped.length > 0 && (
                <p>{t('photoEditor.grid.skipped', { names: outcome.skipped.map((id) => nameById.get(id) || `#${id}`).join(', '), defaultValue: 'Not changed: {{names}}' })}</p>
              )}
            </Notice>
          )}
        </div>
      )}
      <ul className="grid min-h-0 flex-1 auto-rows-min grid-cols-[repeat(auto-fill,minmax(9rem,1fr))] gap-2 overflow-y-auto p-4" aria-label={t('photoEditor.grid.photos', 'Photos')} aria-multiselectable="true" role="listbox">
        {photos.map((photo) => {
          const isChosen = selected.has(photo.id);
          return (
            <li key={photo.id} role="option" aria-selected={isChosen}>
              <button
                type="button"
                data-photo-id={photo.id}
                aria-label={tileLabel(photo, labels)}
                aria-current={photo.id === currentId ? 'true' : undefined}
                title={photo.original_filename || photo.filename}
                onClick={(event) => choose(event, photo.id)}
                onDoubleClick={() => onOpen(photo.id)}
                onKeyDown={(event) => {
                  if (event.key === 'Enter') { event.preventDefault(); onOpen(photo.id); }
                }}
                className={`relative block aspect-square w-full overflow-hidden rounded-lg border-2 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--ui-accent-strong)] ${isChosen ? 'border-accent-strong ring-2 ring-accent-strong' : 'border-line'}`}
              >
                <PhotoThumb photo={photo} />
                <span className="absolute inset-x-0 top-0 truncate bg-shell py-0.5 pl-1.5 pr-6 text-left text-[11px] text-body">{photo.original_filename || photo.filename}</span>
                {isChosen && (
                  <span className="absolute right-1 top-1 rounded-full bg-accent-strong p-0.5 text-accent-fg"><Check className="h-3.5 w-3.5" /></span>
                )}
              </button>
            </li>
          );
        })}
      </ul>
    </section>
  );
};
