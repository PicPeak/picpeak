import React, { useId, useState } from 'react';
import { Download, FileText, FileSpreadsheet, Archive, FileJson, ChevronDown, Loader2 } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { useMutation } from '@tanstack/react-query';
import { toast } from 'react-toastify';
import { photosService, ExportOptions, FeedbackFilters } from '../../services/photos.service';
import { ExportPreviewModal } from './ExportPreviewModal';
import { useMutationWithToast, useModal } from '../../hooks';
import { useEscapeClose } from '../common/useEscapeClose';

// TXT + CSV render through the preview modal (with copy-to-clipboard and a
// fallback download button). XMP is a ZIP archive — no textarea preview makes
// sense. JSON stays a direct download because operators consuming it want a
// file for tooling. See #631.
const PREVIEW_FORMATS: ReadonlyArray<'txt' | 'csv'> = ['txt', 'csv'];

interface PhotoExportMenuProps {
  eventId: number;
  selectedPhotoIds: number[];
  filters?: FeedbackFilters;
  disabled?: boolean;
}

const EXPORT_FORMATS = [
  {
    value: 'txt',
    label: 'Filename List (TXT)',
    description: 'Simple text list for Lightroom search',
    icon: FileText
  },
  {
    value: 'csv',
    label: 'Filename List (CSV)',
    description: 'Spreadsheet with metadata',
    icon: FileSpreadsheet
  },
  {
    value: 'xmp',
    label: 'XMP Sidecar Files (ZIP)',
    description: 'Import ratings into Lightroom/Bridge',
    icon: Archive
  },
  {
    value: 'json',
    label: 'Metadata (JSON)',
    description: 'Structured data for automation',
    icon: FileJson
  },
];

export const PhotoExportMenu: React.FC<PhotoExportMenuProps> = ({
  eventId,
  selectedPhotoIds,
  filters,
  disabled = false
}) => {
  const { t } = useTranslation();
  const hintId = useId();
  const menuModal = useModal();
  useEscapeClose(menuModal.isOpen, menuModal.close);
  const [preview, setPreview] = useState<{
    format: 'txt' | 'csv';
    content: string;
    filename: string;
  } | null>(null);

  const exportMutation = useMutationWithToast({
    mutationFn: (options: ExportOptions) => photosService.exportPhotos(eventId, options),
    successMessage: t('export.success', 'Export downloaded successfully'),
    onSuccess: () => {
      menuModal.close();
    },
    errorMessage: (error: Error) => t('export.error', 'Export failed: ') + error.message
  });

  const previewMutation = useMutation({
    mutationFn: ({ options, format }: { options: ExportOptions; format: 'txt' | 'csv' }) =>
      photosService.exportPhotosAsText(eventId, options).then((result) => ({
        ...result,
        format,
      })),
    onSuccess: (result) => {
      setPreview(result);
      menuModal.close();
    },
    onError: (error: Error) => {
      toast.error(t('export.error', 'Export failed: ') + error.message);
    },
  });

  // Whose verdict the XMP sidecars carry (#1044 follow-up). Defaults to the
  // client's selections, so existing exports are unchanged.
  const [markSource, setMarkSource] = useState<'client' | 'mine'>('client');

  const handleExport = (format: 'txt' | 'csv' | 'xmp' | 'json') => {
    const options: ExportOptions = {
      format,
      options: {
        filename_format: 'original',
        // TXT is labelled "for Lightroom search" — Lightroom's filename
        // search field takes one comma-separated line, and the gallery
        // JPEGs may correspond to RAW files in the catalog so the search
        // has to match on the stem only (issue #623).
        ...(format === 'txt' ? { separator: 'comma' as const, include_extension: false } : {}),
        include_rating: true,
        include_label: true,
        include_description: true,
        include_keywords: true,
        mark_source: markSource
      }
    };

    // Use selected photos if any, otherwise use filters
    if (selectedPhotoIds.length > 0) {
      options.photo_ids = selectedPhotoIds;
    } else if (filters) {
      // Convert camelCase filter keys to snake_case for backend
      options.filter = {
        min_rating: filters.minRating,
        max_rating: filters.maxRating,
        has_likes: filters.hasLikes,
        min_likes: filters.minLikes,
        has_favorites: filters.hasFavorites,
        min_favorites: filters.minFavorites,
        has_comments: filters.hasComments,
        // One favourite list (issue 2303), from the guest detail's link.
        favorite_list: filters.favoriteList,
        favorite_guest: filters.favoriteGuest,
        // #1044 — lets "export only the greens" round-trip to Lightroom.
        color_labels: filters.colorLabels?.length ? filters.colorLabels : undefined,
        my_color_labels: filters.myColorLabels?.length ? filters.myColorLabels : undefined,
        decisions: filters.decisions?.length ? filters.decisions : undefined,
        category_id: filters.categoryId,
        logic: filters.logic,
        sort: filters.sort,
        order: filters.order,
      };
    }

    if ((PREVIEW_FORMATS as readonly string[]).includes(format)) {
      previewMutation.mutate({ options, format: format as 'txt' | 'csv' });
    } else {
      exportMutation.mutate(options);
    }
  };

  const hasSelection = selectedPhotoIds.length > 0;
  const hasFilters = filters && (
    filters.minRating !== null ||
    filters.hasLikes ||
    filters.hasFavorites ||
    filters.hasComments ||
    (filters.colorLabels?.length || 0) > 0 ||
    (filters.myColorLabels?.length || 0) > 0 ||
    (filters.decisions?.length || 0) > 0 ||
    // A favourite list opened from the guest detail (issue 2303).
    filters.favoriteList != null || filters.favoriteGuest != null
  );

  const isDisabled = disabled || (!hasSelection && !hasFilters);
  const isWorking = exportMutation.isPending || previewMutation.isPending;

  return (
    <div className="relative">
      <button
        type="button"
        onClick={menuModal.toggle}
        disabled={isDisabled || isWorking}
        aria-describedby={!hasSelection && !hasFilters ? hintId : undefined}
        title={!hasSelection && !hasFilters ? t('export.hint', 'Select photos or apply filters to export') : undefined}
        // The toolbar's small buttons, so the row it sits in has one height.
        className={`btn btn-sm gap-2 border ${isDisabled
          ? 'bg-subtle text-faint border-line cursor-not-allowed'
          : 'bg-panel text-body border-line-strong hover:bg-hover'}`}
      >
        {isWorking ? (
          <Loader2 className="w-4 h-4 animate-spin" />
        ) : (
          <Download className="w-4 h-4" />
        )}
        {t('export.button', 'Export')}
        {hasSelection && (
          <span className="bg-accent-dark/15 text-accent-dark text-xs px-2 py-0.5 rounded-full">
            {selectedPhotoIds.length}
          </span>
        )}
        <ChevronDown className={`w-4 h-4 transition-transform ${menuModal.isOpen ? 'rotate-180' : ''}`} />
      </button>

      {menuModal.isOpen && !isDisabled && (
        <>
          {/* Backdrop */}
          <div
            className="fixed inset-0 z-10"
            onClick={menuModal.close}
          />

          {/* Dropdown Menu */}
          <div className="absolute right-0 mt-2 w-72 bg-panel rounded-lg shadow-lg border border-line z-20">
            <div className="p-2">
              <p className="px-3 py-2 text-xs font-medium text-muted uppercase tracking-wider">
                {hasSelection
                  ? t('export.exportSelected', 'Export {{count}} selected', { count: selectedPhotoIds.length })
                  : t('export.exportFiltered', 'Export filtered photos')
                }
              </p>

              {/* Whose stars/colours the XMP sidecars carry (#1044
                  follow-up). Only affects XMP — the CSV and JSON exports
                  carry both columns regardless. */}
              <label className="flex items-center justify-between gap-2 px-3 py-2 text-xs text-soft">
                <span>{t('export.markSource', 'XMP stars & colour from')}</span>
                <select
                  value={markSource}
                  onChange={(e) => setMarkSource(e.target.value === 'mine' ? 'mine' : 'client')}
                  className="px-2 py-1 rounded border border-line-strong bg-shell text-heading"
                  onClick={(e) => e.stopPropagation()}
                >
                  <option value="client">{t('export.markSourceClient', 'Client selections')}</option>
                  <option value="mine">{t('export.markSourceMine', 'Your marks')}</option>
                </select>
              </label>

              {EXPORT_FORMATS.map((format) => {
                const Icon = format.icon;
                return (
                  <button
                    key={format.value}
                    onClick={() => handleExport(format.value as 'txt' | 'csv' | 'xmp' | 'json')}
                    disabled={isWorking}
                    className="w-full flex items-start gap-3 px-3 py-2 rounded-md hover:bg-hover text-left transition-colors"
                  >
                    <Icon className="w-5 h-5 text-muted mt-0.5" />
                    <div>
                      <div className="text-sm font-medium text-heading">
                        {format.label}
                      </div>
                      <div className="text-xs text-muted">
                        {format.description}
                      </div>
                    </div>
                  </button>
                );
              })}
            </div>
          </div>
        </>
      )}

      {/* Said by the button (its description and tooltip), not as a line under it that would make the toolbar uneven. */}
      {!hasSelection && !hasFilters && (
        <span id={hintId} className="sr-only">
          {t('export.hint', 'Select photos or apply filters to export')}
        </span>
      )}

      {preview && (
        <ExportPreviewModal
          format={preview.format}
          content={preview.content}
          filename={preview.filename}
          onClose={() => setPreview(null)}
        />
      )}
    </div>
  );
};

export default PhotoExportMenu;
