import { useCallback, useEffect, useImperativeHandle, useMemo, useRef, useState } from 'react';
import type { Ref } from 'react';

/**
 * A card whose fields belong to the draft of the page around it: the page's
 * SettingsSaveBar saves and discards them (UX.md › Settings vs actions, one
 * bar per page). The card loads and stores its own data and registers with
 * `useSaveCard`; the page drives it with `useSaveCardHost`.
 */
export interface SaveCardHandle {
  /** Saves the fields when they changed; resolves false when the save failed. */
  save: () => Promise<boolean>;
  discard: () => void;
}

export interface SaveCardState { dirty: boolean; saving: boolean }

export interface SaveCardProps {
  onStateChange?: (state: SaveCardState) => void;
}

/** Card side. `save` may reject; it reports the error to the admin itself. */
export function useSaveCard(
  ref: Ref<SaveCardHandle>,
  onStateChange: SaveCardProps['onStateChange'],
  { dirty, saving, save, discard }: SaveCardState & { save: () => Promise<unknown>; discard: () => void },
): void {
  useEffect(() => { onStateChange?.({ dirty, saving }); }, [dirty, saving, onStateChange]);
  // Gone with its edits: a card that unmounts leaves nothing to save.
  useEffect(() => () => onStateChange?.({ dirty: false, saving: false }), [onStateChange]);

  useImperativeHandle(ref, () => ({
    save: async () => {
      if (!dirty) return true;
      try { await save(); return true; } catch { return false; }
    },
    discard,
  }));
}

/** Page side: `<Card {...host.card} />`, and dirty / saving / save / discard for the bar. */
export function useSaveCardHost() {
  const ref = useRef<SaveCardHandle>(null);
  const [state, onStateChange] = useState<SaveCardState>({ dirty: false, saving: false });
  const save = useCallback(async () => (ref.current ? ref.current.save() : true), []);
  const discard = useCallback(() => ref.current?.discard(), []);
  const card = useMemo(() => ({ ref, onStateChange }), []);
  return { card, ...state, save, discard };
}
