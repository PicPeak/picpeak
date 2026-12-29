import React from 'react';
import { useTranslation } from 'react-i18next';
import { CheckCircle2, Target } from 'lucide-react';
import { Card, InfoHint } from '../../../../components/common';
import { formatMoneyMinor } from '../../../../utils/money';
import type { GoalProgress } from '../../../../services/statistics.service';

/** One yearly goal: how far, what this month needs, and what catching up would take. */
export const GoalProgressCard: React.FC<{ kind: 'revenue' | 'profit'; progress: GoalProgress; year: number; currency: string }> = ({ kind, progress, year, currency }) => {
  const { t } = useTranslation();
  const money = (v: number) => formatMoneyMinor(v, currency);
  const { goalMinor, actualMinor, remainingMinor, thisMonth } = progress;
  const percent = goalMinor > 0 ? Math.round((actualMinor / goalMinor) * 100) : 100;
  const title = `${kind === 'revenue' ? t('statistics.goal.revenue', 'Revenue goal') : t('statistics.goal.profit', 'Profit goal')} ${year}`;
  return (
    <Card padding="md">
      <div className="flex items-center justify-between gap-3">
        <h2 className="flex items-center gap-2 text-sm font-semibold text-heading"><Target className="w-4 h-4 text-muted" />{title}</h2>
        <span className="text-sm tabular-nums text-body">{percent}%</span>
      </div>
      <p className="mt-1 text-2xl font-bold text-heading break-words">{money(actualMinor)}</p>
      <p className="text-sm text-soft">{t('statistics.goal.of', 'of {{goal}}', { goal: money(goalMinor) })}</p>
      <div role="progressbar" aria-label={title} aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.min(100, Math.max(0, percent))} className="mt-3 h-2 rounded-full bg-fill overflow-hidden">
        <div className="h-full rounded-full bg-chart-1" style={{ width: `${Math.min(100, Math.max(0, percent))}%` }} />
      </div>
      {remainingMinor === 0 ? (
        <p className="mt-3 flex items-center gap-1.5 text-sm text-success-text"><CheckCircle2 className="w-4 h-4" />{t('statistics.goal.reached', 'Yearly goal reached')}</p>
      ) : thisMonth && (
        <dl className="mt-3 space-y-1 text-sm">
          <Row label={t('statistics.goal.monthTarget', 'Target this month')} value={money(thisMonth.targetMinor)} />
          <Row label={t('statistics.goal.monthActual', 'So far this month')} value={money(thisMonth.actualMinor)} />
          <Row
            strong
            label={t('statistics.goal.monthMissing', 'Still missing this month')}
            value={money(thisMonth.missingMinor)}
            hint={thisMonth.missingMinor < thisMonth.targetMinor - thisMonth.actualMinor
              ? t('statistics.goal.ahead', 'Earlier months were ahead of plan, so less is missing than this month alone suggests.')
              : undefined}
          />
          <Row label={t('statistics.goal.catchUp', 'Needed this month to catch up')} value={money(thisMonth.catchUpMinor)} />
        </dl>
      )}
    </Card>
  );
};

const Row: React.FC<{ label: string; value: string; strong?: boolean; hint?: string }> = ({ label, value, strong, hint }) => (
  <div className={`relative flex justify-between gap-3 ${strong ? 'font-semibold text-heading' : 'text-body'}`}>
    <dt>{label}{hint && <InfoHint text={hint} className="ml-1.5" />}</dt><dd className="tabular-nums whitespace-nowrap">{value}</dd>
  </div>
);
