/**
 * The internal delivery deadline of a gallery (migration 423): a calendar day
 * ('YYYY-MM-DD') only the admin area shows. Not delivery_due_at, which is the
 * partial-delivery promise guests see (deliveryStatus.ts).
 *
 * Days are calendar days against today's date in the browser, so a deadline
 * "tomorrow" reads as tomorrow all day long and never shifts by the UTC
 * offset.
 */

export type InternalDeadlineTone = 'neutral' | 'warning' | 'danger';

export interface InternalDeadlineCountdown {
  /** The deadline day, local midnight, for display. */
  date: Date;
  /** Calendar days until the deadline; 0 today, negative once overdue. */
  days: number;
  /** The i18n key under events.internalDeadline and its count. */
  key: 'overdue' | 'today' | 'tomorrow' | 'inDays' | 'inWeeks';
  count: number;
  tone: InternalDeadlineTone;
}

const DAY_MS = 864e5;
/** From this many days on, the countdown reads in whole weeks. */
export const WEEKS_FROM_DAYS = 14;
/** Within this many days the badge turns amber. */
export const DEADLINE_SOON_DAYS = 7;

/** The stored day as local midnight, or null for anything that is not a real 'YYYY-MM-DD'. */
export function parseDeadline(value: string | null | undefined): Date | null {
  const match = typeof value === 'string' ? /^(\d{4})-(\d{2})-(\d{2})$/.exec(value) : null;
  if (!match) return null;
  const [y, m, d] = match.slice(1).map(Number);
  const date = new Date(y, m - 1, d);
  return date.getFullYear() === y && date.getMonth() === m - 1 && date.getDate() === d ? date : null;
}

export function internalDeadlineCountdown(
  deadline: string | null | undefined,
  now: Date = new Date(),
): InternalDeadlineCountdown | null {
  const date = parseDeadline(deadline);
  if (!date) return null;
  // Both days through Date.UTC, so a daylight-saving change in between
  // cannot make a day 23 or 25 hours long.
  const days = Math.round(
    (Date.UTC(date.getFullYear(), date.getMonth(), date.getDate())
      - Date.UTC(now.getFullYear(), now.getMonth(), now.getDate())) / DAY_MS,
  );
  const tone: InternalDeadlineTone = days <= 0 ? 'danger' : days <= DEADLINE_SOON_DAYS ? 'warning' : 'neutral';
  if (days < 0) return { date, days, key: 'overdue', count: -days, tone };
  if (days === 0) return { date, days, key: 'today', count: 0, tone };
  if (days === 1) return { date, days, key: 'tomorrow', count: 1, tone };
  if (days < WEEKS_FROM_DAYS) return { date, days, key: 'inDays', count: days, tone };
  return { date, days, key: 'inWeeks', count: Math.floor(days / 7), tone };
}
