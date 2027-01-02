/**
 * Accounting → Statistics (migration 418): revenue by source, costs, profit
 * and the yearly goals. Invoices count by issue date and net, so the invoice
 * part equals the tax report.
 */
import React, { useMemo, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { BarChart3, ChevronLeft, ChevronRight } from 'lucide-react';
import { Button, Card, EmptyState, ErrorState, InfoHint, Loading, Notice, Table, TableBody, TableCell, TableHead, TableHeaderCell, TableRow, Tabs } from '../../../components/common';
import { SectionPageHeader } from '../../../components/admin/SectionPageHeader';
import { PeriodChart, type ChartSeries } from '../../../components/admin/charts/PeriodChart';
import { useLeaveGuard } from '../../../contexts/UnsavedChangesContext';
import { usePermissions } from '../../../contexts/PermissionsContext';
import { resolveDateLocale } from '../../../hooks/useLocalizedDate';
import { formatMoneyMinor, languageToLocale } from '../../../utils/money';
import { statisticsService, type CostSource, type PeriodFigures, type RevenueSource, type YearStatistics } from '../../../services/statistics.service';
import { ChfExpensesNotice } from './statistics/ChfExpensesNotice';
import { GoalProgressCard } from './statistics/GoalProgressCard';
import { GoalsForm } from './statistics/GoalsForm';
import { selectCls } from './shared';

type View = 'year' | 'years' | 'goals';

// Bottom to top. Passed-on costs come last: the target mark is about
// everything below them.
const REVENUE_COLORS: Record<RevenueSource, string> = {
  services: 'var(--chart-1)', prints: 'var(--chart-3)', photoSales: 'var(--chart-4)', rebillMarkup: 'var(--chart-2)', rebilledCosts: 'var(--chart-8)',
};
const COST_COLORS: Record<CostSource, string> = { incoming: 'var(--chart-5)', expenses: 'var(--chart-7)' };
const REVENUE_KEYS = Object.keys(REVENUE_COLORS) as RevenueSource[];
const COST_KEYS = Object.keys(COST_COLORS) as CostSource[];

const running = (values: number[], until = values.length) => {
  let sum = 0;
  return values.map((v, i) => { sum += v; return i < until ? sum : null; });
};

export const StatisticsPage: React.FC = () => {
  const { t, i18n } = useTranslation();
  const { hasPermission } = usePermissions();
  // The goals form holds a draft; leaving it by tab or year asks first.
  const { confirmLeave } = useLeaveGuard();
  const leaving = (go: () => void) => { void confirmLeave().then((ok) => { if (ok) go(); }); };
  const [params, setParams] = useSearchParams();
  const tab = params.get('tab');
  const view: View = tab === 'years' || tab === 'goals' ? tab : 'year';
  const setView = (next: View) => setParams(next === 'year' ? {} : { tab: next }, { replace: true });
  const [year, setYear] = useState<number | undefined>();
  const [currency, setCurrency] = useState<string | undefined>();

  const query = useQuery({
    queryKey: ['statistics', 'year', year ?? null, currency ?? null],
    queryFn: () => statisticsService.getYear(year, currency),
    placeholderData: (previous) => previous,
  });
  const yearsQuery = useQuery({
    queryKey: ['statistics', 'years', currency ?? null],
    queryFn: () => statisticsService.getYears(currency),
    enabled: view === 'years',
  });
  const reminderQuery = useQuery({
    queryKey: ['statistics', 'reminder'],
    queryFn: () => statisticsService.getReminder(),
    enabled: view === 'goals',
  });

  const months = useMemo(() => {
    const locale = resolveDateLocale(i18n.language);
    const all = (width: 'abbreviated' | 'wide') => Array.from({ length: 12 }, (_, i) =>
      String(locale.localize.month(i as 0, { width, context: 'standalone' })));
    return { short: all('abbreviated').map((m) => m.replace('.', '')), long: all('wide') };
  }, [i18n.language]);

  const data = query.data;
  // What the figures on screen are in, not what was just picked.
  const cur = (view === 'years' ? yearsQuery.data?.currency : undefined) ?? data?.currency ?? 'CHF';
  const shownYear = year ?? data?.year ?? 0;
  const money = (v: number) => formatMoneyMinor(v, cur);
  const tick = (v: number) => new Intl.NumberFormat(languageToLocale(i18n.language), { notation: 'compact', maximumFractionDigits: 2, useGrouping: true }).format(v / 100);

  const revenueLabels: Record<RevenueSource, string> = {
    services: t('statistics.source.services', 'Services'),
    prints: t('statistics.source.prints', 'Print sales'),
    photoSales: t('statistics.source.photoSales', 'Photo sales by card (gross)'),
    rebillMarkup: t('statistics.source.rebillMarkup', 'Markup on passed-on costs'),
    rebilledCosts: t('statistics.source.rebilledCosts', 'Passed-on costs'),
  };
  const costLabels: Record<CostSource, string> = {
    incoming: t('statistics.source.incoming', 'Incoming invoices'),
    expenses: t('statistics.source.expenses', 'Own expenses'),
  };
  // A source without a single amount is left out of chart, legend and table.
  const usedRevenue = (list: PeriodFigures[]) => REVENUE_KEYS.filter((k) => list.some((p) => p.revenue[k] !== 0));
  const usedCosts = (list: PeriodFigures[]) => COST_KEYS.filter((k) => list.some((p) => p.costs[k] !== 0));
  const revenueBars = (list: PeriodFigures[]): ChartSeries[] => usedRevenue(list)
    .map((k) => ({ key: k, label: revenueLabels[k], color: REVENUE_COLORS[k], values: list.map((p) => p.revenue[k]) }));
  const costBars = (list: PeriodFigures[]): ChartSeries[] => usedCosts(list)
    .map((k) => ({ key: k, label: costLabels[k], color: COST_COLORS[k], values: list.map((p) => p.costs[k]) }));
  const profitLine = (list: PeriodFigures[]): ChartSeries =>
    ({ key: 'profit', label: t('statistics.profit', 'Profit'), color: 'var(--ui-text-heading)', values: list.map((p) => p.profitMinor) });

  const forbidden = (error: unknown) => (error as { response?: { status?: number } })?.response?.status === 403;
  const errorText = (error: unknown) => (forbidden(error)
    ? t('statistics.completeViewRequired', 'The statistics cover the whole studio. Your account only sees its own documents, so they are not available to you. Ask a super admin.')
    : t('statistics.loadFailed', 'Could not load the statistics.'));
  const failed = (q: { error: unknown; refetch: () => unknown; isRefetching: boolean }) => (
    <Card><ErrorState size="inline" title={errorText(q.error)} onRetry={forbidden(q.error) ? undefined : () => q.refetch()} retrying={q.isRefetching} /></Card>
  );

  /** The figures of a chart as a table, one row per month or year. */
  const figuresTable = (list: PeriodFigures[], names: string[], first: string) => {
    const revenue = usedRevenue(list);
    const costs = usedCosts(list);
    const total = (pick: (p: PeriodFigures) => number) => list.reduce((sum, p) => sum + pick(p), 0);
    // The totals first: the split by source may need sideways scrolling.
    const columns: { label: string; pick: (p: PeriodFigures) => number; strong?: boolean }[] = [
      { label: t('statistics.revenue', 'Revenue'), pick: (p) => p.revenueMinor, strong: true },
      { label: t('statistics.costs', 'Costs'), pick: (p) => p.costMinor, strong: true },
      { label: t('statistics.profit', 'Profit'), pick: (p) => p.profitMinor, strong: true },
      ...(revenue.length > 1 ? revenue.map((k) => ({ label: revenueLabels[k], pick: (p: PeriodFigures) => p.revenue[k] })) : []),
      ...(costs.length > 1 ? costs.map((k) => ({ label: costLabels[k], pick: (p: PeriodFigures) => p.costs[k] })) : []),
    ];
    const cell = (strong?: boolean) => `text-right tabular-nums whitespace-nowrap ${strong ? 'font-semibold text-heading' : ''}`;
    return (
      <Table>
        <TableHead>
          <TableRow>
            <TableHeaderCell>{first}</TableHeaderCell>
            {columns.map((c) => <TableHeaderCell key={c.label} className="text-right">{c.label}</TableHeaderCell>)}
          </TableRow>
        </TableHead>
        <TableBody>
          {list.map((p, i) => (
            <TableRow key={names[i]}>
              <TableCell className="whitespace-nowrap">{names[i]}</TableCell>
              {columns.map((c) => <TableCell key={c.label} className={cell(c.strong)}>{money(c.pick(p))}</TableCell>)}
            </TableRow>
          ))}
          <TableRow>
            <TableCell className="font-semibold text-heading">{t('statistics.total', 'Total')}</TableCell>
            {columns.map((c) => <TableCell key={c.label} className={cell(true)}>{money(total(c.pick))}</TableCell>)}
          </TableRow>
        </TableBody>
      </Table>
    );
  };

  const yearView = (d: YearStatistics) => {
    // A year that has not started has no months behind it.
    const future = d.currentMonth === null && d.year > new Date().getFullYear();
    const until = future ? 0 : d.currentMonth ?? 12;
    // Compared over whole months only: the running month has just begun, last
    // year's is complete.
    const compared = d.currentMonth === null ? until : d.currentMonth - 1;
    const sum = (pick: (m: YearStatistics['months'][number]) => number, to = 12) => d.months.slice(0, to).reduce((s, m) => s + pick(m), 0);
    const revenue = sum((m) => m.revenueMinor);
    const costs = sum((m) => m.costMinor);
    const compare = (now: number, before: number) => {
      if (before === 0) return undefined;
      const change = new Intl.NumberFormat(languageToLocale(i18n.language), { style: 'percent', maximumFractionDigits: 0, signDisplay: 'exceptZero' }).format((now - before) / Math.abs(before));
      if (compared === 12) return t('statistics.compare', '{{change}} compared with {{year}}', { change, year: d.year - 1 });
      return t('statistics.compareMonths', '{{months}}: {{change}} compared with {{year}}', {
        months: compared === 1 ? months.short[0] : `${months.short[0]}–${months.short[compared - 1]}`, change, year: d.year - 1,
      });
    };
    const holidays = {
      label: t('statistics.holidays.title', 'Holidays'),
      values: d.months.map((m) => 1 - m.weight),
      describe: (i: number) => t('statistics.holidays.days', 'Days off: {{days}}', { days: d.months[i].holidayDays }),
    };
    const targetOf = (p: YearStatistics['revenueProgress']) => (p
      ? { label: t('statistics.goal.target', 'Monthly target'), values: p.targets } : undefined);
    const cumulative = ([
      ['revenue', d.revenueProgress, d.months.map((m) => m.goalRevenueMinor)],
      ['profit', d.profitProgress, d.months.map((m) => m.profitMinor)],
    ] as const).flatMap(([kind, progress, actual]) => (progress ? [{ kind, progress, actual }] : []));

    if (revenue === 0 && costs === 0 && !d.goal && d.months.every((m) => m.previousRevenueMinor === 0 && m.revenueMinor === 0)) {
      return <Card><EmptyState size="inline" icon={<BarChart3 />} title={t('statistics.empty', 'No revenue or costs in {{year}} yet.', { year: d.year })} /></Card>;
    }
    return (
      <div className="space-y-6">
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
          <Figure label={t('statistics.revenue', 'Revenue')} hint={t('statistics.skontoHint', 'Early-payment discounts are not deducted, as in the tax report.')} value={money(revenue)} sub={compare(sum((m) => m.revenueMinor, compared), sum((m) => m.previousRevenueMinor, compared))} />
          <Figure label={t('statistics.costs', 'Costs')} hint={t('statistics.costsHint', 'Costs passed on to a client count in the month of that client invoice, even if that lies outside the period shown. In the tax report they count on the supplier\'s date.')} value={money(costs)} />
          <Figure label={t('statistics.profit', 'Profit')} value={money(revenue - costs)} sub={compare(sum((m) => m.profitMinor, compared), sum((m) => m.previousProfitMinor, compared))} />
        </div>

        {(d.openDepositsMinor > 0 || d.pendingRebillMinor > 0) && (
          <Notice tone="neutral">
            {d.openDepositsMinor > 0 && <p>{t('statistics.openDeposits', 'Deposits received, not invoiced yet: {{amount}}. They count once they are on an invoice.', { amount: money(d.openDepositsMinor) })}</p>}
            {d.pendingRebillMinor > 0 && <p>{t('statistics.pendingRebill', 'Costs still to pass on to clients: {{amount}}', { amount: money(d.pendingRebillMinor) })}</p>}
          </Notice>
        )}
        {d.currencies.length > 1 && (
          <Notice tone="neutral">{t('statistics.otherCurrencies', 'Only figures in {{currency}}. There is also revenue in {{others}}: choose the currency above.', { currency: cur, others: d.currencies.filter((c) => c !== cur).join(', ') })}</Notice>
        )}
        {d.chfExpensesLeftOut && <ChfExpensesNotice currency={cur} />}
        {d.goal && d.goal.currency !== cur && (
          <Notice tone="neutral">{t('statistics.goal.otherCurrency', 'The goal for {{year}} is set in {{currency}} and is not shown here.', { year: d.year, currency: d.goal.currency })}</Notice>
        )}

        {(d.revenueProgress || d.profitProgress) && (
          <div className="grid gap-6 lg:grid-cols-2">
            {d.revenueProgress && <GoalProgressCard kind="revenue" progress={d.revenueProgress} year={d.year} currency={cur} />}
            {d.profitProgress && <GoalProgressCard kind="profit" progress={d.profitProgress} year={d.year} currency={cur} />}
          </div>
        )}

        <ChartCard title={t('statistics.chart.revenue', 'Revenue by month')} hint={d.revenueProgress && d.months.some((m) => m.revenue.rebilledCosts) ? t('statistics.chart.revenueHint', 'Passed-on costs do not count towards the target.') : undefined}>
          <PeriodChart
            labels={months.short}
            titles={months.long}
            bars={revenueBars(d.months)}
            lines={d.months.some((m) => m.previousRevenueMinor !== 0) ? [{
              key: 'previous',
              label: t('statistics.previousRevenue', 'Revenue {{year}}', { year: d.year - 1 }),
              color: 'var(--ui-text-muted)',
              values: d.months.map((m) => m.previousRevenueMinor),
            }] : []}
            target={targetOf(d.revenueProgress)}
            shade={holidays}
            totalLabel={t('statistics.revenue', 'Revenue')}
            format={money}
            formatTick={tick}
            ariaLabel={t('statistics.chart.revenue', 'Revenue by month')}
          />
        </ChartCard>

        <ChartCard title={t('statistics.chart.profit', 'Costs and profit by month')}>
          <PeriodChart
            labels={months.short}
            titles={months.long}
            bars={costBars(d.months)}
            lines={[{ ...profitLine(d.months), values: d.months.map((m, i) => (i < until ? m.profitMinor : null)) }]}
            target={d.profitProgress ? { label: t('statistics.goal.profitTarget', 'Profit target'), values: d.profitProgress.targets } : undefined}
            shade={holidays}
            totalLabel={t('statistics.costs', 'Costs')}
            format={money}
            formatTick={tick}
            ariaLabel={t('statistics.chart.profit', 'Costs and profit by month')}
          />
        </ChartCard>

        {cumulative.length > 0 && (
          <div className={`grid gap-6 ${cumulative.length > 1 ? 'xl:grid-cols-2' : ''}`}>
            {cumulative.map(({ kind, progress, actual }) => {
              const title = kind === 'revenue'
                ? t('statistics.chart.revenueYear', 'Revenue goal over the year')
                : t('statistics.chart.profitYear', 'Profit goal over the year');
              return (
                <ChartCard key={kind} title={title}>
                  <PeriodChart
                    labels={months.short}
                    titles={months.long}
                    lines={[
                      { key: 'target', label: t('statistics.goal.plan', 'Plan'), color: 'var(--ui-text-muted)', dashed: true, values: running(progress.targets) },
                      { key: 'actual', label: t('statistics.goal.actual', 'Reached so far'), color: 'var(--chart-1)', values: running(actual, until) },
                    ]}
                    shade={holidays}
                    format={money}
                    formatTick={tick}
                    ariaLabel={title}
                  />
                </ChartCard>
              );
            })}
          </div>
        )}

        {figuresTable(d.months, months.long, t('statistics.month', 'Month'))}
      </div>
    );
  };

  const yearsView = () => {
    if (yearsQuery.isError) return failed(yearsQuery);
    if (!yearsQuery.data) return <Loading />;
    const { years, chfExpensesLeftOut } = yearsQuery.data;
    if (!years.length) return <Card><EmptyState size="inline" icon={<BarChart3 />} title={t('statistics.emptyYears', 'No revenue or costs yet.')} /></Card>;
    const labels = years.map((y) => String(y.year));
    return (
      <div className="space-y-6">
        {chfExpensesLeftOut && <ChfExpensesNotice currency={cur} />}
        <ChartCard title={t('statistics.chart.revenuePerYear', 'Revenue by year')} hint={years.some((y) => y.revenueGoalMinor && y.revenue.rebilledCosts) ? t('statistics.chart.revenueHint', 'Passed-on costs do not count towards the target.') : undefined}>
          <PeriodChart
            labels={labels}
            bars={revenueBars(years)}
            target={{ label: t('statistics.goal.revenue', 'Revenue goal'), values: years.map((y) => y.revenueGoalMinor) }}
            totalLabel={t('statistics.revenue', 'Revenue')}
            format={money}
            formatTick={tick}
            ariaLabel={t('statistics.chart.revenuePerYear', 'Revenue by year')}
          />
        </ChartCard>
        <ChartCard title={t('statistics.chart.profitPerYear', 'Costs and profit by year')} hint={years.some((y) => y.revenue.rebilledCosts) ? t('statistics.costsHint', 'Costs passed on to a client count in the month of that client invoice, even if that lies outside the period shown. In the tax report they count on the supplier\'s date.') : undefined}>
          <PeriodChart
            labels={labels}
            bars={costBars(years)}
            lines={[profitLine(years)]}
            target={{ label: t('statistics.goal.profit', 'Profit goal'), values: years.map((y) => y.profitGoalMinor) }}
            totalLabel={t('statistics.costs', 'Costs')}
            format={money}
            formatTick={tick}
            ariaLabel={t('statistics.chart.profitPerYear', 'Costs and profit by year')}
          />
        </ChartCard>
        {figuresTable(years, labels, t('statistics.year', 'Year'))}
      </div>
    );
  };

  return (
    <div>
      <SectionPageHeader
        feature="financialStatistics"
        icon={BarChart3}
        title={t('statistics.title', 'Statistics')}
        description={t('statistics.intro', 'Revenue, costs and profit by month and year. Invoices count on their issue date, without VAT. A guideline, not a tax document.')}
      />
      {query.isError && !data ? failed(query) : !data ? <Loading /> : (
        <>
          <div className="mb-6 flex flex-wrap items-end justify-between gap-3">
            <Tabs<View>
              aria-label={t('statistics.title', 'Statistics')}
              value={view}
              onChange={(next) => leaving(() => setView(next))}
              items={[
                { id: 'year', label: t('statistics.tab.year', 'Year') },
                { id: 'years', label: t('statistics.tab.years', 'All years') },
                { id: 'goals', label: t('statistics.tab.goals', 'Goals') },
              ]}
            />
            <div className="flex items-center gap-2">
              {view !== 'years' && (
                <>
                  <Button variant="ghost" size="sm" aria-label={t('statistics.previousYear', 'Previous year')} disabled={shownYear <= 2000} onClick={() => leaving(() => setYear(shownYear - 1))}><ChevronLeft className="w-4 h-4" /></Button>
                  <span className="text-lg font-semibold tabular-nums text-heading" aria-live="polite">{shownYear}</span>
                  <Button variant="ghost" size="sm" aria-label={t('statistics.nextYear', 'Next year')} disabled={shownYear >= 2100} onClick={() => leaving(() => setYear(shownYear + 1))}><ChevronRight className="w-4 h-4" /></Button>
                </>
              )}
              {view !== 'goals' && data.currencies.length > 1 && (
                <select aria-label={t('statistics.currency', 'Currency')} value={cur} onChange={(e) => setCurrency(e.target.value)} className={selectCls} style={{ width: 'auto' }}>
                  {data.currencies.map((c) => <option key={c} value={c}>{c}</option>)}
                </select>
              )}
            </div>
          </div>
          {view === 'year' && yearView(data)}
          {view === 'years' && yearsView()}
          {view === 'goals' && (reminderQuery.isError ? failed(reminderQuery) : !reminderQuery.data || query.isPlaceholderData ? <Loading /> : (
            <GoalsForm
              // A fresh form when the stored values change (another year, a
              // save), not on every refetch: that would drop a draft.
              key={`${data.year}-${JSON.stringify([data.goal, reminderQuery.data])}`}
              year={data.year}
              currency={data.defaultCurrency}
              goal={data.goal}
              reminder={reminderQuery.data}
              monthNames={months.long}
              canEdit={hasPermission('accounting.manage')}
            />
          ))}
        </>
      )}
    </div>
  );
};

const Figure: React.FC<{ label: string; value: string; sub?: string; hint?: string }> = ({ label, value, sub, hint }) => (
  <Card padding="md">
    <p className="relative text-sm text-soft">{label}{hint && <InfoHint text={hint} className="ml-1.5" />}</p>
    <p className="mt-1 text-2xl font-bold text-heading break-words">{value}</p>
    {sub && <p className="mt-1 text-xs text-muted">{sub}</p>}
  </Card>
);

const ChartCard: React.FC<{ title: string; hint?: string; children: React.ReactNode }> = ({ title, hint, children }) => (
  <Card padding="md">
    <h2 className="text-base font-semibold text-heading">{title}</h2>
    {hint && <p className="text-xs text-muted">{hint}</p>}
    <div className="mt-4">{children}</div>
  </Card>
);

export default StatisticsPage;
