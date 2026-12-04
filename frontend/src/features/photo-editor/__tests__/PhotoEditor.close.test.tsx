/**
 * Closing the photo editor with unsaved changes (issue 2619): a question
 * with three answers, and dismissing it keeps the work.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { openEditor, resetEditorMocks, service, state } from './editorTestKit';

beforeEach(resetEditorMocks);

const editAndAskToClose = async () => {
  const onClose = vi.fn();
  await openEditor({ onClose });
  fireEvent.change(screen.getByLabelText('photoEditor.sliders.exposure'), { target: { value: '1' } });
  fireEvent.keyDown(window, { key: 'Escape' });
  await screen.findByRole('dialog', { name: 'Save the edit?' });
  return onClose;
};

describe('closing with unsaved changes', () => {
  it('keeps the work when the question is dismissed with Escape: Esc twice loses nothing', async () => {
    const onClose = await editAndAskToClose();
    fireEvent.keyDown(document, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Save the edit?' })).toBeNull());
    expect(onClose).not.toHaveBeenCalled();
    expect(service.save).not.toHaveBeenCalled();
    expect(screen.getByText('Not saved')).toBeInTheDocument();
    expect(screen.getByLabelText('photoEditor.sliders.exposure')).toHaveValue('1');
  });

  it('keeps the work on "Keep editing"; Enter after Escape does not discard either', async () => {
    const onClose = await editAndAskToClose();
    // The button a stray Enter presses is not Discard.
    expect(document.activeElement).not.toBe(screen.getByRole('button', { name: 'Discard' }));
    await userEvent.click(screen.getByRole('button', { name: 'Keep editing' }));
    expect(screen.queryByRole('dialog', { name: 'Save the edit?' })).toBeNull();
    expect(onClose).not.toHaveBeenCalled();
    expect(screen.getByText('Not saved')).toBeInTheDocument();
  });

  it('discards only on Discard', async () => {
    const onClose = await editAndAskToClose();
    await userEvent.click(screen.getByRole('button', { name: 'Discard' }));
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(service.save).not.toHaveBeenCalled();
  });

  it('saves and closes on Save; a failed save keeps the editor open', async () => {
    service.save.mockRejectedValueOnce({ response: { data: { error: 'nope' } } });
    const onClose = await editAndAskToClose();
    await userEvent.click(screen.getByRole('button', { name: 'Save and close' }));
    await waitFor(() => expect(service.save).toHaveBeenCalledTimes(1));
    expect(onClose).not.toHaveBeenCalled();
    service.save.mockImplementation(async (_e: number, id: number, params: any) => state(id, params));
    fireEvent.keyDown(window, { key: 'Escape' });
    await userEvent.click(await screen.findByRole('button', { name: 'Save and close' }));
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
  });

  it('closes at once when nothing is unsaved', async () => {
    const onClose = vi.fn();
    await openEditor({ onClose });
    fireEvent.keyDown(window, { key: 'Escape' });
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
    expect(screen.queryByRole('dialog', { name: 'Save the edit?' })).toBeNull();
  });
});
