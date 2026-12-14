import type { Photo } from '../../types';

type CategoryId = number | string;

/**
 * Every filter category a photo is in, primary first (issue 2742). An older
 * payload without `category_ids` has the primary one only.
 */
export function photoCategoryIds(photo: Pick<Photo, 'category_id' | 'category_ids'>): CategoryId[] {
  if (Array.isArray(photo.category_ids) && photo.category_ids.length > 0) return photo.category_ids;
  return photo.category_id != null && photo.category_id !== '' ? [photo.category_id] : [];
}

/** Whether the photo is in `categoryId`, as its primary category or another. */
export function inCategory(photo: Pick<Photo, 'category_id' | 'category_ids'>, categoryId: CategoryId): boolean {
  return photoCategoryIds(photo).some((id) => String(id) === String(categoryId));
}

/** Whether the photo is in every one of `categoryIds` (several picked filters combine with AND). */
export function inAllCategories(photo: Pick<Photo, 'category_id' | 'category_ids'>, categoryIds: CategoryId[]): boolean {
  return categoryIds.every((id) => inCategory(photo, id));
}
