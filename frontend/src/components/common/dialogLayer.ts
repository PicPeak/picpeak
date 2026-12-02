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
