import { renderHook } from '@testing-library/react';
import { describe, expect, it } from 'vitest';

import { useGalleryFiltering, type GalleryFilterOptions } from '../useGalleryFiltering';
import type { Photo } from '../../../../types';

// The photographer's order: arranged photos by sort_order, then the ones not
// arranged yet oldest upload first, the same rule as the server's ?sort=custom.
function makePhoto(id: number, sortOrder: number | null, uploadedAt: string, extra: Partial<Photo> = {}): Photo {
  return {
    id,
    filename: `${id}.jpg`,
    url: `/api/gallery/x/photo/${id}`,
    thumbnail_url: `/api/gallery/x/thumbnail/${id}`,
    type: 'individual',
    size: 1,
    uploaded_at: uploadedAt,
    sort_order: sortOrder,
    ...extra,
  } as Photo;
}

// Upload order deliberately differs from the photographer's order.
const photos: Photo[] = [
  makePhoto(1, 3, '2026-01-01T09:00:00Z', { category_id: 10 }),
  makePhoto(2, null, '2026-03-01T00:00:00Z', { category_id: 10 }),
  makePhoto(3, 1, '2026-01-01T12:00:00Z', { category_id: 10 }),
  makePhoto(4, null, '2026-02-01T00:00:00Z', { category_id: 11 }),
  makePhoto(5, 2, '2026-01-01T08:00:00Z', { category_id: 11 }),
];

const base: GalleryFilterOptions = {
  sourcePhotos: photos,
  folderId: null,
  selectedCategoryId: null,
  searchTerm: '',
  sortBy: 'custom',
  sortDesc: false,
  watermarkEnabled: false,
  slug: 'x',
  activeFilters: [],
  activeColorFilters: [],
  mediaFilter: 'all',
  isGuestIdentityMode: false,
  myFeedbackPhotoIds: { liked: new Set(), favorited: new Set(), rated: new Set(), commented: new Set() },
  selectedPersonIds: [],
  peopleMatchAny: false,
};

const order = (options: Partial<GalleryFilterOptions>) =>
  renderHook(() => useGalleryFiltering({ ...base, ...options })).result.current.map((p) => p.id);

describe("useGalleryFiltering photographer's order", () => {
  it('puts arranged photos in sort_order, then unarranged ones oldest upload first', () => {
    expect(order({})).toEqual([3, 5, 1, 4, 2]);
  });

  it('ignores the direction', () => {
    expect(order({ sortDesc: true })).toEqual([3, 5, 1, 4, 2]);
  });

  it('keeps the order inside one category', () => {
    expect(order({ selectedCategoryId: 10 })).toEqual([3, 1, 2]);
  });

  it('keeps videos first ahead of it', () => {
    const withVideo = [...photos, makePhoto(6, 9, '2026-01-01T00:00:00Z', { media_type: 'video', mime_type: 'video/mp4' })];
    expect(order({ sourcePhotos: withVideo, videosFirst: true })).toEqual([6, 3, 5, 1, 4, 2]);
  });

  it('leaves the other sorts alone', () => {
    expect(order({ sortBy: 'date', sortDesc: true })).toEqual([2, 4, 3, 1, 5]);
  });
});
