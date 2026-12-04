/**
 * Saving in the photo editor (issue 2619): the server's normalised edit (a
 * RAW is saved with develop on) becomes the saved state without a phantom
 * "not saved"; moving on waits for a save still on its way; a copy to more
 * photos than one request takes goes out in parts.
 */
import React from 'react';
import { act, render, screen, waitFor, fireEvent } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { editorReady, openEditor, photos, resetEditorMocks, service, state, toast } from './editorTestKit';
import PhotoEditor from '../PhotoEditor';

beforeEach(resetEditorMocks);

const open = () => openEditor();

describe('saving', () => {
  it('takes the normalised edit a RAW is saved with, so nothing stays unsaved', async () => {
    service.save.mockImplementation(async (_e: number, id: number, params: any) => state(id, params));
    await open();
    fireEvent.change(screen.getByLabelText('photoEditor.sliders.exposure'), { target: { value: '1' } });
    expect(screen.getByText('Not saved')).toBeInTheDocument();
    await userEvent.click(screen.getAllByRole('button', { name: 'Save' })[0]);
    await waitFor(() => expect(service.save).toHaveBeenCalled());
    expect(service.save.mock.calls[0][2]).toMatchObject({ exposure: 1, develop: true });
    await waitFor(() => expect(screen.queryByText('Not saved')).toBeNull());
  });

  it('moves to the next photo only once a save on its way has landed', async () => {
    let finish: (value: unknown) => void = () => {};
    service.save.mockImplementation((_e: number, id: number, params: any) => new Promise((resolve) => { finish = () => resolve(state(id, params)); }));
    await open();
    fireEvent.change(screen.getByLabelText('photoEditor.sliders.exposure'), { target: { value: '0.5' } });
    await userEvent.click(screen.getAllByRole('button', { name: 'Save' })[0]);
    await userEvent.click(screen.getByRole('button', { name: 'Next photo' }));
    expect(service.get).toHaveBeenCalledTimes(1);
    await act(async () => { finish(undefined); });
    await waitFor(() => expect(service.get).toHaveBeenCalledWith(1, 2));
    expect(service.save).toHaveBeenCalledTimes(1);
  });
});

describe('while the next photo loads', () => {
  it('nothing can be changed or saved, and a late answer does not touch the photo shown', async () => {
    const { EditRenderer } = await import('../renderer');
    const dispose = vi.spyOn(EditRenderer.prototype as any, 'dispose');
    let release: () => void = () => {};
    service.get.mockImplementation(async (_e: number, id: number) => {
      if (id === 2) await new Promise<void>((resolve) => { release = resolve; });
      return state(id);
    });
    await open();
    await userEvent.click(screen.getByRole('button', { name: 'Next photo' }));
    await waitFor(() => expect(service.get).toHaveBeenCalledWith(1, 2));
    // Photo 2's state is not here: the sliders and Save are off, Ctrl+S does nothing.
    expect(screen.getByLabelText('photoEditor.sliders.exposure')).toBeDisabled();
    fireEvent.change(screen.getByLabelText('photoEditor.sliders.exposure'), { target: { value: '1' } });
    fireEvent.keyDown(window, { key: 's', ctrlKey: true });
    expect(service.save).not.toHaveBeenCalled();
    // Back to photo 1 before photo 2 answered; its late answer must not
    // dispose the renderer photo 1 now has.
    await userEvent.click(screen.getByRole('button', { name: 'Previous photo' }));
    await waitFor(() => expect(screen.getByLabelText('photoEditor.sliders.exposure')).not.toBeDisabled());
    const disposedBefore = dispose.mock.calls.length;
    await act(async () => { release(); });
    await new Promise((r) => setTimeout(r, 20));
    expect(dispose.mock.calls.length).toBe(disposedBefore);
    dispose.mockRestore();
  });
});

describe('background progress', () => {
  it('reads it from the photo rows: pending and failed apart, failed ones offered a retry', async () => {
    service.retry.mockResolvedValue({ retried: 2 });
    const onChanged = vi.fn();
    const rows = [
      ...photos,
      { id: 3, filename: 'a.jpg', media_type: 'image', edit_rev: 2, edit_applied_rev: 1, edit_failed: false },
      { id: 4, filename: 'b.jpg', media_type: 'image', edit_rev: 1, edit_applied_rev: 0, edit_failed: true },
      { id: 5, filename: 'c.jpg', media_type: 'image', edit_rev: 3, edit_applied_rev: 1, edit_failed: true },
      { id: 6, filename: 'd.jpg', media_type: 'image', edit_rev: 1, edit_applied_rev: 1, edit_failed: false },
    ] as any;
    render(<PhotoEditor eventId={1} photos={rows} initialPhotoId={1} onClose={vi.fn()} onChanged={onChanged} />);
    await editorReady();
    expect(screen.getByText(/for 1 photos/)).toBeInTheDocument();
    expect(screen.getByText('2 photos could not be updated (b.jpg, c.jpg).')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(service.retry).toHaveBeenCalledWith(1, [4, 5]));
    expect(onChanged).toHaveBeenCalled();
  });
});

describe('the photo list changing under the editor', () => {
  it('stays on the same photo with its unsaved change when the list is refreshed or reordered', async () => {
    const view = render(<PhotoEditor eventId={1} photos={photos} initialPhotoId={1} onClose={vi.fn()} onChanged={vi.fn()} />);
    await editorReady();
    fireEvent.change(screen.getByLabelText('photoEditor.sliders.exposure'), { target: { value: '1' } });
    const fresh = { id: 0, filename: 'new.cr3', media_type: 'image', mime_type: 'image/x-canon-cr3' };
    view.rerender(<PhotoEditor eventId={1} photos={[fresh, ...photos] as any} initialPhotoId={1} onClose={vi.fn()} onChanged={vi.fn()} />);
    expect(screen.getByText('p1.cr3')).toBeInTheDocument();
    expect(screen.getByText('Not saved')).toBeInTheDocument();
    expect(service.get).toHaveBeenCalledTimes(1);
  });

  it('keeps a photo that left the list, with its unsaved change, and says so', async () => {
    const view = render(<PhotoEditor eventId={1} photos={photos} initialPhotoId={1} onClose={vi.fn()} onChanged={vi.fn()} />);
    await editorReady();
    fireEvent.change(screen.getByLabelText('photoEditor.sliders.exposure'), { target: { value: '1' } });
    view.rerender(<PhotoEditor eventId={1} photos={[photos[1]]} initialPhotoId={1} onClose={vi.fn()} onChanged={vi.fn()} />);
    expect(screen.getByText('p1.cr3')).toBeInTheDocument();
    expect(screen.getByText('Not saved')).toBeInTheDocument();
    expect(screen.getByText(/no longer in the gallery/)).toHaveAttribute('role', 'status');
    expect(service.get).toHaveBeenCalledTimes(1);
  });
});

describe('layout', () => {
  it('bounds the adjustments panel stacked under the photo (a tablet upright), so it scrolls instead of running off-screen', async () => {
    await open();
    const panel = screen.getByRole('complementary', { name: 'Adjustments' });
    const classes = panel.className.split(/\s+/);
    expect(classes).toEqual(expect.arrayContaining(['overflow-y-auto', 'min-h-0']));
    expect(classes.some((c) => /^max-h-/.test(c))).toBe(true);
    // Side by side from lg on, it takes the full height.
    expect(classes).toContain('lg:max-h-none');
  });
});

describe('deleting a preset', () => {
  const preset = { id: 7, name: 'Warm', params: { v: 1, exposure: 0.3 } };

  it('keeps it in the list and shows the error when the delete fails', async () => {
    service.listPresets.mockResolvedValue([preset]);
    service.deletePreset.mockRejectedValue({ response: { data: { error: 'Preset is in use' } } });
    await open();
    await userEvent.click(await screen.findByRole('button', { name: 'Delete Warm' }));
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Preset is in use', expect.anything()));
    expect(screen.getByRole('button', { name: 'Delete Warm' })).toBeInTheDocument();
  });

  it('takes it off the list once the delete went through', async () => {
    service.listPresets.mockResolvedValue([preset]);
    service.deletePreset.mockResolvedValue(undefined);
    await open();
    await userEvent.click(await screen.findByRole('button', { name: 'Delete Warm' }));
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Delete Warm' })).toBeNull());
    expect(toast.error).not.toHaveBeenCalled();
  });
});
