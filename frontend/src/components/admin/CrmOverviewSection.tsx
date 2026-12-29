/**
 * CrmOverviewSection — headline metrics embedded into the main
 * AdminDashboard for admins who use the CRM features.
 *
 * Which tiles there are, and in what order, is the dashboard's layout
 * (adminLayout/dashboardItems.ts): this gets a run of neighbouring CRM items
 * that already passed their feature flag and permission.
 *
 * Numbers come from /api/admin/dashboard/crm-stats. Each card deep-
 * links into the matching filtered list so the admin can drill in
 * with one click.
 */
import React from 'react';
import { Link } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { useQuery } from '@tanstack/react-query';
import {
  FileText, Send, CheckCircle2, XCircle, Clock,
  Receipt, AlertTriangle, TrendingUp, Wallet,
} from 'lucide-react';
import { Card, ErrorState } from '../common';
import { fetchCrmOverview, type CrmOverviewStats } from '../../services/bills.service';
import { CrmSection } from './adminLayout/DashboardSections';
import type { DashboardItem } from './adminLayout/dashboardItems';

import { formatMoneyMinor } from '../../utils/money';
// Local alias preserved so call-sites in this file keep their
// minor-units semantics. The unified helper handles the /100 conversion.
const formatMoney = formatMoneyMinor;

interface CrmOverviewSectionProps {
  items: DashboardItem[];
  /** The first run on the page: carries the heading, and the error if any. */
  heading: boolean;
}

export const CrmOverviewSection: React.FC<CrmOverviewSectionProps> = ({ items, heading }) => {
  const { t } = useTranslation();
  // Revenue "year" tile toggles in place between the trailing-365-day
  // window and calendar year-to-date — keeps the dashboard to four
  // tiles instead of adding a fifth.
  const [revYearMode, setRevYearMode] = React.useState<'rolling' | 'calendar'>('rolling');

  const { data, isLoading, isError, isFetching, refetch } = useQuery({
    queryKey: ['crm-overview'],
    queryFn: () => fetchCrmOverview(),
    // Dashboard tile aggregates — admin opens this on every dashboard
    // load; refetching the full aggregate on every mount adds DB load
    // without observable benefit. 60s window covers the typical
    // "click into a contract / click back" pattern.
    staleTime: 60_000,
  });

  if (isLoading) return null;
  if (isError || !data) {
    if (!heading) return null;
    // Surface a tiny inline notice when the section is enabled by
    // flags but the API failed — silent renders make this hard to
    // debug (the user reported "everything turned on but nothing
    // shows" which traced back to a permission check on the
    // backend). Keep it small so it doesn't disrupt the page.
    return (
      <section>
        <h2 className="text-xl font-bold text-heading mb-2">
          {t('crmOverview.title', 'CRM overview')}
        </h2>
        <Card>
          <ErrorState
            size="inline"
            message={t('crmOverview.loadError',
              'Could not load CRM stats. Check that you have bills.view or quotes.view permission and that the backend is on the latest build.')}
            onRetry={() => refetch()}
            retrying={isFetching}
          />
        </Card>
      </section>
    );
  }

  const d: CrmOverviewStats = data;
  const cur = d.currency || 'CHF';

  const renderItem = (item: DashboardItem) => {
    switch (item.id) {
      case 'crm-revenue-month':
        return (
          <StatCard
            icon={<TrendingUp className="w-5 h-5" />}
            label={t('crmOverview.revenue.month', 'Paid revenue · last 30 days')}
            value={formatMoney(d.revenue.monthMinor, cur)}
          />
        );
      case 'crm-revenue-quarter':
        return (
          <StatCard
            icon={<TrendingUp className="w-5 h-5" />}
            label={t('crmOverview.revenue.quarter', 'Paid revenue · last 90 days')}
            value={formatMoney(d.revenue.quarterMinor, cur)}
          />
        );
      case 'crm-revenue-year':
        return (
          <StatCard
            icon={<TrendingUp className="w-5 h-5" />}
            label={revYearMode === 'calendar'
              ? t('crmOverview.revenue.yearCalendar', 'Paid revenue · this year')
              : t('crmOverview.revenue.year', 'Paid revenue · last 365 days')}
            value={formatMoney(
              revYearMode === 'calendar' ? d.revenue.calendarYearMinor : d.revenue.yearMinor,
              cur,
            )}
            sub={t('crmOverview.revenue.toggleHint', 'Tap to switch window')}
            onClick={() => setRevYearMode((m) => (m === 'rolling' ? 'calendar' : 'rolling'))}
          />
        );
      case 'crm-outstanding':
        return (
          <StatCard
            icon={<Wallet className="w-5 h-5 text-danger-text" />}
            label={t('crmOverview.outstanding', 'Outstanding payments')}
            value={formatMoney(d.outstanding.totalMinor, cur)}
            sub={t('crmOverview.outstandingSub', '{{count}} invoice(s) unpaid', {
              count: d.outstanding.invoiceCount,
            })}
            to="/admin/clients/bills?unpaidOnly=true"
          />
        );
      case 'crm-quotes':
        return (
          <div>
            <div className="flex items-center justify-between mb-3">
              <h3 className="text-base font-semibold text-heading flex items-center gap-2">
                <FileText className="w-5 h-5" />
                {t('crmOverview.quotes.title', 'Quotes')}
              </h3>
              <Link to="/admin/clients/quotes" className="text-sm text-accent hover:underline">
                {t('crmOverview.viewAll', 'View all')} →
              </Link>
            </div>
            <div className="grid grid-cols-2 md:grid-cols-3 2xl:grid-cols-6 gap-3">
              <StatCard
                icon={<Clock className="w-5 h-5 text-warning-text" />}
                label={t('quotes.status.draft', 'Drafts')}
                value={d.quotes.draft}
                to="/admin/clients/quotes?status=draft"
              />
              <StatCard
                icon={<Send className="w-5 h-5 text-info-text" />}
                label={t('quotes.status.sent', 'Sent / open')}
                value={d.quotes.sent}
                to="/admin/clients/quotes?status=sent"
              />
              <StatCard
                icon={<CheckCircle2 className="w-5 h-5 text-success-text" />}
                label={t('quotes.status.accepted', 'Accepted')}
                value={d.quotes.accepted}
                to="/admin/clients/quotes?status=accepted"
              />
              <StatCard
                icon={<XCircle className="w-5 h-5 text-danger-text" />}
                label={t('quotes.status.declined', 'Declined')}
                value={d.quotes.declined}
                to="/admin/clients/quotes?status=declined"
              />
              <StatCard
                icon={<Clock className="w-5 h-5 text-muted" />}
                label={t('quotes.status.expired', 'Expired')}
                value={d.quotes.expired}
                to="/admin/clients/quotes?status=expired"
              />
              <StatCard
                icon={<CheckCircle2 className="w-5 h-5 text-success-text" />}
                label={t('quotes.status.converted', 'Converted')}
                value={d.quotes.converted}
                to="/admin/clients/quotes?status=converted"
              />
            </div>
          </div>
        );
      case 'crm-invoices':
        return (
          <div>
            <div className="flex items-center justify-between mb-3">
              <h3 className="text-base font-semibold text-heading flex items-center gap-2">
                <Receipt className="w-5 h-5" />
                {t('crmOverview.invoices.title', 'Invoices')}
              </h3>
              <Link to="/admin/clients/bills" className="text-sm text-accent hover:underline">
                {t('crmOverview.viewAll', 'View all')} →
              </Link>
            </div>
            <div className="grid grid-cols-2 md:grid-cols-3 xl:grid-cols-5 gap-3">
              <StatCard
                icon={<Clock className="w-5 h-5 text-warning-text" />}
                label={t('bills.status.scheduled', 'Scheduled')}
                value={d.invoices.scheduled}
                to="/admin/clients/bills?status=scheduled"
              />
              <StatCard
                icon={<Send className="w-5 h-5 text-info-text" />}
                label={t('bills.status.sent', 'Sent / open')}
                value={d.invoices.sent}
                to="/admin/clients/bills?status=sent"
              />
              <StatCard
                icon={<CheckCircle2 className="w-5 h-5 text-success-text" />}
                label={t('bills.status.paid', 'Paid')}
                value={d.invoices.paid}
                to="/admin/clients/bills?status=paid"
              />
              <StatCard
                icon={<AlertTriangle className="w-5 h-5 text-danger-text" />}
                label={t('bills.status.overdue', 'Overdue')}
                value={d.invoices.overdue}
                to="/admin/clients/bills?status=overdue"
              />
              <StatCard
                icon={<XCircle className="w-5 h-5 text-muted" />}
                label={t('bills.status.cancelled', 'Cancelled')}
                value={d.invoices.cancelled}
                to="/admin/clients/bills?status=cancelled"
              />
            </div>
          </div>
        );
      default:
        return null;
    }
  };

  return <CrmSection items={items} heading={heading} renderItem={renderItem} />;
};

interface StatCardProps {
  icon: React.ReactNode;
  label: string;
  value: string | number;
  sub?: string;
  to?: string;
  /** Makes the whole tile a button (mutually exclusive with `to`).
   *  Used by the revenue tile to toggle its window in place. */
  onClick?: () => void;
}
const StatCard: React.FC<StatCardProps> = ({ icon, label, value, sub, to, onClick }) => {
  const inner = (
    // The value gets the whole tile width: these columns are narrow, and a
    // long label or amount must wrap rather than leave the tile.
    <Card padding="sm" className="h-full">
      <div className="flex items-start gap-2">
        <div className="shrink-0">{icon}</div>
        <div className="min-w-0 pt-0.5 text-xs uppercase tracking-wide text-muted break-words hyphens-auto">{label}</div>
      </div>
      <div className="text-2xl font-bold tabular-nums mt-2 break-words">{value}</div>
      {sub && <div className="text-xs text-muted mt-1">{sub}</div>}
    </Card>
  );
  if (to) {
    return <Link to={to} className="block hover:opacity-90 transition-opacity">{inner}</Link>;
  }
  if (onClick) {
    return (
      <button type="button" onClick={onClick} className="block w-full text-left hover:opacity-90 transition-opacity">
        {inner}
      </button>
    );
  }
  return inner;
};

export default CrmOverviewSection;
