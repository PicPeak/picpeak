import React from 'react';
import { Navigate } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { useQuery } from '@tanstack/react-query';
import { Download, FileCheck2, FileText } from 'lucide-react';
import { Card, EmptyState, Loading } from '../../components/common';
import { useCustomerAuth } from '../../contexts/CustomerAuthContext';
import {
  licencesService,
  type ImageLicence,
  type LicenceRequest,
} from '../../services/licences.service';
import { formatMoneyMinor } from '../../utils/money';
import { formatShortDate } from '../../utils/dateShort';
import { PortalLoadError } from './PortalListControls';

function licenceBadgeClass(status: ImageLicence['status']): string {
  switch (status) {
    case 'active':
      return 'status-chip hue-success';
    case 'expired':
      return 'status-chip hue-warning';
    case 'revoked':
      return 'status-chip hue-danger';
    default:
      return 'status-chip hue-neutral';
  }
}

function requestBadgeClass(status: LicenceRequest['status']): string {
  switch (status) {
    case 'accepted':
      return 'status-chip hue-success';
    case 'quoted':
      return 'status-chip hue-info';
    case 'declined':
    case 'cancelled':
      return 'status-chip hue-danger';
    default:
      return 'status-chip hue-warning';
  }
}

function formatPrice(cents: number, currency: string): string {
  try {
    return formatMoneyMinor(cents, currency);
  } catch {
    return `${currency} ${(cents / 100).toFixed(2)}`;
  }
}

export const CustomerLicencesPage: React.FC = () => {
  const { t } = useTranslation();
  const { features, customer } = useCustomerAuth();
  const enabled = features.licences === true && customer?.rights?.galleries !== 'none';

  const { data, isLoading, isError, error, refetch, isFetching } = useQuery({
    queryKey: ['customer-licences'],
    queryFn: () => licencesService.listCustomerLicences(),
    enabled,
  });

  if (!enabled) {
    return <Navigate to="/customer/dashboard" replace />;
  }

  if (isLoading) return <Loading />;
  if (isError) {
    return (
      <PortalLoadError
        error={error}
        title={t('customer.licences.title', 'Image Licences')}
        disabledText={t(
          'customer.licences.disabled',
          'Galleries and image licences are disabled for this login.',
        )}
        loadErrorTitle={t('customer.licences.loadError', 'Could not load licences.')}
        onRetry={() => {
          void refetch();
        }}
        retrying={isFetching}
      />
    );
  }

  const licences = data?.licences || [];
  const requests = data?.requests || [];

  return (
    <div className="container py-6 space-y-8">
      <div>
        <h1 className="text-2xl font-bold text-theme flex items-center gap-2">
          <FileCheck2 className="w-6 h-6" />
          {t('customer.licences.title', 'Image Licences')}
        </h1>
        <p className="text-sm text-muted-theme mt-1">
          {t(
            'customer.licences.subtitle',
            'Your issued image usage licences and submitted licensing requests.',
          )}
        </p>
      </div>

      {/* Issued Frozen Licences */}
      <section className="space-y-3">
        <h2 className="text-lg font-semibold text-theme">
          {t('customer.licences.issuedHeading', 'Issued Licences')}
        </h2>

        {licences.length === 0 ? (
          <Card padding="lg">
            <EmptyState
              size="inline"
              title={t('customer.licences.noIssued', 'No issued image licences yet.')}
            />
          </Card>
        ) : (
          <div className="space-y-3">
            {licences.map((lic) => (
              <Card key={lic.id} padding="md">
                <div className="flex flex-col md:flex-row md:items-start md:justify-between gap-4">
                  <div className="space-y-2 min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-mono text-sm font-semibold text-theme">
                        {lic.licenceNumber}
                      </span>
                      <span className={`text-xs px-2 py-0.5 rounded-full font-medium ${licenceBadgeClass(lic.status)}`}>
                        {t(`licences.licenceStatus.${lic.status}`, lic.status)}
                      </span>
                      {lic.galleryName && (
                        <span className="text-sm text-muted-theme">{lic.galleryName}</span>
                      )}
                    </div>

                    <div className="text-xs text-muted-theme flex flex-wrap gap-x-4 gap-y-1">
                      <span>
                        {t('licences.admin.validFrom', 'Valid from')}:{' '}
                        {lic.startsAt ? formatShortDate(lic.startsAt) : '—'}
                      </span>
                      <span>
                        {t('licences.admin.validUntil', 'Valid until')}:{' '}
                        {lic.expiresAt
                          ? formatShortDate(lic.expiresAt)
                          : t('licences.perpetual', 'Unlimited / Perpetual')}
                      </span>
                      <span>
                        {t('licences.admin.fee', 'Fee')}: {formatPrice(lic.priceCents, lic.currency)}
                      </span>
                    </div>

                    {lic.scope.length > 0 && (
                      <div className="flex flex-wrap gap-1.5 pt-1">
                        {lic.scope.map((s, idx) => (
                          <span
                            key={`${s.groupSlug}-${idx}`}
                            className="text-xs px-2 py-0.5 rounded bg-elevated border border-border-token text-theme"
                          >
                            <strong className="font-medium text-theme">{s.groupLabel}:</strong>{' '}
                            {s.labels.join(', ')}
                          </span>
                        ))}
                      </div>
                    )}

                    {lic.photos.length > 0 && (
                      <div className="text-xs text-muted-theme pt-1">
                        <span className="font-medium text-theme">
                          {t('customer.licences.licensedPhotos', 'Licensed images')} ({lic.photos.length}):
                        </span>{' '}
                        {lic.photos
                          .slice(0, 12)
                          .map((p) => p.originalFilename || p.filename)
                          .join(', ')}
                        {lic.photos.length > 12 ? ` … (+${lic.photos.length - 12})` : ''}
                      </div>
                    )}
                  </div>

                  <div className="shrink-0">
                    <a
                      href={licencesService.getCustomerPdfUrl(lic.id)}
                      download
                      className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-md text-xs font-medium border border-border-token bg-surface text-theme hover:bg-elevated transition-colors"
                    >
                      <Download className="w-4 h-4" />
                      {t('customer.licences.downloadPdf', 'Download confirmation PDF')}
                    </a>
                  </div>
                </div>
              </Card>
            ))}
          </div>
        )}
      </section>

      {/* Submitted Requests */}
      <section className="space-y-3">
        <h2 className="text-lg font-semibold text-theme flex items-center gap-2">
          <FileText className="w-5 h-5" />
          {t('customer.licences.requestsHeading', 'Licence Requests')}
        </h2>

        {requests.length === 0 ? (
          <Card padding="lg">
            <EmptyState
              size="inline"
              title={t('customer.licences.noRequests', 'No licence requests submitted.')}
            />
          </Card>
        ) : (
          <Card padding="none">
            <ul className="divide-y divide-border-token">
              {requests.map((req) => (
                <li key={req.id} className="p-4 space-y-1.5">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-medium text-theme text-sm">
                        {req.galleryName || t('customer.licences.requestItem', 'Licence request #{{id}}', { id: req.id })}
                      </span>
                      <span className={`text-xs px-2 py-0.5 rounded-full font-medium ${requestBadgeClass(req.status)}`}>
                        {t(`licences.status.${req.status}`, req.status)}
                      </span>
                    </div>
                    <span className="text-xs text-muted-theme">
                      {req.createdAt ? formatShortDate(req.createdAt) : ''}
                    </span>
                  </div>
                  {req.summaryText && (
                    <pre className="text-xs text-theme whitespace-pre-wrap font-sans">{req.summaryText}</pre>
                  )}
                  {req.customerNote && (
                    <p className="text-xs text-muted-theme">{req.customerNote}</p>
                  )}
                </li>
              ))}
            </ul>
          </Card>
        )}
      </section>
    </div>
  );
};
