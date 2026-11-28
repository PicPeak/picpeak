/**
 * The panel's filters (issue 2619): film looks as 3D LUTs, at the top of
 * the panel like a profile, applied last on the picture the sliders make.
 * One is chosen at a time, with a strength; the pointer on one shows it on
 * the stage. "Save as filter" bakes the light and colour of the edit into a
 * filter of the studio's (Settings, Editor manages them).
 */
import React, { useCallback, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Button } from '../../components/common';
import { type PhotoEditFilter, photoEditorService } from '../../services/photoEditor.service';
import { EditSlider, Section } from './controls';
import type { EditParams, FilterRef } from './editMath';
import { notify } from './notify';

/** The studio's filters, read once; `reload` after one was added. */
export function useFilters() {
  const [filters, setFilters] = useState<PhotoEditFilter[]>([]);
  const reload = useCallback(() => photoEditorService.listFilters().then(setFilters).catch(() => setFilters([])), []);
  useEffect(() => { void reload(); }, [reload]);
  return { filters, reload };
}

/** A filter's name: ours are translated, the studio's are as named. */
export function useFilterName() {
  const { t } = useTranslation();
  return (filter: Pick<PhotoEditFilter, 'id' | 'name' | 'builtin'>) => (
    filter.builtin ? t(`photoEditor.filters.builtin.${filter.id}`, filter.name) : filter.name
  );
}

interface FilterSectionProps {
  params: EditParams;
  /** The filter chosen (null: none); one step of the history each. */
  onChoose: (filter: FilterRef | null) => void;
  /** The strength moved; `commit` ends the drag. */
  onAmount: (amount: number) => void;
  onCommit: () => void;
  /** The pointer is on a filter (null: on "None"; undefined: it left): the stage shows it. */
  onPreview: (filter: FilterRef | null | undefined) => void;
}

export const FilterSection: React.FC<FilterSectionProps> = ({ params, onChoose, onAmount, onCommit, onPreview }) => {
  const { t } = useTranslation();
  const { filters, reload } = useFilters();
  const nameOf = useFilterName();
  const [lookName, setLookName] = useState('');
  const [saving, setSaving] = useState(false);
  const chosen = params.filter;
  // Hidden built-ins are not offered, unless it is the one this photo has.
  const offered = filters.filter((filter) => !filter.hidden || filter.id === chosen?.id);
  const current = chosen ? filters.find((filter) => filter.id === chosen.id) : undefined;
  const refOf = (filter: PhotoEditFilter): FilterRef => ({
    id: filter.id, lut: filter.lut, amount: chosen?.id === filter.id ? chosen.amount : filter.default_amount,
  });

  const saveLook = async () => {
    const name = lookName.trim();
    if (!name) return;
    setSaving(true);
    try {
      await photoEditorService.saveLook(name, params);
      setLookName('');
      await reload();
      notify.success(t('photoEditor.filters.saved', 'Saved as a filter'));
    } catch (error) {
      notify.failure(error, t('common.error'));
    } finally {
      setSaving(false);
    }
  };

  const option = (key: string, label: string, selected: boolean, ref: FilterRef | null) => (
    <li key={key}>
      <button
        type="button"
        role="radio"
        aria-checked={selected}
        className={`w-full truncate rounded-lg px-2 py-1 text-left text-sm ${selected ? 'tile-selected' : 'text-body hover:bg-hover'}`}
        onPointerEnter={() => onPreview(ref)}
        onPointerLeave={() => onPreview(undefined)}
        onFocus={() => onPreview(ref)}
        onBlur={() => onPreview(undefined)}
        onClick={() => { onPreview(undefined); onChoose(ref); }}
      >
        {label}
      </button>
    </li>
  );

  return (
    <Section title={t('photoEditor.sections.filter', 'Filter')}>
      <ul className="grid grid-cols-2 gap-1" role="radiogroup" aria-label={t('photoEditor.sections.filter', 'Filter')} onPointerLeave={() => onPreview(undefined)}>
        {option('none', t('photoEditor.filters.none', 'None'), !chosen, null)}
        {offered.map((filter) => option(filter.id, nameOf(filter), chosen?.id === filter.id, refOf(filter)))}
      </ul>
      {chosen && current && chosen.lut !== current.lut && (
        <p className="text-xs text-muted">{t('photoEditor.filters.olderVersion', 'This photo keeps the version of the filter it was saved with. Choose the filter again for its current version.')}</p>
      )}
      {chosen && (
        <EditSlider
          id="photo-edit-filter-amount"
          label={t('photoEditor.filters.amount', 'Strength')}
          value={chosen.amount}
          min={0}
          max={100}
          decimals={0}
          step={1}
          coarse={10}
          unit=" %"
          onChange={onAmount}
          onCommit={onCommit}
        />
      )}
      <form className="flex gap-2" onSubmit={(e) => { e.preventDefault(); void saveLook(); }}>
        <input
          value={lookName}
          onChange={(e) => setLookName(e.target.value)}
          maxLength={80}
          placeholder={t('photoEditor.filters.lookName', 'Name of the new filter')}
          aria-label={t('photoEditor.filters.lookName', 'Name of the new filter')}
          className="input min-w-0 flex-1 text-sm"
        />
        <Button type="submit" size="sm" variant="secondary" isLoading={saving} disabled={!lookName.trim()} title={t('photoEditor.filters.saveLookHelp', 'The light and colour of this edit as a filter, for other photos. Crop, turns and detail are not part of it.')}>
          {t('photoEditor.filters.saveLook', 'Save as filter')}
        </Button>
      </form>
    </Section>
  );
};
