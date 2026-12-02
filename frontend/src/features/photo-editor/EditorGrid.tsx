/**
 * The editor's grid (issue 2619), as Lightroom's: every photo of the gallery
 * as a tile with the state of its edit, for choosing many and changing them
 * at once. Click chooses one, Shift a range, Ctrl or ⌘ adds or removes one;
 * a double click (or Enter) opens the photo in the single view.
 *
 * The grid shows every photo, the edited, the not edited or the duplicates.
 * Only what it shows can be chosen: tiles a view hides drop out of the
 * choice, and Select all takes the tiles shown.
 *
 * What a choice can get: a preset, a filter, the settings copied in the
 * single view (the parts asked for), the RAW develop, or the original back.
 * Each goes to the server in parts of BATCH_SIZE photos, one after the
 * other whatever became of the one before; the photos not changed are
 * named, and those whose answer was lost (it may have reached the server)
 * are read again.
 */
import React, { useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Check } from 'lucide-react';
import { Button, Notice, useConfirm } from '../../components/common';
import type { AdminPhoto } from '../../services/photos.service';
import { type PhotoEditPreset, photoEditorService } from '../../services/photoEditor.service';
import { type EditParams, type EditPart, DEFAULT_PARAMS, PARTS, toParams } from './editMath';
import { useFilterName, useFilters } from './FilterSection';
import { BATCH_SIZE } from './limits';
import { COPY_PARTS, type CopyPart, CopyPartNotes, DEFAULT_COPY_PARTS, useCopyPartLabels } from './BatchCopyDialog';
import { presetParts } from './PresetsSection';
import { EDIT_FILTERS, type EditFilter, PhotoThumb, matchesEditFilter, tileLabel, useEditFilterLabels, useStatusLabels } from './PhotoThumb';

interface EditorGridProps {
  eventId: number;
  /** The gallery's photos the editor works on (no videos), in order. */
  photos: AdminPhoto[];
  /** The photo open in the single view: chosen when the grid opens. */
  currentId: number;
  /** Chosen when the grid opens instead (the event page's choice), those of them in the list. */
  initialSelection?: number[];
  /** The settings copied in the single view, if any. */
  clipboard: EditParams | null;
  /** Open a photo in the single view. */
  onOpen: (photoId: number) => void;
  /** These photos' saved edits changed on the server. */
  onChanged: (photoIds: number[]) => void;
  /** A batch on its way: the editor waits for it before it shows a photo again. */
  onWork?: (work: Promise<void>) => void;
}

/**
 * What became of a run: the photos changed (a count), those the server left
 * as they were (skipped), no longer in the gallery (missing), in a part it
 * refused (with why), and in a part whose answer never came (unknown).
 */
type Outcome = {
  done: number; skipped: number[]; missing: number[]; refused: { error: string; ids: number[] }[]; unknown: number[]; total: number;
};
type PartAnswer = { changed: number; skipped: number[]; missing?: number[] };

/** The names shown for a list of photos, at most this many. */
const NAMES_SHOWN = 10;


export const EditorGrid: React.FC<EditorGridProps> = ({ eventId, photos, currentId, initialSelection, clipboard, onOpen, onChanged, onWork }) => {
  const { t } = useTranslation();
  const viewLabels = useEditFilterLabels();
  const confirm = useConfirm();
  const labels = useStatusLabels();
  const nameOf = useFilterName();
  const { filters } = useFilters();
  const [presets, setPresets] = useState<PhotoEditPreset[]>([]);
  useEffect(() => { photoEditorService.listPresets().then(setPresets).catch(() => setPresets([])); }, []);

  const [selected, setSelected] = useState<Set<number>>(() => new Set(initialSelection?.length ? initialSelection : [currentId]));
  const [shownFilter, setShownFilter] = useState<EditFilter>('all');
  const [anchor, setAnchor] = useState<number>(currentId);
  const [presetId, setPresetId] = useState('');
  const [filterId, setFilterId] = useState('');
  const [amount, setAmount] = useState(100);
  const [parts, setParts] = useState<Record<CopyPart, boolean>>(DEFAULT_COPY_PARTS);
  const partLabels = useCopyPartLabels();
  const [progress, setProgress] = useState<{ done: number; total: number } | null>(null);
  const [outcome, setOutcome] = useState<Outcome | null>(null);
  // What the view shows; photos that left the list or the view are no longer chosen.
  const shown = useMemo(() => photos.filter((photo) => matchesEditFilter(photo, shownFilter)), [photos, shownFilter]);
  const ids = useMemo(() => shown.map((photo) => photo.id), [shown]);
  const showOnly = (next: EditFilter) => {
    setShownFilter(next);
    const keep = new Set(photos.filter((photo) => matchesEditFilter(photo, next)).map((photo) => photo.id));
    setSelected((prev) => new Set([...prev].filter((id) => keep.has(id))));
  };
  const chosen = ids.filter((id) => selected.has(id));
  const offeredFilters = filters.filter((filter) => !filter.hidden);

  const choose = (event: React.MouseEvent | React.KeyboardEvent, id: number) => {
    if (event.shiftKey) {
      const to = ids.indexOf(id);
      // An anchor the filter hides starts the range at the tile clicked.
      const from = ids.includes(anchor) ? ids.indexOf(anchor) : to;
      if (from !== ids.indexOf(anchor)) setAnchor(id);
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

  /**
   * Send the chosen photos in parts; the outcome names what was not changed.
   * A part the server refused (it answered with a 4xx, which it does before
   * changing anything) changed nothing; a part without an answer, or with a
   * server error, may have been changed, so its photos are read again.
   */
  const run = (send: (part: number[]) => Promise<PartAnswer>) => {
    const work = runParts(send);
    onWork?.(work);
    return work;
  };
  const runParts = async (send: (part: number[]) => Promise<PartAnswer>) => {
    const targets = [...chosen];
    const result: Outcome = { done: 0, skipped: [], missing: [], refused: [], unknown: [], total: targets.length };
    const changed: number[] = [];
    setOutcome(null);
    try {
      for (let start = 0; start < targets.length; start += BATCH_SIZE) {
        setProgress({ done: start, total: targets.length });
        const part = targets.slice(start, start + BATCH_SIZE);
        try {
          const answer = await send(part);
          const left = new Set([...answer.skipped, ...(answer.missing || [])]);
          result.done += answer.changed;
          result.skipped.push(...answer.skipped);
          result.missing.push(...(answer.missing || []));
          changed.push(...part.filter((id) => !left.has(id)));
        } catch (error) {
          const response = (error as { response?: { status?: number; data?: { error?: string } } }).response;
          if (response && (response.status === undefined || response.status < 500)) {
            result.refused.push({ error: response.data?.error || t('common.error'), ids: part });
          } else {
            result.unknown.push(...part);
          }
        }
      }
    } finally {
      setProgress(null);
      setOutcome(result);
      const reread = [...changed, ...result.unknown];
      if (reread.length) onChanged(reread);
    }
  };
  const copy = (params: EditParams, copied: EditPart[]) => run(async (part) => {
    const answer = await photoEditorService.copyTo(eventId, part, params, copied);
    return { changed: answer.queued, skipped: answer.skipped, missing: answer.missing };
  });

  const applyPreset = () => {
    const preset = presets.find((p) => String(p.id) === presetId);
    if (preset) void copy(toParams(preset.params), presetParts(preset.params));
  };
  const applyFilter = () => {
    const filter = filters.find((f) => f.id === filterId);
    const ref = filter ? { id: filter.id, lut: filter.lut, amount } : null;
    void copy({ ...DEFAULT_PARAMS, filter: ref }, ['filter']);
  };
  const paste = () => {
    const copied = COPY_PARTS.filter((part) => parts[part]);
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
    // Every part: what is left is no edit at all, as a reset of one photo stores.
    if (ok) void copy(DEFAULT_PARAMS, PARTS);
  };

  const busy = progress !== null;
  const none = chosen.length === 0 || busy;
  const nameById = new Map(photos.map((photo) => [photo.id, photo.original_filename || photo.filename]));
  const namesOf = (list: number[]) => {
    const shown = list.slice(0, NAMES_SHOWN).map((id) => nameById.get(id) || `#${id}`).join(', ');
    return list.length > NAMES_SHOWN
      ? t('photoEditor.grid.andMore', { names: shown, count: list.length - NAMES_SHOWN, defaultValue: '{{names}} and {{count}} more' })
      : shown;
  };
  const rawCount = shown.filter((photo) => selected.has(photo.id) && photo.is_raw).length;

  return (
    <section className="flex min-h-0 flex-1 flex-col" aria-label={t('photoEditor.grid.label', 'All photos')}>
      <div className="flex flex-wrap items-center gap-2 border-b border-line bg-shell px-4 py-2 text-sm">
        <select className="input w-auto py-1 text-sm" value={shownFilter} disabled={busy} onChange={(e) => showOnly(e.target.value as EditFilter)} aria-label={t('photoEditor.editFilter.label', 'Show')}>
          {EDIT_FILTERS.map((option) => <option key={option} value={option}>{viewLabels[option]}</option>)}
        </select>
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
        {COPY_PARTS.map((part) => (
          <label key={part} className="flex items-center gap-1 text-body">
            <input type="checkbox" checked={parts[part]} onChange={(e) => setParts((prev) => ({ ...prev, [part]: e.target.checked }))} className="h-4 w-4 accent-[var(--ui-accent-strong)]" />
            {partLabels[part]}
          </label>
        ))}
        <Button size="sm" variant="secondary" disabled={none || !clipboard || !COPY_PARTS.some((part) => parts[part])} title={clipboard ? undefined : t('photoEditor.grid.nothingCopied', 'Copy the settings of a photo first (Copy settings in the single view).')} onClick={paste}>
          {t('photoEditor.grid.paste', 'Paste settings')}
        </Button>
        <span className="mx-1 h-5 w-px bg-line" aria-hidden="true" />
        <Button size="sm" variant="ghost" disabled={none || rawCount === 0} onClick={() => void develop()}>{t('photoEditor.grid.develop', { count: rawCount, defaultValue: 'Develop RAW ({{count}})' })}</Button>
        <Button size="sm" variant="ghost" disabled={none} onClick={() => void reset()}>{t('photoEditor.actions.reset', 'Reset to original')}</Button>
      </div>
      {(parts.masks || parts.retouch) && <div className="px-4 pt-3"><CopyPartNotes parts={parts} /></div>}
      {(progress || outcome) && (
        <div className="px-4 pt-3">
          {progress ? (
            <p role="status" className="text-sm text-muted">{t('photoEditor.grid.progress', { done: progress.done, total: progress.total, defaultValue: 'Working… {{done}} of {{total}}' })}</p>
          ) : outcome && (
            <Notice tone={outcome.refused.length || outcome.unknown.length ? 'danger' : outcome.skipped.length || outcome.missing.length ? 'warning' : 'success'} size="sm">
              <p>{t('photoEditor.grid.done', { count: outcome.done, total: outcome.total, defaultValue: '{{count}} of {{total}} photos changed. Previews update in the background.' })}</p>
              {outcome.skipped.length > 0 && (
                <p>{t('photoEditor.grid.skipped', { names: namesOf(outcome.skipped), defaultValue: 'Not changed: {{names}}' })}</p>
              )}
              {outcome.missing.length > 0 && (
                <p>{t('photoEditor.grid.missing', { names: namesOf(outcome.missing), defaultValue: 'No longer in the gallery: {{names}}' })}</p>
              )}
              {outcome.refused.map((part) => (
                <p key={part.ids[0]}>{t('photoEditor.grid.refused', { error: part.error, names: namesOf(part.ids), defaultValue: '{{error}}: {{names}} not changed' })}</p>
              ))}
              {outcome.unknown.length > 0 && (
                <p>{t('photoEditor.grid.unknown', {
                  count: outcome.unknown.length, names: namesOf(outcome.unknown),
                  defaultValue: 'No answer for {{count}} photos ({{names}}): they may have been changed. Their state is read again.',
                })}</p>
              )}
            </Notice>
          )}
        </div>
      )}
      <ul className="grid min-h-0 flex-1 auto-rows-min grid-cols-[repeat(auto-fill,minmax(9rem,1fr))] gap-2 overflow-y-auto p-4" aria-label={t('photoEditor.grid.photos', 'Photos')} aria-multiselectable="true" role="listbox">
        {shown.map((photo) => {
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
