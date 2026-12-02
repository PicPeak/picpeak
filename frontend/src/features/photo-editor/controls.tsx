/**
 * The adjustments panel's controls (issue 2619): the slider row and the
 * titled group.
 */
import React, { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { RotateCcw } from 'lucide-react';
import { Button } from '../../components/common';

const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value));

/**
 * A slider scale that is finer around 0: `half` is the value at half the
 * way to either end (`max`). Positions run from -1 to 1.
 */
export function curvedScale(max: number, half: number) {
  const exponent = Math.log(half / max) / Math.log(0.5);
  return {
    toValue: (position: number) => Math.sign(position) * max * Math.abs(position) ** exponent + 0,
    toPosition: (value: number) => Math.sign(value) * (Math.abs(value) / max) ** (1 / exponent) + 0,
  };
}

// A curved slider's native range runs over this many positions each way.
const POSITIONS = 1000;
const RANGE_CLASSES = [
  'absolute inset-0 h-full w-full cursor-pointer appearance-none bg-transparent focus-visible:outline-none',
  '[&::-webkit-slider-runnable-track]:bg-transparent [&::-moz-range-track]:bg-transparent',
  '[&::-webkit-slider-thumb]:h-3.5 [&::-webkit-slider-thumb]:w-3.5 [&::-webkit-slider-thumb]:appearance-none [&::-webkit-slider-thumb]:rounded-full',
  '[&::-webkit-slider-thumb]:bg-[var(--ui-text-heading)] [&::-webkit-slider-thumb]:shadow',
  '[&::-moz-range-thumb]:h-3.5 [&::-moz-range-thumb]:w-3.5 [&::-moz-range-thumb]:rounded-full [&::-moz-range-thumb]:border-0',
  '[&::-moz-range-thumb]:bg-[var(--ui-text-heading)]',
  'focus-visible:[&::-webkit-slider-thumb]:ring-2 focus-visible:[&::-webkit-slider-thumb]:ring-[var(--ui-accent-strong)]',
  'focus-visible:[&::-moz-range-thumb]:outline focus-visible:[&::-moz-range-thumb]:outline-2 focus-visible:[&::-moz-range-thumb]:outline-[var(--ui-accent-strong)]',
].join(' ');

export interface EditSliderProps {
  id: string;
  label: string;
  value: number;
  min: number;
  max: number;
  decimals: number;
  /** What an arrow key moves it by, and Shift+arrow or a Page key. */
  step: number;
  coarse: number;
  /** Shown after the value (" EV", "°"). */
  unit?: string;
  /** A finer middle (curvedScale); the slider is then symmetric about 0. */
  scale?: ReturnType<typeof curvedScale>;
  onChange: (value: number) => void;
  /** A drag, a held key or a typed value ended: one step of the undo history. */
  onCommit: () => void;
}

/**
 * One slider row: label, value, track. The track fills from the origin (the
 * middle for a slider that goes both ways); the value is typed in after a
 * click on it; a double click anywhere on the row goes back to the origin.
 */
export const EditSlider: React.FC<EditSliderProps> = ({
  id, label, value, min, max, decimals, step, coarse, unit = '', scale, onChange, onCommit,
}) => {
  const [typed, setTyped] = useState<string | null>(null);
  const origin = clamp(0, min, max);
  const round = (v: number) => {
    const factor = 10 ** decimals;
    return Math.round(clamp(v, min, max) * factor) / factor + 0;
  };
  const format = (v: number) => `${min < 0 && v > 0 ? '+' : ''}${v.toFixed(decimals)}`;
  const fraction = (v: number) => (scale ? (scale.toPosition(v) + 1) / 2 : (v - min) / (max - min));
  const from = Math.min(fraction(origin), fraction(value)) * 100;
  const to = Math.max(fraction(origin), fraction(value)) * 100;
  const set = (next: number) => onChange(round(next));
  const reset = () => {
    setTyped(null);
    set(origin);
    onCommit();
  };

  const stepKey = (event: React.KeyboardEvent, current: number): number | null => {
    const by = event.shiftKey ? coarse : step;
    switch (event.key) {
      case 'ArrowRight': case 'ArrowUp': return current + by;
      case 'ArrowLeft': case 'ArrowDown': return current - by;
      case 'PageUp': return current + coarse;
      case 'PageDown': return current - coarse;
      case 'Home': return min;
      case 'End': return max;
      default: return null;
    }
  };
  const parse = (text: string) => Number.parseFloat(text.replace(',', '.'));
  const takeTyped = () => {
    const parsed = typed === null ? Number.NaN : parse(typed);
    setTyped(null);
    if (!Number.isFinite(parsed)) return;
    set(parsed);
    onCommit();
  };

  return (
    <div className="space-y-1" onDoubleClick={reset}>
      <div className="flex items-center justify-between gap-2 text-xs">
        <label htmlFor={id} className="cursor-default select-none text-body">{label}</label>
        {typed === null ? (
          <button
            type="button"
            className="rounded px-1 tabular-nums text-muted hover:bg-hover hover:text-body"
            aria-label={`${label}: ${format(value)}${unit}`}
            onClick={() => setTyped(value.toFixed(decimals))}
          >
            {format(value)}{unit}
          </button>
        ) : (
          <input
            type="text"
            inputMode="decimal"
            aria-label={label}
            data-typed-value
            value={typed}
            autoFocus
            onFocus={(event) => event.target.select()}
            onChange={(event) => setTyped(event.target.value)}
            onBlur={takeTyped}
            onDoubleClick={(event) => event.stopPropagation()}
            onKeyDown={(event) => {
              if (event.key === 'Enter') { event.preventDefault(); takeTyped(); return; }
              if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); setTyped(null); return; }
              if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return;
              const base = parse(typed);
              const next = round(stepKey(event, Number.isFinite(base) ? base : value) as number);
              event.preventDefault();
              setTyped(next.toFixed(decimals));
              onChange(next);
            }}
            className="w-16 rounded border border-line-strong bg-inset px-1 text-right text-xs tabular-nums text-heading"
          />
        )}
      </div>
      <div className="relative h-4">
        <div className="pointer-events-none absolute inset-x-0 top-1/2 h-1 -translate-y-1/2 rounded-full bg-[var(--ui-line-strong)]">
          <div data-testid="slider-fill" className="absolute inset-y-0 rounded-full bg-[var(--ui-accent-strong)]" style={{ left: `${from}%`, width: `${to - from}%` }} />
          {min < 0 && <div className="absolute left-1/2 top-1/2 h-2 w-px -translate-y-1/2 bg-[var(--ui-text-muted)]" />}
        </div>
        <input
          id={id}
          type="range"
          min={scale ? -POSITIONS : min}
          max={scale ? POSITIONS : max}
          step={scale ? 1 : 1 / 10 ** decimals}
          value={scale ? Math.round(scale.toPosition(value) * POSITIONS) : value}
          aria-valuetext={`${format(value)}${unit}`}
          onChange={(event) => set(scale ? scale.toValue(Number(event.target.value) / POSITIONS) : Number(event.target.value))}
          onKeyDown={(event) => {
            // Ctrl/⌘ with an arrow is the editor's previous/next photo: the
            // slider neither steps nor lets the browser step it, and the key
            // goes on to the editor.
            if ((event.ctrlKey || event.metaKey) && event.key.startsWith('Arrow')) {
              event.preventDefault();
              return;
            }
            const next = stepKey(event, value);
            if (next === null) return;
            event.preventDefault();
            set(next);
          }}
          onPointerUp={onCommit}
          onKeyUp={onCommit}
          onBlur={onCommit}
          className={RANGE_CLASSES}
        />
      </div>
    </div>
  );
};

interface SectionProps {
  title: string;
  /** Beside the title, before the reset. */
  action?: React.ReactNode;
  /** Puts this group's settings back; offered while `changed`. */
  onReset?: () => void;
  changed?: boolean;
  children: React.ReactNode;
}

/** A titled group of the adjustments panel, with a reset of its own. */
export const Section: React.FC<SectionProps> = ({ title, action, onReset, changed = false, children }) => {
  const { t } = useTranslation();
  const resetLabel = t('photoEditor.sections.reset', { section: title, defaultValue: 'Reset {{section}}' });
  return (
    <section className="space-y-3 border-t border-line pt-4 first:border-t-0 first:pt-0">
      <div className="flex items-center justify-between gap-2">
        <h3 className="text-xs font-semibold uppercase tracking-wide text-muted">{title}</h3>
        <div className="flex items-center gap-1">
          {action}
          {onReset && (
            <Button size="icon-sm" variant="ghost" aria-label={resetLabel} title={resetLabel} disabled={!changed} onClick={onReset}>
              <RotateCcw className="h-3.5 w-3.5" />
            </Button>
          )}
        </div>
      </div>
      {children}
    </section>
  );
};
