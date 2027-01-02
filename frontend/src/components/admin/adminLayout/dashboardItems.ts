/**
 * Everything the dashboard can show, in its built-in order. This list is the
 * library an admin adds from (Customize > Dashboard).
 *
 * To add a tile: an entry here, and its content in AdminDashboard's
 * `renderItem`. It then appears for everyone at its place in this list,
 * admins with a saved layout included. Never rename or reuse an id: saved
 * layouts and migration 419 name them.
 *
 * `available` mirrors the gate of the endpoint behind the tile. An item that
 * is not available is not offered and never rendered.
 */
import {
  AlertTriangle, Archive, BarChart3, Calendar, CalendarClock, Clock, Download, Eye, FileText, FolderKanban, HardDrive, Heart, Image, Inbox,
  Receipt, Sparkles, TrendingUp, Wallet, type LucideIcon,
} from 'lucide-react';
import { useFeatureFlags, type FeatureFlags } from '../../../contexts/FeatureFlagsContext';
import { usePermissions } from '../../../contexts/PermissionsContext';
import { mergeEntries, visibleItems } from './layout';
import { useAccessPending } from './useSectionLanding';
import { useStoredLayouts } from './useStoredLayouts';

/**
 * How wide an item is, and which neighbours it shares a row with:
 * `stat` a quarter; `wide` the full width; `main` and `side` two thirds and
 * one third next to each other; `crm-tile` and `crm-block` a quarter and the
 * full width under the "CRM overview" heading.
 */
export type DashboardLane = 'stat' | 'wide' | 'main' | 'side' | 'crm-tile' | 'crm-block';

interface Access {
  flags: FeatureFlags;
  can: (permission: string) => boolean;
  isSuperAdmin: boolean;
}

export interface DashboardItem {
  id: string;
  labelKey: string;
  /** English fallback, as in en.json. */
  label: string;
  icon: LucideIcon;
  lane: DashboardLane;
  available: (access: Access) => boolean;
}

const analytics = ({ can }: Access) => can('analytics.view');
const galleries = ({ can }: Access) => can('events.view');
const invoices = ({ flags, can }: Access) => flags.clients && flags.bills && can('bills.view');

export const DASHBOARD_ITEMS: DashboardItem[] = [
  { id: 'stat-active', labelKey: 'admin.activeEvents', label: 'Active Galleries', icon: Calendar, lane: 'stat', available: analytics },
  { id: 'stat-expiring', labelKey: 'admin.expiringSoon', label: 'Expiring Soon', icon: AlertTriangle, lane: 'stat', available: analytics },
  { id: 'stat-photos', labelKey: 'admin.totalPhotos', label: 'Total Photos', icon: Image, lane: 'stat', available: analytics },
  { id: 'stat-storage', labelKey: 'admin.storageUsed', label: 'Storage Used', icon: HardDrive, lane: 'stat', available: analytics },
  { id: 'stat-views', labelKey: 'admin.totalViews', label: 'Total Views', icon: Eye, lane: 'stat', available: analytics },
  { id: 'stat-downloads', labelKey: 'admin.downloads', label: 'Downloads', icon: Download, lane: 'stat', available: analytics },
  { id: 'stat-archived', labelKey: 'admin.archivedEvents', label: 'Archived Galleries', icon: Archive, lane: 'stat', available: analytics },
  { id: 'stat-health', labelKey: 'admin.systemHealth', label: 'System Health', icon: Heart, lane: 'stat', available: ({ can }) => can('settings.view') },
  {
    id: 'projects', labelKey: 'projects.dashboard.title', label: 'Projects', icon: FolderKanban, lane: 'wide',
    available: ({ flags, can }) => flags.clients && flags.projects && can('events.view'),
  },
  { id: 'expiring', labelKey: 'admin.eventsExpiringSoon', label: 'Galleries Expiring Soon', icon: AlertTriangle, lane: 'main', available: galleries },
  { id: 'awaiting-delivery', labelKey: 'events.delivery.awaitingFilter', label: 'Awaiting full gallery', icon: Sparkles, lane: 'main', available: galleries },
  // The admin-only internal deadline (migration 423).
  { id: 'internal-deadlines', labelKey: 'events.internalDeadline.dashboardTitle', label: 'Upcoming internal deadlines', icon: CalendarClock, lane: 'main', available: galleries },
  {
    id: 'approvals', labelKey: 'workflows.approvals.pendingTitle', label: 'Pending approvals', icon: Inbox, lane: 'main',
    available: ({ flags, can }) => flags.workflows && can('workflows.view'),
  },
  { id: 'activity', labelKey: 'admin.recentActivity', label: 'Recent Activity', icon: Clock, lane: 'side', available: analytics },
  {
    // The endpoint also asks for the complete CRM view, which only a super
    // admin has (and with it bills.view and accounting.view).
    id: 'statistics', labelKey: 'accounting.subnav.statistics', label: 'Statistics', icon: BarChart3, lane: 'wide',
    available: ({ flags, isSuperAdmin }) => flags.accounting && flags.financialStatistics && isSuperAdmin,
  },
  { id: 'crm-revenue-month', labelKey: 'crmOverview.revenue.month', label: 'Paid revenue · last 30 days', icon: TrendingUp, lane: 'crm-tile', available: invoices },
  { id: 'crm-revenue-quarter', labelKey: 'crmOverview.revenue.quarter', label: 'Paid revenue · last 90 days', icon: TrendingUp, lane: 'crm-tile', available: invoices },
  { id: 'crm-revenue-year', labelKey: 'crmOverview.revenue.year', label: 'Paid revenue · last 365 days', icon: TrendingUp, lane: 'crm-tile', available: invoices },
  { id: 'crm-outstanding', labelKey: 'crmOverview.outstanding', label: 'Outstanding payments', icon: Wallet, lane: 'crm-tile', available: invoices },
  {
    id: 'crm-quotes', labelKey: 'crmOverview.quotes.title', label: 'Quotes', icon: FileText, lane: 'crm-block',
    available: ({ flags, can }) => flags.clients && flags.quotes && can('quotes.view'),
  },
  { id: 'crm-invoices', labelKey: 'crmOverview.invoices.title', label: 'Invoices', icon: Receipt, lane: 'crm-block', available: invoices },
];

/** The items this admin's features and permissions allow, in built-in order. */
export function useAvailableDashboardItems(): DashboardItem[] {
  const { flags } = useFeatureFlags();
  const { hasPermission, isSuperAdmin } = usePermissions();
  return DASHBOARD_ITEMS.filter((item) => item.available({ flags, can: hasPermission, isSuperAdmin }));
}

/** The items on this admin's dashboard, in their order. */
export function useDashboardLayout(): { items: DashboardItem[]; anyAvailable: boolean; isPending: boolean } {
  const available = useAvailableDashboardItems();
  const { layouts, isPending } = useStoredLayouts();
  const accessPending = useAccessPending();
  const entries = mergeEntries(available.map((item) => item.id), layouts.own?.dashboard, layouts.default?.dashboard);
  return {
    items: visibleItems(available, (item) => item.id, entries),
    anyAvailable: available.length > 0,
    isPending: isPending || accessPending,
  };
}
