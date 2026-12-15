/**
 * The invoice editor shows a read-only note under a line's description when
 * the caller has one for it (the incoming invoice a re-billed line bills).
 */
import { render, screen } from '@testing-library/react';
import { vi } from 'vitest';
import { LineItemsTable, type EditableLineItem } from '../LineItemsTable';

vi.mock('react-i18next', async () => {
  const actual = await vi.importActual<typeof import('react-i18next')>('react-i18next');
  return { ...actual, useTranslation: () => ({ t: (k: string, fb?: unknown) => (typeof fb === 'string' ? fb : k), i18n: { language: 'en' } }) };
});

const line = (id: number, position: number, description: string): EditableLineItem => ({
  id, position, quantity: 1, description, unitPrice: 50, discountPercent: 0, parentPosition: null,
});

test('a line with an annotation shows it, the others show nothing', () => {
  render(
    <LineItemsTable currency="CHF" showDiscount={false} mode="invoice" onChange={() => {}}
      items={[line(10, 1, 'Shooting'), line(11, 2, 'Druckerei AG (Durchlaufende Position)')]}
      lineAnnotation={(li) => (li.id === 11 ? <span>from incoming invoice 42</span> : null)} />,
  );
  expect(screen.getAllByText('from incoming invoice 42')).toHaveLength(1);
});
