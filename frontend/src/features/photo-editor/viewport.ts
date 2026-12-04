/**
 * The smallest window the photo editor opens in (issue 2619). It is a tool
 * for a tablet or a computer: on a phone the viewer's entry says so instead
 * of opening it. Kept apart from the editor so the viewer can ask without
 * loading it.
 */
import { useEffect, useState } from 'react';

/** CSS pixels: a tablet upright is 768 wide; lower than 500 the stage has no room. */
export const EDITOR_MIN_VIEWPORT = { width: 768, height: 500 } as const;

const fits = () => window.innerWidth >= EDITOR_MIN_VIEWPORT.width && window.innerHeight >= EDITOR_MIN_VIEWPORT.height;

/** Whether the window is large enough for the editor right now. */
export function useEditorFits(): boolean {
  const [large, setLarge] = useState(fits);
  useEffect(() => {
    const measure = () => setLarge(fits());
    window.addEventListener('resize', measure);
    return () => window.removeEventListener('resize', measure);
  }, []);
  return large;
}
