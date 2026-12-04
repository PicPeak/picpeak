import { useEffect, useState } from 'react';

const current = () => window.devicePixelRatio || 1;

/**
 * Device pixels per CSS pixel of the screen the window is on, as state: it
 * changes when the window is dragged to another screen or the page is
 * zoomed, with the window's CSS size unchanged, so nothing that watches
 * sizes notices.
 *
 * A resolution media query says only that the density is no longer the one
 * it was asked about, so the query is asked again for the new value each
 * time it fires.
 */
export function useDevicePixelRatio(): number {
  const [density, setDensity] = useState(current);
  useEffect(() => {
    // Not in every embedding (a test's DOM): the density read at mount stays.
    if (typeof window.matchMedia !== 'function') return undefined;
    let query: MediaQueryList | null = null;
    const changed = () => {
      setDensity(current());
      watch();
    };
    function watch() {
      query?.removeEventListener('change', changed);
      query = window.matchMedia(`(resolution: ${current()}dppx)`);
      query.addEventListener('change', changed);
    }
    watch();
    return () => query?.removeEventListener('change', changed);
  }, []);
  return density;
}
