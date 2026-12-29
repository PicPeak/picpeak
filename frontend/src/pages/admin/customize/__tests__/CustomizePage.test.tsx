/** Customize: arranging the own layout and the default, and what is saved. */
import React from 'react';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AdminLayouts } from '../../../../services/adminLayout.service';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, fallback?: unknown, values?: { name?: string }) => {
      const name = values?.name ?? (fallback as { name?: string } | undefined)?.name;
      return name ? `${key}:${name}` : key;
    },
  }),
  initReactI18next: { type: '3rdParty', init: () => {} },
}));
let denied = new Set<string>();
vi.mock('../../../../contexts/PermissionsContext', () => ({
  usePermissions: () => ({
    hasPermission: (p: string) => !denied.has(p),
    hasAnyPermission: (perms: string[]) => perms.some((p) => !denied.has(p)),
    isLoading: false,
  }),
}));
vi.mock('../../../../contexts/FeatureFlagsContext', () => ({ useFeatureFlags: () => ({ flags: {}, isLoading: false }) }));
vi.mock('../../../../contexts', () => ({ useAdminAuth: () => ({ user: { id: 1 } }) }));
const confirmLeave = vi.fn(async () => true);
vi.mock('../../../../contexts/UnsavedChangesContext', () => ({
  useLeaveGuard: () => ({ confirmLeave, isAnyDirty: false, unguarded: (fn: () => void) => fn() }),
  useUnsavedChanges: () => {},
}));
vi.mock('../../../../components/common/ConfirmDialog', () => ({ useConfirm: () => async () => true }));
let stored: AdminLayouts;
const get = vi.fn();
const save = vi.fn();
const reset = vi.fn();
vi.mock('../../../../services/adminLayout.service', () => ({
  adminLayoutService: {
    get: () => get(), save: (...args: unknown[]) => save(...args), reset: (...args: unknown[]) => reset(...args),
  },
}));

import { CustomizePage } from '../CustomizePage';

const show = (search = '') => render(
  <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
    <MemoryRouter initialEntries={[`/admin/customize${search}`]}><CustomizePage /></MemoryRouter>
  </QueryClientProvider>,
);
const button = (name: string) => screen.getByRole('button', { name });
const saveButton = () => button('common.saveChanges') as HTMLButtonElement;

beforeEach(() => {
  stored = { own: null, default: null };
  get.mockImplementation(async () => stored);
  save.mockImplementation(async (scope: 'own' | 'default', layout: object) => ({ ...stored, [scope]: { ...stored[scope], ...layout } }));
  reset.mockImplementation(async (scope: 'own' | 'default') => ({ ...stored, [scope]: null }));
});
afterEach(() => { cleanup(); denied = new Set(); vi.clearAllMocks(); });

describe('menu', () => {
  it('hides an entry and saves the main menu only', async () => {
    show();
    fireEvent.click(await screen.findByRole('button', { name: 'adminLayout.showItem:navigation.sharing' }));
    fireEvent.click(saveButton());
    await waitFor(() => expect(save).toHaveBeenCalled());
    const [scope, layout] = save.mock.calls[0];
    expect(scope).toBe('own');
    expect(Object.keys(layout)).toEqual(['main']);
    expect(layout.main).toContainEqual({ id: 'sharing', hidden: true });
    await waitFor(() => expect(saveButton().disabled).toBe(true));
    expect(button('adminLayout.reset')).toBeTruthy();
  });
  it('has no switch to hide Settings', async () => {
    show();
    await screen.findByRole('button', { name: 'adminLayout.showItem:navigation.dashboard' });
    expect(screen.queryByRole('button', { name: 'adminLayout.showItem:navigation.settings' })).toBeNull();
    expect(screen.getByText('adminLayout.alwaysShown')).toBeTruthy();
  });
  it('sorts with the buttons, and undoing the change leaves nothing to save', async () => {
    show();
    fireEvent.click(await screen.findByRole('button', { name: 'website.list.moveDown:navigation.dashboard' }));
    expect(saveButton().disabled).toBe(false);
    fireEvent.click(button('website.list.moveUp:navigation.dashboard'));
    expect(saveButton().disabled).toBe(true);
  });
  it('pins a page of a section to the main menu', async () => {
    show();
    fireEvent.click((await screen.findAllByRole('button', { name: /^adminLayout\.pinItem:/ }))[0]);
    fireEvent.click(saveButton());
    await waitFor(() => expect(save).toHaveBeenCalled());
    expect(save.mock.calls[0][1].main.some((entry: { id: string }) => entry.id.startsWith('page:sharing.'))).toBe(true);
  });
});

describe('dashboard', () => {
  it('moves a removed item to the library and back, taking the focus along', async () => {
    show('?tab=dashboard');
    fireEvent.click(await screen.findByRole('button', { name: 'adminLayout.removeItem:admin.totalPhotos' }));
    const add = button('adminLayout.addItem:admin.totalPhotos');
    expect(document.activeElement).toBe(add);
    fireEvent.click(add);
    expect(document.activeElement).toBe(button('adminLayout.removeItem:admin.totalPhotos'));
    expect(saveButton().disabled).toBe(true);
  });
  it('keeps the focus on a tile that moves, also out of the first place', async () => {
    show('?tab=dashboard');
    fireEvent.click(await screen.findByRole('button', { name: 'website.list.moveDown:admin.activeEvents' }));
    expect(document.activeElement).toBe(button('website.list.moveDown:admin.activeEvents'));
    fireEvent.click(button('website.list.moveUp:admin.activeEvents'));
    // First again: its "up" is off, so "down" has the focus.
    expect(document.activeElement).toBe(button('website.list.moveDown:admin.activeEvents'));
  });
  it('keeps what is changed while a save is on its way', async () => {
    let answer: (layouts: AdminLayouts) => void = () => {};
    save.mockImplementationOnce(() => new Promise((resolve) => { answer = resolve; }));
    show('?tab=dashboard');
    fireEvent.click(await screen.findByRole('button', { name: 'adminLayout.removeItem:admin.totalPhotos' }));
    fireEvent.click(saveButton());
    await waitFor(() => expect(save).toHaveBeenCalled());
    fireEvent.click(button('adminLayout.removeItem:admin.totalViews'));
    answer({ own: save.mock.calls[0][1], default: null });
    await waitFor(() => expect(saveButton().disabled).toBe(false));
    expect(button('adminLayout.addItem:admin.totalViews')).toBeTruthy();
  });
  it('does not offer what the role or the features do not allow', async () => {
    denied = new Set(['settings.view']);
    stored = { own: { dashboard: [{ id: 'stat-health', hidden: true }, { id: 'crm-quotes', hidden: true }, { id: 'activity', hidden: true }] }, default: null };
    show('?tab=dashboard');
    await screen.findByRole('button', { name: 'adminLayout.addItem:admin.recentActivity' });
    expect(screen.getAllByRole('button', { name: /^adminLayout\.addItem:/ })).toHaveLength(1);
  });
});

describe('default for everyone', () => {
  it('is only for those who may edit settings', async () => {
    denied = new Set(['settings.edit']);
    show('?scope=default');
    fireEvent.click(await screen.findByRole('button', { name: 'adminLayout.showItem:navigation.sharing' }));
    expect(screen.queryByRole('radiogroup')).toBeNull();
    fireEvent.click(saveButton());
    await waitFor(() => expect(save.mock.calls[0]?.[0]).toBe('own'));
  });
  it('is saved and reset as the default', async () => {
    stored = { own: null, default: { main: [{ id: 'sharing', hidden: true }] } };
    show();
    const radios = within(await screen.findByRole('radiogroup')).getAllByRole('radio');
    fireEvent.click(radios[1]);
    await waitFor(() => expect((radios[1] as HTMLInputElement).checked).toBe(true));
    fireEvent.click(button('adminLayout.reset'));
    await waitFor(() => expect(reset).toHaveBeenCalledWith('default'));
  });
  it('stays when the admin wants to keep unsaved changes', async () => {
    confirmLeave.mockResolvedValueOnce(false);
    show();
    const radios = within(await screen.findByRole('radiogroup')).getAllByRole('radio');
    fireEvent.click(radios[1]);
    await waitFor(() => expect(confirmLeave).toHaveBeenCalled());
    expect((radios[0] as HTMLInputElement).checked).toBe(true);
  });
});

it('offers a retry instead of the editor when the layout cannot be read', async () => {
  get.mockRejectedValue(new Error('down'));
  show();
  expect(await screen.findByRole('alert')).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'common.saveChanges' })).toBeNull();
});
