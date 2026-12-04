/**
 * The photo editor in fullscreen and as a picture alone (issue 2619), and
 * the larger preview a large screen gets.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { lastFrame, openEditor, rendererView, resetEditorMocks, service, state, toast } from './editorTestKit';

let fullscreenElement: Element | null = null;
const show = (element: Element | null) => { fullscreenElement = element; document.dispatchEvent(new Event('fullscreenchange')); };
const request = vi.fn(async function request(this: Element) { show(this); });
const exit = vi.fn(async () => { show(null); });

beforeEach(() => {
  resetEditorMocks();
  fullscreenElement = null;
  request.mockClear();
  exit.mockClear();
  Object.defineProperty(document, 'fullscreenElement', { configurable: true, get: () => fullscreenElement });
  Object.defineProperty(document, 'fullscreenEnabled', { configurable: true, get: () => true });
  (HTMLElement.prototype as any).requestFullscreen = request;
  (document as any).exitFullscreen = exit;
});

const key = (init: KeyboardEventInit) => fireEvent.keyDown(window, init);
const editor = () => screen.getByRole('dialog', { name: 'Edit photo' });

describe('fullscreen', () => {
  it('puts the editor itself into fullscreen with F and its button, and leaves it the same way', async () => {
    await openEditor();
    key({ key: 'f' });
    expect(request).toHaveBeenCalledTimes(1);
    expect(request.mock.contexts[0]).toBe(editor());
    await userEvent.click(await screen.findByRole('button', { name: 'Leave fullscreen' }));
    expect(exit).toHaveBeenCalledTimes(1);
    await userEvent.click(await screen.findByRole('button', { name: 'Fullscreen' }));
    expect(request).toHaveBeenCalledTimes(2);
  });

  it('never closes on the Escape that leaves fullscreen', async () => {
    const onClose = vi.fn();
    await openEditor({ onClose });
    fireEvent.change(screen.getByLabelText('photoEditor.sliders.exposure'), { target: { value: '1' } });
    key({ key: 'f' });
    const settled = () => new Promise((resolve) => setTimeout(resolve, 30));
    // A browser that hands the key on while it leaves fullscreen...
    key({ key: 'Escape' });
    await settled();
    expect(screen.queryByRole('dialog', { name: 'Save the edit?' })).toBeNull();
    // ...and one that leaves first and then delivers it.
    act(() => { void exit(); });
    key({ key: 'Escape' });
    await settled();
    expect(screen.queryByRole('dialog', { name: 'Save the edit?' })).toBeNull();
    expect(onClose).not.toHaveBeenCalled();
    // A later Escape is the editor's again.
    await new Promise((resolve) => setTimeout(resolve, 600));
    key({ key: 'Escape' });
    expect(await screen.findByRole('dialog', { name: 'Save the edit?' })).toBeInTheDocument();
  });

  it('keeps what it opens inside the editor, where fullscreen shows it', async () => {
    await openEditor();
    await userEvent.click(screen.getByRole('button', { name: 'Copy to photos…' }));
    expect(editor().contains(screen.getByRole('dialog', { name: 'Copy settings to photos' }))).toBe(true);
    fireEvent.keyDown(document, { key: 'Escape' });
    fireEvent.change(screen.getByLabelText('photoEditor.sliders.exposure'), { target: { value: '1' } });
    key({ key: 'Escape' });
    expect(editor().contains(await screen.findByRole('dialog', { name: 'Save the edit?' }))).toBe(true);
    // Its messages too: a container of its own, and every toast sent there.
    expect(editor().contains(screen.getByTestId('toasts'))).toBe(true);
    fireEvent.keyDown(document, { key: 'Escape' });
    key({ key: 'c', ctrlKey: true, shiftKey: true });
    expect(toast.info).toHaveBeenLastCalledWith('Settings copied', { containerId: screen.getByTestId('toasts').dataset.container });
  });
});

describe('the picture alone', () => {
  it('hides the toolbar, the panel and the footer with H, and keeps the shortcuts', async () => {
    await openEditor();
    key({ key: 'h' });
    expect(screen.queryByRole('complementary', { name: 'Adjustments' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Next photo' })).toBeNull();
    expect(screen.queryByText(/Guests see the saved edit/)).toBeNull();
    key({ key: 'y' });
    expect(lastFrame().panes).toHaveLength(2);
    await userEvent.click(screen.getByRole('button', { name: 'Show panels' }));
    expect(screen.getByRole('complementary', { name: 'Adjustments' })).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Hide panels' }));
    expect(screen.queryByRole('complementary', { name: 'Adjustments' })).toBeNull();
  });
});

describe('a larger preview', () => {
  const large = () => Object.assign(rendererView, { width: 2048, height: 1365, base: { width: 2048, height: 1365 } });
  const jpeg = () => service.get.mockImplementation(async (_e: number, id: number) => ({ ...state(id), raw: false }));

  it('is fetched once the view is at what the first one resolves, and drawn in its place', async () => {
    large();
    jpeg();
    await openEditor();
    expect(service.baseImage).toHaveBeenCalledTimes(1);
    expect(service.baseImage.mock.calls[0][2]).toMatchObject({ size: 2048 });
    key({ key: 'z' });
    await waitFor(() => expect(service.baseImage).toHaveBeenCalledTimes(2));
    expect(service.baseImage.mock.calls[1][2]).toMatchObject({ size: 4096 });
    await waitFor(() => expect(rendererView.instances).toHaveLength(2));
    // Not again for the same photo.
    key({ key: 'z' });
    key({ key: 'z' });
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(service.baseImage).toHaveBeenCalledTimes(2);
  });

  it('is not asked for when the photo has no more pixels, or the GPU takes no such texture', async () => {
    large();
    service.get.mockImplementation(async (_e: number, id: number) => ({ ...state(id), raw: false, width: 2048, height: 1365 }));
    const first = await openEditor();
    key({ key: 'z' });
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(service.baseImage).toHaveBeenCalledTimes(1);
    first.unmount();
    jpeg();
    rendererView.maxTexture = 2048;
    await openEditor();
    key({ key: 'z' });
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(service.baseImage).toHaveBeenCalledTimes(2);
    expect(service.baseImage.mock.calls[1][2]).toMatchObject({ size: 2048 });
  });

  it('stays at 2048 px for a RAW, and says so', async () => {
    large();
    await openEditor();
    key({ key: 'z' });
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(service.baseImage).not.toHaveBeenCalled();
    expect(screen.getByText('RAW preview at 2048 px, not full resolution')).toBeInTheDocument();
  });
});
