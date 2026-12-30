/**
 * Admin → Customer detail → Photo purchases card (#2348).
 *
 * Shows photo purchase orders linked to this customer account, with gallery
 * links, purchase date, photo count, total, and status badge.
 */
import React from 'react';
import { Link } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { ShoppingBag } from 'lucide-react';

import { Badge, Card, EmptyState, ErrorState, Loading } from '../common';
import { useLocalizedDate } from '../../hooks/useLocalizedDate';
import { customerAdminService } from '../../services/customerAdmin.service';
import { formatPhotoPrice } from '../../features/photo-sales/photoSales';
import { useOrderStatus } from '../../features/photo-sales/usePhotoOrderStatus';

interface CustomerPhotoOrdersCardProps {
  customerId: number;
}

export const CustomerPhotoOrdersCard: React.FC<CustomerPhotoOrdersCardProps> = ({ customerId }) => {
  const { t } = useTranslation();
  const { format } = useLocalizedDate();
  const orderStatus = useOrderStatus();

  const { data: orders, isLoading, isError, isFetching, refetch } = useQuery({
    queryKey: ['admin-customer-photo-orders', customerId],
    queryFn: () => customerAdminService.listPhotoOrders(customerId),
    enabled: Number.isFinite(customerId) && customerId > 0,
  });

  return (
    <Card padding="lg">
      <div className="flex items-center justify-between gap-4 mb-4 flex-wrap">
        <h2 className="text-lg font-semibold text-heading flex items-center gap-2">
          <ShoppingBag className="w-5 h-5" aria-hidden="true" />
          {t('customers.photoOrders.title', 'Photo purchases')}
        </h2>
      </div>

      {isLoading && (
        <Loading size="sm" text={t('photoSales.loadingOrders', 'Loading orders…')} />
      )}

      {isError && (
        <ErrorState size="inline" retrying={isFetching} onRetry={() => refetch()} />
      )}

      {!isLoading && !isError && (!orders || orders.length === 0) && (
        <EmptyState
          size="inline"
          title={t('customers.photoOrders.empty', 'No photo purchases linked to this customer yet.')}
        />
      )}

      {!isLoading && !isError && orders && orders.length > 0 && (
        <div className="overflow-x-auto">
          <table className="w-full text-sm text-start">
            <thead className="whitespace-nowrap">
              <tr className="border-b border-line text-soft">
                <th className="py-2 pe-4 font-medium text-start">{t('customers.photoOrders.gallery', 'Gallery')}</th>
                <th className="py-2 pe-4 font-medium text-start">{t('photoSales.status', 'Status')}</th>
                <th className="py-2 pe-4 font-medium text-end">{t('photoSales.photos', 'Photos')}</th>
                <th className="py-2 pe-4 font-medium text-end">{t('photoSales.amount', 'Amount')}</th>
                <th className="py-2 font-medium text-start">{t('photoSales.purchasedAt', 'Purchased')}</th>
              </tr>
            </thead>
            <tbody>
              {orders.map((order) => {
                const status = orderStatus(order);
                return (
                  <tr key={order.order_id} className="border-b border-line-faint last:border-0">
                    <td className="py-2.5 pe-4 text-heading">
                      {order.gallery_id ? (
                        <Link
                          to={`/admin/events/${order.gallery_id}`}
                          className="text-accent hover:underline font-medium"
                        >
                          {order.gallery_name || order.gallery_slug || `#${order.gallery_id}`}
                        </Link>
                      ) : (
                        <span className="text-soft">{order.gallery_name || '—'}</span>
                      )}
                    </td>
                    <td className="py-2.5 pe-4 whitespace-nowrap">
                      <Badge tone={status.tone}>{status.label}</Badge>
                    </td>
                    <td className="py-2.5 pe-4 text-body text-end tabular-nums">
                      {order.photo_count}
                    </td>
                    <td className="py-2.5 pe-4 text-body text-end tabular-nums whitespace-nowrap">
                      {formatPhotoPrice((Number(order.total_cents) || 0) / 100, order.currency || 'EUR')}
                    </td>
                    <td className="py-2.5 text-soft whitespace-nowrap">
                      {order.purchased_at ? format(new Date(order.purchased_at), 'PPp') : '—'}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </Card>
  );
};

export default CustomerPhotoOrdersCard;
