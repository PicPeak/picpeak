/**
 * Several categories per photo in the gallery (issue 2742): a photo counts in
 * every category it carries, and several picked filters combine with AND.
 */
import React from 'react';
import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, renderHook, screen } from '@testing-library/react';

import { inAllCategories, inCategory, photoCategoryIds } from '../photoCategories';
import { useGalleryFiltering } from '../hooks/useGalleryFiltering';
import { GalleryCategoryChips } from '../GalleryCategoryChips';
import type { Photo } from '../../../types';

vi.mock('react-i18next', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react-i18next')>()),
  useTranslation: () => ({
    t: (key: string, fallback?: unknown) => (typeof fallback === 'string' ? fallback : key),
    i18n: { language: 'en' },
  }),
}));

const photo = (id: number, category_id: number | null, category_ids?: number[]) => ({
  id, filename: `p${id}.jpg`, url: `/p/${id}`, thumbnail_url: `/t/${id}`, type: 'individual', size: 1,
  uploaded_at: `2026-01-0${id}T00:00:00Z`, category_id, category_ids,
}) as unknown as Photo;

// 1: Party + Group, 2: Party, 3: Group, 4: none, 5: an older payload (no category_ids)
const photos = [photo(1, 10, [10, 20]), photo(2, 10, [10]), photo(3, 20, [20]), photo(4, null, []), photo(5, 20)];
const categories = [
  { id: 10, name: 'Party', slug: 'party' },
  { id: 20, name: 'Group photos', slug: 'group' },
];

describe('photoCategories', () => {
  it('reads category_ids, and the primary of an older payload', () => {
    expect(photoCategoryIds(photos[0])).toEqual([10, 20]);
    expect(photoCategoryIds(photos[4])).toEqual([20]);
    expect(photoCategoryIds(photos[3])).toEqual([]);
    expect(inCategory(photos[0], 20)).toBe(true);
    expect(inAllCategories(photos[0], [10, 20])).toBe(true);
    expect(inAllCategories(photos[1], [10, 20])).toBe(false);
  });
});

describe('useGalleryFiltering with several picked categories', () => {
  const run = (extra: Record<string, unknown>) => renderHook(() => useGalleryFiltering({
    sourcePhotos: photos, categories: categories as never, folderId: null, selectedCategoryId: null,
    searchTerm: '', sortBy: 'date', sortDesc: false, watermarkEnabled: false, slug: 'x',
    activeFilters: new Set(), activeColorFilters: new Set(), mediaFilter: 'all', isGuestIdentityMode: false,
    myFeedbackPhotoIds: new Set(), selectedPersonIds: [], peopleMatchAny: false,
    ...extra,
  } as never)).result.current.map((p: Photo) => p.id).sort();

  it('keeps the photos in every picked category (AND)', () => {
    expect(run({ selectedCategoryIds: [10, 20] })).toEqual([1]);
  });

  it('matches an extra category with one pick', () => {
    expect(run({ selectedCategoryIds: [20] })).toEqual([1, 3, 5]);
    expect(run({ selectedCategoryId: 20 })).toEqual([1, 3, 5]);
  });
});

describe('GalleryCategoryChips with several picks', () => {
  it('counts a photo in each of its categories and marks the picked chips', () => {
    const onCategoryChange = vi.fn();
    render(<GalleryCategoryChips categories={categories} photos={photos} selectedCategoryId={10}
      selectedCategoryIds={[10, 20]} onCategoryChange={onCategoryChange} />);
    const party = screen.getByRole('button', { name: 'Party (2)' });
    const group = screen.getByRole('button', { name: 'Group photos (3)' });
    expect(party).toHaveAttribute('aria-pressed', 'true');
    expect(group).toHaveAttribute('aria-pressed', 'true');
    fireEvent.click(group);
    expect(onCategoryChange).toHaveBeenCalledWith(20);
  });
});

describe('gallery search by category name (issue 2742)', () => {
  it('finds a photo by the name of one of its other categories', () => {
    const run = (term: string) => renderHook(() => useGalleryFiltering({
      sourcePhotos: photos, categories: categories as never, folderId: null, selectedCategoryId: null,
      searchTerm: term, searchCategoryNames: true, sortBy: 'date', sortDesc: false, watermarkEnabled: false, slug: 'x',
      activeFilters: new Set(), activeColorFilters: new Set(), mediaFilter: 'all', isGuestIdentityMode: false,
      myFeedbackPhotoIds: new Set(), selectedPersonIds: [], peopleMatchAny: false,
    } as never)).result.current.map((p: Photo) => p.id).sort();
    // Photo 1's primary is Party; Group photos is one of its others.
    expect(run('group')).toEqual([1, 3, 5]);
  });
});
