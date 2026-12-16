/**
 * Scheduled invoice send-failure visibility in the bills list and detail views
 * (issue #2446, migration 399).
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
vi.mock('../../../../hooks/usePermission', () => ({ usePermission: () => true }));
vi.mock('../../../../hooks/useUkBusiness', () => ({ useUkBusiness: () => false }));
vi.mock('../../../../components/admin/SectionPageHeader', () => ({ SectionPageHeader: () => null }));
vi.mock('../../../../components/admin/DocumentLineageCard', () => ({ DocumentLineageCard: () => null }));
vi.mock('../../../../contexts/FeatureFlagsContext', () => ({
  useFeatureEnabled: () => true,
  useFeatureFlags: () => ({ flags: { bills: true }, isLoading: false }),
}));
vi.mock('../../../../hooks/useLocalizedDate', () => ({
  useLocalizedDate: () => ({
    format: (d: string) => String(d),
    formatDateTime: (d: string) => String(d),
    formatTime: (d: string) => String(d),
  }),
}));
vi.mock('../BillEditorPage', () => ({
  BillForm: React.forwardRef(function MockBillForm(_props, _ref) { return <div>Bill form</div>; }),
}));
vi.mock('../../../../services/accounting.service', () => ({ accountingService: {} }));

const list = vi.fn();
const get = vi.fn();
vi.mock('../../../../services/bills.service', async () => {
  const actual = await vi.importActual<typeof import('../../../../services/bills.service')>('../../../../services/bills.service');
  return {
    ...actual,
    billsService: {
      list: (...args: unknown[]) => list(...args),
      get: (...args: unknown[]) => get(...args),
    },
  };
});

import { BillsListPage } from '../BillsListPage';
import { BillDetailPage } from '../BillDetailPage';

const failedInvoice = {
  id: 7,
  invoiceNumber: 'R-2026-0007',
  kind: 'invoice' as const,
  status: 'scheduled' as const,
  currency: 'GBP',
  customerAccountId: 3,
  customer: { email: 'anna@example.com', displayName: 'Anna Muster', companyName: null, isPassive: false },
  issueDate: '2026-11-01',
  dueDate: '2026-12-01',
  scheduledSendAt: '2026-11-01T09:00:00.000Z',
  lastSendError: 'Customer is deactivated',
  lastSendFailedAt: '2026-11-01T10:11:00.000Z',
  netAmountMinor: 10000,
  vatRate: 0,
  vatAmountMinor: 0,
  shippingAmountMinor: 0,
  totalAmountMinor: 10000,
  paidAmountMinor: 0,
  installmentIndex: 0,
  installmentTotal: 1,
};

describe('Scheduled invoice send-failure UI (#2446)', () => {
  beforeEach(() => {
    list.mockReset();
    get.mockReset();
  });

  it('shows a Send failed badge with the failure reason in BillsListPage', async () => {
    list.mockResolvedValue({
      invoices: [failedInvoice],
      pagination: { total: 1, page: 1, pageSize: 25, totalPages: 1 },
    });
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={qc}>
        <MemoryRouter><BillsListPage /></MemoryRouter>
      </QueryClientProvider>,
    );

    const badge = await screen.findByText('Send failed');
    expect(badge).toBeInTheDocument();
    expect(badge).toHaveAttribute('title', 'Customer is deactivated');
  });

  it('shows a Scheduled send failed alert notice with the failure reason in BillDetailPage', async () => {
    get.mockResolvedValue({ invoice: failedInvoice, lineItems: [], payments: [] });
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={qc}>
        <ConfirmDialogProvider>
          <MemoryRouter initialEntries={['/admin/clients/bills/7']}>
            <Routes>
              <Route path="/admin/clients/bills/:id" element={<BillDetailPage />} />
            </Routes>
          </MemoryRouter>
        </ConfirmDialogProvider>
      </QueryClientProvider>,
    );

    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('Scheduled send failed.');
    expect(alert).toHaveTextContent('Customer is deactivated');
  });
});
