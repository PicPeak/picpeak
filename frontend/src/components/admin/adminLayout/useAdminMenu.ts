/**
 * The side menu this admin gets: the declared entries and section pages they
 * can reach, in the order and with the visibility their layout says.
 */
import { useFeatureFlags } from '../../../contexts/FeatureFlagsContext';
import { usePermissions } from '../../../contexts/PermissionsContext';
import { useSettingsNavGroups } from '../../../features/settings/settingsNav';
import { adminNavigation, navItemAllowed, type NavItem } from '../adminNavigation';
import { useSharingNavItems } from '../sharingNav';
import { useClientsNavItems } from '../ClientsLayout';
import { useAccountingNavItems } from '../AccountingLayout';
import { useAutomationNavItems } from '../AutomationLayout';
import { PAGE_SECTIONS, mergeEntries, parsePin, visibleItems, type PageSection, type SectionPage } from './layout';
import { useStoredLayouts } from './useStoredLayouts';

export interface MainMenuItem {
  /** The layout id: the entry's, or the pin's. */
  id: string;
  entry: NavItem;
  /** Set for a pinned page; `entry` is then the section it is from. */
  page?: SectionPage;
}

/** The entries and pages this admin can reach, in built-in order. */
export function useReachableMenu() {
  const { flags } = useFeatureFlags();
  const { hasPermission } = usePermissions();
  const settingsGroups = useSettingsNavGroups();
  const pages: Record<PageSection, SectionPage[]> = {
    sharing: useSharingNavItems(),
    clients: useClientsNavItems(),
    accounting: useAccountingNavItems(),
    automation: useAutomationNavItems(),
  };

  // A section entry follows what is actually inside the section. The Sharing
  // and Automation hooks already apply that section's flags AND permissions,
  // so asking them for a count is both the narrowest correct gate and the one
  // that cannot drift from the section's contents — the failure this
  // replaces is an entry that opens an empty section (or, worse, a page the
  // backend then 403s). Settings needs it because its tabs accept narrower
  // permissions than `settings.view`. Clients and Accounting keep the declared
  // permission/flag gating.
  const entries = adminNavigation.filter((item) => {
    if (item.id === 'settings') return settingsGroups.length > 0;
    if (item.id === 'sharing' || item.id === 'automation') return pages[item.id].length > 0;
    return navItemAllowed(item, hasPermission, flags);
  });
  // Clients' and Accounting's pages lean on the section entry for the
  // section's own permission: without the entry, none of them is offered.
  for (const key of PAGE_SECTIONS) {
    if (!entries.some((item) => item.id === key)) pages[key] = [];
  }

  /** Resolve a main-menu id to its entry or pinned page, if reachable. */
  const menuItem = (id: string): MainMenuItem | null => {
    const pin = parsePin(id);
    const entry = entries.find((item) => item.id === (pin ? pin.section : id));
    if (!entry) return null;
    if (!pin) return { id, entry };
    const page = pages[pin.section as PageSection]?.find((p) => p.key === pin.page);
    return page ? { id, entry, page } : null;
  };

  return { entries, pages, menuItem };
}

export function useAdminMenu() {
  const { entries, pages, menuItem } = useReachableMenu();
  const { layouts, isPending } = useStoredLayouts();

  const shownPages = {} as Record<PageSection, SectionPage[]>;
  for (const key of PAGE_SECTIONS) {
    const ids = pages[key].map((page) => page.key);
    shownPages[key] = visibleItems(pages[key], (page) => page.key,
      mergeEntries(ids, layouts.own?.sections?.[key], layouts.default?.sections?.[key]));
  }
  /** All of a section's pages are hidden: its entry would open an empty list. */
  const emptied = (id: string) => pages[id as PageSection]?.length > 0 && shownPages[id as PageSection].length === 0;

  const main = mergeEntries(entries.map((item) => item.id), layouts.own?.main, layouts.default?.main)
    .flatMap((entry) => {
      const item = entry.hidden ? null : menuItem(entry.id);
      return item && (item.page || !emptied(item.id)) ? [item] : [];
    });

  return { main, pages, shownPages, emptied, isPending };
}
