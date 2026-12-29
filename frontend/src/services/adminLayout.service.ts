import { api } from '../config/api';

export interface LayoutEntry {
  id: string;
  hidden?: boolean;
}

/** A saved arrangement. A part that is missing follows the next layout down. */
export interface AdminLayoutData {
  /** Main menu, pinned section pages included. */
  main?: LayoutEntry[];
  /** Pages inside a menu section, by section id. */
  sections?: Record<string, LayoutEntry[]>;
  dashboard?: LayoutEntry[];
}

export interface AdminLayouts {
  own: AdminLayoutData | null;
  /** The installation's, for admins without one of their own. */
  default: AdminLayoutData | null;
}

export type LayoutScope = 'own' | 'default';

const url = (scope: LayoutScope) => (scope === 'default' ? '/admin/ui-layout/default' : '/admin/ui-layout');

/** The admin's side menu and dashboard layout. Every write returns both layouts. */
export const adminLayoutService = {
  /** The menu waits for this one, so it gives up early: the built-in menu shows then. */
  async get(): Promise<AdminLayouts> {
    return (await api.get<AdminLayouts>('/admin/ui-layout', { timeout: 5000 })).data;
  },
  /** Replaces the lists that `layout` has; the others stay as stored. */
  async save(scope: LayoutScope, layout: AdminLayoutData): Promise<AdminLayouts> {
    return (await api.patch<AdminLayouts>(url(scope), layout)).data;
  },
  async reset(scope: LayoutScope): Promise<AdminLayouts> {
    return (await api.delete<AdminLayouts>(url(scope))).data;
  },
};
