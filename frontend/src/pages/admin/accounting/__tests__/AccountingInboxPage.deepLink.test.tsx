/**
 * An invoice line links to /admin/accounting/inbox?doc=<id>: the inbox opens
 * that incoming invoice (fetched on its own, it may be past the first page),
 * and its detail links back to the client invoice it is billed on (as text
 * for an admin without bills.view). A dead link toasts once and is dropped.
 */
import { render, screen, waitFor } from '@testing-library/react';
import { vi } from 'vitest';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';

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
const toastError = vi.fn();
vi.mock('react-toastify', () => ({ toast: { success: vi.fn(), error: (...a: unknown[]) => toastError(...a), info: vi.fn() } }));
const permissions = new Set<string>(['accounting.view', 'bills.view']);
vi.mock('../../../../hooks/usePermission', () => ({ usePermission: (p: string) => permissions.has(p) }));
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

let currentSearch = '';
function SearchProbe() { currentSearch = useLocation().search; return null; }

function renderInbox(url: string) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[url]}>
        <Routes><Route path="/admin/accounting/inbox" element={<><AccountingInboxPage /><SearchProbe /></>} /></Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

afterEach(() => { getInbound.mockReset(); toastError.mockReset(); permissions.add('bills.view'); });

test('?doc= opens that incoming invoice, which links back to its invoice', async () => {
  getInbound.mockResolvedValue(doc);
  renderInbox('/admin/accounting/inbox?doc=42');
  const back = await screen.findByRole('link', { name: 'R-2026-0007' });
  expect(back.getAttribute('href')).toBe('/admin/clients/bills/7');
  expect(getInbound).toHaveBeenCalledWith(42);
});

test('without bills.view the invoice number is plain text', async () => {
  permissions.delete('bills.view');
  getInbound.mockResolvedValue(doc);
  renderInbox('/admin/accounting/inbox?doc=42');
  expect(await screen.findByText('R-2026-0007')).toBeTruthy();
  expect(screen.queryByRole('link', { name: 'R-2026-0007' })).toBeNull();
});

test('a document that cannot be opened toasts once and drops ?doc=', async () => {
  getInbound.mockRejectedValue(new Error('404'));
  renderInbox('/admin/accounting/inbox?doc=99');
  await waitFor(() => expect(toastError).toHaveBeenCalledTimes(1));
  await waitFor(() => expect(currentSearch).toBe(''));
});
