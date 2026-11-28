import React, { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ChevronDown, ChevronRight } from 'lucide-react';
import type { EditParams } from './editMath';
import { type Histogram, computeHistogram, histogramPath } from './histogram';
import type { PhotoEditSession } from './usePhotoEditSession';

export interface Clipping { highlights: boolean; shadows: boolean }

// The histogram is measured on the edited picture at this long edge, at most this often (ms).
const SAMPLE_EDGE = 256;
const SAMPLE_INTERVAL = 120;
// From this share of channel values at an end, the end counts as clipping.
const CLIPPED_SHARE = 0.0005;
const WIDTH = 256;
const HEIGHT = 80;

interface HistogramPanelProps {
  session: PhotoEditSession;
  /** The edit whose result is measured: what the stage shows. */
  params: EditParams;
  clipping: Clipping;
  onClipping: (clipping: Clipping) => void;
}

/**
 * The histogram of the edited picture (issue 2619): red, green, blue and
 * luminance, measured on a small copy drawn off the screen, so a slider drag
 * keeps its frame time. Its corners show clipped shadows and highlights on
 * the preview.
 */
export const HistogramPanel: React.FC<HistogramPanelProps> = ({ session, params, clipping, onClipping }) => {
  const { t } = useTranslation();
  const { ready, epoch, rendererRef } = session;
  const [open, setOpen] = useState(true);
  const [levels, setLevels] = useState<Histogram | null>(null);
  const measured = useRef(0);
  useEffect(() => {
    if (!open || !ready) return undefined;
    const timer = window.setTimeout(() => {
      measured.current = performance.now();
      const renderer = rendererRef.current;
      if (renderer) setLevels(computeHistogram(renderer.readOutput(params, SAMPLE_EDGE).data));
    }, Math.max(0, SAMPLE_INTERVAL - (performance.now() - measured.current)));
    return () => window.clearTimeout(timer);
  }, [open, ready, params, epoch, rendererRef]);

  const title = t('photoEditor.histogram.title', 'Histogram');
  const corner = (side: 'shadows' | 'highlights', clipped: boolean, label: string) => (
    <button
      type="button"
      aria-pressed={clipping[side]}
      aria-label={label}
      title={label}
      onClick={() => onClipping({ ...clipping, [side]: !clipping[side] })}
      className={`absolute top-1 h-4 w-4 rounded-sm border ${side === 'shadows' ? 'left-1' : 'right-1'} ${clipping[side] ? 'border-white' : 'border-line-strong'}`}
      style={{ background: clipped ? (side === 'shadows' ? 'rgb(64, 120, 255)' : 'rgb(255, 64, 64)') : 'transparent' }}
    />
  );
  return (
    <section className="border-b border-line pb-3">
      <button type="button" aria-expanded={open} aria-label={title} onClick={() => setOpen((o) => !o)} className="flex w-full items-center gap-1 text-xs font-semibold uppercase tracking-wide text-muted hover:text-body">
        {open ? <ChevronDown className="h-3.5 w-3.5" /> : <ChevronRight className="h-3.5 w-3.5" />}
        {title}
      </button>
      {open && (
        <div className="relative mt-2 rounded-md bg-inset">
          <svg role="img" aria-label={title} viewBox={`0 0 ${WIDTH} ${HEIGHT}`} preserveAspectRatio="none" className="block h-20 w-full">
            {levels && (
              <g style={{ mixBlendMode: 'screen' }}>
                <path d={histogramPath(levels.luma, levels.peak, WIDTH, HEIGHT)} fill="rgba(200, 200, 200, 0.45)" />
                <path d={histogramPath(levels.red, levels.peak, WIDTH, HEIGHT)} fill="rgba(255, 70, 70, 0.6)" style={{ mixBlendMode: 'screen' }} />
                <path d={histogramPath(levels.green, levels.peak, WIDTH, HEIGHT)} fill="rgba(70, 220, 90, 0.6)" style={{ mixBlendMode: 'screen' }} />
                <path d={histogramPath(levels.blue, levels.peak, WIDTH, HEIGHT)} fill="rgba(80, 130, 255, 0.6)" style={{ mixBlendMode: 'screen' }} />
              </g>
            )}
          </svg>
          {corner('shadows', (levels?.clippedLow ?? 0) > CLIPPED_SHARE, t('photoEditor.histogram.shadows', 'Show clipped shadows'))}
          {corner('highlights', (levels?.clippedHigh ?? 0) > CLIPPED_SHARE, t('photoEditor.histogram.highlights', 'Show clipped highlights'))}
        </div>
      )}
    </section>
  );
};
