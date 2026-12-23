import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Badge, Button, Notice } from '../../components/common';
import { useLocalizedDate } from '../../hooks/useLocalizedDate';
import { errorMessage } from '../album-products/model';
import { formatMoneyMinor } from '../../utils/money';
import {
  printLabOrders,
  type LabConnection,
  type LabQuote,
  type LabSubmission,
  type Order,
} from './model';

const BLOCKING_SUBMISSION_STATUSES = new Set([
  'submitting',
  'queued',
  'accepted',
  'uncertain',
  'partially_dispatched',
  'dispatched',
  'cancel_requested',
  'cancel_refused',
]);

const NON_TERMINAL_STATUSES = new Set([
  'submitting',
  'queued',
  'accepted',
  'uncertain',
  'partially_dispatched',
  'cancel_requested',
  'cancel_refused',
]);

function isSafeHttpsUrl(value: string | null | undefined): value is string {
  if (!value || typeof value !== 'string') return false;
  try {
    const parsed = new URL(value);
    return parsed.protocol === 'https:' && !parsed.username && !parsed.password;
  } catch {
    return false;
  }
}

function submissionBadgeTone(status: string): 'success' | 'danger' | 'warning' | 'storno' | 'info' | 'neutral' {
  switch (status) {
  case 'dispatched':
    return 'success';
  case 'partially_dispatched':
  case 'accepted':
  case 'queued':
    return 'info';
  case 'uncertain':
  case 'cancel_refused':
    return 'warning';
  case 'rejected':
    return 'danger';
  case 'cancelled':
  case 'cancel_requested':
    return 'storno';
  default:
    return 'neutral';
  }
}

export function ApiFulfilmentPanel({
  order,
  connections,
  printSalesEnabled,
  printLabApiEnabled,
  canManage,
  onUpdated,
}: {
  order: Order;
  connections: LabConnection[];
  printSalesEnabled: boolean;
  printLabApiEnabled: boolean;
  canManage: boolean;
  onUpdated: () => void;
}) {
  const { t } = useTranslation();
  const { formatDateTime } = useLocalizedDate();
  const submissions: LabSubmission[] = order.apiFulfilment?.submissions || [];
  const activeConnections = connections.filter((c) => c.status === 'active');

  const [selectedConnectionId, setSelectedConnectionId] = useState(activeConnections[0]?.id || '');
  const [quote, setQuote] = useState<LabQuote | null>(null);
  const [cancelReason, setCancelReason] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');

  const hasSubmissions = submissions.length > 0;
  const blockingSub = submissions.find((s) => BLOCKING_SUBMISSION_STATUSES.has(s.status)) || null;
  const activeSub = submissions.find((s) => NON_TERMINAL_STATUSES.has(s.status)) || null;

  const canReleaseFlow =
    printSalesEnabled &&
    printLabApiEnabled &&
    canManage &&
    order.status === 'accepted' &&
    order.renderStatus === 'ready' &&
    Boolean(order.artworkVersion) &&
    Boolean(order.reviewedAt) &&
    !order.submittedAt &&
    !order.purgedAt &&
    !blockingSub;

  const effectiveConnectionId =
    activeConnections.some((c) => c.id === selectedConnectionId)
      ? selectedConnectionId
      : (activeConnections[0]?.id || '');
  const selectedConnection = activeConnections.find((c) => c.id === effectiveConnectionId) || null;

  if (!hasSubmissions && !canReleaseFlow) return null;

  const handleRequestQuote = async () => {
    if (!effectiveConnectionId) return;
    setBusy(true);
    setError('');
    setNotice('');
    try {
      const nextQuote = await printLabOrders.quote(order.id, effectiveConnectionId);
      setQuote(nextQuote);
      setNotice(t('printSales.labQuoteReady', 'Supplier cost quote received. Review mode and total before releasing.'));
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  };

  const handleRelease = async () => {
    if (!quote || !order.artworkVersion) return;
    setBusy(true);
    setError('');
    setNotice('');
    try {
      const sub = await printLabOrders.release(order.id, {
        connectionId: quote.connectionId,
        mode: quote.mode,
        quoteId: quote.id,
        approvedTotalMinor: quote.totalMinor,
        approvedCurrency: quote.currency,
        artworkVersion: order.artworkVersion,
      });
      setQuote(null);
      setNotice(
        t('printSales.labReleaseSubmitted', {
          status: sub.status,
          defaultValue: 'Submission recorded with status: {{status}}.',
        })
      );
      onUpdated();
    } catch (e) {
      setError(errorMessage(e));
      onUpdated();
    } finally {
      setBusy(false);
    }
  };

  const handleReconcile = async () => {
    setBusy(true);
    setError('');
    setNotice('');
    try {
      const sub = await printLabOrders.reconcile(order.id);
      setNotice(
        t('printSales.labReconciled', {
          status: sub.status,
          defaultValue: 'Status reconciled: {{status}}.',
        })
      );
      onUpdated();
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  };

  const handleReissueArtwork = async (submissionId: string) => {
    setBusy(true);
    setError('');
    setNotice('');
    try {
      await printLabOrders.reissueArtwork(order.id, submissionId);
      setNotice(t('printSales.labArtworkReissued', 'Artwork download links re-issued for the frozen artwork version.'));
      onUpdated();
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  };

  const handleCancel = async (submissionId: string) => {
    setBusy(true);
    setError('');
    setNotice('');
    try {
      const result = await printLabOrders.cancel(order.id, {
        submissionId,
        reason: cancelReason.trim() || undefined,
      });
      setCancelReason('');
      setNotice(
        t('printSales.labCancelResult', {
          outcome: result.outcome,
          defaultValue: 'Lab cancellation response: {{outcome}}. Handle any invoice correction or refund separately in Native Billing.',
        })
      );
      onUpdated();
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="border border-line rounded-lg p-3 space-y-3 bg-subtle">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="text-sm font-semibold">{t('printSales.apiFulfilment', 'Print lab API fulfilment')}</h3>
        {order.apiFulfilment?.dispatchCoverage && (
          <span className="text-xs text-muted">
            {t('printSales.dispatchCoverage', {
              dispatched: order.apiFulfilment.dispatchCoverage.dispatchedTotal,
              expected: order.apiFulfilment.dispatchCoverage.expectedTotal,
              defaultValue: 'Dispatched {{dispatched}} / {{expected}} items',
            })}
          </span>
        )}
      </div>

      {notice && <p role="status" className="text-sm text-muted">{notice}</p>}
      {error && <Notice tone="danger">{error}</Notice>}

      {canReleaseFlow && (
        <div className="space-y-3 border border-line rounded p-3">
          {activeConnections.length === 0 ? (
            <p className="text-sm text-muted">
              {t('printSales.noActiveConnections', 'No active API connections are configured. Enable or create a connection in API Connections first.')}
            </p>
          ) : (
            <>
              <div className="flex flex-wrap items-end gap-3">
                <label className="text-sm space-y-1">
                  <span className="block">{t('printSales.selectLabConnection', 'API connection')}</span>
                  <select
                    className="input"
                    value={effectiveConnectionId}
                    disabled={busy}
                    onChange={(e) => {
                      setSelectedConnectionId(e.target.value);
                      setQuote(null);
                    }}
                  >
                    {activeConnections.map((c) => (
                      <option key={c.id} value={c.id}>
                        {c.name} ({c.mode.toUpperCase()})
                      </option>
                    ))}
                  </select>
                </label>
                {selectedConnection && (
                  <Badge tone={selectedConnection.mode === 'live' ? 'warning' : 'info'}>
                    {selectedConnection.mode.toUpperCase()}
                  </Badge>
                )}
                <Button variant="secondary" disabled={busy || !effectiveConnectionId} onClick={handleRequestQuote}>
                  {t('printSales.requestSupplierQuote', 'Request Supplier Quote')}
                </Button>
              </div>

              {quote && (
                <div className="border border-line rounded p-3 space-y-2">
                  <div className="flex flex-wrap items-center gap-2">
                    <Badge tone={quote.mode === 'live' ? 'danger' : 'info'}>
                      {quote.mode === 'live'
                        ? t('printSales.liveModeWarningBadge', 'LIVE — BILLABLE LAB ORDER')
                        : t('printSales.testModeBadge', 'TEST MODE')}
                    </Badge>
                    {quote.isEstimate && (
                      <Badge tone="warning">{t('printSales.estimateBadge', 'Estimate')}</Badge>
                    )}
                  </div>
                  <p className="text-sm">
                    {quote.mode === 'live'
                      ? t('printSales.liveModeWarning', 'Warning: releasing this order submits a real, billable production order to the connected lab. Retail customer totals are never altered.')
                      : t('printSales.testModeNotice', 'This quote uses a TEST connection. No live print will be ordered.')}
                  </p>
                  <dl className="grid grid-cols-2 sm:grid-cols-4 gap-2 text-sm">
                    <div>
                      <dt className="text-muted">{t('printSales.quoteItems', 'Items')}</dt>
                      <dd>{formatMoneyMinor(quote.itemsTotalMinor, quote.currency)}</dd>
                    </div>
                    <div>
                      <dt className="text-muted">{t('printSales.quoteShipping', 'Shipping')}</dt>
                      <dd>{formatMoneyMinor(quote.shippingMinor, quote.currency)}</dd>
                    </div>
                    <div>
                      <dt className="text-muted">{t('printSales.quoteTax', 'Tax')}</dt>
                      <dd>{formatMoneyMinor(quote.taxMinor, quote.currency)}</dd>
                    </div>
                    <div>
                      <dt className="text-muted font-semibold">{t('printSales.quoteTotal', 'Supplier total')}</dt>
                      <dd className="font-semibold">{formatMoneyMinor(quote.totalMinor, quote.currency)}</dd>
                    </div>
                  </dl>
                  {quote.expiresAt && (
                    <p className="text-xs text-muted">
                      {t('printSales.quoteExpires', {
                        date: formatDateTime(quote.expiresAt),
                        defaultValue: 'Quote expires: {{date}}',
                      })}
                    </p>
                  )}
                  {quote.warnings.length > 0 && (
                    <ul className="list-disc list-inside text-xs text-warning-text">
                      {quote.warnings.map((w, i) => <li key={i}>{w}</li>)}
                    </ul>
                  )}
                  <Button
                    variant={quote.mode === 'live' ? 'danger' : 'primary'}
                    disabled={busy}
                    onClick={handleRelease}
                  >
                    {quote.mode === 'live'
                      ? t('printSales.confirmReleaseLive', 'Release to Print Lab (LIVE)')
                      : t('printSales.confirmReleaseTest', 'Release to Print Lab (TEST)')}
                  </Button>
                </div>
              )}
            </>
          )}
        </div>
      )}

      {submissions.map((sub) => (
        <div key={sub.id} className="border border-line rounded p-3 space-y-3">
          <div className="flex flex-wrap items-center gap-2 text-sm">
            <Badge tone={submissionBadgeTone(sub.status)}>{sub.status}</Badge>
            <Badge tone={sub.mode === 'live' ? 'warning' : 'info'}>{sub.mode.toUpperCase()}</Badge>
            <span className="font-medium">{sub.connectionName || sub.connectionId.slice(0, 8)}</span>
            {sub.connectionStatus === 'disabled' && (
              <Badge tone="neutral">{t('printSales.connectionDisabledReadOnly', 'Connection disabled (history)')}</Badge>
            )}
            <span className="text-muted">
              {formatMoneyMinor(sub.quoteTotalMinor, sub.quoteCurrency)}
            </span>
            {sub.providerSubmissionRef && (
              <span className="text-xs text-muted">Ref: {sub.providerSubmissionRef}</span>
            )}
          </div>

          {sub.needsAttention && (
            <Notice tone="warning">
              {sub.lastError || t('printSales.submissionNeedsAttention', 'This submission needs studio attention.')}
            </Notice>
          )}
          {!sub.needsAttention && sub.lastError && (
            <p className="text-xs text-muted">{sub.lastError}</p>
          )}

          {sub.externalOrders && sub.externalOrders.length > 0 && (
            <div className="overflow-x-auto">
              <h4 className="text-xs font-semibold uppercase tracking-wide text-muted mb-1">
                {t('printSales.externalOrdersAndAllocations', 'External orders & line allocations')}
              </h4>
              <table className="w-full text-xs border-collapse">
                <thead>
                  <tr className="border-b border-line text-left">
                    <th className="py-1 pr-3">{t('printSales.externalOrderId', 'External order')}</th>
                    <th className="py-1 pr-3">{t('printSales.status', 'Status')}</th>
                    <th className="py-1 pr-3">{t('printSales.rawStatus', 'Provider status')}</th>
                    <th className="py-1">{t('printSales.lineAllocations', 'Line allocations')}</th>
                  </tr>
                </thead>
                <tbody>
                  {sub.externalOrders.map((eo) => (
                    <tr key={eo.id} className="border-b border-line-faint align-top">
                      <td className="py-1 pr-3 font-mono">{eo.externalOrderId}</td>
                      <td className="py-1 pr-3">{eo.status}</td>
                      <td className="py-1 pr-3 text-muted">{eo.rawProviderStatus || '—'}</td>
                      <td className="py-1">
                        {eo.lineAllocations.map((alloc, idx) => (
                          <div key={alloc.id || idx}>
                            #{alloc.orderItemIndex + 1} × {alloc.quantity} — {alloc.status}
                            {alloc.rawStatus ? ` (${alloc.rawStatus})` : ''}
                          </div>
                        ))}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}

          {sub.shipments && sub.shipments.length > 0 && (
            <div className="overflow-x-auto">
              <h4 className="text-xs font-semibold uppercase tracking-wide text-muted mb-1">
                {t('printSales.shipments', 'Shipments')}
              </h4>
              <table className="w-full text-xs border-collapse">
                <thead>
                  <tr className="border-b border-line text-left">
                    <th className="py-1 pr-3">{t('printSales.carrier', 'Carrier')}</th>
                    <th className="py-1 pr-3">{t('printSales.trackingNumber', 'Tracking')}</th>
                    <th className="py-1 pr-3">{t('printSales.status', 'Status')}</th>
                    <th className="py-1">{t('printSales.shippedItems', 'Items')}</th>
                  </tr>
                </thead>
                <tbody>
                  {sub.shipments.map((sh, idx) => (
                    <tr key={sh.id || sh.externalShipmentId || idx} className="border-b border-line-faint">
                      <td className="py-1 pr-3">{sh.carrier}</td>
                      <td className="py-1 pr-3 font-mono">
                        {isSafeHttpsUrl(sh.trackingUrl) ? (
                          <a className="underline" href={sh.trackingUrl} target="_blank" rel="noopener noreferrer">
                            {sh.trackingNumber}
                          </a>
                        ) : (
                          sh.trackingNumber
                        )}
                      </td>
                      <td className="py-1 pr-3">{sh.status}</td>
                      <td className="py-1">
                        {sh.items.map((item) => `#${item.orderItemIndex + 1} × ${item.quantity}`).join(', ')}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}

          {canManage && printLabApiEnabled && activeSub?.id === sub.id && (
            <div className="flex flex-wrap items-end gap-3 pt-2 border-t border-line-faint">
              <Button variant="secondary" disabled={busy} onClick={handleReconcile}>
                {t('printSales.reconcileLabStatus', 'Reconcile')}
              </Button>
              {sub.status !== 'dispatched' && (
                <Button variant="secondary" disabled={busy} onClick={() => handleReissueArtwork(sub.id)}>
                  {t('printSales.reissueArtworkLinks', 'Re-issue Artwork Links')}
                </Button>
              )}
              {sub.canCancel && (
                <div className="flex flex-wrap items-end gap-2">
                  <label className="text-xs space-y-1">
                    <span className="block">{t('printSales.cancelReason', 'Lab cancel reason (optional)')}</span>
                    <input
                      className="input"
                      value={cancelReason}
                      maxLength={500}
                      disabled={busy}
                      onChange={(e) => setCancelReason(e.target.value)}
                    />
                  </label>
                  <Button variant="secondary" disabled={busy} onClick={() => handleCancel(sub.id)}>
                    {t('printSales.requestLabCancel', 'Request Lab Cancellation')}
                  </Button>
                </div>
              )}
              {sub.canCancel && (
                <p className="w-full text-xs text-muted">
                  {t('printSales.labCancelBillingNote', 'Invoice correction or refund is handled separately in Native Billing. Lab cancellation never credits or cancels the customer invoice.')}
                </p>
              )}
            </div>
          )}
        </div>
      ))}
    </section>
  );
}
