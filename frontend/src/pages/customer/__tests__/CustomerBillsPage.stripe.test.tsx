import React from 'react';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { CustomerBillsPage } from '../CustomerBillsPage';
import { customerService, type CustomerInvoice } from '../../../services/customer.service';

vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: vi.fn() },
  useTranslation: () => ({
    t: (_key: string, fallback?: unknown) => (typeof fallback === 'string' ? fallback : _key),
    i18n: { language: 'en' },
  }),
}));

vi.mock('../../../services/customer.service', () => ({
  customerService: {
    listInvoices: vi.fn(),
    invoicePdfUrl: vi.fn(),
    startInvoiceStripeCheckout: vi.fn(),
    refreshInvoiceStripeCheckout: vi.fn(),
  },
}));

const baseInvoice: CustomerInvoice = {
  id: 42,
  kind: 'invoice',
  invoiceNumber: 'R-2026-0042',
  status: 'sent',
  currency: 'EUR',
  issueDate: '2026-10-01',
  dueDate: '2026-10-31',
  installmentIndex: 0,
  installmentTotal: 1,
  installmentLabel: null,
  netAmountMinor: 10000,
  vatRate: 19,
  vatAmountMinor: 1900,
  shippingAmountMinor: 0,
  totalAmountMinor: 11900,
  paidAmountMinor: 0,
  paidAt: null,
  lateFeeAmountMinor: 0,
  reminderLevel: 0,
  sentAt: '2026-10-01T10:00:00Z',
  cancelsInvoiceId: null,
  cancelsInvoiceNumber: null,
  cancellationStornoId: null,
  cancellationStornoNumber: null,
  eventName: 'Wedding',
  eventDate: '2026-09-20',
  stripePayable: true,
  stripePayment: {
    attemptKey: 'a'.repeat(48),
    status: 'open',
    amountMinor: 11900,
    currency: 'EUR',
    paidAt: null,
    updatedAt: '2026-10-02T10:00:00Z',
  },
};

function renderPage(initialEntry = '/customer/bills') {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[initialEntry]}>
        <CustomerBillsPage />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

describe('CustomerBillsPage Stripe card payments', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('shows Pay by card only when stripePayable is true and starts checkout', async () => {
    vi.mocked(customerService.listInvoices).mockResolvedValue([
      baseInvoice,
      { ...baseInvoice, id: 43, invoiceNumber: 'R-2026-0043', stripePayable: false, stripePayment: null },
    ]);
    vi.mocked(customerService.startInvoiceStripeCheckout).mockResolvedValue({
      status: 'open',
      url: 'https://checkout.stripe.com/c/pay/cs_test_1',
      attemptKey: 'a'.repeat(48),
      amountMinor: 11900,
      currency: 'EUR',
    });

    const assignSpy = vi.fn();
    Object.defineProperty(window, 'location', {
      configurable: true,
      value: { ...window.location, assign: assignSpy },
    });

    renderPage();
    const buttons = await screen.findAllByRole('button', { name: 'Pay by card' });
    expect(buttons).toHaveLength(1);

    await userEvent.click(buttons[0]);
    await waitFor(() => expect(customerService.startInvoiceStripeCheckout).toHaveBeenCalledWith(42));
    await waitFor(() => expect(assignSpy).toHaveBeenCalledWith('https://checkout.stripe.com/c/pay/cs_test_1'));
  });

  it('does not claim Paid from ?stripe_return=success alone; calls authenticated refresh', async () => {
    const attemptKey = 'a'.repeat(48);
    vi.mocked(customerService.listInvoices).mockResolvedValue([baseInvoice]);
    vi.mocked(customerService.refreshInvoiceStripeCheckout).mockResolvedValue({
      attemptStatus: 'processing',
      invoiceStatus: 'sent',
      paidAmountMinor: 0,
      openAmountMinor: 11900,
      totalAmountMinor: 11900,
      currency: 'EUR',
    });

    renderPage(`/customer/bills?stripe_return=success&attempt=${attemptKey}`);
    await waitFor(() => expect(customerService.refreshInvoiceStripeCheckout).toHaveBeenCalledWith(
      42,
      attemptKey,
      { cancelled: false },
    ));
    expect(await screen.findByText(/waiting for confirmation/i)).toBeInTheDocument();
    expect(screen.queryByText('Payment confirmed. Thank you!')).not.toBeInTheDocument();
  });

  it('shows confirmed notice only when server reports settled', async () => {
    const attemptKey = 'a'.repeat(48);
    vi.mocked(customerService.listInvoices).mockResolvedValue([baseInvoice]);
    vi.mocked(customerService.refreshInvoiceStripeCheckout).mockResolvedValue({
      attemptStatus: 'settled',
      invoiceStatus: 'paid',
      paidAmountMinor: 11900,
      openAmountMinor: 0,
      totalAmountMinor: 11900,
      currency: 'EUR',
    });

    renderPage(`/customer/bills?stripe_return=success&attempt=${attemptKey}`);
    expect(await screen.findByText('Payment confirmed. Thank you!')).toBeInTheDocument();
  });

  it('shows confirming chip and Check status when attempt is processing', async () => {
    vi.mocked(customerService.listInvoices).mockResolvedValue([
      {
        ...baseInvoice,
        stripePayable: false,
        stripePayment: { ...baseInvoice.stripePayment!, status: 'processing' },
      },
    ]);

    renderPage();
    expect(await screen.findByText('Confirming card payment…')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Check status' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Pay by card' })).not.toBeInTheDocument();
  });

  it('suppresses Pay by card when attempt is needs_review even if stripePayable is true', async () => {
    vi.mocked(customerService.listInvoices).mockResolvedValue([
      {
        ...baseInvoice,
        stripePayable: true,
        stripePayment: { ...baseInvoice.stripePayment!, status: 'needs_review' },
      },
    ]);

    renderPage();
    expect(await screen.findByText('Payment under review')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Pay by card' })).not.toBeInTheDocument();
  });

  it('shows superseded notice when return URL attempt does not match latest summary', async () => {
    vi.mocked(customerService.listInvoices).mockResolvedValue([baseInvoice]);
    renderPage(`/customer/bills?stripe_return=success&attempt=${'f'.repeat(48)}`);
    expect(await screen.findByText(/no longer the latest attempt/i)).toBeInTheDocument();
  });

  it('shows neutral unconfirmed message when return refresh reports open or creating', async () => {
    const attemptKey = 'a'.repeat(48);
    vi.mocked(customerService.listInvoices).mockResolvedValue([baseInvoice]);
    vi.mocked(customerService.refreshInvoiceStripeCheckout).mockResolvedValue({
      attemptStatus: 'open',
      invoiceStatus: 'sent',
      paidAmountMinor: 0,
      openAmountMinor: 11900,
      totalAmountMinor: 11900,
      currency: 'EUR',
    });

    renderPage(`/customer/bills?stripe_return=success&attempt=${attemptKey}`);
    expect(await screen.findByText(/No completed card payment has been confirmed yet/i)).toBeInTheDocument();
    expect(screen.queryByText(/waiting for confirmation/i)).not.toBeInTheDocument();
  });
});
