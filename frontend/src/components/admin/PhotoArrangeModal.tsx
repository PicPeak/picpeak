import React, { useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { toast } from 'react-toastify';
import {
  DndContext, KeyboardSensor, PointerSensor, closestCenter, useSensor, useSensors,
  type Announcements, type DragEndEvent,
} from '@dnd-kit/core';
import {
  SortableContext, arrayMove, rectSortingStrategy, sortableKeyboardCoordinates, useSortable,
} from '@dnd-kit/sortable';
import { CSS } from '@dnd-kit/utilities';
import { ChevronLeft, ChevronRight, GripVertical } from 'lucide-react';
import { Button, Modal, Notice, useConfirm } from '../common';
import { AdminAuthenticatedImage } from './AdminAuthenticatedImage';
import { photosService, type AdminPhoto } from '../../services/photos.service';

interface PhotoArrangeModalProps {
  open: boolean;
  eventId: number;
  /** The gallery's filter categories (no folders). */
  categories: Array<{ id: number; name: string }>;
  /** The gallery's folders (issue 1786), any depth. */
  folders?: Array<{ id: number; name: string; parent_id: number | null }>;
  /** The gallery's default sort now, for the "show guests this order" box. */
  defaultSort?: string;
  /** events.edit: the box changes an event setting, so it only shows with it. */
  canChangeDefault?: boolean;
  onClose: () => void;
  onSaved: (result: { default_photo_sort?: string | null; defaultChanged?: boolean }) => void;
}

const CUSTOM_DEFAULT = 'custom_asc';
/** A default nobody picked yet: there, the box starts ticked. */
const untouchedDefault = (sort?: string) => !sort || sort === 'upload_date_desc';

type SaveError = { response?: { data?: { code?: string; error?: string } } };

const nameOf = (photo: AdminPhoto) => photo.original_filename || photo.filename;

/** Every category a photo is in: the primary and its extras (issue 2742). */
const categoriesOf = (photo: AdminPhoto): number[] => (photo.category_ids && photo.category_ids.length > 0
  ? photo.category_ids
  : photo.category_id != null ? [Number(photo.category_id)] : []);

/**
 * What the dialog arranges: '' every photo, `c<id>` one category (a photo
 * whose primary or extra category it is), `f<id>` the photos directly in one
 * folder, `froot` the photos in no folder, as the gallery shows each.
 */
type Scope = string;
const filtersOf = (scope: Scope) => (scope.startsWith('c')
  ? { category_id: scope.slice(1) }
  : scope.startsWith('f') ? { folder_id: scope === 'froot' ? 'root' as const : Number(scope.slice(1)) } : {});

/** "Parent / Child" for a nested folder. */
function folderPath(folder: { id: number; name: string; parent_id: number | null }, byId: Map<number, { name: string; parent_id: number | null }>): string {
  const names = [folder.name];
  let parent = folder.parent_id;
  for (let depth = 0; parent != null && depth < 10; depth += 1) {
    const up = byId.get(parent);
    if (!up) break;
    names.unshift(up.name);
    parent = up.parent_id;
  }
  return names.join(' / ');
}

interface TileProps {
  photo: AdminPhoto;
  index: number;
  count: number;
  onMove: (from: number, to: number) => void;
}

/**
 * A tile's thumbnail, fetched only once the tile comes near the visible part
 * of the dialog (as in the trash dialog). "All photos" on a large gallery has
 * thousands of tiles, and each thumbnail is an authenticated fetch plus an
 * object URL: loading them all when the dialog opens floods the connection.
 * Once loaded it stays loaded, so dragging never refetches it.
 */
const LazyThumb: React.FC<{ photo: AdminPhoto }> = ({ photo }) => {
  const ref = useRef<HTMLSpanElement>(null);
  const [near, setNear] = useState(typeof IntersectionObserver === 'undefined');
  useEffect(() => {
    if (near || !ref.current) return undefined;
    const observer = new IntersectionObserver((entries) => {
      if (entries.some((entry) => entry.isIntersecting)) setNear(true);
    }, { rootMargin: '300px' });
    observer.observe(ref.current);
    return () => observer.disconnect();
  }, [near]);
  return (
    <span ref={ref} className="absolute inset-0" data-testid={near ? undefined : 'arrange-thumb-pending'}>
      {near && photo.thumbnail_url && (
        <AdminAuthenticatedImage
          src={photo.thumbnail_url}
          alt={nameOf(photo)}
          className="w-full h-full object-cover pointer-events-none"
          draggable={false}
        />
      )}
    </span>
  );
};

const Tile: React.FC<TileProps> = ({ photo, index, count, onMove }) => {
  const { t } = useTranslation();
  const { attributes, listeners, setNodeRef, setActivatorNodeRef, transform, transition, isDragging } = useSortable({ id: photo.id });
  return (
    <li
      ref={setNodeRef}
      style={{ transform: CSS.Transform.toString(transform), transition }}
      data-photo-id={photo.id}
      className={`relative group rounded overflow-hidden bg-fill aspect-square ${isDragging ? 'shadow-lg z-10 ring-2 ring-accent' : ''}`}
    >
      {photo.thumbnail_url && <LazyThumb photo={photo} />}
      <span className="absolute top-1 left-1 text-xs tabular-nums bg-black/60 text-white rounded px-1">{index + 1}</span>
      <button
        type="button"
        ref={setActivatorNodeRef}
        className="absolute inset-0 cursor-grab touch-none focus-visible:ring-2 focus-visible:ring-accent"
        aria-label={t('admin.photos.arrange.dragHandle', { name: nameOf(photo) })}
        {...attributes}
        {...listeners}
      >
        <GripVertical className="absolute top-1 right-1 w-4 h-4 text-white drop-shadow" aria-hidden="true" />
      </button>
      <div className="absolute bottom-1 inset-x-1 flex justify-between opacity-100 sm:opacity-0 sm:group-hover:opacity-100 sm:focus-within:opacity-100">
        <button
          type="button"
          onClick={() => onMove(index, index - 1)}
          disabled={index === 0}
          className="relative bg-black/60 text-white rounded p-0.5 disabled:opacity-30"
          aria-label={t('admin.photos.arrange.earlier', { name: nameOf(photo) })}
        >
          <ChevronLeft className="w-4 h-4" aria-hidden="true" />
        </button>
        <button
          type="button"
          onClick={() => onMove(index, index + 1)}
          disabled={index === count - 1}
          className="relative bg-black/60 text-white rounded p-0.5 disabled:opacity-30"
          aria-label={t('admin.photos.arrange.later', { name: nameOf(photo) })}
        >
          <ChevronRight className="w-4 h-4" aria-hidden="true" />
        </button>
      </div>
    </li>
  );
};

/**
 * Arrange photos: put the gallery's photos in the photographer's own order,
 * all of them or one category or folder at a time. Drag a thumbnail (pointer,
 * or Space and the arrow keys) or use its arrows. Saving keeps the photos in
 * the slots they already hold, so no other photo moves (a photo in two
 * categories moves in both, and the dialog says so). The gallery's default
 * sort changes only if the photographer ticks "Show guests this order by
 * default" (ticked to start with while the default is still the untouched
 * newest-upload-first; hidden once it is Photographer's order).
 */
export const PhotoArrangeModal: React.FC<PhotoArrangeModalProps> = ({
  open,
  eventId,
  categories,
  folders = [],
  defaultSort,
  canChangeDefault = false,
  onClose,
  onSaved,
}) => {
  const { t } = useTranslation();
  const confirm = useConfirm();
  const [scope, setScope] = useState<Scope>('');
  const [photos, setPhotos] = useState<AdminPhoto[]>([]);
  const [savedIds, setSavedIds] = useState<number[]>([]);
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const showDefaultBox = canChangeDefault && defaultSort !== CUSTOM_DEFAULT;
  const [makeDefault, setMakeDefault] = useState(untouchedDefault(defaultSort));
  useEffect(() => {
    if (open) setMakeDefault(untouchedDefault(defaultSort));
  }, [open, defaultSort]);
  // Categories and folders that hold photos in this gallery (from the "All
  // photos" load): the category list also carries global categories a gallery
  // never uses. A category held only as an extra counts too.
  const [used, setUsed] = useState<{ categories: Set<number>; folders: Set<number>; root: boolean } | null>(null);

  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    setLoading(true);
    photosService
      .getEventPhotos(eventId, { sort: 'custom', ...filtersOf(scope) })
      .then((list) => {
        if (cancelled) return;
        setPhotos(list);
        setSavedIds(list.map((p) => p.id));
        if (!scope) {
          setUsed({
            categories: new Set(list.flatMap(categoriesOf)),
            folders: new Set(list.filter((p) => p.folder_id != null).map((p) => Number(p.folder_id))),
            root: list.some((p) => p.folder_id == null),
          });
        }
      })
      .catch(() => { if (!cancelled) toast.error(t('admin.photos.arrange.loadFailed')); })
      .finally(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; };
  }, [open, eventId, scope, t]);

  const ids = useMemo(() => photos.map((p) => p.id), [photos]);
  const dirty = ids.length !== savedIds.length || ids.some((id, i) => id !== savedIds[i]);

  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 4 } }),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }),
  );

  const move = (from: number, to: number) => {
    if (to < 0 || to >= photos.length || from === to) return;
    setPhotos((list) => arrayMove(list, from, to));
  };

  const onDragEnd = ({ active, over }: DragEndEvent) => {
    if (!over || active.id === over.id) return;
    move(ids.indexOf(Number(active.id)), ids.indexOf(Number(over.id)));
  };

  const labelOf = (id: string | number | undefined) => {
    const photo = photos.find((p) => p.id === Number(id));
    return photo ? nameOf(photo) : '';
  };
  const positionOf = (id: string | number | undefined) => ids.indexOf(Number(id)) + 1;
  const announcements: Announcements = {
    onDragStart: ({ active }) => t('admin.photos.arrange.dnd.start',
      { name: labelOf(active.id), position: positionOf(active.id), count: ids.length }),
    onDragOver: ({ active, over }) => (over
      ? t('admin.photos.arrange.dnd.over', { name: labelOf(active.id), position: positionOf(over.id), count: ids.length })
      : undefined),
    onDragEnd: ({ active, over }) => (over
      ? t('admin.photos.arrange.dnd.end', { name: labelOf(active.id), position: positionOf(over.id), count: ids.length })
      : undefined),
    onDragCancel: ({ active }) => t('admin.photos.arrange.dnd.cancel', { name: labelOf(active.id) }),
  };

  const close = async () => {
    if (saving) return;
    if (dirty && !(await confirm({
      message: t('admin.photos.arrange.discard'),
      confirmLabel: t('admin.photos.arrange.discardAction'),
    }))) return;
    setScope('');
    onClose();
  };

  // A photo was deleted while the dialog was open: load the list again and
  // keep the photographer's order for every photo that is still there; new
  // photos go last. The list stays unsaved, so they can check it and save.
  const reloadKeepingOrder = async () => {
    const list = await photosService.getEventPhotos(eventId, { sort: 'custom', ...filtersOf(scope) });
    const fresh = new Map(list.map((p) => [p.id, p]));
    const kept = photos.filter((p) => fresh.has(p.id)).map((p) => fresh.get(p.id) as AdminPhoto);
    const keptIds = new Set(kept.map((p) => p.id));
    setPhotos([...kept, ...list.filter((p) => !keptIds.has(p.id))]);
    setSavedIds(list.map((p) => p.id));
  };

  const save = async () => {
    setSaving(true);
    try {
      const result = await photosService.savePhotoOrder(eventId, ids, showDefaultBox && makeDefault);
      setSavedIds(ids);
      toast.success(t('admin.photos.arrange.saved'));
      onSaved(result);
    } catch (error) {
      const data = (error as SaveError)?.response?.data;
      if (data?.code === 'PHOTOS_NOT_IN_GALLERY') {
        try {
          await reloadKeepingOrder();
          toast.warning(t('admin.photos.arrange.changed'));
        } catch {
          toast.error(t('admin.photos.arrange.loadFailed'));
        }
      } else {
        toast.error(data?.error
          ? `${t('admin.photos.arrange.saveFailed')}: ${data.error}`
          : t('admin.photos.arrange.saveFailed'));
      }
    } finally {
      setSaving(false);
    }
  };

  const shownCategories = categories.filter((c) => !used || used.categories.has(Number(c.id)));
  const folderById = new Map(folders.map((f) => [f.id, f]));
  const shownFolders = folders
    .filter((f) => !used || used.folders.has(Number(f.id)))
    .map((f) => ({ id: f.id, label: folderPath(f, folderById) }))
    .sort((a, b) => a.label.localeCompare(b.label, undefined, { numeric: true }));
  // Photos of this category that are in another one too (issue 2742): the
  // gallery has one order, so moving them moves them there as well.
  const sharedCount = scope.startsWith('c')
    ? photos.filter((p) => categoriesOf(p).some((id) => `c${id}` !== scope)).length
    : 0;

  return (
    <Modal
      open={open}
      onClose={close}
      title={t('admin.photos.arrange.title')}
      description={t('admin.photos.arrange.help')}
      size="2xl"
      closeOnBackdrop={!dirty}
      footer={(
        <>
          {showDefaultBox && (
            <label className="mr-auto flex items-center gap-2 text-sm text-body" title={t('admin.photos.arrange.makeDefaultHelp')}>
              <input
                type="checkbox"
                className="w-4 h-4 text-accent rounded focus:ring-accent"
                checked={makeDefault}
                onChange={(e) => setMakeDefault(e.target.checked)}
                disabled={saving}
              />
              {t('admin.photos.arrange.makeDefault')}
            </label>
          )}
          <Button variant="outline" onClick={close} disabled={saving}>
            {t('common.cancel', 'Cancel')}
          </Button>
          <Button variant="primary" onClick={save} disabled={!dirty || saving} isLoading={saving}>
            {t('admin.photos.arrange.save')}
          </Button>
        </>
      )}
    >
      <div className="flex flex-wrap items-center gap-3 mb-4">
        <select
          value={scope}
          onChange={(e) => setScope(e.target.value)}
          disabled={dirty || saving}
          title={dirty ? t('admin.photos.arrange.saveFirst') : undefined}
          className="px-3 py-2 border border-line-strong rounded-lg bg-panel text-heading text-sm"
          aria-label={t('admin.photos.arrange.which')}
        >
          <option value="">{t('admin.photos.arrange.allPhotos')}</option>
          {shownCategories.length > 0 && (
            <optgroup label={t('admin.photos.arrange.categories')}>
              {shownCategories.map((c) => (
                <option key={c.id} value={`c${c.id}`}>{c.name}</option>
              ))}
            </optgroup>
          )}
          {shownFolders.length > 0 && (
            <optgroup label={t('admin.photos.arrange.folders')}>
              {used?.root && <option value="froot">{t('admin.photos.arrange.noFolder')}</option>}
              {shownFolders.map((f) => (
                <option key={f.id} value={`f${f.id}`}>{f.label}</option>
              ))}
            </optgroup>
          )}
        </select>
        <span className="text-sm text-muted">
          {t('admin.photos.arrange.count', { count: photos.length })}
        </span>
      </div>

      {!loading && sharedCount > 0 && (
        <Notice tone="info" size="sm" className="mb-4">
          {t('admin.photos.arrange.shared', { count: sharedCount })}
        </Notice>
      )}

      {loading ? (
        <p className="text-sm text-muted">{t('common.loading', 'Loading...')}</p>
      ) : photos.length === 0 ? (
        <p className="text-sm text-muted">{t('admin.photos.arrange.empty')}</p>
      ) : (
        <DndContext
          sensors={sensors}
          collisionDetection={closestCenter}
          onDragEnd={onDragEnd}
          accessibility={{
            announcements,
            screenReaderInstructions: { draggable: t('admin.photos.arrange.dnd.instructions') },
          }}
        >
          <SortableContext items={ids} strategy={rectSortingStrategy}>
            <ol className="grid grid-cols-3 sm:grid-cols-5 lg:grid-cols-8 gap-2" data-testid="arrange-grid">
              {photos.map((photo, index) => (
                <Tile key={photo.id} photo={photo} index={index} count={photos.length} onMove={move} />
              ))}
            </ol>
          </SortableContext>
        </DndContext>
      )}
    </Modal>
  );
};
