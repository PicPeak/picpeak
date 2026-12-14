/**
 * The "Liked" feedback filter in simple mode (issue 2784). With feedback
 * hidden from guests the server sends like_count 0 but still the viewer's own
 * is_liked: the filter has to keep those photos, as "Remove my N likes" does.
 */
import { renderHook } from '@testing-library/react';
import { describe, expect, it } from 'vitest';

import { useGalleryFiltering, type GalleryFilterOptions } from '../useGalleryFiltering';
import type { Photo } from '../../../../types';

function makePhoto(id: number, likeCount: number, isLiked: boolean): Photo {
  return {
    id,
    filename: `IMG_${id}.jpg`,
    url: `/api/gallery/x/photo/${id}`,
    thumbnail_url: `/api/gallery/x/thumbnail/${id}`,
    type: 'individual',
    size: 1,
    uploaded_at: `2026-01-0${id}T00:00:00Z`,
    like_count: likeCount,
    is_liked: isLiked,
  } as Photo;
}

const options = (photos: Photo[]): GalleryFilterOptions => ({
  sourcePhotos: photos,
  folderId: null,
  selectedCategoryId: null,
  searchTerm: '',
  sortBy: 'name',
  sortDesc: false,
  watermarkEnabled: false,
  slug: 'x',
  activeFilters: ['liked'],
  activeColorFilters: [],
  mediaFilter: 'all',
  // Simple mode: no per-guest feedback list.
  isGuestIdentityMode: false,
  myFeedbackPhotoIds: { liked: new Set(), favorited: new Set(), rated: new Set(), commented: new Set() },
  selectedPersonIds: [],
  peopleMatchAny: false,
});

const ids = (photos: Photo[]) => renderHook(() => useGalleryFiltering(options(photos))).result.current.map((p) => p.id);

describe('useGalleryFiltering liked filter in simple mode (issue 2784)', () => {
  it('keeps the viewer\'s own likes when like counts are hidden', () => {
    // like_count 0 everywhere, as the server sends it with feedback hidden.
    expect(ids([makePhoto(1, 0, true), makePhoto(2, 0, false), makePhoto(3, 0, true)])).toEqual([1, 3]);
  });

  it('still keeps photos anyone liked when the counts are shown', () => {
    expect(ids([makePhoto(1, 2, false), makePhoto(2, 0, false), makePhoto(3, 1, true)])).toEqual([1, 3]);
  });
});
