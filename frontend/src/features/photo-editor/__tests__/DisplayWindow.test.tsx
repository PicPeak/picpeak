/**
 * The second display's window (issue 2619): the picture alone, following
 * the editor that opened it.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { DEFAULT_PARAMS } from '../editMath';
import { type DisplayState, displayChannel } from '../displaySync';
import { FIT } from '../viewLayout';
import { lastFrame, openDisplay, rendererView, resetEditorMocks, service } from './editorTestKit';
import { installBroadcastChannel, tap } from './fakeBroadcastChannel';

const shown = (over: Partial<DisplayState> = {}): DisplayState => ({
  eventId: 1, photoId: 7, params: { ...DEFAULT_PARAMS, exposure: 1 }, compare: 'after', split: 0.5, zoom: FIT, markings: false, highlighted: null, ...over,
});
const close = vi.fn();
let editor: ReturnType<typeof tap>;
const tell = (state: DisplayState) => editor.say({ type: 'state', state });
const picture = () => waitFor(() => expect(screen.getByRole('img').getAttribute('data-backend')).toBeTruthy());

beforeEach(() => {
  resetEditorMocks();
  installBroadcastChannel();
  close.mockClear();
  vi.stubGlobal('close', close);
  editor = tap(displayChannel('s1'));
});

describe('the display window', () => {
  it('waits for the editor until it hears from one', async () => {
    openDisplay();
    expect(editor.heard).toEqual([{ type: 'hello' }]);
    expect(screen.getByText('Waiting for the editor…')).toBeInTheDocument();
    expect(service.get).not.toHaveBeenCalled();
  });

  it('shows the photo the editor is on with the edit being worked on, and follows it', async () => {
    openDisplay();
    tell(shown());
    await picture();
    expect(service.get).toHaveBeenCalledWith(1, 7);
    expect(screen.queryByText('Waiting for the editor…')).toBeNull();
    await waitFor(() => expect(lastFrame().params.exposure).toBe(1));
    expect(lastFrame().mode).toBe('edit');
    tell(shown({ params: { ...DEFAULT_PARAMS, exposure: -2 } }));
    await waitFor(() => expect(lastFrame().params.exposure).toBe(-2));
    // The next photo.
    tell(shown({ photoId: 8 }));
    await waitFor(() => expect(service.get).toHaveBeenCalledWith(1, 8));
    await waitFor(() => expect(rendererView.instances).toHaveLength(2));
  });

  it('shows the result alone unless asked for the original or the editor\'s own comparison', async () => {
    openDisplay();
    tell(shown({ compare: 'side-lr' }));
    await picture();
    const panes = () => lastFrame().panes.map((pane: { before: boolean }) => pane.before);
    await waitFor(() => expect(panes()).toEqual([false]));
    await userEvent.click(screen.getByRole('radio', { name: 'Before' }));
    await waitFor(() => expect(panes()).toEqual([true]));
    await userEvent.click(screen.getByRole('radio', { name: 'As in the editor' }));
    await waitFor(() => expect(panes()).toEqual([true, false]));
    expect(screen.getByRole('radio', { name: 'As in the editor' })).toHaveAttribute('aria-checked', 'true');
  });

  it('takes the editor\'s zoom while it shows what the editor shows, and fits otherwise', async () => {
    Object.assign(rendererView, { width: 2048, height: 1365, base: { width: 2048, height: 1365 } });
    openDisplay();
    tell(shown({ zoom: { scale: 1 / 3, x: 0.25, y: 0.25 } }));
    await picture();
    // A third of a stage pixel per pixel of the 6000 px photo: 2000 px wide, more than the stage.
    await waitFor(() => expect(lastFrame().panes[0].image.width).toBeCloseTo(2000, 0));
    await userEvent.click(screen.getByRole('radio', { name: 'Before' }));
    await waitFor(() => expect(lastFrame().panes[0].image.width).toBeLessThan(1000));
  });

  it('lays guests\' markings over the picture while the editor shows them', async () => {
    service.drawnComments.mockResolvedValue([{
      id: 5, feedback_type: 'comment', guest_name: 'Ann', created_at: '2026-11-01T10:00:00Z', comment_text: 'here', is_hidden: false, is_approved: true,
      annotation: { v: 1, strokes: [{ t: 'arrow', c: 0, p: [[0.2, 0.2], [0.4, 0.4]] }] },
    }]);
    openDisplay();
    tell(shown());
    await picture();
    expect(screen.queryByTestId('markings-overlay')).toBeNull();
    expect(service.drawnComments).not.toHaveBeenCalled();
    tell(shown({ markings: true, highlighted: 5 }));
    const overlay = await screen.findByTestId('markings-overlay');
    expect(service.drawnComments).toHaveBeenCalledWith(1, 7);
    expect(overlay.querySelector('[data-marking="5"]')).toHaveAttribute('data-highlight', 'on');
  });

  it('goes into fullscreen with F and its button', async () => {
    const request = vi.fn(async () => {});
    (HTMLElement.prototype as any).requestFullscreen = request;
    Object.defineProperty(document, 'fullscreenEnabled', { configurable: true, get: () => true });
    openDisplay();
    fireEvent.keyDown(window, { key: 'f' });
    expect(request).toHaveBeenCalledTimes(1);
    await userEvent.click(screen.getByRole('button', { name: 'Fullscreen (F)' }));
    expect(request).toHaveBeenCalledTimes(2);
  });

  it('takes the studio\'s key for fullscreen', async () => {
    const request = vi.fn(async () => {});
    (HTMLElement.prototype as any).requestFullscreen = request;
    Object.defineProperty(document, 'fullscreenEnabled', { configurable: true, get: () => true });
    service.settings.mockResolvedValue({ auto_develop_raw: false, shortcuts: { fullscreen: [{ key: 'k' }] } });
    openDisplay();
    await waitFor(() => expect(service.settings).toHaveBeenCalled());
    await new Promise((r) => setTimeout(r, 0));
    fireEvent.keyDown(window, { key: 'f' });
    expect(request).not.toHaveBeenCalled();
    fireEvent.keyDown(window, { key: 'k' });
    expect(request).toHaveBeenCalledTimes(1);
  });

  it('closes when the editor closes or lets it go; one that cannot close waits again', async () => {
    openDisplay();
    tell(shown());
    await picture();
    editor.say({ type: 'closed' });
    await waitFor(() => expect(close).toHaveBeenCalledTimes(1));
    expect(await screen.findByText('Waiting for the editor…')).toBeInTheDocument();
  });

  it('tells the editor when it is closed, once', async () => {
    const view = openDisplay();
    window.dispatchEvent(new Event('pagehide'));
    expect(editor.heard).toEqual([{ type: 'hello' }, { type: 'bye' }]);
    expect(() => view.unmount()).not.toThrow();
    expect(editor.heard).toHaveLength(2);
  });

  it('waits, and asks nobody, when opened without an editor\'s address', () => {
    openDisplay('');
    expect(screen.getByText('Waiting for the editor…')).toBeInTheDocument();
    expect(editor.heard).toEqual([]);
  });
});

describe('what lies over the picture', () => {
  it('has a backdrop of its own: the UI tokens take no opacity modifier (STYLING.md)', async () => {
    const { readdirSync, readFileSync } = await import('fs');
    const { join } = await import('path');
    const dir = join(__dirname, '..');
    for (const file of readdirSync(dir).filter((name) => name.endsWith('.tsx'))) {
      const tokensWithAlpha = readFileSync(join(dir, file), 'utf8').match(/\b(?:bg|text|border)-(?:shell|panel|canvas|inset|hover|line|body|heading|muted)\/\d+/g);
      expect([file, tokensWithAlpha]).toEqual([file, null]);
    }
  });
});
