import { useCallback, useEffect, useState } from 'react';

/**
 * Real fullscreen for one element, through the Fullscreen API. The browser
 * leaves it on Escape by itself; whether an Escape belongs to that is asked
 * of utils/fullscreenHost (escapeIsBrowsers), by the editor and by the
 * dialogs alike.
 */
export function useFullscreen(element: HTMLElement | null) {
  const [active, setActive] = useState(false);
  useEffect(() => {
    const onChange = () => setActive(Boolean(element) && document.fullscreenElement === element);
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
  return { active, supported: typeof document !== 'undefined' && document.fullscreenEnabled !== false, toggle };
}
