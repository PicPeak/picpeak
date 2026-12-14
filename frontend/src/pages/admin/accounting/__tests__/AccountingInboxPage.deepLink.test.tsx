/**
 * An invoice line links to /admin/accounting/inbox?doc=<id>: the inbox opens
 * that incoming invoice (fetched on its own, it may be past the first page),
 * and its detail links back to the client invoice it is billed on.
 */
import { render, screen } from '@testing-library/react';
import { vi } from 'vitest';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter, Route, Routes } from 'react-router-dom';

vi.mock('react-i18next', async () => {
  const actual = await vi.importActual<typeof import('react-i18next')>('react-i18next');
  return {
    ...actual,
    useTranslation: () => ({
      t: (k: string, fb?: unknown, opts?: Record<string, unknown>) => {
        const base = typeof fb === 'string' ? fb : k;
        const vars = (typeof fb === 'object' && fb ? fb : opts) as Record<string, unknown> | undefined;
        return vars ? base.replace(/\{\{(\w+)\}\}/g, (_m, key) => String(vars[key] ?? '')) : base;
      },
      i18n: { language: 'en' },
    }),
  };
});
vi.mock('react-toastify', () => ({ toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() } }));
vi.mock('../../../../hooks/useLocalizedDate', () => ({
  useLocalizedDate: () => ({ format: (d: string) => String(d), formatDateTime: (d: string) => String(d), formatTime: (d: string) => String(d) }),
}));
vi.mock('../../../../components/admin/SectionPageHeader', () => ({ SectionPageHeader: () => null }));

const doc = {
  id: 42, source: 'upload', status: 'categorized', supplierName: 'Druckerei AG', originalFilename: 'd.pdf',
  mimeType: 'image/png', pageCount: 1, totalAmountMinor: 5000, currency: 'CHF', disposition: 'durchlaufend',
  customerAccountId: 3, customerName: 'Anna Muster', billedInvoiceId: 7, billedInvoiceNumber: 'R-2026-0007',
  supplierPaid: false, createdAt: '2026-12-01',
};
const getInbound = vi.fn();
vi.mock('../../../../services/accounting.service', async () => {
  const actual = await vi.importActual<typeof import('../../../../services/accounting.service')>('../../../../services/accounting.service');
  return {
    ...actual,
    accountingService: {
      listInbound: () => Promise.resolve({ items: [], total: 0 }),
      listCategories: () => Promise.resolve([]),
      listPendingRebills: () => Promise.resolve([]),
      getInbound: (...a: unknown[]) => getInbound(...a),
      getInboundFileBlob: () => new Promise(() => {}),
      getInboundPageBlob: () => new Promise(() => {}),
    },
  };
});

import { AccountingInboxPage } from '../AccountingInboxPage';

test('?doc= opens that incoming invoice, which links back to its invoice', async () => {
  getInbound.mockResolvedValue(doc);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={['/admin/accounting/inbox?doc=42']}>
        <Routes><Route path="/admin/accounting/inbox" element={<AccountingInboxPage />} /></Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );
  const back = await screen.findByRole('link', { name: 'R-2026-0007' });
  expect(back.getAttribute('href')).toBe('/admin/clients/bills/7');
  expect(getInbound).toHaveBeenCalledWith(42);
});
