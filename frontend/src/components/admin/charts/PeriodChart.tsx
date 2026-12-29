/**
 * One value axis over months or years: stacked bars, lines, a target mark per
 * period and a shaded share for holidays. Plain SVG, so the admin needs no
 * chart library for three charts.
 *
 * Colours are CSS values (`var(--chart-1)`), which follow light and dark.
 * The chart is one tab stop; arrow keys move through the periods (hence
 * role=application) and the figures of the active one are read out. Each caller also shows the numbers
 * in a table.
 */
import React, { useEffect, useRef, useState } from 'react';

export interface ChartSeries {
  key: string;
  label: string;
  color: string;
  /** Null draws nothing (a month that has not come yet). */
  values: (number | null)[];
  /** Lines only. */
  dashed?: boolean;
}

interface PeriodChartProps {
  labels: string[];
  /** Longer names for the tooltip. Defaults to `labels`. */
  titles?: string[];
  bars?: ChartSeries[];
  lines?: ChartSeries[];
  target?: { label: string; values: (number | null)[] };
  /** Share of each period that is off, 0 to 1. */
  shade?: { label: string; values: number[]; describe?: (index: number) => string };
  /** Name of the bar total in the tooltip. */
  totalLabel?: string;
  format: (value: number) => string;
  formatTick: (value: number) => string;
  ariaLabel: string;
}

const HEIGHT = 260;
const PAD = { top: 12, right: 8, bottom: 26, left: 56 };
const MAX_BAR = 24;
const TARGET_COLOR = 'var(--ui-text-heading)';

/** Round axis values around [min, max], always with 0. */
export function axisTicks(min: number, max: number): number[] {
  const low = Math.min(0, min);
  const high = Math.max(0, max);
  if (low === high) return [0];
  const raw = (high - low) / 4;
  const power = 10 ** Math.floor(Math.log10(raw));
  const step = ([1, 2, 2.5, 5, 10].find((n) => n * power >= raw) ?? 10) * power;
  const ticks: number[] = [];
  for (let i = Math.floor(low / step); i <= Math.ceil(high / step); i += 1) ticks.push(i * step);
  return ticks;
}

/** A bar with its data end rounded and its base square. */
function barPath(x: number, w: number, from: number, to: number, round: boolean): string {
  const r = round ? Math.min(4, w / 2, Math.abs(to - from)) : 0;
  const s = to < from ? 1 : -1; // towards the base
  return `M${x},${from}V${to + s * r}Q${x},${to} ${x + r},${to}H${x + w - r}Q${x + w},${to} ${x + w},${to + s * r}V${from}Z`;
}

export const PeriodChart: React.FC<PeriodChartProps> = ({
  labels, titles = labels, bars = [], lines = [], target, shade, totalLabel, format, formatTick, ariaLabel,
}) => {
  const box = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(720);
  const [active, setActive] = useState<number | null>(null);

  useEffect(() => {
    const el = box.current;
    if (!el || typeof ResizeObserver === 'undefined') return undefined;
    const observer = new ResizeObserver(([entry]) => setWidth(Math.max(260, entry.contentRect.width)));
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  const value = (v: number | null | undefined) => v ?? 0;
  const up = labels.map((_, i) => bars.reduce((sum, s) => sum + Math.max(0, value(s.values[i])), 0));
  const down = labels.map((_, i) => bars.reduce((sum, s) => sum + Math.min(0, value(s.values[i])), 0));
  const others = [...lines.flatMap((l) => l.values), ...(target?.values ?? [])].map(value);
  const ticks = axisTicks(Math.min(...down, ...others, 0), Math.max(...up, ...others, 0));
  const bottom = ticks[0];
  const top = ticks[ticks.length - 1] || 1;
  const plotH = HEIGHT - PAD.top - PAD.bottom;
  const band = (width - PAD.left - PAD.right) / labels.length;
  const y = (v: number) => PAD.top + ((top - v) / (top - bottom || 1)) * plotH;
  const center = (i: number) => PAD.left + band * (i + 0.5);
  const barW = Math.min(MAX_BAR, band * 0.6);
  // Every label where they fit, else every second or third one.
  const labelStep = Math.ceil((Math.max(...labels.map((l) => l.length)) * 7 + 6) / band);

  const onKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === 'Escape') { setActive(null); return; }
    const step = e.key === 'ArrowRight' ? 1 : e.key === 'ArrowLeft' ? -1 : 0;
    if (!step || e.altKey || e.metaKey || e.ctrlKey) return;
    e.preventDefault();
    setActive((i) => (i === null ? (step > 0 ? 0 : labels.length - 1) : Math.min(labels.length - 1, Math.max(0, i + step))));
  };

  const rows = active === null ? [] : [
    ...bars.filter((s) => value(s.values[active]) !== 0).reverse(),
    ...lines.filter((s) => s.values[active] != null),
  ];
  // For a screen reader: the same figures as one sentence.
  const spoken = () => [
    titles[active!],
    bars.length > 0 && totalLabel ? `${totalLabel} ${format(up[active!] + down[active!])}` : '',
    ...rows.map((s) => `${s.label} ${format(value(s.values[active!]))}`),
    target && target.values[active!] != null ? `${target.label} ${format(target.values[active!]!)}` : '',
    shade && shade.values[active!] > 0 ? shade.describe?.(active!) ?? shade.label : '',
  ].filter(Boolean).join(', ');
  const targetNow = active === null ? null : target?.values[active] ?? null;

  return (
    <div ref={box} className="relative">
      <svg
        width="100%"
        height={HEIGHT}
        viewBox={`0 0 ${width} ${HEIGHT}`}
        role="application"
        aria-label={ariaLabel}
        tabIndex={0}
        onKeyDown={onKeyDown}
        onBlur={() => setActive(null)}
        onMouseLeave={() => setActive(null)}
        className="block rounded focus:outline-none focus-visible:ring-2 focus-visible:ring-accent"
      >
        {shade?.values.map((share, i) => share > 0 && (
          <rect key={`h${labels[i]}`} data-testid="chart-shade" x={PAD.left + band * i} y={PAD.top} width={band * share} height={plotH} fill="var(--ui-fill)" opacity={0.55} />
        ))}
        {ticks.map((tick) => (
          <g key={tick}>
            <line x1={PAD.left} x2={width - PAD.right} y1={y(tick)} y2={y(tick)} stroke={tick === 0 ? 'var(--ui-line-strong)' : 'var(--ui-line)'} />
            <text x={PAD.left - 8} y={y(tick)} dy="0.32em" textAnchor="end" fontSize={11} fill="var(--ui-text-muted)" className="tabular-nums">{formatTick(tick)}</text>
          </g>
        ))}
        {active !== null && <rect x={PAD.left + band * active} y={PAD.top} width={band} height={plotH} fill="var(--ui-text-heading)" opacity={0.06} />}
        {labels.map((label, i) => {
          let above = 0;
          let below = 0;
          const drawn = bars.filter((s) => value(s.values[i]) !== 0);
          const lastUp = drawn.filter((s) => value(s.values[i]) > 0).pop();
          const lastDown = drawn.filter((s) => value(s.values[i]) < 0).pop();
          return (
            <g key={label}>
              {drawn.map((s) => {
                const v = value(s.values[i]);
                const start = v > 0 ? above : below;
                if (v > 0) above += v; else below += v;
                const last = s === lastUp || s === lastDown;
                // The 2px gap between segments; a sliver keeps its height.
                const end = y(start + v);
                const gap = !last && Math.abs(y(start) - end) > 3 ? 2 : 0;
                return <path key={s.key} data-series={s.key} d={barPath(center(i) - barW / 2, barW, y(start), end + (v > 0 ? gap : -gap), last)} fill={s.color} />;
              })}
              {i % labelStep === 0 && (
                <text x={center(i)} y={HEIGHT - 8} textAnchor="middle" fontSize={11} fill={i === active ? 'var(--ui-text-heading)' : 'var(--ui-text-muted)'}>{label}</text>
              )}
            </g>
          );
        })}
        {target?.values.map((v, i) => v != null && v > 0 && (
          <line key={`t${labels[i]}`} data-testid="chart-target" x1={center(i) - band * 0.42} x2={center(i) + band * 0.42} y1={y(v)} y2={y(v)} stroke={TARGET_COLOR} strokeWidth={1.5} strokeDasharray="6 4" />
        ))}
        {lines.map((s) => {
          const points = s.values.map((v, i) => (v == null ? null : [center(i), y(v)] as const)).filter((p) => p !== null);
          if (!points.length) return null;
          const [lastX, lastY] = points[points.length - 1];
          return (
            <g key={s.key} data-series={s.key}>
              <polyline points={points.map((p) => p.join(',')).join(' ')} fill="none" stroke={s.color} strokeWidth={s.dashed ? 1.5 : 2} strokeDasharray={s.dashed ? '6 4' : undefined} strokeLinejoin="round" strokeLinecap="round" />
              {!s.dashed && <circle cx={lastX} cy={lastY} r={4} fill={s.color} stroke="var(--ui-panel)" strokeWidth={2} />}
            </g>
          );
        })}
        {labels.map((label, i) => (
          <rect key={`hit${label}`} x={PAD.left + band * i} y={0} width={band} height={HEIGHT} fill="transparent" onMouseEnter={() => setActive(i)} onClick={() => setActive(i)} />
        ))}
      </svg>

      {/* Always there: a live region that mounts with its text is not read. */}
      <p role="status" className="sr-only">{active === null ? '' : spoken()}</p>
      {active !== null && (
        <div
          aria-hidden="true"
          className="pointer-events-none absolute z-10 w-max max-w-[22rem] rounded-lg border border-line bg-panel px-3 py-2 text-xs shadow-lg"
          // Beside the period, on the side with more room; under the chart
          // where neither side has any (a phone).
          style={width < 560
            ? { top: HEIGHT, left: 0, right: 0, width: 'auto' }
            : active < labels.length / 2
              ? { top: 0, left: center(active) + band / 2 + 4 }
              : { top: 0, right: width - center(active) + band / 2 + 4 }}
        >
          <p className="font-semibold text-heading mb-1">{titles[active]}</p>
          {bars.length > 0 && totalLabel && <TooltipRow label={totalLabel} value={format(up[active] + down[active])} strong />}
          {rows.map((s) => <TooltipRow key={s.key} label={s.label} color={s.color} line={lines.includes(s)} value={format(value(s.values[active]))} />)}
          {target && targetNow != null && <TooltipRow label={target.label} value={format(targetNow)} />}
          {shade && shade.values[active] > 0 && <p className="mt-1 text-muted">{shade.describe?.(active) ?? shade.label}</p>}
        </div>
      )}

      <ul className="mt-2 flex flex-wrap gap-x-4 gap-y-1 text-xs text-soft">
        {bars.length + lines.length > 1 && [...bars, ...lines].map((s) => (
          <li key={s.key} className="flex items-center gap-1.5">
            <Key color={s.color} line={lines.includes(s)} dashed={s.dashed} />{s.label}
          </li>
        ))}
        {target?.values.some((v) => v) && <li className="flex items-center gap-1.5"><Key color={TARGET_COLOR} line dashed />{target.label}</li>}
        {shade?.values.some((v) => v > 0) && <li className="flex items-center gap-1.5"><Key color="var(--ui-fill)" />{shade.label}</li>}
      </ul>
    </div>
  );
};

const Key: React.FC<{ color: string; line?: boolean; dashed?: boolean }> = ({ color, line, dashed }) => (line
  ? <span aria-hidden="true" className="w-4 flex-shrink-0" style={{ borderTop: `2px ${dashed ? 'dashed' : 'solid'} ${color}` }} />
  : <span aria-hidden="true" className="w-2.5 h-2.5 flex-shrink-0 rounded-sm" style={{ background: color }} />);

const TooltipRow: React.FC<{ label: string; value: string; color?: string; line?: boolean; strong?: boolean }> = ({ label, value, color, line, strong }) => (
  <div className={`flex items-center justify-between gap-4 ${strong ? 'font-semibold text-heading' : 'text-body'}`}>
    <span className="flex items-center gap-1.5 min-w-0">{color && <Key color={color} line={line} />}{label}</span>
    <span className="tabular-nums whitespace-nowrap">{value}</span>
  </div>
);
