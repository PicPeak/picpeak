import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { type DisplayState, newDisplaySession, openEditorEnd } from './displaySync';
import { notify } from './notify';

/** The display window's address for the editor of `session` (displayRoute.tsx). */
export const displayUrl = (session: string) => `/admin/photo-editor/display?session=${encodeURIComponent(session)}`;
// The display window as it opens, before it is put or dragged on its screen.
const WINDOW_FEATURES = 'popup,width=1280,height=800';

interface ScreenDetails {
  currentScreen: unknown;
  screens: Array<{ availLeft: number; availTop: number; availWidth: number; availHeight: number }>;
}

/**
 * Chromium's Window Management API: puts the window on another screen,
 * filling it. Asks for the permission the first time. False where that is
 * not to be had: no such API, permission refused, or one screen.
 */
async function placeOnOtherScreen(target: Window): Promise<boolean> {
  const { getScreenDetails } = window as Window & { getScreenDetails?: () => Promise<ScreenDetails> };
  if (!getScreenDetails) return false;
  try {
    const { currentScreen, screens } = await getScreenDetails.call(window);
    const other = screens.find((screen) => screen !== currentScreen);
    if (!other) return false;
    target.moveTo(other.availLeft, other.availTop);
    target.resizeTo(other.availWidth, other.availHeight);
    return true;
  } catch {
    return false;
  }
}

/**
 * The editor's second display (issue 2619): a window with the picture
 * alone, for another screen, told what the editor shows (displaySync.ts).
 * Opened only by `toggle`, from a click; `state` is what the editor shows
 * now, null while it has nothing of its own to show.
 */
export function useSecondDisplay(state: DisplayState | null) {
  const { t } = useTranslation();
  const [session] = useState(newDisplaySession);
  const [attached, setAttached] = useState(false);
  const link = useRef<ReturnType<typeof openEditorEnd> | null>(null);
  const opened = useRef<Window | null>(null);
  const shown = useRef(state);
  shown.current = state;
  // Every render may have changed what is shown; the link sends at most one an animation frame.
  useEffect(() => { if (state) link.current?.publish(state); });
  // The editor closes, or its page goes: its display window goes with it.
  useEffect(() => {
    const leave = () => {
      link.current?.close();
      opened.current?.close();
      opened.current = null;
    };
    window.addEventListener('pagehide', leave);
    return () => {
      window.removeEventListener('pagehide', leave);
      leave();
    };
  }, []);

  const toggle = useCallback(() => {
    if (attached) {
      link.current?.release();
      opened.current?.close();
      opened.current = null;
      return;
    }
    link.current ??= openEditorEnd(session, { onAttached: () => setAttached(true), onDetached: () => setAttached(false) });
    if (shown.current) link.current.publish(shown.current);
    const target = window.open(displayUrl(session), `picpeak-display-${session}`, WINDOW_FEATURES);
    if (!target) {
      notify.error(t('photoEditor.display.blocked', 'The browser blocked the display window. Allow pop-ups for this site and try again.'));
      return;
    }
    opened.current = target;
    void placeOnOtherScreen(target).then((placed) => notify.info(placed
      ? t('photoEditor.display.placed', 'The display window is on your other screen. Press F there for fullscreen.')
      : t('photoEditor.display.hint', 'Drag the display window to your other screen and press F there for fullscreen.')));
  }, [attached, session, t]);

  return { attached, toggle };
}
