/**
 * The editor's views of the gallery (issue 2619, round 4): the filmstrip
 * under the picture and the grid of all photos, with what the grid does to
 * many photos at once; and the studio's keys taking effect in the editor.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { confirm, editorReady, openEditor, resetEditorMocks, service, state } from './editorTestKit';
import { DEFAULT_PARAMS } from '../editMath';

beforeEach(resetEditorMocks);

const key = (init: KeyboardEventInit) => fireEvent.keyDown(window, init);
const gallery = [
  { id: 1, filename: 'a.jpg', original_filename: 'A.jpg', media_type: 'image', mime_type: 'image/jpeg', edited: true, edit_rev: 2, edit_applied_rev: 2 },
  { id: 2, filename: 'b.cr3', original_filename: 'B.CR3', media_type: 'image', is_raw: true, edited: true, edit_developed: true, edit_rev: 1, edit_applied_rev: 1 },
  { id: 3, filename: 'c.jpg', original_filename: 'C.jpg', media_type: 'image', edited: true, edit_rev: 3, edit_applied_rev: 2 },
  { id: 4, filename: 'd.jpg', original_filename: 'D.jpg', media_type: 'image', edited: true, edit_rev: 1, edit_applied_rev: 0, edit_failed: true },
  { id: 5, filename: 'clip.mp4', media_type: 'video', mime_type: 'video/mp4' },
  { id: 6, filename: 'e.cr3', original_filename: 'E.CR3', media_type: 'image', is_raw: true },
] as any;
const jpegState = (id: number, params: unknown = null) => ({ ...state(id, params), raw: false });

describe('the filmstrip', () => {
  it('lists the gallery\'s photos (no videos), marks the open one and says where each edit stands', async () => {
    service.get.mockImplementation(async (_e: number, id: number) => jpegState(id));
    await openEditor({ photos: gallery });
    const strip = screen.getByRole('navigation', { name: 'Filmstrip' });
    const tiles = within(within(strip).getByRole('list')).getAllByRole('button');
    expect(tiles.map((tile) => tile.getAttribute('aria-label'))).toEqual([
      'A.jpg, Edited', 'B.CR3, RAW developed', 'C.jpg, Being applied, Edited', 'D.jpg, Render failed, Edited', 'E.CR3',
    ]);
    expect(tiles[0]).toHaveAttribute('aria-current', 'true');
  });

  it('opens a photo picked there as next does: the open one is saved first', async () => {
    service.get.mockImplementation(async (_e: number, id: number) => jpegState(id));
    service.save.mockImplementation(async (_e: number, id: number, params: any) => jpegState(id, params));
    await openEditor({ photos: gallery });
    fireEvent.change(screen.getByLabelText('photoEditor.sliders.exposure'), { target: { value: '1' } });
    await userEvent.click(screen.getByRole('button', { name: 'C.jpg, Being applied, Edited' }));
    await waitFor(() => expect(service.get).toHaveBeenCalledWith(1, 3));
    expect(service.save).toHaveBeenCalledWith(1, 1, expect.objectContaining({ exposure: 1 }));
    expect(screen.getByRole('button', { name: 'C.jpg, Being applied, Edited' })).toHaveAttribute('aria-current', 'true');
  });

  it('goes and comes back with T and its button, and each admin\'s choice is kept', async () => {
    await openEditor();
    expect(screen.getByRole('navigation', { name: 'Filmstrip' })).toBeInTheDocument();
    key({ key: 't' });
    expect(screen.queryByRole('navigation', { name: 'Filmstrip' })).toBeNull();
    expect(localStorage.getItem('picpeak.photoEditor.filmstrip')).toBe('0');
    await userEvent.click(screen.getByRole('button', { name: 'Filmstrip' }));
    expect(screen.getByRole('navigation', { name: 'Filmstrip' })).toBeInTheDocument();
    // Hidden with the rest in "the picture alone".
    key({ key: 'h' });
    expect(screen.queryByRole('navigation', { name: 'Filmstrip' })).toBeNull();
  });

  it('collapses to a thin handle with the chevron on its edge, one state with T and the toolbar', async () => {
    await openEditor();
    await userEvent.click(screen.getByRole('button', { name: 'Hide filmstrip' }));
    expect(screen.queryByRole('navigation', { name: 'Filmstrip' })).toBeNull();
    expect(localStorage.getItem('picpeak.photoEditor.filmstrip')).toBe('0');
    expect(screen.getByRole('button', { name: 'Filmstrip' })).toHaveAttribute('aria-pressed', 'false');
    const handle = screen.getByRole('button', { name: 'Show filmstrip' });
    expect(handle).toHaveAttribute('aria-expanded', 'false');
    await userEvent.click(handle);
    expect(screen.getByRole('navigation', { name: 'Filmstrip' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Hide filmstrip' })).toHaveAttribute('aria-expanded', 'true');
    expect(localStorage.getItem('picpeak.photoEditor.filmstrip')).toBe('1');
    key({ key: 't' });
    expect(screen.getByRole('button', { name: 'Show filmstrip' })).toBeInTheDocument();
    // Hidden with the rest in "the picture alone", handle too.
    key({ key: 'h' });
    expect(screen.queryByRole('button', { name: 'Show filmstrip' })).toBeNull();
  });

  it('starts as the studio says for an admin who has not chosen', async () => {
    service.settings.mockResolvedValue({ auto_develop_raw: false, filmstrip: false });
    await openEditor();
    await waitFor(() => expect(screen.queryByRole('navigation', { name: 'Filmstrip' })).toBeNull());
  });
});

describe('the grid', () => {
  const openGrid = async () => {
    service.get.mockImplementation(async (_e: number, id: number) => jpegState(id));
    service.copyTo.mockImplementation(async (_e: number, ids: number[]) => ({ queued: ids.length, skipped: [] }));
    const view = await openEditor({ photos: gallery });
    key({ key: 'g' });
    await screen.findByRole('listbox', { name: 'Photos' });
    return view;
  };
  const tile = (name: string) => screen.getByRole('listbox', { name: 'Photos' }).querySelector(`[title="${name}"]`) as HTMLElement;
  const chosen = () => screen.getAllByRole('option').filter((o) => o.getAttribute('aria-selected') === 'true').map((o) => o.querySelector('button')!.title);

  it('keeps the focus inside among what the grid shows, not the single view hidden behind it', async () => {
    // Nothing failed, so the footer offers no Retry: the grid's last tile is the last stop.
    service.get.mockImplementation(async (_e: number, id: number) => jpegState(id));
    await openEditor({ photos: gallery.map((p: any) => ({ ...p, edit_failed: false })) });
    key({ key: 'g' });
    await screen.findByRole('listbox', { name: 'Photos' });
    const editor = screen.getByRole('dialog', { name: 'Edit photo' });
    const shown = [...editor.querySelectorAll<HTMLElement>('button:not([disabled]), input:not([disabled]), select:not([disabled]), a[href], [tabindex]:not([tabindex="-1"])')]
      .filter((el) => !el.closest('[hidden]'));
    const last = shown[shown.length - 1];
    last.focus();
    fireEvent.keyDown(last, { key: 'Tab' });
    expect(document.activeElement).toBe(shown[0]);
    fireEvent.keyDown(shown[0], { key: 'Tab', shiftKey: true });
    expect(document.activeElement).toBe(last);
  });

  it('shows the edited, the not edited or the duplicates; the choice and Select all keep to the tiles shown', async () => {
    const withCopy = [...gallery, { id: 7, filename: 'a_edit_1a2b3c4d5e6f.jpg', original_filename: 'A-edit.jpg', media_type: 'image', mime_type: 'image/jpeg', edited: true, edit_rev: 1, edit_applied_rev: 1, duplicate_of_photo_id: 1 }] as any;
    service.get.mockImplementation(async (_e: number, id: number) => jpegState(id));
    await openEditor({ photos: withCopy });
    key({ key: 'g' });
    await screen.findByRole('listbox', { name: 'Photos' });
    const shown = () => within(screen.getByRole('listbox', { name: 'Photos' })).getAllByRole('button').map((b) => b.title);
    // A copy is told apart by its badge.
    expect(screen.getByRole('button', { name: 'A-edit.jpg, Edited, Duplicate' })).toBeInTheDocument();
    fireEvent.click(tile('E.CR3'), { shiftKey: true });
    expect(chosen()).toEqual(['A.jpg', 'B.CR3', 'C.jpg', 'D.jpg', 'E.CR3']);
    const filter = screen.getByRole('combobox', { name: 'Show' });
    await userEvent.selectOptions(filter, 'unedited');
    expect(shown()).toEqual(['E.CR3']);
    expect(chosen()).toEqual(['E.CR3']);
    await userEvent.selectOptions(filter, 'all');
    // What was hidden is no longer chosen.
    expect(chosen()).toEqual(['E.CR3']);
    await userEvent.selectOptions(filter, 'duplicates');
    expect(shown()).toEqual(['A-edit.jpg']);
    await userEvent.click(screen.getByRole('button', { name: 'Select all' }));
    expect(chosen()).toEqual(['A-edit.jpg']);
    await userEvent.selectOptions(filter, 'edited');
    expect(shown()).toEqual(['A.jpg', 'B.CR3', 'C.jpg', 'D.jpg', 'A-edit.jpg']);
    await userEvent.click(screen.getByRole('button', { name: 'Select all' }));
    expect(chosen()).toHaveLength(5);
  });

  it('opens in the grid with the photos chosen on the event page, when it is started there', async () => {
    service.get.mockImplementation(async (_e: number, id: number) => jpegState(id));
    await openEditor({ photos: gallery, initialPhotoId: 3, initialView: 'grid', initialSelection: [3, 4, 99] });
    await screen.findByRole('listbox', { name: 'Photos' });
    expect(chosen()).toEqual(['C.jpg', 'D.jpg']);
  });

  it('starts a Shift range at the clicked tile when the filter hid the last one clicked', async () => {
    service.get.mockImplementation(async (_e: number, id: number) => jpegState(id));
    const unedited = (p: any) => ({ ...p, edited: false, edit_rev: 0, edit_applied_rev: 0, edit_failed: false, edit_developed: false });
    await openEditor({ photos: gallery.map((p: any) => (p.id === 3 || p.id === 6 ? unedited(p) : p)) });
    key({ key: 'g' });
    await screen.findByRole('listbox', { name: 'Photos' });
    // The open photo (A, edited) is the anchor; showing only unedited photos hides it.
    await userEvent.selectOptions(screen.getByRole('combobox', { name: 'Show' }), 'unedited');
    fireEvent.click(tile('C.jpg'), { shiftKey: true });
    expect(chosen()).toEqual(['C.jpg']);
    fireEvent.click(tile('E.CR3'), { shiftKey: true });
    expect(chosen()).toEqual(['C.jpg', 'E.CR3']);
  });

  it('opens with G and the open photo chosen; chooses by click, Shift for a range, Ctrl/⌘ to add', async () => {
    await openGrid();
    expect(chosen()).toEqual(['A.jpg']);
    await userEvent.click(tile('C.jpg'));
    expect(chosen()).toEqual(['C.jpg']);
    fireEvent.click(tile('E.CR3'), { shiftKey: true });
    expect(chosen()).toEqual(['C.jpg', 'D.jpg', 'E.CR3']);
    fireEvent.click(tile('A.jpg'), { metaKey: true });
    expect(chosen()).toEqual(['A.jpg', 'C.jpg', 'D.jpg', 'E.CR3']);
    fireEvent.click(tile('C.jpg'), { ctrlKey: true });
    expect(chosen()).toEqual(['A.jpg', 'D.jpg', 'E.CR3']);
    await userEvent.click(screen.getByRole('button', { name: 'Select all' }));
    expect(chosen()).toHaveLength(5);
    await userEvent.click(screen.getByRole('button', { name: 'Select none' }));
    expect(chosen()).toEqual([]);
  });

  it('saves the open photo before it opens, and leaves its keys to the grid', async () => {
    service.get.mockImplementation(async (_e: number, id: number) => jpegState(id));
    service.save.mockImplementation(async (_e: number, id: number, params: any) => jpegState(id, params));
    await openEditor({ photos: gallery });
    fireEvent.change(screen.getByLabelText('photoEditor.sliders.exposure'), { target: { value: '1' } });
    key({ key: 'g' });
    await screen.findByRole('listbox', { name: 'Photos' });
    expect(service.save).toHaveBeenCalledWith(1, 1, expect.objectContaining({ exposure: 1 }));
    // A, the single view's Auto, does nothing here.
    key({ key: 'a' });
    expect(service.save).toHaveBeenCalledTimes(1);
  });

  it('goes back to the photo only once the grid\'s change and the photo\'s new state are in (Codex round 62)', async () => {
    service.listPresets.mockResolvedValue([{ id: 7, name: 'Warm', params: { ...DEFAULT_PARAMS, temperature: 30 } }]);
    let answer: (value: unknown) => void = () => {};
    await openGrid();
    service.copyTo.mockImplementation(() => new Promise((resolve) => { answer = resolve; }));
    service.save.mockImplementation(async (_e: number, id: number, params: any) => jpegState(id, params));
    await userEvent.selectOptions(screen.getByRole('combobox', { name: 'Preset' }), 'Warm');
    await userEvent.click(screen.getByRole('button', { name: 'Apply preset' }));
    // Back at once, while the copy is on its way: the grid stays until it is in.
    key({ key: 'e' });
    expect(screen.getByRole('listbox', { name: 'Photos' })).toBeInTheDocument();
    service.get.mockImplementation(async (_e: number, id: number) => jpegState(id, id === 1 ? { ...DEFAULT_PARAMS, temperature: 30 } : null));
    await act(async () => { answer({ queued: 1, skipped: [] }); });
    key({ key: 'e' });
    await waitFor(() => expect(screen.queryByRole('listbox', { name: 'Photos' })).toBeNull());
    await waitFor(() => expect(screen.getByLabelText('photoEditor.sliders.temperature')).toHaveValue('30'));
    fireEvent.change(screen.getByLabelText('photoEditor.sliders.exposure'), { target: { value: '1' } });
    key({ key: 's', ctrlKey: true });
    await waitFor(() => expect(service.save).toHaveBeenCalled());
    expect(service.save.mock.calls.at(-1)[2]).toMatchObject({ temperature: 30, exposure: 1 });
  });

  it('when the photo\'s new state cannot be read after a grid change, it is not edited or saved on the old one until it is (Codex round 65)', async () => {
    service.listPresets.mockResolvedValue([{ id: 7, name: 'Warm', params: { ...DEFAULT_PARAMS, temperature: 30 } }]);
    await openGrid();
    service.save.mockImplementation(async (_e: number, id: number, params: any) => jpegState(id, params));
    service.get.mockRejectedValueOnce(new Error('offline'));
    await screen.findByRole('option', { name: 'Warm' });
    await userEvent.selectOptions(screen.getByRole('combobox', { name: 'Preset' }), 'Warm');
    await userEvent.click(screen.getByRole('button', { name: 'Apply preset' }));
    expect(await screen.findByText(/photos? changed/)).toBeInTheDocument();
    key({ key: 'e' });
    await waitFor(() => expect(screen.queryByRole('listbox', { name: 'Photos' })).toBeNull());
    // The old state is not offered: a notice, and Try again.
    expect(await screen.findByText('This photo was changed and its new state could not be read. Load it again before editing it.')).toBeInTheDocument();
    key({ key: 's', ctrlKey: true });
    expect(service.save).not.toHaveBeenCalled();
    service.get.mockImplementation(async (_e: number, id: number) => jpegState(id, id === 1 ? { ...DEFAULT_PARAMS, temperature: 30 } : null));
    await userEvent.click(screen.getByRole('button', { name: 'Try again' }));
    await waitFor(() => expect(screen.getByLabelText('photoEditor.sliders.temperature')).toHaveValue('30'));
    fireEvent.change(screen.getByLabelText('photoEditor.sliders.exposure'), { target: { value: '1' } });
    key({ key: 's', ctrlKey: true });
    await waitFor(() => expect(service.save).toHaveBeenCalled());
    expect(service.save.mock.calls.at(-1)[2]).toMatchObject({ temperature: 30, exposure: 1 });
  });

  it('applies a preset, a filter and the copied settings to the chosen photos, and develops the RAWs', async () => {
    service.listPresets.mockResolvedValue([{ id: 7, name: 'Warm', params: { ...DEFAULT_PARAMS, temperature: 30 } }]);
    service.listFilters.mockResolvedValue([
      { id: 'warm-film', name: 'Warm film', builtin: true, hidden: false, lut: 'a'.repeat(64), size: 17, default_amount: 80, source: 'builtin' },
      { id: 'cool-fade', name: 'Cool fade', builtin: true, hidden: true, lut: 'b'.repeat(64), size: 17, default_amount: 100, source: 'builtin' },
    ]);
    service.developRaw.mockImplementation(async (_e: number, { photoIds }: { photoIds: number[] }) => ({ queued: 1, photo_ids: photoIds.filter((id) => id === 6) }));
    await openGrid();
    await userEvent.click(screen.getByRole('button', { name: 'Select all' }));

    await userEvent.selectOptions(screen.getByRole('combobox', { name: 'Preset' }), 'Warm');
    await userEvent.click(screen.getByRole('button', { name: 'Apply preset' }));
    await waitFor(() => expect(service.copyTo).toHaveBeenCalledWith(1, [1, 2, 3, 4, 6], expect.objectContaining({ temperature: 30 }), ['tone']));
    expect(await screen.findByText(/5 of 5 photos changed/)).toBeInTheDocument();

    // A hidden built-in is not offered.
    expect(within(screen.getByRole('combobox', { name: 'Filter' })).queryByText('Cool fade')).toBeNull();
    await userEvent.selectOptions(screen.getByRole('combobox', { name: 'Filter' }), 'Warm film');
    expect(screen.getByRole('spinbutton', { name: 'Strength' })).toHaveValue(80);
    await userEvent.click(screen.getByRole('button', { name: 'Apply filter' }));
    await waitFor(() => expect(service.copyTo).toHaveBeenLastCalledWith(1, [1, 2, 3, 4, 6],
      expect.objectContaining({ filter: { id: 'warm-film', lut: 'a'.repeat(64), amount: 80 } }), ['filter']));

    await userEvent.click(screen.getByRole('button', { name: 'Develop RAW (2)' }));
    await waitFor(() => expect(service.developRaw).toHaveBeenCalledWith(1, { photoIds: [1, 2, 3, 4, 6] }));
    // What was not developed is named.
    expect(await screen.findByText(/Not changed: A.jpg, B.CR3, C.jpg, D.jpg/)).toBeInTheDocument();
  });

  it('pastes the settings copied in the single view, the parts asked for', async () => {
    await openGrid();
    // Nothing copied yet.
    expect(screen.getByRole('button', { name: 'Paste settings' })).toBeDisabled();
    key({ key: 'e' });
    await editorReady();
    fireEvent.change(screen.getByLabelText('photoEditor.sliders.exposure'), { target: { value: '1.5' } });
    key({ key: 'c', ctrlKey: true, shiftKey: true });
    service.save.mockImplementation(async (_e: number, id: number, params: any) => jpegState(id, params));
    key({ key: 'g' });
    await screen.findByRole('listbox', { name: 'Photos' });
    await userEvent.click(tile('B.CR3'));
    await userEvent.click(screen.getByRole('checkbox', { name: 'Crop and rotation' }));
    await userEvent.click(screen.getByRole('button', { name: 'Paste settings' }));
    await waitFor(() => expect(service.copyTo).toHaveBeenCalledWith(1, [2], expect.objectContaining({ exposure: 1.5 }), ['tone', 'geometry']));
  });

  it('puts photos back to their original after asking, and names a failure', async () => {
    await openGrid();
    fireEvent.click(tile('D.jpg'), { metaKey: true });
    confirm.mockResolvedValueOnce(false);
    await userEvent.click(screen.getByRole('button', { name: 'Reset to original' }));
    expect(service.copyTo).not.toHaveBeenCalled();
    service.copyTo.mockRejectedValueOnce({ response: { data: { error: 'An archived gallery cannot be edited' } } });
    await userEvent.click(screen.getByRole('button', { name: 'Reset to original' }));
    await waitFor(() => expect(service.copyTo).toHaveBeenCalledWith(1, [1, 4], DEFAULT_PARAMS, ['tone', 'geometry', 'filter', 'masks', 'retouch']));
    expect(await screen.findByText('An archived gallery cannot be edited: A.jpg, D.jpg not changed')).toBeInTheDocument();
  });

  it('sends a large choice in parts of 1000', async () => {
    localStorage.setItem('picpeak.photoEditor.filmstrip', '0');
    const many = Array.from({ length: 2300 }, (_, i) => ({ id: i + 1, filename: `p${i + 1}.jpg`, media_type: 'image' })) as any;
    service.get.mockImplementation(async (_e: number, id: number) => jpegState(id));
    service.copyTo.mockImplementation(async (_e: number, ids: number[]) => ({ queued: ids.length, skipped: [] }));
    await openEditor({ photos: many });
    key({ key: 'g' });
    await screen.findByRole('listbox', { name: 'Photos' });
    await userEvent.click(screen.getByRole('button', { name: 'Select all' }));
    await userEvent.click(screen.getByRole('button', { name: 'Remove filter' }));
    await waitFor(() => expect(service.copyTo).toHaveBeenCalledTimes(3));
    expect(service.copyTo.mock.calls.map((call: unknown[]) => (call[1] as number[]).length)).toEqual([1000, 1000, 300]);
    expect(await screen.findByText(/2300 of 2300 photos changed/)).toBeInTheDocument();
  }, 30000);

  it('carries on past a part the server refused or did not answer, and says what became of each', async () => {
    localStorage.setItem('picpeak.photoEditor.filmstrip', '0');
    const many = Array.from({ length: 3100 }, (_, i) => ({ id: i + 1, filename: `p${i + 1}.jpg`, media_type: 'image' })) as any;
    service.get.mockImplementation(async (_e: number, id: number) => jpegState(id));
    service.copyTo
      // A photo deleted since it was chosen is named, the rest are copied.
      .mockImplementationOnce(async (_e: number, ids: number[]) => ({ queued: ids.length - 1, skipped: [], missing: [5] }))
      // No answer: the server may have copied them or not.
      .mockImplementationOnce(async () => { throw new Error('Network Error'); })
      // Refused: nothing of this part changed.
      .mockImplementationOnce(async () => { throw { response: { data: { error: 'An archived gallery cannot be edited' } } }; })
      .mockImplementationOnce(async (_e: number, ids: number[]) => ({ queued: ids.length, skipped: [] }));
    const onChanged = vi.fn();
    await openEditor({ photos: many, onChanged });
    fireEvent.keyDown(window, { key: 'g' });
    await screen.findByRole('listbox', { name: 'Photos' });
    await userEvent.click(screen.getByRole('button', { name: 'Select all' }));
    await userEvent.click(screen.getByRole('button', { name: 'Remove filter' }));
    await waitFor(() => expect(service.copyTo).toHaveBeenCalledTimes(4));
    expect(await screen.findByText(/1099 of 3100 photos changed/)).toBeInTheDocument();
    expect(screen.getByText('No longer in the gallery: p5.jpg')).toBeInTheDocument();
    expect(screen.getByText(/An archived gallery cannot be edited: p2001\.jpg, p2002\.jpg/)).toBeInTheDocument();
    expect(screen.getByText(/No answer for 1000 photos \(p1001\.jpg, p1002\.jpg/)).toBeInTheDocument();
    // The list is read again: it shows where the unanswered ones stand.
    await waitFor(() => expect(onChanged).toHaveBeenCalled());
  }, 60000);

  it('opens a tile in the single view with Enter or a double click; Escape and E go back', async () => {
    await openGrid();
    fireEvent.keyDown(tile('C.jpg'), { key: 'Enter' });
    await waitFor(() => expect(service.get).toHaveBeenCalledWith(1, 3));
    await waitFor(() => expect(screen.queryByRole('listbox', { name: 'Photos' })).toBeNull());
    key({ key: 'g' });
    await screen.findByRole('listbox', { name: 'Photos' });
    fireEvent.doubleClick(tile('A.jpg'));
    await waitFor(() => expect(service.get).toHaveBeenLastCalledWith(1, 1));
    key({ key: 'g' });
    await screen.findByRole('listbox', { name: 'Photos' });
    // Back once nothing of the grid is on its way (here: at once).
    key({ key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('listbox', { name: 'Photos' })).toBeNull());
    await userEvent.click(screen.getByRole('radio', { name: 'All photos (grid)' }));
    await screen.findByRole('listbox', { name: 'Photos' });
    key({ key: 'e' });
    await waitFor(() => expect(screen.queryByRole('listbox', { name: 'Photos' })).toBeNull());
  });
});

describe('the studio\'s keys', () => {
  it('are the ones the editor takes and its help lists', async () => {
    service.settings.mockResolvedValue({ auto_develop_raw: false, shortcuts: { grid: [{ key: 'l' }], fullscreen: [] } });
    service.get.mockImplementation(async (_e: number, id: number) => jpegState(id));
    await openEditor({ photos: gallery });
    await waitFor(() => expect(service.settings).toHaveBeenCalled());
    key({ key: 'g' });
    expect(screen.queryByRole('listbox', { name: 'Photos' })).toBeNull();
    key({ key: '?' });
    const help = screen.getByRole('region', { name: 'Keyboard shortcuts' });
    expect(within(help).getByText('photoEditor.shortcuts.grid').nextSibling?.textContent).toBe('L');
    // A command with no key is not listed.
    expect(within(help).queryByText('photoEditor.shortcuts.fullscreen')).toBeNull();
    key({ key: 'Escape' });
    key({ key: 'l' });
    expect(await screen.findByRole('listbox', { name: 'Photos' })).toBeInTheDocument();
  });
});
