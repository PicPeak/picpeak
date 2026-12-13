import React, { useState } from 'react';
import { FolderOpen } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { Button, Modal } from '../common';

interface CategoryOption {
  id: number;
  name: string;
  // Folders (#1160) have their own slot since issue 1786 (photos.folder_id)
  // and their own "Move to folder" action; they are not offered here.
  is_folder?: boolean;
}

/**
 * What the chosen category does to the selected photos (issue 2742): `set`
 * replaces their categories with it (or clears them), `add` and `remove`
 * keep their others. Add and remove only with several categories per photo.
 */
export type BulkCategoryMode = 'set' | 'add' | 'remove';

interface BulkCategoryModalProps {
  isOpen: boolean;
  onClose: () => void;
  onConfirm: (categoryId: number | null, mode: BulkCategoryMode) => Promise<void>;
  /** Offer add / remove beside set (several categories per photo). */
  allowAddRemove?: boolean;
  photoCount: number;
  categories: CategoryOption[];
  isLoading: boolean;
}

export const BulkCategoryModal: React.FC<BulkCategoryModalProps> = ({
  isOpen,
  onClose,
  onConfirm,
  photoCount,
  categories,
  isLoading,
  allowAddRemove = false,
}) => {
  const { t } = useTranslation();
  const [selectedCategoryId, setSelectedCategoryId] = useState<number | null>(null);
  const [mode, setMode] = useState<BulkCategoryMode>('set');
  // Adding or removing "no category" means nothing.
  const needsCategory = mode !== 'set';
  const filterCategories = categories.filter((category) => !category.is_folder);

  if (!isOpen) return null;

  const handleConfirm = async () => {
    await onConfirm(selectedCategoryId, mode);
  };

  const handleClose = () => {
    setSelectedCategoryId(null);
    setMode('set');
    onClose();
  };

  const modes: Array<{ value: BulkCategoryMode; label: string }> = [
    { value: 'set', label: t('photos.categoryMode.set', 'Replace their categories') },
    { value: 'add', label: t('photos.categoryMode.add', 'Add a category') },
    { value: 'remove', label: t('photos.categoryMode.remove', 'Remove a category') },
  ];

  return (
    <Modal
      open
      onClose={() => { if (!isLoading) handleClose(); }}
      closeOnBackdrop={false}
      title={allowAddRemove
        ? t('photos.categoryMode.title', 'Categories of {{count}} photos', { count: photoCount })
        : t('photos.moveToCategory', 'Move to Category', { count: photoCount })}
      size="sm"
      footer={
        <>
          <Button
            variant="outline"
            onClick={handleClose}
            disabled={isLoading}
          >
            {t('common.cancel', 'Cancel')}
          </Button>
          <Button
            variant="primary"
            onClick={handleConfirm}
            isLoading={isLoading}
            disabled={needsCategory && selectedCategoryId === null}
            leftIcon={<FolderOpen className="w-4 h-4" />}
          >
            {mode === 'add'
              ? t('photos.categoryMode.addConfirm', 'Add category')
              : mode === 'remove'
                ? t('photos.categoryMode.removeConfirm', 'Remove category')
                : t('photos.movePhotos', 'Move Photos')}
          </Button>
        </>
      }
    >
      {allowAddRemove && (
        <fieldset className="mb-4">
          <legend className="block text-sm font-medium text-body mb-2">
            {t('photos.categoryMode.legend', 'What to do')}
          </legend>
          <div className="space-y-1">
            {modes.map((option) => (
              <label key={option.value} className="flex items-center gap-2 text-sm text-body cursor-pointer">
                <input
                  type="radio"
                  name="bulk-category-mode"
                  value={option.value}
                  checked={mode === option.value}
                  onChange={() => {
                    setMode(option.value);
                    if (option.value !== 'set' && selectedCategoryId === null && filterCategories[0]) {
                      setSelectedCategoryId(filterCategories[0].id);
                    }
                  }}
                  disabled={isLoading}
                  className="accent-accent"
                />
                {option.label}
              </label>
            ))}
          </div>
        </fieldset>
      )}
      <label htmlFor="category-select" className="block text-sm font-medium text-body mb-2">
        {t('photos.selectCategory', 'Select category')}
      </label>
      <select
        id="category-select"
        value={selectedCategoryId ?? ''}
        onChange={(e) => setSelectedCategoryId(e.target.value === '' ? null : Number(e.target.value))}
        className="w-full px-3 py-2 border border-line-strong rounded-lg bg-panel text-heading focus:ring-2 focus:ring-accent focus:border-accent-dark"
        disabled={isLoading}
      >
        {!needsCategory && <option value="">{t('photos.uncategorized', 'Uncategorized')}</option>}
        {filterCategories.map((category) => (
          <option key={category.id} value={category.id}>
            {category.name}
          </option>
        ))}
      </select>
    </Modal>
  );
};

BulkCategoryModal.displayName = 'BulkCategoryModal';
