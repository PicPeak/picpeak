import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Ban, ExternalLink, Link2, RefreshCw, Truck } from 'lucide-react';
import { Badge, Button, Notice } from '../../components/common';
import { useLocalizedDate } from '../../hooks/useLocalizedDate';
import { errorMessage } from '../album-products/model';
import { formatMoneyMinor } from '../../utils/money';
import { CopyValueButton, ModeBadge, getLabStatusPresentation } from './printLabUi';
import {
  printLabOrders,
  type LabArtworkReissueResult,
  type LabConnectionOption,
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

const RESOLVABLE_STATUSES = new Set([
  'uncertain',
  'cancel_refused',
]);

const CANCEL_LOCKED_STATUSES = new Set([
  'dispatched',
  'cancel_refused',
  'cancel_requested',
  'cancelled',
  'rejected',
  'resolved',
]);

type BusyAction = 'quote' | 'release' | 'reconcile' | 'reissue' | 'cancel' | 'resolve' | null;

function isSafeHttpsUrl(value: string | null | undefined): value is string {
  if (!value || typeof value !== 'string') return false;
  try {
    const parsed = new URL(value);
    return parsed.protocol === 'https:' && !parsed.username && !parsed.password;
  } catch {
    return false;
  }
}

export function ApiFulfilmentPanel({
  order,
  connections,
  printSalesEnabled,
  printLabApiEnabled,
  canManage,
  isSuperAdmin = false,
  onUpdated,
}: {
  order: Order;
  connections: LabConnectionOption[];
  printSalesEnabled: boolean;
  printLabApiEnabled: boolean;
  canManage: boolean;
  isSuperAdmin?: boolean;
  onUpdated: () => void;
}) {
  const { t } = useTranslation();
  const { formatDateTime } = useLocalizedDate();
  const submissions: LabSubmission[] = order.apiFulfilment?.submissions || [];
  const activeConnections = connections.filter((c) => c.status === 'active');

  const [selectedConnectionId, setSelectedConnectionId] = useState(activeConnections[0]?.id || '');
  const [quote, setQuote] = useState<LabQuote | null>(null);
  const [confirmCancelSubId, setConfirmCancelSubId] = useState<string | null>(null);
  const [cancelReason, setCancelReason] = useState('');
  const [confirmResolveSubId, setConfirmResolveSubId] = useState<string | null>(null);
  const [resolveNote, setResolveNote] = useState('');
  const [manualReissueGrants, setManualReissueGrants] = useState<LabArtworkReissueResult['grants'] | null>(null);
  const [busyAction, setBusyAction] = useState<BusyAction>(null);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');

  const busy = busyAction !== null;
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

  const coverage = order.apiFulfilment?.dispatchCoverage;
  const dispatchPercent = coverage && coverage.expectedTotal > 0
    ? Math.min(100, Math.round((coverage.dispatchedTotal / coverage.expectedTotal) * 100))
    : 0;

  const handleRequestQuote = async () => {
    if (!effectiveConnectionId) return;
    setBusyAction('quote');
    setError('');
    setNotice('');
    try {
      const nextQuote = await printLabOrders.quote(order.id, effectiveConnectionId);
      setQuote(nextQuote);
      setNotice(t('printSales.labQuoteReady', 'Supplier cost quote received. Review mode and total before releasing.'));
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusyAction(null);
    }
  };

  const handleRelease = async () => {
    if (!quote || !order.artworkVersion) return;
    setBusyAction('release');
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
      const statusLabel = getLabStatusPresentation(sub.status, t).label;
      setNotice(
        t('printSales.labReleaseSubmitted', {
          status: statusLabel,
          defaultValue: 'Submission recorded with status: {{status}}.',
        })
      );
      onUpdated();
    } catch (e) {
      setError(errorMessage(e));
      onUpdated();
    } finally {
      setBusyAction(null);
    }
  };

  const handleReconcile = async () => {
    setBusyAction('reconcile');
    setError('');
    setNotice('');
    try {
      const sub = await printLabOrders.reconcile(order.id);
      const statusLabel = getLabStatusPresentation(sub.status, t).label;
      setNotice(
        t('printSales.labReconciled', {
          status: statusLabel,
          defaultValue: 'Status reconciled: {{status}}.',
        })
      );
      onUpdated();
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusyAction(null);
    }
  };

  const handleReissueArtwork = async (submissionId: string) => {
    setBusyAction('reissue');
    setError('');
    setNotice('');
    setManualReissueGrants(null);
    try {
      const result = await printLabOrders.reissueArtwork(order.id, submissionId);
      if (result && result.pushedToLab === false) {
        setManualReissueGrants(Array.isArray(result.grants) ? result.grants : []);
        setNotice(t('printSales.labArtworkReissuedManual', 'Artwork download links re-issued. This connector does not support automatic link push; forward the new URLs to the lab manually.'));
      } else {
        setNotice(t('printSales.labArtworkReissued', 'Artwork download links re-issued and pushed to the lab connector for the frozen artwork version.'));
      }
      onUpdated();
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusyAction(null);
    }
  };

  const handleCancel = async (submissionId: string) => {
    setBusyAction('cancel');
    setError('');
    setNotice('');
    try {
      const result = await printLabOrders.cancel(order.id, {
        submissionId,
        reason: cancelReason.trim() || undefined,
      });
      setConfirmCancelSubId(null);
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
      setBusyAction(null);
    }
  };

  const handleResolve = async (submissionId: string) => {
    const trimmed = resolveNote.trim();
    if (!trimmed) return;
    setBusyAction('resolve');
    setError('');
    setNotice('');
    try {
      await printLabOrders.resolve(order.id, { submissionId, note: trimmed });
      setConfirmResolveSubId(null);
      setResolveNote('');
      setNotice(t('printSales.labSubmissionResolved', 'Submission marked resolved. Artwork links were revoked and cleanup/erasure checks are unblocked.'));
      onUpdated();
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusyAction(null);
    }
  };

  const cancelUnavailableReason = (sub: LabSubmission): string | null => {
    if (sub.status === 'dispatched') {
      return t('printSales.cancelUnavailableDispatched', 'Cancellation unavailable — already dispatched.');
    }
    if (sub.status === 'cancel_refused') {
      return t(
        'printSales.cancelUnavailableRefused',
        'Cancellation was refused by the lab. Handle any invoice adjustment separately in Native Billing.'
      );
    }
    if (sub.status === 'cancel_requested') {
      return t(
        'printSales.cancelUnavailablePending',
        'Cancellation already requested. Use Reconcile to check the lab’s response.'
      );
    }
    if (!sub.canCancel) {
      return t(
        'printSales.cancelUnavailableUnsupported',
        'Automated cancellation is not supported by this connector.'
      );
    }
    return null;
  };

  return (
    <section className="rounded-xl border border-line bg-subtle p-4 space-y-4">
      <div className="space-y-2">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <Truck className="w-4 h-4 text-muted" aria-hidden="true" />
            <h3 className="text-sm font-semibold text-heading">
              {t('printSales.apiFulfilment', 'Print lab API fulfilment')}
            </h3>
          </div>
          {coverage && (
            <div className="flex flex-wrap items-center gap-2 text-xs">
              <span className="font-medium text-body tabular-nums">
                {t('printSales.dispatchCoverage', {
                  dispatched: coverage.dispatchedTotal,
                  expected: coverage.expectedTotal,
                  defaultValue: 'Dispatched {{dispatched}} / {{expected}} items',
                })}
              </span>
              {coverage.failedTotal > 0 && (
                <Badge tone="danger" dot>
                  {t('printSales.dispatchFailedCount', {
                    count: coverage.failedTotal,
                    defaultValue: '{{count}} failed',
                  })}
                </Badge>
              )}
              {coverage.cancelledTotal > 0 && (
                <Badge tone="storno">
                  {t('printSales.dispatchCancelledCount', {
                    count: coverage.cancelledTotal,
                    defaultValue: '{{count}} cancelled',
                  })}
                </Badge>
              )}
              {coverage.hasQuantityMismatch && (
                <Badge tone="warning">
                  {t('printSales.dispatchQuantityMismatch', 'Quantity mismatch')}
                </Badge>
              )}
            </div>
          )}
        </div>

        {coverage && coverage.expectedTotal > 0 && (
          <div
            role="progressbar"
            aria-label={t('printSales.dispatchProgressLabel', 'Lab dispatch progress')}
            aria-valuemin={0}
            aria-valuemax={coverage.expectedTotal}
            aria-valuenow={coverage.dispatchedTotal}
            className="h-1.5 w-full overflow-hidden rounded-full bg-fill"
          >
            <div
              className={`h-full rounded-full transition-all ${
                coverage.hasPartialFailure || coverage.hasQuantityMismatch
                  ? 'bg-warning'
                  : coverage.allDispatched
                    ? 'bg-success'
                    : 'bg-info'
              }`}
              style={{ width: `${dispatchPercent}%` }}
            />
          </div>
        )}
      </div>

      {notice && <Notice tone="info" size="sm">{notice}</Notice>}
      {manualReissueGrants && manualReissueGrants.length > 0 && (
        <div className="rounded-lg border border-line bg-panel p-3 space-y-2 text-xs">
          <ul className="space-y-1.5">
            {manualReissueGrants.map((grant) => (
              <li key={`${grant.orderItemIndex}-${grant.sha256}`} className="flex flex-wrap items-center gap-2">
                <span className="font-mono text-muted">#{grant.orderItemIndex + 1}</span>
                <code className="flex-1 min-w-0 break-all font-mono text-body">{grant.url}</code>
                <CopyValueButton value={grant.url} label={t('common.copy', 'Copy')} />
              </li>
            ))}
          </ul>
        </div>
      )}
      {error && <Notice tone="danger" size="sm">{error}</Notice>}

      {canReleaseFlow && (
        <div className="rounded-lg border border-line bg-panel p-4 space-y-3">
          {activeConnections.length === 0 ? (
            <p className="text-sm text-muted">
              {t('printSales.noActiveConnections', 'No active API connections are configured. Enable or create a connection in API Connections first.')}
            </p>
          ) : (
            <>
              <div className="flex flex-wrap items-end gap-3">
                <label className="text-sm font-medium text-body space-y-1 min-w-[14rem] flex-1 sm:flex-initial">
                  <span className="block">{t('printSales.selectLabConnection', 'API connection')}</span>
                  <select
                    className="input w-full font-normal"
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
                  <div className="pb-2">
                    <ModeBadge mode={selectedConnection.mode} />
                  </div>
                )}
                <Button
                  type="button"
                  variant="secondary"
                  size="sm"
                  isLoading={busyAction === 'quote'}
                  focusableWhileLoading
                  disabled={(busy && busyAction !== 'quote') || !effectiveConnectionId}
                  onClick={handleRequestQuote}
                >
                  {t('printSales.requestSupplierQuote', 'Request Supplier Quote')}
                </Button>
              </div>

              {quote && (
                <div
                  className={`rounded-lg border p-4 space-y-3 ${
                    quote.mode === 'live'
                      ? 'border-danger-line bg-danger-soft'
                      : 'border-info-line bg-info-soft'
                  }`}
                >
                  <div className="flex flex-wrap items-center gap-2">
                    <ModeBadge mode={quote.mode} verbose />
                    {quote.isEstimate && (
                      <Badge tone="warning">{t('printSales.estimateBadge', 'Estimate')}</Badge>
                    )}
                  </div>
                  <p className="text-sm text-body">
                    {quote.mode === 'live'
                      ? t('printSales.liveModeWarning', 'Warning: releasing this order submits a real, billable production order to the connected lab. Retail customer totals are never altered.')
                      : t('printSales.testModeNotice', 'This quote uses a TEST connection. No live print will be ordered.')}
                  </p>
                  <dl className="grid grid-cols-2 sm:grid-cols-4 gap-3 rounded-lg border border-line bg-panel p-3 text-sm">
                    <div>
                      <dt className="text-xs text-muted">{t('printSales.quoteItems', 'Items')}</dt>
                      <dd className="mt-0.5 tabular-nums text-body">{formatMoneyMinor(quote.itemsTotalMinor, quote.currency)}</dd>
                    </div>
                    <div>
                      <dt className="text-xs text-muted">{t('printSales.quoteShipping', 'Shipping')}</dt>
                      <dd className="mt-0.5 tabular-nums text-body">{formatMoneyMinor(quote.shippingMinor, quote.currency)}</dd>
                    </div>
                    <div>
                      <dt className="text-xs text-muted">{t('printSales.quoteTax', 'Tax')}</dt>
                      <dd className="mt-0.5 tabular-nums text-body">{formatMoneyMinor(quote.taxMinor, quote.currency)}</dd>
                    </div>
                    <div>
                      <dt className="text-xs font-semibold text-muted">{t('printSales.quoteTotal', 'Supplier total')}</dt>
                      <dd className="mt-0.5 font-semibold tabular-nums text-heading">{formatMoneyMinor(quote.totalMinor, quote.currency)}</dd>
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
                    <ul className="list-disc list-inside text-xs text-warning-text space-y-0.5">
                      {quote.warnings.map((w, i) => <li key={i}>{w}</li>)}
                    </ul>
                  )}
                  <div className="flex flex-wrap items-center justify-end gap-2 pt-1">
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      disabled={busy}
                      onClick={() => setQuote(null)}
                    >
                      {t('printSales.discardQuote', 'Discard quote')}
                    </Button>
                    <Button
                      type="button"
                      variant={quote.mode === 'live' ? 'danger' : 'primary'}
                      size="sm"
                      isLoading={busyAction === 'release'}
                      focusableWhileLoading
                      disabled={busy && busyAction !== 'release'}
                      onClick={handleRelease}
                    >
                      {quote.mode === 'live'
                        ? t('printSales.confirmReleaseLive', 'Release to Print Lab (LIVE)')
                        : t('printSales.confirmReleaseTest', 'Release to Print Lab (TEST)')}
                    </Button>
                  </div>
                </div>
              )}
            </>
          )}
        </div>
      )}

      {submissions.map((sub) => {
        const subStatus = getLabStatusPresentation(sub.status, t);
        const isActiveSub = activeSub?.id === sub.id;
        const canShowActionBar = canManage && printLabApiEnabled && (isActiveSub || sub.status === 'dispatched');
        const cancelAllowedNow = Boolean(sub.canCancel) && isActiveSub && !CANCEL_LOCKED_STATUSES.has(sub.status);
        const disabledCancelReason = cancelAllowedNow ? null : cancelUnavailableReason(sub);
        const isConfirmingCancel = confirmCancelSubId === sub.id;

        return (
          <article
            key={sub.id}
            className={`rounded-lg border bg-panel p-4 space-y-3 ${
              sub.mode === 'live'
                ? 'border-danger-line border-l-4 border-l-danger'
                : 'border-line'
            }`}
          >
            {/* Submission roll-up header */}
            <div className="flex flex-wrap items-start justify-between gap-2">
              <div className="flex flex-wrap items-center gap-2 text-sm">
                <Badge dot tone={subStatus.tone}>{subStatus.label}</Badge>
                <ModeBadge mode={sub.mode} />
                <span className="font-semibold text-heading">
                  {sub.connectionName || sub.connectionId.slice(0, 8)}
                </span>
                {sub.connectionStatus === 'disabled' && (
                  <Badge tone="neutral" appearance="outline">
                    {t('printSales.connectionDisabledReadOnly', 'Connection disabled (history)')}
                  </Badge>
                )}
              </div>

              <div className="flex flex-wrap items-center gap-3 text-sm">
                <span className="font-semibold tabular-nums text-heading">
                  {formatMoneyMinor(sub.quoteTotalMinor, sub.quoteCurrency)}
                </span>
                {sub.providerSubmissionRef && (
                  <span className="inline-flex items-center gap-1 text-xs text-muted">
                    <span>{t('printSales.submissionRefLabel', 'Ref')}:</span>
                    <code className="font-mono text-body">{sub.providerSubmissionRef}</code>
                    <CopyValueButton
                      value={sub.providerSubmissionRef}
                      label={t('printSales.copySubmissionRef', 'Copy submission reference')}
                    />
                  </span>
                )}
              </div>
            </div>

            {/* Timestamps & reconcile attempts */}
            {(sub.submittedAt || sub.acceptedAt || sub.closedAt || sub.reconcileAttempts > 0) && (
              <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-muted">
                {sub.submittedAt && (
                  <span>
                    {t('printSales.submittedAtLabel', {
                      date: formatDateTime(sub.submittedAt),
                      defaultValue: 'Submitted {{date}}',
                    })}
                  </span>
                )}
                {sub.acceptedAt && (
                  <span>
                    {t('printSales.acceptedAtLabel', {
                      date: formatDateTime(sub.acceptedAt),
                      defaultValue: 'Accepted {{date}}',
                    })}
                  </span>
                )}
                {sub.closedAt && (
                  <span>
                    {t('printSales.closedAtLabel', {
                      date: formatDateTime(sub.closedAt),
                      defaultValue: 'Closed {{date}}',
                    })}
                  </span>
                )}
                {sub.reconcileAttempts > 0 && (
                  <span>
                    {t('printSales.reconcileAttemptsLabel', {
                      count: sub.reconcileAttempts,
                      defaultValue: 'Reconcile checks: {{count}}',
                    })}
                  </span>
                )}
              </div>
            )}

            {sub.needsAttention && (
              <Notice tone="warning" size="sm">
                {sub.lastError || t('printSales.submissionNeedsAttention', 'This submission needs studio attention.')}
              </Notice>
            )}
            {!sub.needsAttention && sub.lastError && (
              <p className="text-xs text-muted">{sub.lastError}</p>
            )}

            {/* External orders & line allocations */}
            {sub.externalOrders && sub.externalOrders.length > 0 && (
              <div className="space-y-1.5">
                <h4 className="text-xs font-semibold uppercase tracking-wide text-muted">
                  {t('printSales.externalOrdersAndAllocations', 'External orders & line allocations')}
                </h4>
                <div className="overflow-x-auto rounded-lg border border-line">
                  <table className="w-full text-xs border-collapse">
                    <thead className="bg-subtle border-b border-line">
                      <tr className="text-left text-[11px] uppercase tracking-wide text-muted">
                        <th className="px-3 py-2 font-medium">{t('printSales.externalOrderId', 'External order')}</th>
                        <th className="px-3 py-2 font-medium">{t('printSales.status', 'Status')}</th>
                        <th className="px-3 py-2 font-medium">{t('printSales.rawStatus', 'Provider status')}</th>
                        <th className="px-3 py-2 font-medium">{t('printSales.lineAllocations', 'Line allocations')}</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-line-faint">
                      {sub.externalOrders.map((eo) => {
                        const eoStatus = getLabStatusPresentation(eo.status, t);
                        return (
                          <tr key={eo.id} className="align-top">
                            <td className="px-3 py-2 font-mono text-heading whitespace-nowrap">{eo.externalOrderId}</td>
                            <td className="px-3 py-2 whitespace-nowrap">
                              <Badge dot tone={eoStatus.tone}>{eoStatus.label}</Badge>
                            </td>
                            <td className="px-3 py-2 text-muted font-mono">{eo.rawProviderStatus || '—'}</td>
                            <td className="px-3 py-2 space-y-1">
                              {eo.lineAllocations.map((alloc, idx) => {
                                const allocStatus = getLabStatusPresentation(alloc.status, t);
                                return (
                                  <div key={alloc.id || idx} className="flex flex-wrap items-center gap-1.5">
                                    <span className="font-mono text-heading">
                                      #{alloc.orderItemIndex + 1} × {alloc.quantity}
                                    </span>
                                    <Badge tone={allocStatus.tone} appearance="outline">
                                      {allocStatus.label}
                                    </Badge>
                                    {alloc.rawStatus && (
                                      <span className="text-muted font-mono">({alloc.rawStatus})</span>
                                    )}
                                  </div>
                                );
                              })}
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              </div>
            )}

            {/* Shipments & tracking links */}
            {sub.shipments && sub.shipments.length > 0 && (
              <div className="space-y-1.5">
                <h4 className="text-xs font-semibold uppercase tracking-wide text-muted">
                  {t('printSales.shipments', 'Shipments')}
                </h4>
                <div className="overflow-x-auto rounded-lg border border-line">
                  <table className="w-full text-xs border-collapse">
                    <thead className="bg-subtle border-b border-line">
                      <tr className="text-left text-[11px] uppercase tracking-wide text-muted">
                        <th className="px-3 py-2 font-medium">{t('printSales.carrier', 'Carrier')}</th>
                        <th className="px-3 py-2 font-medium">{t('printSales.trackingNumber', 'Tracking')}</th>
                        <th className="px-3 py-2 font-medium">{t('printSales.status', 'Status')}</th>
                        <th className="px-3 py-2 font-medium">{t('printSales.shippedItems', 'Items')}</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-line-faint">
                      {sub.shipments.map((sh, idx) => {
                        const shStatus = getLabStatusPresentation(sh.status, t);
                        return (
                          <tr key={sh.id || sh.externalShipmentId || idx}>
                            <td className="px-3 py-2 font-medium text-heading whitespace-nowrap">{sh.carrier}</td>
                            <td className="px-3 py-2 font-mono whitespace-nowrap">
                              {isSafeHttpsUrl(sh.trackingUrl) ? (
                                <a
                                  className="text-accent hover:underline inline-flex items-center gap-1"
                                  href={sh.trackingUrl}
                                  target="_blank"
                                  rel="noopener noreferrer"
                                >
                                  {sh.trackingNumber}
                                  <ExternalLink className="w-3.5 h-3.5 flex-shrink-0" aria-hidden="true" />
                                </a>
                              ) : (
                                <span className="text-heading">{sh.trackingNumber}</span>
                              )}
                            </td>
                            <td className="px-3 py-2 whitespace-nowrap">
                              <Badge dot tone={shStatus.tone}>{shStatus.label}</Badge>
                            </td>
                            <td className="px-3 py-2 font-mono text-body">
                              {sh.items.map((item) => `#${item.orderItemIndex + 1} × ${item.quantity}`).join(', ')}
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              </div>
            )}

            {/* Reconcile, Re-issue Artwork Links, and Cancel actions with confirmation & disabled states */}
            {canShowActionBar && (
              <div className="space-y-3 pt-3 border-t border-line-faint">
                <div className="flex flex-wrap items-center gap-2">
                  {isActiveSub && (
                    <Button
                      type="button"
                      variant="secondary"
                      size="sm"
                      isLoading={busyAction === 'reconcile'}
                      focusableWhileLoading
                      disabled={busy && busyAction !== 'reconcile'}
                      leftIcon={<RefreshCw className="w-3.5 h-3.5" />}
                      onClick={handleReconcile}
                    >
                      {t('printSales.reconcileLabStatus', 'Reconcile')}
                    </Button>
                  )}

                  {isActiveSub && sub.status !== 'dispatched' && (
                    <Button
                      type="button"
                      variant="secondary"
                      size="sm"
                      isLoading={busyAction === 'reissue'}
                      focusableWhileLoading
                      disabled={busy && busyAction !== 'reissue'}
                      leftIcon={<Link2 className="w-3.5 h-3.5" />}
                      onClick={() => handleReissueArtwork(sub.id)}
                    >
                      {t('printSales.reissueArtworkLinks', 'Re-issue Artwork Links')}
                    </Button>
                  )}

                  {cancelAllowedNow ? (
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      aria-expanded={isConfirmingCancel}
                      disabled={busy}
                      leftIcon={<Ban className="w-3.5 h-3.5 text-danger-text" />}
                      onClick={() => {
                        setConfirmCancelSubId(isConfirmingCancel ? null : sub.id);
                        setError('');
                      }}
                    >
                      {t('printSales.requestLabCancel', 'Request Lab Cancellation')}
                    </Button>
                  ) : (
                    disabledCancelReason && (
                      <div className="flex flex-wrap items-center gap-2">
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          disabled
                          aria-describedby={`cancel-disabled-${sub.id}`}
                          leftIcon={<Ban className="w-3.5 h-3.5" />}
                        >
                          {t('printSales.requestLabCancel', 'Request Lab Cancellation')}
                        </Button>
                        <span id={`cancel-disabled-${sub.id}`} className="text-xs text-muted">
                          {disabledCancelReason}
                        </span>
                      </div>
                    )
                  )}
                </div>

                {cancelAllowedNow && isConfirmingCancel && (
                  <div
                    role="region"
                    aria-label={t('printSales.confirmLabCancelTitle', 'Confirm lab cancellation')}
                    onKeyDown={(e) => {
                      if (e.key === 'Escape' && !busy) {
                        e.stopPropagation();
                        setConfirmCancelSubId(null);
                      }
                    }}
                    className="rounded-lg border border-danger-line bg-danger-soft p-3 space-y-3"
                  >
                    <div className="space-y-1">
                      <p className="text-sm font-semibold text-heading">
                        {t('printSales.confirmLabCancelTitle', 'Confirm lab cancellation')}
                      </p>
                      <p className="text-xs text-body">
                        {t(
                          'printSales.labCancelBillingNote',
                          'Invoice correction or refund is handled separately in Native Billing. Lab cancellation never credits or cancels the customer invoice.'
                        )}
                      </p>
                    </div>
                    <label className="block text-xs font-medium text-body space-y-1">
                      <span>{t('printSales.cancelReason', 'Lab cancel reason (optional)')}</span>
                      <input
                        className="input w-full font-normal"
                        value={cancelReason}
                        maxLength={500}
                        disabled={busy}
                        placeholder={t('printSales.cancelReasonPlaceholder', 'e.g. Customer requested crop change before printing')}
                        onChange={(e) => setCancelReason(e.target.value)}
                      />
                    </label>
                    <div className="flex flex-wrap items-center justify-end gap-2">
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        disabled={busy}
                        onClick={() => {
                          setConfirmCancelSubId(null);
                          setCancelReason('');
                        }}
                      >
                        {t('printSales.keepSubmission', 'Keep submission')}
                      </Button>
                      <Button
                        type="button"
                        variant="danger"
                        size="sm"
                        isLoading={busyAction === 'cancel'}
                        focusableWhileLoading
                        disabled={busy && busyAction !== 'cancel'}
                        onClick={() => handleCancel(sub.id)}
                      >
                        {t('printSales.confirmLabCancelButton', 'Confirm lab cancellation')}
                      </Button>
                    </div>
                  </div>
                )}

                {isSuperAdmin && RESOLVABLE_STATUSES.has(sub.status) && (
                  <div className="space-y-2 pt-2 border-t border-line-faint">
                    {confirmResolveSubId !== sub.id ? (
                      <Button
                        type="button"
                        variant="secondary"
                        size="sm"
                        disabled={busy}
                        onClick={() => {
                          setConfirmResolveSubId(sub.id);
                          setResolveNote('');
                          setError('');
                        }}
                      >
                        {t('printSales.markLabResolved', 'Mark resolved (nothing will ship)')}
                      </Button>
                    ) : (
                      <div
                        role="region"
                        aria-label={t('printSales.confirmLabResolveTitle', 'Confirm manual submission resolution')}
                        className="rounded-lg border border-warning-line bg-warning-soft p-3 space-y-3"
                      >
                        <p className="text-xs text-body">
                          {t(
                            'printSales.confirmLabResolveNote',
                            'Only mark this submission resolved after confirming directly with the lab that nothing will ship. Artwork links will be revoked and GDPR erasure/cleanup will be unblocked.'
                          )}
                        </p>
                        <label className="block text-xs font-medium text-body space-y-1">
                          <span>{t('printSales.resolveLabNoteLabel', 'Confirmation note (required)')}</span>
                          <input
                            className="input w-full font-normal"
                            value={resolveNote}
                            maxLength={500}
                            disabled={busy}
                            placeholder={t('printSales.resolveLabNotePlaceholder', 'e.g. Lab support confirmed no order was created')}
                            onChange={(e) => setResolveNote(e.target.value)}
                          />
                        </label>
                        <div className="flex flex-wrap items-center justify-end gap-2">
                          <Button
                            type="button"
                            variant="ghost"
                            size="sm"
                            disabled={busy}
                            onClick={() => {
                              setConfirmResolveSubId(null);
                              setResolveNote('');
                            }}
                          >
                            {t('common.cancel', 'Cancel')}
                          </Button>
                          <Button
                            type="button"
                            variant="primary"
                            size="sm"
                            isLoading={busyAction === 'resolve'}
                            disabled={!resolveNote.trim() || (busy && busyAction !== 'resolve')}
                            onClick={() => handleResolve(sub.id)}
                          >
                            {t('printSales.confirmLabResolveButton', 'Confirm mark resolved')}
                          </Button>
                        </div>
                      </div>
                    )}
                  </div>
                )}
              </div>
            )}
          </article>
        );
      })}
    </section>
  );
}
