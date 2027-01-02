/**
 * The internal deadline countdown (migration 423): calendar days against the
 * browser's date, days below two weeks, whole weeks from there, and the tone.
 */
import { describe, expect, it } from 'vitest';
import { internalDeadlineCountdown, parseDeadline } from '../internalDeadline';

/** A local date-time, so the tests mean the same day in every TZ the runner has. */
const local = (y: number, m: number, d: number, h = 12) => new Date(y, m - 1, d, h);
const NOW = local(2027, 1, 10);
const iso = (daysFromNow: number) => {
  const d = new Date(NOW.getFullYear(), NOW.getMonth(), NOW.getDate() + daysFromNow);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};
const at = (daysFromNow: number, now = NOW) => internalDeadlineCountdown(iso(daysFromNow), now);

describe('internalDeadlineCountdown', () => {
  it.each([
    [-14, 'overdue', 14, 'danger'],
    [-3, 'overdue', 3, 'danger'],
    [-1, 'overdue', 1, 'danger'],
    [0, 'today', 0, 'danger'],
    [1, 'tomorrow', 1, 'warning'],
    [2, 'inDays', 2, 'warning'],
    [7, 'inDays', 7, 'warning'],
    [8, 'inDays', 8, 'neutral'],
    [13, 'inDays', 13, 'neutral'],
    [14, 'inWeeks', 2, 'neutral'],
    [20, 'inWeeks', 2, 'neutral'],
    [21, 'inWeeks', 3, 'neutral'],
    [70, 'inWeeks', 10, 'neutral'],
  ])('%i days away reads %s %i (%s)', (days, key, count, tone) => {
    expect(at(days)).toMatchObject({ days, key, count, tone });
  });

  it('counts calendar days: late evening and just past midnight name the same days', () => {
    expect(at(1, local(2027, 1, 10, 23))).toMatchObject({ key: 'tomorrow', days: 1 });
    const justAfterMidnight = local(2027, 1, 11, 0);
    justAfterMidnight.setMinutes(1);
    expect(internalDeadlineCountdown('2027-01-11', justAfterMidnight)).toMatchObject({ key: 'today', days: 0 });
    expect(internalDeadlineCountdown('2027-01-10', justAfterMidnight)).toMatchObject({ key: 'overdue', count: 1 });
  });

  it('a daylight-saving change in between does not cost or add a day', () => {
    // Across the last Sunday of March and of October (Europe) and the US dates.
    expect(internalDeadlineCountdown('2027-04-05', local(2027, 3, 22))?.days).toBe(14);
    expect(internalDeadlineCountdown('2027-11-08', local(2027, 10, 25))?.days).toBe(14);
  });

  it('returns the deadline day at local midnight for display', () => {
    const c = internalDeadlineCountdown('2027-03-14', NOW);
    expect(c?.date.getFullYear()).toBe(2027);
    expect(c?.date.getMonth()).toBe(2);
    expect(c?.date.getDate()).toBe(14);
    expect(c?.date.getHours()).toBe(0);
  });

  it.each([null, undefined, '', '2027-02-30', '2027-13-01', '2027-03-14T00:00:00Z', 'soon'])('%p has no countdown', (value) => {
    expect(internalDeadlineCountdown(value as string | null | undefined, NOW)).toBeNull();
    expect(parseDeadline(value as string | null | undefined)).toBeNull();
  });
});
