/**
 * Folders apart from filter categories (issue 2742, separateFolders): the
 * Categories tab lists filter categories only and offers no switch that turns
 * a category into a folder. With the flag off it keeps the old list: filter
 * categories plus top-level folders, with the switch.
 */
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

const mocks = vi.hoisted(() => ({
  getEventCategories: vi.fn(),
  updateChapter: vi.fn(),
  getTranslations: vi.fn(),
  saveTranslations: vi.fn(),
  reorderCategories: vi.fn(),
}));

vi.mock('react-i18next', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react-i18next')>()),
  useTranslation: () => ({
    t: (key: string, fallback?: unknown, opts?: Record<string, unknown>) => {
      const text = typeof fallback === 'string' ? fallback : key;
      return opts ? text.replace(/\{\{(\w+)\}\}/g, (_, k) => String(opts[k])) : text;
    },
    i18n: { language: 'en' },
  }),
}));
vi.mock('react-toastify', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
const flags = vi.hoisted(() => ({ separateFolders: true }));
vi.mock('../../../contexts/FeatureFlagsContext', () => ({ useFeatureEnabled: (key: string) => (flags as Record<string, boolean>)[key] }));
vi.mock('../../../services/categories.service', () => ({
  categoriesService: {
    getEventCategories: mocks.getEventCategories,
    updateChapter: mocks.updateChapter,
    reorderCategories: mocks.reorderCategories,
  },
}));
vi.mock('../../../services/photos.service', () => ({ photosService: { getEventPhotos: vi.fn().mockResolvedValue({ photos: [] }) } }));
vi.mock('../../../services/translations.service', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../services/translations.service')>()),
  translationsService: { get: mocks.getTranslations, save: mocks.saveTranslations },
}));
vi.mock('../../common', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../common')>()),
  AuthenticatedImage: () => null,
  useConfirm: () => vi.fn(),
}));

import { EventCategoryManager } from '../EventCategoryManager';

const base = { is_global: false, event_id: 4, chapter_available: true };
const rows = [
  { ...base, id: 1, name: 'Party', slug: 'party', is_folder: false, parent_id: null },
  { ...base, id: 2, name: 'Friday', slug: 'friday', is_folder: true, parent_id: null },
  { ...base, id: 3, name: 'Ceremony', slug: 'friday-ceremony', is_folder: true, parent_id: 2 },
];

function show() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(<QueryClientProvider client={client}><EventCategoryManager eventId={4} /></QueryClientProvider>);
}

beforeEach(() => {
  mocks.getEventCategories.mockResolvedValue(rows);
  mocks.getTranslations.mockResolvedValue({ text_language_mode: 'off', translations: [], languages: [] });
});
afterEach(() => { cleanup(); vi.clearAllMocks(); flags.separateFolders = true; });

const folderSwitch = () => screen.queryAllByTitle(/turn it into a folder|make it a filter again/);

describe('EventCategoryManager with folders apart from categories (issue 2742)', () => {
  it('lists filter categories only, without the folder switch', async () => {
    show();
    await screen.findByText('Party');
    expect(screen.queryByText('Friday')).toBeNull();
    expect(screen.queryByText('Ceremony')).toBeNull();
    expect(folderSwitch()).toHaveLength(0);
    expect(screen.getByText(/Folders are managed in the folder bar of the Photos tab/)).toBeInTheDocument();
  });

  // Codex review: a legacy global folder is not in the folder bar.
  it('keeps a legacy global folder, the only place to change its cover', async () => {
    mocks.getEventCategories.mockResolvedValue([
      ...rows,
      { ...base, id: 9, name: 'Old global', slug: 'old-global', is_folder: true, is_global: true, event_id: null, parent_id: null },
    ]);
    show();
    expect(await screen.findByText('Old global')).toBeInTheDocument();
    expect(screen.queryByText('Friday')).toBeNull();
  });

  it('keeps the top-level folders and the switch with the flag off', async () => {
    flags.separateFolders = false;
    show();
    await screen.findByText('Party');
    expect(screen.getByText('Friday')).toBeInTheDocument();
    expect(screen.queryByText('Ceremony')).toBeNull();
    expect(folderSwitch()).toHaveLength(2);
  });

  // Codex review: hidden folders keep their slots in the gallery's order.
  it('moves a category without moving the folders it hides', async () => {
    mocks.reorderCategories.mockResolvedValue(undefined);
    mocks.getEventCategories.mockResolvedValue([
      rows[0],                                                     // Party
      rows[1],                                                     // Friday (folder)
      { ...base, id: 4, name: 'Food', slug: 'food', is_folder: false, parent_id: null },
      rows[2],                                                     // Ceremony (nested folder)
    ]);
    show();
    await screen.findByText('Food');
    fireEvent.click(screen.getAllByRole('button', { name: 'Move down' })[0]);
    await waitFor(() => expect(mocks.reorderCategories).toHaveBeenCalledWith(4, [4, 2, 1, 3]));
  });

  // Codex review: the folder names stay translatable.
  it('lists the folders for name translations when the gallery has languages', async () => {
    mocks.getTranslations.mockResolvedValue({
      text_language_mode: 'bilingual', text_primary_language: 'de', text_secondary_language: 'en',
      translations: [], languages: ['de', 'en'],
    });
    show();
    await screen.findByText('Folder names in other languages');
    expect(screen.getByText('Friday')).toBeInTheDocument();
    expect(screen.getByText('Friday / Ceremony')).toBeInTheDocument();
    fireEvent.click(screen.getAllByRole('button', { name: 'Folder name in other languages' })[0]);
    expect(await screen.findByText('Folder name')).toBeInTheDocument();
  });

  it('has no folder-name list without languages', async () => {
    show();
    await screen.findByText('Party');
    expect(screen.queryByText('Folder names in other languages')).toBeNull();
  });

  // Codex review round 3: a nested folder's translation stays editable with
  // the flag off, where the list shows top-level folders only.
  it('lists the nested folders for translation with the flag off', async () => {
    flags.separateFolders = false;
    mocks.getTranslations.mockResolvedValue({
      text_language_mode: 'bilingual', text_primary_language: 'de', text_secondary_language: 'en',
      translations: [], languages: ['de', 'en'],
    });
    show();
    await screen.findByText('Folder names in other languages');
    expect(screen.getByText('Friday / Ceremony')).toBeInTheDocument();
    // Friday itself is in the main list, with its own translation button.
    expect(screen.getAllByRole('button', { name: 'Folder name in other languages' })).toHaveLength(1);
  });
});
