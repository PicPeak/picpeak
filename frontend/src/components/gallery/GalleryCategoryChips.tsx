import React from 'react';
import { Grid } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { Button } from '../common';
import { inCategory } from './photoCategories';

interface PhotoCategory {
  id: number | string;
  name: string;
  slug: string;
  is_global?: boolean;
}

interface GalleryCategoryChipsProps {
  categories: PhotoCategory[];
  // Scoped, so a chip can't advertise a count the grid won't produce.
  photos: Array<{ category_id?: number | string | null; category_ids?: number[] }>;
  selectedCategoryId: number | string | null;
  /**
   * Several picked categories (issue 2742). When set, a chip shows as picked
   * when it is among them, and "All" when none is; the caller toggles.
   */
  selectedCategoryIds?: Array<number | string>;
  onCategoryChange: (categoryId: number | string | null) => void;
  /** "All media" instead of "All photos" once videos are in the gallery. */
  hasVideos?: boolean;
  className?: string;
}

/**
 * The category chips under the gallery toolbar. They stay on the page rather
 * than in the filter panel: a category is how a guest finds "the ceremony",
 * and a filter panel hides it behind a button. They wrap onto more lines
 * instead of scrolling sideways: the scroll row's `lg:pb-0` left no room for
 * the scrollbar on desktop, so it covered the chip labels, and chips past the
 * edge were easy to miss.
 */
export const GalleryCategoryChips: React.FC<GalleryCategoryChipsProps> = ({
  categories,
  photos,
  selectedCategoryId,
  selectedCategoryIds,
  onCategoryChange,
  hasVideos = false,
  className = '',
}) => {
  const { t } = useTranslation();
  if (categories.length === 0) return null;
  const isPicked = (id: number | string) => (selectedCategoryIds
    ? selectedCategoryIds.some((picked) => String(picked) === String(id))
    : selectedCategoryId === id);
  const nonePicked = selectedCategoryIds ? selectedCategoryIds.length === 0 : selectedCategoryId === null;
  return (
    <div className={`w-full ${className}`} data-tour="categories">
      <div className="flex flex-wrap items-center gap-2">
        <Button
          variant={nonePicked ? 'primary' : 'outline'}
          size="sm"
          onClick={() => onCategoryChange(null)}
          leftIcon={<Grid className="w-3 h-3 md:w-4 md:h-4" />}
          className="text-xs md:text-sm whitespace-nowrap"
        >
          {hasVideos ? t('gallery.allMedia', 'All media') : t('gallery.allPhotos')} ({photos.length})
        </Button>
        {categories.map((category) => {
          const categoryPhotoCount = photos.filter((p) => inCategory(p, category.id)).length;
          if (categoryPhotoCount === 0) return null;
          return (
            <Button
              key={category.id}
              variant={isPicked(category.id) ? 'primary' : 'outline'}
              size="sm"
              onClick={() => onCategoryChange(category.id)}
              aria-pressed={selectedCategoryIds ? isPicked(category.id) : undefined}
              // Names have no length limit: a long one wraps inside its own
              // chip instead of running past the edge of a phone screen, and
              // the chip grows past btn-sm's fixed h-9 to hold the lines.
              className="text-xs md:text-sm max-w-full h-auto min-h-9 py-1 whitespace-normal break-words text-left"
            >
              {category.name} ({categoryPhotoCount})
            </Button>
          );
        })}
      </div>
    </div>
  );
};
