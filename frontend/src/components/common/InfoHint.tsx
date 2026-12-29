import React, { useEffect, useRef, useState } from 'react';
import clsx from 'clsx';
import { Info } from 'lucide-react';

/**
 * An info icon with its explanation in a tooltip, for places where a line of
 * help would take too much room (dashboard cards). Same behaviour as DraftPill:
 * opens on hover, focus, click and tap; Escape or a click outside closes it.
 * Put it in a `relative` row: on a phone the bubble anchors there.
 */
export const InfoHint: React.FC<{ text: string; className?: string }> = ({ text, className }) => {
  const ref = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const [dismissed, setDismissed] = useState(false);

  useEffect(() => {
    if (!open) return undefined;
    const outside = (e: MouseEvent) => { if (!ref.current?.contains(e.target as Node)) setOpen(false); };
    document.addEventListener('mousedown', outside);
    return () => document.removeEventListener('mousedown', outside);
  }, [open]);

  return (
    <button
      ref={ref}
      type="button"
      aria-label={text}
      data-tooltip={text}
      onClick={() => { setDismissed(open); setOpen(!open); }}
      onKeyDown={(e) => { if (e.key === 'Escape') { setOpen(false); setDismissed(true); } }}
      onMouseLeave={() => setDismissed(false)}
      onBlur={() => { setOpen(false); setDismissed(false); }}
      className={clsx('info-tooltip info-tooltip-start align-middle text-muted hover:text-body', open && 'is-open', dismissed && 'is-dismissed', className)}
    >
      <Info className="w-3.5 h-3.5" aria-hidden="true" />
    </button>
  );
};
