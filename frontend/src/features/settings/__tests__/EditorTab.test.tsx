/**
 * Settings, Editor (issue 2619): the photo editor's studio settings. Only
 * while the editor is on; saving offers and defaults saved at once; keys
 * changed by pressing them, a key another command has refused with that
 * command named, reset; presets out and in as JSON; filters imported,
 * hidden, deleted with their use said first.
 */
import React from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

const { service, flag, perms, confirm, saveBlob } = vi.hoisted(() => ({
  service: {
    settings: vi.fn(), saveSettings: vi.fn(), listPresets: vi.fn(), createPreset: vi.fn(), renamePreset: vi.fn(), deletePreset: vi.fn(),
    listFilters: vi.fn(), importCube: vi.fn(), exportCube: vi.fn(), filterUsage: vi.fn(), updateFilter: vi.fn(), replaceFilterLut: vi.fn(),
    deleteFilter: vi.fn(), lut: vi.fn(),
  },
  flag: { on: true },
  perms: { settings: true, photos: true },
  confirm: vi.fn(),
  saveBlob: vi.fn(),
}));
vi.mock('../../../services/photoEditor.service', () => ({ photoEditorService: service }));
vi.mock('../../../contexts/FeatureFlagsContext', () => ({ useFeatureEnabled: () => flag.on }));
vi.mock('../../../hooks/usePermission', () => ({ usePermission: (name: string) => (name === 'settings.edit' ? perms.settings : perms.photos) }));
vi.mock('../../../utils/saveBlob', () => ({ saveBlob }));
vi.mock('react-toastify', () => ({ toast: { error: vi.fn() } }));
vi.mock('../../../components/common', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../components/common')>()),
  useConfirm: () => confirm,
}));
vi.mock('react-i18next', async () => ({
  ...(await vi.importActual<typeof import('react-i18next')>('react-i18next')),
  useTranslation: () => ({
    t: (key: string, fallback?: any) => {
      if (typeof fallback === 'string') return fallback;
      if (fallback?.defaultValue) return String(fallback.defaultValue).replace(/\{\{(\w+)\}\}/g, (_: string, name: string) => String(fallback[name]));
      return key;
    },
  }),
}));

import { EditorTab } from '../tabs/EditorTab';
import { blobText } from '../../../utils/blobText';

const SETTINGS = { auto_develop_raw: false, offer_duplicate: true, raw_notice: true, filmstrip: true, compare: 'after', shortcuts: {}, shortcut_notes: {}, hidden_filters: [] };
const FILTERS = [
  { id: 'warm-film', name: 'Warm film', builtin: true, hidden: false, lut: 'a'.repeat(64), size: 17, default_amount: 100, source: 'builtin' },
  { id: 'u2', name: 'Studio', builtin: false, hidden: false, lut: 'b'.repeat(64), size: 33, default_amount: 70, source: 'cube' },
];

beforeEach(() => {
  vi.clearAllMocks();
  flag.on = true;
  perms.settings = true;
  perms.photos = true;
  service.settings.mockResolvedValue(SETTINGS);
  service.saveSettings.mockImplementation(async (change: object) => ({ ...SETTINGS, ...change }));
  service.listPresets.mockResolvedValue([{ id: 1, name: 'Warm', params: { v: 1, temperature: 30 } }]);
  service.listFilters.mockResolvedValue(FILTERS);
  confirm.mockResolvedValue(true);
});

describe('Settings, Editor', () => {
  it('is nothing while the editor is switched off', () => {
    flag.on = false;
    const { container } = render(<EditorTab />);
    expect(container.textContent).toBe('');
    expect(service.settings).not.toHaveBeenCalled();
  });

  it('saves what saving offers and how the editor opens at once', async () => {
    render(<EditorTab />);
    await userEvent.click(await screen.findByRole('switch', { name: /Offer “Save as duplicate”/ }));
    expect(service.saveSettings).toHaveBeenCalledWith({ offer_duplicate: false });
    await userEvent.click(screen.getByRole('switch', { name: /Say when a RAW photo is not developed yet/ }));
    expect(service.saveSettings).toHaveBeenCalledWith({ raw_notice: false });
    await userEvent.selectOptions(screen.getByRole('combobox', { name: 'The editor opens with' }), 'split-lr');
    expect(service.saveSettings).toHaveBeenCalledWith({ compare: 'split-lr' });
    // The Camera RAW setting lives here now.
    expect(await screen.findByRole('switch', { name: /Develop new RAW uploads automatically/ })).toBeInTheDocument();
  });

  it('is read-only without settings.edit', async () => {
    perms.settings = false;
    render(<EditorTab />);
    expect(await screen.findByRole('switch', { name: /Offer “Save as duplicate”/ })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Change a key of “photoEditor.shortcuts.grid”' })).toBeDisabled();
  });

  it('changes a key by pressing it, refuses one another command has, and resets', async () => {
    render(<EditorTab />);
    await userEvent.click(await screen.findByRole('button', { name: 'Change a key of “photoEditor.shortcuts.grid”' }));
    expect(screen.getByText('Press a key… (Esc: cancel)')).toBeInTheDocument();
    fireEvent.keyDown(window, { key: 'b' });
    expect(await screen.findByText('That key is already “photoEditor.shortcuts.beforeAfter”. Give that command another key first.')).toBeInTheDocument();
    expect(service.saveSettings).not.toHaveBeenCalled();
    await userEvent.click(screen.getByRole('button', { name: 'Change a key of “photoEditor.shortcuts.grid”' }));
    fireEvent.keyDown(window, { key: 'L', shiftKey: true });
    await waitFor(() => expect(service.saveSettings).toHaveBeenCalledWith({ shortcuts: { grid: [{ key: 'l', shift: true }] } }));
    await userEvent.click(await screen.findByRole('button', { name: 'Back to the default keys of “photoEditor.shortcuts.grid”' }));
    await waitFor(() => expect(service.saveSettings).toHaveBeenLastCalledWith({ shortcuts: {} }));
  });

  it('refuses a key the browser, the system or text editing keep, and says why', async () => {
    render(<EditorTab />);
    await userEvent.click(await screen.findByRole('button', { name: 'Change a key of “photoEditor.shortcuts.grid”' }));
    fireEvent.keyDown(window, { key: 'c', ctrlKey: true });
    expect(await screen.findByText('Ctrl/⌘ + C belongs to the browser or the system (copy). Choose another key.')).toBeInTheDocument();
    expect(service.saveSettings).not.toHaveBeenCalled();
  });

  it('says which command took a default key an upgrade gave a new command', async () => {
    service.settings.mockResolvedValue({ ...SETTINGS, shortcuts: { markings: [{ key: 'g' }], grid: [] }, shortcut_notes: { grid: { taken_by: 'markings' } } });
    render(<EditorTab />);
    expect(await screen.findByText('Its key is “photoEditor.shortcuts.markings”’s now: give it another.')).toBeInTheDocument();
  });

  it('adds and removes a key, and Escape cancels a capture; Escape itself is fixed', async () => {
    render(<EditorTab />);
    await userEvent.click(await screen.findByRole('button', { name: 'Add a key to “photoEditor.shortcuts.filmstrip”' }));
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.queryByText('Press a key… (Esc: cancel)')).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: 'Add a key to “photoEditor.shortcuts.filmstrip”' }));
    fireEvent.keyDown(window, { key: 'F6' });
    await waitFor(() => expect(service.saveSettings).toHaveBeenCalledWith({ shortcuts: { filmstrip: [{ key: 't' }, { key: 'f6', shift: false }] } }));
    await userEvent.click(screen.getAllByRole('button', { name: 'Remove a key of “photoEditor.shortcuts.fullscreen”' })[0]);
    await waitFor(() => expect(service.saveSettings).toHaveBeenLastCalledWith(expect.objectContaining({ shortcuts: expect.objectContaining({ fullscreen: [] }) })));
    expect(screen.queryByRole('button', { name: 'Add a key to “photoEditor.shortcuts.escape”' })).toBeNull();
  });

  it('exports the presets as JSON and imports a file of them, naming what was refused', async () => {
    render(<EditorTab />);
    await userEvent.click(await screen.findByRole('button', { name: 'Export' }));
    const blob = saveBlob.mock.calls[0][0] as Blob;
    expect(JSON.parse(await blobText(blob))).toEqual({ format: 'picpeak-photo-edit-presets', version: 1, presets: [{ name: 'Warm', params: { v: 1, temperature: 30 } }] });
    service.createPreset.mockResolvedValueOnce({ id: 2, name: 'A', params: {} }).mockRejectedValueOnce({ response: { data: { error: 'temperature must be a number between -100 and 100' } } });
    const file = new File([JSON.stringify({ format: 'picpeak-photo-edit-presets', version: 1, presets: [{ name: 'A', params: {} }, { name: 'B', params: { temperature: 900 } }] })], 'p.json');
    await userEvent.upload(screen.getByLabelText('Presets file'), file);
    expect(await screen.findByText(/1 presets added\. B: temperature must be a number/)).toBeInTheDocument();
    await userEvent.upload(screen.getByLabelText('Presets file'), new File(['{"nope":1}'], 'x.json'));
    expect(await screen.findByText('This is not a presets file exported from PicPeak.')).toBeInTheDocument();
  });

  it('imports a .cube file (named by its file without a TITLE), hides a built-in, deletes a filter after saying who uses it', async () => {
    service.importCube.mockResolvedValue({ ...FILTERS[1], id: 'u3', name: 'Night' });
    service.filterUsage.mockResolvedValue({ photos: 4, presets: 1 });
    render(<EditorTab />);
    await userEvent.upload(await screen.findByLabelText('.cube file to import'), new File(['LUT_3D_SIZE 2\n0 0 0\n'], 'Night.cube'));
    await waitFor(() => expect(service.importCube).toHaveBeenCalledWith('LUT_3D_SIZE 2\n0 0 0\n', 'Night'));
    await userEvent.click(screen.getByRole('switch', { name: 'Warm film' }));
    expect(service.saveSettings).toHaveBeenCalledWith({ hidden_filters: ['warm-film'] });
    await userEvent.click(screen.getByRole('button', { name: 'Delete Studio' }));
    await waitFor(() => expect(confirm).toHaveBeenCalledWith(expect.objectContaining({ message: expect.stringContaining('4 photos and 1 presets use it') })));
    expect(service.deleteFilter).toHaveBeenCalledWith('u2');
  });

  it('carries a studio filter a preset uses along with it, and brings it in on another install', async () => {
    const studio = 'b'.repeat(64);
    service.listPresets.mockResolvedValue([
      { id: 1, name: 'Warm', params: { v: 1, filter: { id: 'warm-film', lut: 'a'.repeat(64), amount: 80 } } },
      { id: 2, name: 'Studio look', params: { v: 1, filter: { id: 'u2', lut: studio, amount: 70 } } },
    ]);
    service.lut.mockResolvedValue({ size: 2, data: Float32Array.from({ length: 24 }, (_, i) => (i % 3) / 2) });
    render(<EditorTab />);
    await userEvent.click(await screen.findByRole('button', { name: 'Export' }));
    await waitFor(() => expect(saveBlob).toHaveBeenCalled());
    const exported = JSON.parse(await blobText(saveBlob.mock.calls[0][0]));
    // Only the studio's own LUT travels: a built-in one is on every install.
    expect(exported.luts.map((entry: { hash: string }) => entry.hash)).toEqual([studio]);
    expect(exported.luts[0].cube).toMatch(/^TITLE "Studio"\nLUT_3D_SIZE 2\n/);

    // Another install, which has the built-in filter but not the studio's.
    service.listFilters.mockResolvedValue([FILTERS[0]]);
    service.importCube.mockResolvedValue({ ...FILTERS[1], id: 'u9', lut: 'c'.repeat(64) });
    service.createPreset.mockResolvedValue({});
    await userEvent.upload(screen.getByLabelText('Presets file'), new File([JSON.stringify(exported)], 'p.json'));
    await waitFor(() => expect(service.createPreset).toHaveBeenCalledTimes(2));
    expect(service.importCube).toHaveBeenCalledTimes(1);
    expect(service.importCube).toHaveBeenCalledWith(exported.luts[0].cube, 'Studio');
    expect(service.createPreset).toHaveBeenCalledWith('Studio look', expect.objectContaining({ filter: { id: 'u9', lut: 'c'.repeat(64), amount: 70 } }));
    expect(service.createPreset).toHaveBeenCalledWith('Warm', expect.objectContaining({ filter: { id: 'warm-film', lut: 'a'.repeat(64), amount: 80 } }));
  });

  it('keeps both of two quick changes of the hidden filters or of the keys, each made over the one before', async () => {
    const filters = [FILTERS[0], { ...FILTERS[0], id: 'soft-portrait', name: 'Soft portrait' }];
    service.listFilters.mockResolvedValue(filters);
    const pending: Array<() => void> = [];
    service.saveSettings.mockImplementation((change: object) => new Promise((resolve) => {
      pending.push(() => resolve({ ...SETTINGS, ...change }));
    }));
    render(<EditorTab />);
    await userEvent.click(await screen.findByRole('switch', { name: 'Warm film' }));
    await userEvent.click(screen.getByRole('switch', { name: 'Soft portrait' }));
    // One save at a time: the second waits for the first, and is made over its answer.
    expect(service.saveSettings).toHaveBeenCalledTimes(1);
    await act(async () => { pending.shift()!(); });
    await waitFor(() => expect(service.saveSettings).toHaveBeenCalledTimes(2));
    expect(service.saveSettings).toHaveBeenLastCalledWith({ hidden_filters: ['warm-film', 'soft-portrait'] });
    await act(async () => { pending.shift()!(); });
    // Two keys removed in a row: both are gone.
    await userEvent.click(screen.getAllByRole('button', { name: 'Remove a key of “photoEditor.shortcuts.previous”' })[0]);
    await userEvent.click(screen.getAllByRole('button', { name: 'Remove a key of “photoEditor.shortcuts.next”' })[0]);
    await act(async () => { pending.shift()!(); });
    await waitFor(() => expect(service.saveSettings).toHaveBeenCalledTimes(4));
    expect(service.saveSettings).toHaveBeenLastCalledWith({ shortcuts: {
      previous: [{ key: 'arrowleft', mod: true, shift: false }], next: [{ key: 'arrowright', mod: true, shift: false }],
    } });
    await act(async () => { pending.shift()!(); });
  });

  it('leaves presets and filters to admins who may edit photos', async () => {
    perms.photos = false;
    render(<EditorTab />);
    expect(await screen.findByText('Presets and filters are managed by admins who may edit photos.')).toBeInTheDocument();
    expect(service.listPresets).not.toHaveBeenCalled();
  });
});

describe('others\' presets and filters (review of PR 2697)', () => {
  it('shows what the admin may not change read-only: no rename, no delete, no other LUT, no strength', async () => {
    perms.settings = false;
    service.listPresets.mockResolvedValue([
      { id: 1, name: 'Mine', params: { v: 1 }, can_manage: true },
      { id: 2, name: 'Theirs', params: { v: 1 }, can_manage: false },
    ]);
    service.listFilters.mockResolvedValue([
      FILTERS[0],
      { ...FILTERS[1], can_manage: false },
      { id: 'u3', name: 'Own look', builtin: false, hidden: false, lut: 'c'.repeat(64), size: 33, default_amount: 80, source: 'look', can_manage: true },
    ]);
    render(<EditorTab />);
    expect(await screen.findByRole('button', { name: 'Rename Mine' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Rename Theirs' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Delete Theirs' })).toBeNull();
    expect(screen.getAllByText('Made by another admin').length).toBe(2);
    expect(screen.queryByRole('button', { name: 'Rename Studio' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Another LUT for Studio' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Delete Studio' })).toBeNull();
    expect(screen.getByRole('spinbutton', { name: 'Strength Studio starts at' })).toBeDisabled();
    // Export stays: it changes nothing.
    expect(screen.getByRole('button', { name: 'Export Studio as .cube' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Delete Own look' })).toBeInTheDocument();
  });
});
