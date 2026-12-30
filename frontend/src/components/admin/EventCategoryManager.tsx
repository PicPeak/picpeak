import React, { useEffect, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Plus, X, Loader2, Image as ImageIcon, Check, Download, DownloadCloud, ArrowUp, ArrowDown, RotateCcw, Folder, FolderOpen, BookOpen, Languages } from 'lucide-react';
import { categoriesService, type CategoryChapterData, type PhotoCategory } from '../../services/categories.service';
import { photosService } from '../../services/photos.service';
import { folderQueryKey } from '../../services/folders.service';
import { useFeatureEnabled } from '../../contexts/FeatureFlagsContext';
import { Button, Card, AuthenticatedImage, useConfirm } from '../common';
import { useTranslation } from 'react-i18next';
import { useMutationWithToast, useModal } from '../../hooks';
import { useEscapeClose } from '../common/useEscapeClose';
import { isImeComposing } from '../../utils/imeComposition';
import {
  translationsOf, translationsQueryKey, translationsService,
  type ContentTranslation, type TranslationChange, type TranslationEntity,
} from '../../services/translations.service';
import { LanguageTabs, TranslatableField, translationLanguages } from './TranslatableField';

interface EventCategoryManagerProps {
  eventId: number;
}

const EMPTY_CHAPTER: CategoryChapterData = {
  chapter_heading: null,
  chapter_subheading: null,
  chapter_time: null,
  chapter_location: null,
};

const hasChapter = (category: PhotoCategory) => Boolean(
  category.chapter_heading || category.chapter_subheading || category.chapter_time || category.chapter_location
);

const chapterInputClass = 'w-full px-3 py-1.5 text-sm border border-line-strong rounded-md bg-panel text-heading focus:ring-2 focus:ring-accent';

/** Chapter texts that take a translation (issue 2550); the time does not. */
const CHAPTER_TEXT_FIELDS = [
  { field: 'heading', column: 'chapter_heading', max: 100 },
  { field: 'subheading', column: 'chapter_subheading', max: 200 },
  { field: 'location', column: 'chapter_location', max: 120 },
] as const;

/** `${field}:${language}` → text for one entity of the event. */
type TextsDraft = Record<string, string>;

function textsFor(rows: ContentTranslation[] | undefined, entityType: TranslationEntity, entityId: number, fields: readonly string[]): TextsDraft {
  const out: TextsDraft = {};
  for (const field of fields) {
    for (const [language, text] of Object.entries(translationsOf(rows, entityType, entityId, field))) {
      if (text) out[`${field}:${language}`] = text;
    }
  }
  return out;
}

/**
 * The writes for the texts the admin edited. `edits` holds only the keys
 * typed into; every other translation is left as it is on the server, so a
 * draft opened before the translations arrived cannot delete them.
 */
function textChanges(entityType: TranslationEntity, entityId: number, edits: TextsDraft, base: TextsDraft): TranslationChange[] {
  const changes: TranslationChange[] = [];
  for (const key of Object.keys(edits)) {
    const next = (edits[key] ?? '').trim();
    if (next === (base[key] ?? '').trim()) continue;
    const [field, language] = key.split(':');
    changes.push({ entity_type: entityType, entity_id: entityId, field, language, text: next === '' ? null : next });
  }
  return changes;
}

interface ChapterEditorProps {
  category: PhotoCategory;
  draft: CategoryChapterData;
  onChange: (draft: CategoryChapterData) => void;
  /** Multilingual texts (issue 2550): the gallery's other languages; empty while the mode is off. */
  languages: string[];
  primary: string | null;
  /** What the server has with the admin's edits on top. */
  texts: TextsDraft;
  onTextChange: (key: string, text: string) => void;
  onSave: () => void;
  onClear: () => void;
  onCancel: () => void;
  saving: boolean;
}

/** Heading, time, location and subheading of one category's chapter marker (issue 2548). */
const ChapterEditor: React.FC<ChapterEditorProps> = ({
  category, draft, onChange, onSave, onClear, onCancel, saving, languages, primary, texts, onTextChange,
}) => {
  const { t } = useTranslation();
  const [language, setLanguage] = useState<string | null>(null);
  const active = language !== null && languages.includes(language) ? language : null;
  const field = (key: keyof CategoryChapterData) => ({
    id: `chapter-${category.id}-${key}`,
    value: draft[key] ?? '',
    onChange: (e: React.ChangeEvent<HTMLInputElement>) => onChange({ ...draft, [key]: e.target.value }),
    className: chapterInputClass,
  });
  const labelClass = 'block text-xs font-medium text-soft mb-1';
  const suggestion = category.chapter_time_suggestion;
  const translated = (field: typeof CHAPTER_TEXT_FIELDS[number]) => ({
    id: `chapter-${category.id}-${field.column}`,
    value: active ? texts[`${field.field}:${active}`] ?? '' : '',
    onChange: (e: React.ChangeEvent<HTMLInputElement>) => onTextChange(`${field.field}:${active}`, e.target.value),
    className: chapterInputClass,
    maxLength: field.max,
    lang: active ?? undefined,
    placeholder: (field.column === 'chapter_heading' ? draft.chapter_heading || category.name : draft[field.column]) || undefined,
  });
  const fieldLabel = (field: typeof CHAPTER_TEXT_FIELDS[number]) => ({
    heading: t('categories.chapter.heading', 'Heading'),
    subheading: t('categories.chapter.subheading', 'Subheading'),
    location: t('categories.chapter.location', 'Location'),
  }[field.field]);
  return (
    <div className="basis-full mt-2 pt-1 space-y-3 border-t border-line">
      {languages.length > 0 && (
        <div className="pt-2">
          <LanguageTabs
            primary={primary}
            languages={languages}
            active={active}
            onChange={setLanguage}
            filled={(code) => (code === null
              ? Boolean(draft.chapter_heading || draft.chapter_subheading || draft.chapter_location)
              : CHAPTER_TEXT_FIELDS.some((field) => (texts[`${field.field}:${code}`] ?? '').trim() !== ''))}
          />
        </div>
      )}
      {active ? (
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          {CHAPTER_TEXT_FIELDS.map((field) => (
            <div key={field.field} className={field.field === 'location' ? '' : 'sm:col-span-2'}>
              <label htmlFor={`chapter-${category.id}-${field.column}`} className={labelClass}>{fieldLabel(field)}</label>
              <input type="text" {...translated(field)} />
            </div>
          ))}
        </div>
      ) : (
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 pt-2">
        <div className="sm:col-span-2">
          <label htmlFor={`chapter-${category.id}-chapter_heading`} className={labelClass}>
            {t('categories.chapter.heading', 'Heading')}
          </label>
          <input type="text" maxLength={100} placeholder={category.name} {...field('chapter_heading')} />
        </div>
        <div>
          <label htmlFor={`chapter-${category.id}-chapter_time`} className={labelClass}>
            {t('categories.chapter.time', 'Time')}
          </label>
          <input type="time" {...field('chapter_time')} />
          {suggestion && suggestion !== draft.chapter_time && (
            <button
              type="button"
              onClick={() => onChange({ ...draft, chapter_time: suggestion })}
              className="mt-1 text-xs text-accent hover:text-accent-dark"
            >
              {t('categories.chapter.useSuggestion', 'Use {{time}} (first photo)', { time: suggestion })}
            </button>
          )}
        </div>
        <div>
          <label htmlFor={`chapter-${category.id}-chapter_location`} className={labelClass}>
            {t('categories.chapter.location', 'Location')}
          </label>
          <input type="text" maxLength={120} {...field('chapter_location')} />
        </div>
        <div className="sm:col-span-2">
          <label htmlFor={`chapter-${category.id}-chapter_subheading`} className={labelClass}>
            {t('categories.chapter.subheading', 'Subheading')}
          </label>
          <input type="text" maxLength={200} {...field('chapter_subheading')} />
        </div>
      </div>
      )}
      <p className="text-xs text-muted italic">
        {t('categories.chapter.hint', 'Shown above this category when the gallery shows chapter markers (Settings → Appearance). Only in this gallery.')}
      </p>
      <div className="flex flex-wrap gap-2 justify-end">
        {hasChapter(category) && (
          <Button variant="outline" size="sm" onClick={onClear} disabled={saving}>
            {t('categories.chapter.clear', 'Remove marker')}
          </Button>
        )}
        <Button variant="outline" size="sm" onClick={onCancel}>
          {t('common.cancel')}
        </Button>
        <Button variant="primary" size="sm" onClick={onSave} disabled={saving}>
          {saving ? <Loader2 className="w-3 h-3 animate-spin" /> : t('common.save')}
        </Button>
      </div>
    </div>
  );
};

export const EventCategoryManager: React.FC<EventCategoryManagerProps> = ({ eventId }) => {
  const { t } = useTranslation();
  const confirm = useConfirm();
  const addingModal = useModal();
  const [newCategoryName, setNewCategoryName] = useState('');
  const [heroPickerCategoryId, setHeroPickerCategoryId] = useState<number | null>(null);
  useEscapeClose(heroPickerCategoryId !== null, () => setHeroPickerCategoryId(null));

  // Chapter marker editor (issue 2548): one category at a time.
  const [chapterEditId, setChapterEditId] = useState<number | null>(null);
  const [chapterDraft, setChapterDraft] = useState<CategoryChapterData>(EMPTY_CHAPTER);

  // Multilingual texts (issue 2550): the gallery's languages, and the
  // translated names and chapter texts of its categories, per gallery.
  const { data: textState } = useQuery({
    queryKey: translationsQueryKey(eventId),
    queryFn: () => translationsService.get(eventId),
  });
  const textPrimary = textState?.text_primary_language ?? null;
  const textLanguages = translationLanguages(textState?.text_language_mode, textPrimary, textState?.text_secondary_language);
  // Only the texts the admin typed into; what the server has fills the rest.
  const [chapterEdits, setChapterEdits] = useState<TextsDraft>({});
  const [nameEditId, setNameEditId] = useState<number | null>(null);
  const [nameEdits, setNameEdits] = useState<TextsDraft>({});
  const CHAPTER_FIELD_NAMES = CHAPTER_TEXT_FIELDS.map((f) => f.field);
  const chapterBase = (categoryId: number) => textsFor(textState?.translations, 'chapter', categoryId, CHAPTER_FIELD_NAMES);

  // Fetch this event's categories (globals + event-specific), already resolved
  // to the event's effective order by the backend (#782).
  const { data: allCategories = [], isLoading } = useQuery({
    queryKey: ['event-categories', eventId],
    queryFn: () => categoriesService.getEventCategories(eventId),
  });
  // Nested folders (issue 1786) are created, moved and deleted in the Photos
  // tab's folder bar. With folders managed apart from categories (issue 2742,
  // separateFolders) this list holds filter categories only and has no
  // "Show as folder" switch; the server refuses the conversion too. Without
  // it, the list also orders the top-level folders, and the switch (#1160)
  // moves the photos between category and folder.
  const separateFolders = useFeatureEnabled('separateFolders');
  const categories = React.useMemo(
    // A legacy global folder (pre-265 data) is not in the folder bar, which
    // lists the gallery's own folders only: it stays here, the only place
    // to change its cover (codex review).
    () => allCategories.filter((c) => (separateFolders
      ? !c.is_folder || (c.is_global && c.event_id == null)
      : !(c.is_folder && c.parent_id != null))),
    [allCategories, separateFolders]
  );
  const hasHiddenFolders = categories.length !== allCategories.length;
  // Every folder, by its path, for the folder-name translations below.
  // The folders the list above does not show: every folder of the gallery
  // with separateFolders, the nested ones without it (codex review: a
  // translation made while it was on must stay editable after it is off).
  const folders = React.useMemo(() => {
    const listed = new Set(categories.map((c) => c.id));
    return allCategories.filter((c) => c.is_folder && !listed.has(c.id) && !(c.is_global && c.event_id == null));
  }, [allCategories, categories]);
  const folderPath = (folder: PhotoCategory): string => {
    const names: string[] = [];
    const seen = new Set<number>();
    let cur: PhotoCategory | undefined = folder;
    while (cur && !seen.has(cur.id)) {
      seen.add(cur.id);
      names.unshift(cur.name);
      cur = cur.parent_id != null ? allCategories.find((f) => f.id === cur!.parent_id) : undefined;
    }
    return names.join(' / ');
  };
  // Folder changes move photos and reshape the folder bar.
  const folderViewKeys = [
    folderQueryKey(eventId),
    ['admin-event-photos', String(eventId)],
  ];

  // Fetch photos for hero selection
  const { data: photos = [] } = useQuery({
    queryKey: ['admin-event-photos', eventId, {}],
    queryFn: () => photosService.getEventPhotos(eventId, {}),
    enabled: heroPickerCategoryId !== null,
  });

  // Combined list (globals + event-specific) in the resolved order, kept in
  // local state so the up/down reorder buttons feel instant; resynced whenever
  // the query data changes (e.g. after a reorder or reset persists).
  const [ordered, setOrdered] = useState<PhotoCategory[]>(categories);
  useEffect(() => {
    setOrdered(categories);
  }, [categories]);

  // The event is "customised" when it has its own per-event override.
  const isCustomised = ordered.some((c) => c.override_position != null);

  // Create category mutation (always event-specific)
  const createMutation = useMutationWithToast({
    mutationFn: (name: string) =>
      categoriesService.createCategory({ name, is_global: false, event_id: eventId }),
    invalidateKeys: [['event-categories', eventId]],
    successMessage: t('categories.categoryCreatedSuccess'),
    onSuccess: () => {
      setNewCategoryName('');
      addingModal.close();
    },
    errorMessage: t('categories.failedToCreateCategory'),
  });

  // Delete category mutation
  const deleteMutation = useMutationWithToast({
    mutationFn: categoriesService.deleteCategory,
    invalidateKeys: [['event-categories', eventId], ['admin-event-categories', String(eventId)], ...folderViewKeys],
    successMessage: t('categories.categoryDeletedSuccess'),
    errorMessage: t('categories.failedToDeleteCategory'),
  });

  // Set hero photo mutation
  const heroMutation = useMutationWithToast({
    mutationFn: ({ categoryId, photoId }: { categoryId: number; photoId: number | null }) =>
      categoriesService.setCategoryHeroPhoto(categoryId, photoId),
    invalidateKeys: [['event-categories', eventId]],
    successMessage: (_data, variables) =>
      variables.photoId ? t('categories.coverPhotoSet') : t('categories.coverPhotoRemoved'),
    onSuccess: () => {
      setHeroPickerCategoryId(null);
    },
    errorMessage: t('categories.failedToSetCoverPhoto'),
  });

  // Toggle per-category download permission (#640). Event-specific only.
  const downloadToggleMutation = useMutationWithToast({
    mutationFn: ({ category, allow }: { category: PhotoCategory; allow: boolean }) =>
      categoriesService.updateCategory(category.id, category.name, { allow_downloads: allow }),
    invalidateKeys: [['event-categories', eventId]],
    successMessage: (_data, variables) =>
      variables.allow
        ? t('categories.downloadsEnabled', 'Downloads enabled for this category')
        : t('categories.downloadsDisabled', 'Downloads disabled for this category'),
    errorMessage: t('categories.failedToToggleDownloads', 'Failed to update download permission'),
  });

  // Folder vs filter (#1160). Flipping this moves the category's photos out of
  // the root grid (or back into it) with no re-upload — it changes where they
  // render, never which photos exist or who can reach them.
  const folderToggleMutation = useMutationWithToast({
    mutationFn: ({ category, isFolder }: { category: PhotoCategory; isFolder: boolean }) =>
      categoriesService.updateCategory(category.id, category.name, { is_folder: isFolder }),
    // EventDetailsPage caches the same rows under a DIFFERENT key and feeds them
    // to the Photos tab's move dialog, so invalidating only this one left that
    // dialog labelling a fresh folder as a plain category (#1160).
    invalidateKeys: [['event-categories', eventId], ['admin-event-categories', String(eventId)], ...folderViewKeys],
    successMessage: (_data, variables) =>
      variables.isFolder
        ? t('categories.folderEnabled', 'Photos in this category now sit inside a folder')
        : t('categories.folderDisabled', 'This category filters the gallery again'),
    errorMessage: t('categories.failedToToggleFolder', 'Failed to update folder setting'),
  });

  // Per-event order override (#782). Sends the full ordered id list; the backend
  // pins it for this gallery only. Up/down buttons match the invoice line-item
  // convention (no drag-and-drop dependency).
  const reorderMutation = useMutationWithToast({
    mutationFn: (orderedIds: number[]) => categoriesService.reorderCategories(eventId, orderedIds),
    invalidateKeys: [['event-categories', eventId]],
    errorMessage: t('categories.failedToReorder', 'Failed to update category order'),
  });

  // Revert this gallery to the global default order.
  const resetMutation = useMutationWithToast({
    mutationFn: () => categoriesService.resetEventOrder(eventId),
    invalidateKeys: [['event-categories', eventId]],
    successMessage: t('categories.orderReset', 'Reverted to the default order'),
    errorMessage: t('categories.failedToReorder', 'Failed to update category order'),
  });

  // Chapter marker (issue 2548), stored per event: a shared category can
  // carry a different time and place in every gallery.
  const chapterMutation = useMutationWithToast({
    mutationFn: async ({ categoryId, data, edits }: { categoryId: number; data: CategoryChapterData; edits: TextsDraft }) => {
      // Removing the marker removes its translations on the server, in the
      // same transaction; a save writes the admin's edits only.
      const saved = await categoriesService.updateChapter(eventId, categoryId, data);
      const changes = textChanges('chapter', categoryId, edits, chapterBase(categoryId));
      if (changes.length > 0) await translationsService.save(eventId, changes);
      return saved;
    },
    invalidateKeys: [['event-categories', eventId], [...translationsQueryKey(eventId)]],
    successMessage: t('categories.chapter.saved', 'Chapter marker saved'),
    onSuccess: () => setChapterEditId(null),
    errorMessage: t('categories.chapter.saveFailed', 'Failed to save the chapter marker'),
  });

  const openChapterEditor = (category: PhotoCategory) => {
    if (chapterEditId === category.id) {
      setChapterEditId(null);
      return;
    }
    setChapterDraft({
      chapter_heading: category.chapter_heading ?? '',
      chapter_subheading: category.chapter_subheading ?? '',
      // A new marker starts from the first photo's capture time.
      chapter_time: hasChapter(category) ? category.chapter_time ?? '' : category.chapter_time_suggestion ?? '',
      chapter_location: category.chapter_location ?? '',
    });
    setChapterEdits({});
    setChapterEditId(category.id);
  };

  const saveChapter = (categoryId: number, data: CategoryChapterData, edits: TextsDraft) => {
    const trimmed = (v: string | null) => (v && v.trim() ? v.trim() : null);
    chapterMutation.mutate({
      categoryId,
      edits,
      data: {
        chapter_heading: trimmed(data.chapter_heading),
        chapter_subheading: trimmed(data.chapter_subheading),
        chapter_time: trimmed(data.chapter_time),
        chapter_location: trimmed(data.chapter_location),
      },
    });
  };

  // Translated category names (issue 2550), for this gallery only.
  const nameMutation = useMutationWithToast({
    mutationFn: ({ categoryId, edits }: { categoryId: number; edits: TextsDraft }) => {
      const changes = textChanges('category', categoryId, edits, textsFor(textState?.translations, 'category', categoryId, ['name']));
      return changes.length > 0 ? translationsService.save(eventId, changes) : Promise.resolve(null);
    },
    invalidateKeys: [[...translationsQueryKey(eventId)]],
    successMessage: t('categories.translations.saved', 'Category name translations saved'),
    onSuccess: () => setNameEditId(null),
    errorMessage: t('categories.translations.saveFailed', 'Failed to save the category name translations'),
  });

  const openNameEditor = (category: PhotoCategory) => {
    if (nameEditId === category.id) {
      setNameEditId(null);
      return;
    }
    setNameEdits({});
    setNameEditId(category.id);
  };

  const handleMove = (index: number, dir: -1 | 1) => {
    const target = index + dir;
    if (target < 0 || target >= ordered.length) return;
    const next = [...ordered];
    [next[index], next[target]] = [next[target], next[index]];
    setOrdered(next); // optimistic — instant feedback
    // The override replaces the event's whole order: the rows this list
    // hides (nested folders, and every folder with separateFolders) keep
    // their slots, and the shown ones fill theirs in the new order. Appending
    // the hidden ones instead moved a folder's stored position every time a
    // category was moved (codex review of issue 2742).
    const shown = new Set(next.map((c) => c.id));
    const queue = next.map((c) => c.id);
    reorderMutation.mutate(allCategories.map((c) => (shown.has(c.id) ? queue.shift()! : c.id)));
  };

  // The translated-name editor (issue 2550), for a category row and for a
  // folder in the folder-names list below.
  const renderNameEditor = (category: PhotoCategory) => (
    <div className="basis-full mt-2 pt-3 space-y-3 border-t border-line">
      <TranslatableField
        id={`category-${category.id}-name`}
        label={category.is_folder
          ? t('categories.translations.folderLabel', 'Folder name')
          : t('categories.translations.label', 'Category name')}
        primary={textPrimary}
        languages={textLanguages}
        value={category.name}
        defaultHint={category.is_global
          ? t('categories.translations.sharedHint', 'A shared category: its name is changed in Settings. The translations here are for this gallery only.')
          : t('categories.translations.defaultHint', 'The name as you created it. The translations are for this gallery only.')}
        translations={Object.fromEntries(Object.entries({ ...textsFor(textState?.translations, 'category', category.id, ['name']), ...nameEdits })
          .map(([key, value]) => [key.slice(5), value]))}
        onTranslationChange={(language, text) => setNameEdits((prev) => ({ ...prev, [`name:${language}`]: text }))}
        maxLength={100}
        inputClassName={chapterInputClass}
        labelClassName="block text-xs font-medium text-soft mb-1"
      />
      <div className="flex flex-wrap gap-2 justify-end">
        <Button variant="outline" size="sm" onClick={() => setNameEditId(null)}>
          {t('common.cancel')}
        </Button>
        <Button
          variant="primary"
          size="sm"
          onClick={() => nameMutation.mutate({ categoryId: category.id, edits: nameEdits })}
          disabled={nameMutation.isPending}
        >
          {nameMutation.isPending ? <Loader2 className="w-3 h-3 animate-spin" /> : t('common.save')}
        </Button>
      </div>
    </div>
  );

  const handleCreate = () => {
    if (newCategoryName.trim()) {
      createMutation.mutate(newCategoryName.trim());
    }
  };

  const handleDelete = async (category: PhotoCategory) => {
    const ok = await confirm({
      message: t('categories.deleteConfirm', 'Delete the category "{{name}}"? A category that still holds photos cannot be deleted; move them first. This cannot be undone.', { name: category.name }),
      variant: 'danger',
      confirmLabel: t('categories.deleteCategoryTitle', 'Delete category'),
    });
    if (ok) deleteMutation.mutate(category.id);
  };

  const handleSelectHeroPhoto = (categoryId: number, photoId: number) => {
    heroMutation.mutate({ categoryId, photoId });
  };

  const handleRemoveHeroPhoto = (categoryId: number) => {
    heroMutation.mutate({ categoryId, photoId: null });
  };

  const busy = reorderMutation.isPending || resetMutation.isPending;

  if (isLoading) {
    return (
      <div className="flex justify-center items-center py-4">
        <Loader2 className="w-5 h-5 animate-spin text-accent" />
      </div>
    );
  }

  return (
    <div className="space-y-3">
      <div className="flex justify-between items-center gap-2">
        <h3 className="text-sm font-medium text-body">{t('categories.galleryOrder', 'Gallery order')}</h3>
        <div className="flex items-center gap-2">
          {isCustomised && (
            <Button
              variant="outline"
              size="sm"
              onClick={() => resetMutation.mutate()}
              disabled={busy}
              leftIcon={<RotateCcw className="w-3 h-3" />}
            >
              {t('categories.resetToDefault', 'Reset to default')}
            </Button>
          )}
          {!addingModal.isOpen && (
            <Button
              variant="outline"
              size="sm"
              onClick={addingModal.open}
              leftIcon={<Plus className="w-3 h-3" />}
            >
              {t('common.add')}
            </Button>
          )}
        </div>
      </div>

      {/* Explain the two ordering layers */}
      <p className="text-xs text-muted italic">
        {isCustomised
          ? t('categories.orderCustomisedHint', 'This gallery uses a custom order. Reset to follow the global default (Settings → Photo Categories).')
          : t('categories.orderDefaultHint', 'Use the arrows to set the order for this gallery. Otherwise it follows the global default (Settings → Photo Categories).')}
      </p>

      {/* Add new category form */}
      {addingModal.isOpen && (
        <div className="flex gap-2">
          <input
            type="text"
            value={newCategoryName}
            onChange={(e) => setNewCategoryName(e.target.value)}
            onKeyPress={(e) => e.key === 'Enter' && !isImeComposing(e) && handleCreate()}
            placeholder={t('categories.categoryName')}
            maxLength={100}
            className="flex-1 px-3 py-1.5 text-sm border border-line-strong rounded-md bg-panel text-heading focus:ring-2 focus:ring-accent"
            autoFocus
          />
          <Button
            variant="primary"
            size="sm"
            onClick={handleCreate}
            disabled={!newCategoryName.trim() || createMutation.isPending}
          >
            {createMutation.isPending ? <Loader2 className="w-3 h-3 animate-spin" /> : t('common.add')}
          </Button>
          <Button
            variant="outline"
            size="sm"
            onClick={() => {
              addingModal.close();
              setNewCategoryName('');
            }}
          >
            {t('common.cancel')}
          </Button>
        </div>
      )}

      {/* Combined, reorderable category list (globals + event-specific) */}
      {ordered.length === 0 ? (
        <p className="text-sm text-muted italic">
          {t('categories.noEventSpecificCategories')}
        </p>
      ) : (
        <div className="space-y-2">
          {ordered.map((category, index) => {
            const heroPhoto = category.hero_photo_id
              ? photos.find(p => p.id === category.hero_photo_id)
              : null;
            return (
              <div
                key={category.id}
                className="flex flex-wrap items-center justify-between px-3 py-2 bg-subtle rounded-md"
              >
                <div className="flex items-center gap-2 flex-[1_1_13rem] min-w-0">
                  {/* Reorder controls (#782). The gallery renders categories in
                      this order; changes here override the global default for
                      this event only. */}
                  <div className="flex flex-col -space-y-1">
                    <button
                      onClick={() => handleMove(index, -1)}
                      disabled={index === 0 || busy}
                      className="p-0.5 text-faint hover:text-accent-dark disabled:opacity-30 disabled:hover:text-faint transition-colors"
                      title={t('categories.moveUp', 'Move up')}
                      aria-label={t('categories.moveUp', 'Move up')}
                    >
                      <ArrowUp className="w-3.5 h-3.5" />
                    </button>
                    <button
                      onClick={() => handleMove(index, 1)}
                      disabled={index === ordered.length - 1 || busy}
                      className="p-0.5 text-faint hover:text-accent-dark disabled:opacity-30 disabled:hover:text-faint transition-colors"
                      title={t('categories.moveDown', 'Move down')}
                      aria-label={t('categories.moveDown', 'Move down')}
                    >
                      <ArrowDown className="w-3.5 h-3.5" />
                    </button>
                  </div>
                  {/* Hero photo thumbnail */}
                  <button
                    onClick={() => setHeroPickerCategoryId(category.id)}
                    className="flex-shrink-0 w-10 h-10 rounded border border-line overflow-hidden bg-inset hover:border-accent-dark transition-colors flex items-center justify-center"
                    title={t('categories.setCoverPhoto')}
                  >
                    {heroPhoto ? (
                      <AuthenticatedImage
                        src={heroPhoto.thumbnail_url || heroPhoto.url}
                        alt={category.name}
                        className="w-full h-full object-cover"
                      />
                    ) : category.hero_photo_id ? (
                      <ImageIcon className="w-4 h-4 text-accent" />
                    ) : (
                      <ImageIcon className="w-4 h-4 text-neutral-300" />
                    )}
                  </button>
                  <span className="text-sm text-body min-w-0 [overflow-wrap:anywhere]" dir="auto">{category.name}</span>
                  {category.is_global && (
                    <span className="flex-shrink-0 text-[10px] uppercase tracking-wide px-1.5 py-0.5 rounded bg-fill text-muted">
                      {t('categories.sharedBadge', 'Shared')}
                    </span>
                  )}
                </div>
                <div className="flex flex-wrap items-center gap-1">
                  {/* Translated names (issue 2550): while the gallery has more than one language. */}
                  {textLanguages.length > 0 && (
                    <button
                      onClick={() => openNameEditor(category)}
                      className={`p-1 transition-colors ${
                        Object.keys(translationsOf(textState?.translations, 'category', category.id, 'name')).length > 0
                          ? 'text-accent hover:text-faint' : 'text-faint hover:text-accent'
                      }`}
                      title={t('categories.translations.edit', 'Name in other languages')}
                      aria-label={t('categories.translations.edit', 'Name in other languages')}
                      aria-expanded={nameEditId === category.id}
                    >
                      <Languages className="w-3 h-3" />
                    </button>
                  )}
                  {/* Chapter marker (issue 2548): any category in the story,
                      shared ones too; not folders, not guest uploads. */}
                  {!category.is_folder && category.chapter_available !== false && (
                    <button
                      onClick={() => openChapterEditor(category)}
                      className={`p-1 transition-colors ${
                        hasChapter(category) ? 'text-accent hover:text-faint' : 'text-faint hover:text-accent'
                      }`}
                      title={t('categories.chapter.edit', 'Chapter marker')}
                      aria-label={t('categories.chapter.edit', 'Chapter marker')}
                      aria-expanded={chapterEditId === category.id}
                    >
                      <BookOpen className="w-3 h-3" />
                    </button>
                  )}
                  {/* Download toggle + delete apply to event-specific categories
                      only. Global categories are managed in Settings. */}
                  {!category.is_global && (
                    <>
                      {!separateFolders && <button
                        onClick={() => folderToggleMutation.mutate({
                          category,
                          isFolder: !category.is_folder,
                        })}
                        className={`p-1 transition-colors ${
                          category.is_folder
                            ? 'text-accent hover:text-faint'
                            : 'text-faint hover:text-accent'
                        }`}
                        title={
                          category.is_folder
                            ? t('categories.disableFolderTitle', 'Folder: these photos are hidden from the main grid and shown only inside the folder. Click to make it a filter again.')
                            : t('categories.enableFolderTitle', 'Filter: these photos stay in the main grid. Click to turn it into a folder — hides them from the grid, does NOT restrict access.')
                        }
                        disabled={folderToggleMutation.isPending}
                      >
                        {folderToggleMutation.isPending ? (
                          <Loader2 className="w-3 h-3 animate-spin" />
                        ) : category.is_folder ? (
                          <FolderOpen className="w-3 h-3" />
                        ) : (
                          <Folder className="w-3 h-3" />
                        )}
                      </button>}
                      <button
                        onClick={() => downloadToggleMutation.mutate({
                          category,
                          allow: category.allow_downloads === false,
                        })}
                        className={`p-1 transition-colors ${
                          category.allow_downloads === false
                            ? 'text-faint hover:text-success-text'
                            : 'text-success-text hover:text-faint'
                        }`}
                        title={
                          category.allow_downloads === false
                            ? t('categories.enableDownloadsTitle', 'Click to enable downloads for this category')
                            : t('categories.disableDownloadsTitle', 'Click to disable downloads for this category')
                        }
                        disabled={downloadToggleMutation.isPending}
                      >
                        {downloadToggleMutation.isPending ? (
                          <Loader2 className="w-3 h-3 animate-spin" />
                        ) : category.allow_downloads === false ? (
                          <Download className="w-3 h-3" />
                        ) : (
                          <DownloadCloud className="w-3 h-3" />
                        )}
                      </button>
                      <button
                        onClick={() => handleDelete(category)}
                        className="p-1 text-faint hover:text-danger-text transition-colors"
                        title={t('categories.deleteCategoryTitle')}
                        disabled={deleteMutation.isPending}
                      >
                        {deleteMutation.isPending ? (
                          <Loader2 className="w-3 h-3 animate-spin" />
                        ) : (
                          <X className="w-3 h-3" />
                        )}
                      </button>
                    </>
                  )}
                </div>
                {nameEditId === category.id && textLanguages.length > 0 && renderNameEditor(category)}
                {chapterEditId === category.id && (
                  <ChapterEditor
                    category={category}
                    draft={chapterDraft}
                    onChange={setChapterDraft}
                    onSave={() => saveChapter(category.id, chapterDraft, chapterEdits)}
                    // Removing the marker removes its translations too (server-side).
                    onClear={() => saveChapter(category.id, EMPTY_CHAPTER, {})}
                    languages={textLanguages}
                    primary={textPrimary}
                    texts={{ ...chapterBase(category.id), ...chapterEdits }}
                    onTextChange={(key, text) => setChapterEdits((prev) => ({ ...prev, [key]: text }))}
                    onCancel={() => setChapterEditId(null)}
                    saving={chapterMutation.isPending}
                  />
                )}
              </div>
            );
          })}
        </div>
      )}

      {hasHiddenFolders && (
        <p className="text-xs text-muted italic">
          {separateFolders
            ? t('categories.foldersSeparateHint', 'Folders are managed in the folder bar of the Photos tab. Categories filter photos in every folder.')
            : t('categories.nestedFoldersHint', 'Folders inside folders are managed in the folder bar of the Photos tab.')}
        </p>
      )}

      {/* Folder names in other languages (issue 2550). With folders apart
          from categories the folders left this list, and with them the only
          place to translate their names, which the gallery still shows
          (codex review of issue 2742). Names only: everything else about a
          folder is edited in the folder bar. */}
      {textLanguages.length > 0 && folders.length > 0 && (
        <div className="space-y-2">
          <h4 className="text-xs font-medium text-soft">{t('categories.translations.folderNames', 'Folder names in other languages')}</h4>
          {folders.map((folder) => (
            <div key={folder.id} className="flex flex-wrap items-center gap-2 px-3 py-2 rounded-md bg-subtle">
              <FolderOpen className="w-3.5 h-3.5 text-faint shrink-0" aria-hidden="true" />
              <span className="flex-1 min-w-0 [overflow-wrap:anywhere] text-sm text-body">{folderPath(folder)}</span>
              <button
                onClick={() => openNameEditor(folder)}
                className={`p-1 transition-colors ${nameEditId === folder.id ? 'text-accent' : 'text-faint hover:text-accent'}`}
                title={t('categories.translations.editFolder', 'Folder name in other languages')}
                aria-label={t('categories.translations.editFolder', 'Folder name in other languages')}
                aria-expanded={nameEditId === folder.id}
              >
                <Languages className="w-3 h-3" />
              </button>
              {nameEditId === folder.id && renderNameEditor(folder)}
            </div>
          ))}
        </div>
      )}

      {/* Hint about hero photo fallback */}
      <p className="text-xs text-muted italic">
        {t('categories.categoryHeroHint')}
      </p>

      {/* Hero Photo Picker Modal */}
      {heroPickerCategoryId !== null && (
        <div className="fixed inset-0 bg-black bg-opacity-50 z-50 flex items-center justify-center p-4">
          <Card className="max-w-4xl w-full max-h-[90vh] overflow-hidden">
            <div className="p-6 border-b border-line">
              <div className="flex items-center justify-between">
                <h2 className="text-xl font-semibold text-heading">{t('categories.setCoverPhoto')}</h2>
                <button
                  onClick={() => setHeroPickerCategoryId(null)}
                  className="p-2 hover:bg-hover rounded-lg transition-colors"
                >
                  <X className="w-5 h-5" />
                </button>
              </div>
            </div>

            <div className="p-6 overflow-y-auto max-h-[calc(90vh-180px)]">
              {photos.length === 0 ? (
                <p className="text-center text-muted py-8">
                  {t('events.noPhotosAvailable')}
                </p>
              ) : (
                <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 gap-4">
                  {photos.map((photo) => {
                    const currentCategory = ordered.find(c => c.id === heroPickerCategoryId);
                    const isSelected = photo.id === currentCategory?.hero_photo_id;
                    return (
                      <div
                        key={photo.id}
                        onClick={() => handleSelectHeroPhoto(heroPickerCategoryId, photo.id)}
                        className={`relative cursor-pointer rounded-lg overflow-hidden border-2 transition-all ${
                          isSelected
                            ? 'border-accent-dark ring-2 ring-accent ring-offset-2'
                            : 'border-transparent hover:border-line-strong'
                        }`}
                      >
                        <div className="aspect-square bg-inset">
                          <AuthenticatedImage
                            src={photo.thumbnail_url || photo.url}
                            alt={photo.filename}
                            className="w-full h-full object-cover"
                          />
                        </div>
                        {isSelected && (
                          <div className="absolute top-2 right-2 bg-accent-dark text-white rounded-full p-1">
                            <Check className="w-4 h-4" />
                          </div>
                        )}
                        <div className="absolute bottom-0 left-0 right-0 bg-gradient-to-t from-black/60 to-transparent p-2">
                          <p className="text-white text-xs truncate">{photo.filename}</p>
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>

            <div className="p-6 border-t border-line flex justify-between gap-3">
              {ordered.find(c => c.id === heroPickerCategoryId)?.hero_photo_id && (
                <Button
                  variant="outline"
                  onClick={() => handleRemoveHeroPhoto(heroPickerCategoryId)}
                  disabled={heroMutation.isPending}
                >
                  {t('categories.removeCoverPhoto')}
                </Button>
              )}
              <div className="flex-1" />
              <Button
                variant="outline"
                onClick={() => setHeroPickerCategoryId(null)}
              >
                {t('common.cancel')}
              </Button>
            </div>
          </Card>
        </div>
      )}
    </div>
  );
};

EventCategoryManager.displayName = 'EventCategoryManager';
