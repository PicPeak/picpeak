/**
 * The photo editor on the event page (issue 2619, round 5): while it is on,
 * the Photos tab filters edited, not edited and duplicate photos (in the
 * listing query, with the other filters), marks each tile with where its
 * edit stands, and starts the editor in its grid with the photos chosen
 * there. With the flag off, or without photos.edit, none of it shows.
 */
import React from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

vi.mock('react-i18next', async () => {
  const actual = await vi.importActual<typeof import('react-i18next')>('react-i18next');
  return {
    ...actual,
    useTranslation: () => ({
      t: (k: string, fb?: unknown) => (typeof fb === 'string' ? fb : k),
      i18n: { language: 'en' },
    }),
  };
});

vi.mock('react-toastify', () => ({ toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() } }));

const getEvent = vi.fn();
vi.mock('../../../services/events.service', () => ({
  eventsService: {
    getEvent: (...args: unknown[]) => getEvent(...args),
    getEventCategories: vi.fn().mockResolvedValue([]),
    updateEvent: vi.fn(),
    deleteEvent: vi.fn(),
    extendExpiration: vi.fn(),
    duplicateEvent: vi.fn(),
    resetPassword: vi.fn(),
    publishEvent: vi.fn(),
    renameEvent: vi.fn(),
    revealNow: vi.fn(),
    archiveEvent: vi.fn(),
    sendGalleryEmail: vi.fn(),
  },
}));

const getEventPhotos = vi.fn();
vi.mock('../../../services/photos.service', () => ({
  CREDIT_FILTER_NONE: '__none__',
  photosService: {
    getEventPhotos: (...args: unknown[]) => getEventPhotos(...args),
    getFilterSummary: vi.fn().mockResolvedValue({}),
    getPhotoCredits: vi.fn().mockResolvedValue({ credits: [], none: 0 }),
    formatBytes: (n: number) => `${n} B`,
  },
}));

vi.mock('../../../services/feedback.service', () => ({
  feedbackService: {
    getEventFeedbackSettings: vi.fn().mockResolvedValue({ identity_mode: 'simple' }),
  },
}));

vi.mock('../../../services/cssTemplates.service', () => ({
  cssTemplatesService: { getEnabledTemplates: vi.fn().mockResolvedValue([]) },
}));

vi.mock('../../../hooks/usePublicSettings', () => ({
  PUBLIC_SETTINGS_QUERY_KEY: ['public-settings'],
  usePublicSettings: () => ({ data: {} }),
}));

const flags = { photoEditor: true };
vi.mock('../../../contexts/FeatureFlagsContext', () => ({
  useFeatureFlags: () => ({ flags, isLoading: false }),
  useFeatureEnabled: (name: string) => Boolean((flags as Record<string, boolean>)[name]),
}));

const editorProps = vi.fn();
vi.mock('../../../features/photo-editor/PhotoEditor', () => ({
  default: (props: Record<string, unknown>) => { editorProps(props); return <div role="dialog" aria-label="Edit photo" />; },
}));

// The Settings draft reads the download-resolution overrides directly.
vi.mock('../../../config/api', () => ({
  api: { get: vi.fn().mockResolvedValue({ data: undefined }), post: vi.fn(), put: vi.fn(), patch: vi.fn(), delete: vi.fn() },
}));

const permissions = { edit: true };
vi.mock('../../../contexts/PermissionsContext', () => ({
  usePermissions: () => ({
    hasAnyPermission: (list: string[]) => list.some((p) => p !== 'photos.edit' || permissions.edit),
    hasPermission: (p: string) => p !== 'photos.edit' || permissions.edit,
    hasAllPermissions: (list: string[]) => list.every((p) => p !== 'photos.edit' || permissions.edit),
    isSuperAdmin: false,
    isLoading: false,
  }),
  usePermission: (p: string) => p !== 'photos.edit' || permissions.edit,
}));

import { EventDetailsPage } from '../EventDetailsPage';
import { ConfirmDialogProvider } from '../../../components/common/ConfirmDialog';
import { UnsavedChangesProvider } from '../../../contexts/UnsavedChangesContext';

const EVENT = {
  id: 1, event_name: 'ZZTEST', slug: 'zztest', event_type: 'wedding', event_date: '2026-09-01T00:00:00.000Z',
  expires_at: '2027-09-01T00:00:00.000Z', is_active: true, is_archived: false, source_mode: 'managed', photo_count: 3, video_count: 0,
};
const photo = (id: number, over: Record<string, unknown>) => ({
  id, filename: `p${id}.jpg`, original_filename: `P${id}.jpg`, path: `p${id}.jpg`, url: `/p${id}.jpg`, thumbnail_url: `/t/p${id}.jpg`,
  type: 'photo', media_type: 'image', mime_type: 'image/jpeg', size: 10, uploaded_at: '2026-01-01T00:00:00Z', ...over,
});
const PHOTOS = [
  photo(1, { edited: true, edit_rev: 2, edit_applied_rev: 2, category_name: 'Ceremony' }),
  photo(2, { edited: true, edit_rev: 3, edit_applied_rev: 2 }),
  photo(3, { edited: true, edit_rev: 1, edit_applied_rev: 0, edit_failed: true }),
  photo(4, { edited: true, edit_rev: 1, edit_applied_rev: 1, duplicate_of_photo_id: 1 }),
  photo(5, {}),
];

function renderPage() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <ConfirmDialogProvider>
        <UnsavedChangesProvider>
          <MemoryRouter initialEntries={['/admin/events/1?tab=photos']}>
            <Routes>
              <Route path="/admin/events/:id" element={<EventDetailsPage />} />
            </Routes>
          </MemoryRouter>
        </UnsavedChangesProvider>
      </ConfirmDialogProvider>
    </QueryClientProvider>
  );
}
const tile = (id: number) => screen.getByTestId(`admin-photo-tile-${id}`);
const marks = (id: number) => [...tile(id).querySelectorAll('[data-edit-status]')].map((el) => el.getAttribute('aria-label'));

describe('EventDetailsPage with the photo editor', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    flags.photoEditor = true;
    permissions.edit = true;
    localStorage.clear();
    getEvent.mockResolvedValue(EVENT);
    getEventPhotos.mockResolvedValue(PHOTOS);
  });

  it('filters edited, not edited and duplicate photos in the listing query, with the other filters', async () => {
    renderPage();
    const filter = await screen.findByRole('combobox', { name: 'Edits' });
    expect(Array.from((filter as HTMLSelectElement).options).map((o) => o.value)).toEqual(['all', 'edited', 'unedited', 'duplicates']);
    await userEvent.selectOptions(filter, 'duplicates');
    await waitFor(() => expect(getEventPhotos).toHaveBeenLastCalledWith(1, expect.objectContaining({ edit: 'duplicates' })));
    await userEvent.selectOptions(screen.getByRole('combobox', { name: 'Photo visibility' }), 'hidden');
    await waitFor(() => expect(getEventPhotos).toHaveBeenLastCalledWith(1, expect.objectContaining({ edit: 'duplicates', visibility: 'hidden' })));
    await userEvent.selectOptions(filter, 'all');
    await waitFor(() => expect(getEventPhotos.mock.calls.at(-1)?.[1]?.edit).toBeUndefined());
  });

  it('marks edited tiles, with their own state while applied or failed, and duplicates, named for screen readers', async () => {
    renderPage();
    await waitFor(() => expect(tile(1)).toBeInTheDocument());
    expect(marks(1)).toEqual(['Edited']);
    expect(marks(2)).toEqual(['Being applied', 'Edited']);
    expect(marks(3)).toEqual(['Render failed', 'Edited']);
    expect(marks(4)).toEqual(['Edited', 'Duplicate']);
    expect(marks(5)).toEqual([]);
    expect(within(tile(1)).getByRole('img', { name: 'Edited' })).toHaveAttribute('title', 'Edited');
    // On the category badge's row, right after it, at the top left.
    const mark = within(tile(1)).getByRole('img', { name: 'Edited' });
    const row = mark.closest('div.absolute') as HTMLElement;
    expect(row.className).toContain('left-2');
    expect(row.firstElementChild).toHaveTextContent('Ceremony');
    expect(within(tile(5)).queryByRole('img')).toBeNull();
  });

  it('starts the editor in its grid over the photos listed, with the ones chosen on the page', async () => {
    renderPage();
    await waitFor(() => expect(tile(2)).toBeInTheDocument());
    await userEvent.click(within(tile(2)).getByRole('checkbox'));
    await userEvent.click(within(tile(4)).getByRole('checkbox'));
    await userEvent.click(screen.getByRole('button', { name: 'Edit photos' }));
    await screen.findByRole('dialog', { name: 'Edit photo' });
    const props = editorProps.mock.calls.at(-1)![0];
    expect(props).toMatchObject({ eventId: 1, initialView: 'grid', initialPhotoId: 2, initialSelection: [2, 4] });
    expect((props.photos as { id: number }[]).map((p) => p.id)).toEqual([1, 2, 3, 4, 5]);
  });

  it('puts every action of the Photos tab on one toolbar row, all buttons of one height (round 5b)', async () => {
    renderPage();
    const toolbar = await screen.findByRole('toolbar', { name: 'Photo actions' });
    expect(toolbar.className).toContain('items-center');
    expect(toolbar.className).toContain('flex-wrap');
    const buttons = within(toolbar).getAllByRole('button');
    // Upload and categories (their keys, as this test's i18n gives them), the editor, duplicates and export: one row.
    for (const name of ['events.uploadPhotos', 'events.categories', 'Edit photos', 'admin.photos.duplicates.open', 'Export']) {
      expect(buttons.some((b) => b.textContent?.includes(name))).toBe(true);
    }
    for (const button of buttons) expect([button.textContent, button.className]).toEqual([button.textContent, expect.stringContaining('btn-sm')]);
    // The export hint is the button's description, not a line under it that makes its group taller.
    const exportButton = buttons.find((b) => b.textContent?.includes('Export'))!;
    expect(exportButton).toHaveAccessibleDescription('Select photos or apply filters to export');
  });

  it('folds the whole filter area away, remembers it, and names the filters in force (round 5b)', async () => {
    renderPage();
    await userEvent.selectOptions(await screen.findByRole('combobox', { name: 'Edits' }), 'duplicates');
    await userEvent.selectOptions(screen.getByRole('combobox', { name: 'Photo visibility' }), 'hidden');
    const header = screen.getByRole('button', { name: /^Filters/ });
    expect(header).toHaveAttribute('aria-expanded', 'true');
    // This test's i18n gives the key for a string with a count.
    expect(header).toHaveTextContent('admin.photos.filterArea.active');
    await userEvent.click(header);
    expect(header).toHaveAttribute('aria-expanded', 'false');
    // Both boxes folded: the bar and the feedback filters.
    expect(screen.queryByRole('combobox', { name: 'Edits' })).toBeNull();
    expect(screen.getByText('Feedback Filters')).not.toBeVisible();
    const chips = within(screen.getByRole('list', { name: 'Filters in force' })).getAllByRole('listitem').map((li) => li.textContent);
    expect(chips).toEqual(['Hidden Photos', 'Duplicates']);
    expect(localStorage.getItem('picpeak.admin.photoFilters.collapsed')).toBe('1');
    // Still filtering.
    expect(getEventPhotos).toHaveBeenLastCalledWith(1, expect.objectContaining({ edit: 'duplicates', visibility: 'hidden' }));
  });

  it('opens folded when this browser folded it', async () => {
    localStorage.setItem('picpeak.admin.photoFilters.collapsed', '1');
    renderPage();
    expect(await screen.findByRole('button', { name: /^Filters/ })).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByRole('combobox', { name: 'Edits' })).toBeNull();
  });

  it('keeps the editor and its photos while the filtered list no longer holds them (Codex round 56)', async () => {
    renderPage();
    const filter = await screen.findByRole('combobox', { name: 'Edits' });
    getEventPhotos.mockResolvedValue([PHOTOS[4]]);
    await userEvent.selectOptions(filter, 'unedited');
    await waitFor(() => expect(screen.queryByTestId('admin-photo-tile-1')).toBeNull());
    await userEvent.click(screen.getByRole('button', { name: 'Edit photos' }));
    await screen.findByRole('dialog', { name: 'Edit photo' });
    // The open photo was saved: it is edited now, "Not edited" lists nothing.
    getEventPhotos.mockResolvedValue([]);
    const calls = getEventPhotos.mock.calls.length;
    await act(async () => { (editorProps.mock.calls.at(-1)![0].onChanged as () => void)(); });
    await waitFor(() => expect(getEventPhotos.mock.calls.length).toBeGreaterThan(calls));
    await act(async () => { await Promise.resolve(); });
    expect(screen.getByRole('dialog', { name: 'Edit photo' })).toBeInTheDocument();
    expect((editorProps.mock.calls.at(-1)![0].photos as { id: number }[]).map((p) => p.id)).toEqual([5]);
    // A row the list still has is the fresh one.
    getEventPhotos.mockResolvedValue([{ ...PHOTOS[4], edited: true }]);
    await act(async () => { (editorProps.mock.calls.at(-1)![0].onChanged as () => void)(); });
    await waitFor(() => expect((editorProps.mock.calls.at(-1)![0].photos as { edited?: boolean }[])[0].edited).toBe(true));
  });

  it('keeps the editor\'s photos fresh outside the page\'s filter: a failure after the save reaches its footer (Codex round 57)', async () => {
    renderPage();
    const filter = await screen.findByRole('combobox', { name: 'Edits' });
    getEventPhotos.mockResolvedValue([PHOTOS[4]]);
    await userEvent.selectOptions(filter, 'unedited');
    await waitFor(() => expect(screen.queryByTestId('admin-photo-tile-1')).toBeNull());
    await userEvent.click(screen.getByRole('button', { name: 'Edit photos' }));
    await screen.findByRole('dialog', { name: 'Edit photo' });
    // Saved, then its render failed: the filtered list no longer has it, the gallery's does.
    const failed = { ...PHOTOS[4], edited: true, edit_rev: 1, edit_applied_rev: 0, edit_failed: true, edit_error: 'render' };
    getEventPhotos.mockImplementation(async (_id: number, filters: { edit?: string }) => (filters?.edit === 'unedited' ? [] : [failed]));
    await act(async () => { (editorProps.mock.calls.at(-1)![0].onChanged as () => void)(); });
    await waitFor(() => expect((editorProps.mock.calls.at(-1)![0].photos as Array<{ edit_failed?: boolean }>)[0].edit_failed).toBe(true));
    // The gallery's listing, not the page's filter, is what the editor reads.
    expect(getEventPhotos).toHaveBeenCalledWith(1, expect.not.objectContaining({ edit: 'unedited' }));
  });

  it('adds a duplicate made from a photo of its set, after its original, with its state (Codex round 61)', async () => {
    renderPage();
    const filter = await screen.findByRole('combobox', { name: 'Edits' });
    getEventPhotos.mockResolvedValue([PHOTOS[4]]);
    await userEvent.selectOptions(filter, 'unedited');
    await waitFor(() => expect(screen.queryByTestId('admin-photo-tile-1')).toBeNull());
    await userEvent.click(screen.getByRole('button', { name: 'Edit photos' }));
    await screen.findByRole('dialog', { name: 'Edit photo' });
    // A copy of photo 5 was made; its render then failed. Another gallery photo's copy is no part of this set.
    const copy = { ...PHOTOS[4], id: 77, filename: 'p5_edit.jpg', duplicate_of_photo_id: 5, edited: true, edit_rev: 1, edit_applied_rev: 0, edit_failed: true };
    const stranger = { ...PHOTOS[0], id: 78, duplicate_of_photo_id: 1 };
    getEventPhotos.mockImplementation(async (_id: number, filters: { edit?: string }) => (filters?.edit === 'unedited' ? [PHOTOS[4]] : [...PHOTOS, copy, stranger]));
    await act(async () => { (editorProps.mock.calls.at(-1)![0].onChanged as () => void)(); });
    await waitFor(() => expect((editorProps.mock.calls.at(-1)![0].photos as { id: number }[]).map((p) => p.id)).toEqual([5, 77]));
    expect((editorProps.mock.calls.at(-1)![0].photos as Array<{ edit_failed?: boolean }>)[1].edit_failed).toBe(true);
  });

  it.each([
    ['the flag is off', () => { flags.photoEditor = false; }],
    ['the admin may not edit photos', () => { permissions.edit = false; }],
  ])('shows none of it while %s', async (_label, setUp) => {
    setUp();
    renderPage();
    await waitFor(() => expect(tile(1)).toBeInTheDocument());
    expect(screen.queryByRole('button', { name: 'Edit photos' })).toBeNull();
    if (!flags.photoEditor) {
      expect(screen.queryByRole('combobox', { name: 'Edits' })).toBeNull();
      expect(marks(1)).toEqual([]);
      expect(getEventPhotos.mock.calls.at(-1)?.[1]?.edit).toBeUndefined();
    }
  });
});
