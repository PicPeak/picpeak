import React from 'react';
import { useTranslation } from 'react-i18next';
import { CalendarClock } from 'lucide-react';
import { Badge } from '../common';
import { useLocalizedDate } from '../../hooks/useLocalizedDate';
import { internalDeadlineCountdown, type InternalDeadlineCountdown } from '../../utils/internalDeadline';

/** English fallbacks, as in en.json (i18next picks the plural form). */
const FALLBACK: Record<InternalDeadlineCountdown['key'], string> = {
  overdue: '{{count}} days overdue',
  today: 'Due today',
  tomorrow: 'Due tomorrow',
  inDays: 'In {{count}} days',
  inWeeks: 'In {{count}} weeks',
};

/**
 * How long until a gallery's internal deadline (migration 423): "In 3 weeks",
 * "Due tomorrow", "2 days overdue". Admin area only. Renders nothing without
 * a deadline.
 */
export const InternalDeadlineBadge: React.FC<{
  deadline: string | null | undefined;
  className?: string;
  /** For tests; defaults to the current time. */
  now?: Date;
}> = ({ deadline, className, now }) => {
  const { t } = useTranslation();
  const { format } = useLocalizedDate();
  const countdown = internalDeadlineCountdown(deadline, now);
  if (!countdown) return null;
  const label = t('events.internalDeadline.label', 'Internal deadline');
  return (
    <Badge
      tone={countdown.tone}
      icon={<CalendarClock />}
      title={`${label}: ${format(countdown.date, 'PP')}`}
      className={className}
    >
      <span className="sr-only">{label}: </span>
      {t(`events.internalDeadline.${countdown.key}`, FALLBACK[countdown.key], { count: countdown.count })}
    </Badge>
  );
};
