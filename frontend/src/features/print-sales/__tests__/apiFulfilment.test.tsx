import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { ApiFulfilmentPanel } from '../ApiFulfilmentPanel';
import { api } from '../../../config/api';
import type { LabConnection, Order } from '../model';

vi.mock('react-i18next', async (original) => ({
  ...await original<typeof import('react-i18next')>(),
  useTranslation: () => ({
    t: (_key: string, fallback: string | { defaultValue: string; [k: string]: unknown }) => {
      if (typeof fallback === 'string') return fallback;
      let out = fallback.defaultValue;
      for (const [k, v] of Object.entries(fallback)) {
        if (k !== 'defaultValue') out = out.replace(`{{${k}}}`, String(v));
      }
      return out;
    },
  }),
}));

vi.mock('../../../hooks/useLocalizedDate', () => ({
  useLocalizedDate: () => ({ formatDateTime: (date: string) => `dt:${date}` }),
}));

vi.mock('../../../config/api', () => ({
  api: {
    get: vi.fn(),
    post: vi.fn(),
  },
}));

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

const baseOrder: Order = {
  id: 'order-1',
  status: 'accepted',
  renderStatus: 'ready',
  invoiceId: 12,
  snapshotHash: 'snap-hash',
  artworkVersion: 'a'.repeat(64),
  expiresAt: new Date(Date.now() + 3600_000).toISOString(),
  currency: 'EUR',
  totalMinor: 3000,
  netMinor: 2439,
  vatMinor: 561,
  policy: 'Policy',
  acceptedAt: '2026-12-23T10:00:00.000Z',
  reviewedAt: '2026-12-23T10:05:00.000Z',
  submittedAt: null,
  dispatchedAt: null,
  tracking: null,
  needsAttention: false,
  purgedAt: null,
};

const liveConn: LabConnection = {
  id: 'conn-live',
  name: 'Studio Live Lab',
  mode: 'live',
  status: 'active',
  contractVersion: '1.0',
  baseUrl: 'https://live.example',
  secretSource: 'env_ref',
  secretEnvName: 'PICPEAK_PRINT_LAB_LIVE',
  secretStatus: { outboundConfigured: true, webhookConfigured: true, unreadable: false, missingEnvVars: [] },
  capabilities: null,
  lastTestedAt: null,
  lastTestStatus: 'ok',
  lastTestError: null,
  lastConformanceVersion: '1.0',
  createdByAdminId: 1,
  createdAt: '2026-12-23T09:00:00.000Z',
  updatedAt: '2026-12-23T09:00:00.000Z',
  disabledAt: null,
};

const disabledConn: LabConnection = {
  ...liveConn,
  id: 'conn-disabled',
  name: 'Old Disabled Lab',
  mode: 'test',
  status: 'disabled',
  disabledAt: '2026-12-23T09:30:00.000Z',
};

describe('ApiFulfilmentPanel', () => {
  it('runs explicit quote -> LIVE warning review -> release flow and ignores disabled connections in selector', async () => {
    const onUpdated = vi.fn();
    vi.mocked(api.post).mockImplementation(async (url: string) => {
      if (url.endsWith('/lab-quote')) {
        return {
          data: {
            id: 'quote-1',
            orderId: 'order-1',
            connectionId: 'conn-live',
            mode: 'live',
            snapshotHash: 'snap-hash',
            artworkVersion: 'a'.repeat(64),
            mappingHash: 'map-hash',
            recipientHash: 'rec-hash',
            providerQuoteId: 'pq-1',
            currency: 'EUR',
            itemsTotalMinor: 1200,
            shippingMinor: 500,
            taxMinor: 391,
            totalMinor: 2091,
            isEstimate: false,
            warnings: [],
            expiresAt: new Date(Date.now() + 900_000).toISOString(),
            createdAt: '2026-12-23T10:10:00.000Z',
          },
        } as any;
      }
      return { data: { id: 'sub-1', status: 'accepted' } } as any;
    });

    render(
      <ApiFulfilmentPanel
        order={baseOrder}
        connections={[disabledConn, liveConn]}
        printSalesEnabled
        printLabApiEnabled
        canManage
        onUpdated={onUpdated}
      />,
    );

    expect(screen.queryByRole('option', { name: /Old Disabled Lab/ })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Request Supplier Quote' }));

    expect(await screen.findByText('LIVE — BILLABLE LAB ORDER')).toBeInTheDocument();
    expect(screen.getByText(/billable production order/i)).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Release to Print Lab (LIVE)' }));
    await waitFor(() => expect(onUpdated).toHaveBeenCalledTimes(1));
    expect(api.post).toHaveBeenCalledWith('/admin/print-sales/orders/order-1/lab-release', {
      connectionId: 'conn-live',
      mode: 'live',
      quoteId: 'quote-1',
      approvedTotalMinor: 2091,
      approvedCurrency: 'EUR',
      artworkVersion: 'a'.repeat(64),
    });
  });

  it('renders multi-order allocations, https-only tracking links, reconcile, reissue, and lab cancel with billing note', async () => {
    const onUpdated = vi.fn();
    vi.mocked(api.post).mockResolvedValue({ data: { outcome: 'cancelled', submission: { id: 'sub-1', status: 'cancelled' } } } as any);

    const orderWithHistory: Order = {
      ...baseOrder,
      needsAttention: true,
      apiFulfilment: {
        latestStatus: 'partially_dispatched',
        mode: 'test',
        connectionStatus: 'disabled',
        needsAttention: true,
        dispatchCoverage: {
          expectedTotal: 2,
          dispatchedTotal: 1,
          failedTotal: 1,
          cancelledTotal: 0,
          allDispatched: false,
          anyDispatched: true,
          hasPartialFailure: true,
          hasQuantityMismatch: false,
          needsAttention: true,
          perItem: [{ orderItemIndex: 0, expectedQuantity: 2, dispatchedQuantity: 1, failedQuantity: 1, cancelledQuantity: 0 }],
        },
        submissions: [
          {
            id: 'sub-1',
            connectionId: 'conn-disabled',
            connectionName: 'Old Disabled Lab',
            connectionStatus: 'disabled',
            canCancel: true,
            mode: 'test',
            status: 'partially_dispatched',
            quoteCurrency: 'EUR',
            quoteTotalMinor: 1900,
            providerSubmissionRef: 'ref-123',
            lastError: 'One or more lab external orders failed',
            reconcileAttempts: 1,
            needsAttention: true,
            createdAt: '2026-12-23T10:15:00.000Z',
            submittedAt: '2026-12-23T10:15:00.000Z',
            acceptedAt: '2026-12-23T10:15:00.000Z',
            closedAt: null,
            externalOrders: [
              {
                id: 'eo-1',
                submissionId: 'sub-1',
                connectionId: 'conn-disabled',
                externalOrderId: 'ext-001',
                status: 'dispatched',
                rawProviderStatus: 'SHIPPED',
                rawPayloadExcerpt: null,
                createdAt: null,
                updatedAt: null,
                lineAllocations: [{ orderItemIndex: 0, quantity: 1, status: 'dispatched', rawStatus: 'SENT' }],
              },
            ],
            shipments: [
              {
                id: 'sh-1',
                carrier: 'DHL',
                trackingNumber: 'SAFE-1',
                trackingUrl: 'https://track.dhl.example/SAFE-1',
                status: 'in_transit',
                shippedAt: null,
                deliveredAt: null,
                items: [{ orderItemIndex: 0, quantity: 1 }],
              },
              {
                id: 'sh-2',
                carrier: 'Bad',
                trackingNumber: 'UNSAFE-2',
                trackingUrl: 'javascript:alert(1)',
                status: 'in_transit',
                shippedAt: null,
                deliveredAt: null,
                items: [{ orderItemIndex: 0, quantity: 1 }],
              },
            ],
          },
        ],
        shipments: [],
      },
    };

    render(
      <ApiFulfilmentPanel
        order={orderWithHistory}
        connections={[disabledConn]}
        printSalesEnabled
        printLabApiEnabled
        canManage
        onUpdated={onUpdated}
      />,
    );

    expect(screen.getByText('Connection disabled (history)')).toBeInTheDocument();
    expect(screen.getByText('Dispatched 1 / 2 items')).toBeInTheDocument();
    expect(screen.getByText('Partially dispatched')).toBeInTheDocument();
    expect(screen.getByText('ext-001')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'SAFE-1' })).toHaveAttribute('href', 'https://track.dhl.example/SAFE-1');
    expect(screen.queryByRole('link', { name: 'UNSAFE-2' })).not.toBeInTheDocument();

    // Two-step confirmation: clicking Request Lab Cancellation opens confirmation panel with billing note
    fireEvent.click(screen.getByRole('button', { name: 'Request Lab Cancellation' }));
    expect(api.post).not.toHaveBeenCalled();
    expect(screen.getByText(/never credits or cancels the customer invoice/i)).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Confirm lab cancellation' }));
    await waitFor(() => expect(api.post).toHaveBeenCalledWith(
      '/admin/print-sales/orders/order-1/lab-cancel',
      { submissionId: 'sub-1', reason: undefined },
    ));
  });

  it('shows disabled cancel action with clear reason when cancellation is refused or already dispatched', () => {
    const orderDispatched: Order = {
      ...baseOrder,
      status: 'dispatched',
      apiFulfilment: {
        latestStatus: 'dispatched',
        mode: 'live',
        connectionStatus: 'active',
        needsAttention: false,
        dispatchCoverage: {
          expectedTotal: 1,
          dispatchedTotal: 1,
          failedTotal: 0,
          cancelledTotal: 0,
          allDispatched: true,
          anyDispatched: true,
          hasPartialFailure: false,
          hasQuantityMismatch: false,
          needsAttention: false,
          perItem: [{ orderItemIndex: 0, expectedQuantity: 1, dispatchedQuantity: 1, failedQuantity: 0, cancelledQuantity: 0 }],
        },
        submissions: [
          {
            id: 'sub-shipped',
            connectionId: 'conn-live',
            connectionName: 'Studio Live Lab',
            connectionStatus: 'active',
            canCancel: true,
            mode: 'live',
            status: 'dispatched',
            quoteCurrency: 'EUR',
            quoteTotalMinor: 1900,
            providerSubmissionRef: 'ref-shipped',
            lastError: null,
            reconcileAttempts: 0,
            needsAttention: false,
            createdAt: '2026-12-23T10:15:00.000Z',
            submittedAt: '2026-12-23T10:15:00.000Z',
            acceptedAt: '2026-12-23T10:15:00.000Z',
            closedAt: '2026-12-23T12:00:00.000Z',
          },
        ],
        shipments: [],
      },
    };

    const { rerender } = render(
      <ApiFulfilmentPanel
        order={orderDispatched}
        connections={[liveConn]}
        printSalesEnabled
        printLabApiEnabled
        canManage
        onUpdated={vi.fn()}
      />,
    );

    const cancelBtn = screen.getByRole('button', { name: 'Request Lab Cancellation' });
    expect(cancelBtn).toBeDisabled();
    expect(screen.getByText(/Cancellation unavailable — already dispatched/i)).toBeInTheDocument();

    const orderRefused: Order = {
      ...orderDispatched,
      status: 'accepted',
      apiFulfilment: {
        ...orderDispatched.apiFulfilment!,
        latestStatus: 'cancel_refused',
        submissions: [
          {
            ...orderDispatched.apiFulfilment!.submissions[0],
            id: 'sub-refused',
            status: 'cancel_refused',
            needsAttention: true,
            lastError: 'Already in print queue',
            closedAt: null,
          },
        ],
      },
    };

    rerender(
      <ApiFulfilmentPanel
        order={orderRefused}
        connections={[liveConn]}
        printSalesEnabled
        printLabApiEnabled
        canManage
        onUpdated={vi.fn()}
      />,
    );

    expect(screen.getByText('Cancel refused')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Request Lab Cancellation' })).toBeDisabled();
    expect(screen.getByText(/Cancellation was refused by the lab/i)).toBeInTheDocument();
  });

  it('displays copyable manual artwork links when reissue returns pushedToLab=false and supports super-admin resolve on uncertain submissions', async () => {
    const onUpdated = vi.fn();
    vi.mocked(api.post).mockImplementation(async (url: string) => {
      if (url.endsWith('/lab-artwork-reissue')) {
        return {
          data: {
            submissionId: 'sub-uncertain',
            artworkVersion: 'a'.repeat(64),
            expiresAt: '2026-12-26T12:00:00.000Z',
            pushedToLab: false,
            grants: [
              {
                orderItemIndex: 0,
                quantity: 2,
                url: 'https://studio.example/api/print-sales/artwork/tok-manual-1',
                expiresAt: '2026-12-26T12:00:00.000Z',
                sha256: 'b'.repeat(64),
                sizeBytes: 123456,
                mimeType: 'image/jpeg',
              },
            ],
          },
        } as any;
      }
      if (url.endsWith('/lab-resolve')) {
        return { data: { id: 'sub-uncertain', status: 'resolved' } } as any;
      }
      return { data: {} } as any;
    });

    const uncertainOrder: Order = {
      ...baseOrder,
      needsAttention: true,
      apiFulfilment: {
        latestStatus: 'uncertain',
        mode: 'live',
        connectionStatus: 'active',
        needsAttention: true,
        dispatchCoverage: null,
        submissions: [
          {
            id: 'sub-uncertain',
            connectionId: 'conn-live',
            connectionName: 'Studio Live Lab',
            connectionStatus: 'active',
            canCancel: false,
            mode: 'live',
            status: 'uncertain',
            quoteCurrency: 'EUR',
            quoteTotalMinor: 2091,
            providerSubmissionRef: null,
            lastError: 'Connector timed out after submit',
            reconcileAttempts: 8,
            needsAttention: true,
            createdAt: '2026-12-25T10:00:00.000Z',
            submittedAt: '2026-12-25T10:00:00.000Z',
            acceptedAt: null,
            closedAt: null,
          },
        ],
        shipments: [],
      },
    };

    render(
      <ApiFulfilmentPanel
        order={uncertainOrder}
        connections={[liveConn]}
        printSalesEnabled
        printLabApiEnabled
        canManage
        isSuperAdmin
        onUpdated={onUpdated}
      />,
    );

    // Manual reissue fallback shows notice + copyable bearer URL
    fireEvent.click(screen.getByRole('button', { name: 'Re-issue Artwork Links' }));
    expect(await screen.findByText(/does not support automatic link push/i)).toBeInTheDocument();
    expect(screen.getByText('https://studio.example/api/print-sales/artwork/tok-manual-1')).toBeInTheDocument();

    // Super-admin resolve dialog requires a note and posts to /lab-resolve
    fireEvent.click(screen.getByRole('button', { name: /Mark resolved/i }));
    const confirmBtn = screen.getByRole('button', { name: /Confirm mark resolved/i });
    expect(confirmBtn).toBeDisabled();

    const noteInput = screen.getByLabelText(/Confirmation note/i);
    fireEvent.change(noteInput, { target: { value: 'Lab confirmed order was never received.' } });
    expect(confirmBtn).not.toBeDisabled();

    fireEvent.click(confirmBtn);
    await waitFor(() => expect(api.post).toHaveBeenCalledWith(
      '/admin/print-sales/orders/order-1/lab-resolve',
      { submissionId: 'sub-uncertain', note: 'Lab confirmed order was never received.' },
    ));
  });
});
