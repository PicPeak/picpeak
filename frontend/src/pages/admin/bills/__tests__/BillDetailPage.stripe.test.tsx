import React from 'react';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { BillDetailPage } from '../BillDetailPage';
import { billsService } from '../../../../services/bills.service';

vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: vi.fn() },
  useTranslation: () => ({
    t: (_key: string, fallback?: unknown, opts?: Record<string, unknown>) => {
      let text = typeof fallback === 'string' ? fallback : _key;
      if (opts) {
        for (const [k, v] of Object.entries(opts)) {
          text = text.replaceAll(`{{${k}}}`, String(v));
        }
      }
      return text;
    },
    i18n: { language: 'en' },
  }),
}));

vi.mock('react-toastify', () => ({ toast: { error: vi.fn(), success: vi.fn() } }));
vi.mock('../../../../hooks/usePermission', () => ({ usePermission: () => true }));
vi.mock('../../../../hooks/useUkBusiness', () => ({ useUkBusiness: () => false }));
vi.mock('../../../../contexts/FeatureFlagsContext', () => ({ useFeatureFlags: () => ({ flags: {} }) }));
vi.mock('../../../../components/admin/DocumentLineageCard', () => ({ DocumentLineageCard: () => null }));
vi.mock('../BillEditorPage', () => ({ BillForm: () => null }));
vi.mock('../../../../services/accounting.service', () => ({ accountingService: { listRebillProofs: vi.fn() } }));
vi.mock('../../../../services/bills.service', () => ({
  isDraftInvoice: () => false,
  billsService: {
    get: vi.fn(),
    reconcileStripeAttempt: vi.fn(),
    acknowledgeStripeAttempt: vi.fn(),
  },
}));

describe('BillDetailPage Stripe payment alerts and actions', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(billsService.get).mockResolvedValue({
      invoice: {
        id: 7,
        kind: 'invoice',
        invoiceNumber: 'R-2026-0007',
        status: 'paid',
        currency: 'EUR',
        issueDate: '2026-10-01',
        dueDate: '2026-10-31',
        netAmountMinor: 10000,
        vatRate: 19,
        vatAmountMinor: 1900,
        shippingAmountMinor: 0,
        totalAmountMinor: 11900,
        paidAmountMinor: 23800,
        lateFeeAmountMinor: 0,
        reminderLevel: 0,
        installmentIndex: 0,
        installmentTotal: 1,
        customerAccountId: 1,
        customer: { id: 1, companyName: null, displayName: 'Alice', firstName: 'Alice', lastName: 'A', email: 'alice@example.test' },
        dealUuid: null,
        isMonthlyDraft: false,
      } as any,
      lineItems: [],
      payments: [
        {
          id: 1,
          invoiceId: 7,
          amountMinor: 11900,
          paidAt: '2026-10-02T10:00:00Z',
          paymentMethod: 'stripe',
          reference: 'pi_test_123',
          notes: 'Stripe card payment',
          createdAt: '2026-10-02T10:00:00Z',
        },
      ],
      stripeAlerts: [
        {
          attemptId: 99,
          status: 'needs_review',
          reviewReason: 'overpaid_cross_method',
          amountMinor: 11900,
          receivedAmountMinor: 11900,
          refundedAmountMinor: 0,
          currency: 'EUR',
          paymentIntentId: 'pi_test_123',
          checkoutSessionId: 'cs_test_123',
          disputeStatus: null,
          recoveryError: null,
          recoveryNeedsAttention: true,
          acknowledgedAt: null,
          testMode: true,
        },
      ],
      stripePayments: [
        {
          id: 99,
          invoiceId: 7,
          attemptKey: 'a'.repeat(48),
          invoiceNumberSnapshot: 'R-2026-0007',
          amountMinor: 11900,
          receivedAmountMinor: 11900,
          refundedAmountMinor: 0,
          currency: 'EUR',
          testMode: true,
          status: 'needs_review',
          reviewReason: 'overpaid_cross_method',
          checkoutSessionId: 'cs_test_123',
          paymentIntentId: 'pi_test_123',
          chargeId: 'ch_test_123',
          paymentLogId: 1,
          initiatedByType: 'customer',
          paidAt: '2026-10-02T10:00:00Z',
          settledAt: '2026-10-02T10:00:00Z',
          lastStripeEventAt: '2026-10-02T10:00:00Z',
          disputeId: null,
          disputeStatus: null,
          recoveryError: null,
          recoveryNeedsAttention: true,
          acknowledgedAt: null,
          acknowledgedByAdminId: null,
          createdAt: '2026-10-02T10:00:00Z',
          updatedAt: '2026-10-02T10:00:00Z',
        },
      ],
    });
    vi.mocked(billsService.reconcileStripeAttempt).mockResolvedValue({
      attempt: {} as any,
      invoiceStatus: 'paid',
      paidAmountMinor: 23800,
    });
    vi.mocked(billsService.acknowledgeStripeAttempt).mockResolvedValue({ acknowledged: true });
  });

  it('renders overpayment alert banner, attempt table, and invokes reconcile/acknowledge actions', async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={client}>
        <MemoryRouter initialEntries={['/admin/clients/bills/7']}>
          <Routes>
            <Route path="/admin/clients/bills/:id" element={<BillDetailPage />} />
          </Routes>
        </MemoryRouter>
      </QueryClientProvider>,
    );

    expect(await screen.findByText(/overlapped with another recorded payment/i)).toBeInTheDocument();
    expect(screen.getByText('Online card payments (Stripe)')).toBeInTheDocument();
    expect(screen.getByText('Test')).toBeInTheDocument();

    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Check with Stripe' }));
    await waitFor(() => expect(billsService.reconcileStripeAttempt).toHaveBeenCalledWith(7, 99));

    await user.click(screen.getByRole('button', { name: 'Mark reviewed' }));
    await waitFor(() => expect(billsService.acknowledgeStripeAttempt).toHaveBeenCalledWith(7, 99));
  });

  it('renders separate notices when an overpaid attempt also has a refund and active dispute', async () => {
    vi.mocked(billsService.get).mockResolvedValueOnce({
      invoice: {
        id: 7,
        kind: 'invoice',
        invoiceNumber: 'R-2026-0007',
        status: 'paid',
        currency: 'EUR',
        issueDate: '2026-10-01',
        dueDate: '2026-10-31',
        netAmountMinor: 10000,
        vatRate: 19,
        vatAmountMinor: 1900,
        shippingAmountMinor: 0,
        totalAmountMinor: 11900,
        paidAmountMinor: 23800,
        lateFeeAmountMinor: 0,
        reminderLevel: 0,
        installmentIndex: 0,
        installmentTotal: 1,
        customerAccountId: 1,
        customer: { id: 1, companyName: null, displayName: 'Alice', firstName: 'Alice', lastName: 'A', email: 'alice@example.test' },
        dealUuid: null,
        isMonthlyDraft: false,
      } as any,
      lineItems: [],
      payments: [],
      stripeAlerts: [
        {
          attemptId: 101,
          status: 'disputed',
          reviewReason: 'overpaid_cross_method',
          amountMinor: 11900,
          receivedAmountMinor: 11900,
          refundedAmountMinor: 5000,
          currency: 'EUR',
          paymentIntentId: 'pi_multi_1',
          checkoutSessionId: 'cs_multi_1',
          disputeStatus: 'needs_response',
          recoveryError: null,
          recoveryNeedsAttention: true,
          acknowledgedAt: null,
          testMode: true,
        },
      ],
      stripePayments: [],
    });

    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={client}>
        <MemoryRouter initialEntries={['/admin/clients/bills/7']}>
          <Routes>
            <Route path="/admin/clients/bills/:id" element={<BillDetailPage />} />
          </Routes>
        </MemoryRouter>
      </QueryClientProvider>,
    );

    expect(await screen.findByText(/overlapped with another recorded payment/i)).toBeInTheDocument();
    expect(screen.getByText(/reported a refund/i)).toBeInTheDocument();
    expect(screen.getByText(/reported a card dispute/i)).toBeInTheDocument();
  });
});
