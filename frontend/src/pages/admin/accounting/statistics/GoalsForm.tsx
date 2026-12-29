/** Goals, holidays and the reminder of one year. */
import React, { useMemo, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { Plus, Trash2 } from 'lucide-react';
import { Button, Card, Input, LocalizedDateInput, Notice, Switch } from '../../../../components/common';
import { DecimalInput } from '../../../../components/common/DecimalInput';
import { SettingsSaveBar } from '../../../../components/admin/SettingsSaveBar';
import { useMutationWithToast } from '../../../../hooks';
import { formatMoneyMinor, toMinor } from '../../../../utils/money';
import { statisticsService, type FinancialGoal, type GoalReminder, type Holiday } from '../../../../services/statistics.service';
import { labelCls, selectCls } from '../shared';

interface Props {
  year: number;
  currency: string;
  goal: FinancialGoal | null;
  reminder: GoalReminder;
  monthNames: string[];
  /** Without accounting.manage the form only shows the values. */
  canEdit: boolean;
}

const major = (minor: number | null | undefined) => (minor == null ? NaN : minor / 100);
const minorOrNull = (value: number) => (Number.isFinite(value) ? toMinor(value) : null);

export const GoalsForm: React.FC<Props> = ({ year, currency, goal, reminder, monthNames, canEdit }) => {
  const { t } = useTranslation();
  const qc = useQueryClient();
  // Set before the business currency changed: the number means something else
  // now, so it is not filled in but has to be entered again.
  const oldCurrency = goal && goal.currency !== currency && (goal.revenueGoalMinor !== null || goal.profitGoalMinor !== null) ? goal.currency : null;
  const loaded = useMemo(() => ({
    goal: {
      revenueGoalMinor: oldCurrency ? null : goal?.revenueGoalMinor ?? null,
      profitGoalMinor: oldCurrency ? null : goal?.profitGoalMinor ?? null,
      holidays: goal?.holidays ?? [],
    },
    reminder: { enabled: reminder.enabled, adminIds: reminder.adminIds },
  }), [goal, reminder, oldCurrency]);
  // The two parts are saved one after the other; a failure of the second must
  // not leave the first one looking unsaved.
  const [savedReminder, setSavedReminder] = useState(loaded.reminder);

  const [revenue, setRevenue] = useState(major(loaded.goal.revenueGoalMinor));
  const [profit, setProfit] = useState(major(loaded.goal.profitGoalMinor));
  const [holidays, setHolidays] = useState<Holiday[]>(loaded.goal.holidays);
  const [enabled, setEnabled] = useState(loaded.reminder.enabled);
  const [adminIds, setAdminIds] = useState(loaded.reminder.adminIds);

  const draft = {
    goal: { revenueGoalMinor: minorOrNull(revenue), profitGoalMinor: minorOrNull(profit), holidays },
    reminder: { enabled, adminIds },
  };
  const goalDirty = JSON.stringify(draft.goal) !== JSON.stringify(loaded.goal);
  const reminderDirty = JSON.stringify(draft.reminder) !== JSON.stringify(savedReminder);

  const discard = () => {
    setRevenue(major(loaded.goal.revenueGoalMinor));
    setProfit(major(loaded.goal.profitGoalMinor));
    setHolidays(loaded.goal.holidays);
    setEnabled(savedReminder.enabled);
    setAdminIds(savedReminder.adminIds);
  };

  const save = useMutationWithToast({
    mutationFn: async () => {
      // The reminder first: it is the one the server can refuse for a reason
      // the form cannot see (an admin who lost the role meanwhile).
      if (reminderDirty) {
        await statisticsService.saveReminder(draft.reminder);
        setSavedReminder(draft.reminder);
      }
      if (goalDirty) await statisticsService.saveGoal(year, draft.goal);
    },
    successMessage: t('statistics.goals.saved', 'Goals saved.'),
    errorMessage: (e: any) => e?.response?.data?.error || e.message || t('statistics.goals.saveFailed', 'Could not save the goals.'),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['statistics'] }),
  });

  const setHoliday = (index: number, patch: Partial<Holiday>) =>
    setHolidays((list) => list.map((h, i) => (i === index ? { ...h, ...patch } : h)));
  const addMonth = (month: number) => {
    const mm = String(month).padStart(2, '0');
    const last = new Date(Date.UTC(year, month, 0)).getUTCDate();
    setHolidays((list) => [...list, { from: `${year}-${mm}-01`, to: `${year}-${mm}-${last}`, label: '' }]);
  };
  const broken = (h: Holiday) => !h.from || !h.to || h.from > h.to;
  const outside = (h: Holiday) => !broken(h) && (h.to < `${year}-01-01` || h.from > `${year}-12-31`);
  const recipientMissing = enabled && adminIds.length === 0;
  // An untouched reminder (its last recipient lost the role) must not block
  // the goals.
  const valid = !holidays.some((h) => broken(h) || outside(h)) && !(recipientMissing && reminderDirty)
    && !(revenue < 0) && !(profit < 0);

  return (
    <fieldset disabled={!canEdit} className="space-y-6 max-w-3xl">
      {!canEdit && <Notice tone="neutral">{t('statistics.goals.readOnly', 'You can see the goals, but your role cannot change them.')}</Notice>}
      {oldCurrency && goal && (
        <Notice tone="warning">
          {t('statistics.goals.currencyChanged', 'The goals were set in {{old}} ({{amounts}}). Enter them again in {{currency}}; until then there is no goal and no reminder.', {
            old: oldCurrency,
            currency,
            amounts: [goal.revenueGoalMinor, goal.profitGoalMinor].filter((v) => v !== null).map((v) => formatMoneyMinor(v, oldCurrency)).join(' / '),
          })}
        </Notice>
      )}
      <Card padding="md">
        <h2 className="text-lg font-semibold text-heading">{t('statistics.goals.title', 'Goals for {{year}}', { year })}</h2>
        <p className="mt-1 text-sm text-soft">{t('statistics.goals.hint', 'The goal is spread over the months you work. Leave a field empty for no goal.')}</p>
        <div className="mt-4 grid gap-4 sm:grid-cols-2">
          <div>
            <label htmlFor="goal-revenue" className={labelCls}>{t('statistics.goal.revenue', 'Revenue goal')} ({currency})</label>
            <DecimalInput id="goal-revenue" value={revenue} onChange={setRevenue} fractionDigits={2} className={selectCls} />
            <p className="mt-1 text-xs text-muted">{t('statistics.goals.revenueHint', 'Costs you pass on to a client do not count, only your markup on them.')}</p>
          </div>
          <div>
            <label htmlFor="goal-profit" className={labelCls}>{t('statistics.goal.profit', 'Profit goal')} ({currency})</label>
            <DecimalInput id="goal-profit" value={profit} onChange={setProfit} fractionDigits={2} className={selectCls} />
            <p className="mt-1 text-xs text-muted">{t('statistics.goals.profitHint', 'Revenue minus all recorded costs.')}</p>
          </div>
        </div>
      </Card>

      <Card padding="md">
        <h2 className="text-lg font-semibold text-heading">{t('statistics.holidays.title', 'Holidays')}</h2>
        <p className="mt-1 text-sm text-soft">{t('statistics.holidays.hint', 'Days off lower the target of their month, and the other months carry a little more. A month that is off completely has no target.')}</p>
        <ul className="mt-4 space-y-3">
          {holidays.map((h, i) => (
            <li key={i} className="grid gap-3 sm:grid-cols-[1fr_1fr_1.5fr_auto] sm:items-start">
              <LocalizedDateInput
                label={t('statistics.holidays.from', 'First day')}
                value={h.from}
                onChange={(from) => setHoliday(i, { from, ...(from && (!h.to || h.to < from) ? { to: from } : {}) })}
                disabled={!canEdit}
                error={outside(h) ? t('statistics.holidays.outside', 'Not in {{year}}', { year }) : undefined}
              />
              <LocalizedDateInput
                label={t('statistics.holidays.to', 'Last day')}
                value={h.to}
                min={h.from || undefined}
                onChange={(to) => setHoliday(i, { to })}
                disabled={!canEdit}
                error={broken(h) && h.from && h.to ? t('statistics.holidays.order', 'Ends before it starts') : undefined}
              />
              <Input
                label={t('statistics.holidays.label', 'Name (optional)')}
                maxLength={80}
                value={h.label}
                onChange={(e) => setHoliday(i, { label: e.target.value })}
              />
              <Button variant="ghost" className="justify-self-end sm:mt-7" aria-label={t('statistics.holidays.remove', 'Remove holiday')} onClick={() => setHolidays((list) => list.filter((_, j) => j !== i))}>
                <Trash2 className="w-4 h-4" />
              </Button>
            </li>
          ))}
        </ul>
        {holidays.some((h) => !h.from || !h.to) && <p className="mt-3 text-xs text-warning-text">{t('statistics.holidays.missing', 'Enter the first and the last day of every holiday.')}</p>}
        {canEdit && (
          <div className="mt-4 flex flex-wrap items-center gap-3">
            <Button variant="outline" size="sm" leftIcon={<Plus className="w-4 h-4" />} onClick={() => setHolidays((list) => [...list, { from: '', to: '', label: '' }])}>
              {t('statistics.holidays.add', 'Add holiday')}
            </Button>
            <select aria-label={t('statistics.holidays.addMonth', 'Add a whole month…')} value="" onChange={(e) => addMonth(Number(e.target.value))} className={selectCls} style={{ width: 'auto' }}>
              <option value="">{t('statistics.holidays.addMonth', 'Add a whole month…')}</option>
              {monthNames.map((name, i) => <option key={name} value={i + 1}>{name}</option>)}
            </select>
          </div>
        )}
      </Card>

      <Card padding="md">
        <h2 className="text-lg font-semibold text-heading">{t('statistics.reminder.title', 'Reminder')}</h2>
        <div className="mt-3">
          <Switch
            checked={enabled}
            onChange={setEnabled}
            disabled={!canEdit}
            label={t('statistics.reminder.enable', 'Send an email a week before the month ends when something is still missing')}
          />
        </div>
        <p className="mt-2 text-sm text-soft">{t('statistics.reminder.hint', 'At most one email a month, and none when you are on track. Only super admins can get it, because it shows figures of the whole studio.')}</p>
        <fieldset disabled={!canEdit || !enabled} className="mt-3 space-y-2">
          <legend className={labelCls}>{t('statistics.reminder.recipients', 'Send to')}</legend>
          {reminder.admins.map((a) => (
            <label key={a.id} className="flex items-center gap-2 text-sm text-body">
              <input
                type="checkbox"
                checked={adminIds.includes(a.id)}
                onChange={(e) => setAdminIds((ids) => (e.target.checked ? [...ids, a.id] : ids.filter((id) => id !== a.id)))}
              />
              <span className="min-w-0 break-words">{a.username} ({a.email})</span>
            </label>
          ))}
          {recipientMissing && <p className="text-xs text-warning-text">{t('statistics.reminder.recipientMissing', 'Choose who gets the reminder.')}</p>}
        </fieldset>
      </Card>

      {canEdit && <SettingsSaveBar isDirty={goalDirty || reminderDirty} isSaving={save.isPending} canSave={valid} onSave={() => save.mutate()} onDiscard={discard} />}
    </fieldset>
  );
};
