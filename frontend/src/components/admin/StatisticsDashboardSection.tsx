/**
 * This month's revenue, costs and profit, and the yearly goals, on
 * the dashboard. Who gets it is decided in adminLayout/dashboardItems.ts.
 */
import React from 'react';
import { Link } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { Card, ErrorState, InfoHint } from '../common';
import { formatMoneyMinor } from '../../utils/money';
import { statisticsService } from '../../services/statistics.service';
import { GoalProgressCard } from '../../pages/admin/accounting/statistics/GoalProgressCard';

export const StatisticsDashboardSection: React.FC = () => {
  const { t } = useTranslation();
  const { data, isError, isFetching, refetch } = useQuery({
    queryKey: ['statistics', 'year', null, null],
    queryFn: () => statisticsService.getYear(),
    staleTime: 5 * 60_000,
  });
  if (!data && !isError) return null;

  const month = data?.currentMonth ? data.months[data.currentMonth - 1] : null;
  return (
    <section className="space-y-4">
      <div className="flex items-center justify-between gap-3">
        <h2 className="text-xl font-bold text-heading">{t('statistics.dashboard.title', 'This month')}</h2>
        <Link to="/admin/accounting/statistics" className="text-sm text-accent hover:underline">{t('statistics.dashboard.open', 'Open statistics')} →</Link>
      </div>
      {!data || !month ? (
        <Card><ErrorState size="inline" title={t('statistics.loadFailed', 'Could not load the statistics.')} onRetry={() => refetch()} retrying={isFetching} /></Card>
      ) : (
        <>
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
            {([
              [t('statistics.revenue', 'Revenue'), month.revenueMinor, ''],
              [t('statistics.costs', 'Costs'), month.costMinor, data.chfExpensesLeftOut
                ? t('statistics.chfExpenses', 'Own expenses are kept in CHF and are not part of the figures in {{currency}}.', { currency: data.currency }) : ''],
              [t('statistics.profit', 'Profit'), month.profitMinor, ''],
            ] as const).map(([label, minor, hint]) => (
              <Card key={label} padding="md">
                <p className="relative text-sm text-soft">{label}{hint && <InfoHint text={hint} className="ml-1.5" />}</p>
                <p className="mt-1 text-2xl font-bold text-heading break-words">{formatMoneyMinor(minor, data.currency)}</p>
              </Card>
            ))}
          </div>
          {(data.revenueProgress || data.profitProgress) && (
            <div className="grid gap-3 lg:grid-cols-2">
              {data.revenueProgress && <GoalProgressCard kind="revenue" progress={data.revenueProgress} year={data.year} currency={data.currency} />}
              {data.profitProgress && <GoalProgressCard kind="profit" progress={data.profitProgress} year={data.year} currency={data.currency} />}
            </div>
          )}
        </>
      )}
    </section>
  );
};
