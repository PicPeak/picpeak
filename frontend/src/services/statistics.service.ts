import { api } from '../config/api';

export type RevenueSource = 'services' | 'prints' | 'photoSales' | 'rebillMarkup' | 'rebilledCosts';
export type CostSource = 'incoming' | 'expenses';

export interface PeriodFigures {
  revenue: Record<RevenueSource, number>;
  costs: Record<CostSource, number>;
  revenueMinor: number;
  costMinor: number;
  profitMinor: number;
  /** Revenue without passed-on costs: what the revenue goal counts. */
  goalRevenueMinor: number;
}

export interface MonthFigures extends PeriodFigures {
  month: number;
  previousRevenueMinor: number;
  previousProfitMinor: number;
  holidayDays: number;
  /** 1 for a full working month, 0 for one entirely off. */
  weight: number;
}

export interface Holiday { from: string; to: string; label: string }

export interface FinancialGoal {
  year: number;
  currency: string;
  revenueGoalMinor: number | null;
  profitGoalMinor: number | null;
  holidays: Holiday[];
}

export interface GoalProgress {
  goalMinor: number;
  targets: number[];
  actualMinor: number;
  remainingMinor: number;
  /** Only for the running year. */
  thisMonth: { targetMinor: number; actualMinor: number; missingMinor: number; catchUpMinor: number } | null;
}

export interface YearStatistics {
  year: number;
  currency: string;
  defaultCurrency: string;
  currencies: string[];
  currentMonth: number | null;
  months: MonthFigures[];
  goal: FinancialGoal | null;
  revenueProgress: GoalProgress | null;
  profitProgress: GoalProgress | null;
  openDepositsMinor: number;
  pendingRebillMinor: number;
  chfExpensesLeftOut: boolean;
}

export interface YearFigures extends PeriodFigures {
  year: number;
  revenueGoalMinor: number | null;
  profitGoalMinor: number | null;
}

export interface GoalReminder {
  enabled: boolean;
  adminIds: number[];
  admins: { id: number; username: string; email: string }[];
}

const BASE = '/admin/statistics';

export const statisticsService = {
  async getYear(year?: number, currency?: string): Promise<YearStatistics> {
    const { data } = await api.get(BASE, { params: { year, currency } }); return data;
  },
  async getYears(currency?: string): Promise<{ currency: string; chfExpensesLeftOut: boolean; years: YearFigures[] }> {
    const { data } = await api.get(`${BASE}/years`, { params: { currency } }); return data;
  },
  async saveGoal(year: number, goal: Pick<FinancialGoal, 'revenueGoalMinor' | 'profitGoalMinor' | 'holidays'>): Promise<FinancialGoal> {
    const { data } = await api.put(`${BASE}/goals/${year}`, goal); return data.goal;
  },
  async getReminder(): Promise<GoalReminder> { const { data } = await api.get(`${BASE}/reminder`); return data; },
  async saveReminder(payload: Pick<GoalReminder, 'enabled' | 'adminIds'>): Promise<GoalReminder> {
    const { data } = await api.put(`${BASE}/reminder`, payload); return data;
  },
};
