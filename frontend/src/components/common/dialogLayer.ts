import { useEffect, useRef } from 'react';

// Open overlays, newest last (issue 2700). Keys go to the top one only: the
// lightbox stays still while the name-and-e-mail prompt or a notice is open
// over it, and Escape closes that dialog, not the lightbox behind it.
// Same contract as pushDialogLayer in main's components/common/Modal.tsx.
const openStack: object[] = [];

/**
 * Registers an open overlay; returns whether it is the top one, and a release.
 * `beneathOpen` slots it under every overlay already open instead: those keep
 * their keys until they close.
 */
export function pushDialogLayer({ beneathOpen = false }: { beneathOpen?: boolean } = {}): { isTop: () => boolean; release: () => void } {
  const token = {};
  if (beneathOpen) openStack.unshift(token);
  else openStack.push(token);
  return {
    isTop: () => openStack[openStack.length - 1] === token,
    release: () => { const i = openStack.indexOf(token); if (i >= 0) openStack.splice(i, 1); },
  };
}

/**
 * Puts an open overlay on the stack, and lets Escape close it while it is
 * the top one (`onEscape` null: Escape is swallowed, nothing closes). The
 * Escape is caught in the capture phase and stopped there, so the layers
 * under it (the lightbox) never see it, even though this overlay has
 * already closed and left the stack by the time they would.
 */
export function useDialogLayer(open: boolean, onEscape?: (() => void) | null): void {
  const onEscapeRef = useRef(onEscape);
  onEscapeRef.current = onEscape;
  useEffect(() => {
    if (!open) return undefined;
    const layer = pushDialogLayer();
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || !layer.isTop()) return;
      // An Escape that ends an IME composition belongs to the field.
      if (e.isComposing || e.keyCode === 229) return;
      e.preventDefault();
      e.stopPropagation();
      onEscapeRef.current?.();
    };
    document.addEventListener('keydown', onKeyDown, true);
    return () => {
      document.removeEventListener('keydown', onKeyDown, true);
      layer.release();
    };
  }, [open]);
}
