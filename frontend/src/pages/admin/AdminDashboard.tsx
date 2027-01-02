import React, { useCallback, useEffect } from 'react';
import { useNavigate } from 'react-router-dom';
import { 
  Calendar, 
  AlertTriangle,
  Download,
  Eye,
  Clock,
  Plus,
  HardDrive,
  Image,
  Archive,
  Heart,
  Inbox,
  Check,
  X,
  Sparkles,
  CalendarClock,
  LayoutDashboard,
  SlidersHorizontal
} from 'lucide-react';
import { parseISO } from 'date-fns';
import { useQueryClient } from '@tanstack/react-query';
import { useExpiryRefresh } from '../../hooks/useExpiryRefresh';
import { useTranslation } from 'react-i18next';
import i18n from '../../i18n/config';
import { useLocalizedDate } from '../../hooks/useLocalizedDate';
import { useMutationWithToast } from '../../hooks';

import { Button, Card, EmptyState, Loading } from '../../components/common';
import { DashboardSections } from '../../components/admin/adminLayout/DashboardSections';
import { useDashboardLayout, type DashboardItem } from '../../components/admin/adminLayout/dashboardItems';
import { CUSTOMIZE_PATH } from '../../components/admin/adminLayout/layout';
import { UpdateNotification } from '../../components/admin/UpdateNotification';
import { SectionPageHeader } from '../../components/admin/SectionPageHeader';
import { WhatsNewBanner } from '../../components/admin/WhatsNewBanner';
import { CrmOverviewSection } from '../../components/admin/CrmOverviewSection';
import { StatisticsDashboardSection } from '../../components/admin/StatisticsDashboardSection';
import { ProjectsDashboardCard } from '../../components/admin/ProjectsDashboardCard';
import { useQuery } from '@tanstack/react-query';
import { eventsService } from '../../services/events.service';
import { useDeliveryDue } from './event-details/deliveryStatus';
import { InternalDeadlineBadge } from '../../components/admin/InternalDeadlineBadge';
import { adminService, ActivityType, type Activity } from '../../services/admin.service';
import { mediaSplitLabel, splitMediaCount } from '../../utils/mediaCounts';
import { workflowsService } from '../../services/workflows.service';
import { approvalEntityHref, approvalPrompt } from '../../utils/workflowApprovals';
import { useFeatureFlags } from '../../contexts/FeatureFlagsContext';
import { usePermissions } from '../../contexts/PermissionsContext';
import { RESTORE_RESULT_PATH, takeRestoreRedirect } from '../../utils/restoreRelogin';

interface StatCard {
  title: string;
  value: string | number;
  change?: string;
  icon: React.ComponentType<{ className?: string }>;
  color: string;
}

/**
 * Interpolation values for an `admin.activities.*` line.
 *
 * The activity's own metadata is spread in first: the keys interpolate
 * whatever the backend recorded for that type ({{name}} for
 * webhook_created, {{quoteNumber}} for quote_created, {{contractNumber}},
 * {{username}}, {{word}}, …). Before that, only a fixed five-value
 * allowlist was passed, so every other key rendered its raw "{{…}}"
 * placeholder in the activity feed (QA S7). The explicit entries below
 * stay as derived/defaulted overrides — they resolve from columns that
 * are not in metadata, or need a fallback when metadata is empty.
 */
export function buildActivityParams(activity: Activity): Record<string, unknown> {
  const t = i18n.t;
  return {
    ...activity.metadata,
    // Team and review lines (issue 743) also record the name, which outlives
    // a deleted gallery; event_deleted records it as event_name.
    eventName: activity.eventName || activity.metadata?.eventName || activity.metadata?.event_name
      || t('common.unknown'),
    email: activity.metadata?.email || activity.actorName || '',
    count: activity.metadata?.count || 0,
    template: activity.metadata?.template_key || '',
    categoryName: activity.metadata?.category_name || '',
    // "9 photos · 3 videos" for an upload that carried videos (issue 1430,
    // item 3); activityMessageKey picks the line that interpolates it.
    media: mediaSplitLabel(t, splitMediaCount(activity.metadata?.count, activity.metadata?.videoCount)),
  };
}

/**
 * The `admin.activities.*` key for an activity. An upload is worded by its
 * type split: the backend records videoCount next to count, and a line that
 * says "2 photos uploaded" for two clips is the wording this fixes.
 */
export function activityMessageKey(activity: Activity): string {
  if (activity.type === 'photos_uploaded' && Number(activity.metadata?.videoCount) > 0) {
    return 'admin.activities.media_uploaded';
  }
  return `admin.activities.${activity.type}`;
}

export const AdminDashboard: React.FC = () => {
  const { t } = useTranslation();
  const navigate = useNavigate();
  // An SSO sign-in after the sign-out a restore forces lands here, not on
  // the login page: take the admin on to the result of that restore (once).
  useEffect(() => {
    if (takeRestoreRedirect({ afterSignOut: true })) navigate(RESTORE_RESULT_PATH, { replace: true });
  }, [navigate]);
  const { format, formatExpiry, formatDistanceToNow } = useLocalizedDate();
  const deliveryDue = useDeliveryDue();
  const { hasPermission } = usePermissions();

  // What is on this admin's dashboard, in their order. Only what is shown is
  // fetched.
  const { items, anyAvailable, isPending: layoutPending } = useDashboardLayout();
  const shown = (id: string) => items.some((item) => item.id === id);

  // Fetch dashboard statistics
  const { data: dashboardStats, isLoading: statsLoading } = useQuery({
    queryKey: ['admin-dashboard-stats'],
    queryFn: () => adminService.getDashboardStats(),
    enabled: items.some((item) => item.id.startsWith('stat-') && item.id !== 'stat-health'),
  });

  // Fetch recent activity
  const { data: recentActivity } = useQuery({
    queryKey: ['admin-recent-activity'],
    queryFn: () => adminService.getRecentActivity(10),
    enabled: shown('activity'),
  });

  // Fetch system health. 30s cadence is fine for a freshness dashboard,
  // but we explicitly opt out of background polling so an idle browser
  // tab doesn't keep pinging the backend (24 calls/hr → 0 calls/hr
  // when the admin tabs away). React-query's default for this flag is
  // already `false`, but making it explicit documents the intent so a
  // future refactor doesn't accidentally flip it on.
  // staleTime lets a focus-regain after <30s skip the immediate
  // refetch — the interval re-fires on its own schedule.
  const { data: systemHealth } = useQuery({
    queryKey: ['admin-system-health'],
    queryFn: () => adminService.getSystemHealth(),
    enabled: shown('stat-health'),
    refetchInterval: 30000,
    refetchIntervalInBackground: false,
    staleTime: 30000,
  });

  // Fetch the next 5 expiring events directly from the server. Previously
  // this fetched the first 100 events and filtered client-side (#346 follow-up),
  // which silently missed any expiring event outside the first 100 rows.
  const { data: expiringEventsData, isLoading: eventsLoading } = useQuery({
    queryKey: ['admin-events-summary', 'expiring'],
    // Order by soonest expiry so the five shown rows ARE the earliest to
    // expire — useExpiryRefresh then schedules against the true next boundary
    // even when >5 events are expiring (#909 review round 3).
    queryFn: () => eventsService.getEvents({ limit: 5, status: 'expiring', sortBy: 'expires_at', sortOrder: 'asc' }),
    // The number tile needs the next boundary too (useExpiryRefresh below).
    enabled: hasPermission('events.view') && (shown('expiring') || shown('stat-expiring')),
  });

  // Two-stage delivery (issue 1562): galleries whose first look is out and
  // whose full delivery is still owed, soonest promise first. The card only
  // renders when there are any.
  // The server orders by due date (no date last) before LIMIT, so these five
  // are the soonest of all of them, not of whichever 20 came back first.
  const { data: awaitingData, isLoading: awaitingLoading } = useQuery({
    queryKey: ['admin-events-summary', 'awaiting_delivery'],
    queryFn: () => eventsService.getEvents({
      limit: 5, status: 'awaiting_delivery', sortBy: 'delivery_due_at', sortOrder: 'asc',
    }),
    enabled: shown('awaiting-delivery'),
  });
  const awaitingEvents = awaitingData?.events ?? [];

  // Internal deadlines (migration 423): the five soonest of the galleries
  // that have one and are not archived. Ascending, so overdue ones come first;
  // the card only renders when there are any.
  const { data: deadlineData, isLoading: deadlinesLoading } = useQuery({
    queryKey: ['admin-events-summary', 'internal_deadline'],
    queryFn: () => eventsService.getEvents({
      limit: 5, status: 'internal_deadline', sortBy: 'internal_deadline', sortOrder: 'asc',
    }),
    enabled: shown('internal-deadlines'),
  });
  const deadlineEvents = deadlineData?.events ?? [];

  // Keep the "expiring soon" card honest when a row crosses its expiry while
  // the dashboard sits open (#909 review). Filtering client-side desynced the
  // list from the cached total/stat; instead we refetch the whole set at the
  // boundary — the backend returns rows/total/stats that already exclude the
  // now-expired event, so everything stays consistent. Fixes the stale
  // "1 day left" for roles without the health poll (editor/viewer). Placed
  // with the other top-level hooks, above the loading early-return.
  const queryClient = useQueryClient();
  const refreshExpiring = useCallback(() => {
    queryClient.invalidateQueries({ queryKey: ['admin-events-summary', 'expiring'] });
    queryClient.invalidateQueries({ queryKey: ['admin-dashboard-stats'] });
  }, [queryClient]);
  useExpiryRefresh(
    (expiringEventsData?.events ?? []).map((e: any) => e.expires_at),
    refreshExpiring,
  );

  // Pending workflow approvals. These are the human-in-the-loop gates (e.g. "review invoice before sending").
  const { flags } = useFeatureFlags();
  // NewInquiryPage: the projects routes sit under the CRM (`clients`) gate,
  // and creating a project needs events.edit (adminProjects.js).
  const canStartInquiry = !!flags.clients && !!flags.projects && hasPermission('events.edit');
  const { data: pendingApprovals, isLoading: approvalsLoading } = useQuery({
    queryKey: ['workflow-approvals'],
    queryFn: () => workflowsService.approvals(),
    enabled: shown('approvals'),
  });
  const approvalMutation = useMutationWithToast({
    mutationFn: ({ id, action }: { id: number; action: 'confirm' | 'deny' }) => workflowsService.actApproval(id, action),
    invalidateKeys: [['workflow-approvals']],
    successMessage: t('workflows.approvals.acted', 'Done') as string,
    errorMessage: t('common.error', 'Something went wrong') as string,
  });

  const isLoading = layoutPending || statsLoading || eventsLoading;

  if (isLoading) {
    return (
      <div className="flex items-center justify-center min-h-[400px]">
        <Loading size="lg" text={t('admin.loadingDashboard')} />
      </div>
    );
  }

  const expiringEvents = expiringEventsData?.events ?? [];
  const expiringTotal = expiringEventsData?.pagination?.total ?? expiringEvents.length;

  // Format numbers for display
  const formatNumber = (num: number): string => {
    if (num >= 1000000) return `${(num / 1000000).toFixed(1)}M`;
    if (num >= 1000) return `${(num / 1000).toFixed(1)}K`;
    return num.toString();
  };

  const installMedia = splitMediaCount(dashboardStats?.totalPhotos, dashboardStats?.totalVideos);

  const stats: Record<string, StatCard> = {
    'stat-active': {
      title: t('admin.activeEvents'),
      value: dashboardStats?.activeEvents || 0,
      icon: Calendar,
      color: 'text-success-text',
    },
    'stat-expiring': {
      title: t('admin.expiringSoon'),
      value: dashboardStats?.expiringEvents || 0,
      change: t('admin.next7Days'),
      icon: AlertTriangle,
      color: 'text-warning-text',
    },
    'stat-photos': {
      // An install that holds videos counts media and shows the split; one
      // that holds only photos keeps "Total Photos" (issue 1430).
      title: installMedia.hasVideos ? t('admin.totalMedia', 'Total Media') : t('admin.totalPhotos'),
      value: formatNumber(dashboardStats?.totalPhotos || 0),
      change: installMedia.hasVideos ? mediaSplitLabel(t, installMedia) : undefined,
      icon: Image,
      color: 'text-info-text',
    },
    'stat-storage': {
      // Real bytes under the storage root (#1164). This used to be the summed
      // size of the catalogued originals, which on a reference-mode install is
      // the size of a NAS — the one number an admin reaches for when asking
      // "am I running out of disk" pointed away from the answer. `?? ` rather
      // than `|| `: null means the measurement failed and must read as
      // unavailable, not as 0 Bytes.
      title: t('admin.storageUsed'),
      // On an S3 backend there is no disk to measure, so the catalogued figure
      // IS the answer available and stands in — labelled by the subtitle below
      // rather than pretending a walk happened.
      value: dashboardStats?.storageUsed == null
        ? (dashboardStats?.storageMeasurement === 'catalog'
          ? adminService.formatBytes(dashboardStats.catalogedBytes)
          : t('admin.storageUnavailable', 'unavailable'))
        : `${adminService.formatBytes(dashboardStats.storageUsed)}${dashboardStats.storagePartial ? '+' : ''}`,
      // The catalogued figure alongside, so the difference is visible rather
      // than conflated. On a managed install they track each other; on a
      // reference one they are supposed to diverge.
      change: dashboardStats
        ? (dashboardStats.storageMeasurement === 'catalog'
          ? t('admin.catalogedMediaOnly', 'catalogued — objects live in S3')
          : t('admin.catalogedMedia', { size: adminService.formatBytes(dashboardStats.catalogedBytes) }))
        : undefined,
      icon: HardDrive,
      color: 'text-chart-4',
    },
    'stat-views': {
      title: t('admin.totalViews'),
      value: formatNumber(dashboardStats?.totalViews || 0),
      change: dashboardStats?.viewsTrend ? t('admin.percentFromLastWeek', { percent: `${dashboardStats.viewsTrend > 0 ? '+' : ''}${dashboardStats.viewsTrend}` }) : undefined,
      icon: Eye,
      color: 'text-chart-1',
    },
    'stat-downloads': {
      title: t('admin.downloads'),
      value: formatNumber(dashboardStats?.totalDownloads || 0),
      change: dashboardStats?.downloadsTrend ? t('admin.percentFromLastWeek', { percent: `${dashboardStats.downloadsTrend > 0 ? '+' : ''}${dashboardStats.downloadsTrend}` }) : undefined,
      icon: Download,
      color: 'text-chart-5',
    },
    'stat-archived': {
      title: t('admin.archivedEvents'),
      value: dashboardStats?.archivedEvents || 0,
      icon: Archive,
      color: 'text-soft',
    },
    'stat-health': {
      title: t('admin.systemHealth'),
      value: systemHealth ? t(`admin.health.${systemHealth.overall}`) : t('admin.health.checking'),
      icon: Heart,
      color: systemHealth?.overall === 'healthy' ? 'text-success-text' : systemHealth?.overall === 'warning' ? 'text-warning-text' : 'text-danger-text',
    },
  };

  const approvals = pendingApprovals ?? [];
  // These two only take up space when something is waiting.
  const visible = items.filter((item) => (
    item.id === 'awaiting-delivery' ? awaitingEvents.length > 0
      : item.id === 'internal-deadlines' ? deadlineEvents.length > 0
      : item.id === 'approvals' ? approvals.length > 0
        : true
  ));

  const renderItem = (item: DashboardItem): React.ReactNode => {
    const stat = stats[item.id];
    if (stat) {
      return (
        <Card className="p-6">
          <div className="flex items-center justify-between">
            <div>
              <p className="text-sm font-medium text-soft">{stat.title}</p>
              <p className="text-2xl font-bold text-heading mt-1">{stat.value}</p>
              {stat.change && (
                <p className="text-sm text-muted mt-1">{stat.change}</p>
              )}
            </div>
            <div className={`p-3 rounded-full bg-inset ${stat.color}`}>
              <stat.icon className="w-6 h-6" />
            </div>
          </div>
        </Card>
      );
    }
    switch (item.id) {
      case 'projects':
        return <ProjectsDashboardCard />;
      case 'statistics':
        return <StatisticsDashboardSection />;
      case 'expiring':
        return (
          <Card padding="md">
            <div className="flex items-center justify-between mb-4">
              <h2 className="text-lg font-semibold text-heading">{t('admin.eventsExpiringSoon')}</h2>
              <AlertTriangle className="w-5 h-5 text-warning-text" />
            </div>

            {expiringEvents.length === 0 ? (
              <p className="text-soft py-8 text-center">{t('admin.noEventsExpiring')}</p>
            ) : (
              <div className="space-y-3">
                {expiringEvents.map((event) => {
                  // Ceiling so the final partial day reads "1 day", not "0"
                  // (#909); clamped since a row can sit at the boundary for the
                  // instant before useExpiryRefresh refetches it away.
                  const daysLeft = Math.max(1, Math.ceil((parseISO(event.expires_at!).getTime() - Date.now()) / 86400000));

                  return (
                    <div
                      key={event.id}
                      className="flex items-center justify-between p-4 bg-warning-soft rounded-lg border border-warning-line cursor-pointer transition-colors"
                      onClick={() => navigate(`/admin/events/${event.id}`)}
                    >
                      <div>
                        <h3 className="font-medium text-heading">{event.event_name}</h3>
                        {event.event_date && (
                          <p className="text-sm text-soft">
                            {format(parseISO(event.event_date), 'PP')}
                          </p>
                        )}
                      </div>
                      <div className="text-right">
                        <p className="text-sm font-medium text-warning-text">
                          {t('admin.daysLeft', { count: daysLeft })}
                        </p>
                        <p className="text-xs text-muted">
                          {t('gallery.expires')} {formatExpiry(event.expires_at!, 'PP')}
                        </p>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}

            {expiringTotal > 5 && (
              <button
                onClick={() => navigate('/admin/events?filter=expiring')}
                className="w-full mt-4 text-sm text-accent hover:opacity-80 font-medium"
              >
                {t('admin.viewAllExpiringEvents', { count: expiringTotal })} →
              </button>
            )}
          </Card>
        );
      case 'awaiting-delivery':
        return (
          <Card padding="md">
            <div className="flex items-center justify-between mb-4">
              <h2 className="text-lg font-semibold text-heading">{t('events.delivery.awaitingFilter', 'Awaiting full gallery')}</h2>
              <Sparkles className="w-5 h-5 text-accent" />
            </div>
            <div className="space-y-3">
              {awaitingEvents.map((event) => {
                const due = deliveryDue(event.delivery_due_at);
                const tone = due?.tone === 'overdue'
                  ? 'text-danger-text'
                  : due?.tone === 'soon' ? 'text-warning-text' : 'text-body';
                return (
                  <div
                    key={event.id}
                    className="flex items-center justify-between p-4 bg-inset rounded-lg border border-line cursor-pointer hover:bg-hover transition-colors"
                    onClick={() => navigate(`/admin/events/${event.id}`)}
                  >
                    <div>
                      <h3 className="font-medium text-heading">{event.event_name}</h3>
                      <p className="text-sm text-soft">
                        {event.delivery_expected_count
                          ? t('events.delivery.progressShort', '{{count}} of ~{{expected}} photos', { count: event.photo_count || 0, expected: event.delivery_expected_count })
                          : t('events.delivery.progressNoExpected', '{{count}} photos so far', { count: event.photo_count || 0 })}
                      </p>
                    </div>
                    {due && (
                      <p className={`text-sm font-medium text-right ${tone}`}>
                        {due.tone === 'overdue'
                          ? t('events.delivery.overdueShort', 'Overdue since {{date}}', { date: format(due.date) })
                          : t('events.delivery.dueShort', 'Due {{date}}', { date: format(due.date) })}
                      </p>
                    )}
                  </div>
                );
              })}
            </div>
            {(awaitingData?.pagination?.total ?? awaitingEvents.length) > awaitingEvents.length && (
              <button
                onClick={() => navigate('/admin/events?filter=awaiting_delivery')}
                className="w-full mt-4 text-sm text-accent hover:opacity-80 font-medium"
              >
                {t('events.delivery.viewAllAwaiting', 'Show all')} →
              </button>
            )}
          </Card>
        );
      case 'internal-deadlines':
        return (
          <Card padding="md">
            <div className="flex items-center justify-between mb-4">
              <h2 className="text-lg font-semibold text-heading">{t('events.internalDeadline.dashboardTitle', 'Upcoming internal deadlines')}</h2>
              <CalendarClock className="w-5 h-5 text-accent" />
            </div>
            <div className="space-y-3">
              {deadlineEvents.map((event) => (
                <div
                  key={event.id}
                  className="flex items-center justify-between gap-3 p-4 bg-inset rounded-lg border border-line cursor-pointer hover:bg-hover transition-colors"
                  onClick={() => navigate(`/admin/events/${event.id}`)}
                >
                  <div className="min-w-0">
                    <h3 className="font-medium text-heading truncate">{event.event_name}</h3>
                    {event.internal_deadline && (
                      <p className="text-sm text-soft">{format(parseISO(event.internal_deadline), 'PP')}</p>
                    )}
                  </div>
                  <InternalDeadlineBadge deadline={event.internal_deadline} className="shrink-0" />
                </div>
              ))}
            </div>
            {(deadlineData?.pagination?.total ?? deadlineEvents.length) > deadlineEvents.length && (
              <button
                onClick={() => navigate('/admin/events?sort=internal_deadline&dir=asc')}
                className="w-full mt-4 text-sm text-accent hover:opacity-80 font-medium"
              >
                {t('events.internalDeadline.viewAll', 'Show all')} →
              </button>
            )}
          </Card>
        );
      case 'approvals':
        return (
          <Card padding="md">
            <div className="flex items-center justify-between mb-4">
              <h2 className="text-lg font-semibold text-heading">{t('workflows.approvals.pendingTitle', 'Pending approvals')}</h2>
              <Inbox className="w-5 h-5 text-warning-text" />
            </div>
            <div className="space-y-3">
              {approvals.slice(0, 5).map((a) => {
                const prompt = approvalPrompt(a);
                const href = approvalEntityHref(a);
                const info = (
                  <>
                    <h3 className="font-medium text-heading truncate">{a.workflow_name}</h3>
                    <p className="text-sm text-soft truncate">
                      {prompt || t('workflows.approvals.defaultPrompt', 'A workflow needs your confirmation.')}{a.entity_type ? ` · ${a.entity_type} #${a.entity_id}` : ''}
                    </p>
                  </>
                );
                return (
                  <div key={a.id} className="flex items-center justify-between gap-3 p-4 bg-warning-soft rounded-lg border border-warning-line">
                    {href ? (
                      <button
                        type="button"
                        onClick={() => navigate(href)}
                        className="min-w-0 text-left rounded -m-1 p-1 hover:bg-warning-line transition-colors cursor-pointer"
                        title={t('workflows.approvals.openEntity', 'Open {{type}} #{{id}}', { type: a.entity_type, id: a.entity_id }) as string}
                      >
                        {info}
                      </button>
                    ) : (
                      <div className="min-w-0">{info}</div>
                    )}
                    <div className="flex items-center gap-2 shrink-0">
                      <Button variant="primary" size="sm" isLoading={approvalMutation.isPending}
                        onClick={() => approvalMutation.mutate({ id: a.id, action: 'confirm' })}
                        leftIcon={<Check className="w-4 h-4" />}>
                        {t('workflows.approvals.confirm', 'Confirm')}
                      </Button>
                      <Button variant="outline" size="sm" isLoading={approvalMutation.isPending}
                        onClick={() => approvalMutation.mutate({ id: a.id, action: 'deny' })}
                        leftIcon={<X className="w-4 h-4" />}>
                        {t('workflows.approvals.deny', 'Deny')}
                      </Button>
                    </div>
                  </div>
                );
              })}
            </div>
            {approvals.length > 5 && (
              <button
                onClick={() => navigate('/admin/automation/approvals')}
                className="w-full mt-4 text-sm text-accent hover:opacity-80 font-medium"
              >
                {t('workflows.approvals.viewAll', 'View all approvals')} →
              </button>
            )}
          </Card>
        );
      case 'activity':
        return (
          <Card padding="md">
            <div className="flex items-center justify-between mb-4">
              <h2 className="text-lg font-semibold text-heading">{t('admin.recentActivity')}</h2>
              <Clock className="w-5 h-5 text-muted" />
            </div>

            <div className="space-y-4">
              {!recentActivity || recentActivity.length === 0 ? (
                <p className="text-sm text-muted text-center py-4">{t('admin.noRecentActivity')}</p>
              ) : (
                recentActivity.slice(0, 5).map((activity) => {
                  // Get color based on activity type
                  const getActivityColor = (type: ActivityType) => {
                    const colors: Partial<Record<ActivityType, string>> = {
                      'event_created': 'bg-success',
                      'photos_uploaded': 'bg-info',
                      'event_archived': 'bg-chart-4',
                      'archive_restored': 'bg-chart-1',
                      'archive_deleted': 'bg-danger',
                      'bulk_download': 'bg-info',
                      'email_config_updated': 'bg-chart-3',
                      'branding_updated': 'bg-chart-5',
                      'theme_updated': 'bg-chart-4',
                      'gallery_password_entry': 'bg-faint',
                    };
                    return colors[type] || 'bg-faint';
                  };

                  // Format activity message with translations
                  const getActivityMessage = (): string => {
                    const params = buildActivityParams(activity);
                    const key = activityMessageKey(activity);
                    const translated = t(key, params);

                    // Translate; if key missing i18n returns the key string itself
                    if (!translated || translated === key) {
                      // Fallback: format a readable English message
                      return adminService.formatActivityMessage(activity);
                    }
                    return translated as string;
                  };

                  return (
                    <div key={activity.id} className="flex items-start gap-3">
                      <div className={`w-2 h-2 rounded-full mt-1.5 flex-shrink-0 ${getActivityColor(activity.type)}`} />
                      <div className="flex-1 min-w-0">
                        <p className="text-sm text-heading break-words">
                          {getActivityMessage()}
                        </p>
                        <p className="text-xs text-muted">{activity.actorName}</p>
                        <p className="text-xs text-faint mt-1">
                          {formatDistanceToNow(parseISO(activity.createdAt), { addSuffix: true })}
                        </p>
                      </div>
                    </div>
                  );
                })
              )}
            </div>
          </Card>
        );
      default:
        return null;
    }
  };

  return (
    <div>
      {/* After-update "What's New" highlights (above the update banner) */}
      <WhatsNewBanner />
      {/* Update Notification */}
      <UpdateNotification />

      <SectionPageHeader
        icon={LayoutDashboard}
        title={t('navigation.dashboard')}
        description={t('admin.dashboardSubtitle')}
        className="mb-8"
        actions={(
          <>
            <Button variant="ghost" leftIcon={<SlidersHorizontal className="w-5 h-5" />} onClick={() => navigate(`${CUSTOMIZE_PATH}?tab=dashboard`)}>
              {t('adminLayout.customize', 'Customize')}
            </Button>
            {canStartInquiry ? (
              // With projects on, a new inquiry is the primary action and a new
              // gallery the secondary one (one primary per view).
              <>
                <Button variant="outline" leftIcon={<Plus className="w-5 h-5" />} onClick={() => navigate('/admin/events/new')}>
                  {t('events.createEvent')}
                </Button>
                <Button variant="primary" leftIcon={<Inbox className="w-5 h-5" />} onClick={() => navigate('/admin/clients/projects/new')}>
                  {t('projects.inquiry.title', 'New inquiry')}
                </Button>
              </>
            ) : (
              <Button
                variant="primary"
                leftIcon={<Plus className="w-5 h-5" />}
                onClick={() => navigate('/admin/events/new')}
              >
                {t('events.createEvent')}
              </Button>
            )}
          </>
        )}
      />

      {visible.length > 0 ? (
        <DashboardSections
          items={visible}
          renderItem={renderItem}
          renderCrm={(crmItems, heading) => <CrmOverviewSection items={crmItems} heading={heading} />}
        />
      ) : anyAvailable && !awaitingLoading && !deadlinesLoading && !approvalsLoading && (
        <EmptyState
          icon={<LayoutDashboard />}
          title={t('adminLayout.dashboardEmpty', 'Nothing on your dashboard right now')}
          description={t('adminLayout.dashboardEmptyHint', 'Choose what you want to see here.')}
          action={(
            <Button variant="outline" onClick={() => navigate(`${CUSTOMIZE_PATH}?tab=dashboard`)}>
              {t('adminLayout.customize', 'Customize')}
            </Button>
          )}
        />
      )}
    </div>
  );
};

AdminDashboard.displayName = 'AdminDashboard';
