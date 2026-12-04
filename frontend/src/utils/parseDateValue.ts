import { parseISO } from 'date-fns';

/**
 * parseISO that also takes epoch ms. Gallery dates come as ISO strings, but
 * an SQLite install could hold a gallery's expires_at as a number (galleries
 * converted from a quote or a contract before issue 2707), and parseISO
 * throws on a number, which took the whole gallery page down.
 */
export const parseDateValue = (value: string | number | Date): Date => {
  if (value instanceof Date) return value;
  return typeof value === 'number' ? new Date(value) : parseISO(value);
};
