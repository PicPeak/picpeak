/**
 * The photo editor's adjustments panel (issue 2619): crop and rotate, light,
 * colour, detail, camera RAW, presets.
 */
import React from 'react';
import { useTranslation } from 'react-i18next';
import { ArrowLeftRight, Crop, FlipHorizontal2, FlipVertical2, RotateCcw, RotateCw, Wand2 } from 'lucide-react';
import { Button, Switch } from '../../components/common';
import { ASPECTS } from './aspects';
import { EditSlider, Section, curvedScale } from './controls';
import { type EditParams, type FilterRef, type SliderKey, DEFAULT_PARAMS, GEOMETRY_KEYS, SLIDERS, STRAIGHTEN_MAX, isIdentity } from './editMath';
import { FilterSection } from './FilterSection';
import { type Clipping, HistogramPanel } from './HistogramPanel';
import { PresetsSection, presetParts } from './PresetsSection';
import { RawSection } from './RawSection';
import { MasksSection } from './MasksSection';
import { RetouchSection } from './RetouchSection';
import type { LocalTools } from './useLocalTools';
import type { PhotoEditSession } from './usePhotoEditSession';

const LIGHT: SliderKey[] = ['exposure', 'contrast', 'highlights', 'shadows', 'whites', 'blacks'];
const COLOUR: SliderKey[] = ['temperature', 'tint', 'vibrance', 'saturation'];
const DETAIL: SliderKey[] = ['clarity', 'sharpen'];
const RAW: SliderKey[] = ['nr'];

// What an arrow key and Shift+arrow move a slider by; exposure is in EV.
const STEPS: Partial<Record<SliderKey, { step: number; coarse: number; unit: string }>> = { exposure: { step: 0.05, coarse: 0.25, unit: ' EV' } };
const DEFAULT_STEPS = { step: 1, coarse: 10, unit: '' };
// Straighten: the angles up to this take half of the track either way.
const STRAIGHTEN_SCALE = curvedScale(STRAIGHTEN_MAX, 10);

const changed = (params: EditParams, keys: ReadonlyArray<keyof EditParams>) => (
  keys.some((key) => (key === 'crop' ? params.crop !== null : params[key] !== DEFAULT_PARAMS[key]))
);

interface EditorPanelProps {
  eventId: number;
  session: PhotoEditSession;
  cropMode: boolean;
  onCropMode: (on: boolean) => void;
  /** The aspect chip shown as chosen, and picking one. */
  aspect: string;
  onAspect: (id: string) => void;
  onSwapAspect: () => void;
  onAuto: () => void;
  /** The straighten slider is being moved: the crop overlay shows its finer grid. */
  onStraightening: (active: boolean) => void;
  /** RAW photos were queued for a develop: the photo rows are stale. */
  onChanged: () => void;
  /** What the stage shows (the working edit, or a preset being tried), for the histogram. */
  shownParams: EditParams;
  /** A preset to try on the stage while the pointer is on it; null ends it. */
  onPreview: (params: EditParams | null) => void;
  /** A filter to try on the stage (null: none); undefined ends it. */
  onPreviewFilter: (filter: FilterRef | null | undefined) => void;
  clipping: Clipping;
  onClipping: (clipping: Clipping) => void;
  /** Guests' markings on the photo, listed above the controls while they are shown. */
  markingsList: React.ReactNode;
  /** The local tools: the masks and the retouch sections drive them. */
  tools: LocalTools;
}

export const EditorPanel: React.FC<EditorPanelProps> = ({
  eventId, session, cropMode, onCropMode, aspect, onAspect, onSwapAspect, onAuto, onStraightening, onChanged, shownParams, onPreview, onPreviewFilter,
  clipping, onClipping, markingsList, tools,
}) => {
  const { t } = useTranslation();
  const { params, ready, raw, backend, edit } = session;
  const commit = () => edit({ type: 'commit' });
  const reset = (keys: ReadonlyArray<keyof EditParams>) => () => edit({ type: 'resetKeys', keys: [...keys] });

  const slider = (key: SliderKey) => {
    const [min, max, decimals] = SLIDERS[key];
    const { step, coarse, unit } = STEPS[key] ?? DEFAULT_STEPS;
    return (
      <EditSlider
        key={key}
        id={`photo-edit-${key}`}
        label={t(`photoEditor.sliders.${key}`)}
        value={params[key]}
        min={min}
        max={max}
        decimals={decimals}
        step={step}
        coarse={coarse}
        unit={unit}
        onChange={(value) => edit({ type: 'slider', key, value })}
        onCommit={commit}
      />
    );
  };

  // The chips are a radio group: one tab stop, the arrows move and choose.
  const aspectKey = (event: React.KeyboardEvent<HTMLButtonElement>, index: number) => {
    const step = ['ArrowRight', 'ArrowDown'].includes(event.key) ? 1 : ['ArrowLeft', 'ArrowUp'].includes(event.key) ? -1 : 0;
    if (!step) return;
    event.preventDefault();
    event.stopPropagation();
    const next = ASPECTS[(index + step + ASPECTS.length) % ASPECTS.length];
    onAspect(next.id);
    (event.currentTarget.parentElement?.children[ASPECTS.indexOf(next)] as HTMLElement | undefined)?.focus();
  };

  return (
    <aside className="w-full lg:w-80 shrink-0 min-h-0 max-h-[45%] lg:max-h-none overflow-y-auto border-t border-line bg-shell p-4 lg:border-l lg:border-t-0" aria-label={t('photoEditor.panel', 'Adjustments')}>
      {markingsList}
      <HistogramPanel session={session} params={shownParams} clipping={clipping} onClipping={onClipping} />
      <fieldset disabled={!ready} className="mt-4 space-y-4 min-w-0 disabled:opacity-60">
        <Section
          title={t('photoEditor.sections.crop', 'Crop and rotate')}
          onReset={reset(GEOMETRY_KEYS)}
          changed={changed(params, GEOMETRY_KEYS)}
          action={<Button size="sm" variant={cropMode ? 'secondary' : 'ghost'} aria-pressed={cropMode} leftIcon={<Crop className="w-4 h-4" />} onClick={() => onCropMode(!cropMode)}>{cropMode ? t('photoEditor.crop.done', 'Done') : t('photoEditor.crop.start', 'Crop')}</Button>}
        >
          <div className="flex flex-wrap gap-1" role="radiogroup" aria-label={t('photoEditor.crop.aspect', 'Aspect ratio')}>
            {ASPECTS.map((a, index) => (
              <button
                key={a.id}
                type="button"
                role="radio"
                aria-checked={aspect === a.id}
                tabIndex={aspect === a.id ? 0 : -1}
                onClick={() => onAspect(a.id)}
                onKeyDown={(event) => aspectKey(event, index)}
                className={`rounded-lg px-2 py-1 text-xs ${aspect === a.id ? 'tile-selected' : 'border border-line text-body hover:bg-hover'}`}
              >
                {a.id === 'free' ? t('photoEditor.crop.free', 'Free') : a.id === 'original' ? t('photoEditor.crop.original', 'Original') : a.id}
              </button>
            ))}
          </div>
          <div onPointerDown={() => onStraightening(true)} onPointerUp={() => onStraightening(false)} onFocus={() => onStraightening(true)} onBlur={() => onStraightening(false)}>
            <EditSlider
              id="photo-edit-straighten"
              label={t('photoEditor.sliders.straighten', 'Straighten')}
              value={params.straighten}
              min={-STRAIGHTEN_MAX}
              max={STRAIGHTEN_MAX}
              decimals={1}
              step={0.1}
              coarse={1}
              unit="°"
              scale={STRAIGHTEN_SCALE}
              onChange={(value) => edit({ type: 'straighten', value })}
              onCommit={commit}
            />
          </div>
          <div className="flex flex-wrap gap-1">
            <Button size="icon-sm" variant="ghost" aria-label={t('photoEditor.crop.rotateLeft', 'Rotate left')} title={t('photoEditor.crop.rotateLeft', 'Rotate left')} onClick={() => edit({ type: 'rotate', direction: -1 })}><RotateCcw className="w-4 h-4" /></Button>
            <Button size="icon-sm" variant="ghost" aria-label={t('photoEditor.crop.rotateRight', 'Rotate right')} title={t('photoEditor.crop.rotateRight', 'Rotate right')} onClick={() => edit({ type: 'rotate', direction: 1 })}><RotateCw className="w-4 h-4" /></Button>
            <Button size="icon-sm" variant="ghost" aria-label={t('photoEditor.crop.flipH', 'Flip horizontally')} title={t('photoEditor.crop.flipH', 'Flip horizontally')} onClick={() => edit({ type: 'flip', axis: 'h' })}><FlipHorizontal2 className="w-4 h-4" /></Button>
            <Button size="icon-sm" variant="ghost" aria-label={t('photoEditor.crop.flipV', 'Flip vertically')} title={t('photoEditor.crop.flipV', 'Flip vertically')} onClick={() => edit({ type: 'flip', axis: 'v' })}><FlipVertical2 className="w-4 h-4" /></Button>
            <Button size="icon-sm" variant="ghost" aria-label={t('photoEditor.crop.swap', 'Swap portrait and landscape')} title={t('photoEditor.crop.swap', 'Swap portrait and landscape')} onClick={onSwapAspect}><ArrowLeftRight className="w-4 h-4" /></Button>
            {params.crop && <Button size="sm" variant="ghost" onClick={() => edit({ type: 'crop', crop: null })}>{t('photoEditor.crop.clear', 'Clear crop')}</Button>}
          </div>
        </Section>

        <Section
          title={t('photoEditor.sections.light', 'Light')}
          onReset={reset(LIGHT)}
          changed={changed(params, LIGHT)}
          action={<Button size="sm" variant="ghost" leftIcon={<Wand2 className="w-4 h-4" />} onClick={onAuto}>{t('photoEditor.actions.auto', 'Auto')}</Button>}
        >
          {LIGHT.map(slider)}
        </Section>

        <Section title={t('photoEditor.sections.colour', 'Colour')} onReset={reset([...COLOUR, 'bw'])} changed={changed(params, [...COLOUR, 'bw'])}>
          {COLOUR.map(slider)}
          <Switch checked={params.bw} onChange={(value) => edit({ type: 'bw', value })} label={t('photoEditor.sliders.bw', 'Black & white')} size="sm" />
        </Section>

        <Section title={t('photoEditor.sections.detail', 'Detail')} onReset={reset(DETAIL)} changed={changed(params, DETAIL)}>
          {DETAIL.map(slider)}
          {(backend === 'canvas' || backend === 'webgl') && <p className="text-xs text-muted">{t('photoEditor.detailNoPreview', 'This browser shows clarity and sharpening only in the saved photo.')}</p>}
        </Section>

        <MasksSection params={params} edit={edit} tools={tools} backend={backend} />
        <RetouchSection params={params} edit={edit} tools={tools} />

        {raw && (
          <RawSection eventId={eventId} onChanged={onChanged} onDeveloped={session.takeServerState} onReset={reset(RAW)} changed={changed(params, RAW)}>
            {RAW.map(slider)}
          </RawSection>
        )}

        <PresetsSection params={params} onApply={(preset) => edit({ type: 'apply', params: preset, parts: presetParts(preset) })} onPreview={onPreview} />

        <div className="border-t border-line pt-4">
          <Button size="sm" variant="ghost" leftIcon={<RotateCcw className="w-4 h-4" />} onClick={() => edit({ type: 'resetAll' })} disabled={isIdentity(params)}>
            {t('photoEditor.actions.reset', 'Reset to original')}
          </Button>
        </div>

        {/* At the very bottom (the maintainer's choice): the look of the picture the sliders make. */}
        <FilterSection
          params={params}
          onChoose={(filter) => edit({ type: 'filter', filter })}
          onAmount={(amount) => edit({ type: 'filterAmount', amount })}
          onCommit={commit}
          onPreview={onPreviewFilter}
        />
      </fieldset>
    </aside>
  );
};
