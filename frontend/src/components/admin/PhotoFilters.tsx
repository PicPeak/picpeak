import React from 'react';
import { Search, Filter, SortAsc, SortDesc, UserRound, Eye, FolderCheck, PencilLine } from 'lucide-react';
import { Input } from '../common';
import { useTranslation } from 'react-i18next';
import type { PhotoSortKey, PhotoVisibility } from '../../services/photos.service';
import { EDIT_FILTERS, type EditFilter, useEditFilterLabels } from '../../features/photo-editor/PhotoThumb';

interface PhotoFiltersProps {
  categories: Array<{ id: number | string; name: string; slug: string }>;
  selectedCategory: number | string | null | undefined;
  searchTerm: string;
  sortBy: PhotoSortKey;
  sortOrder: 'asc' | 'desc';
  onCategoryChange: (categoryId: number | string | null | undefined) => void;
  onSearchChange: (search: string) => void;
  onSortChange: (sort: PhotoSortKey, order: 'asc' | 'desc') => void;
  mediaType?: 'all' | 'photo' | 'video';
  onMediaTypeChange?: (mediaType: 'all' | 'photo' | 'video') => void;
  showMediaFilter?: boolean;
  visibility?: 'all' | PhotoVisibility;
  onVisibilityChange?: (visibility: 'all' | PhotoVisibility) => void;
  // Curated selection (issue 2356); shown only for a gallery that has one.
  selection?: 'all' | 'in' | 'out';
  onSelectionChange?: (selection: 'all' | 'in' | 'out') => void;
  // The photo editor's views (issue 2619); shown only while it is on.
  editFilter?: EditFilter;
  onEditFilterChange?: (filter: EditFilter) => void;
  // Credit filter (#1561). Rendered only when the event has at least one
  // credited photo. `creditNoneValue` is the backend's "no credit" token.
  credits?: Array<{ name: string; count: number }>;
  creditNoneCount?: number;
  creditNoneValue?: string;
  selectedCredit?: string;
  onCreditChange?: (credit: string | undefined) => void;
}

export const PhotoFilters: React.FC<PhotoFiltersProps> = ({
  categories,
  selectedCategory,
  searchTerm,
  sortBy,
  sortOrder,
  onCategoryChange,
  onSearchChange,
  onSortChange,
  mediaType = 'all',
  onMediaTypeChange,
  showMediaFilter = false,
  visibility = 'all',
  onVisibilityChange,
  selection = 'all',
  onSelectionChange,
  editFilter = 'all',
  onEditFilterChange,
  credits = [],
  creditNoneCount = 0,
  creditNoneValue = '__none__',
  selectedCredit,
  onCreditChange,
}) => {
  const { t } = useTranslation();
  const editFilterLabels = useEditFilterLabels();
  const handleSortToggle = () => {
    onSortChange(sortBy, sortOrder === 'asc' ? 'desc' : 'asc');
  };

  return (
    <div className="bg-panel border border-line rounded-lg p-4 mb-6">
      <div className="flex flex-col lg:flex-row lg:flex-wrap gap-4">
        {/* Search */}
        <div className="flex-1">
          <Input
            type="text"
            placeholder={t('gallery.searchByFilename', 'Search by filename...')}
            value={searchTerm}
            onChange={(e) => onSearchChange(e.target.value)}
            leftIcon={<Search className="w-5 h-5 text-faint" />}
          />
        </div>

        {/* Category Filter */}
        <div className="flex items-center gap-2">
          <Filter className="w-5 h-5 text-faint" />
          <select
            value={selectedCategory === null ? '' : selectedCategory || ''}
            onChange={(e) => {
              const raw = e.target.value;
              if (raw === '') return onCategoryChange(null);
              const numeric = Number(raw);
              onCategoryChange(Number.isNaN(numeric) ? raw : numeric);
            }}
            className="px-3 py-2 border border-line-strong rounded-lg bg-panel text-heading focus:ring-2 focus:ring-accent focus:border-accent-dark"
          >
            <option value="">{t('gallery.allCategories', 'All Categories')}</option>
            {/* The literal the backend understands, not 0 (#1211). It skips
                '0' outright — `category_id !== '0'` — so this filter used to
                apply no condition at all and quietly returned the whole event.
                The onChange below passes non-numeric values through unchanged,
                so the string arrives intact. */}
            <option value="uncategorized">{t('gallery.uncategorized', 'Uncategorized')}</option>
            {categories.map(cat => (
              <option key={cat.id} value={cat.id}>
                {cat.name}
              </option>
            ))}
          </select>
        </div>

        {onVisibilityChange && (
          <div className="flex items-center gap-2">
            <Eye className="w-5 h-5 text-faint" aria-hidden="true" />
            <select
              value={visibility}
              onChange={(e) => onVisibilityChange(e.target.value as 'all' | PhotoVisibility)}
              aria-label={t('admin.photos.visibility.filterLabel', 'Photo visibility')}
              className="px-3 py-2 border border-line-strong rounded-lg bg-panel text-heading focus:ring-2 focus:ring-accent focus:border-accent-dark"
            >
              <option value="all">{t('gallery.allPhotos', 'All Photos')}</option>
              <option value="visible">{t('admin.photos.visibility.visible', 'Visible Photos')}</option>
              <option value="hidden">{t('admin.photos.visibility.hidden', 'Hidden Photos')}</option>
            </select>
          </div>
        )}

        {onSelectionChange && (
          <div className="flex items-center gap-2">
            <FolderCheck className="w-5 h-5 text-faint" aria-hidden="true" />
            <select
              value={selection}
              onChange={(e) => onSelectionChange(e.target.value as 'all' | 'in' | 'out')}
              aria-label={t('admin.photos.selection.filterLabel', 'Selection')}
              className="px-3 py-2 border border-line-strong rounded-lg bg-panel text-heading focus:ring-2 focus:ring-accent focus:border-accent-dark"
            >
              <option value="all">{t('admin.photos.selection.all', 'Selection and full view')}</option>
              <option value="in">{t('admin.photos.selection.in', 'In the selection')}</option>
              <option value="out">{t('admin.photos.selection.out', 'Only in the full view')}</option>
            </select>
          </div>
        )}

        {onEditFilterChange && (
          <div className="flex items-center gap-2">
            <PencilLine className="w-5 h-5 text-faint" aria-hidden="true" />
            <select
              value={editFilter}
              onChange={(e) => onEditFilterChange(e.target.value as EditFilter)}
              aria-label={t('photoEditor.editFilter.filterLabel', 'Edits')}
              className="px-3 py-2 border border-line-strong rounded-lg bg-panel text-heading focus:ring-2 focus:ring-accent focus:border-accent-dark"
            >
              {EDIT_FILTERS.map((option) => <option key={option} value={option}>{editFilterLabels[option]}</option>)}
            </select>
          </div>
        )}

        {/* Kept while a name is selected: clearing the last credited name
            empties the list, and the filter would stay on with no way out. */}
        {onCreditChange && (credits.length > 0 || !!selectedCredit) && (
          <div className="flex items-center gap-2">
            <UserRound className="w-5 h-5 text-faint" aria-hidden="true" />
            <select
              value={selectedCredit ?? ''}
              onChange={(e) => onCreditChange(e.target.value === '' ? undefined : e.target.value)}
              aria-label={t('admin.photos.credit.filterLabel')}
              className="px-3 py-2 border border-line-strong rounded-lg bg-panel text-heading focus:ring-2 focus:ring-accent focus:border-accent-dark max-w-[16rem]"
            >
              <option value="">{t('admin.photos.credit.filterAll')}</option>
              {credits.map((credit) => (
                <option key={credit.name} value={credit.name}>
                  {credit.name} ({credit.count})
                </option>
              ))}
              {selectedCredit && selectedCredit !== creditNoneValue
                && !credits.some((credit) => credit.name === selectedCredit) && (
                <option value={selectedCredit}>{selectedCredit} (0)</option>
              )}
              {(creditNoneCount > 0 || selectedCredit === creditNoneValue) && (
                <option value={creditNoneValue}>
                  {t('admin.photos.credit.filterNone')} ({creditNoneCount})
                </option>
              )}
            </select>
          </div>
        )}

        {showMediaFilter && onMediaTypeChange && (
          <div className="flex items-center gap-2">
            <Filter className="w-5 h-5 text-faint" />
            <select
              value={mediaType}
              onChange={(e) => onMediaTypeChange(e.target.value as 'all' | 'photo' | 'video')}
              className="px-3 py-2 border border-line-strong rounded-lg bg-panel text-heading focus:ring-2 focus:ring-accent focus:border-accent-dark"
            >
              <option value="all">{t('gallery.allMedia', 'All media')}</option>
              <option value="photo">{t('gallery.photosOnly', 'Photos only')}</option>
              <option value="video">{t('gallery.videosOnly', 'Videos only')}</option>
            </select>
          </div>
        )}

        {/* Sort Options */}
        <div className="flex items-center gap-2">
          <select
            value={sortBy}
            aria-label={t('admin.photos.sort.label', 'Sort photos')}
            onChange={(e) => onSortChange(e.target.value as PhotoSortKey, sortOrder)}
            className="min-w-0 px-2 sm:px-3 py-2 border border-line-strong rounded-lg bg-panel text-heading focus:ring-2 focus:ring-accent focus:border-accent-dark"
          >
            <option value="date">{t('gallery.sortByDate', 'Sort by Date')}</option>
            <option value="capture_date">{t('gallery.sortByCaptureDate', 'Sort by Capture Date')}</option>
            <option value="name">{t('gallery.sortByName', 'Sort by Name')}</option>
            <option value="size">{t('gallery.sortBySize', 'Sort by Size')}</option>
            <option value="rating">{t('gallery.sortByRating', 'Sort by Rating')}</option>
            <option value="likes">{t('gallery.sortByLikes', 'Sort by Likes')}</option>
            <option value="favorites">{t('gallery.sortByFavorites', 'Sort by Favorites')}</option>
            <option value="downloads">{t('gallery.sortByDownloads', 'Sort by Downloads')}</option>
            <option value="custom">{t('photoSort.photographersOrder', "Photographer's order")}</option>
          </select>
          
          <button
            onClick={handleSortToggle}
            className="p-2 border border-line-strong rounded-lg hover:bg-hover transition-colors"
            aria-label={sortOrder === 'asc' ? t('gallery.sortDescending', 'Sort descending') : t('gallery.sortAscending', 'Sort ascending')}
          >
            {sortOrder === 'asc' ? (
              <SortAsc className="w-5 h-5 text-soft" />
            ) : (
              <SortDesc className="w-5 h-5 text-soft" />
            )}
          </button>
        </div>
      </div>
    </div>
  );
};
