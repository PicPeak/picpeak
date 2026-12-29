'use strict';

/**
 * How a yearly goal spreads over the twelve months.
 *
 * Each month weighs its share of days without a holiday, so a month that is
 * entirely off carries nothing, a month with one week off carries about three
 * quarters of a normal one, and every full month carries the same amount
 * whatever its length: 10'000 with January and August off is 1'000 in each of
 * the ten others.
 */

const DAY = 24 * 60 * 60 * 1000;
const DATE = /^\d{4}-\d{2}-\d{2}$/;

const utc = (day) => Date.parse(`${day}T00:00:00Z`);

/** Days of month `m` (1-12) of `year` covered by a holiday; overlaps count once. */
function holidayDays(year, m, holidays) {
  const first = Date.UTC(year, m - 1, 1);
  const last = Date.UTC(year, m, 0);
  let days = 0;
  for (let day = first; day <= last; day += DAY) {
    if (holidays.some((h) => utc(h.from) <= day && day <= utc(h.to))) days += 1;
  }
  return days;
}

/** The twelve weights: 1 for a full working month, 0 for one entirely off. */
function monthWeights(year, holidays = []) {
  return Array.from({ length: 12 }, (_, i) => {
    const length = new Date(Date.UTC(year, i + 1, 0)).getUTCDate();
    return (length - holidayDays(year, i + 1, holidays)) / length;
  });
}

/**
 * `totalMinor` over the weights in whole minor units that add up to it
 * exactly: each month takes the difference of the rounded running totals.
 */
function spread(totalMinor, weights) {
  const sum = weights.reduce((a, b) => a + b, 0);
  if (sum <= 0) return weights.map(() => 0);
  let running = 0;
  let given = 0;
  return weights.map((w) => {
    running += w;
    const upTo = Math.round((totalMinor * running) / sum);
    const part = upTo - given;
    given = upTo;
    return part;
  });
}

/**
 * What month `index` (0-11) would have to bring for the year to still end on
 * its goal: the rest of the goal, spread over the months that are left.
 */
function catchUpTarget(goalMinor, actuals, weights, index) {
  const before = actuals.slice(0, index).reduce((a, b) => a + b, 0);
  const rest = Math.max(0, goalMinor - before);
  return spread(rest, weights.map((w, i) => (i < index ? 0 : w)))[index];
}

/**
 * What is missing this month to be on plan: the gap to the month's own
 * target, but never more than the year is behind its plan so far, so a strong
 * spring is not followed by a reminder in summer. 0 when on plan, and in a
 * month without a target (off completely), whatever it cost.
 */
function missingThisMonth(targets, actuals, index) {
  if (!targets[index]) return 0;
  const sum = (list) => list.slice(0, index + 1).reduce((a, b) => a + b, 0);
  return Math.max(0, Math.min(targets[index] - actuals[index], sum(targets) - sum(actuals)));
}

/** Stored or posted holidays as a clean list, or null when one is not valid. */
function parseHolidays(value) {
  let list = value;
  if (typeof list === 'string') {
    try { list = JSON.parse(list); } catch (_) { return null; }
  }
  if (!Array.isArray(list) || list.length > 100) return null;
  const out = [];
  for (const h of list) {
    if (!h || !DATE.test(h.from) || !DATE.test(h.to)) return null;
    // Reads back unchanged: 2026-02-30 rolls over to another day.
    if ([h.from, h.to].some((d) => !Number.isFinite(utc(d)) || new Date(utc(d)).toISOString().slice(0, 10) !== d)) return null;
    if (h.from > h.to) return null;
    out.push({ from: h.from, to: h.to, label: String(h.label || '').trim().slice(0, 80) });
  }
  return out.sort((a, b) => a.from.localeCompare(b.from));
}

module.exports = { monthWeights, holidayDays, spread, catchUpTarget, missingThisMonth, parseHolidays };
