/**
 * The element that holds dialogs and may fill the screen: the photo editor
 * (issue 2619). An element in fullscreen shows only what is inside it, and
 * the browser leaves fullscreen on Escape by itself. Whoever opens a dialog
 * or acts on Escape asks here:
 *
 *  - fullscreenDialogHost(): where a dialog opened now has to go to be
 *    seen; null unless that element is the one in fullscreen.
 *  - escapeIsBrowsers(): whether an Escape just now is the one that leaves
 *    fullscreen (the browser may hand it on to the page, before or after it
 *    left), and must dismiss, cancel or close nothing.
 *
 * Nothing changes for a page without such an element, nor while something
 * else is in fullscreen (a video).
 */

// The Escape that leaves fullscreen may reach the page just after the
// browser left it: for this long (ms) it is still the browser's.
const ESCAPE_GRACE = 500;

let host: HTMLElement | null = null;
let filling = false;
let leftAt = -Infinity;

function follow(): void {
  const now = host !== null && document.fullscreenElement === host;
  if (filling && !now) leftAt = performance.now();
  filling = now;
}
if (typeof document !== 'undefined') document.addEventListener('fullscreenchange', follow);

/** Names the element (the editor while it is open), or none again. */
export function setFullscreenDialogHost(element: HTMLElement | null): void {
  host = element;
  if (element) {
    follow();
  } else {
    filling = false;
    leftAt = -Infinity;
  }
}

/** That element while it fills the screen, else null. */
export const fullscreenDialogHost = (): HTMLElement | null => (host && document.fullscreenElement === host ? host : null);

/** An Escape now belongs to the browser leaving that element's fullscreen. */
export const escapeIsBrowsers = (): boolean => fullscreenDialogHost() !== null || performance.now() - leftAt < ESCAPE_GRACE;
