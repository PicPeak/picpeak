/**
 * Customer Portal → Photo Purchases (#2348).
 *
 * Lists every photo purchase order attributed to the authenticated customer
 * account, with thumbnails and per-photo original downloads while access is
 * active. Expired, paused, or refunded orders stay visible as history without
 * download actions.
 */
import React, { useState } from 'react';
import { Link } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { Download, ExternalLink, Image as ImageIcon, ShoppingBag } from 'lucide-react';

import { customerService, type CustomerPhotoOrder } from '../../services/customer.service';
import { Badge, Card, EmptyState, Loading } from '../../components/common';
import type { BadgeTone } from '../../components/common/Badge';
import { useLocalizedDate } from '../../hooks/useLocalizedDate';
import { formatPhotoPrice } from '../../features/photo-sales/photoSales';
import { PortalLoadError } from './PortalListControls';

function resolveOrderBadge(
  order: CustomerPhotoOrder,
  t: (key: string, defaultValue: string) => string,
): { label: string; tone: BadgeTone } {
  if (order.status === 'refunded') {
    return { label: t('customer.purchases.status.refunded', 'Refunded'), tone: 'danger' };
  }
  if (order.status === 'charged_back') {
    return { label: t('customer.purchases.status.chargedBack', 'Charged back'), tone: 'danger' };
  }
  if (order.status === 'refund_pending') {
    return { label: t('customer.purchases.status.refundPending', 'Refund pending'), tone: 'warning' };
  }
  if (order.status === 'refund_failed') {
    return { label: t('customer.purchases.status.refundFailed', 'Refund failed'), tone: 'danger' };
  }
  if (order.is_paused) {
    return { label: t('customer.purchases.status.paused', 'Paused'), tone: 'warning' };
  }
  if (order.is_expired || !order.is_downloadable) {
    return { label: t('customer.purchases.status.expired', 'Expired'), tone: 'neutral' };
  }
  return { label: t('customer.purchases.status.active', 'Active'), tone: 'success' };
}

export const CustomerPurchasesPage: React.FC = () => {
  const { t } = useTranslation();
  const { format } = useLocalizedDate();
  const [failedThumbKeys, setFailedThumbKeys] = useState<Set<string>>(() => new Set());

  const { data: orders, isLoading, isError, error, refetch, isFetching } = useQuery({
    queryKey: ['customer-photo-orders'],
    queryFn: () => customerService.getPhotoOrders(),
  });

  if (isLoading) {
    return (
      <div className="max-w-5xl mx-auto px-4 sm:px-6 lg:px-8 py-8">
        <Loading size="lg" text={t('customer.purchases.loading', 'Loading purchases…')} />
      </div>
    );
  }

  if (isError) {
    return (
      <div className="max-w-5xl mx-auto px-4 sm:px-6 lg:px-8 py-8">
        <PortalLoadError
          error={error}
          title={t('customer.purchases.title', 'Purchased photos')}
          disabledText={t('customer.purchases.disabled', 'Purchased photos are not available for this login.')}
          loadErrorTitle={t('customer.purchases.loadError', 'Could not load your purchased photos.')}
          onRetry={() => { void refetch(); }}
          retrying={isFetching}
        />
      </div>
    );
  }

  const list = orders || [];

  const markThumbFailed = (key: string) => {
    setFailedThumbKeys((prev) => {
      if (prev.has(key)) return prev;
      const next = new Set(prev);
      next.add(key);
      return next;
    });
  };

  return (
    <div className="max-w-5xl mx-auto px-4 sm:px-6 lg:px-8 py-8 space-y-6">
      <div>
        <h1 className="text-2xl font-semibold text-heading flex items-center gap-2.5">
          <ShoppingBag className="w-6 h-6 text-accent" aria-hidden="true" />
          {t('customer.purchases.title', 'Purchased photos')}
        </h1>
        <p className="mt-1 text-sm text-soft">
          {t('customer.purchases.subtitle', 'Download your purchased full-resolution photos without watermarks while access is active.')}
        </p>
      </div>

      {list.length === 0 ? (
        <Card padding="lg">
          <EmptyState
            icon={<ShoppingBag className="w-10 h-10" aria-hidden="true" />}
            title={t('customer.purchases.emptyTitle', 'No purchased photos yet')}
            description={t('customer.purchases.emptyDescription', 'Photos you purchase while signed in to your account will appear here for easy download.')}
          />
        </Card>
      ) : (
        <div className="space-y-6">
          {list.map((order) => {
            const badge = resolveOrderBadge(order, t);
            const totalLabel = order.total_cents != null
              ? formatPhotoPrice(order.total_cents / 100, order.currency || 'EUR')
              : null;
            const purchasedDate = order.purchased_at ? format(new Date(order.purchased_at), 'PPp') : null;
            const expiryDate = order.expires_at ? format(new Date(order.expires_at), 'PP') : null;

            const orderNotice = order.is_paused
              ? t('customer.purchases.pausedNotice', 'This gallery is temporarily paused. Downloads will resume automatically when the gallery reopens.')
              : order.status === 'refunded' || order.status === 'charged_back'
                ? t('customer.purchases.refundedNotice', 'This order was refunded, so downloads are no longer available.')
                : order.status === 'completed' && order.is_expired
                  ? t('customer.purchases.expiredNotice', 'The download window for this order has ended. Contact the studio if you need renewed access.')
                  : null;

            return (
              <Card key={order.order_id} padding="lg" className="space-y-4">
                <div className="flex flex-col sm:flex-row sm:items-start sm:justify-between gap-3 pb-4 border-b border-line">
                  <div className="min-w-0 space-y-1">
                    <div className="flex items-center gap-2 flex-wrap">
                      {order.gallery_slug && order.is_downloadable ? (
                        <Link
                          to={`/gallery/${encodeURIComponent(order.gallery_slug)}`}
                          className="text-lg font-semibold text-heading hover:text-accent inline-flex items-center gap-1.5 min-w-0 max-w-full"
                        >
                          <span className="truncate">{order.gallery_name || order.gallery_slug}</span>
                          <ExternalLink className="w-4 h-4 shrink-0" aria-hidden="true" />
                        </Link>
                      ) : (
                        <h2 className="text-lg font-semibold text-heading truncate">
                          {order.gallery_name || order.gallery_slug || t('customer.purchases.unknownGallery', 'Gallery')}
                        </h2>
                      )}
                      <Badge tone={badge.tone}>{badge.label}</Badge>
                    </div>

                    <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-soft">
                      {purchasedDate && (
                        <span>
                          {t('customer.purchases.purchasedOn', 'Purchased {{date}}', { date: purchasedDate })}
                        </span>
                      )}
                      <span>
                        {t('customer.purchases.photoCount', {
                          count: order.photo_count,
                          defaultValue_one: '{{count}} photo',
                          defaultValue_other: '{{count}} photos',
                        })}
                      </span>
                      {expiryDate && order.status === 'completed' && (
                        <span>
                          {order.is_expired
                            ? t('customer.purchases.expiredOn', 'Access ended {{date}}', { date: expiryDate })
                            : t('customer.purchases.accessUntil', 'Download until {{date}}', { date: expiryDate })}
                        </span>
                      )}
                    </div>
                  </div>

                  {totalLabel && (
                    <div className="text-sm font-semibold text-heading tabular-nums whitespace-nowrap">
                      {totalLabel}
                    </div>
                  )}
                </div>

                {orderNotice && (
                  <p className="text-sm text-soft bg-subtle border border-line rounded-lg px-3 py-2">
                    {orderNotice}
                  </p>
                )}

                {order.photos.length > 0 ? (
                  <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 gap-4">
                    {order.photos.map((photo) => {
                      const thumbKey = `${order.order_id}:${photo.id}`;
                      const showThumb = Boolean(photo.thumbnail_url) && !failedThumbKeys.has(thumbKey);
                      return (
                        <div
                          key={photo.id}
                          className="rounded-lg border border-line bg-panel overflow-hidden flex flex-col"
                        >
                          <div className="aspect-square bg-subtle overflow-hidden flex items-center justify-center">
                            {showThumb ? (
                              <img
                                src={photo.thumbnail_url!}
                                alt={photo.filename || t('customer.purchases.photoAlt', 'Purchased photo')}
                                loading="lazy"
                                onError={() => markThumbFailed(thumbKey)}
                                className="w-full h-full object-cover"
                              />
                            ) : (
                              <ImageIcon className="w-8 h-8 text-muted" aria-hidden="true" />
                            )}
                          </div>
                          <div className="p-2.5 flex flex-col gap-2 flex-1 justify-between">
                            <p className="text-xs text-body truncate" title={photo.filename || undefined}>
                              {photo.filename || `#${photo.id}`}
                            </p>
                            {photo.download_url ? (
                              <a
                                href={photo.download_url}
                                download={photo.filename || undefined}
                                className="inline-flex items-center justify-center gap-1.5 w-full px-3 py-1.5 text-xs font-medium rounded-lg border border-line-strong text-body hover:bg-hover focus:outline-none focus:ring-2 focus:ring-accent transition-colors"
                              >
                                <Download className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
                                {t('common.download', 'Download')}
                              </a>
                            ) : (
                              <span className="text-xs text-soft">
                                {order.is_paused
                                  ? t('customer.purchases.downloadPaused', 'Paused')
                                  : t('customer.purchases.downloadUnavailable', 'Download unavailable')}
                              </span>
                            )}
                          </div>
                        </div>
                      );
                    })}
                  </div>
                ) : (
                  <p className="text-sm text-soft">
                    {t('customer.purchases.noPhotosAvailable', 'Photos from this order are no longer available.')}
                  </p>
                )}
              </Card>
            );
          })}
        </div>
      )}
    </div>
  );
};

export default CustomerPurchasesPage;
