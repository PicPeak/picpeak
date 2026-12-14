import { useSyncExternalStore } from 'react';

/**
 * The root font size over 16 px, kept current (issue 2776, codex review).
 *
 * Heights the tile reasons about are rem at heart (the rating row's place,
 * its pill, the price chip), so they grow with the browser's font size. A
 * change of that size resizes no tile, so a tile's own ResizeObserver never
 * hears of it: one hidden 1rem element, shared by every tile, does.
 */
let sentinel: HTMLSpanElement | null = null;
let observer: ResizeObserver | null = null;
const listeners = new Set<() => void>();

const read = (): number => {
  if (typeof document === 'undefined') return 1;
  return (parseFloat(getComputedStyle(document.documentElement).fontSize) || 16) / 16;
};

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  if (!sentinel && typeof document !== 'undefined' && typeof ResizeObserver !== 'undefined') {
    sentinel = document.createElement('span');
    sentinel.setAttribute('aria-hidden', 'true');
    sentinel.style.cssText = 'position:absolute;visibility:hidden;pointer-events:none;width:1rem;height:0;overflow:hidden;';
    document.body.appendChild(sentinel);
    observer = new ResizeObserver(() => listeners.forEach((l) => l()));
    observer.observe(sentinel);
  }
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0) {
      observer?.disconnect();
      sentinel?.remove();
      observer = null;
      sentinel = null;
    }
  };
}

export function useRootFontScale(): number {
  return useSyncExternalStore(subscribe, read, () => 1);
}
