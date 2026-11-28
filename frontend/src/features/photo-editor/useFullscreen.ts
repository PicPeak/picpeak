import { useCallback, useEffect, useRef, useState } from 'react';

// The Escape that leaves fullscreen may reach the page just after the
// browser left it: for this long (ms) it is not the editor's.
const ESCAPE_GRACE = 500;

/**
 * Real fullscreen for one element (issue 2619), through the Fullscreen API.
 * The browser leaves it on Escape by itself; `escapeIsBrowsers()` tells
 * whether an Escape just now belongs to that and must not be acted on.
 */
export function useFullscreen(element: HTMLElement | null) {
  const [active, setActive] = useState(false);
  const left = useRef(-Infinity);
  useEffect(() => {
    const onChange = () => {
      const now = Boolean(element) && document.fullscreenElement === element;
      setActive((before) => {
        if (before && !now) left.current = performance.now();
        return now;
      });
    };
    document.addEventListener('fullscreenchange', onChange);
    return () => document.removeEventListener('fullscreenchange', onChange);
  }, [element]);
  // Closing the editor while it is in fullscreen leaves fullscreen too.
  useEffect(() => () => {
    if (element && document.fullscreenElement === element) void document.exitFullscreen?.().catch(() => {});
  }, [element]);

  const toggle = useCallback(() => {
    if (!element) return;
    if (document.fullscreenElement === element) void document.exitFullscreen?.().catch(() => {});
    else void element.requestFullscreen?.().catch(() => {});
  }, [element]);
  const escapeIsBrowsers = useCallback(() => (
    (Boolean(element) && document.fullscreenElement === element) || performance.now() - left.current < ESCAPE_GRACE
  ), [element]);

  return { active, supported: typeof document !== 'undefined' && document.fullscreenEnabled !== false, toggle, escapeIsBrowsers };
}
