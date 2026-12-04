/**
 * The photo editor's keys and its undo history, through the component
 * (issue 2619).
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { openEditor, resetEditorMocks, service } from './editorTestKit';

beforeEach(resetEditorMocks);

const exposure = () => screen.getByLabelText('photoEditor.sliders.exposure') as HTMLInputElement;
const key = (target: Element | Window, init: KeyboardEventInit) => fireEvent.keyDown(target, init);

describe('keys', () => {
  it('still takes the plain shortcuts when a slider has the focus', async () => {
    await openEditor();
    exposure().focus();
    key(exposure(), { key: 'r' });
    expect(screen.getByRole('button', { name: 'Done' })).toBeInTheDocument();
    // The slider keeps its arrows: no other photo is loaded.
    key(exposure(), { key: 'ArrowRight' });
    expect(service.get).toHaveBeenCalledTimes(1);
  });

  it('does not change photo on Ctrl+arrow inside the preset name field', async () => {
    await openEditor();
    const name = screen.getByLabelText('Preset name');
    name.focus();
    key(name, { key: 'ArrowRight', ctrlKey: true });
    key(name, { key: 'ArrowLeft', metaKey: true });
    await new Promise((r) => setTimeout(r, 20));
    expect(service.get).toHaveBeenCalledTimes(1);
  });

  it('leaves crop mode on Escape before it closes the editor', async () => {
    const onClose = vi.fn();
    await openEditor({ onClose });
    key(window, { key: 'r' });
    expect(screen.getByRole('button', { name: 'Done' })).toBeInTheDocument();
    key(window, { key: 'Escape' });
    expect(screen.queryByRole('button', { name: 'Done' })).toBeNull();
    expect(onClose).not.toHaveBeenCalled();
    key(window, { key: 'Escape' });
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
  });

  it('lists the keys that work on every layout in the help', async () => {
    await openEditor();
    key(window, { key: '?' });
    const help = screen.getByRole('region', { name: 'Keyboard shortcuts' });
    for (const label of ['B', ',', '.', 'Ctrl/⌘']) expect(help.textContent).toContain(label);
  });
});

describe('undo and redo', () => {
  it('brings back what Auto, a reset or a slider drag overwrote, by key and by button', async () => {
    await openEditor();
    fireEvent.change(exposure(), { target: { value: '1' } });
    fireEvent.pointerUp(exposure());
    fireEvent.change(exposure(), { target: { value: '2' } });
    fireEvent.pointerUp(exposure());
    key(window, { key: 'R', shiftKey: true });
    expect(exposure()).toHaveValue('0');
    key(window, { key: 'z', ctrlKey: true });
    expect(exposure()).toHaveValue('2');
    await userEvent.click(screen.getByRole('button', { name: 'Undo' }));
    expect(exposure()).toHaveValue('1');
    await userEvent.click(screen.getByRole('button', { name: 'Redo' }));
    expect(exposure()).toHaveValue('2');
    key(window, { key: 'z', metaKey: true, shiftKey: true });
    expect(exposure()).toHaveValue('0');
  });

  it('has nothing to undo on another photo', async () => {
    await openEditor();
    expect(screen.getByRole('button', { name: 'Undo' })).toBeDisabled();
    fireEvent.change(exposure(), { target: { value: '1' } });
    expect(screen.getByRole('button', { name: 'Undo' })).toBeEnabled();
    service.save.mockImplementation(async (_e: number, id: number, params: any) => ({ photo_id: id, raw: true, source_version: 'abc', params }));
    await userEvent.click(screen.getByRole('button', { name: 'Next photo' }));
    await waitFor(() => expect(service.get).toHaveBeenCalledWith(1, 2));
    await waitFor(() => expect(exposure()).not.toBeDisabled());
    expect(screen.getByRole('button', { name: 'Undo' })).toBeDisabled();
  });
});
