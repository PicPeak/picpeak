/**
 * The stage of the photo editor (issue 2619): the preview keeps the photo's
 * shape, the compare modes, zoom and pan, and what it says while a photo
 * loads or cannot be shown.
 */
import { StrictMode } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { editorReady, lastFrame, openEditor, rendererView, resetEditorMocks, service, state, toast } from './editorTestKit';
import { DEFAULT_PARAMS } from '../editMath';

beforeEach(resetEditorMocks);

const key = (init: KeyboardEventInit) => fireEvent.keyDown(window, init);
const stage = () => screen.getByTestId('editor-stage');

describe('the preview in the stage', () => {
  const cases: Array<[string, number, number]> = [['a landscape photo', 600, 400], ['a portrait photo', 400, 600], ['a 4:5 crop', 480, 600]];
  for (const [name, width, height] of cases) {
    it(`draws ${name} in its own shape, inside the stage's box`, async () => {
      rendererView.width = width;
      rendererView.height = height;
      await openEditor();
      const frame = lastFrame();
      // The canvas covers the box inside the padding; the picture is fitted into it.
      expect(frame).toMatchObject({ width: 968, height: 668 });
      const { image } = frame.panes[0];
      expect(image.width / image.height).toBeCloseTo(width / height, 6);
      expect(image.width).toBeLessThanOrEqual(968);
      expect(image.height).toBeLessThanOrEqual(668);
      expect(Math.max(image.width / 968, image.height / 668)).toBeCloseTo(1, 6);
    });
  }

  it('draws under StrictMode too, where every effect is set up twice (the dev server)', async () => {
    await openEditor({}, { wrapper: StrictMode });
    expect(lastFrame()).toMatchObject({ width: 968, height: 668 });
  });

  it('does not enlarge a small photo beyond its own pixels', async () => {
    service.get.mockImplementation(async (_e: number, id: number) => ({ ...state(id), width: 600, height: 400 }));
    await openEditor();
    expect(lastFrame().panes[0].image).toMatchObject({ width: 600, height: 400 });
  });
});

describe('before and after', () => {
  it('shows both side by side with Y, stacked with Alt+Y, and one split picture with Shift+Y', async () => {
    await openEditor();
    expect(lastFrame().panes.map((p: any) => p.before)).toEqual([false]);
    key({ key: 'y' });
    expect(lastFrame().panes.map((p: any) => p.before)).toEqual([true, false]);
    expect(lastFrame().panes[1].image.x).toBeGreaterThan(lastFrame().panes[0].image.x);
    expect(screen.getByText('Before')).toBeInTheDocument();
    expect(screen.getByText('After')).toBeInTheDocument();
    key({ key: 'Y', shiftKey: true });
    expect(lastFrame().panes[0].image).toEqual(lastFrame().panes[1].image);
    expect(screen.getByRole('separator', { name: 'Before / after divider' })).toBeInTheDocument();
    key({ key: 'y', altKey: true });
    expect(lastFrame().panes[1].image.y).toBeGreaterThan(lastFrame().panes[0].image.y);
    key({ key: 'y', altKey: true });
    expect(lastFrame().panes).toHaveLength(1);
  });

  it('toggles "before" alone with B, and offers every mode in the toolbar', async () => {
    await openEditor();
    key({ key: 'b' });
    expect(lastFrame().panes).toMatchObject([{ before: true }]);
    await userEvent.click(screen.getByRole('radio', { name: 'Split left / right' }));
    expect(lastFrame().panes).toHaveLength(2);
    expect(screen.getByRole('radio', { name: 'Split left / right' })).toHaveAttribute('aria-checked', 'true');
    await userEvent.click(screen.getByRole('radio', { name: 'After only' }));
    expect(lastFrame().panes).toMatchObject([{ before: false }]);
  });

  it('moves the divider of a split with the keys, and centres it on a double click', async () => {
    await openEditor();
    key({ key: 'Y', shiftKey: true });
    const divider = screen.getByRole('separator', { name: 'Before / after divider' });
    expect(divider).toHaveAttribute('aria-valuenow', '50');
    fireEvent.keyDown(divider, { key: 'ArrowRight' });
    expect(divider).toHaveAttribute('aria-valuenow', '52');
    fireEvent.keyDown(divider, { key: 'ArrowLeft', shiftKey: true });
    expect(divider).toHaveAttribute('aria-valuenow', '42');
    expect(lastFrame().panes[0].clip.width).toBeCloseTo(0.42 * lastFrame().panes[0].image.width, 3);
    fireEvent.doubleClick(divider);
    expect(divider).toHaveAttribute('aria-valuenow', '50');
  });

  it('goes back to "after" alone in crop mode', async () => {
    await openEditor();
    key({ key: 'y' });
    key({ key: 'r' });
    expect(lastFrame()).toMatchObject({ mode: 'frame', panes: [{ before: false }] });
    // Choosing a comparison leaves crop mode.
    key({ key: 'y' });
    expect(lastFrame().mode).toBe('edit');
    expect(lastFrame().panes).toHaveLength(2);
  });
});

describe('zoom and pan', () => {
  const zoomLabel = () => screen.getByTestId('zoom-level').textContent;
  // A preview larger than the stage, of a larger original.
  beforeEach(() => Object.assign(rendererView, { width: 2048, height: 1365, base: { width: 2048, height: 1365 } }));

  it('toggles between fit and 100% with Z and a double click, steps with Ctrl +/-, fits with Ctrl 0', async () => {
    await openEditor();
    const fit = lastFrame().panes[0].image.width;
    expect(zoomLabel()).toMatch(/^Fit/);
    key({ key: 'z' });
    // One pixel of the preview per device pixel (jsdom: a device pixel is a CSS pixel).
    expect(lastFrame().panes[0].image.width).toBeCloseTo(2048, 3);
    expect(zoomLabel()).toBe('100%');
    key({ key: 'z' });
    expect(lastFrame().panes[0].image.width).toBeCloseTo(fit, 6);
    key({ key: '+', ctrlKey: true, shiftKey: true });
    expect(lastFrame().panes[0].image.width).toBeGreaterThan(fit);
    key({ key: '-', metaKey: true });
    expect(lastFrame().panes[0].image.width).toBeCloseTo(fit, 6);
    fireEvent.doubleClick(stage(), { clientX: 400, clientY: 300 });
    expect(zoomLabel()).toBe('100%');
    key({ key: '0', ctrlKey: true });
    expect(zoomLabel()).toMatch(/^Fit/);
  });

  it('zooms on the wheel and pans with a drag once the picture is larger than the stage', async () => {
    await openEditor();
    const fit = lastFrame().panes[0].image.width;
    fireEvent.wheel(stage(), { deltaY: -240, clientX: 484, clientY: 334 });
    expect(lastFrame().panes[0].image.width).toBeGreaterThan(fit);
    const before = lastFrame().panes[0].image.x;
    // jsdom's PointerEvent carries no coordinates; the handlers read clientX/Y only.
    const pointer = (type: string, clientX: number, buttons = 1, target: Element = stage()) => fireEvent(target, new MouseEvent(type, { bubbles: true, clientX, clientY: 300, button: 0, buttons }));
    pointer('pointerdown', 400);
    pointer('pointermove', 340);
    pointer('pointerup', 340, 0);
    expect(lastFrame().panes[0].image.x).toBeCloseTo(before - 60, 3);

    // Released over the panel beside the stage: the stage never sees that
    // release, and moving back over the picture must not pan.
    pointer('pointerdown', 400);
    pointer('pointerup', 1100, 0, document.body);
    pointer('pointermove', 340, 0);
    expect(lastFrame().panes[0].image.x).toBeCloseTo(before - 60, 3);
    // Released outside the window, where no release is heard at all.
    pointer('pointerdown', 400);
    pointer('pointermove', 300, 0);
    expect(lastFrame().panes[0].image.x).toBeCloseTo(before - 60, 3);
    pointer('pointermove', 250, 0);
    expect(lastFrame().panes[0].image.x).toBeCloseTo(before - 60, 3);
  });

  it('keeps both panes of a comparison at the same zoom and place', async () => {
    await openEditor();
    key({ key: 'y' });
    key({ key: 'z' });
    const [left, right] = lastFrame().panes;
    expect(left.image.width).toBe(right.image.width);
    expect(left.image.x - left.clip.x).toBeCloseTo(right.image.x - right.clip.x, 6);
  });

  it('goes beyond 100 %: 200, 400 and 800 % from the zoom menu, the keys and a pinch (round 5b)', async () => {
    await openEditor();
    await userEvent.selectOptions(screen.getByRole('combobox', { name: 'Zoom' }), '400');
    expect(zoomLabel()).toBe('400%');
    expect(lastFrame().panes[0].image.width).toBeCloseTo(2048 * 4, 3);
    key({ key: '+', ctrlKey: true });
    expect(zoomLabel()).toBe('800%');
    key({ key: '+', ctrlKey: true });
    expect(zoomLabel()).toBe('800%');
    key({ key: '0', ctrlKey: true });
    // Two fingers apart: the picture grows about their middle.
    const touch = (type: string, pointerId: number, clientX: number) => {
      const event = new MouseEvent(type, { bubbles: true, clientX, clientY: 300, button: 0, buttons: 1 });
      Object.assign(event, { pointerId, pointerType: 'touch' });
      fireEvent(stage(), event);
    };
    const fit = lastFrame().panes[0].image.width;
    touch('pointerdown', 1, 400);
    touch('pointerdown', 2, 500);
    touch('pointermove', 2, 700);
    touch('pointerup', 2, 700);
    touch('pointerup', 1, 400);
    expect(lastFrame().panes[0].image.width).toBeCloseTo(fit * 3, 0);
  });

  it('says so when 100% is the preview\'s, not the photo\'s', async () => {
    service.get.mockImplementation(async (_e: number, id: number) => ({ ...state(id), raw: false }));
    await openEditor();
    expect(screen.queryByText(/not full resolution/)).toBeNull();
    key({ key: 'z' });
    expect(screen.getByText('Preview, not full resolution')).toBeInTheDocument();
  });
});

describe('loading', () => {
  it('dims the photo before and says what it waits for; an error offers a retry', async () => {
    let fail: (reason: unknown) => void = () => {};
    await openEditor();
    service.get.mockImplementation((_e: number, id: number) => (id === 2 ? new Promise((_resolve, reject) => { fail = reject; }) : Promise.resolve(state(id))));
    await userEvent.click(screen.getByRole('button', { name: 'Next photo' }));
    await waitFor(() => expect(screen.getByRole('status', { name: 'Loading photo…' })).toBeInTheDocument());
    expect(screen.getByLabelText('Edited preview').className).toMatch(/opacity-/);
    await act(async () => { fail(new Error('gone')); });
    expect(await screen.findByText('The photo could not be loaded for editing.')).toBeInTheDocument();
    service.get.mockImplementation(async (_e: number, id: number) => state(id));
    await userEvent.click(screen.getByRole('button', { name: 'Try again' }));
    await waitFor(() => expect(screen.queryByText('The photo could not be loaded for editing.')).toBeNull());
    expect(service.get).toHaveBeenLastCalledWith(1, 2);
  });

  it('says a RAW preview takes a moment while the develop is fetched', async () => {
    let release: (value: unknown) => void = () => {};
    service.developPreview.mockImplementation(() => new Promise((resolve) => { release = resolve; }));
    const { render } = await import('@testing-library/react');
    const { default: PhotoEditor } = await import('../PhotoEditor');
    const { photos } = await import('./editorTestKit');
    render(<PhotoEditor eventId={1} photos={photos} initialPhotoId={1} onClose={vi.fn()} onChanged={vi.fn()} />);
    expect(await screen.findByText(/Developing the RAW preview/)).toBeInTheDocument();
    await act(async () => { release({ width: 600, height: 400, data: new Uint16Array(600 * 400 * 3), exposureBias: 0 }); });
    await waitFor(() => expect(screen.queryByText(/Developing the RAW preview/)).toBeNull());
  });
});

describe('a camera RAW', () => {
  it('says that guests still see the camera\'s preview, and develops and saves this photo when asked to', async () => {
    service.save.mockImplementation(async (_e: number, id: number, params: any) => state(id, params));
    await openEditor();
    expect(screen.getByText(/Guests see the camera’s own preview/)).toBeInTheDocument();
    // The button says that it saves.
    await userEvent.click(screen.getByRole('button', { name: 'Develop and save' }));
    await waitFor(() => expect(service.save).toHaveBeenCalledWith(1, 1, expect.objectContaining({ develop: true })));
    await waitFor(() => expect(screen.queryByText(/Guests see the camera’s own preview/)).toBeNull());
    expect(screen.queryByText('Not saved')).toBeNull();
  });

  it('closes the notice without saving, for this photo only, by its close button or "Not now"', async () => {
    await openEditor();
    await userEvent.click(screen.getByRole('button', { name: 'Close the notice' }));
    expect(screen.queryByText(/Guests see the camera’s own preview/)).toBeNull();
    expect(service.save).not.toHaveBeenCalled();
    // The next RAW still says so; "Not now" closes it as well, nothing saved.
    await userEvent.click(screen.getByRole('button', { name: 'Next photo' }));
    await waitFor(() => expect(service.get).toHaveBeenCalledWith(1, 2));
    expect(await screen.findByText(/Guests see the camera’s own preview/)).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Not now' }));
    expect(screen.queryByText(/Guests see the camera’s own preview/)).toBeNull();
    expect(service.save).not.toHaveBeenCalled();
    // Back on the first photo: still closed for this session.
    await userEvent.click(screen.getByRole('button', { name: 'Previous photo' }));
    await waitFor(() => expect(service.get).toHaveBeenLastCalledWith(1, 1));
    await editorReady();
    expect(screen.queryByText(/Guests see the camera’s own preview/)).toBeNull();
  });

  it('offers "Don\'t show again" to an admin who may change the settings, and keeps it off when the studio turned it off', async () => {
    service.saveSettings.mockImplementation(async (change: object) => ({ auto_develop_raw: false, raw_notice: true, ...change }));
    await openEditor();
    expect(screen.queryByRole('button', { name: 'Don’t show again' })).toBeNull();
    cleanup();
    sessionStorage.clear();
    await openEditor({ canEditSettings: true });
    await userEvent.click(screen.getByRole('button', { name: 'Don’t show again' }));
    expect(service.saveSettings).toHaveBeenCalledWith({ raw_notice: false });
    await waitFor(() => expect(screen.queryByText(/Guests see the camera’s own preview/)).toBeNull());
    expect(service.save).not.toHaveBeenCalled();
    cleanup();
    service.settings.mockResolvedValue({ auto_develop_raw: false, raw_notice: false });
    await openEditor();
    await waitFor(() => expect(screen.queryByText(/Guests see the camera’s own preview/)).toBeNull());
  });

  it('has no such notice once it is developed, or for a JPEG', async () => {
    service.get.mockImplementation(async (_e: number, id: number) => state(id, { ...DEFAULT_PARAMS, develop: true }));
    await openEditor();
    expect(screen.queryByText(/Guests see the camera’s own preview/)).toBeNull();
  });

  it('says so when this browser can only show the camera\'s JPEG', async () => {
    rendererView.webgl2 = false;
    rendererView.backend = 'webgl';
    await openEditor();
    expect(screen.getByText(/cannot preview the RAW develop/)).toBeInTheDocument();
  });
});

describe('a lost GPU context', () => {
  it('builds the preview again', async () => {
    await openEditor();
    expect(rendererView.instances).toHaveLength(1);
    await act(async () => { rendererView.instances[0].onContextLost(); });
    await waitFor(() => expect(rendererView.instances).toHaveLength(2));
    expect(screen.getByLabelText('Edited preview')).toHaveAttribute('data-backend', 'webgl2');
  });

  it('keeps the unsaved edit and its undo when the preview has to be loaded again', async () => {
    await openEditor();
    fireEvent.change(screen.getByLabelText('photoEditor.sliders.exposure'), { target: { value: '1' } });
    // The context goes and this browser can no longer draw the RAW develop: the stage offers to try again.
    rendererView.webgl2 = false;
    await act(async () => { rendererView.instances[0].onContextLost(); });
    await userEvent.click(await screen.findByRole('button', { name: 'Try again' }));
    await waitFor(() => expect(screen.getByLabelText('photoEditor.sliders.exposure')).not.toBeDisabled());
    expect(screen.getByLabelText('photoEditor.sliders.exposure')).toHaveValue('1');
    expect(screen.getByText('Not saved')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Undo/ })).not.toBeDisabled();
  });

  it('neither moves on nor closes as saved while a reload holds unsaved work, pending or failed (Codex round 59)', async () => {
    const onClose = vi.fn();
    await openEditor({ onClose });
    fireEvent.change(screen.getByLabelText('photoEditor.sliders.exposure'), { target: { value: '1' } });
    // The reload of this photo does not come back (pending), then fails.
    let fail: (reason: unknown) => void = () => {};
    service.get.mockImplementation((_e: number, id: number) => (id === 1 ? new Promise((_r, reject) => { fail = reject; }) : Promise.resolve(state(id))));
    rendererView.webgl2 = false;
    await act(async () => { rendererView.instances[0].onContextLost(); });
    await userEvent.click(await screen.findByRole('button', { name: 'Try again' }));
    await userEvent.click(screen.getByRole('button', { name: 'Next photo' }));
    expect(service.get).not.toHaveBeenCalledWith(1, 2);
    expect(service.save).not.toHaveBeenCalled();
    await act(async () => { fail(new Error('Network Error')); });
    await userEvent.click(screen.getByRole('button', { name: 'Next photo' }));
    expect(service.get).not.toHaveBeenCalledWith(1, 2);
    // Save and close: the work cannot be saved now, so the editor stays.
    fireEvent.keyDown(window, { key: 'Escape' });
    await userEvent.click(await screen.findByRole('button', { name: /Save and close/ }));
    expect(onClose).not.toHaveBeenCalled();
    expect(service.save).not.toHaveBeenCalled();
    expect(toast.error).toHaveBeenCalledWith(expect.stringContaining('loaded again'), expect.anything());
  });

  it('keeps an unsaved edit over a newer saved state the reload brings', async () => {
    await openEditor();
    fireEvent.change(screen.getByLabelText('photoEditor.sliders.exposure'), { target: { value: '1' } });
    // Another admin saved this photo meanwhile.
    service.get.mockImplementation(async (_e: number, id: number) => state(id, { contrast: 20 }));
    rendererView.webgl2 = false;
    await act(async () => { rendererView.instances[0].onContextLost(); });
    await userEvent.click(await screen.findByRole('button', { name: 'Try again' }));
    await waitFor(() => expect(screen.getByLabelText('photoEditor.sliders.exposure')).not.toBeDisabled());
    expect(screen.getByLabelText('photoEditor.sliders.exposure')).toHaveValue('1');
    expect(screen.getByText('Not saved')).toBeInTheDocument();
  });

  it('takes the newer saved state when there was nothing unsaved, and saves nothing over it on moving on', async () => {
    await openEditor();
    // Another admin saved this photo meanwhile.
    service.get.mockImplementation(async (_e: number, id: number) => state(id, id === 1 ? { exposure: 1 } : {}));
    rendererView.webgl2 = false;
    await act(async () => { rendererView.instances[0].onContextLost(); });
    await userEvent.click(await screen.findByRole('button', { name: 'Try again' }));
    await waitFor(() => expect(screen.getByLabelText('photoEditor.sliders.exposure')).not.toBeDisabled());
    expect(screen.getByLabelText('photoEditor.sliders.exposure')).toHaveValue('1');
    expect(screen.queryByText('Not saved')).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: 'Next photo' }));
    await waitFor(() => expect(service.get).toHaveBeenCalledWith(1, 2));
    expect(service.save).not.toHaveBeenCalled();
  });
});
