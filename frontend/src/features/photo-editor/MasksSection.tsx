/**
 * The panel's masks (issue 2619, round 5), as Lightroom's: a new brush mask,
 * linear or radial gradient; the list (choose, rename, hide, duplicate,
 * invert, delete); the chosen mask's own sliders and its amount; the brush's
 * size, feather, flow and eraser; and the red overlay (O).
 */
import React, { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Brush, Circle, Copy, Eraser, Eye, EyeOff, FlipVertical2, Layers, Pencil, Slash, Trash2 } from 'lucide-react';
import { Button, Switch } from '../../components/common';
import { EditSlider, Section } from './controls';
import { type LocalKey, type Mask, CAPS, LOCAL_KEYS, LOCAL_SLIDERS, RANGES } from './editLocal';
import { type EditParams, DEFAULT_PARAMS } from './editMath';
import type { EditAction } from './editorState';
import { type LocalTools, newMask } from './useLocalTools';

interface MasksSectionProps {
  params: EditParams;
  edit: (action: EditAction | { type: 'commit' }) => void;
  tools: LocalTools;
  /** What draws the preview: masks are shown on every backend; clarity needs the detail texture. */
  backend: string | null;
}

const TOOLS = [
  { tool: 'brush', icon: Brush, key: 'K' },
  { tool: 'linear', icon: Slash, key: 'M' },
  { tool: 'radial', icon: Circle, key: '⇧M' },
] as const;
const percent = (v: number) => Math.round(v * 1000) / 10;

export const MasksSection: React.FC<MasksSectionProps> = ({ params, edit, tools, backend }) => {
  const { t } = useTranslation();
  const { tool, choose, maskId, setMaskId, overlay, setOverlay, brush, setBrush } = tools;
  const [renaming, setRenaming] = useState<{ id: string; name: string } | null>(null);
  const masks = params.masks;
  const mask = masks.find((m) => m.id === maskId) ?? null;
  const commit = () => edit({ type: 'commit' });
  const setMasks = (next: Mask[], gesture?: string) => edit({ type: 'masks', masks: next, gesture });
  const change = (m: Mask, patch: Partial<Mask>, gesture?: string) => setMasks(masks.map((o) => (o.id === m.id ? { ...o, ...patch } : o)), gesture);
  const full = masks.length >= CAPS.masks;
  const toolLabel = (which: (typeof TOOLS)[number]['tool']) => ({
    brush: t('photoEditor.masks.brush', 'Brush'),
    linear: t('photoEditor.masks.linear', 'Linear gradient'),
    radial: t('photoEditor.masks.radial', 'Radial gradient'),
  }[which]);
  const duplicate = (m: Mask) => {
    if (full) return;
    const copy: Mask = {
      ...(JSON.parse(JSON.stringify(m)) as Mask),
      id: newMask(m.kind, masks, m.name).id,
      name: t('photoEditor.masks.copyName', { name: m.name, defaultValue: '{{name}} copy' }).slice(0, CAPS.name),
    };
    const at = masks.indexOf(m);
    setMasks([...masks.slice(0, at + 1), copy, ...masks.slice(at + 1)]);
    setMaskId(copy.id);
  };
  const remove = (m: Mask) => {
    setMasks(masks.filter((o) => o.id !== m.id));
    if (maskId === m.id) setMaskId(null);
  };
  const finishRename = () => {
    if (!renaming) return;
    const name = renaming.name.trim().slice(0, CAPS.name);
    const target = masks.find((m) => m.id === renaming.id);
    if (target && name && name !== target.name) change(target, { name });
    setRenaming(null);
  };

  const slider = (m: Mask, key: LocalKey) => {
    const [min, max, decimals] = LOCAL_SLIDERS[key];
    return (
      <EditSlider
        key={key}
        id={`photo-edit-mask-${key}`}
        label={t(`photoEditor.sliders.${key}`)}
        value={m.adjust[key]}
        min={min}
        max={max}
        decimals={decimals}
        step={key === 'exposure' ? 0.05 : 1}
        coarse={key === 'exposure' ? 0.25 : 10}
        unit={key === 'exposure' ? ' EV' : ''}
        onChange={(value) => change(m, { adjust: { ...m.adjust, [key]: value } }, `${m.id}:${key}`)}
        onCommit={commit}
      />
    );
  };

  return (
    <Section
      title={t('photoEditor.sections.masks', 'Masks')}
      onReset={() => { edit({ type: 'apply', params: DEFAULT_PARAMS, parts: ['masks'] }); setMaskId(null); }}
      changed={masks.length > 0}
    >
      <div className="flex flex-wrap gap-1" role="group" aria-label={t('photoEditor.masks.add', 'New mask')}>
        {TOOLS.map(({ tool: which, icon: Icon, key }) => (
          <Button
            key={which}
            size="sm"
            variant={tool === which ? 'secondary' : 'ghost'}
            aria-pressed={tool === which}
            disabled={full && !(which === 'brush' && mask?.kind === 'brush')}
            leftIcon={<Icon className="h-4 w-4" />}
            title={`${toolLabel(which)} (${key})`}
            onClick={() => {
              // A new gradient starts unchosen; the brush paints the brush mask chosen, or a new one.
              if (which !== 'brush' || mask?.kind !== 'brush') setMaskId(null);
              choose(which);
            }}
          >
            {toolLabel(which)}
          </Button>
        ))}
      </div>
      {full && <p className="text-xs text-muted">{t('photoEditor.masks.full', { count: CAPS.masks, defaultValue: 'At most {{count}} masks a photo.' })}</p>}

      {masks.length > 0 && (
        <ul className="space-y-1" aria-label={t('photoEditor.masks.list', 'Masks of this photo')}>
          {masks.map((m) => {
            const chosen = m.id === maskId;
            const KindIcon = m.kind === 'brush' ? Brush : m.kind === 'linear' ? Slash : Circle;
            return (
              <li key={m.id} className={`flex items-center gap-1 rounded-md px-1 ${chosen ? 'bg-accent-soft' : ''}`}>
                <KindIcon className="h-3.5 w-3.5 shrink-0 text-muted" aria-hidden="true" />
                {renaming?.id === m.id ? (
                  <input
                    autoFocus
                    className="input min-w-0 flex-1 py-0.5 text-sm"
                    value={renaming.name}
                    maxLength={CAPS.name}
                    aria-label={t('photoEditor.masks.renameField', { name: m.name, defaultValue: 'New name for {{name}}' })}
                    onChange={(e) => setRenaming({ id: m.id, name: e.target.value })}
                    onBlur={finishRename}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') { e.preventDefault(); finishRename(); }
                      if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); setRenaming(null); }
                    }}
                  />
                ) : (
                  <button
                    type="button"
                    aria-pressed={chosen}
                    onClick={() => {
                      setMaskId(chosen ? null : m.id);
                      if (!chosen) choose(m.kind === 'brush' ? (tool === 'brush' ? null : 'brush') : (tool === m.kind ? null : m.kind));
                    }}
                    onDoubleClick={() => setRenaming({ id: m.id, name: m.name })}
                    className={`min-w-0 flex-1 truncate py-1 text-left text-sm ${m.hidden ? 'text-muted line-through' : 'text-heading'}`}
                  >
                    {m.name}{m.invert ? ` (${t('photoEditor.masks.inverted', 'inverted')})` : ''}
                  </button>
                )}
                <Button size="icon-sm" variant="ghost" aria-pressed={m.hidden} aria-label={m.hidden ? t('photoEditor.masks.show', { name: m.name, defaultValue: 'Show {{name}}' }) : t('photoEditor.masks.hide', { name: m.name, defaultValue: 'Hide {{name}}' })} title={m.hidden ? t('photoEditor.masks.show', { name: m.name, defaultValue: 'Show {{name}}' }) : t('photoEditor.masks.hide', { name: m.name, defaultValue: 'Hide {{name}}' })} onClick={() => change(m, { hidden: !m.hidden })}>{m.hidden ? <EyeOff className="h-3.5 w-3.5" /> : <Eye className="h-3.5 w-3.5" />}</Button>
                {/* The rest for the mask chosen only: the names of the others stay readable. */}
                {chosen && (
                  <>
                    <Button size="icon-sm" variant="ghost" aria-label={t('photoEditor.masks.rename', { name: m.name, defaultValue: 'Rename {{name}}' })} title={t('photoEditor.masks.rename', { name: m.name, defaultValue: 'Rename {{name}}' })} onClick={() => setRenaming({ id: m.id, name: m.name })}><Pencil className="h-3.5 w-3.5" /></Button>
                    <Button size="icon-sm" variant="ghost" aria-pressed={m.invert} aria-label={t('photoEditor.masks.invert', { name: m.name, defaultValue: 'Invert {{name}}' })} title={t('photoEditor.masks.invert', { name: m.name, defaultValue: 'Invert {{name}}' })} onClick={() => change(m, { invert: !m.invert })}><FlipVertical2 className="h-3.5 w-3.5" /></Button>
                    <Button size="icon-sm" variant="ghost" disabled={full} aria-label={t('photoEditor.masks.duplicate', { name: m.name, defaultValue: 'Duplicate {{name}}' })} title={t('photoEditor.masks.duplicate', { name: m.name, defaultValue: 'Duplicate {{name}}' })} onClick={() => duplicate(m)}><Copy className="h-3.5 w-3.5" /></Button>
                    <Button size="icon-sm" variant="ghost" aria-label={t('photoEditor.masks.delete', { name: m.name, defaultValue: 'Delete {{name}}' })} title={t('photoEditor.masks.delete', { name: m.name, defaultValue: 'Delete {{name}}' })} onClick={() => remove(m)}><Trash2 className="h-3.5 w-3.5" /></Button>
                  </>
                )}
              </li>
            );
          })}
        </ul>
      )}

      {masks.length > 0 && (
        <Switch checked={overlay} onChange={setOverlay} label={t('photoEditor.masks.overlay', 'Show the mask overlay (O)')} size="sm" />
      )}

      {tool === 'brush' && (
        <div className="space-y-2 rounded-lg border border-line p-2" aria-label={t('photoEditor.masks.brushSettings', 'Brush')}>
          <EditSlider id="photo-edit-brush-size" label={t('photoEditor.masks.size', 'Size')} value={percent(brush.size)} min={percent(RANGES.brushRadius[0])} max={20} decimals={1} step={0.1} coarse={1} unit=" %"
            onChange={(value) => setBrush({ ...brush, size: Math.round(value * 10) / 1000 })} onCommit={() => {}} />
          <EditSlider id="photo-edit-brush-feather" label={t('photoEditor.masks.feather', 'Feather')} value={brush.feather} min={0} max={100} decimals={0} step={1} coarse={10}
            onChange={(value) => setBrush({ ...brush, feather: value })} onCommit={() => {}} />
          <EditSlider id="photo-edit-brush-flow" label={t('photoEditor.masks.flow', 'Flow')} value={brush.flow} min={1} max={100} decimals={0} step={1} coarse={10}
            onChange={(value) => setBrush({ ...brush, flow: Math.max(1, value) })} onCommit={() => {}} />
          <Button size="sm" variant={brush.erase ? 'secondary' : 'ghost'} aria-pressed={brush.erase} leftIcon={<Eraser className="h-4 w-4" />} onClick={() => setBrush({ ...brush, erase: !brush.erase })}>
            {t('photoEditor.masks.erase', 'Erase')}
          </Button>
          <p className="text-xs text-muted">{t('photoEditor.masks.brushHelp', 'Shift draws a straight line, Alt erases while held.')}</p>
        </div>
      )}

      {mask && (
        <div className="space-y-2" aria-label={t('photoEditor.masks.settingsOf', { name: mask.name, defaultValue: 'Settings of {{name}}' })}>
          <p className="flex items-center gap-1 text-xs font-medium text-heading"><Layers className="h-3.5 w-3.5" aria-hidden="true" />{mask.name}</p>
          <EditSlider id="photo-edit-mask-amount" label={t('photoEditor.masks.amount', 'Amount')} value={mask.amount} min={0} max={100} decimals={0} step={1} coarse={10} unit=" %"
            onChange={(value) => change(mask, { amount: value }, `${mask.id}:amount`)} onCommit={commit} />
          {mask.kind === 'radial' && mask.radial && (
            <EditSlider id="photo-edit-mask-feather" label={t('photoEditor.masks.feather', 'Feather')} value={mask.radial.feather} min={0} max={100} decimals={0} step={1} coarse={10}
              onChange={(value) => change(mask, { radial: { ...mask.radial!, feather: value } }, `${mask.id}:feather`)} onCommit={commit} />
          )}
          {LOCAL_KEYS.map((key) => slider(mask, key))}
          {backend === 'webgl' || backend === 'canvas' ? <p className="text-xs text-muted">{t('photoEditor.masks.noDetail', 'This browser shows a mask’s clarity only in the saved photo.')}</p> : null}
        </div>
      )}
      {!masks.length && <p className="text-xs text-muted">{t('photoEditor.masks.empty', 'Paint a mask or drag a gradient over the photo; each has sliders of its own.')}</p>}
    </Section>
  );
};
