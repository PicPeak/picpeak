/**
 * The preview follows the screen's pixel density (issue 2619). A window
 * dragged to a screen with another density keeps its CSS size, so nothing
 * that watches sizes notices: the frame, the zoom steps and the request for
 * a larger base follow the density itself. The second display's too.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { act, screen, waitFor } from '@testing-library/react';
import { DEFAULT_PARAMS } from '../editMath';
import { displayChannel } from '../displaySync';
import { FIT } from '../viewLayout';
import { lastFrame, openDisplay, openEditor, rendererView, resetEditorMocks, service, stageSize, state } from './editorTestKit';
import { installBroadcastChannel, tap } from './fakeBroadcastChannel';

// The browser's resolution media queries: each fires once, when the
// density is no longer the one it was asked about.
type Listener = () => void;
let queries: Array<{ query: string; listeners: Set<Listener> }> = [];
const moveToScreenWith = (density: number) => {
  Object.defineProperty(window, 'devicePixelRatio', { configurable: true, value: density });
  act(() => {
    for (const { query, listeners } of [...queries]) {
      if (query !== `(resolution: ${density}dppx)`) [...listeners].forEach((listener) => listener());
    }
  });
};

beforeEach(() => {
  resetEditorMocks();
  queries = [];
  Object.defineProperty(window, 'devicePixelRatio', { configurable: true, value: 1 });
  Object.defineProperty(window, 'matchMedia', {
    configurable: true,
    value: (query: string) => {
      const entry = { query, listeners: new Set<Listener>() };
      queries.push(entry);
      return {
        media: query,
        matches: true,
        addEventListener: (_type: string, listener: Listener) => entry.listeners.add(listener),
        removeEventListener: (_type: string, listener: Listener) => entry.listeners.delete(listener),
      };
    },
  });
});
afterEach(() => {
  Object.defineProperty(window, 'devicePixelRatio', { configurable: true, value: 1 });
  delete (window as { matchMedia?: unknown }).matchMedia;
});

describe('another pixel density', () => {
  it('draws the frame at the new density and counts the zoom from it, again and again', async () => {
    await openEditor();
    expect(lastFrame().density).toBe(1);
    const label = () => screen.getByTestId('zoom-level').textContent;
    const before = label();
    moveToScreenWith(2);
    await waitFor(() => expect(lastFrame().density).toBe(2));
    expect(label()).not.toBe(before);
    // The listener is armed for the density it has now.
    moveToScreenWith(1.5);
    await waitFor(() => expect(lastFrame().density).toBe(1.5));
    moveToScreenWith(1);
    await waitFor(() => expect(lastFrame().density).toBe(1));
    expect(label()).toBe(before);
  });

  it('asks for the larger base once the denser screen shows more than the first resolves', async () => {
    Object.assign(rendererView, { width: 2048, height: 1365, base: { width: 2048, height: 1365 } });
    Object.assign(stageSize, { width: 1200, height: 800 });
    service.get.mockImplementation(async (_e: number, id: number) => ({ ...state(id), raw: false }));
    await openEditor();
    // 1200 CSS pixels show 2048 at 59%: the first base is enough.
    expect(service.baseImage).toHaveBeenCalledTimes(1);
    moveToScreenWith(2);
    await waitFor(() => expect(service.baseImage).toHaveBeenCalledTimes(2));
    expect(service.baseImage.mock.calls[1][2]).toMatchObject({ size: 4096 });
  });

  it('is followed by the second display as well', async () => {
    installBroadcastChannel();
    const editor = tap(displayChannel('s1'));
    openDisplay();
    editor.say({ type: 'state', state: { eventId: 1, photoId: 7, params: DEFAULT_PARAMS, compare: 'after', split: 0.5, zoom: FIT, markings: false, highlighted: null } });
    await waitFor(() => expect(lastFrame()?.density).toBe(1));
    moveToScreenWith(2);
    await waitFor(() => expect(lastFrame().density).toBe(2));
  });

  it('leaves no listener behind when the editor closes', async () => {
    const view = await openEditor();
    moveToScreenWith(2);
    view.unmount();
    expect(queries.reduce((count, { listeners }) => count + listeners.size, 0)).toBe(0);
  });
});
