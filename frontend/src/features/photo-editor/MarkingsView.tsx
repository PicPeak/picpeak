/**
 * Guests' markings over the editor's preview and their list (issue 2619).
 */
import React from 'react';
import { useTranslation } from 'react-i18next';
import { Badge } from '../../components/common';
import { ANNOTATION_PALETTE, strokePath } from '../../utils/photoAnnotation';
import type { EditParams, Size } from './editMath';
import { type Marking, placeStrokes } from './markings';
import type { ViewMode } from './renderer';

// Line width of a drawing in CSS pixels, and of the highlighted one.
const LINE = 3;
const LINE_HIGHLIGHT = 5;

interface MarkingsOverlayProps {
  markings: Marking[];
  /** The marking under the pointer in the list, or chosen there. */
  highlighted: number | null;
  params: EditParams;
  base: Size;
  mode: ViewMode;
  /** Width / height of the picture on screen; keeps arrow heads undistorted. */
  aspect: number;
}

/**
 * The drawings over one picture of the stage, placed on the edit being
 * worked on. Covers the picture; what a crop removed is cut off with it.
 */
export const MarkingsOverlay: React.FC<MarkingsOverlayProps> = ({ markings, highlighted, params, base, mode, aspect }) => (
  <div data-testid="markings-overlay" className="pointer-events-none absolute inset-0 overflow-hidden">
    <svg viewBox="0 0 1 1" preserveAspectRatio="none" className="absolute inset-0 h-full w-full" style={{ filter: 'drop-shadow(0 0 1px rgba(0, 0, 0, 0.9))' }}>
      {markings.map((marking) => {
        const state = highlighted === null ? 'none' : highlighted === marking.id ? 'on' : 'dimmed';
        return (
          <g key={marking.id} data-marking={marking.id} data-highlight={state} opacity={state === 'dimmed' ? 0.3 : 1}>
            {placeStrokes(marking.strokes, params, base, mode).map((stroke, index) => (
              <path
                // A drawing's strokes have no identity but their place in it.
                key={index}
                d={strokePath(stroke, aspect)}
                fill="none"
                stroke={ANNOTATION_PALETTE[stroke.c]}
                strokeWidth={state === 'on' ? LINE_HIGHLIGHT : LINE}
                strokeLinecap="round"
                strokeLinejoin="round"
                vectorEffect="non-scaling-stroke"
              />
            ))}
          </g>
        );
      })}
    </svg>
    {/* Its number, where the drawing starts. */}
    {markings.map((marking, index) => {
      const [x, y] = placeStrokes(marking.strokes.slice(0, 1), params, base, mode)[0].p[0];
      return (
        <span
          key={marking.id}
          className={`absolute flex h-5 min-w-5 -translate-x-1/2 -translate-y-1/2 items-center justify-center rounded-full bg-shell px-1 text-[11px] font-semibold text-heading shadow ${highlighted !== null && highlighted !== marking.id ? 'opacity-30' : ''}`}
          style={{ left: `${x * 100}%`, top: `${y * 100}%` }}
        >
          {index + 1}
        </span>
      );
    })}
  </div>
);

interface MarkingsListProps {
  markings: Marking[];
  /** The entry chosen (kept highlighted); a click on it again lets go. */
  chosen: number | null;
  onChoose: (id: number | null) => void;
  onHover: (id: number | null) => void;
}

/** Who drew what: each marking's number, author, time and comment. */
export const MarkingsList: React.FC<MarkingsListProps> = ({ markings, chosen, onChoose, onHover }) => {
  const { t, i18n } = useTranslation();
  const title = t('photoEditor.markings.title', 'Markings');
  const when = (iso: string) => new Date(iso).toLocaleString(i18n.language, { dateStyle: 'medium', timeStyle: 'short' });
  return (
    <div className="absolute left-4 top-4 z-10 max-h-[50%] w-72 overflow-y-auto rounded-xl border border-line bg-panel p-3 shadow-large" onPointerDown={(event) => event.stopPropagation()}>
      <h3 className="mb-2 text-sm font-medium text-heading">{title}</h3>
      <ul aria-label={title} className="space-y-1">
        {markings.map((marking, index) => (
          <li key={marking.id} onPointerEnter={() => onHover(marking.id)} onPointerLeave={() => onHover(null)}>
            <button
              type="button"
              aria-pressed={chosen === marking.id}
              onClick={() => onChoose(chosen === marking.id ? null : marking.id)}
              className={`flex w-full gap-2 rounded-lg px-2 py-1.5 text-left text-xs hover:bg-hover ${chosen === marking.id ? 'bg-accent-soft' : ''}`}
            >
              <span className="flex h-5 min-w-5 shrink-0 items-center justify-center rounded-full bg-inset px-1 font-semibold text-heading">{index + 1}</span>
              <span className="min-w-0 flex-1">
                <span className="flex flex-wrap items-center gap-x-2 text-muted">
                  <span className="font-medium text-body">{marking.author || t('photoEditor.markings.guest', 'Guest')}</span>
                  <time dateTime={marking.createdAt}>{when(marking.createdAt)}</time>
                  {marking.state === 'hidden' && <Badge tone="neutral">{t('photoEditor.markings.hidden', 'Hidden')}</Badge>}
                  {marking.state === 'pending' && <Badge tone="warning">{t('photoEditor.markings.pending', 'Pending')}</Badge>}
                </span>
                {marking.text && <span className="mt-0.5 block whitespace-pre-wrap break-words text-body">{marking.text}</span>}
              </span>
            </button>
          </li>
        ))}
      </ul>
    </div>
  );
};
