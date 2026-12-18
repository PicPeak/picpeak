/**
 * Category links: `?set=<slug>-<id>` opens the gallery on that category tab,
 * picking a tab writes it back so the address bar is a link to it, and
 * Back/Forward walk between tabs.
 */
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

type PhotosResult = { data: unknown; isLoading: boolean; error: unknown; refetch: () => void };
let photos: PhotosResult;

// Hooks hand back the same objects on every render, as the real ones do;
// fresh ones each time would re-run the view's effects without end.
const stable = vi.hoisted(() => ({
  auth: { logout: () => {}, endSession: () => {}, isClient: false, viaCustomer: false, viaClientPin: false,
    enterClientMode: vi.fn(), leaveClientMode: vi.fn() },
  theme: { setTheme: () => {}, theme: { galleryLayout: 'grid' } as { galleryLayout: string } },
  download: { mutate: () => {}, isPending: false },
  settings: { data: {} },
  watermark: { watermarkEnabled: false },
  t: (key: string) => key,
}));

vi.mock('../../../contexts', () => ({
  useGalleryAuth: () => stable.auth,
  useTheme: () => stable.theme,
}));

vi.mock('../../../hooks/useGallery', () => ({
  useGalleryPhotos: () => photos,
  useDownloadAllPhotos: () => stable.download,
}));

vi.mock('../../../hooks/usePublicSettings', () => ({ usePublicSettings: () => stable.settings }));
vi.mock('../../../hooks/useWatermarkSettings', () => ({ useWatermarkSettings: () => stable.watermark }));
vi.mock('../../../hooks/useGalleryCustomCss', () => ({ useGalleryCustomCss: () => undefined }));
vi.mock('../../../hooks/useDevToolsProtection', () => ({ useDevToolsProtection: () => undefined }));

vi.mock('react-i18next', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react-i18next')>()),
  useTranslation: () => ({ t: stable.t, i18n: { language: 'en' } }),
}));

vi.mock('../../../services/analytics.service', () => ({
  analyticsService: { track: vi.fn(), trackGalleryEvent: vi.fn(), trackSearch: vi.fn(), trackExpirationWarning: vi.fn() },
}));
vi.mock('../../../services/gallery.service', () => ({
  galleryService: { getPeople: vi.fn().mockResolvedValue({ people: [] }) },
}));
vi.mock('../../../services/feedback.service', () => ({
  feedbackService: {
    getGalleryFeedbackSettings: vi.fn().mockResolvedValue({ feedback_enabled: false }),
    getMyFeedback: vi.fn().mockResolvedValue({}),
  },
}));

vi.mock('../GalleryLayout', () => ({
  GalleryLayout: ({ children, headerExtra }: { children?: React.ReactNode; headerExtra?: React.ReactNode }) => <div>{headerExtra}{children}</div>,
}));
// The grid reports the pick it was asked to clear its selection on (the ids,
// comma-joined, in a gallery with several categories per photo) and how many
// photos it got.
vi.mock('../PhotoGridWithLayouts', () => ({
  PhotoGridWithLayouts: ({ photos: shown, categoryId, afterHero }: {
    photos: unknown[]; categoryId?: number | string | null; afterHero?: React.ReactNode;
  }) => (
    <div data-testid="photo-grid" data-category={categoryId == null ? 'all' : String(categoryId)} data-count={shown.length}>
      {afterHero}
    </div>
  ),
}));

import { GalleryView } from '../GalleryView';

const event = { id: 1, event_name: 'Hoa Wedding', event_type: 'wedding', event_date: '2026-09-19', expires_at: '2027-09-19T00:00:00Z' };

const photo = (id: number, category_id: number | null, folder_id: number | null = null, category_ids?: number[]) => ({
  id, filename: `${id}.jpg`, url: `/${id}.jpg`, thumbnail_url: `/${id}-t.jpg`, type: 'photo', size: 1,
  uploaded_at: '2026-09-19T10:00:00Z', category_id, folder_id,
  ...(category_ids ? { category_ids } : {}),
});

// Ceremony and Reception are tabs at the root; Portraits only has photos
// inside the Selects folder.
const categories = [
  { id: 12, name: 'Ceremony', slug: 'ceremony', is_global: false },
  { id: 13, name: 'Reception', slug: 'reception', is_global: false },
  { id: 14, name: 'Portraits', slug: 'portraits', is_global: false },
  { id: 20, name: 'Selects', slug: 'selects', is_global: false, is_folder: true, parent_id: null },
];

// Several categories per photo (issue 2742): Family is only ever an extra
// category, held by one Ceremony photo and the Reception photo.
const multiCategories = [...categories, { id: 15, name: 'Family', slug: 'family', is_global: false }];
const multiPhotos = [
  photo(1, 12, null, [12]),
  photo(2, 12, null, [12, 15]),
  photo(3, 13, null, [13, 15]),
  photo(4, 14, 20, [14]),
];

function show(search: string, { multi = false } = {}) {
  window.history.replaceState({}, '', `/gallery/wedding${search}`);
  photos = {
    data: multi ? {
      event: { ...event, multi_category: true },
      categories: multiCategories,
      photos: multiPhotos,
    } : {
      event,
      categories,
      photos: [photo(1, 12), photo(2, 12), photo(3, 13), photo(4, 14, 20)],
    },
    isLoading: false,
    error: null,
    refetch: vi.fn(),
  };
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <GalleryView slug="wedding" event={event} />
    </QueryClientProvider>,
  );
}

const grid = () => screen.getByTestId('photo-grid');
const params = () => new URLSearchParams(window.location.search);

const original = window.location.href;
beforeEach(() => window.history.replaceState({}, '', original));
afterEach(() => {
  cleanup();
  window.history.replaceState({}, '', original);
});

describe('opening a ?set= link', () => {
  it('selects that tab once the gallery is loaded', async () => {
    show('?token=abc&set=reception-13');
    await waitFor(() => expect(grid()).toHaveAttribute('data-category', '13'));
    expect(params().get('set')).toBe('reception-13');
    expect(params().get('token')).toBe('abc');
  });

  it('still selects the tab after a rename changed its slug, and shows its current key', async () => {
    show('?set=old-name-13');
    await waitFor(() => expect(grid()).toHaveAttribute('data-category', '13'));
    expect(params().get('set')).toBe('reception-13');
  });

  it('keeps only the first tab of several when a photo has one category', async () => {
    show('?set=nope-99&set=reception-13&set=ceremony-12');
    await waitFor(() => expect(grid()).toHaveAttribute('data-category', '13'));
    expect(params().getAll('set')).toEqual(['reception-13']);
  });

  it('lands on All photos and drops an unknown key from the address', async () => {
    show('?token=abc&set=nope-99');
    await waitFor(() => expect(params().get('set')).toBeNull());
    expect(grid()).toHaveAttribute('data-category', 'all');
    expect(params().get('token')).toBe('abc');
  });

  // Its chip is hidden at the root, so the filter would have no control left
  // to clear it.
  it('ignores a category with no photos in the current scope', async () => {
    show('?set=portraits-14');
    await waitFor(() => expect(params().get('set')).toBeNull());
    expect(grid()).toHaveAttribute('data-category', 'all');
  });

  it('works inside a folder too', async () => {
    show('?folder=selects-20&set=portraits-14');
    await waitFor(() => expect(grid()).toHaveAttribute('data-category', '14'));
    expect(params().get('folder')).toBe('selects-20');
  });
});

describe('picking a tab', () => {
  it('writes the tab to the address bar, and All photos removes it', () => {
    show('?token=abc');
    fireEvent.click(screen.getByRole('button', { name: 'Ceremony (2)' }));
    expect(grid()).toHaveAttribute('data-category', '12');
    expect(params().get('set')).toBe('ceremony-12');
    expect(params().get('token')).toBe('abc');

    fireEvent.click(screen.getByRole('button', { name: /gallery\.allPhotos/ }));
    expect(grid()).toHaveAttribute('data-category', 'all');
    expect(params().get('set')).toBeNull();
  });

  it('lets Back and Forward walk between tabs', async () => {
    show('');
    fireEvent.click(screen.getByRole('button', { name: 'Ceremony (2)' }));
    fireEvent.click(screen.getByRole('button', { name: 'Reception (1)' }));
    expect(grid()).toHaveAttribute('data-category', '13');

    await act(async () => { window.history.back(); });
    await waitFor(() => expect(grid()).toHaveAttribute('data-category', '12'));

    await act(async () => { window.history.back(); });
    await waitFor(() => expect(grid()).toHaveAttribute('data-category', 'all'));

    await act(async () => { window.history.forward(); });
    await waitFor(() => expect(grid()).toHaveAttribute('data-category', '12'));
  });

  it('is cleared by opening a folder', () => {
    show('');
    fireEvent.click(screen.getByRole('button', { name: 'Ceremony (2)' }));
    fireEvent.click(screen.getByRole('button', { name: 'gallery.openFolder' }));
    expect(params().get('folder')).toBe('selects-20');
    expect(params().get('set')).toBeNull();
    expect(grid()).toHaveAttribute('data-category', 'all');
  });
});

describe('several categories per photo (issue 2742)', () => {
  const chip = (name: RegExp) => screen.getByRole('button', { name });

  it('counts and links a category held only as an extra', async () => {
    show('?set=family-15', { multi: true });
    await waitFor(() => expect(grid()).toHaveAttribute('data-category', '15'));
    expect(grid()).toHaveAttribute('data-count', '2');
    expect(chip(/^Family \(2\)$/)).toHaveAttribute('aria-pressed', 'true');
    // The other chips still count every photo they hold, extras included.
    expect(chip(/^Ceremony \(2\)$/)).toHaveAttribute('aria-pressed', 'false');
    expect(chip(/^Reception \(1\)$/)).toBeInTheDocument();
  });

  it('opens a link to several picks, showing photos in all of them', async () => {
    show('?token=abc&set=ceremony-12&set=family-15', { multi: true });
    await waitFor(() => expect(grid()).toHaveAttribute('data-category', '12,15'));
    expect(grid()).toHaveAttribute('data-count', '1');
    expect(chip(/^Ceremony \(2\)$/)).toHaveAttribute('aria-pressed', 'true');
    expect(chip(/^Family \(2\)$/)).toHaveAttribute('aria-pressed', 'true');
    expect(params().getAll('set')).toEqual(['ceremony-12', 'family-15']);
    expect(params().get('token')).toBe('abc');
  });

  it('drops only the keys that name nothing here', async () => {
    show('?set=nope-99&set=family-15&set=portraits-14', { multi: true });
    await waitFor(() => expect(grid()).toHaveAttribute('data-category', '15'));
    expect(params().getAll('set')).toEqual(['family-15']);
  });

  it('writes every toggle to the address, and Back walks the picks', async () => {
    show('', { multi: true });
    fireEvent.click(chip(/^Ceremony \(2\)$/));
    expect(params().getAll('set')).toEqual(['ceremony-12']);
    fireEvent.click(chip(/^Family \(2\)$/));
    expect(params().getAll('set')).toEqual(['ceremony-12', 'family-15']);
    expect(grid()).toHaveAttribute('data-count', '1');
    fireEvent.click(chip(/^Ceremony \(2\)$/));
    expect(params().getAll('set')).toEqual(['family-15']);
    expect(grid()).toHaveAttribute('data-count', '2');

    await act(async () => { window.history.back(); });
    await waitFor(() => expect(grid()).toHaveAttribute('data-category', '12,15'));
    expect(grid()).toHaveAttribute('data-count', '1');

    fireEvent.click(screen.getByRole('button', { name: /gallery\.allPhotos/ }));
    expect(params().getAll('set')).toEqual([]);
    expect(grid()).toHaveAttribute('data-category', 'all');
  });

  it('is cleared, every pick, by opening a folder', () => {
    show('', { multi: true });
    fireEvent.click(chip(/^Ceremony \(2\)$/));
    fireEvent.click(chip(/^Family \(2\)$/));
    fireEvent.click(screen.getByRole('button', { name: 'gallery.openFolder' }));
    expect(params().get('folder')).toBe('selects-20');
    expect(params().getAll('set')).toEqual([]);
    expect(grid()).toHaveAttribute('data-category', 'all');
  });
});

// Premium and Story show no category chips, so a pick there could not be
// cleared: those layouts ignore `?set=` and drop it from the address.
describe('layouts with no category chips', () => {
  afterEach(() => { stable.theme.theme.galleryLayout = 'grid'; });

  it.each(['gallery-premium', 'gallery-story'])('%s ignores a ?set= link and drops it', async (layout) => {
    stable.theme.theme.galleryLayout = layout;
    show('?token=abc&set=reception-13');
    await waitFor(() => expect(params().get('set')).toBeNull());
    expect(params().get('token')).toBe('abc');
  });

  it('gallery-folio, which has chips, still follows the link', async () => {
    stable.theme.theme.galleryLayout = 'gallery-folio';
    // An outdated key is rewritten once it resolves, so the pick was applied.
    show('?set=old-name-13');
    await waitFor(() => expect(params().get('set')).toBe('reception-13'));
  });
});
