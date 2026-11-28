import React from 'react';

/** One slider row: label, value, range. A double click puts it back to 0. */
export const SliderRow: React.FC<{
  id: string; label: string; value: number; min: number; max: number; step: number; format?: (v: number) => string;
  onChange: (v: number) => void;
  /** The drag or the held key ended: one step of the undo history. */
  onCommit: () => void;
}> = ({ id, label, value, min, max, step, format, onChange, onCommit }) => (
  <div className="space-y-1">
    <div className="flex items-center justify-between gap-2 text-xs">
      <label htmlFor={id} className="text-body">{label}</label>
      <output htmlFor={id} className="tabular-nums text-muted">{format ? format(value) : value > 0 ? `+${value}` : value}</output>
    </div>
    <input
      id={id}
      type="range"
      min={min}
      max={max}
      step={step}
      value={value}
      onChange={(e) => onChange(Number(e.target.value))}
      onDoubleClick={() => onChange(0)}
      onPointerUp={onCommit}
      onKeyUp={onCommit}
      onBlur={onCommit}
      className="w-full accent-[var(--ui-accent-strong)]"
    />
  </div>
);

/** A titled group of the adjustments panel. */
export const Section: React.FC<{ title: string; action?: React.ReactNode; children: React.ReactNode }> = ({ title, action, children }) => (
  <section className="space-y-3 border-t border-line pt-4 first:border-t-0 first:pt-0">
    <div className="flex items-center justify-between gap-2">
      <h3 className="text-xs font-semibold uppercase tracking-wide text-muted">{title}</h3>
      {action}
    </div>
    {children}
  </section>
);
