import React from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter } from 'react-router-dom';
import { OrdersTab } from '../OrdersTab';

vi.mock('../../../../config/api', () => ({ api: { get: vi.fn(), post: vi.fn() } }));
vi.mock('react-toastify', () => ({ toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() } }));
vi.mock('../../../../hooks/useLocalizedDate', () => ({ useLocalizedDate: () => ({ format: () => '1 Dec 2026' }) }));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (_key: string, fallback?: string, values?: Record<string, unknown>) =>
    String(fallback ?? _key).replace(/{{(\w+)}}/g, (_, name) => String(values?.[name] ?? name)), i18n: { language: 'en' } }),
  initReactI18next: { type: '3rdParty', init: () => {} },
}));
const { api } = await import('../../../../config/api');

const order = (extra: Record<string, unknown>) => ({
  order_id: 'invoice:one', payment_provider: 'invoice', buyer_email: 'client@example.test', total_cents: 1000, currency: 'EUR',
  purchased_at: '2026-12-01T10:00:00Z', expires_at: null, photo_count: 2, remaining_days: 0, needs_attention: false,
  customer: { id: 7, name: 'Anna Client' }, invoice: null, ...extra,
});
function show(orders: unknown[]) {
  vi.mocked(api.get).mockResolvedValue({ data: { orders, store: { available: [], preferred: null, stripe: { checkout_configured: false, webhook_configured: false, test_mode: false }, invoice: { enabled: true } } } });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  return render(<QueryClientProvider client={client}><MemoryRouter><OrdersTab eventId={42} /></MemoryRouter></QueryClientProvider>);
}

describe('Orders tab: bank transfer', () => {
  beforeEach(() => { vi.mocked(api.get).mockReset(); vi.mocked(api.post).mockReset(); vi.mocked(api.post).mockResolvedValue({ data: { ok: true } }); });

  it('shows a waiting order with its customer and creates the invoice on request', async () => {
    show([order({ status: 'awaiting_confirmation' })]);
    expect(await screen.findByText('Anna Client')).toBeInTheDocument();
    expect(screen.getByText('Waiting for you')).toBeInTheDocument();
    // Photo store notice: bank transfer alone counts as set up.
    expect(screen.queryByText('Photo sales are not set up on this server')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Create invoice' }));
    await waitFor(() => expect(api.post).toHaveBeenCalledWith('/admin/events/42/photo-orders/invoice%3Aone/confirm'));
  });

  it('links an invoiced order to its invoice and declines only after the question is answered', async () => {
    const ask = vi.spyOn(window, 'confirm').mockReturnValueOnce(false).mockReturnValueOnce(true);
    show([order({ status: 'awaiting_payment', invoice: { id: 5, number: 'RE-2026-001', status: 'sent' } })]);
    expect(await screen.findByRole('link', { name: 'Invoice RE-2026-001' })).toHaveAttribute('href', '/admin/clients/bills/5');
    expect(screen.getByText('Awaiting bank transfer')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Create invoice' })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Decline' }));
    await waitFor(() => expect(ask).toHaveBeenCalledTimes(1));
    expect(api.post).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Decline' }));
    await waitFor(() => expect(api.post).toHaveBeenCalledWith('/admin/events/42/photo-orders/invoice%3Aone/decline'));
  });

  it('offers to release a paid order whose release did not run, without an attention flag', async () => {
    show([order({ status: 'awaiting_payment', needs_attention: false, invoice: { id: 5, number: 'RE-2026-001', status: 'paid' } })]);
    expect(await screen.findByRole('button', { name: 'Release photos' })).toBeInTheDocument();
  });

  it('offers to release a paid order that needs attention', async () => {
    show([order({ status: 'awaiting_payment', needs_attention: true, invoice: { id: 5, number: 'RE-2026-001', status: 'paid' } })]);
    fireEvent.click(await screen.findByRole('button', { name: 'Release photos' }));
    await waitFor(() => expect(api.post).toHaveBeenCalledWith('/admin/events/42/photo-orders/invoice%3Aone/release'));
  });
});
