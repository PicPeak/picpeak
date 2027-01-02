/**
 * The internal delivery deadline of a gallery (migration 423): a calendar
 * day, 'YYYY-MM-DD', for the admin area only.
 *
 * Input is a bare date or empty (null / '') to clear it. A date-time is
 * refused rather than cut to its day: which day it names depends on a zone
 * the request does not carry.
 */
const DATE_ONLY = /^(\d{4})-(\d{2})-(\d{2})$/;

function isCalendarDay(value) {
  const match = typeof value === 'string' ? DATE_ONLY.exec(value) : null;
  if (!match) return false;
  const [year, month, day] = match.slice(1).map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
}

/** express-validator custom check: a real calendar day, or empty. */
function isInternalDeadlineInput(value) {
  if (value === null || value === '') return true;
  if (!isCalendarDay(value)) throw new Error('internal_deadline must be a date (YYYY-MM-DD) or null');
  return true;
}

/** The value to store: the day, or null for empty or anything else. */
function toInternalDeadline(value) {
  return isCalendarDay(value) ? value : null;
}

module.exports = { isInternalDeadlineInput, toInternalDeadline };
