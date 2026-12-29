/**
 * The admin's main menu, declared once: the sidebar renders it, the Settings
 * preview and the command palette read it, and the saved layouts order it.
 */
import type React from 'react';
import { Briefcase, Landmark, LayoutDashboard, Mail, Settings, Share2, Workflow } from 'lucide-react';
import type { useFeatureFlags, FeatureKey } from '../../contexts/FeatureFlagsContext';
import { SETTINGS_PATH } from '../../features/settings/settingsNav';
import { SHARING_PATHS } from './sharingNav';

export interface NavItem {
  /** Stable: saved in the admins' menu layouts (adminLayout/layout.ts). */
  id: string;
  nameKey: string;
  href: string;
  icon: React.ComponentType<{ className?: string }>;
  permission?: string | false;
  /** Single required flag — entry hidden when this is false. */
  featureFlag?: FeatureKey;
  /**
   * "At least one of these must be on" — used by the Clients section
   * to hide the sidebar entry when the parent flag is on but no
   * child sub-feature is enabled. Empty arrays are treated as no
   * constraint.
   */
  featureFlagsAny?: FeatureKey[];
  /**
   * Alternative permissions, any ONE of which reveals the entry. For a
   * section whose sub-features are gated independently server-side — Clients
   * hosts both customer accounts and newsletters, and the backend supports a
   * role holding `newsletters.view` without `customers.view` (#1264).
   */
  permissionAny?: string[];
}

// Sidebar shape after the Settings reorg (#feature-flags-settings-reorg)
// and the navigation cleanup that followed it.
//
// Removed (now live as Settings tabs, with redirects from the old
// top-level paths so bookmarks keep working):
//   /admin/email, /admin/branding, /admin/event-types, /admin/backup,
//   /admin/cms, /admin/users, /admin/system-health.
//
// Folded into sections (same: redirects kept):
//   /admin/archives  → Events section
//   /admin/transfers → Sharing section (same URL, new home)
//   /admin/workflows → Automation section
//
// What is left is eight entries, of which four disappear entirely on an
// install with the matching features off.
//
// Feature-gated (only render when the corresponding feature flag is on):
//   Analytics  → flags.analytics
//   Messages   → flags.messaging
//   Automation → flags.workflows | flags.reminderEmails
// Exported so Settings → Features can render its "Sidebar preview" against
// the same declaration the real sidebar uses (it used to keep a second,
// hand-maintained array that only knew about 2 of the feature gates).
//
// Section entries (Sharing, Automation, Settings) carry their
// FLAGS here — the preview reads them and applies nothing else — but no
// permission fields. Their visibility is decided in the sidebar by asking the
// section's own nav hook whether it has anything to show, which cannot drift
// from what is inside the way a duplicated permission list can.
export const adminNavigation: NavItem[] = [
  { id: 'dashboard', nameKey: 'navigation.dashboard', href: '/admin/dashboard', icon: LayoutDashboard, permission: false },
  // Sharing section — the galleries, the archived ones, PicTransfer, the
  // public website and analytics (sharingNav.ts).
  { id: 'sharing', nameKey: 'navigation.sharing',   href: '/admin/events',    icon: Share2 },
  // Messages is a single page, so it stays a plain entry. It briefly shared a
  // "Communication" section with PicTransfer; sending files is not messaging,
  // and a section wrapping one page is worse than the page itself.
  {
    id: 'messages', nameKey: 'navigation.messages', href: '/admin/messages', icon: Mail,
    permission: 'email.view', featureFlag: 'messaging',
  },
  // Clients section (#354 follow-up) — admin-side surface for the
  // CRM-area sub-features. Today this entry leads to /admin/clients
  // which renders a Settings-style sub-nav with one item (Accounts).
  // When calendar / quotes / bills / messaging ship they slot in as
  // additional sub-nav items inside ClientsLayout without needing
  // their own top-level sidebar entry.
  //
  // Gate uses the parent `clients` flag (master). The Accounts page
  // itself is independently gated by `customerPortal` inside the
  // route tree — that nested check is invisible from here.
  //
  // `permission: 'customers.view'` is the only Clients-area
  // permission today; future sub-features (booking, billing) get
  // their own permission keys and the gate here grows into an OR.
  {
    id: 'clients', nameKey: 'navigation.clients', href: '/admin/clients', icon: Briefcase,
    // Any of these opens the section; each sub-page is gated on its own
    // permission once inside.
    permissionAny: ['customers.view', 'newsletters.view'],
    featureFlag: 'clients',
    // Hide the entry when the parent is on but no sub-feature is —
    // there's nothing inside ClientsLayout to link to. Mirror the same
    // set used to derive the parent `clients` flag in
    // FeatureFlagsContext (see clientsDependsOn) so the two checks
    // can't disagree: any sub-feature on lights up the entry, all off
    // hides it. Future siblings (e.g. `messaging`) get appended here
    // AND in the context derivation.
    // taxReport intentionally excluded — Tax moved to the Accounting section
    // and is not a Clients sub-nav item, so it must not reveal Clients (would
    // open an empty ClientsLayout). Mirrors the context's `clients` derivation.
    featureFlagsAny: [
      'customerPortal', 'crmDevelopment', 'quotes', 'bills',
      'hoursLogging', 'contracts', 'calendar', 'projects',
      // #1264 — newsletters is a Clients child and must light up the entry,
      // or a newsletter-only install has no way into the section.
      'newsletters',
      'customerGifts',
    ],
  },
  // Accounting section (migration 122) — inbound supplier invoices,
  // expenses + re-bill, and the tax report (which relocates here from
  // the CRM sub-nav when `accounting` is on). Gated by the `accounting`
  // master flag; the sub-pages inside AccountingLayout are each
  // independently feature-gated.
  {
    id: 'accounting', nameKey: 'navigation.accounting', href: '/admin/accounting', icon: Landmark,
    permission: 'accounting.view',
    featureFlag: 'accounting',
  },
  // Automation section — the workflow engine plus the reminder email
  // templates it sends (which came here from Settings).
  {
    id: 'automation', nameKey: 'navigation.automation', href: '/admin/automation', icon: Workflow,
    featureFlagsAny: ['workflows', 'reminderEmails'],
  },
  { id: 'settings', nameKey: 'navigation.settings',  href: '/admin/settings',  icon: Settings },
];

/**
 * Main-menu entries that open a section rather than a page.
 *
 * The sidebar decides these from the section's own contents and the command
 * palette indexes their sub-pages instead of the entry, so both need the same
 * list — and a section added to one but not the other would be indexed through
 * `navItemAllowed`, which returns true for everyone because a section entry
 * carries no permission of its own.
 */
export const SECTION_PATHS: readonly string[] = [
  SETTINGS_PATH, ...SHARING_PATHS,
  '/admin/automation', '/admin/clients', '/admin/accounting',
];

/**
 * Does this main-menu entry pass its declared permission and feature gates?
 *
 * Exported because the command palette indexes the same menu and must not
 * offer a destination the sidebar hides. Section entries are NOT decided here
 * — their visibility follows what is inside the section (see
 * `useReachableMenu`), which is narrower and cannot drift.
 */
export function navItemAllowed(
  item: NavItem,
  hasPermission: (p: string) => boolean,
  flags: ReturnType<typeof useFeatureFlags>['flags'],
): boolean {
  if (item.permission && !hasPermission(item.permission as string)) return false;
  if (item.permissionAny?.length
    && !item.permissionAny.some((p) => hasPermission(p))) return false;
  if (item.featureFlag && !flags[item.featureFlag]) return false;
  // featureFlagsAny: entry is hidden when none of the listed
  // sub-flags are on, even if the parent flag IS on. Used by
  // the Clients section so the sidebar entry only appears when
  // there's at least one sub-feature it can link to.
  if (item.featureFlagsAny && item.featureFlagsAny.length > 0
      && !item.featureFlagsAny.some((k) => flags[k])) {
    return false;
  }
  return true;
}
