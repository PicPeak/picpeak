/**
 * The internal deadline badge (migration 423) on the real locale files, so a
 * plural form that does not resolve fails here: English and German, and
 * Arabic with its six plural categories.
 */
import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render } from '@testing-library/react';
import i18next from 'i18next';
import { I18nextProvider, initReactI18next } from 'react-i18next';
import en from '../../../i18n/locales/en.json';
import de from '../../../i18n/locales/de.json';
import ar from '../../../i18n/locales/ar.json';

vi.mock('../../../hooks/useLocalizedDate', () => ({
  useLocalizedDate: () => ({ format: (d: Date) => `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}` }),
}));

import { InternalDeadlineBadge } from '../InternalDeadlineBadge';

const i18n = i18next.createInstance();
i18n.use(initReactI18next).init({
  lng: 'en',
  fallbackLng: 'en',
  resources: { en: { translation: en }, de: { translation: de }, ar: { translation: ar } },
});

const NOW = new Date(2027, 0, 10, 12);
const inDays = (n: number) => {
  const d = new Date(2027, 0, 10 + n);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};

async function textFor(lng: string, days: number | null) {
  await i18n.changeLanguage(lng);
  const { container } = render(
    <I18nextProvider i18n={i18n}>
      <InternalDeadlineBadge deadline={days === null ? null : inDays(days)} now={NOW} />
    </I18nextProvider>,
  );
  const text = container.textContent ?? '';
  cleanup();
  return text;
}

describe('InternalDeadlineBadge', () => {
  afterEach(cleanup);

  it('renders nothing without a deadline', async () => {
    expect(await textFor('en', null)).toBe('');
  });

  it.each([
    [-3, '3 days overdue'], [-1, '1 day overdue'], [0, 'Due today'], [1, 'Due tomorrow'],
    [12, 'In 12 days'], [13, 'In 13 days'], [14, 'In 2 weeks'], [20, 'In 2 weeks'], [21, 'In 3 weeks'],
  ])('English, %i days: %s', async (days, expected) => {
    expect(await textFor('en', days)).toBe(`Internal deadline: ${expected}`);
  });

  it.each([
    [-3, '3 Tage überfällig'], [-1, '1 Tag überfällig'], [0, 'Heute fällig'], [1, 'Morgen fällig'],
    [12, 'In 12 Tagen'], [14, 'In 2 Wochen'], [21, 'In 3 Wochen'],
  ])('German, %i days: %s', async (days, expected) => {
    expect(await textFor('de', days)).toBe(`Interne Deadline: ${expected}`);
  });

  it.each([
    // two, few (3–10), many (11–99), one, and the overdue forms.
    [2, 'خلال يومين'], [5, 'خلال 5 أيام'], [11, 'خلال 11 يومًا'], [14, 'خلال أسبوعين'], [21, 'خلال 3 أسابيع'],
    [-1, 'متأخر يومًا واحدًا'], [-4, 'متأخر 4 أيام'], [-12, 'متأخر 12 يومًا'],
  ])('Arabic, %i days: %s', async (days, expected) => {
    expect(await textFor('ar', days)).toBe(`${ar.events.internalDeadline.label}: ${expected}`);
  });

  it('says it is the internal deadline and which day, and colours by closeness', async () => {
    await i18n.changeLanguage('en');
    const { container, rerender } = render(
      <I18nextProvider i18n={i18n}><InternalDeadlineBadge deadline="2027-01-12" now={NOW} /></I18nextProvider>,
    );
    const badge = container.firstElementChild as HTMLElement;
    expect(badge.getAttribute('title')).toBe('Internal deadline: 2027-1-12');
    expect(badge.className).toContain('text-warning-text');
    rerender(<I18nextProvider i18n={i18n}><InternalDeadlineBadge deadline="2027-01-10" now={NOW} /></I18nextProvider>);
    expect((container.firstElementChild as HTMLElement).className).toContain('text-danger-text');
    rerender(<I18nextProvider i18n={i18n}><InternalDeadlineBadge deadline="2027-02-10" now={NOW} /></I18nextProvider>);
    expect((container.firstElementChild as HTMLElement).className).toContain('text-soft');
  });
});
