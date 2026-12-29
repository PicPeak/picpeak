/**
 * Customize > Menu: the main menu and the pages of each section, sorted by
 * drag, keyboard or buttons, and hidden with the eye. Pages stay in their
 * section; the pin puts one in the main menu as well.
 */
import React from 'react';
import { useTranslation } from 'react-i18next';
import { Eye, EyeOff, Lock, Pin } from 'lucide-react';
import { Card } from '../../../components/common';
import { SortableList } from '../../../features/website/SortableList';
import {
  ALWAYS_VISIBLE, PAGE_SECTIONS, moveEntry, pinId, setHidden, togglePin, type LayoutLists,
} from '../../../components/admin/adminLayout/layout';
import type { useReachableMenu } from '../../../components/admin/adminLayout/useAdminMenu';
import type { LayoutEntry } from '../../../services/adminLayout.service';

interface Row {
  id: string;
  label: string;
  /** Under the label: where a pinned page is from, or what hiding did. */
  note?: string;
  icon: React.ComponentType<{ className?: string }>;
  hidden: boolean;
  actions: React.ReactNode;
}

const actionButton = 'inline-flex items-center justify-center w-9 h-9 rounded-md hover:bg-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent';
const quiet = 'text-muted hover:text-body';

const Rows: React.FC<{ rows: Row[]; entries: LayoutEntry[]; onChange: (entries: LayoutEntry[]) => void }> = ({ rows, entries, onChange }) => (
  <SortableList
    items={rows}
    getId={(row) => row.id}
    getLabel={(row) => row.label}
    onMove={(from, to) => onChange(moveEntry(entries, rows[from].id, rows[to].id))}
    renderItem={(row) => (
      // On a phone the actions go below a name that needs the width.
      <div className="flex flex-wrap items-center gap-x-2">
        <span className="flex-auto flex items-center gap-2">
          <row.icon className={`w-5 h-5 shrink-0 ${row.hidden ? 'text-faint' : 'text-muted'}`} />
          <span className="min-w-0">
            <span className={`block text-sm font-medium break-words ${row.hidden ? 'text-muted line-through' : 'text-heading'}`}>{row.label}</span>
            {row.note && <span className="block text-xs text-muted">{row.note}</span>}
          </span>
        </span>
        <span className="ml-auto flex items-center">{row.actions}</span>
      </div>
    )}
  />
);

interface MenuEditorProps {
  menu: ReturnType<typeof useReachableMenu>;
  lists: LayoutLists;
  onChange: (lists: LayoutLists) => void;
}

export const MenuEditor: React.FC<MenuEditorProps> = ({ menu, lists, onChange }) => {
  const { t } = useTranslation();

  const eye = (label: string, hidden: boolean, toggle: () => void) => (
    <button
      type="button"
      className={`${actionButton} ${quiet}`}
      aria-pressed={!hidden}
      aria-label={t('adminLayout.showItem', 'Show “{{name}}”', { name: label }) as string}
      title={(hidden ? t('adminLayout.show', 'Show') : t('adminLayout.hide', 'Hide')) as string}
      onClick={toggle}
    >
      {hidden ? <EyeOff className="w-4 h-4" aria-hidden="true" /> : <Eye className="w-4 h-4" aria-hidden="true" />}
    </button>
  );
  const pin = (label: string, pinned: boolean, toggle: () => void) => (
    <button
      type="button"
      className={`${actionButton} ${pinned ? 'text-accent' : quiet}`}
      aria-pressed={pinned}
      aria-label={t('adminLayout.pinItem', 'Pin “{{name}}” to the main menu', { name: label }) as string}
      title={(pinned ? t('adminLayout.unpin', 'Remove from the main menu') : t('adminLayout.pin', 'Pin to the main menu')) as string}
      onClick={toggle}
    >
      <Pin className={`w-4 h-4 ${pinned ? 'fill-current' : ''}`} aria-hidden="true" />
    </button>
  );

  const setMain = (main: LayoutEntry[]) => onChange({ ...lists, main });
  const setSection = (key: string, list: LayoutEntry[]) => onChange({ ...lists, sections: { ...lists.sections, [key]: list } });
  const isHidden = (list: LayoutEntry[], id: string) => !!list.find((entry) => entry.id === id)?.hidden;
  const allHidden = (section: string) => {
    const pages = menu.pages[section as keyof typeof menu.pages] ?? [];
    return pages.length > 0 && pages.every((page) => isHidden(lists.sections[section] ?? [], page.key));
  };

  const mainRows = lists.main.flatMap((entry): Row[] => {
    const item = menu.menuItem(entry.id);
    if (!item) return [];
    const section = t(item.entry.nameKey) as string;
    if (item.page) {
      const { label, icon } = item.page;
      return [{
        id: entry.id, label, icon, hidden: false, note: section,
        actions: pin(label, true, () => setMain(togglePin(lists.main, item.entry.id, item.page!.key))),
      }];
    }
    const hidden = !!entry.hidden;
    return [{
      id: entry.id, label: section, icon: item.entry.icon, hidden,
      note: !hidden && allHidden(entry.id) ? t('adminLayout.sectionEmpty', 'Not shown: all its pages are hidden') as string : undefined,
      actions: entry.id === ALWAYS_VISIBLE
        ? (
          <span className="inline-flex items-center justify-center w-9 h-9 text-faint" title={t('adminLayout.alwaysShown', 'Always shown') as string}>
            <Lock className="w-4 h-4" aria-hidden="true" />
            <span className="sr-only">{t('adminLayout.alwaysShown', 'Always shown')}</span>
          </span>
        )
        : eye(section, hidden, () => setMain(setHidden(lists.main, entry.id, !hidden))),
    }];
  });

  const sections = PAGE_SECTIONS.flatMap((key) => {
    const list = lists.sections[key] ?? [];
    const rows = list.flatMap((entry): Row[] => {
      const page = menu.pages[key].find((p) => p.key === entry.id);
      if (!page) return [];
      const hidden = !!entry.hidden;
      return [{
        id: entry.id, label: page.label, icon: page.icon, hidden,
        actions: (
          <>
            {pin(page.label, lists.main.some((e) => e.id === pinId(key, page.key)), () => setMain(togglePin(lists.main, key, page.key)))}
            {eye(page.label, hidden, () => setSection(key, setHidden(list, entry.id, !hidden)))}
          </>
        ),
      }];
    });
    const entry = menu.entries.find((item) => item.id === key);
    return rows.length > 0 && entry ? [{ key, title: t(entry.nameKey) as string, list, rows }] : [];
  });

  return (
    <div className="grid grid-cols-1 gap-6 lg:grid-cols-2 items-start">
      <Card padding="md">
        <h2 className="text-lg font-semibold text-heading">{t('adminLayout.mainMenu', 'Main menu')}</h2>
        <p className="mt-1 mb-4 text-sm text-soft">{t('adminLayout.mainMenuHint', 'Drag to sort, use the eye to hide. A hidden page still opens from search and from links.')}</p>
        <Rows rows={mainRows} entries={lists.main} onChange={setMain} />
      </Card>
      {sections.length > 0 && (
        <Card padding="md">
          <h2 className="text-lg font-semibold text-heading">{t('adminLayout.sections', 'Pages in each section')}</h2>
          <p className="mt-1 text-sm text-soft">{t('adminLayout.sectionsHint', 'A section opens on its topmost page. Pin a page to have it in the main menu as well.')}</p>
          {sections.map((section) => (
            <section key={section.key} className="mt-5" aria-labelledby={`section-${section.key}`}>
              <h3 id={`section-${section.key}`} className="mb-2 text-sm font-semibold text-heading">{section.title}</h3>
              <Rows rows={section.rows} entries={section.list} onChange={(list) => setSection(section.key, list)} />
            </section>
          ))}
        </Card>
      )}
    </div>
  );
};
