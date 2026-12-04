/**
 * The adjustments panel through the editor (issue 2619): aspect chips,
 * resets of one group, values typed in.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { openEditor, resetEditorMocks, service, state } from './editorTestKit';

beforeEach(resetEditorMocks);

const chip = (name: string) => screen.getByRole('radio', { name });
const slider = (key: string) => screen.getByLabelText(`photoEditor.sliders.${key}`) as HTMLInputElement;

describe('aspect chips', () => {
  it('a chip crops and opens crop mode; clearing the crop puts the chips back to Free', async () => {
    await openEditor();
    await userEvent.click(chip('4:5'));
    expect(chip('4:5')).toHaveAttribute('aria-checked', 'true');
    expect(screen.getByRole('button', { name: 'Done' })).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Clear crop' }));
    expect(chip('4:5')).toHaveAttribute('aria-checked', 'false');
    expect(chip('Free')).toHaveAttribute('aria-checked', 'true');
  });

  it('does not keep a chip lit after a turn or a reset', async () => {
    await openEditor();
    await userEvent.click(chip('4:5'));
    await userEvent.click(screen.getByRole('button', { name: 'Rotate right' }));
    expect(chip('Free')).toHaveAttribute('aria-checked', 'true');
    await userEvent.click(chip('16:9'));
    fireEvent.keyDown(window, { key: 'R', shiftKey: true });
    expect(chip('Free')).toHaveAttribute('aria-checked', 'true');
  });

  it('swaps portrait and landscape with X and its button, the chip going with it', async () => {
    await openEditor();
    await userEvent.click(chip('4:5'));
    fireEvent.keyDown(window, { key: 'x' });
    expect(chip('5:4')).toHaveAttribute('aria-checked', 'true');
    await userEvent.click(screen.getByRole('button', { name: 'Swap portrait and landscape' }));
    expect(chip('4:5')).toHaveAttribute('aria-checked', 'true');
  });

  it('moves between the chips with the arrow keys, as a radio group does', async () => {
    await openEditor();
    chip('Free').focus();
    fireEvent.keyDown(chip('Free'), { key: 'ArrowRight' });
    expect(chip('Original')).toHaveAttribute('aria-checked', 'true');
    expect(document.activeElement).toBe(chip('Original'));
    fireEvent.keyDown(chip('Original'), { key: 'ArrowLeft' });
    expect(document.activeElement).toBe(chip('Free'));
    // Only the chosen chip is a tab stop.
    expect(chip('Free')).toHaveAttribute('tabindex', '0');
    expect(chip('4:5')).toHaveAttribute('tabindex', '-1');
  });
});

describe('resetting one group', () => {
  it('puts back Light and leaves Colour and the crop', async () => {
    await openEditor();
    fireEvent.change(slider('exposure'), { target: { value: '1' } });
    fireEvent.change(slider('temperature'), { target: { value: '30' } });
    await userEvent.click(chip('1:1'));
    expect(screen.getByRole('button', { name: 'Reset Detail' })).toBeDisabled();
    await userEvent.click(screen.getByRole('button', { name: 'Reset Light' }));
    expect(slider('exposure')).toHaveValue('0');
    expect(slider('temperature')).toHaveValue('30');
    expect(chip('1:1')).toHaveAttribute('aria-checked', 'true');
    await userEvent.click(screen.getByRole('button', { name: 'Reset Crop and rotate' }));
    expect(chip('Free')).toHaveAttribute('aria-checked', 'true');
    expect(slider('temperature')).toHaveValue('30');
  });
});

describe('typing a value', () => {
  it('sets the slider from the number typed', async () => {
    await openEditor();
    await userEvent.click(screen.getByRole('button', { name: /photoEditor.sliders.contrast:/ }));
    const field = screen.getByRole('textbox', { name: 'photoEditor.sliders.contrast' });
    await userEvent.clear(field);
    await userEvent.type(field, '-35{Enter}');
    expect(slider('contrast')).toHaveValue('-35');
    expect(screen.getByText('Not saved')).toBeInTheDocument();
  });

  it('saves a number still in its field when Ctrl+S is pressed there', async () => {
    service.save.mockImplementation(async (_e: number, id: number, params: any) => state(id, params));
    await openEditor();
    await userEvent.click(screen.getByRole('button', { name: /photoEditor.sliders.contrast:/ }));
    const field = screen.getByRole('textbox', { name: 'photoEditor.sliders.contrast' });
    await userEvent.clear(field);
    await userEvent.type(field, '-35');
    fireEvent.keyDown(field, { key: 's', ctrlKey: true });
    await waitFor(() => expect(service.save).toHaveBeenCalledWith(1, 1, expect.objectContaining({ contrast: -35 })));
    expect(slider('contrast')).toHaveValue('-35');
  });
});

describe('the histogram', () => {
  const frames = async () => (await import('./editorTestKit')).lastFrame();

  it('shows the edited picture\'s levels and folds away', async () => {
    await openEditor();
    const graph = await screen.findByRole('img', { name: 'Histogram' });
    expect(graph.querySelectorAll('path')).toHaveLength(4);
    await userEvent.click(screen.getByRole('button', { name: 'Histogram' }));
    expect(screen.queryByRole('img', { name: 'Histogram' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Histogram' })).toHaveAttribute('aria-expanded', 'false');
  });

  it('shows clipped highlights and shadows on the preview with J, or one of them from its corner', async () => {
    await openEditor();
    expect((await frames()).clipping).toEqual({ highlights: false, shadows: false });
    fireEvent.keyDown(window, { key: 'j' });
    expect((await frames()).clipping).toEqual({ highlights: true, shadows: true });
    fireEvent.keyDown(window, { key: 'J' });
    expect((await frames()).clipping).toEqual({ highlights: false, shadows: false });
    await userEvent.click(screen.getByRole('button', { name: 'Show clipped highlights' }));
    expect((await frames()).clipping).toEqual({ highlights: true, shadows: false });
    expect(screen.getByRole('button', { name: 'Show clipped highlights' })).toHaveAttribute('aria-pressed', 'true');
    // Only the result is marked, never "before".
    fireEvent.keyDown(window, { key: 'y' });
    expect((await frames()).panes.map((p: any) => p.before)).toEqual([true, false]);
  });
});

describe('the Camera RAW group', () => {
  it('asks before it develops every RAW of the gallery, with the number', async () => {
    const { service, confirm } = await import('./editorTestKit');
    service.countUndeveloped.mockResolvedValue(12);
    service.developRaw.mockResolvedValue({ queued: 12, photo_ids: [] });
    confirm.mockResolvedValueOnce(false);
    await openEditor();
    await userEvent.click(screen.getByRole('button', { name: 'Develop all unedited RAW photos…' }));
    expect(confirm).toHaveBeenCalledWith(expect.objectContaining({ title: 'Develop 12 RAW photos?' }));
    expect(service.developRaw).not.toHaveBeenCalled();
    await userEvent.click(screen.getByRole('button', { name: 'Develop all unedited RAW photos…' }));
    expect(service.developRaw).toHaveBeenCalledWith(1, { all: true });
  });

  it('says so when no RAW is left to develop, without a question', async () => {
    const { service, confirm, toast } = await import('./editorTestKit');
    service.countUndeveloped.mockResolvedValue(0);
    await openEditor();
    await userEvent.click(screen.getByRole('button', { name: 'Develop all unedited RAW photos…' }));
    expect(confirm).not.toHaveBeenCalled();
    expect(toast.info).toHaveBeenCalledWith('Every RAW photo of this gallery is developed already.', expect.anything());
  });

  it('takes the developed state of the open photo, and keeps an unsaved change', async () => {
    const { service, state } = await import('./editorTestKit');
    const { DEFAULT_PARAMS } = await import('../editMath');
    service.countUndeveloped.mockResolvedValue(2);
    service.developRaw.mockResolvedValue({ queued: 2, photo_ids: [1, 2] });
    await openEditor();
    fireEvent.change(slider('exposure'), { target: { value: '1' } });
    service.get.mockImplementation(async (_e: number, id: number) => state(id, { ...DEFAULT_PARAMS, develop: true }));
    await userEvent.click(screen.getByRole('button', { name: 'Develop all unedited RAW photos…' }));
    await vi.waitFor(() => expect(service.get).toHaveBeenCalledTimes(2));
    expect(slider('exposure')).toHaveValue('1');
    expect(screen.getByText('Not saved')).toBeInTheDocument();
  });

  it('when the developed state cannot be read, the open photo waits for Try again instead of being saved over it (Codex round 65)', async () => {
    const { service, state } = await import('./editorTestKit');
    const { DEFAULT_PARAMS } = await import('../editMath');
    service.countUndeveloped.mockResolvedValue(2);
    service.developRaw.mockResolvedValue({ queued: 2, photo_ids: [1, 2] });
    await openEditor();
    fireEvent.change(slider('exposure'), { target: { value: '1' } });
    service.get.mockRejectedValueOnce(new Error('offline'));
    await userEvent.click(screen.getByRole('button', { name: 'Develop all unedited RAW photos…' }));
    expect(await screen.findByText('This photo was changed and its new state could not be read. Load it again before editing it.')).toBeInTheDocument();
    fireEvent.keyDown(window, { key: 's', ctrlKey: true });
    expect(service.save).not.toHaveBeenCalled();
    service.get.mockImplementation(async (_e: number, id: number) => state(id, { ...DEFAULT_PARAMS, develop: true }));
    await userEvent.click(screen.getByRole('button', { name: 'Try again' }));
    // Loaded again: the unsaved change is kept, now against the developed state.
    await waitFor(() => expect(screen.getByText('Not saved')).toBeInTheDocument());
    expect(slider('exposure')).toHaveValue('1');
  });

  it('leaves the setting for every upload to the settings, and links there', async () => {
    await openEditor();
    expect(screen.queryByRole('switch', { name: /Develop new RAW uploads automatically/ })).toBeNull();
    expect(screen.getByRole('link', { name: /Settings/ })).toHaveAttribute('href', '/admin/settings?tab=thumbnails');
  });
});

describe('presets', () => {
  const warm = { id: 7, name: 'Warm', params: { v: 1, contrast: 40, temperature: 30 } };

  it('renames one in place', async () => {
    const { service } = await import('./editorTestKit');
    service.listPresets.mockResolvedValue([warm, { id: 8, name: 'Zebra', params: { v: 1 } }]);
    service.renamePreset.mockImplementation(async (id: number, name: string) => ({ ...warm, id, name }));
    await openEditor();
    await userEvent.click(await screen.findByRole('button', { name: 'Rename Warm' }));
    const field = screen.getByRole('textbox', { name: 'New name for Warm' });
    await userEvent.clear(field);
    await userEvent.type(field, 'Zzz late{Enter}');
    await vi.waitFor(() => expect(service.renamePreset).toHaveBeenCalledWith(7, 'Zzz late'));
    const names = (await screen.findAllByRole('button', { name: /^(Zebra|Zzz late)$/ })).map((b) => b.textContent);
    expect(names).toEqual(['Zebra', 'Zzz late']);
  });

  it('shows what a preset would do while the pointer is on it, and changes nothing until it is clicked', async () => {
    const { service, lastFrame } = await import('./editorTestKit');
    service.listPresets.mockResolvedValue([warm]);
    await openEditor();
    const preset = await screen.findByRole('button', { name: 'Warm' });
    fireEvent.pointerEnter(preset);
    expect(lastFrame().params).toMatchObject({ contrast: 40, temperature: 30 });
    expect(slider('contrast')).toHaveValue('0');
    expect(screen.queryByText('Not saved')).toBeNull();
    fireEvent.pointerLeave(preset);
    expect(lastFrame().params).toMatchObject({ contrast: 0, temperature: 0 });
    await userEvent.click(preset);
    expect(slider('contrast')).toHaveValue('40');
    fireEvent.keyDown(window, { key: 'z', ctrlKey: true });
    expect(slider('contrast')).toHaveValue('0');
  });
});

describe('the panel\'s order (round 5b)', () => {
  it('has the filter at the very bottom, under everything else', async () => {
    await openEditor();
    const panel = screen.getByRole('complementary', { name: 'Adjustments' });
    const headings = within(panel).getAllByRole('heading').map((h) => h.textContent);
    expect(headings[headings.length - 1]).toBe('Filter');
  });
});

describe('presets of other admins (review of PR 2697)', () => {
  it('applies them, and offers rename and delete only for the admin\'s own', async () => {
    service.listPresets.mockResolvedValue([
      { id: 1, name: 'Mine', params: { v: 1, contrast: 10 }, can_manage: true },
      { id: 2, name: 'Theirs', params: { v: 1, contrast: 20 }, can_manage: false },
    ]);
    await openEditor();
    expect(await screen.findByRole('button', { name: 'Theirs' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Rename Mine' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Rename Theirs' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Delete Theirs' })).toBeNull();
  });
});
