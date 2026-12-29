const { monthWeights, spread, catchUpTarget, missingThisMonth, parseHolidays } = require('../../src/utils/financialGoals');

const sum = (l) => l.reduce((a, b) => a + b, 0);

describe('financial goals', () => {
  it('10000 with January and August off is 1000 in each other month', () => {
    const w = monthWeights(2026, [{ from: '2026-01-01', to: '2026-01-31' }, { from: '2026-08-01', to: '2026-08-31' }]);
    const targets = spread(1000000, w);
    expect(targets).toEqual([0, 100000, 100000, 100000, 100000, 100000, 100000, 0, 100000, 100000, 100000, 100000]);
  });

  it('one week off weighs by day, overlaps count once, and the shares add up exactly', () => {
    const w = monthWeights(2026, [{ from: '2026-02-01', to: '2026-02-07' }, { from: '2026-02-05', to: '2026-02-07' }]);
    expect(w[1]).toBeCloseTo(0.75, 10);
    expect(w[0]).toBe(1);
    expect(sum(spread(1000001, w))).toBe(1000001);
  });

  it('a holiday across New Year counts only its days in the year', () => {
    const w = monthWeights(2026, [{ from: '2025-12-20', to: '2026-01-10' }]);
    expect(w[0]).toBeCloseTo(21 / 31, 10);
    expect(w[11]).toBe(1);
  });

  it('catch-up spreads what is left over the months left', () => {
    const w = Array(12).fill(1);
    const actual = [0, 0, 50000, ...Array(9).fill(0)];
    expect(catchUpTarget(1200000, actual, w, 2)).toBe(120000);
    expect(catchUpTarget(100, [500, ...Array(11).fill(0)], w, 1)).toBe(0);
  });

  it('what is missing is the smaller of the month gap and the year gap', () => {
    const t = Array(12).fill(1000);
    const year = (...a) => [...a, ...Array(12 - a.length).fill(0)];
    expect(missingThisMonth(t, year(1000, 900), 1)).toBe(100);
    expect(missingThisMonth(t, year(1950, 0), 1)).toBe(50);
    expect(missingThisMonth(t, year(5000, 0), 1)).toBe(0);
    expect(missingThisMonth(t, year(0, 900), 1)).toBe(100);
    // A month that is off completely has no target, whatever it cost.
    expect(missingThisMonth([1000, 0, ...Array(10).fill(1000)], year(1000, -500), 1)).toBe(0);
  });

  it('refuses dates that do not exist or run backwards', () => {
    expect(parseHolidays([{ from: '2026-02-30', to: '2026-03-01' }])).toBeNull();
    expect(parseHolidays([{ from: '2026-03-02', to: '2026-03-01' }])).toBeNull();
    expect(parseHolidays('nope')).toBeNull();
    expect(parseHolidays('[{"from":"2026-03-01","to":"2026-03-02"}]')).toEqual([{ from: '2026-03-01', to: '2026-03-02', label: '' }]);
  });
});
