/**
 * The editor's side of the second display (issue 2619): opening the window,
 * telling it what the editor shows, and letting it go.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { displayChannel } from '../displaySync';
import { openEditor, resetEditorMocks, service, toast } from './editorTestKit';
import { installBroadcastChannel, tap } from './fakeBroadcastChannel';

const popup = () => ({ closed: false, close: vi.fn(), moveTo: vi.fn(), resizeTo: vi.fn() });
let opened: ReturnType<typeof popup> | null;
const open = vi.fn();

beforeEach(() => {
  resetEditorMocks();
  installBroadcastChannel();
  opened = popup();
  open.mockReset().mockImplementation(() => opened);
  vi.stubGlobal('open', open);
  delete (window as any).getScreenDetails;
});
afterEach(() => { delete (window as any).getScreenDetails; });

const button = () => screen.getByRole('button', { name: 'Second display' });
/** Opens the display window and answers as it would. */
async function attach() {
  await userEvent.click(button());
  const session = new URL(open.mock.calls[0][0], 'http://x').searchParams.get('session')!;
  const display = tap(displayChannel(session));
  display.say({ type: 'hello' });
  await waitFor(() => expect(button()).toHaveAttribute('aria-pressed', 'true'));
  return display;
}
const states = (display: ReturnType<typeof tap>) => display.heard.filter((message) => message.type === 'state').map((message) => message.state);
const lastState = (display: ReturnType<typeof tap>) => states(display)[states(display).length - 1];

describe('the second display, from the editor', () => {
  it('opens a window of its own on the click, and tells it what the editor shows', async () => {
    await openEditor();
    expect(button()).toHaveAttribute('aria-pressed', 'false');
    expect(open).not.toHaveBeenCalled();
    const display = await attach();
    expect(open).toHaveBeenCalledTimes(1);
    expect(open.mock.calls[0][0]).toMatch(/^\/admin\/photo-editor\/display\?session=\w+$/);
    expect(open.mock.calls[0][2]).toContain('popup');
    expect(lastState(display)).toMatchObject({ eventId: 1, photoId: 1, compare: 'after', markings: false, zoom: { scale: null } });
    expect(lastState(display).params.exposure).toBe(0);
  });

  it('sends every change: the edit, the view, the next photo', async () => {
    await openEditor();
    const display = await attach();
    fireEvent.change(screen.getByLabelText('photoEditor.sliders.exposure'), { target: { value: '1' } });
    await waitFor(() => expect(lastState(display).params.exposure).toBe(1));
    fireEvent.keyDown(window, { key: 'y' });
    await waitFor(() => expect(lastState(display).compare).toBe('side-lr'));
    // The crop frame is the editor's: the display shows the result, whole.
    fireEvent.keyDown(window, { key: 'r' });
    await waitFor(() => expect(lastState(display).compare).toBe('after'));
    fireEvent.keyDown(window, { key: 'r' });
    // Moving on saves the edit first.
    service.save.mockImplementation(async (_event: number, _photo: number, params: unknown) => ({ params }));
    await userEvent.click(screen.getByRole('button', { name: 'Next photo' }));
    await waitFor(() => expect(lastState(display).photoId).toBe(2));
    // Nothing but ids and the edit goes over the channel.
    expect(Object.keys(lastState(display)).sort()).toEqual(['compare', 'eventId', 'highlighted', 'markings', 'params', 'photoId', 'split', 'zoom']);
  });

  it('resets the button when the display window is closed', async () => {
    await openEditor();
    const display = await attach();
    display.say({ type: 'bye' });
    await waitFor(() => expect(button()).toHaveAttribute('aria-pressed', 'false'));
  });

  it('closes the display window with a second click, and with the editor', async () => {
    const view = await openEditor();
    const display = await attach();
    await userEvent.click(button());
    expect(display.heard[display.heard.length - 1]).toEqual({ type: 'closed' });
    expect(opened!.close).toHaveBeenCalledTimes(1);
    expect(button()).toHaveAttribute('aria-pressed', 'false');
    // Open again, then the editor goes.
    opened = popup();
    await userEvent.click(button());
    display.say({ type: 'hello' });
    await waitFor(() => expect(button()).toHaveAttribute('aria-pressed', 'true'));
    const before = display.heard.length;
    view.unmount();
    expect(display.heard.slice(before)).toContainEqual({ type: 'closed' });
    expect(opened!.close).toHaveBeenCalledTimes(1);
  });

  it('closes the display window when the editor\'s page goes, once', async () => {
    const view = await openEditor();
    const display = await attach();
    window.dispatchEvent(new Event('pagehide'));
    expect(display.heard[display.heard.length - 1]).toEqual({ type: 'closed' });
    expect(opened!.close).toHaveBeenCalledTimes(1);
    const heard = display.heard.length;
    expect(() => view.unmount()).not.toThrow();
    expect(display.heard).toHaveLength(heard);
  });

  it('says so when the browser blocks the window', async () => {
    open.mockReturnValue(null);
    await openEditor();
    await userEvent.click(button());
    expect(toast.error).toHaveBeenCalledWith('The browser blocked the display window. Allow pop-ups for this site and try again.', expect.anything());
    expect(button()).toHaveAttribute('aria-pressed', 'false');
  });

  it('puts the window on the other screen where the browser can, asking on that click', async () => {
    const here = { availLeft: 0, availTop: 0, availWidth: 1920, availHeight: 1080 };
    const there = { availLeft: 1920, availTop: -200, availWidth: 3840, availHeight: 2160 };
    const getScreenDetails = vi.fn().mockResolvedValue({ currentScreen: here, screens: [here, there] });
    (window as any).getScreenDetails = getScreenDetails;
    await openEditor();
    expect(getScreenDetails).not.toHaveBeenCalled();
    await userEvent.click(button());
    await waitFor(() => expect(opened!.moveTo).toHaveBeenCalledWith(1920, -200));
    expect(opened!.resizeTo).toHaveBeenCalledWith(3840, 2160);
    expect(toast.info).toHaveBeenCalledWith('The display window is on your other screen. Press F there for fullscreen.', expect.anything());
  });

  it('gives a hint where it cannot: no such API, permission refused, or one screen', async () => {
    const hint = 'Drag the display window to your other screen and press F there for fullscreen.';
    await openEditor();
    await userEvent.click(button());
    await waitFor(() => expect(toast.info).toHaveBeenCalledWith(hint, expect.anything()));
    expect(opened!.moveTo).not.toHaveBeenCalled();
    // Refused.
    await userEvent.click(button());
    toast.info.mockClear();
    (window as any).getScreenDetails = vi.fn().mockRejectedValue(new Error('denied'));
    await userEvent.click(button());
    await waitFor(() => expect(toast.info).toHaveBeenCalledWith(hint, expect.anything()));
    // One screen.
    await userEvent.click(button());
    toast.info.mockClear();
    const only = { availLeft: 0, availTop: 0, availWidth: 1920, availHeight: 1080 };
    (window as any).getScreenDetails = vi.fn().mockResolvedValue({ currentScreen: only, screens: [only] });
    await userEvent.click(button());
    await waitFor(() => expect(toast.info).toHaveBeenCalledWith(hint, expect.anything()));
    expect(opened!.moveTo).not.toHaveBeenCalled();
  });
});
