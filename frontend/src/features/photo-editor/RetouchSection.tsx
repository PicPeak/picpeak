/**
 * The panel's retouch (issue 2619, round 5): spot removal (heal or clone,
 * with the size, feather and opacity a new spot takes or the picked one has)
 * and red-eye (pupil size, darken). Spots and eyes belong to one photo: they
 * never go into a preset, and a batch copy takes them only when asked.
 */
import React from 'react';
import { useTranslation } from 'react-i18next';
import { Eye as EyeIcon, Sparkles, Trash2 } from 'lucide-react';
import { Button } from '../../components/common';
import { EditSlider, Section } from './controls';
import { CAPS, RANGES, type RedEye, type Spot } from './editLocal';
import { type EditParams, DEFAULT_PARAMS } from './editMath';
import type { EditAction } from './editorState';
import type { LocalTools } from './useLocalTools';

interface RetouchSectionProps {
  params: EditParams;
  edit: (action: EditAction | { type: 'commit' }) => void;
  tools: LocalTools;
}

const percent = (v: number) => Math.round(v * 1000) / 10;
const fraction = (v: number) => Math.round(v * 10) / 10000;

export const RetouchSection: React.FC<RetouchSectionProps> = ({ params, edit, tools }) => {
  const { t } = useTranslation();
  const { tool, choose, picked, setPicked, spot, setSpot, eye, setEye } = tools;
  const commit = () => edit({ type: 'commit' });
  const pickedSpot = picked?.kind === 'spot' ? params.spots[picked.index] ?? null : null;
  const pickedEye = picked?.kind === 'eye' ? params.redEye[picked.index] ?? null : null;
  const changeSpot = (patch: Partial<Spot>, gesture?: string) => {
    if (!picked || !pickedSpot) return;
    edit({ type: 'spots', spots: params.spots.map((s, i) => (i === picked.index ? { ...s, ...patch } : s)), gesture: gesture && `${picked.index}:${gesture}` });
  };
  const changeEye = (patch: Partial<RedEye>, gesture?: string) => {
    if (!picked || !pickedEye) return;
    edit({ type: 'redEye', redEye: params.redEye.map((e, i) => (i === picked.index ? { ...e, ...patch } : e)), gesture: gesture && `${picked.index}:${gesture}` });
  };
  // What a slider shows and moves: the picked spot or eye, else what the next one takes.
  const spotNow = pickedSpot ?? { kind: spot.kind, radius: spot.size, feather: spot.feather, opacity: spot.opacity };
  const eyeNow = pickedEye ?? { radius: eye.size, pupil: eye.pupil, darken: eye.darken };

  return (
    <Section
      title={t('photoEditor.sections.retouch', 'Retouch')}
      onReset={() => { edit({ type: 'apply', params: DEFAULT_PARAMS, parts: ['retouch'] }); setPicked(null); }}
      changed={params.spots.length > 0 || params.redEye.length > 0}
    >
      <div className="flex flex-wrap gap-1">
        <Button size="sm" variant={tool === 'spot' ? 'secondary' : 'ghost'} aria-pressed={tool === 'spot'} leftIcon={<Sparkles className="h-4 w-4" />} title={`${t('photoEditor.retouch.spot', 'Spot removal')} (Q)`} onClick={() => choose('spot')}>
          {t('photoEditor.retouch.spot', 'Spot removal')}
        </Button>
        <Button size="sm" variant={tool === 'redeye' ? 'secondary' : 'ghost'} aria-pressed={tool === 'redeye'} leftIcon={<EyeIcon className="h-4 w-4" />} onClick={() => choose('redeye')}>
          {t('photoEditor.retouch.redEye', 'Red eye')}
        </Button>
      </div>

      {tool === 'spot' && (
        <div className="space-y-2">
          <div className="flex gap-1" role="radiogroup" aria-label={t('photoEditor.retouch.kind', 'Heal or clone')}>
            {(['heal', 'clone'] as const).map((kind) => (
              <button
                key={kind}
                type="button"
                role="radio"
                aria-checked={spotNow.kind === kind}
                onClick={() => (pickedSpot ? changeSpot({ kind }) : setSpot({ ...spot, kind }))}
                className={`rounded-lg px-2 py-1 text-xs ${spotNow.kind === kind ? 'tile-selected' : 'border border-line text-body hover:bg-hover'}`}
              >
                {kind === 'heal' ? t('photoEditor.retouch.heal', 'Heal') : t('photoEditor.retouch.clone', 'Clone')}
              </button>
            ))}
          </div>
          <EditSlider id="photo-edit-spot-size" label={t('photoEditor.masks.size', 'Size')} value={percent(spotNow.radius)} min={percent(RANGES.spotRadius[0])} max={percent(RANGES.spotRadius[1])} decimals={1} step={0.1} coarse={1} unit=" %"
            onChange={(value) => (pickedSpot ? changeSpot({ radius: fraction(value) }, 'radius') : setSpot({ ...spot, size: fraction(value) }))} onCommit={commit} />
          <EditSlider id="photo-edit-spot-feather" label={t('photoEditor.masks.feather', 'Feather')} value={spotNow.feather} min={0} max={100} decimals={0} step={1} coarse={10}
            onChange={(value) => (pickedSpot ? changeSpot({ feather: value }, 'feather') : setSpot({ ...spot, feather: value }))} onCommit={commit} />
          <EditSlider id="photo-edit-spot-opacity" label={t('photoEditor.retouch.opacity', 'Opacity')} value={spotNow.opacity} min={1} max={100} decimals={0} step={1} coarse={10} unit=" %"
            onChange={(value) => (pickedSpot ? changeSpot({ opacity: Math.max(1, value) }, 'opacity') : setSpot({ ...spot, opacity: Math.max(1, value) }))} onCommit={commit} />
          <p className="text-xs text-muted">{t('photoEditor.retouch.spotHelp', 'Click a spot or paint over a wire; the source is picked for you and can be dragged elsewhere (dashed). Delete removes the spot picked.')}</p>
          {pickedSpot && (
            <Button size="sm" variant="ghost" leftIcon={<Trash2 className="h-4 w-4" />} onClick={() => { edit({ type: 'spots', spots: params.spots.filter((_, i) => i !== picked!.index) }); setPicked(null); }}>
              {t('photoEditor.retouch.deleteSpot', 'Delete this spot')}
            </Button>
          )}
        </div>
      )}

      {tool === 'redeye' && (
        <div className="space-y-2">
          <EditSlider id="photo-edit-eye-size" label={t('photoEditor.masks.size', 'Size')} value={percent(eyeNow.radius)} min={percent(RANGES.eyeRadius[0])} max={percent(RANGES.eyeRadius[1])} decimals={1} step={0.1} coarse={1} unit=" %"
            onChange={(value) => (pickedEye ? changeEye({ radius: fraction(value) }, 'radius') : setEye({ ...eye, size: fraction(value) }))} onCommit={commit} />
          <EditSlider id="photo-edit-eye-pupil" label={t('photoEditor.retouch.pupil', 'Pupil size')} value={eyeNow.pupil} min={10} max={100} decimals={0} step={1} coarse={10} unit=" %"
            onChange={(value) => (pickedEye ? changeEye({ pupil: Math.max(10, value) }, 'pupil') : setEye({ ...eye, pupil: Math.max(10, value) }))} onCommit={commit} />
          <EditSlider id="photo-edit-eye-darken" label={t('photoEditor.retouch.darken', 'Darken')} value={eyeNow.darken} min={0} max={100} decimals={0} step={1} coarse={10} unit=" %"
            onChange={(value) => (pickedEye ? changeEye({ darken: value }, 'darken') : setEye({ ...eye, darken: value }))} onCommit={commit} />
          <p className="text-xs text-muted">{t('photoEditor.retouch.eyeHelp', 'Click a red pupil, or drag a circle over it. Only red inside the pupil changes.')}</p>
          {pickedEye && (
            <Button size="sm" variant="ghost" leftIcon={<Trash2 className="h-4 w-4" />} onClick={() => { edit({ type: 'redEye', redEye: params.redEye.filter((_, i) => i !== picked!.index) }); setPicked(null); }}>
              {t('photoEditor.retouch.deleteEye', 'Delete this red eye')}
            </Button>
          )}
        </div>
      )}

      {(params.spots.length > 0 || params.redEye.length > 0) && (
        <p className="text-xs text-muted">
          {t('photoEditor.retouch.count', { spots: params.spots.length, eyes: params.redEye.length, maxSpots: CAPS.spots, defaultValue: '{{spots}} of {{maxSpots}} spots, {{eyes}} red eyes' })}
        </p>
      )}
    </Section>
  );
};
