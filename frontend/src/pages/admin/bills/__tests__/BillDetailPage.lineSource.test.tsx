/**
 * A line that re-bills an incoming invoice (re-bill or pass-through) says so
 * and links to that supplier document in the accounting inbox, so the admin
 * finds the proof from the line itself. An admin without accounting.view,
 * or one the inbox would not open the document for, sees the note but no link.
 */
import React from 'react';
import { render, screen } from '@testing-library/react';
import { vi } from 'vitest';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { ConfirmDialogProvider } from '../../../../components/common/ConfirmDialog';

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
const permissions = new Set<string>();
vi.mock('../../../../hooks/usePermission', () => ({ usePermission: (p: string) => permissions.has(p) }));
vi.mock('../../../../components/admin/DocumentLineageCard', () => ({ DocumentLineageCard: () => null }));
vi.mock('../../../../contexts/FeatureFlagsContext', () => ({
  useFeatureFlags: () => ({ flags: { incomingInvoices: true, bills: true }, isLoading: false }),
}));
vi.mock('../../../../hooks/useLocalizedDate', () => ({
  useLocalizedDate: () => ({ format: (d: string) => String(d), formatDateTime: (d: string) => String(d), formatTime: (d: string) => String(d) }),
}));
vi.mock('../BillEditorPage', () => ({ BillForm: () => <div>Bill form</div> }));

const invoice = {
  id: 1, invoiceNumber: 'R-2026-0001', kind: 'invoice', status: 'sent', currency: 'CHF',
  customerAccountId: 3,
  customer: { email: 'anna@example.com', displayName: 'Anna Muster', companyName: null, isPassive: false },
  issueDate: '2026-10-08', dueDate: '2026-11-07', scheduledSendAt: null,
  netAmountMinor: 105000, vatRate: 0, vatAmountMinor: 0, shippingAmountMinor: 0, totalAmountMinor: 105000,
  paidAmountMinor: 0,
};
const lineItems = [
  { id: 10, position: 1, quantity: 1, description: 'Shooting', unitPriceMinor: 100000, lineTotalMinor: 100000, sourceIncomingInvoice: null },
  {
    id: 11, position: 2, quantity: 1, description: 'Druckerei AG (Durchlaufende Position)', unitPriceMinor: 5000, lineTotalMinor: 5000,
    sourceIncomingInvoice: { id: 42, supplierName: 'Druckerei AG', supplierInvoiceNumber: 'D-77', mode: 'passthrough', openable: true },
  },
];
vi.mock('../../../../services/bills.service', async () => {
  const actual = await vi.importActual<typeof import('../../../../services/bills.service')>('../../../../services/bills.service');
  return { ...actual, billsService: { get: () => Promise.resolve({ invoice, lineItems, payments: [] }) } };
});
vi.mock('../../../../services/accounting.service', () => ({ accountingService: {} }));

import { BillDetailPage } from '../BillDetailPage';

function renderPage() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <ConfirmDialogProvider>
        <MemoryRouter initialEntries={['/admin/clients/bills/1']}>
          <Routes>
            <Route path="/admin/clients/bills/:id" element={<BillDetailPage />} />
          </Routes>
        </MemoryRouter>
      </ConfirmDialogProvider>
    </QueryClientProvider>,
  );
}

describe('BillDetailPage — line from an incoming invoice', () => {
  afterEach(() => {
    permissions.clear();
    lineItems[1].sourceIncomingInvoice!.openable = true;
  });

  it('links the pass-through line to its incoming invoice', async () => {
    permissions.add('bills.view').add('accounting.view');
    renderPage();
    const link = await screen.findByRole('link', { name: /Pass-through item · incoming invoice Druckerei AG · D-77/ });
    expect(link.getAttribute('href')).toBe('/admin/accounting/inbox?doc=42');
    // Only the one line carries a source.
    expect(screen.getAllByText(/incoming invoice/)).toHaveLength(1);
  });

  it('shows the note without a link to an admin who cannot open accounting', async () => {
    permissions.add('bills.view');
    renderPage();
    expect(await screen.findByText(/Pass-through item · incoming invoice Druckerei AG/)).toBeTruthy();
    expect(screen.queryByRole('link', { name: /incoming invoice/ })).toBeNull();
  });

  it('shows the note without a link when the inbox would not open the document', async () => {
    permissions.add('bills.view').add('accounting.view');
    lineItems[1].sourceIncomingInvoice!.openable = false;
    renderPage();
    expect(await screen.findByText(/Pass-through item · incoming invoice Druckerei AG/)).toBeTruthy();
    expect(screen.queryByRole('link', { name: /incoming invoice/ })).toBeNull();
  });

  it('puts quantity and unit price under the description for phones', async () => {
    permissions.add('bills.view');
    renderPage();
    await screen.findByText('Shooting');
    // The #, quantity and unit columns are hidden below sm; this line is
    // their stand-in there and hidden from sm up.
    const phoneLines = Array.from(document.querySelectorAll('td span.sm\\:hidden')).map((el) => el.textContent);
    expect(phoneLines).toHaveLength(2);
    expect(phoneLines.every((text) => /^1 × /.test(text || ''))).toBe(true);
    for (const header of Array.from(document.querySelectorAll('thead th'))) {
      const label = header.textContent;
      if (label === 'Description' || label === 'Total') expect(header.className).not.toContain('hidden');
      else expect(header.className).toContain('hidden sm:table-cell');
    }
  });
});
