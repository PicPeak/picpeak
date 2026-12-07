import { useMemo } from 'react';
import type { Photo, PhotoCategory } from '../../../types';
import type { ColorLabel } from '../../../services/feedback.service';
import type { FeedbackFilterType } from '../GalleryFilter';
import { photosInView } from '../folders';
import { inAllCategories, inCategory, photoCategoryNames } from '../photoCategories';
import { guestEditQuery } from '../imageTiers';
import { creditKeyOf } from '../../../utils/photoCredits';
import { photoDisplayFilename, photoMatchesFilenameSearch, photoNameCompare } from '../../../utils/photoFilename';
export type GallerySort = 'date' | 'name' | 'size' | 'rating' | 'capture_date' | 'custom';
export interface GalleryFilterOptions {
  sourcePhotos?: Photo[]; categories?: PhotoCategory[]; folderId: number | string | null;
  // "All photos" (issue 1786): containment off, every photo in one grid.
  viewAll?: boolean;
  selectedCategoryId: number | string | null;
  /** Several picked categories (issue 2742): a photo has to be in all of them. Wins over selectedCategoryId. */
  selectedCategoryIds?: Array<number | string>;
  searchTerm: string; sortBy: GallerySort; sortDesc: boolean;
  watermarkEnabled: boolean; slug: string; activeFilters: FeedbackFilterType[]; activeColorFilters: ColorLabel[];
  mediaFilter: 'all' | 'photo' | 'video'; isGuestIdentityMode: boolean;
  myFeedbackPhotoIds: Record<FeedbackFilterType, Set<number>>; selectedPersonIds: number[]; peopleMatchAny: boolean;
  // "By" filter (#1561): a key from utils/photoCredits, null = everyone.
  selectedCreditKey?: string | null;
  // Minimum own star rating (issue 1733, A3c), 1-5; null = no rating filter.
  minRating?: number | null;
  // Scene tags (issue 1733): a photo passes when it carries ANY of them.
  selectedTagKeys?: string[];
  // Premium and Story: "Liked" means the viewer's own likes (`is_liked`),
  // the same set their heart toggles and their nav count read.
  likedIsOwn?: boolean;
  // "Saved" means the viewer's own favourites in myFeedbackPhotoIds: guest
  // identity mode, and every mode while the gallery has favourite lists
  // (issue 2303), where the set holds the active list.
  favoritedIsOwn?: boolean;
  // Videos first (issue 2263): every video ahead of every photo, `sortBy`
  // within each group.
  videosFirst?: boolean;
  // Selfie search (issue 2355): the photo ids the server matched; null = off.
  selfiePhotoIds?: number[] | null;
  // The search also matches the category name (issue 2543): Gallery Story,
  // whose scenes are its categories and which has no category control.
  searchCategoryNames?: boolean;
}
export const resolveMediaType = (photo: Photo): 'photo' | 'video' =>
  photo.media_type === 'video' || photo.mime_type?.startsWith('video/') || photo.type === 'video' ? 'video' : 'photo';
export function useGalleryFiltering({ sourcePhotos, categories, folderId, viewAll = false, selectedCategoryId, selectedCategoryIds, searchTerm, sortBy, sortDesc, watermarkEnabled, slug, activeFilters, activeColorFilters, mediaFilter, isGuestIdentityMode, myFeedbackPhotoIds, selectedPersonIds, peopleMatchAny, selectedCreditKey = null, minRating = null, selectedTagKeys, likedIsOwn = false, favoritedIsOwn = isGuestIdentityMode, videosFirst = false, selfiePhotoIds = null, searchCategoryNames = false }: GalleryFilterOptions) {
  return useMemo(() => {
    if (!sourcePhotos) return [];

    // Folder containment (#1160) comes FIRST: at root this drops every photo that
    // lives in a folder, inside a folder it keeps only that folder's photos.
    // Everything below narrows within that scope, so a search or a feedback chip
    // never reaches across a folder boundary. "All photos" (issue 1786) turns
    // containment off.
    let photos = photosInView(sourcePhotos, categories, folderId, viewAll);

    if (mediaFilter === 'photo') {
      photos = photos.filter(photo => resolveMediaType(photo) !== 'video');
    } else if (mediaFilter === 'video') {
      photos = photos.filter(photo => resolveMediaType(photo) === 'video');
    }

    // Apply category filter. Since issue 1786 a folder lives in `folder_id`
    // and `category_id` is a filter only, so this narrows inside a folder and
    // in "All photos" as well as at root.
    if (selectedCategoryIds && selectedCategoryIds.length > 0) {
      photos = photos.filter(photo => inAllCategories(photo, selectedCategoryIds));
    } else if (selectedCategoryId) {
      photos = photos.filter(photo => inCategory(photo, selectedCategoryId));
    }

    // Apply search filter. Every category's name counts, the photo's other
    // categories too (issue 2742).
    if (searchTerm) {
      const term = searchTerm.toLowerCase();
      const nameById = new Map((categories || []).filter((c) => !c.is_folder).map((c) => [String(c.id), c.name]));
      photos = photos.filter(photo => photoMatchesFilenameSearch(photo, searchTerm)
        || (searchCategoryNames && photoCategoryNames(photo, nameById).some((name) => name.toLowerCase().includes(term))));
    }
    
    // Apply feedback filters. Multi-select (#889): a photo matching ANY
    // active filter passes (OR-combined); an empty set means no feedback
    // filtering. In guest identity mode each filter has to scope to the
    // *current guest's* interactions (#538 bug 1) — the aggregate counts
    // on each photo row are global across all guests, which gave an empty
    // grid when the guest had liked photos that nobody else had touched.
    // Falls back to the aggregate-count check in simple/non-guest mode
    // where there's no per-person identity to scope by.
    if (activeFilters.length > 0) {
      const matchers: Record<FeedbackFilterType, (photo: Photo) => boolean> = {
        liked: (photo) => likedIsOwn
          ? Boolean(photo.is_liked)
          : isGuestIdentityMode
            ? myFeedbackPhotoIds.liked.has(photo.id)
            // The viewer's own like counts too (issue 2784): with feedback
            // hidden from guests the server sends like_count 0, but still
            // is_liked, and the filter came up empty.
            : (photo.like_count || 0) > 0 || Boolean(photo.is_liked),
        favorited: (photo) => favoritedIsOwn
          ? myFeedbackPhotoIds.favorited.has(photo.id)
          : (photo.favorite_count || 0) > 0,
        rated: (photo) => isGuestIdentityMode
          ? myFeedbackPhotoIds.rated.has(photo.id)
          : (photo.average_rating || 0) > 0 || (photo.total_ratings || 0) > 0,
        commented: (photo) => isGuestIdentityMode
          ? myFeedbackPhotoIds.commented.has(photo.id)
          : (photo.comment_count || 0) > 0,
      };
      photos = photos.filter(photo => activeFilters.some(filter => matchers[filter](photo)));
    }

    // Apply people filter (#1074). Composes with every filter above rather
    // than replacing them, so "photos of Anna that I liked" works.
    //
    // Two people selected means AND by default ("photos with both Anna and
    // Ben") — that is what someone picking a second face is almost always
    // asking for. `peopleMatchAny` flips it to OR for the couple-shots case.
    if (selectedPersonIds.length > 0) {
      photos = photos.filter(photo => {
        const ids = photo.person_ids || [];
        return peopleMatchAny
          ? selectedPersonIds.some(id => ids.includes(id))
          : selectedPersonIds.every(id => ids.includes(id));
      });
    }

    // Selfie search (issue 2355): the photos the guest's selfie matched.
    // Composes with (ANDs with) the people filter and every other filter.
    if (selfiePhotoIds) {
      const matched = new Set(selfiePhotoIds);
      photos = photos.filter(photo => matched.has(photo.id));
    }

    // Apply the scene-tag filter (issue 1733). Several tags are OR-combined
    // ("cake or dancing"): tags describe a scene, and two scenes rarely share
    // a photo, so AND would mostly empty the grid. Composes with (ANDs
    // against) every other filter.
    if (selectedTagKeys && selectedTagKeys.length > 0) {
      photos = photos.filter(photo => (photo.tag_keys || []).some(key => selectedTagKeys.includes(key)));
    }

    // Apply the "By" filter (#1561). Composes with the rest, so "Anna's photos
    // that I liked" works.
    if (selectedCreditKey) {
      photos = photos.filter(photo => creditKeyOf(photo) === selectedCreditKey);
    }

    // Apply colour-label filters (#1044). Guest-scoped by construction:
    // `my_color_label` is the requesting viewer's own label, which is what a
    // proofing client means by "show me my greens". Composes with (ANDs
    // against) every filter above, like the people filter.
    if (activeColorFilters.length > 0) {
      photos = photos.filter(photo =>
        !!photo.my_color_label && activeColorFilters.includes(photo.my_color_label as ColorLabel)
      );
    }

    // Apply the minimum own-rating filter (issue 1733, A3c). `my_rating` is
    // the viewer's own stars (null when unrated or ratings are off), so this
    // is guest-scoped like the colour chips and ANDs against everything above:
    // "Saved" + "3+" is "saved photos I rated three stars or more".
    if (minRating) {
      photos = photos.filter(photo => (photo.my_rating || 0) >= minRating);
    }

    // Apply sorting
    // Each comparator defaults to its natural order (desc for dates/size/rating, asc for name).
    // The flip multiplier reverses that when sortDesc differs from the natural order.
    const flip = sortDesc ? 1 : -1;
    photos.sort((a, b) => {
      // Videos first is the primary key, ahead of every sort; the filters
      // above only narrow, so a category or a search keeps it too.
      if (videosFirst) {
        const group = (resolveMediaType(a) === 'video' ? 0 : 1) - (resolveMediaType(b) === 'video' ? 0 : 1);
        if (group !== 0) return group;
      }
      switch (sortBy) {
        case 'custom': {
          // The photographer's order (sort_order); photos not arranged yet
          // follow, oldest upload first. One direction only, as on the server.
          const posA = a.sort_order ?? Number.POSITIVE_INFINITY;
          const posB = b.sort_order ?? Number.POSITIVE_INFINITY;
          if (posA !== posB) return posA < posB ? -1 : 1;
          const upA = new Date(a.uploaded_at).getTime();
          const upB = new Date(b.uploaded_at).getTime();
          if (upA !== upB) return upA - upB;
          return a.id - b.id;
        }
        case 'name':
          // Natural order is ascending (A-Z); flip when sortDesc=true
          return (sortDesc ? -1 : 1) * photoNameCompare(a, b);
        case 'size':
          return flip * (b.size - a.size);
        case 'rating': {
          const ratingA = a.average_rating || 0;
          const ratingB = b.average_rating || 0;
          if (ratingA !== ratingB) {
            return flip * (ratingB - ratingA);
          }
          return flip * ((b.comment_count || 0) - (a.comment_count || 0));
        }
        case 'capture_date': {
          const captureDateA = a.captured_at || a.uploaded_at;
          const captureDateB = b.captured_at || b.uploaded_at;
          // A burst shares one EXIF second: the camera's file name, then id,
          // break the tie by the server's rule (issue 2617), which is
          // captureNameTieBreakSql in backend/src/utils/captureDateSql.js:
          // the camera name kept across a replace (source_filename), else the
          // display name, compared bytewise. `<` compares UTF-16 code
          // units, the same order except between a character outside the
          // Basic Multilingual Plane and one from U+E000 up.
          const nameA = a.source_filename || photoDisplayFilename(a);
          const nameB = b.source_filename || photoDisplayFilename(b);
          return flip * (new Date(captureDateB).getTime() - new Date(captureDateA).getTime()
            || (nameB < nameA ? -1 : nameB > nameA ? 1 : 0)
            || b.id - a.id);
        }
        case 'date':
        default:
          return flip * (new Date(b.uploaded_at).getTime() - new Date(a.uploaded_at).getTime());
      }
    });
    
    // Transform full-size URLs for watermarks if enabled
    // Note: Thumbnails are watermarked server-side at the thumbnail endpoint
    if (watermarkEnabled) {
      photos = photos.map(photo => {
        // The applied edit revision stays on it.
        const edit = guestEditQuery(photo);
        return { ...photo, url: `/api/gallery/${slug}/photo/${photo.id}${edit ? `?${edit}` : ''}` };
      });
    }
    
    return photos;
  }, [sourcePhotos, categories, folderId, viewAll, selectedCategoryId, selectedCategoryIds, searchTerm, sortBy, sortDesc, watermarkEnabled, slug, activeFilters, activeColorFilters, mediaFilter, isGuestIdentityMode, myFeedbackPhotoIds, selectedPersonIds, peopleMatchAny, selectedCreditKey, minRating, selectedTagKeys, likedIsOwn, favoritedIsOwn, videosFirst, selfiePhotoIds, searchCategoryNames]);
}
