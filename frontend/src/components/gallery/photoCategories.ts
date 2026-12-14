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

/**
 * The names of every filter category the photo is in, primary first: the
 * primary's from the photo, the others from the gallery's category list.
 */
export function photoCategoryNames(
  photo: Pick<Photo, 'category_id' | 'category_ids' | 'category_name'>,
  nameById: Map<string, string>,
): string[] {
  const names: string[] = [];
  for (const id of photoCategoryIds(photo)) {
    const name = nameById.get(String(id)) ?? (String(id) === String(photo.category_id) ? photo.category_name : undefined);
    if (name && !names.includes(name)) names.push(name);
  }
  if (names.length === 0 && photo.category_name) names.push(photo.category_name);
  return names;
}

/** Whether the photo is in every one of `categoryIds` (several picked filters combine with AND). */
export function inAllCategories(photo: Pick<Photo, 'category_id' | 'category_ids'>, categoryIds: CategoryId[]): boolean {
  return categoryIds.every((id) => inCategory(photo, id));
}
