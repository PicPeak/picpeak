/**
 * Customer-side Invoices list. Read-only view of every invoice that
 * has been sent (or is overdue / paid). Scheduled drafts and
 * cancelled invoices are hidden server-side so the customer never
 * sees admin's in-progress work.
 *
 * Each row exposes a "View PDF" link that opens the rendered invoice
 * in a new tab via a popup-blocker-safe sync window.open.
 *
 * Adds client-side sort + status filter controls (newest, oldest,
 * price ↑/↓; status: all / sent / paid / overdue / outstanding).
 * "outstanding" rolls up everything still owing (sent + overdue).
 */
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useSearchParams } from 'react-router-dom';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Receipt, Download, CreditCard, RefreshCw, X } from 'lucide-react';
import { customerService, type CustomerInvoice } from '../../services/customer.service';
import { Button, Card, EmptyState, Loading, Notice } from '../../components/common';
import { toast } from 'react-toastify';
import { formatMoney } from '../../utils/money';
import { formatShortDate } from '../../utils/dateShort';
import { FilterSortBar, PortalLoadError, sortPortalRows, type SortKey } from './PortalListControls';

type StatusFilter = 'all' | 'sent' | 'paid' | 'overdue' | 'outstanding';

type StripeBannerState =
  | { tone: 'success'; message: string }
  | { tone: 'info'; message: string; checkTarget?: { invoiceId: number; attemptKey: string } }
  | { tone: 'warning'; message: string };

const STATUS_OPTIONS: { value: StatusFilter; key: string; fallback: string }[] = [
  { value: 'all',         key: 'customer.filter.all',           fallback: 'All' },
  { value: 'sent',        key: 'bills.status.sent',             fallback: 'Open / sent' },
  { value: 'paid',        key: 'bills.status.paid',             fallback: 'Paid' },
  { value: 'overdue',     key: 'bills.status.overdue',          fallback: 'Overdue' },
  { value: 'outstanding', key: 'customer.bills.filter.outstanding', fallback: 'Outstanding (sent + overdue)' },
];

export const CustomerBillsPage: React.FC = () => {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const [searchParams, setSearchParams] = useSearchParams();
  const handledAttemptRef = useRef<string | null>(null);
  const { data, isLoading, isError, error, refetch, isFetching } = useQuery({
    queryKey: ['customer-invoices'],
    queryFn: () => customerService.listInvoices(),
  });

  const [sort, setSort] = useState<SortKey>('newest');
  const [statusFilter, setStatusFilter] = useState<StatusFilter>('all');
  const [stripeBanner, setStripeBanner] = useState<StripeBannerState | null>(null);
  const [startingInvoiceId, setStartingInvoiceId] = useState<number | null>(null);
  const [checkingInvoiceId, setCheckingInvoiceId] = useState<number | null>(null);

  const applyRefreshOutcome = useCallback((
    invoiceId: number,
    attemptKey: string,
    res: { attemptStatus: string; invoiceStatus: string | null },
  ) => {
    if (res.attemptStatus === 'settled' || res.invoiceStatus === 'paid') {
      setStripeBanner({
        tone: 'success',
        message: t('customer.bills.stripe.confirmed', 'Payment confirmed. Thank you!'),
      });
      void queryClient.invalidateQueries({ queryKey: ['customer-invoices'] });
      void queryClient.invalidateQueries({ queryKey: ['customer-dashboard'] });
    } else if (res.attemptStatus === 'needs_review') {
      setStripeBanner({
        tone: 'warning',
        message: t('customer.bills.stripe.underReview', 'Your payment was received and is being reviewed by the studio.'),
      });
      void queryClient.invalidateQueries({ queryKey: ['customer-invoices'] });
    } else if (res.attemptStatus === 'cancelled' || res.attemptStatus === 'expired') {
      setStripeBanner({
        tone: 'info',
        message: t('customer.bills.stripe.cancelled', 'Card payment was cancelled. You can try again or pay by bank transfer.'),
      });
      void queryClient.invalidateQueries({ queryKey: ['customer-invoices'] });
    } else if (res.attemptStatus === 'failed') {
      setStripeBanner({
        tone: 'warning',
        message: t('customer.bills.stripe.failed', 'The card payment did not complete. You can try again or pay by bank transfer.'),
      });
      void queryClient.invalidateQueries({ queryKey: ['customer-invoices'] });
    } else if (res.attemptStatus === 'processing') {
      setStripeBanner({
        tone: 'info',
        message: t(
          'customer.bills.stripe.pending',
          'Payment received by your card provider — waiting for confirmation. Bank transfer details remain on your PDF if you did not complete card payment.',
        ),
        checkTarget: { invoiceId, attemptKey },
      });
      void queryClient.invalidateQueries({ queryKey: ['customer-invoices'] });
    } else {
      setStripeBanner({
        tone: 'info',
        message: t(
          'customer.bills.stripe.notConfirmed',
          'No completed card payment has been confirmed yet. You can try again or pay by bank transfer.',
        ),
        checkTarget: { invoiceId, attemptKey },
      });
      void queryClient.invalidateQueries({ queryKey: ['customer-invoices'] });
    }
  }, [queryClient, t]);

  useEffect(() => {
    const stripeReturn = searchParams.get('stripe_return');
    const attempt = searchParams.get('attempt');
    if (!stripeReturn || !attempt || !data) return;
    if (handledAttemptRef.current === attempt) return;
    const match = data.find((inv) => inv.stripePayment?.attemptKey === attempt);
    handledAttemptRef.current = attempt;

    const nextParams = new URLSearchParams(searchParams);
    nextParams.delete('stripe_return');
    nextParams.delete('attempt');
    setSearchParams(nextParams, { replace: true });

    if (!match) {
      setStripeBanner({
        tone: 'info',
        message: t(
          'customer.bills.stripe.supersededReturn',
          'That payment link is no longer the latest attempt for this invoice. Please check the current invoice status below before paying again.',
        ),
      });
      return;
    }
    void (async () => {
      setCheckingInvoiceId(match.id);
      try {
        const res = await customerService.refreshInvoiceStripeCheckout(match.id, attempt, {
          cancelled: stripeReturn === 'cancelled',
        });
        applyRefreshOutcome(match.id, attempt, res);
      } catch {
        setStripeBanner({
          tone: 'info',
          message: t(
            'customer.bills.stripe.checkLater',
            'We could not verify the payment status right now. Please refresh in a moment.',
          ),
          checkTarget: { invoiceId: match.id, attemptKey: attempt },
        });
      } finally {
        setCheckingInvoiceId(null);
      }
    })();
  }, [applyRefreshOutcome, data, searchParams, setSearchParams, t]);

  const visible = useMemo(() => {
    const rows = data || [];
    const filtered = rows.filter((inv) => {
      if (statusFilter === 'all') return true;
      if (statusFilter === 'outstanding') {
        return inv.status === 'sent' || inv.status === 'overdue';
      }
      return inv.status === statusFilter;
    });
    return sortPortalRows(filtered, sort);
  }, [data, sort, statusFilter]);

  if (isLoading) return <Loading />;
  if (isError) {
    return (
      <PortalLoadError
        error={error}
        title={t('customer.bills.title', 'Invoices')}
        disabledText={t('customer.bills.disabled',
          'This feature is currently disabled for your account. Please contact your photographer if you expected to see invoices here.')}
        loadErrorTitle={t('customer.bills.loadError', 'Could not load invoices.')}
        onRetry={() => { void refetch(); }}
        retrying={isFetching}
      />
    );
  }
  const invoices = data || [];

  const handleViewPdf = async (inv: CustomerInvoice) => {
    // Sync-open the window so the popup blocker treats this as a
    // user gesture, then redirect to the blob URL once it's ready.
    const win = window.open('about:blank', '_blank');
    if (!win) {
      toast.error(t('customer.bills.popupBlocked', 'Allow pop-ups for this site to view the invoice PDF.'));
      return;
    }
    try {
      const url = await customerService.invoicePdfUrl(inv.id);
      win.location.href = url;
    } catch (err: any) {
      win.close();
      toast.error(err?.response?.data?.error || err.message || 'Failed to load invoice PDF');
    }
  };

  const handlePayByCard = async (inv: CustomerInvoice) => {
    setStartingInvoiceId(inv.id);
    try {
      const res = await customerService.startInvoiceStripeCheckout(inv.id);
      if (res.url) {
        window.location.assign(res.url);
        return;
      }
      if (res.status === 'settled') {
        toast.success(t('customer.bills.stripe.alreadyPaid', 'This invoice is already paid.'));
        void queryClient.invalidateQueries({ queryKey: ['customer-invoices'] });
        void queryClient.invalidateQueries({ queryKey: ['customer-dashboard'] });
      } else if (res.status === 'processing') {
        toast.info(t('customer.bills.stripe.alreadyConfirming', 'Payment is already being confirmed.'));
        void queryClient.invalidateQueries({ queryKey: ['customer-invoices'] });
      } else {
        toast.info(t('customer.bills.stripe.underReview', 'Your payment was received and is being reviewed by the studio.'));
        void queryClient.invalidateQueries({ queryKey: ['customer-invoices'] });
      }
    } catch (err: any) {
      toast.error(err?.response?.data?.error || err.message || t('customer.bills.stripe.startFailed', 'Could not start card payment.'));
    } finally {
      setStartingInvoiceId(null);
    }
  };

  const handleCheckStatus = async (invoiceId: number, attemptKey: string) => {
    setCheckingInvoiceId(invoiceId);
    try {
      const res = await customerService.refreshInvoiceStripeCheckout(invoiceId, attemptKey);
      applyRefreshOutcome(invoiceId, attemptKey, res);
    } catch (err: any) {
      toast.error(err?.response?.data?.error || err.message || t('customer.bills.stripe.checkLater', 'We could not verify the payment status right now. Please refresh in a moment.'));
    } finally {
      setCheckingInvoiceId(null);
    }
  };

  return (
    <div className="container py-6">
      <div className="mb-6">
        <h1 className="text-2xl font-bold text-theme flex items-center gap-2">
          <Receipt className="w-6 h-6" />
          {t('customer.bills.title', 'Invoices')}
        </h1>
        <p className="text-sm text-muted-theme mt-1">
          {t('customer.bills.subtitle',
            'Every invoice your photographer has sent you. Click "View PDF" to download.')}
        </p>
      </div>

      {stripeBanner && (
        <div className="mb-4">
          <Notice
            tone={stripeBanner.tone}
            action={(
              <div className="flex items-center gap-2">
                {stripeBanner.tone === 'info' && stripeBanner.checkTarget && (
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    isLoading={checkingInvoiceId === stripeBanner.checkTarget.invoiceId}
                    leftIcon={<RefreshCw className="w-3.5 h-3.5" aria-hidden="true" />}
                    onClick={() => {
                      const target = stripeBanner.checkTarget!;
                      void handleCheckStatus(target.invoiceId, target.attemptKey);
                    }}
                  >
                    {t('customer.bills.stripe.checkStatus', 'Check status')}
                  </Button>
                )}
                <button
                  type="button"
                  aria-label={t('common.dismiss', 'Dismiss')}
                  onClick={() => setStripeBanner(null)}
                  className="inline-flex min-h-[32px] min-w-[32px] items-center justify-center rounded-md text-muted-theme hover:text-theme focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
                >
                  <X className="w-4 h-4" aria-hidden="true" />
                </button>
              </div>
            )}
          >
            {stripeBanner.message}
          </Notice>
        </div>
      )}

      {invoices.length === 0 ? (
        <Card padding="lg">
          <EmptyState size="inline" title={t('customer.bills.empty', 'No invoices yet.')} />
        </Card>
      ) : (
        <>
          <FilterSortBar
            sort={sort} onSortChange={setSort}
            statusFilter={statusFilter} onStatusChange={setStatusFilter}
            statusOptions={STATUS_OPTIONS}
            totalRowCount={invoices.length}
            visibleRowCount={visible.length}
          />
          <Card padding="none">
            <ul className="divide-y divide-border-token">
              {visible.map((inv) => (
                <InvoiceRow
                  key={inv.id}
                  inv={inv}
                  onViewPdf={() => handleViewPdf(inv)}
                  onPayByCard={() => { void handlePayByCard(inv); }}
                  onCheckStatus={inv.stripePayment ? () => { void handleCheckStatus(inv.id, inv.stripePayment!.attemptKey); } : undefined}
                  paying={startingInvoiceId === inv.id}
                  checking={checkingInvoiceId === inv.id}
                />
              ))}
            </ul>
          </Card>
        </>
      )}
    </div>
  );
};

const InvoiceRow: React.FC<{
  inv: CustomerInvoice;
  onViewPdf: () => void;
  onPayByCard: () => void;
  onCheckStatus?: () => void;
  paying: boolean;
  checking: boolean;
}> = ({ inv, onViewPdf, onPayByCard, onCheckStatus, paying, checking }) => {
  const { t } = useTranslation();
  const total = Number(inv.totalAmountMinor || 0) / 100;
  const lateFee = Number(inv.lateFeeAmountMinor || 0) / 100;
  const paid = Number(inv.paidAmountMinor || 0) / 100;
  // Server-side `status` is the source of truth — when it's 'paid',
  // outstanding MUST be 0 regardless of (total - paid). The Skonto
  // path (migration 126) intentionally flips status to 'paid' while
  // paid_amount_minor stays below total_amount_minor by the discount;
  // raw subtraction would otherwise leave the customer reading "you
  // still owe the Skonto amount".
  const isPaid = inv.status === 'paid';
  const outstanding = isPaid ? 0 : Math.max(0, total - paid);

  const isStorno = inv.kind === 'storno';
  const isCancelled = inv.status === 'cancelled';
  const isProcessingStripe = inv.stripePayment?.status === 'processing';
  const isCreatingStripe = inv.stripePayment?.status === 'creating';
  const isReviewStripe = inv.stripePayment?.status === 'needs_review';
  const isDisputedStripe = inv.stripePayment?.status === 'disputed';
  const blockNewCardPayment = isProcessingStripe || isCreatingStripe || isReviewStripe || isDisputedStripe;
  const showPayByCard = Boolean(inv.stripePayable) && !isPaid && !isStorno && !isCancelled && !blockNewCardPayment;
  // Outstanding hidden for Storni (negative total → meaningless) and
  // cancelled invoices (no longer owed). Total still renders so the
  // customer's bookkeeper can match line totals between the document
  // pair.
  const showOutstanding = !isStorno && !isCancelled && outstanding > 0;

  // Token-derived: the chip follows the studio palette in light and dark
  // (see .status-chip in index.css).
  const statusClass = isStorno
    ? 'status-chip hue-storno'
    : inv.status === 'paid' ? 'status-chip hue-success'
      : inv.status === 'overdue' ? 'status-chip hue-danger'
        : inv.status === 'cancelled' ? 'status-chip hue-neutral'
          : 'status-chip hue-info';

  // Cancelled invoices and Storni display the absolute total. The
  // row-level totals on Storno rows are stored negative in the DB,
  // but the customer-facing list reads more naturally with the
  // amount and a sign-cue badge alongside ("Cancellation invoice")
  // than with a leading minus on the number itself.
  const displayTotal = Math.abs(total);

  return (
    <li className={`px-4 py-3 ${isStorno || isCancelled ? 'row-muted' : ''}`}>
      <div className="flex items-center justify-between gap-3 flex-wrap">
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2 flex-wrap">
            <span id={`invoice-number-${inv.id}`} className="font-mono text-sm">{inv.invoiceNumber}</span>
            <span className={`px-2 py-0.5 rounded text-xs font-medium ${statusClass}`}>
              {isStorno
                ? t('customer.bills.kind.storno', 'Cancellation invoice')
                : t(`bills.status.${inv.status}`, inv.status)}
            </span>
            {isProcessingStripe && (
              <span className="px-2 py-0.5 rounded text-xs font-medium status-chip hue-warning">
                {t('customer.bills.stripe.confirmingChip', 'Confirming card payment…')}
              </span>
            )}
            {isCreatingStripe && (
              <span className="px-2 py-0.5 rounded text-xs font-medium status-chip hue-info">
                {t('customer.bills.stripe.preparingChip', 'Preparing card payment…')}
              </span>
            )}
            {(isReviewStripe || isDisputedStripe) && (
              <span className="px-2 py-0.5 rounded text-xs font-medium status-chip hue-warning">
                {t('customer.bills.stripe.underReviewChip', 'Payment under review')}
              </span>
            )}
            {inv.installmentTotal > 1 && !isStorno && (
              <span className="text-xs text-muted-theme">
                {inv.installmentIndex + 1}/{inv.installmentTotal}
                {inv.installmentLabel ? ` · ${inv.installmentLabel}` : ''}
              </span>
            )}
          </div>
          {/* Event label (migration 123 snapshot). Mirrors the customer
              quotes view so an invoice for the same event is visually
              grouped at a glance. Omit when no event is set rather than
              rendering a stray em-dash. */}
          {inv.eventName && (
            <div className="text-sm text-muted-theme mt-1 truncate">
              {inv.eventName}
              {inv.eventDate ? ` · ${formatShortDate(inv.eventDate)}` : ''}
            </div>
          )}
          <div className="text-sm text-muted-theme mt-1">
            {t('customer.bills.field.issueDate', 'Issued')}: {formatShortDate(inv.issueDate)}
            {!isStorno && inv.dueDate && (
              <> {' · '} {t('customer.bills.field.dueDate', 'Due')}: {formatShortDate(inv.dueDate)}</>
            )}
            {inv.paidAt && !isStorno && (
              <> {' · '} {t('customer.bills.field.paidAt', 'Paid')}: {formatShortDate(inv.paidAt)}</>
            )}
          </div>
          {/* Lineage hint — the legal pair must be discoverable from
              either end. Storno rows surface the invoice they cancel;
              cancelled invoices surface the Storno that reversed them
              (matching the PDF's reference line so the customer's
              bookkeeper can find both documents). */}
          {isStorno && inv.cancelsInvoiceId && (
            <div className="text-xs text-status hue-storno mt-1">
              {t('customer.bills.cancelsLabel', 'Cancels invoice')}{' '}
              {inv.cancelsInvoiceNumber || `#${inv.cancelsInvoiceId}`}
            </div>
          )}
          {!isStorno && isCancelled && inv.cancellationStornoId && (
            <div className="text-xs text-muted-theme mt-1">
              {t('customer.bills.cancelledByLabel', 'Cancelled by cancellation invoice')}{' '}
              {inv.cancellationStornoNumber || `#${inv.cancellationStornoId}`}
            </div>
          )}
        </div>
        <div className="text-right">
          <div className={`font-medium tabular-nums ${isStorno ? 'text-status hue-storno' : ''}`}>
            {isStorno ? '-' : ''}{formatMoney(displayTotal, inv.currency)}
          </div>
          {showOutstanding && (
            <div className="text-xs text-status hue-danger mt-0.5 tabular-nums">
              {t('customer.bills.field.outstanding', 'Outstanding')}: {formatMoney(outstanding, inv.currency)}
            </div>
          )}
          {lateFee > 0 && !isStorno && (
            <div className="text-xs text-status hue-warning mt-0.5 tabular-nums">
              {t('customer.bills.field.lateFee', 'Late fee')}: {formatMoney(lateFee, inv.currency)}
            </div>
          )}
          <div className="mt-2 flex items-center justify-end gap-2 flex-wrap">
            {showPayByCard && (
              <button
                type="button"
                disabled={paying}
                aria-describedby={`invoice-number-${inv.id}`}
                onClick={onPayByCard}
                className="min-h-[36px] px-3 py-1.5 rounded-md border border-accent/40 bg-accent-soft/40 text-xs font-medium text-accent inline-flex items-center gap-1.5 hover:bg-accent-soft focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent disabled:opacity-50"
              >
                <CreditCard className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
                {t('customer.bills.stripe.payByCard', 'Pay by card')}
              </button>
            )}
            {blockNewCardPayment && onCheckStatus && (
              <button
                type="button"
                disabled={checking}
                aria-describedby={`invoice-number-${inv.id}`}
                onClick={onCheckStatus}
                className="min-h-[36px] px-2.5 py-1.5 rounded-md text-xs font-medium text-accent inline-flex items-center gap-1 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent disabled:opacity-50"
              >
                <RefreshCw className={`w-3.5 h-3.5 shrink-0 ${checking ? 'animate-spin' : ''}`} aria-hidden="true" />
                {t('customer.bills.stripe.checkStatus', 'Check status')}
              </button>
            )}
            <button
              type="button"
              aria-describedby={`invoice-number-${inv.id}`}
              onClick={onViewPdf}
              className="min-h-[36px] px-2 py-1.5 rounded-md text-xs text-accent inline-flex items-center gap-1 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
            >
              <Download className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
              {t('customer.bills.viewPdf', 'View PDF')}
            </button>
          </div>
        </div>
      </div>
    </li>
  );
};

export default CustomerBillsPage;
