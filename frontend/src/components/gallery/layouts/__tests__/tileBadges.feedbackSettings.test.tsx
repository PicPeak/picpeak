/**
 * Issue 2777: the badges on a gallery tile follow the gallery's feedback
 * settings.
 *
 * - The rating badge is hidden when Star Ratings is off, even for a photo
 *   rated before the switch was turned off.
 * - A photo with favorites gets a favorite badge when Favorites is on.
 * - In Masonry the count chips sit in one row with the colour-label dots and
 *   the guest's approve / reject mark. Positioned in the same corner on their
 *   own, they covered the mark.
 */
import React from 'react';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

import { GridGalleryLayout } from '../GridGalleryLayout';
import { MasonryGalleryLayout } from '../MasonryGalleryLayout';
import { MosaicGalleryLayout } from '../MosaicGalleryLayout';
import type { Photo } from '../../../../types';

const theme = vi.hoisted(() => ({ gallerySettings: {} as Record<string, unknown> }));

vi.mock('react-intersection-observer', () => ({ useInView: () => ({ ref: vi.fn(), inView: true }) }));
vi.mock('../../../common', () => ({
  AuthenticatedImage: ({ src, alt }: { src: string; alt?: string }) => <img src={src} alt={alt} />,
  PoweredBy: () => null,
  Button: ({ children, ...rest }: React.ButtonHTMLAttributes<HTMLButtonElement>) => <button {...rest}>{children}</button>,
}));
vi.mock('../../../../contexts/ThemeContext', () => ({ useTheme: () => ({ theme }) }));
vi.mock('../../../../contexts/GuestIdentityContext', () => ({ useGuestIdentityOptional: () => null }));
vi.mock('../../../../services/feedback.service', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../services/feedback.service')>()),
  feedbackService: { submitFeedback: vi.fn(), getPhotoFeedback: vi.fn() },
}));
vi.mock('react-toastify', () => ({ toast: { error: vi.fn(), success: vi.fn() } }));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, fallback?: unknown) => (typeof fallback === 'string' ? fallback : key),
    i18n: { language: 'en' },
  }),
}));

const photo = (id: number, extra: Partial<Photo>): Photo => ({
  id,
  filename: `IMG_${id}.jpg`,
  url: `/api/gallery/x/photo/${id}`,
  thumbnail_url: `/api/gallery/x/thumbnail/${id}`,
  type: 'individual',
  size: 1,
  uploaded_at: '2026-01-01T00:00:00Z',
  width: 4000,
  height: 3000,
  my_rating: null,
  ...extra,
} as Photo);

// The reporter's four photos.
const photos = [
  photo(1, { average_rating: 5 }),                        // rated before ratings went off
  photo(2, { favorite_count: 1 }),                        // favorited
  photo(3, { like_count: 1, my_decision: 'approved' }),   // liked and approved
  photo(4, { my_decision: 'rejected' }),                  // rejected, nothing else
];

const reporterSettings = { allowLikes: true, allowFavorites: true, allowRatings: false, allowComments: true };

function renderLayout(
  Layout: React.ComponentType<never>,
  feedbackOptions: Record<string, boolean>,
  { tiles = photos, feedbackEnabled = true }: { tiles?: Photo[]; feedbackEnabled?: boolean } = {},
) {
  const props = {
    photos: tiles,
    slug: 'x',
    onPhotoClick: () => {},
    onOpenPhotoWithFeedback: () => {},
    onDownload: () => {},
    selectedPhotos: new Set<number>(),
    isSelectionMode: false,
    allowDownloads: true,
    feedbackEnabled,
    feedbackOptions,
  } as never;
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(<QueryClientProvider client={queryClient}><Layout {...props} /></QueryClientProvider>);
}

const tileOf = (id: number) => screen.getByAltText(`IMG_${id}.jpg`).closest('.photo-card') as HTMLElement;
const has = (id: number, icon: string) => tileOf(id).querySelector(`.lucide-${icon}`) !== null;

beforeEach(() => {
  Object.defineProperty(window, 'matchMedia', {
    configurable: true, writable: true,
    value: (query: string) => ({
      matches: false, media: query, onchange: null,
      addEventListener: () => {}, removeEventListener: () => {}, addListener: () => {}, removeListener: () => {},
      dispatchEvent: () => false,
    }),
  });
  Object.defineProperty(window, 'innerWidth', { value: 1440, configurable: true });
  Object.defineProperty(HTMLElement.prototype, 'offsetWidth', { configurable: true, get: () => 1440 });
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
});

afterEach(() => {
  vi.unstubAllGlobals();
  theme.gallerySettings = {};
});

describe('Grid tile badges (issue 2777)', () => {
  it('hides the rating badge when ratings are off and shows the favorite badge', () => {
    renderLayout(GridGalleryLayout as never, reporterSettings);
    expect(has(1, 'star')).toBe(false);
    expect(has(2, 'bookmark')).toBe(true);
  });

  it('shows the rating badge when ratings are on, and no favorite badge when favorites are off', () => {
    renderLayout(GridGalleryLayout as never, { ...reporterSettings, allowRatings: true, allowFavorites: false });
    expect(has(1, 'star')).toBe(true);
    expect(has(2, 'bookmark')).toBe(false);
  });
});

describe('Grid feedback row beside a video label (codex review)', () => {
  it('sits a row higher on a video, as on a collage', () => {
    const video = photo(9, { favorite_count: 1, media_type: 'video' } as Partial<Photo>);
    render(<QueryClientProvider client={new QueryClient()}>
      <GridGalleryLayout {...({ photos: [photos[1], video], slug: 'x', onPhotoClick: () => {}, onDownload: () => {},
        selectedPhotos: new Set<number>(), isSelectionMode: false, allowDownloads: true, feedbackEnabled: true,
        feedbackOptions: reporterSettings } as never)} />
    </QueryClientProvider>);
    expect(tileOf(2).querySelector('.lucide-bookmark')!.closest('.absolute')!.className).toContain('bottom-2');
    expect(tileOf(9).querySelector('.lucide-bookmark')!.closest('.absolute')!.className).toContain('bottom-8');
    // Decorative: the rating stars it can reach keep their clicks.
    expect(tileOf(9).querySelector('.lucide-bookmark')!.closest('.absolute')!.className).toContain('pointer-events-none');
  });
});

describe.each(['columns', 'rows', 'flickr', 'quilted'])('Masonry %s mode tile badges (issue 2777)', (mode) => {
  beforeEach(() => { theme.gallerySettings = { masonryMode: mode }; });

  it('hides the rating chip when ratings are off and shows the favorite chip', () => {
    renderLayout(MasonryGalleryLayout as never, reporterSettings);
    expect(tileOf(1).textContent).not.toContain('5.0');
    expect(has(1, 'star')).toBe(false);
    expect(has(2, 'bookmark')).toBe(true);
  });

  it('shows the rating chip when ratings are on', () => {
    renderLayout(MasonryGalleryLayout as never, { ...reporterSettings, allowRatings: true });
    expect(tileOf(1).textContent).toContain('5.0');
  });

  it('keeps the approve / reject mark in one row with the count chips', () => {
    renderLayout(MasonryGalleryLayout as never, reporterSettings);
    const approved = screen.getByRole('img', { name: 'You approved this photo' });
    expect(tileOf(3).contains(approved)).toBe(true);
    // The like chip and the mark share one positioned row: two separately
    // positioned boxes in the same corner paint one over the other.
    const likeChip = tileOf(3).querySelector('.lucide-heart.text-danger')!;
    const row = approved.closest('.absolute');
    expect(row).not.toBeNull();
    expect(row!.contains(likeChip)).toBe(true);

    expect(tileOf(4).contains(screen.getByRole('img', { name: 'You rejected this photo' }))).toBe(true);
  });

  it('keeps the row inside a narrow tile: bounded and wrapping', () => {
    renderLayout(MasonryGalleryLayout as never, reporterSettings);
    const row = screen.getByRole('img', { name: 'You approved this photo' }).closest('.absolute') as HTMLElement;
    expect(row.className).toContain('flex-wrap');
    expect(row.className).toContain('max-w-[calc(100%-3rem)]');
    // Decorative: a wrapped line must not take the action buttons' clicks.
    expect(row.className).toContain('pointer-events-none');
    // And bounded by the tile's height, cut off rather than over the next photo.
    expect(row.className).toContain('max-h-[calc(100%-1rem)]');
    expect(row.className).toContain('overflow-hidden');
    // The chips wrap among themselves too.
    const chips = tileOf(3).querySelector('.lucide-heart.text-danger')!.closest('div.rounded-full')!.parentElement!;
    expect(chips.className).toContain('flex-wrap');
  });
});

// The same rule for likes and comments, and for guest feedback as a whole:
// a count left over from before a switch was turned off is not drawn.
const counted = [photo(1, { like_count: 2, comment_count: 3 })];
const likeChip = (id: number) => tileOf(id).querySelector('.lucide-heart.text-danger') !== null;
const commentChip = (id: number) => tileOf(id).querySelector('.lucide-message-square.text-accent') !== null;
const allOn = { allowLikes: true, allowFavorites: true, allowRatings: true, allowComments: true };

describe.each([
  ['Grid', GridGalleryLayout],
  ['Masonry', MasonryGalleryLayout],
])('%s like and comment chips follow the settings (issue 2777)', (_name, Layout) => {
  it('shows both with likes and comments on', () => {
    renderLayout(Layout as never, allOn, { tiles: counted });
    expect(likeChip(1)).toBe(true);
    expect(commentChip(1)).toBe(true);
  });

  it('hides the like chip with likes off and the comment chip with comments off', () => {
    renderLayout(Layout as never, { ...allOn, allowLikes: false, allowComments: false }, { tiles: counted });
    expect(likeChip(1)).toBe(false);
    expect(commentChip(1)).toBe(false);
  });

  it('hides both with guest feedback off', () => {
    renderLayout(Layout as never, allOn, { tiles: counted, feedbackEnabled: false });
    expect(likeChip(1)).toBe(false);
    expect(commentChip(1)).toBe(false);
  });
});

describe('Mosaic liked chip follows the settings (issue 2777)', () => {
  it('shows with likes on', () => {
    renderLayout(MosaicGalleryLayout as never, allOn, { tiles: counted });
    expect(likeChip(1)).toBe(true);
  });

  it('hides with likes off', () => {
    renderLayout(MosaicGalleryLayout as never, { ...allOn, allowLikes: false }, { tiles: counted });
    expect(likeChip(1)).toBe(false);
  });

  it('hides with guest feedback off', () => {
    renderLayout(MosaicGalleryLayout as never, allOn, { tiles: counted, feedbackEnabled: false });
    expect(likeChip(1)).toBe(false);
  });
});
