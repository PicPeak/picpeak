/**
 * The Photos tab's filters as one box that folds away (issue 2619, round 5b):
 * the search, sort and filter bar and the feedback filters, under a header
 * with a chevron. Folded, the header names every filter in force as a chip,
 * so a filtered view is never hidden; the choice is kept in this browser.
 */
import React, { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ChevronDown, ChevronRight, SlidersHorizontal } from 'lucide-react';
import type { FeedbackFilters, PhotoFilters as PhotoFilterParams } from '../../../services/photos.service';
import { useEditFilterLabels } from '../../../features/photo-editor/PhotoThumb';

const COLLAPSED_KEY = 'picpeak.admin.photoFilters.collapsed';

function readCollapsed(): boolean {
  try { return localStorage.getItem(COLLAPSED_KEY) === '1'; } catch { return false; }
}

interface PhotoFilterAreaProps {
  photoFilters: PhotoFilterParams;
  feedbackFilters: FeedbackFilters;
  categories: Array<{ id: number | string; name: string }>;
  children: React.ReactNode;
}

/** What is filtered, one short label each (sorting is not a filter). */
export function useActiveFilterLabels(photoFilters: PhotoFilterParams, feedbackFilters: FeedbackFilters, categories: Array<{ id: number | string; name: string }>): string[] {
  const { t } = useTranslation();
  const editLabels = useEditFilterLabels();
  const labels: string[] = [];
  if (photoFilters.search?.trim()) labels.push(t('admin.photos.filterArea.search', { term: photoFilters.search.trim(), defaultValue: '“{{term}}”' }));
  if (photoFilters.category_id !== undefined && photoFilters.category_id !== '') {
    const category = categories.find((c) => String(c.id) === String(photoFilters.category_id));
    labels.push(category ? category.name : t('admin.photos.filterArea.category', 'Category'));
  }
  if (photoFilters.visibility && (photoFilters.visibility as string) !== 'all') {
    labels.push(photoFilters.visibility === 'hidden' ? t('admin.photos.visibility.hidden', 'Hidden Photos') : t('admin.photos.visibility.visible', 'Visible Photos'));
  }
  if (photoFilters.media_type) labels.push(photoFilters.media_type === 'video' ? t('admin.photos.filterArea.videos', 'Videos') : t('admin.photos.filterArea.photos', 'Photos'));
  if (photoFilters.selection) labels.push(photoFilters.selection === 'in' ? t('admin.photos.selection.in', 'In the selection') : t('admin.photos.selection.out', 'Only in the full view'));
  if (photoFilters.credit) labels.push(t('admin.photos.filterArea.credit', 'Credit'));
  if (photoFilters.edit) labels.push(editLabels[photoFilters.edit]);
  if (feedbackFilters.minRating) labels.push(t('admin.photos.filterArea.rating', { count: feedbackFilters.minRating, defaultValue: '★ {{count}}+' }));
  if (feedbackFilters.hasLikes) labels.push(t('admin.photos.filterArea.likes', 'Liked'));
  if (feedbackFilters.hasFavorites) labels.push(t('admin.photos.filterArea.favorites', 'Favourites'));
  if (feedbackFilters.hasComments) labels.push(t('admin.photos.filterArea.comments', 'Comments'));
  const colours = (feedbackFilters.colorLabels?.length || 0) + (feedbackFilters.myColorLabels?.length || 0);
  if (colours) labels.push(t('admin.photos.filterArea.colours', { count: colours, defaultValue: 'Colour labels ({{count}})' }));
  if (feedbackFilters.decisions?.length) labels.push(t('admin.photos.filterArea.decisions', { count: feedbackFilters.decisions.length, defaultValue: 'Decisions ({{count}})' }));
  return labels;
}

export const PhotoFilterArea: React.FC<PhotoFilterAreaProps> = ({ photoFilters, feedbackFilters, categories, children }) => {
  const { t } = useTranslation();
  const [collapsed, setCollapsed] = useState(readCollapsed);
  const active = useActiveFilterLabels(photoFilters, feedbackFilters, categories);
  const toggle = () => {
    const next = !collapsed;
    setCollapsed(next);
    try { localStorage.setItem(COLLAPSED_KEY, next ? '1' : '0'); } catch { /* kept for this page only */ }
  };
  const Chevron = collapsed ? ChevronRight : ChevronDown;
  return (
    <section className="mb-4" aria-label={t('admin.photos.filterArea.label', 'Filters')}>
      <div className="mb-2 flex flex-wrap items-center gap-2">
        <button
          type="button"
          aria-expanded={!collapsed}
          aria-controls="photo-filter-area"
          onClick={toggle}
          className="inline-flex items-center gap-1.5 rounded-md px-1 py-1 text-sm font-medium text-heading hover:bg-hover focus-visible:outline focus-visible:outline-2 focus-visible:outline-[var(--ui-accent-strong)]"
        >
          <Chevron className="h-4 w-4" aria-hidden="true" />
          <SlidersHorizontal className="h-4 w-4 text-muted" aria-hidden="true" />
          {t('admin.photos.filterArea.label', 'Filters')}
          {active.length > 0 && (
            <span className="rounded-full bg-accent-soft px-2 py-0.5 text-xs text-heading">
              {t('admin.photos.filterArea.active', { count: active.length, defaultValue: '{{count}} active' })}
            </span>
          )}
        </button>
        {/* Folded, what is in force stays in view. */}
        {collapsed && active.length > 0 && (
          <ul className="flex flex-wrap gap-1" aria-label={t('admin.photos.filterArea.inForce', 'Filters in force')}>
            {active.map((label) => (
              <li key={label} className="max-w-[16rem] truncate rounded-full border border-line bg-panel px-2 py-0.5 text-xs text-body" title={label}>{label}</li>
            ))}
          </ul>
        )}
      </div>
      <div id="photo-filter-area" hidden={collapsed}>
        {children}
      </div>
    </section>
  );
};
