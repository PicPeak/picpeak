import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter } from 'react-router-dom';
import type { YearStatistics } from '../../../../services/statistics.service';

const service = vi.hoisted(() => ({ getYear: vi.fn(), getYears: vi.fn(), saveGoal: vi.fn(), getReminder: vi.fn(), saveReminder: vi.fn() }));
const access = vi.hoisted(() => ({ manage: true }));
vi.mock('../../../../services/statistics.service', () => ({ statisticsService: service }));
vi.mock('../../../../contexts/PermissionsContext', () => ({
  usePermissions: () => ({ hasPermission: () => access.manage, isSuperAdmin: true }),
}));
vi.mock('../../../../contexts/FeatureFlagsContext', async (original) => ({
  ...(await original<object>()),
  useFeatureFlags: () => ({ flags: { accounting: true, financialStatistics: true } }),
}));
vi.mock('../../../../hooks/usePublicSettings', () => ({ usePublicSettings: () => ({ data: {} }) }));

import { StatisticsPage } from '../StatisticsPage';
import { StatisticsDashboardSection } from '../../../../components/admin/StatisticsDashboardSection';

const months = Array.from({ length: 12 }, (_, i) => ({
  month: i + 1,
  revenue: { services: i < 3 ? 100000 : 0, prints: 0, photoSales: i === 0 ? 5000 : 0, rebillMarkup: 0, rebilledCosts: 0 },
  costs: { incoming: i === 1 ? 20000 : 0, expenses: 0 },
  revenueMinor: i === 0 ? 105000 : i < 3 ? 100000 : 0,
  costMinor: i === 1 ? 20000 : 0,
  profitMinor: i === 0 ? 105000 : i === 1 ? 80000 : i === 2 ? 100000 : 0,
  goalRevenueMinor: i === 0 ? 105000 : i < 3 ? 100000 : 0,
  // Last year earned far more after March: a full-year comparison would show a fall.
  previousRevenueMinor: i < 3 ? 50000 : 900000,
  previousProfitMinor: 0,
  holidayDays: i === 6 ? 31 : 0,
  weight: i === 6 ? 0 : 1,
}));
const year = (over: Partial<YearStatistics> = {}): YearStatistics => ({
  year: 2026, currency: 'CHF', defaultCurrency: 'CHF', currencies: ['CHF'], currentMonth: 3, months,
  goal: { year: 2026, currency: 'CHF', revenueGoalMinor: 1100000, profitGoalMinor: null, holidays: [{ from: '2026-07-01', to: '2026-07-31', label: '' }] },
  revenueProgress: {
    goalMinor: 1100000, targets: months.map((m) => (m.weight ? 100000 : 0)), actualMinor: 305000, remainingMinor: 795000,
    thisMonth: { targetMinor: 100000, actualMinor: 90000, missingMinor: 10000, catchUpMinor: 12345 },
  },
  profitProgress: null, openDepositsMinor: 0, pendingRebillMinor: 7700, chfExpensesLeftOut: false, ...over,
});

const show = (node: React.ReactElement) => render(
  <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
    <MemoryRouter>{node}</MemoryRouter>
  </QueryClientProvider>,
);

beforeEach(() => {
  vi.clearAllMocks();
  Object.assign(access, { manage: true });
  service.getYear.mockResolvedValue(year());
  service.getReminder.mockResolvedValue({ enabled: false, adminIds: [], admins: [{ id: 4, username: 'studio', email: 'studio@example.com' }] });
  service.saveReminder.mockResolvedValue({});
  service.saveGoal.mockResolvedValue({});
});

describe('StatisticsPage', () => {
  it('compares the running year with the same months of the year before', async () => {
    show(<StatisticsPage />);
    // 2050 against 1000: January and February, not the running March and not all of 2025.
    expect(await screen.findByText(/^Jan–Feb: \+105\s?% compared with 2025/)).toBeInTheDocument();
  });

  it('shows the catch-up amount beside the fixed monthly target and what is still to rebill', async () => {
    show(<StatisticsPage />);
    const row = (await screen.findByText('Needed this month to catch up')).parentElement!;
    expect(row).toHaveTextContent('123.45');
    expect(screen.getByText('Target this month').parentElement).toHaveTextContent('000.00');
    expect(screen.getByText(/Costs still to pass on/)).toHaveTextContent('77.00');
  });

  it('draws no profit for months that have not come yet', async () => {
    const { container } = show(<StatisticsPage />);
    await screen.findByText('Costs and profit by month');
    const line = container.querySelector('g[data-series="profit"] polyline')!;
    expect(line.getAttribute('points')!.split(' ')).toHaveLength(3);
  });

  it('leaves out sources without an amount', async () => {
    show(<StatisticsPage />);
    const table = await screen.findByRole('table');
    expect(within(table).getByText('Services')).toBeInTheDocument();
    expect(within(table).queryByText('Print sales')).toBeNull();
  });

  it('says when passed-on costs count, also in a year without any and over all years', async () => {
    // A December bill passed on in January is missing from the year before too.
    const { costMinor, profitMinor, revenueMinor, costs, revenue } = months[0];
    service.getYears.mockResolvedValue({
      currency: 'CHF', chfExpensesLeftOut: false,
      years: [{ year: 2026, costMinor, profitMinor, revenueMinor, costs, revenue: { ...revenue, rebilledCosts: 8840 }, revenueGoalMinor: null, profitGoalMinor: null }],
    });
    show(<StatisticsPage />);
    expect(await screen.findByRole('button', { name: /count in the month of that client invoice/ })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('tab', { name: 'All years' }));
    const chart = (await screen.findByText('Costs and profit by year')).parentElement!;
    expect(chart).toHaveTextContent(/count in the month of that client invoice/);
  });

  it('says why an admin with own documents only gets no figures', async () => {
    service.getYear.mockRejectedValue({ response: { status: 403, data: { code: 'CRM_COMPLETE_VIEW_REQUIRED' } } });
    show(<StatisticsPage />);
    expect(await screen.findByText(/cover the whole studio/)).toBeInTheDocument();
  });

  it('saves only what changed in the goals form', async () => {
    show(<StatisticsPage />);
    fireEvent.click(await screen.findByRole('tab', { name: 'Goals' }));
    const input = await screen.findByLabelText(/Profit goal/);
    fireEvent.change(input, { target: { value: '5000,50' } });
    fireEvent.blur(input);
    fireEvent.click(await screen.findByRole('button', { name: /save/i }));
    await waitFor(() => expect(service.saveGoal).toHaveBeenCalledWith(2026, expect.objectContaining({ revenueGoalMinor: 1100000, profitGoalMinor: 500050 })));
    expect(service.saveReminder).not.toHaveBeenCalled();
  });

  it('does not carry a goal over to another business currency', async () => {
    service.getYear.mockResolvedValue(year({ defaultCurrency: 'EUR', currency: 'EUR', revenueProgress: null }));
    show(<StatisticsPage />);
    fireEvent.click(await screen.findByRole('tab', { name: 'Goals' }));
    expect(await screen.findByLabelText(/Revenue goal/)).toHaveValue('');
    expect(screen.getByText(/goals were set in CHF/)).toHaveTextContent('11,000.00');
  });

  it('keeps the draft when the goal cannot be saved after the reminder was', async () => {
    service.saveGoal.mockRejectedValue(new Error('no'));
    show(<StatisticsPage />);
    fireEvent.click(await screen.findByRole('tab', { name: 'Goals' }));
    const input = await screen.findByLabelText(/Profit goal/);
    fireEvent.change(input, { target: { value: '5000' } });
    fireEvent.blur(input);
    fireEvent.click(screen.getByRole('switch'));
    fireEvent.click(screen.getByRole('checkbox', { name: /studio/ }));
    fireEvent.click(screen.getByRole('button', { name: /save/i }));
    await waitFor(() => expect(service.saveGoal).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(screen.getByRole('button', { name: /save/i })).toBeEnabled());
    fireEvent.click(screen.getByRole('button', { name: /save/i }));
    await waitFor(() => expect(service.saveGoal).toHaveBeenCalledTimes(2));
    expect(service.saveReminder).toHaveBeenCalledTimes(1);
    expect(input).toHaveValue('5000.00');
  });

  it('is read-only without accounting.manage', async () => {
    access.manage = false;
    show(<StatisticsPage />);
    fireEvent.click(await screen.findByRole('tab', { name: 'Goals' }));
    expect(await screen.findByLabelText(/Profit goal/)).toBeDisabled();
    expect(screen.queryByRole('button', { name: 'Add holiday' })).toBeNull();
  });
});

describe('StatisticsDashboardSection', () => {
  it('shows this month to a super admin', async () => {
    show(<StatisticsDashboardSection />);
    expect(await screen.findByText('This month')).toBeInTheDocument();
  });
});
