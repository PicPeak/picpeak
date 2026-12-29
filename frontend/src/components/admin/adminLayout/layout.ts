/**
 * Saved menu and dashboard layouts, merged with the items this version has.
 *
 * A saved list is only ever a wish about order and visibility: an item it
 * does not name (new in a later version, or switched on since) still shows,
 * at its built-in place, and one that is unknown or out of reach here is
 * kept but not rendered, so it is back where it was when it returns.
 */
import type { LucideIcon } from 'lucide-react';
import type { AdminLayoutData, AdminLayouts, LayoutEntry, LayoutScope } from '../../../services/adminLayout.service';

/** The page where an admin arranges their menu and dashboard. */
export const CUSTOMIZE_PATH = '/admin/customize';

/** The menu sections whose pages can be arranged and pinned, by entry id. */
export const PAGE_SECTIONS = ['sharing', 'clients', 'accounting', 'automation'] as const;
export type PageSection = typeof PAGE_SECTIONS[number];

export interface SectionPage {
  key: string;
  to: string;
  label: string;
  icon: LucideIcon;
}

/** The one menu entry nobody can hide: the way back to every switch. */
export const ALWAYS_VISIBLE = 'settings';

const PIN = /^page:([^.]+)\.(.+)$/;
/** The main-menu id of a section page pinned there. */
export const pinId = (section: string, page: string) => `page:${section}.${page}`;
export function parsePin(id: string): { section: string; page: string } | null {
  const match = PIN.exec(id);
  return match ? { section: match[1], page: match[2] } : null;
}

/**
 * The full list for `known` items (in built-in order). `saved` decides; an
 * item it does not name follows its built-in predecessor and takes its
 * visibility from `fallback`.
 */
export function mergeEntries(
  known: readonly string[],
  saved: LayoutEntry[] | undefined,
  fallback?: LayoutEntry[],
): LayoutEntry[] {
  const result = [...(saved ?? fallback ?? [])];
  known.forEach((id, index) => {
    if (result.some((entry) => entry.id === id)) return;
    let at = 0;
    for (let i = index - 1; i >= 0; i--) {
      const before = result.findIndex((entry) => entry.id === known[i]);
      if (before >= 0) { at = before + 1; break; }
    }
    const hidden = fallback?.find((entry) => entry.id === id)?.hidden;
    result.splice(at, 0, hidden ? { id, hidden } : { id });
  });
  return result.map((entry) => (entry.id === ALWAYS_VISIBLE && entry.hidden ? { id: entry.id } : entry));
}

/** The items to show, in order. */
export function visibleItems<T>(items: readonly T[], idOf: (item: T) => string, entries: LayoutEntry[]): T[] {
  const byId = new Map(items.map((item) => [idOf(item), item]));
  return entries.flatMap((entry) => {
    const item = entry.hidden ? undefined : byId.get(entry.id);
    return item ? [item] : [];
  });
}

/** Move an entry to where another one is; the ones not on screen keep their neighbours. */
export function moveEntry(entries: LayoutEntry[], id: string, overId: string): LayoutEntry[] {
  const from = entries.findIndex((entry) => entry.id === id);
  const to = entries.findIndex((entry) => entry.id === overId);
  if (from < 0 || to < 0 || from === to) return entries;
  const next = [...entries];
  next.splice(to, 0, ...next.splice(from, 1));
  return next;
}

export function setHidden(entries: LayoutEntry[], id: string, hidden: boolean): LayoutEntry[] {
  return entries.map((entry) => (entry.id !== id ? entry : hidden ? { id, hidden } : { id }));
}

/** Pin a section page to the main menu, right below its section; or take the pin out. */
export function togglePin(main: LayoutEntry[], section: string, page: string): LayoutEntry[] {
  const id = pinId(section, page);
  if (main.some((entry) => entry.id === id)) return main.filter((entry) => entry.id !== id);
  const next = [...main];
  next.splice(main.findIndex((entry) => entry.id === section) + 1, 0, { id });
  return next;
}

export interface LayoutLists {
  main: LayoutEntry[];
  sections: Record<string, LayoutEntry[]>;
  dashboard: LayoutEntry[];
}

export interface KnownItems {
  main: string[];
  sections: Record<string, string[]>;
  dashboard: string[];
}

/** Every list as the given scope shows it. */
export function resolveLayout(known: KnownItems, layouts: AdminLayouts, scope: LayoutScope = 'own'): LayoutLists {
  const saved = scope === 'own' ? layouts.own : layouts.default;
  const fallback = scope === 'own' ? layouts.default : null;
  return {
    main: mergeEntries(known.main, saved?.main, fallback?.main),
    sections: Object.fromEntries(Object.entries(known.sections).map(([key, ids]) => [
      key, mergeEntries(ids, saved?.sections?.[key], fallback?.sections?.[key]),
    ])),
    dashboard: mergeEntries(known.dashboard, saved?.dashboard, fallback?.dashboard),
  };
}

export const sameEntries = (a: LayoutEntry[], b: LayoutEntry[]) => JSON.stringify(a) === JSON.stringify(b);

/** The lists as edited: `edits` replaces the ones it has. */
export function applyEdits(lists: LayoutLists, edits: AdminLayoutData | null): LayoutLists {
  return {
    main: edits?.main ?? lists.main,
    sections: { ...lists.sections, ...edits?.sections },
    dashboard: edits?.dashboard ?? lists.dashboard,
  };
}

/**
 * What to save: the lists that differ, null for none. The server keeps the
 * rest as stored, so an admin who only rearranged the menu keeps following
 * the default dashboard, and two people editing different lists both win.
 */
export function changedLayout(before: LayoutLists, after: LayoutLists): AdminLayoutData | null {
  const next: AdminLayoutData = {};
  if (!sameEntries(before.main, after.main)) next.main = after.main;
  if (!sameEntries(before.dashboard, after.dashboard)) next.dashboard = after.dashboard;
  for (const [key, list] of Object.entries(after.sections)) {
    if (!sameEntries(before.sections[key] ?? [], list)) next.sections = { ...next.sections, [key]: list };
  }
  return Object.keys(next).length > 0 ? next : null;
}
