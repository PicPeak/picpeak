/**
 * Filters and saving as a duplicate in the editor (issue 2619, round 4):
 * choosing a filter, its strength, trying one on the stage, its LUT given to
 * the renderer, saving the look as a filter; the save button's menu, which
 * offers a duplicate while the studio does.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { Modal } from '../../../components/common';
import userEvent from '@testing-library/user-event';
import { lastFrame, openEditor, rendererView, resetEditorMocks, service, state, toast } from './editorTestKit';
import { LUT_WAIT_MS } from '../limits';

beforeEach(resetEditorMocks);

const WARM = { id: 'warm-film', name: 'Warm film', builtin: true, hidden: false, lut: 'a'.repeat(64), size: 17, default_amount: 80, source: 'builtin' };
const HIDDEN = { id: 'cool-fade', name: 'Cool fade', builtin: true, hidden: true, lut: 'b'.repeat(64), size: 17, default_amount: 100, source: 'builtin' };
const MINE = { id: 'u3', name: 'Mine', builtin: false, hidden: false, lut: 'c'.repeat(64), size: 33, default_amount: 100, source: 'look' };
const filters = () => screen.getByRole('radiogroup', { name: 'Filter' });

describe('filters', () => {
  beforeEach(() => { service.listFilters.mockResolvedValue([WARM, HIDDEN, MINE]); });

  it('offers the filters not hidden; choosing one puts it in the edit at its strength and draws it with its LUT', async () => {
    await openEditor();
    await within(filters()).findByRole('radio', { name: 'Warm film' });
    expect(within(filters()).queryByRole('radio', { name: 'Cool fade' })).toBeNull();
    await userEvent.click(within(filters()).getByRole('radio', { name: 'Warm film' }));
    expect(lastFrame().params.filter).toEqual({ id: 'warm-film', lut: 'a'.repeat(64), amount: 80 });
    expect(screen.getByText('Not saved')).toBeInTheDocument();
    await waitFor(() => expect(service.lut).toHaveBeenCalledWith('a'.repeat(64)));
    await waitFor(() => expect(rendererView.instances[rendererView.instances.length - 1].hasLut('a'.repeat(64))).toBe(true));
    fireEvent.change(screen.getByLabelText('Strength'), { target: { value: '35' } });
    expect(lastFrame().params.filter.amount).toBe(35);
    await userEvent.click(within(filters()).getByRole('radio', { name: 'None' }));
    expect(lastFrame().params.filter).toBeNull();
  });

  it('says when a filter could not be loaded, saves no look the preview does not show, and recovers on a retry', async () => {
    service.lut.mockRejectedValueOnce(new Error('Network Error'));
    service.duplicate.mockResolvedValue({ id: 9, filename: 'x.jpg', original_filename: 'x.jpg' });
    await openEditor();
    await userEvent.click(await within(filters()).findByRole('radio', { name: 'Warm film' }));
    expect(await screen.findByText(/This filter could not be loaded: the preview shows the photo without it/)).toBeInTheDocument();
    // Neither onto this photo nor onto a copy, by the button or the keys.
    fireEvent.keyDown(window, { key: 's', ctrlKey: true });
    fireEvent.keyDown(window, { key: 'S', ctrlKey: true, shiftKey: true });
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });
    expect(service.save).not.toHaveBeenCalled();
    expect(service.duplicate).not.toHaveBeenCalled();
    expect(toast.error).toHaveBeenCalledWith(expect.stringContaining('could not be loaded'), expect.anything());
    // Moving on keeps the edit unsaved here instead of saving it.
    await userEvent.click(screen.getByRole('button', { name: 'Next photo' }));
    expect(service.save).not.toHaveBeenCalled();
    await userEvent.click(screen.getByRole('button', { name: 'Load the filter again' }));
    await waitFor(() => expect(screen.queryByText(/This filter could not be loaded/)).toBeNull());
    await waitFor(() => expect(rendererView.instances[rendererView.instances.length - 1].hasLut('a'.repeat(64))).toBe(true));
    fireEvent.keyDown(window, { key: 's', ctrlKey: true });
    await waitFor(() => expect(service.save).toHaveBeenCalledWith(1, 1, expect.objectContaining({ filter: { id: 'warm-film', lut: 'a'.repeat(64), amount: 80 } })));
  });

  describe('a filter whose LUT is still on its way', () => {
    const deferred = () => {
      let resolve!: (value: unknown) => void;
      let reject!: (error: unknown) => void;
      const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
      return { promise, resolve, reject };
    };
    const LUT = { size: 2, data: new Float32Array(24) };
    afterEach(() => { vi.useRealTimers(); });

    it('is waited for before Save, Save as duplicate and moving on save it', async () => {
      service.duplicate.mockResolvedValue({ id: 9, filename: 'x.jpg', original_filename: 'x.jpg' });
      const slow = deferred();
      service.lut.mockReturnValueOnce(slow.promise);
      await openEditor();
      await userEvent.click(await within(filters()).findByRole('radio', { name: 'Warm film' }));
      fireEvent.keyDown(window, { key: 's', ctrlKey: true });
      fireEvent.keyDown(window, { key: 'S', ctrlKey: true, shiftKey: true });
      await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });
      // Not seen yet: nothing goes out.
      expect(service.save).not.toHaveBeenCalled();
      expect(service.duplicate).not.toHaveBeenCalled();
      await act(async () => { slow.resolve(LUT); });
      await waitFor(() => expect(service.save).toHaveBeenCalledWith(1, 1, expect.objectContaining({ filter: expect.objectContaining({ id: 'warm-film' }) })));
      await waitFor(() => expect(service.duplicate).toHaveBeenCalledTimes(1));
    });

    it('holds Next back through the whole duplicate, its wait for the filter included; a failed copy keeps the edit here (Codex round 59)', async () => {
      service.duplicate.mockRejectedValue({ response: { status: 409, data: { error: 'The gallery is full' } } });
      const slow = deferred();
      service.lut.mockReturnValueOnce(slow.promise);
      await openEditor();
      await userEvent.click(await within(filters()).findByRole('radio', { name: 'Warm film' }));
      fireEvent.keyDown(window, { key: 'S', ctrlKey: true, shiftKey: true });
      await userEvent.click(screen.getByRole('button', { name: 'Next photo' }));
      await act(async () => { slow.resolve(LUT); });
      await waitFor(() => expect(service.duplicate).toHaveBeenCalledTimes(1));
      await waitFor(() => expect(screen.getByText('Not saved')).toBeInTheDocument());
      // Still on the first photo, with the edit that could not go to the copy, and nothing saved over it.
      expect(service.get).not.toHaveBeenCalledWith(1, 2);
      expect(service.save).not.toHaveBeenCalled();
      expect(within(filters()).getByRole('radio', { name: 'Warm film' })).toHaveAttribute('aria-checked', 'true');
    });

    it('keeps what the admin changes while Save as duplicate waits for it', async () => {
      service.duplicate.mockResolvedValue({ id: 9, filename: 'x.jpg', original_filename: 'x.jpg' });
      const slow = deferred();
      service.lut.mockReturnValueOnce(slow.promise);
      await openEditor();
      await userEvent.click(await within(filters()).findByRole('radio', { name: 'Warm film' }));
      fireEvent.keyDown(window, { key: 'S', ctrlKey: true, shiftKey: true });
      // Still waiting: the admin moves on to the light.
      fireEvent.change(screen.getByLabelText('photoEditor.sliders.exposure'), { target: { value: '1.5' } });
      await act(async () => { slow.resolve(LUT); });
      // The copy gets the edit as it was asked for; the newer change stays here, unsaved.
      await waitFor(() => expect(service.duplicate).toHaveBeenCalledWith(1, 1, expect.objectContaining({ exposure: 0, filter: expect.objectContaining({ id: 'warm-film' }) })));
      expect(screen.getByLabelText('photoEditor.sliders.exposure')).toHaveValue('1.5');
      expect(screen.getByText('Not saved')).toBeInTheDocument();
    });

    it('refuses, and moving on stops, when it fails while Save waits', async () => {
      const slow = deferred();
      service.lut.mockReturnValueOnce(slow.promise);
      await openEditor();
      await userEvent.click(await within(filters()).findByRole('radio', { name: 'Warm film' }));
      await userEvent.click(screen.getByRole('button', { name: 'Next photo' }));
      await act(async () => { slow.reject(new Error('Network Error')); });
      await waitFor(() => expect(toast.error).toHaveBeenCalledWith(expect.stringContaining('could not be loaded'), expect.anything()));
      expect(service.save).not.toHaveBeenCalled();
      expect(service.get).not.toHaveBeenCalledWith(1, 2);
    });

    it('refuses when it does not come within the wait', async () => {
      service.lut.mockReturnValueOnce(new Promise(() => {}));
      await openEditor();
      await userEvent.click(await within(filters()).findByRole('radio', { name: 'Warm film' }));
      vi.useFakeTimers({ shouldAdvanceTime: true });
      fireEvent.keyDown(window, { key: 's', ctrlKey: true });
      await act(async () => { vi.advanceTimersByTime(LUT_WAIT_MS + 10); });
      await waitFor(() => expect(toast.error).toHaveBeenCalledWith(expect.stringContaining('could not be loaded'), expect.anything()));
      expect(service.save).not.toHaveBeenCalled();
    });
  });

  it('shows a filter on the stage while the pointer is on it, and changes nothing', async () => {
    await openEditor();
    const mine = await within(filters()).findByRole('radio', { name: 'Mine' });
    fireEvent.pointerEnter(mine);
    expect(lastFrame().params.filter).toEqual({ id: 'u3', lut: 'c'.repeat(64), amount: 100 });
    expect(screen.queryByText('Not saved')).toBeNull();
    fireEvent.pointerLeave(mine);
    expect(lastFrame().params.filter).toBeNull();
  });

  it('keeps a photo\'s hidden filter on offer, saved with it', async () => {
    service.get.mockImplementation(async (_e: number, id: number) => state(id, { develop: true, filter: { id: 'cool-fade', lut: 'b'.repeat(64), amount: 60 } }));
    await openEditor();
    expect(await within(filters()).findByRole('radio', { name: 'Cool fade' })).toHaveAttribute('aria-checked', 'true');
  });

  it('saves the light and colour of the edit as a filter of the studio\'s', async () => {
    service.saveLook.mockResolvedValue({ ...MINE, id: 'u4', name: 'Evening' });
    await openEditor();
    fireEvent.change(screen.getByLabelText('photoEditor.sliders.exposure'), { target: { value: '0.5' } });
    await userEvent.type(screen.getByLabelText('Name of the new filter'), 'Evening');
    await userEvent.click(screen.getByRole('button', { name: 'Save as filter' }));
    await waitFor(() => expect(service.saveLook).toHaveBeenCalledWith('Evening', expect.objectContaining({ exposure: 0.5 })));
    await waitFor(() => expect(service.listFilters).toHaveBeenCalledTimes(2));
  });
});

describe('save as duplicate', () => {
  const menu = () => screen.getByRole('button', { name: 'More ways to save' });

  it('leaves Escape to a dialog on top while its menu is open (Codex round 64)', async () => {
    await openEditor();
    fireEvent.change(screen.getByLabelText('photoEditor.sliders.exposure'), { target: { value: '1' } });
    await userEvent.click(menu());
    expect(screen.getByRole('menuitem', { name: /Save as duplicate/ })).toBeInTheDocument();
    const closeTop = vi.fn();
    const onTop = render(<Modal open onClose={closeTop} title="On top"><button type="button">Fine</button></Modal>);
    fireEvent.keyDown(screen.getByRole('button', { name: 'Fine' }), { key: 'Escape' });
    expect(closeTop).toHaveBeenCalledTimes(1);
    onTop.unmount();
  });

  it('is offered beside Save: the edit goes onto a copy, this photo keeps what it had', async () => {
    service.duplicate.mockResolvedValue({ id: 9, filename: 'x_edit.jpg', original_filename: 'p1-edit.cr3' });
    await openEditor();
    fireEvent.change(screen.getByLabelText('photoEditor.sliders.exposure'), { target: { value: '1' } });
    await userEvent.click(menu());
    await userEvent.click(screen.getByRole('menuitem', { name: /Save as duplicate/ }));
    await waitFor(() => expect(service.duplicate).toHaveBeenCalledWith(1, 1, expect.objectContaining({ exposure: 1 })));
    expect(service.save).not.toHaveBeenCalled();
    // This photo's working edit is its saved one again.
    await waitFor(() => expect(screen.queryByText('Not saved')).toBeNull());
    expect(toast.success).toHaveBeenCalledWith(expect.stringContaining('p1-edit.cr3'), expect.anything());
  });

  it('has Ctrl/⌘+Shift+S, also from a text field', async () => {
    service.duplicate.mockResolvedValue({ id: 9, filename: 'x.jpg', original_filename: 'x.jpg' });
    await openEditor();
    fireEvent.change(screen.getByLabelText('photoEditor.sliders.exposure'), { target: { value: '1' } });
    fireEvent.keyDown(screen.getByLabelText('Preset name'), { key: 'S', metaKey: true, shiftKey: true });
    await waitFor(() => expect(service.duplicate).toHaveBeenCalledTimes(1));
  });

  it('puts a number still in its field onto the copy when the shortcut is pressed there', async () => {
    service.duplicate.mockResolvedValue({ id: 9, filename: 'x.jpg', original_filename: 'x.jpg' });
    await openEditor();
    fireEvent.change(screen.getByLabelText('photoEditor.sliders.exposure'), { target: { value: '1' } });
    await userEvent.click(screen.getByRole('button', { name: /photoEditor.sliders.contrast:/ }));
    const field = screen.getByRole('textbox', { name: 'photoEditor.sliders.contrast' });
    await userEvent.clear(field);
    await userEvent.type(field, '-35');
    fireEvent.keyDown(field, { key: 'S', ctrlKey: true, shiftKey: true });
    await waitFor(() => expect(service.duplicate).toHaveBeenCalledWith(1, 1, expect.objectContaining({ exposure: 1, contrast: -35 })));
  });

  it('needs an edit to put on the copy', async () => {
    await openEditor();
    expect(menu()).toBeDisabled();
    fireEvent.keyDown(window, { key: 's', ctrlKey: true, shiftKey: true });
    expect(service.duplicate).not.toHaveBeenCalled();
  });

  it('is not offered where the studio turned it off: Save alone', async () => {
    service.settings.mockResolvedValue({ auto_develop_raw: false, offer_duplicate: false });
    await openEditor();
    await waitFor(() => expect(screen.queryByRole('button', { name: 'More ways to save' })).toBeNull());
    fireEvent.change(screen.getByLabelText('photoEditor.sliders.exposure'), { target: { value: '1' } });
    fireEvent.keyDown(window, { key: 's', ctrlKey: true, shiftKey: true });
    expect(service.duplicate).not.toHaveBeenCalled();
  });

  it('leaves what the admin changes while the copy is made alone, and saves nothing onto this photo when they move on', async () => {
    let finish: (value: unknown) => void = () => {};
    service.duplicate.mockImplementation(() => new Promise((resolve) => { finish = resolve; }));
    service.save.mockImplementation(async (_e: number, id: number, params: any) => state(id, params));
    await openEditor();
    const exposure = () => screen.getByLabelText('photoEditor.sliders.exposure') as HTMLInputElement;
    fireEvent.change(exposure(), { target: { value: '1' } });
    fireEvent.keyDown(window, { key: 's', ctrlKey: true, shiftKey: true });
    await waitFor(() => expect(service.duplicate).toHaveBeenCalledWith(1, 1, expect.objectContaining({ exposure: 1 })));
    // The edit went to the copy: this photo is as it was saved, and a new change is the admin's.
    expect(exposure()).toHaveValue('0');
    fireEvent.change(exposure(), { target: { value: '0.5' } });
    await act(async () => { finish({ id: 9, filename: 'x.jpg', original_filename: 'x.jpg' }); });
    expect(exposure()).toHaveValue('0.5');
    expect(screen.getByText('Not saved')).toBeInTheDocument();
    // Moving on saves what the admin changed since, never the copied edit.
    await userEvent.click(screen.getByRole('button', { name: 'Next photo' }));
    await waitFor(() => expect(service.get).toHaveBeenCalledWith(1, 2));
    expect(service.save.mock.calls.map((call: unknown[]) => (call[2] as { exposure: number } | null)?.exposure)).toEqual([0.5]);
  });

  it('moving on while the copy is made waits for it and saves nothing onto this photo', async () => {
    let finish: (value: unknown) => void = () => {};
    service.duplicate.mockImplementation(() => new Promise((resolve) => { finish = resolve; }));
    await openEditor();
    fireEvent.change(screen.getByLabelText('photoEditor.sliders.exposure'), { target: { value: '1' } });
    fireEvent.keyDown(window, { key: 's', ctrlKey: true, shiftKey: true });
    await waitFor(() => expect(service.duplicate).toHaveBeenCalled());
    await userEvent.click(screen.getByRole('button', { name: 'Next photo' }));
    expect(service.get).not.toHaveBeenCalledWith(1, 2);
    await act(async () => { finish({ id: 9, filename: 'x.jpg', original_filename: 'x.jpg' }); });
    await waitFor(() => expect(service.get).toHaveBeenCalledWith(1, 2));
    expect(service.save).not.toHaveBeenCalled();
  });

  it('gives the edit back when the copy could not be made, unless the admin changed the photo meanwhile', async () => {
    service.duplicate.mockRejectedValueOnce({ response: { data: { error: 'This gallery has reached its limit of 3 photos.' } } });
    await openEditor();
    const exposure = () => screen.getByLabelText('photoEditor.sliders.exposure') as HTMLInputElement;
    fireEvent.change(exposure(), { target: { value: '1' } });
    fireEvent.keyDown(window, { key: 's', ctrlKey: true, shiftKey: true });
    await waitFor(() => expect(exposure()).toHaveValue('1'));
    expect(screen.getByText('Not saved')).toBeInTheDocument();
    expect(toast.error).toHaveBeenCalled();
  });

  it('stays on the photo, its edit back, when the copy fails after Next was pressed', async () => {
    let fail!: (error: unknown) => void;
    service.duplicate.mockReturnValueOnce(new Promise((_resolve, reject) => { fail = reject; }));
    await openEditor();
    const exposure = () => screen.getByLabelText('photoEditor.sliders.exposure') as HTMLInputElement;
    fireEvent.change(exposure(), { target: { value: '1' } });
    fireEvent.keyDown(window, { key: 's', ctrlKey: true, shiftKey: true });
    await waitFor(() => expect(service.duplicate).toHaveBeenCalled());
    await userEvent.click(screen.getByRole('button', { name: 'Next photo' }));
    await act(async () => { fail({ response: { data: { error: 'This gallery has reached its limit of 3 photos.' } } }); });
    await waitFor(() => expect(exposure()).toHaveValue('1'));
    expect(service.get).not.toHaveBeenCalledWith(1, 2);
    expect(service.save).not.toHaveBeenCalled();
    expect(screen.getByText('Not saved')).toBeInTheDocument();
  });
});
