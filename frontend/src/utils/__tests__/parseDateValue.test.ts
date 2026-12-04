/**
 * Gallery dates from the API are ISO strings, but an SQLite install could
 * hold a gallery's expires_at as epoch ms (galleries converted from a quote
 * before issue 2707). parseISO throws on a number, which crashed the page.
 */
import { describe, it, expect } from 'vitest';
import { parseDateValue } from '../parseDateValue';

describe('parseDateValue', () => {
  it('reads an ISO string and a bare date like parseISO', () => {
    expect(parseDateValue('2027-12-24T00:00:00.000Z').toISOString()).toBe('2027-12-24T00:00:00.000Z');
    const day = parseDateValue('2026-12-24');
    expect([day.getFullYear(), day.getMonth(), day.getDate()]).toEqual([2026, 11, 24]);
  });

  it('reads epoch ms as that instant', () => {
    expect(parseDateValue(Date.UTC(2027, 11, 24)).toISOString()).toBe('2027-12-24T00:00:00.000Z');
  });
});
