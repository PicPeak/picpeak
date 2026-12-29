/**
 * Customize > Dashboard: the dashboard as named placeholders in its real
 * layout, sorted by drag, keyboard or buttons, next to the library of items
 * that are not on it. Both only hold what this admin can use.
 */
import React, { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  DndContext, DragOverlay, KeyboardSensor, PointerSensor, closestCenter, useSensor, useSensors, type UniqueIdentifier,
} from '@dnd-kit/core';
import { SortableContext, sortableKeyboardCoordinates, useSortable } from '@dnd-kit/sortable';
import { ArrowDown, ArrowUp, GripVertical, Plus, X } from 'lucide-react';
import { Button, Card, EmptyState } from '../../../components/common';
import { DashboardSections } from '../../../components/admin/adminLayout/DashboardSections';
import { moveEntry, setHidden, visibleItems } from '../../../components/admin/adminLayout/layout';
import { useAvailableDashboardItems, type DashboardItem } from '../../../components/admin/adminLayout/dashboardItems';
import type { LayoutEntry } from '../../../services/adminLayout.service';

const tileButton = 'inline-flex items-center justify-center w-9 h-9 rounded-md text-muted hover:text-body hover:bg-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent disabled:opacity-30 disabled:hover:bg-transparent';

/** Shown only while something is waiting (AdminDashboard). */
const CONDITIONAL = new Set(['awaiting-delivery', 'approvals']);

/** Tiles stay put while one is dragged: they differ in size, so sliding them around would mislead. */
const stayPut = () => null;

interface TileProps {
  item: DashboardItem;
  label: string;
  first: boolean;
  last: boolean;
  onStep: (step: -1 | 1) => void;
  onRemove: () => void;
}

const Tile: React.FC<TileProps> = ({ item, label, first, last, onStep, onRemove }) => {
  const { t } = useTranslation();
  const { attributes, listeners, setNodeRef, setActivatorNodeRef, isDragging, isOver } = useSortable({ id: item.id });
  return (
    <div
      ref={setNodeRef}
      data-item={item.id}
      className={`h-full flex flex-wrap items-center content-between gap-x-2 gap-y-1 rounded-xl border bg-panel p-3 ${isDragging ? 'opacity-40' : ''} ${isOver && !isDragging ? 'border-accent ring-2 ring-accent' : 'border-line'}`}
    >
      <div className="flex-[1_1_8rem] flex items-start gap-2">
        <item.icon className="w-5 h-5 shrink-0 text-muted" aria-hidden="true" />
        <div className="min-w-0">
          <p className="text-sm font-medium text-heading break-words">{label}</p>
          {CONDITIONAL.has(item.id) && (
            <p className="text-xs text-muted">{t('adminLayout.conditional', 'Only shown when something is waiting')}</p>
          )}
        </div>
      </div>
      <div className="-ml-2 flex items-center">
        <button
          type="button"
          ref={setActivatorNodeRef}
          className={`${tileButton} cursor-grab touch-none`}
          aria-label={t('website.list.drag', 'Move “{{name}}” (drag, or Space then arrow keys)', { name: label }) as string}
          {...attributes}
          {...listeners}
        >
          <GripVertical className="w-4 h-4" aria-hidden="true" />
        </button>
        <button type="button" className={tileButton} data-step={-1} disabled={first} onClick={() => onStep(-1)}
          aria-label={t('website.list.moveUp', 'Move “{{name}}” up', { name: label }) as string}>
          <ArrowUp className="w-4 h-4" aria-hidden="true" />
        </button>
        <button type="button" className={tileButton} data-step={1} disabled={last} onClick={() => onStep(1)}
          aria-label={t('website.list.moveDown', 'Move “{{name}}” down', { name: label }) as string}>
          <ArrowDown className="w-4 h-4" aria-hidden="true" />
        </button>
        <button type="button" className={tileButton} data-remove onClick={onRemove}
          title={t('adminLayout.remove', 'Remove from the dashboard') as string}
          aria-label={t('adminLayout.removeItem', 'Remove “{{name}}” from the dashboard', { name: label }) as string}>
          <X className="w-4 h-4" aria-hidden="true" />
        </button>
      </div>
    </div>
  );
};

interface DashboardEditorProps {
  entries: LayoutEntry[];
  onChange: (entries: LayoutEntry[]) => void;
}

export const DashboardEditor: React.FC<DashboardEditorProps> = ({ entries, onChange }) => {
  const { t } = useTranslation();
  const available = useAvailableDashboardItems();
  const shown = visibleItems(available, (item) => item.id, entries);
  const library = available.filter((item) => !shown.includes(item));
  const label = (item: DashboardItem) => t(item.labelKey, item.label) as string;
  const nameOf = (id: UniqueIdentifier) => {
    const item = available.find((i) => i.id === id);
    return item ? label(item) : '';
  };
  const position = (id: UniqueIdentifier) => ({ name: nameOf(id), position: shown.findIndex((i) => i.id === id) + 1, total: shown.length });

  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 4 } }),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }),
  );
  const [dragged, setDragged] = useState<DashboardItem | null>(null);

  // Adding, removing and moving can take the button that was pressed away: the
  // focus goes on to the same item at its new place. On a phone the library is
  // above the tiles, and removing one must not scroll up to it.
  const root = useRef<HTMLDivElement>(null);
  const [focusOn, setFocusOn] = useState<{ id: string; step?: -1 | 1 } | null>(null);
  useEffect(() => {
    if (!focusOn) return;
    const { id, step } = focusOn;
    const find = (selector: string) => root.current?.querySelector<HTMLElement>(selector);
    (step
      // The same arrow again, or the other one at the end of the list.
      ? find(`[data-item="${id}"] [data-step="${step}"]:not(:disabled)`) ?? find(`[data-item="${id}"] [data-step]:not(:disabled)`)
      : find(`[data-add="${id}"], [data-item="${id}"] [data-remove]`))?.focus({ preventScroll: !step });
    setFocusOn(null);
  }, [focusOn]);
  const show = (id: string, on: boolean) => {
    onChange(setHidden(entries, id, !on));
    setFocusOn({ id });
  };

  return (
    <div ref={root} className="flex flex-col gap-6 xl:grid xl:grid-cols-[minmax(0,1fr)_18rem] xl:items-start">
      <Card padding="md" className="xl:order-last xl:sticky xl:top-4">
        <h2 className="text-lg font-semibold text-heading">{t('adminLayout.library', 'Add items')}</h2>
        {library.length === 0 ? (
          <p className="mt-1 text-sm text-soft">{t('adminLayout.libraryEmpty', 'Everything you can use is on your dashboard. Items you remove are kept here.')}</p>
        ) : (
          <ul className="mt-3 space-y-1.5">
            {library.map((item) => (
              <li key={item.id} className="flex items-center gap-2 rounded-lg border border-line px-3 py-1.5">
                <item.icon className="w-5 h-5 shrink-0 text-muted" aria-hidden="true" />
                <span className="flex-1 min-w-0 text-sm text-heading break-words">{label(item)}</span>
                <Button
                  variant="outline" size="icon-sm" data-add={item.id} onClick={() => show(item.id, true)}
                  aria-label={t('adminLayout.addItem', 'Add “{{name}}” to the dashboard', { name: label(item) }) as string}
                >
                  <Plus className="w-4 h-4" />
                </Button>
              </li>
            ))}
          </ul>
        )}
      </Card>

      {shown.length === 0 ? (
        <EmptyState
          title={t('adminLayout.dashboardEmpty', 'Nothing on your dashboard right now')}
          description={t('adminLayout.dashboardEmptyHint', 'Choose what you want to see here.')}
        />
      ) : (
        <DndContext
          sensors={sensors}
          collisionDetection={closestCenter}
          onDragStart={({ active }) => setDragged(shown.find((item) => item.id === active.id) ?? null)}
          onDragCancel={() => setDragged(null)}
          onDragEnd={({ active, over }) => {
            setDragged(null);
            if (over && active.id !== over.id) onChange(moveEntry(entries, String(active.id), String(over.id)));
          }}
          accessibility={{
            screenReaderInstructions: {
              draggable: t('website.list.dragInstructions',
                'To move an item, press Space or Enter, move it with the arrow keys, and press Space or Enter again to drop it. Press Escape to cancel.') as string,
            },
            announcements: {
              onDragStart: ({ active }) => t('adminLayout.dnd.picked', '“{{name}}” picked up, position {{position}} of {{total}}.', position(active.id)) as string,
              onDragOver: ({ active, over }) => (over
                ? t('adminLayout.dnd.over', '“{{name}}” over position {{position}} of {{total}}.', { ...position(over.id), name: nameOf(active.id) }) as string
                : undefined),
              onDragEnd: ({ active, over }) => (over
                ? t('adminLayout.dnd.dropped', '“{{name}}” dropped at position {{position}} of {{total}}.', { ...position(over.id), name: nameOf(active.id) }) as string
                : undefined),
              onDragCancel: ({ active }) => t('adminLayout.dnd.cancelled', 'Move cancelled, “{{name}}” is back in its place.', { name: nameOf(active.id) }) as string,
            },
          }}
        >
          <SortableContext items={shown.map((item) => item.id)} strategy={stayPut}>
            <DashboardSections
              items={shown}
              renderItem={(item) => {
                const index = shown.indexOf(item);
                return (
                  <Tile
                    item={item}
                    label={label(item)}
                    first={index === 0}
                    last={index === shown.length - 1}
                    onStep={(step) => {
                      onChange(moveEntry(entries, item.id, shown[index + step].id));
                      setFocusOn({ id: item.id, step });
                    }}
                    onRemove={() => show(item.id, false)}
                  />
                );
              }}
            />
          </SortableContext>
          <DragOverlay>
            {dragged && (
              <div className="flex items-center gap-2 rounded-xl border border-accent bg-panel p-3 shadow-lg">
                <dragged.icon className="w-5 h-5 text-muted" />
                <span className="text-sm font-medium text-heading">{label(dragged)}</span>
              </div>
            )}
          </DragOverlay>
        </DndContext>
      )}
    </div>
  );
};
