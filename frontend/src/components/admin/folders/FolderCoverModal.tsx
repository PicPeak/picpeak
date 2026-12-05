import React from 'react';
import { useQuery } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { Check, Loader2 } from 'lucide-react';
import { AuthenticatedImage, Button, Modal } from '../../common';
import type { GalleryFolder } from '../../../services/folders.service';
import { photosService } from '../../../services/photos.service';
import { subtreeIds } from '../../../utils/folderTree';

interface FolderCoverModalProps {
  isOpen: boolean;
  eventId: number;
  folder: GalleryFolder;
  folders: GalleryFolder[];
  isLoading?: boolean;
  onClose: () => void;
  /** A photo id, or null for the automatic cover (the folder's first photo). */
  onSelect: (photoId: number | null) => void;
}

/**
 * Cover photo of one folder, subfolders included (issue 2728). Offers the
 * photos the guest's folder tile draws from: the folder and everything below
 * it, minus team uploads still under review, which the server refuses.
 */
export const FolderCoverModal: React.FC<FolderCoverModalProps> = ({
  isOpen,
  eventId,
  folder,
  folders,
  isLoading = false,
  onClose,
  onSelect,
}) => {
  const { t } = useTranslation();
  const { data: photos = [], isLoading: photosLoading } = useQuery({
    queryKey: ['admin-event-photos', String(eventId), 'folder-cover'],
    queryFn: () => photosService.getEventPhotos(eventId, {}),
    enabled: isOpen,
  });
  if (!isOpen) return null;

  const inSubtree = subtreeIds(folders, folder.id);
  const candidates = photos.filter(
    (photo) => photo.folder_id != null && inSubtree.has(photo.folder_id) && !photo.moderation_status
  );

  return (
    <Modal
      open
      onClose={() => { if (!isLoading) onClose(); }}
      title={t('photos.folders.coverTitle', 'Cover photo of "{{name}}"', { name: folder.name })}
      description={t('photos.folders.coverHint', 'Shown on the folder\'s tile in the gallery. Without a choice, the folder\'s first photo is used.')}
      size="xl"
      footer={
        <>
          {folder.hero_photo_id != null && (
            <Button variant="outline" onClick={() => onSelect(null)} disabled={isLoading} className="mr-auto">
              {t('photos.folders.coverAutomatic', 'Use the first photo')}
            </Button>
          )}
          <Button variant="outline" onClick={onClose} disabled={isLoading}>
            {t('common.cancel', 'Cancel')}
          </Button>
        </>
      }
    >
      {photosLoading ? (
        <div className="flex justify-center py-8">
          <Loader2 className="w-6 h-6 animate-spin text-muted" aria-hidden="true" />
        </div>
      ) : candidates.length === 0 ? (
        <p className="text-center text-muted py-8">
          {t('photos.folders.coverEmpty', 'This folder and its subfolders hold no photos yet.')}
        </p>
      ) : (
        <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 gap-3">
          {candidates.map((photo) => {
            const isSelected = photo.id === folder.hero_photo_id;
            return (
              <button
                key={photo.id}
                type="button"
                onClick={() => onSelect(photo.id)}
                disabled={isLoading}
                aria-pressed={isSelected}
                aria-label={photo.original_filename || photo.filename}
                className={`relative rounded-lg overflow-hidden border-2 transition-all text-left ${
                  isSelected
                    ? 'border-accent-dark ring-2 ring-accent ring-offset-2'
                    : 'border-transparent hover:border-line-strong'
                }`}
              >
                <div className="aspect-square bg-inset">
                  <AuthenticatedImage
                    src={photo.thumbnail_url || photo.url}
                    alt=""
                    className="w-full h-full object-cover"
                  />
                </div>
                {isSelected && (
                  <span className="absolute top-2 right-2 bg-accent-dark text-white rounded-full p-1">
                    <Check className="w-4 h-4" aria-hidden="true" />
                  </span>
                )}
                <span className="absolute bottom-0 left-0 right-0 bg-gradient-to-t from-black/60 to-transparent p-2 text-white text-xs truncate">
                  {photo.original_filename || photo.filename}
                </span>
              </button>
            );
          })}
        </div>
      )}
    </Modal>
  );
};

FolderCoverModal.displayName = 'FolderCoverModal';
