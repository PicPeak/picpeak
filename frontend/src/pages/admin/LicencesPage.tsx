import React, { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  FileCheck2,
  FileText,
  Download,
  RefreshCw,
  Plus,
  Pencil,
  Trash2,
  X,
  AlertTriangle,
  CheckCircle2,
  XCircle,
  Clock,
  SlidersHorizontal,
} from 'lucide-react';
import { toast } from 'react-toastify';
import { Button, Card, EmptyState, ErrorState, Input, Loading, useConfirm, useEscapeClose } from '../../components/common';
import { usePermissions } from '../../contexts/PermissionsContext';
import {
  licencesService,
  type ImageLicence,
  type LicenceOptionChoice,
  type LicenceOptionGroup,
  type LicenceRequest,
} from '../../services/licences.service';
import { formatMoneyMinor } from '../../utils/money';
import { formatShortDate } from '../../utils/dateShort';

type ActiveTab = 'requests' | 'licences' | 'options';
type ExpiryFilter = 'all' | 'expiring30' | 'expired';

function requestStatusChipClass(status: LicenceRequest['status']): string {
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

function licenceStatusChipClass(status: ImageLicence['status']): string {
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

function formatPrice(cents: number, currency: string): string {
  try {
    return formatMoneyMinor(cents, currency);
  } catch {
    return `${currency} ${(cents / 100).toFixed(2)}`;
  }
}

export const LicencesPage: React.FC = () => {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const confirm = useConfirm();
  const { hasPermission } = usePermissions();
  const canEditEvents = hasPermission('events.edit');
  const canEditSettings = hasPermission('settings.edit');

  const [activeTab, setActiveTab] = useState<ActiveTab>('requests');
  const [requestStatusFilter, setRequestStatusFilter] = useState<string>('all');
  const [expiryFilter, setExpiryFilter] = useState<ExpiryFilter>('all');

  // Modals state
  const [quoteTarget, setQuoteTarget] = useState<LicenceRequest | null>(null);
  const [issueTarget, setIssueTarget] = useState<LicenceRequest | null>(null);
  const [declineTarget, setDeclineTarget] = useState<LicenceRequest | null>(null);
  const [renewTarget, setRenewTarget] = useState<ImageLicence | null>(null);
  const [editingGroup, setEditingGroup] = useState<LicenceOptionGroup | 'new' | null>(null);

  // Queries
  const requestsQuery = useQuery({
    queryKey: ['admin-licence-requests', requestStatusFilter],
    queryFn: () =>
      licencesService.listRequests(
        requestStatusFilter !== 'all' ? { status: requestStatusFilter } : undefined,
      ),
    enabled: activeTab === 'requests',
  });

  const licencesQuery = useQuery({
    queryKey: ['admin-licences', expiryFilter],
    queryFn: () => {
      if (expiryFilter === 'expiring30') {
        return licencesService.listLicences({ expiringWithinDays: 30 });
      }
      if (expiryFilter === 'expired') {
        return licencesService.listLicences({ status: 'expired' });
      }
      return licencesService.listLicences();
    },
    enabled: activeTab === 'licences',
  });

  const optionsQuery = useQuery({
    queryKey: ['admin-licence-options'],
    queryFn: () => licencesService.listOptionGroups(false),
    enabled: activeTab === 'options',
  });

  // Mutations
  const quoteMutation = useMutation({
    mutationFn: ({ id, payload }: { id: number; payload: Parameters<typeof licencesService.createQuoteForRequest>[1] }) =>
      licencesService.createQuoteForRequest(id, payload),
    onSuccess: (res) => {
      toast.success(
        res.quoteCreated
          ? t('licences.admin.quoteCreatedLinked', 'Quote created and linked to CRM.')
          : t('licences.admin.quoteRecorded', 'Quote terms recorded on request.'),
      );
      setQuoteTarget(null);
      void queryClient.invalidateQueries({ queryKey: ['admin-licence-requests'] });
    },
    onError: () => {
      toast.error(t('licences.admin.quoteError', 'Failed to create quote for licence request.'));
    },
  });

  const issueMutation = useMutation({
    mutationFn: ({ id, payload }: { id: number; payload: Parameters<typeof licencesService.issueLicenceForRequest>[1] }) =>
      licencesService.issueLicenceForRequest(id, payload),
    onSuccess: (licence) => {
      toast.success(
        t('licences.admin.licenceIssued', 'Frozen licence {{number}} issued.', { number: licence.licenceNumber }),
      );
      setIssueTarget(null);
      void queryClient.invalidateQueries({ queryKey: ['admin-licence-requests'] });
      void queryClient.invalidateQueries({ queryKey: ['admin-licences'] });
    },
    onError: () => {
      toast.error(t('licences.admin.issueError', 'Failed to issue licence.'));
    },
  });

  const declineMutation = useMutation({
    mutationFn: ({ id, reason }: { id: number; reason?: string }) =>
      licencesService.declineRequest(id, reason),
    onSuccess: () => {
      toast.success(t('licences.admin.requestDeclined', 'Licence request declined.'));
      setDeclineTarget(null);
      void queryClient.invalidateQueries({ queryKey: ['admin-licence-requests'] });
    },
    onError: () => {
      toast.error(t('licences.admin.declineError', 'Failed to decline licence request.'));
    },
  });

  const renewMutation = useMutation({
    mutationFn: ({ id, payload }: { id: number; payload: Parameters<typeof licencesService.renewLicence>[1] }) =>
      licencesService.renewLicence(id, payload),
    onSuccess: (licence) => {
      toast.success(
        t('licences.admin.licenceRenewed', 'Renewal licence {{number}} created.', { number: licence.licenceNumber }),
      );
      setRenewTarget(null);
      void queryClient.invalidateQueries({ queryKey: ['admin-licences'] });
    },
    onError: () => {
      toast.error(t('licences.admin.renewError', 'Failed to create renewal licence.'));
    },
  });

  const saveGroupMutation = useMutation({
    mutationFn: async (input: { id?: number; data: Parameters<typeof licencesService.createOptionGroup>[0] }) => {
      if (input.id) {
        return licencesService.updateOptionGroup(input.id, input.data);
      }
      return licencesService.createOptionGroup(input.data);
    },
    onSuccess: () => {
      toast.success(t('licences.admin.optionSaved', 'Licence option group saved.'));
      setEditingGroup(null);
      void queryClient.invalidateQueries({ queryKey: ['admin-licence-options'] });
    },
    onError: () => {
      toast.error(t('licences.admin.optionSaveError', 'Failed to save licence option group.'));
    },
  });

  const toggleGroupMutation = useMutation({
    mutationFn: ({ id, isActive }: { id: number; isActive: boolean }) =>
      licencesService.updateOptionGroup(id, { isActive }),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['admin-licence-options'] });
    },
    onError: () => {
      toast.error(t('licences.admin.optionSaveError', 'Failed to update option group.'));
    },
  });

  const deleteGroupMutation = useMutation({
    mutationFn: (id: number) => licencesService.deleteOptionGroup(id),
    onSuccess: () => {
      toast.success(t('licences.admin.optionDeleted', 'Licence option group deleted.'));
      void queryClient.invalidateQueries({ queryKey: ['admin-licence-options'] });
    },
    onError: () => {
      toast.error(t('licences.admin.optionDeleteError', 'Failed to delete option group.'));
    },
  });

  const tabs: Array<{ id: ActiveTab; label: string; icon: React.ReactNode }> = useMemo(
    () => [
      { id: 'requests', label: t('licences.admin.tabs.requests', 'Requests'), icon: <FileText className="w-4 h-4" /> },
      { id: 'licences', label: t('licences.admin.tabs.licences', 'Licences & Expiry'), icon: <Clock className="w-4 h-4" /> },
      { id: 'options', label: t('licences.admin.tabs.options', 'Licence Options'), icon: <SlidersHorizontal className="w-4 h-4" /> },
    ],
    [t],
  );

  return (
    <div className="space-y-6">
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
        <div>
          <h1 className="text-2xl font-bold text-heading flex items-center gap-2">
            <FileCheck2 className="w-6 h-6 text-accent" />
            {t('licences.admin.title', 'Image Usage Licences')}
          </h1>
          <p className="text-sm text-muted mt-1">
            {t(
              'licences.admin.subtitle',
              'Manage licence requests, send CRM quotes, track expiring licences, and configure custom licence criteria.',
            )}
          </p>
        </div>
        {activeTab === 'options' && canEditSettings && (
          <Button
            variant="primary"
            leftIcon={<Plus className="w-4 h-4" />}
            onClick={() => setEditingGroup('new')}
          >
            {t('licences.admin.addOptionGroup', 'Add option group')}
          </Button>
        )}
      </div>

      {/* Tab bar */}
      <div className="border-b border-line flex items-center gap-2 overflow-x-auto" role="tablist">
        {tabs.map((tab) => {
          const active = activeTab === tab.id;
          return (
            <button
              key={tab.id}
              type="button"
              role="tab"
              aria-selected={active}
              onClick={() => setActiveTab(tab.id)}
              className={`inline-flex items-center gap-2 px-4 py-2.5 text-sm font-medium border-b-2 transition-colors whitespace-nowrap ${
                active
                  ? 'border-accent text-accent'
                  : 'border-transparent text-muted hover:text-heading'
              }`}
            >
              {tab.icon}
              {tab.label}
            </button>
          );
        })}
      </div>

      {/* Tab 1: Requests */}
      {activeTab === 'requests' && (
        <div className="space-y-4">
          <div className="flex flex-wrap items-center gap-2">
            {(['all', 'pending', 'quoted', 'accepted', 'declined'] as const).map((st) => (
              <button
                key={st}
                type="button"
                aria-pressed={requestStatusFilter === st}
                onClick={() => setRequestStatusFilter(st)}
                className={`px-3 py-1.5 rounded-full text-xs font-medium border transition-colors ${
                  requestStatusFilter === st
                    ? 'bg-accent-strong text-accent-fg border-accent'
                    : 'bg-panel text-body border-line hover:bg-hover'
                }`}
              >
                {t(`licences.status.${st}`, st.charAt(0).toUpperCase() + st.slice(1))}
              </button>
            ))}
          </div>

          {requestsQuery.isLoading ? (
            <Loading />
          ) : requestsQuery.isError ? (
            <Card padding="lg">
              <ErrorState
                size="inline"
                title={t('licences.admin.loadRequestsError', 'Could not load licence requests.')}
                onRetry={() => void requestsQuery.refetch()}
              />
            </Card>
          ) : !requestsQuery.data || requestsQuery.data.length === 0 ? (
            <Card padding="lg">
              <EmptyState
                size="inline"
                title={t('licences.admin.noRequests', 'No licence requests found.')}
                description={t(
                  'licences.admin.noRequestsHelp',
                  'Enable "Allow image usage licence requests" on any gallery to let visitors request usage licences.',
                )}
              />
            </Card>
          ) : (
            <div className="space-y-3">
              {requestsQuery.data.map((req) => (
                <Card key={req.id} padding="md">
                  <div className="flex flex-col lg:flex-row lg:items-start lg:justify-between gap-4">
                    <div className="space-y-2 min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="font-semibold text-heading">
                          #{req.id} · {req.requesterName || req.requesterEmail || t('licences.admin.guestRequester', 'Guest')}
                        </span>
                        {req.requesterCompany && (
                          <span className="text-sm text-muted">({req.requesterCompany})</span>
                        )}
                        <span className={`text-xs px-2 py-0.5 rounded-full font-medium ${requestStatusChipClass(req.status)}`}>
                          {t(`licences.status.${req.status}`, req.status)}
                        </span>
                        {req.quoteId && (
                          <span className="text-xs px-2 py-0.5 rounded-full status-chip hue-neutral">
                            {t('licences.admin.quoteBadge', 'Quote #{{id}}', { id: req.quoteId })}
                          </span>
                        )}
                      </div>

                      <div className="text-xs text-muted flex flex-wrap gap-x-4 gap-y-1">
                        {req.requesterEmail && <span>{req.requesterEmail}</span>}
                        {req.galleryName && (
                          <span>
                            {t('licences.admin.galleryLabel', 'Gallery')}: {req.galleryName}
                          </span>
                        )}
                        <span>
                          {t('licences.admin.photoCount', '{{count}} photo(s)', { count: req.photoIds.length })}
                        </span>
                        {req.createdAt && <span>{formatShortDate(req.createdAt)}</span>}
                      </div>

                      {req.summaryText && (
                        <pre className="text-xs text-body bg-subtle border border-line rounded-md p-2.5 whitespace-pre-wrap font-sans">
                          {req.summaryText}
                        </pre>
                      )}

                      {req.customerNote && (
                        <p className="text-sm text-body">
                          <span className="font-medium text-heading">
                            {t('licences.admin.customerNote', 'Customer note')}:
                          </span>{' '}
                          {req.customerNote}
                        </p>
                      )}

                      {req.declinedReason && (
                        <p className="text-xs text-muted">
                          <span className="font-medium">{t('licences.admin.declinedReason', 'Declined reason')}:</span>{' '}
                          {req.declinedReason}
                        </p>
                      )}
                    </div>

                    {canEditEvents && req.status !== 'accepted' && req.status !== 'declined' && req.status !== 'cancelled' && (
                      <div className="flex flex-wrap items-center gap-2 shrink-0">
                        <Button
                          variant="primary"
                          size="sm"
                          leftIcon={<FileText className="w-3.5 h-3.5" />}
                          onClick={() => setQuoteTarget(req)}
                        >
                          {t('licences.admin.createQuote', 'Create quote')}
                        </Button>
                        <Button
                          variant="outline"
                          size="sm"
                          leftIcon={<CheckCircle2 className="w-3.5 h-3.5" />}
                          onClick={() => setIssueTarget(req)}
                        >
                          {t('licences.admin.issueLicence', 'Issue licence')}
                        </Button>
                        <Button
                          variant="outline"
                          size="sm"
                          leftIcon={<XCircle className="w-3.5 h-3.5" />}
                          onClick={() => setDeclineTarget(req)}
                        >
                          {t('licences.admin.decline', 'Decline')}
                        </Button>
                      </div>
                    )}
                  </div>
                </Card>
              ))}
            </div>
          )}
        </div>
      )}

      {/* Tab 2: Licences & Expiry */}
      {activeTab === 'licences' && (
        <div className="space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex flex-wrap items-center gap-2">
              {(
                [
                  { id: 'all', label: t('licences.admin.expiryFilter.all', 'All') },
                  { id: 'expiring30', label: t('licences.admin.expiryFilter.expiring30', 'Expiring in 30 days') },
                  { id: 'expired', label: t('licences.admin.expiryFilter.expired', 'Expired') },
                ] as const
              ).map((pill) => (
                <button
                  key={pill.id}
                  type="button"
                  aria-pressed={expiryFilter === pill.id}
                  onClick={() => setExpiryFilter(pill.id)}
                  className={`px-3 py-1.5 rounded-full text-xs font-medium border transition-colors ${
                    expiryFilter === pill.id
                      ? 'bg-accent-strong text-accent-fg border-accent'
                      : 'bg-panel text-body border-line hover:bg-hover'
                  }`}
                >
                  {pill.label}
                </button>
              ))}
            </div>
            <p className="text-xs text-muted">
              {t(
                'licences.admin.expiryNote',
                'Expiry never blocks gallery files automatically — use this overview to follow up and offer renewals.',
              )}
            </p>
          </div>

          {licencesQuery.isLoading ? (
            <Loading />
          ) : licencesQuery.isError ? (
            <Card padding="lg">
              <ErrorState
                size="inline"
                title={t('licences.admin.loadLicencesError', 'Could not load issued licences.')}
                onRetry={() => void licencesQuery.refetch()}
              />
            </Card>
          ) : !licencesQuery.data || licencesQuery.data.length === 0 ? (
            <Card padding="lg">
              <EmptyState
                size="inline"
                title={t('licences.admin.noLicences', 'No issued licences in this view.')}
              />
            </Card>
          ) : (
            <div className="space-y-3">
              {licencesQuery.data.map((lic) => (
                <Card key={lic.id} padding="md">
                  <div className="flex flex-col lg:flex-row lg:items-start lg:justify-between gap-4">
                    <div className="space-y-2 min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="font-mono text-sm font-semibold text-heading">
                          {lic.licenceNumber}
                        </span>
                        <span className={`text-xs px-2 py-0.5 rounded-full font-medium ${licenceStatusChipClass(lic.status)}`}>
                          {t(`licences.licenceStatus.${lic.status}`, lic.status)}
                        </span>
                        {lic.renewedFromId && (
                          <span className="text-xs px-2 py-0.5 rounded-full status-chip hue-info">
                            {t('licences.admin.renewalOf', 'Renewal of #{{id}}', { id: lic.renewedFromId })}
                          </span>
                        )}
                      </div>

                      <div className="text-sm text-body">
                        <span className="font-medium text-heading">
                          {lic.licenseeName || lic.licenseeEmail || '—'}
                        </span>
                        {lic.licenseeCompany ? ` · ${lic.licenseeCompany}` : ''}
                        {lic.galleryName ? ` · ${lic.galleryName}` : ''}
                      </div>

                      <div className="text-xs text-muted flex flex-wrap gap-x-4 gap-y-1">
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
                        <span>
                          {t('licences.admin.photoCount', '{{count}} photo(s)', { count: lic.photos.length })}
                        </span>
                      </div>

                      {lic.scope.length > 0 && (
                        <div className="flex flex-wrap gap-1.5 pt-1">
                          {lic.scope.map((s, idx) => (
                            <span
                              key={`${s.groupSlug}-${idx}`}
                              className="text-xs px-2 py-0.5 rounded bg-subtle border border-line text-body"
                            >
                              <strong className="font-medium text-heading">{s.groupLabel}:</strong>{' '}
                              {s.labels.join(', ')}
                            </span>
                          ))}
                        </div>
                      )}
                    </div>

                    <div className="flex flex-wrap items-center gap-2 shrink-0">
                      <a
                        href={licencesService.getAdminPdfUrl(lic.id)}
                        download
                        className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md text-xs font-medium border border-line bg-panel text-body hover:bg-hover transition-colors"
                      >
                        <Download className="w-3.5 h-3.5" />
                        {t('licences.admin.downloadPdf', 'Download PDF')}
                      </a>
                      {canEditEvents && (
                        <Button
                          variant="primary"
                          size="sm"
                          leftIcon={<RefreshCw className="w-3.5 h-3.5" />}
                          onClick={() => setRenewTarget(lic)}
                        >
                          {t('licences.admin.offerRenewal', 'Offer renewal')}
                        </Button>
                      )}
                    </div>
                  </div>
                </Card>
              ))}
            </div>
          )}
        </div>
      )}

      {/* Tab 3: Licence Options */}
      {activeTab === 'options' && (
        <div className="space-y-4">
          <div className="rounded-lg status-chip hue-warning p-4 flex items-start gap-3">
            <AlertTriangle className="w-5 h-5 shrink-0 mt-0.5" />
            <div className="text-sm space-y-1">
              <p className="font-semibold">
                {t('licences.admin.legalNoticeTitle', 'Example criteria & legal disclaimer')}
              </p>
              <p>
                {optionsQuery.data?.legalDisclaimer ||
                  t(
                    'licences.admin.legalNoticeBody',
                    'Default groups are example wording only — review with a lawyer. Licences cover copyright usage rights only, not model or property releases. Editing groups never alters already-issued licences.',
                  )}
              </p>
            </div>
          </div>

          {optionsQuery.isLoading ? (
            <Loading />
          ) : optionsQuery.isError ? (
            <Card padding="lg">
              <ErrorState
                size="inline"
                title={t('licences.admin.loadOptionsError', 'Could not load licence option groups.')}
                onRetry={() => void optionsQuery.refetch()}
              />
            </Card>
          ) : !optionsQuery.data?.groups?.length ? (
            <Card padding="lg">
              <EmptyState
                size="inline"
                title={t('licences.admin.noOptionGroups', 'No licence option groups configured.')}
              />
            </Card>
          ) : (
            <div className="space-y-3">
              {optionsQuery.data.groups.map((group) => {
                const isToggling = toggleGroupMutation.isPending && toggleGroupMutation.variables?.id === group.id;
                const isDeleting = deleteGroupMutation.isPending && deleteGroupMutation.variables === group.id;
                return (
                  <Card key={group.id} padding="md">
                    <div className="flex flex-col sm:flex-row sm:items-start sm:justify-between gap-3">
                      <div className="space-y-1.5 min-w-0 flex-1">
                        <div className="flex flex-wrap items-center gap-2">
                          <h3 className="font-semibold text-heading">{group.label}</h3>
                          <span className="text-xs px-2 py-0.5 rounded-full status-chip hue-neutral">
                            {group.selectionMode === 'multiple'
                              ? t('licences.admin.multiSelect', 'Multiple choice')
                              : t('licences.admin.singleSelect', 'Single choice')}
                          </span>
                          {group.isRequired && (
                            <span className="text-xs px-2 py-0.5 rounded-full status-chip hue-info">
                              {t('common.required', 'Required')}
                            </span>
                          )}
                          <span
                            className={`text-xs px-2 py-0.5 rounded-full ${
                              group.isActive ? 'status-chip hue-success' : 'status-chip hue-neutral'
                            }`}
                          >
                            {group.isActive ? t('common.active', 'Active') : t('common.inactive', 'Inactive')}
                          </span>
                        </div>
                        {group.description && <p className="text-xs text-muted">{group.description}</p>}
                        <div className="flex flex-wrap gap-1.5 pt-1">
                          {group.options.map((opt) => (
                            <span
                              key={opt.key}
                              className="text-xs px-2 py-0.5 rounded bg-subtle border border-line text-body"
                            >
                              {opt.label}
                              {opt.durationDays ? ` (${opt.durationDays}d)` : ''}
                            </span>
                          ))}
                        </div>
                      </div>

                      {canEditSettings && (
                        <div className="flex items-center gap-2 shrink-0">
                          <Button
                            variant="outline"
                            size="sm"
                            isLoading={isToggling}
                            disabled={isDeleting}
                            onClick={() => toggleGroupMutation.mutate({ id: group.id, isActive: !group.isActive })}
                          >
                            {group.isActive
                              ? t('licences.admin.disable', 'Disable')
                              : t('licences.admin.enable', 'Enable')}
                          </Button>
                          <Button
                            variant="outline"
                            size="sm"
                            leftIcon={<Pencil className="w-3.5 h-3.5" />}
                            disabled={isToggling || isDeleting}
                            onClick={() => setEditingGroup(group)}
                          >
                            {t('common.edit', 'Edit')}
                          </Button>
                          <Button
                            variant="outline"
                            size="sm"
                            leftIcon={<Trash2 className="w-3.5 h-3.5" />}
                            isLoading={isDeleting}
                            disabled={isToggling}
                            onClick={async () => {
                              const ok = await confirm({
                                title: t('licences.admin.deleteGroupTitle', 'Delete option group'),
                                message: t(
                                  'licences.admin.confirmDeleteGroup',
                                  'Delete this option group? Issued licences will not be affected.',
                                ),
                                confirmLabel: t('common.delete', 'Delete'),
                                variant: 'danger',
                              });
                              if (ok) {
                                deleteGroupMutation.mutate(group.id);
                              }
                            }}
                          >
                            {t('common.delete', 'Delete')}
                          </Button>
                        </div>
                      )}
                    </div>
                  </Card>
                );
              })}
            </div>
          )}
        </div>
      )}

      {/* Create Quote Modal */}
      {quoteTarget && (
        <QuoteOrIssueModal
          mode="quote"
          request={quoteTarget}
          isSubmitting={quoteMutation.isPending}
          onClose={() => setQuoteTarget(null)}
          onSubmit={(payload) => quoteMutation.mutate({ id: quoteTarget.id, payload })}
        />
      )}

      {/* Issue Licence Modal */}
      {issueTarget && (
        <QuoteOrIssueModal
          mode="issue"
          request={issueTarget}
          isSubmitting={issueMutation.isPending}
          onClose={() => setIssueTarget(null)}
          onSubmit={(payload) => issueMutation.mutate({ id: issueTarget.id, payload })}
        />
      )}

      {/* Decline Modal */}
      {declineTarget && (
        <DeclineRequestModal
          request={declineTarget}
          isSubmitting={declineMutation.isPending}
          onClose={() => setDeclineTarget(null)}
          onSubmit={(reason) => declineMutation.mutate({ id: declineTarget.id, reason })}
        />
      )}

      {/* Renew Licence Modal */}
      {renewTarget && (
        <RenewLicenceModal
          licence={renewTarget}
          isSubmitting={renewMutation.isPending}
          onClose={() => setRenewTarget(null)}
          onSubmit={(payload) => renewMutation.mutate({ id: renewTarget.id, payload })}
        />
      )}

      {/* Option Group Editor Modal */}
      {editingGroup && (
        <OptionGroupModal
          initial={editingGroup === 'new' ? null : editingGroup}
          isSubmitting={saveGroupMutation.isPending}
          onClose={() => setEditingGroup(null)}
          onSubmit={(data) =>
            saveGroupMutation.mutate({
              id: editingGroup === 'new' ? undefined : editingGroup.id,
              data,
            })
          }
        />
      )}
    </div>
  );
};

// ---------------------------------------------------------------------------
// Sub-modals
// ---------------------------------------------------------------------------

const QuoteOrIssueModal: React.FC<{
  mode: 'quote' | 'issue';
  request: LicenceRequest;
  isSubmitting: boolean;
  onClose: () => void;
  onSubmit: (payload: {
    priceCents: number;
    currency: string;
    startsAt?: string | null;
    expiresAt?: string | null;
    licenceText?: string | null;
    adminNotes?: string | null;
  }) => void;
}> = ({ mode, request, isSubmitting, onClose, onSubmit }) => {
  const { t } = useTranslation();
  const [priceMajor, setPriceMajor] = useState('0.00');
  const [currency, setCurrency] = useState('EUR');
  const [startsAt, setStartsAt] = useState(() => new Date().toISOString().slice(0, 10));
  const [expiresAt, setExpiresAt] = useState('');
  const [licenceText, setLicenceText] = useState(request.summaryText || '');
  const [adminNotes, setAdminNotes] = useState('');

  useEscapeClose(!isSubmitting, onClose);

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const parsed = Math.max(0, Math.round((Number.parseFloat(priceMajor) || 0) * 100));
    onSubmit({
      priceCents: parsed,
      currency: currency.trim().toUpperCase() || 'EUR',
      startsAt: startsAt ? new Date(`${startsAt}T00:00:00.000Z`).toISOString() : null,
      expiresAt: expiresAt ? new Date(`${expiresAt}T23:59:59.000Z`).toISOString() : null,
      licenceText: licenceText.trim() || null,
      adminNotes: adminNotes.trim() || null,
    });
  };

  return (
    <div
      className="fixed inset-0 z-50 bg-black/50 flex items-center justify-center p-4"
      role="dialog"
      aria-modal="true"
      aria-labelledby="quote-or-issue-modal-title"
      onClick={(e) => {
        if (e.target === e.currentTarget && !isSubmitting) onClose();
      }}
    >
      <div className="bg-panel border border-line rounded-xl shadow-xl w-full max-w-lg max-h-[90vh] overflow-y-auto">
        <div className="flex items-center justify-between px-5 py-4 border-b border-line">
          <h2 id="quote-or-issue-modal-title" className="text-lg font-semibold text-heading">
            {mode === 'quote'
              ? t('licences.admin.createQuoteTitle', 'Create quote for request #{{id}}', { id: request.id })
              : t('licences.admin.issueLicenceTitle', 'Issue frozen licence for request #{{id}}', { id: request.id })}
          </h2>
          <button type="button" onClick={onClose} disabled={isSubmitting} className="text-muted hover:text-heading" aria-label={t('common.close', 'Close')}>
            <X className="w-5 h-5" />
          </button>
        </div>

        <form onSubmit={handleSubmit} className="p-5 space-y-4">
          <div className="grid grid-cols-2 gap-3">
            <div>
              <label htmlFor="licence-quote-fee" className="block text-xs font-medium text-heading mb-1">
                {t('licences.admin.priceLabel', 'Licence fee')}
              </label>
              <Input
                id="licence-quote-fee"
                type="number"
                step="0.01"
                min="0"
                value={priceMajor}
                onChange={(e) => setPriceMajor(e.target.value)}
                required
              />
            </div>
            <div>
              <label htmlFor="licence-quote-currency" className="block text-xs font-medium text-heading mb-1">
                {t('licences.admin.currencyLabel', 'Currency')}
              </label>
              <Input
                id="licence-quote-currency"
                type="text"
                maxLength={10}
                value={currency}
                onChange={(e) => setCurrency(e.target.value)}
                required
              />
            </div>
          </div>

          <div className="grid grid-cols-2 gap-3">
            <div>
              <label htmlFor="licence-quote-starts" className="block text-xs font-medium text-heading mb-1">
                {t('licences.admin.startsAt', 'Starts on')}
              </label>
              <Input id="licence-quote-starts" type="date" value={startsAt} onChange={(e) => setStartsAt(e.target.value)} />
            </div>
            <div>
              <label htmlFor="licence-quote-expires" className="block text-xs font-medium text-heading mb-1">
                {t('licences.admin.expiresAt', 'Expires on (blank = perpetual)')}
              </label>
              <Input
                id="licence-quote-expires"
                type="date"
                min={startsAt || undefined}
                value={expiresAt}
                onChange={(e) => setExpiresAt(e.target.value)}
              />
            </div>
          </div>

          <div>
            <label htmlFor="licence-quote-text" className="block text-xs font-medium text-heading mb-1">
              {t('licences.admin.licenceText', 'Licence wording / terms')}
            </label>
            <textarea
              id="licence-quote-text"
              rows={4}
              value={licenceText}
              onChange={(e) => setLicenceText(e.target.value)}
              className="w-full rounded-md border border-line-strong bg-panel px-3 py-2 text-sm text-body"
            />
          </div>

          {mode === 'quote' && (
            <div>
              <label htmlFor="licence-quote-notes" className="block text-xs font-medium text-heading mb-1">
                {t('licences.admin.adminNotes', 'Internal notes')}
              </label>
              <textarea
                id="licence-quote-notes"
                rows={2}
                value={adminNotes}
                onChange={(e) => setAdminNotes(e.target.value)}
                className="w-full rounded-md border border-line-strong bg-panel px-3 py-2 text-sm text-body"
              />
            </div>
          )}

          <div className="flex justify-end gap-2 pt-2">
            <Button type="button" variant="outline" onClick={onClose} disabled={isSubmitting}>
              {t('common.cancel', 'Cancel')}
            </Button>
            <Button type="submit" variant="primary" isLoading={isSubmitting}>
              {mode === 'quote'
                ? t('licences.admin.saveQuote', 'Save quote')
                : t('licences.admin.issueNow', 'Issue frozen licence')}
            </Button>
          </div>
        </form>
      </div>
    </div>
  );
};

const DeclineRequestModal: React.FC<{
  request: LicenceRequest;
  isSubmitting: boolean;
  onClose: () => void;
  onSubmit: (reason?: string) => void;
}> = ({ request, isSubmitting, onClose, onSubmit }) => {
  const { t } = useTranslation();
  const [reason, setReason] = useState('');

  useEscapeClose(!isSubmitting, onClose);

  return (
    <div
      className="fixed inset-0 z-50 bg-black/50 flex items-center justify-center p-4"
      role="dialog"
      aria-modal="true"
      aria-labelledby="decline-request-modal-title"
      onClick={(e) => {
        if (e.target === e.currentTarget && !isSubmitting) onClose();
      }}
    >
      <div className="bg-panel border border-line rounded-xl shadow-xl w-full max-w-md">
        <div className="flex items-center justify-between px-5 py-4 border-b border-line">
          <h2 id="decline-request-modal-title" className="text-lg font-semibold text-heading">
            {t('licences.admin.declineTitle', 'Decline request #{{id}}', { id: request.id })}
          </h2>
          <button type="button" onClick={onClose} disabled={isSubmitting} className="text-muted hover:text-heading" aria-label={t('common.close', 'Close')}>
            <X className="w-5 h-5" />
          </button>
        </div>
        <form
          onSubmit={(e) => {
            e.preventDefault();
            onSubmit(reason.trim() || undefined);
          }}
          className="p-5 space-y-4"
        >
          <div>
            <label htmlFor="licence-decline-reason" className="block text-xs font-medium text-heading mb-1">
              {t('licences.admin.declineReasonLabel', 'Reason (optional)')}
            </label>
            <textarea
              id="licence-decline-reason"
              rows={3}
              value={reason}
              onChange={(e) => setReason(e.target.value)}
              className="w-full rounded-md border border-line-strong bg-panel px-3 py-2 text-sm text-body"
            />
          </div>
          <div className="flex justify-end gap-2">
            <Button type="button" variant="outline" onClick={onClose} disabled={isSubmitting}>
              {t('common.cancel', 'Cancel')}
            </Button>
            <Button type="submit" variant="primary" isLoading={isSubmitting}>
              {t('licences.admin.confirmDecline', 'Decline request')}
            </Button>
          </div>
        </form>
      </div>
    </div>
  );
};

const RenewLicenceModal: React.FC<{
  licence: ImageLicence;
  isSubmitting: boolean;
  onClose: () => void;
  onSubmit: (payload: {
    priceCents: number;
    currency: string;
    startsAt?: string | null;
    expiresAt?: string | null;
    licenceText?: string | null;
  }) => void;
}> = ({ licence, isSubmitting, onClose, onSubmit }) => {
  const { t } = useTranslation();
  const [priceMajor, setPriceMajor] = useState((licence.priceCents / 100).toFixed(2));
  const [currency, setCurrency] = useState(licence.currency || 'EUR');
  const [startsAt, setStartsAt] = useState(() => {
    const base = licence.expiresAt && new Date(licence.expiresAt) > new Date() ? new Date(licence.expiresAt) : new Date();
    return base.toISOString().slice(0, 10);
  });
  const [expiresAt, setExpiresAt] = useState(() => {
    const base = licence.expiresAt && new Date(licence.expiresAt) > new Date() ? new Date(licence.expiresAt) : new Date();
    const next = new Date(base.getTime() + 365 * 24 * 60 * 60 * 1000);
    return next.toISOString().slice(0, 10);
  });
  const [licenceText, setLicenceText] = useState(licence.licenceText || '');

  useEscapeClose(!isSubmitting, onClose);

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const parsed = Math.max(0, Math.round((Number.parseFloat(priceMajor) || 0) * 100));
    onSubmit({
      priceCents: parsed,
      currency: currency.trim().toUpperCase() || 'EUR',
      startsAt: startsAt ? new Date(`${startsAt}T00:00:00.000Z`).toISOString() : null,
      expiresAt: expiresAt ? new Date(`${expiresAt}T23:59:59.000Z`).toISOString() : null,
      licenceText: licenceText.trim() || null,
    });
  };

  return (
    <div
      className="fixed inset-0 z-50 bg-black/50 flex items-center justify-center p-4"
      role="dialog"
      aria-modal="true"
      aria-labelledby="renew-licence-modal-title"
      onClick={(e) => {
        if (e.target === e.currentTarget && !isSubmitting) onClose();
      }}
    >
      <div className="bg-panel border border-line rounded-xl shadow-xl w-full max-w-lg max-h-[90vh] overflow-y-auto">
        <div className="flex items-center justify-between px-5 py-4 border-b border-line">
          <h2 id="renew-licence-modal-title" className="text-lg font-semibold text-heading">
            {t('licences.admin.renewTitle', 'Renew licence {{number}}', { number: licence.licenceNumber })}
          </h2>
          <button type="button" onClick={onClose} disabled={isSubmitting} className="text-muted hover:text-heading" aria-label={t('common.close', 'Close')}>
            <X className="w-5 h-5" />
          </button>
        </div>

        <form onSubmit={handleSubmit} className="p-5 space-y-4">
          <p className="text-xs text-muted">
            {t(
              'licences.admin.renewImmutableNote',
              'Renewing creates a brand-new frozen licence record linked to the original so historical records stay immutable.',
            )}
          </p>

          <div className="grid grid-cols-2 gap-3">
            <div>
              <label htmlFor="licence-renew-fee" className="block text-xs font-medium text-heading mb-1">
                {t('licences.admin.priceLabel', 'Licence fee')}
              </label>
              <Input id="licence-renew-fee" type="number" step="0.01" min="0" value={priceMajor} onChange={(e) => setPriceMajor(e.target.value)} required />
            </div>
            <div>
              <label htmlFor="licence-renew-currency" className="block text-xs font-medium text-heading mb-1">
                {t('licences.admin.currencyLabel', 'Currency')}
              </label>
              <Input id="licence-renew-currency" type="text" maxLength={10} value={currency} onChange={(e) => setCurrency(e.target.value)} required />
            </div>
          </div>

          <div className="grid grid-cols-2 gap-3">
            <div>
              <label htmlFor="licence-renew-starts" className="block text-xs font-medium text-heading mb-1">
                {t('licences.admin.startsAt', 'Starts on')}
              </label>
              <Input id="licence-renew-starts" type="date" value={startsAt} onChange={(e) => setStartsAt(e.target.value)} />
            </div>
            <div>
              <label htmlFor="licence-renew-expires" className="block text-xs font-medium text-heading mb-1">
                {t('licences.admin.expiresAt', 'Expires on (blank = perpetual)')}
              </label>
              <Input
                id="licence-renew-expires"
                type="date"
                min={startsAt || undefined}
                value={expiresAt}
                onChange={(e) => setExpiresAt(e.target.value)}
              />
            </div>
          </div>

          <div>
            <label htmlFor="licence-renew-text" className="block text-xs font-medium text-heading mb-1">
              {t('licences.admin.licenceText', 'Licence wording / terms')}
            </label>
            <textarea
              id="licence-renew-text"
              rows={4}
              value={licenceText}
              onChange={(e) => setLicenceText(e.target.value)}
              className="w-full rounded-md border border-line-strong bg-panel px-3 py-2 text-sm text-body"
            />
          </div>

          <div className="flex justify-end gap-2 pt-2">
            <Button type="button" variant="outline" onClick={onClose} disabled={isSubmitting}>
              {t('common.cancel', 'Cancel')}
            </Button>
            <Button type="submit" variant="primary" isLoading={isSubmitting}>
              {t('licences.admin.createRenewal', 'Create renewal licence')}
            </Button>
          </div>
        </form>
      </div>
    </div>
  );
};

const OptionGroupModal: React.FC<{
  initial: LicenceOptionGroup | null;
  isSubmitting: boolean;
  onClose: () => void;
  onSubmit: (data: Parameters<typeof licencesService.createOptionGroup>[0]) => void;
}> = ({ initial, isSubmitting, onClose, onSubmit }) => {
  const { t } = useTranslation();
  const [label, setLabel] = useState(initial?.label || '');
  const [description, setDescription] = useState(initial?.description || '');
  const [selectionMode, setSelectionMode] = useState<'single' | 'multiple'>(initial?.selectionMode || 'single');
  const [isRequired, setIsRequired] = useState(initial?.isRequired ?? false);
  const [sortOrder, setSortOrder] = useState(String(initial?.sortOrder ?? 10));
  const [choicesText, setChoicesText] = useState(
    initial?.options?.map((o) => (o.durationDays ? `${o.label} | ${o.durationDays}` : o.label)).join('\n') || '',
  );

  useEscapeClose(!isSubmitting, onClose);

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const options: LicenceOptionChoice[] = choicesText
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean)
      .map((line) => {
        const [rawLabel, rawDays] = line.split('|').map((s) => s.trim());
        const days = rawDays ? Number(rawDays) : undefined;
        return {
          key: rawLabel.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, ''),
          label: rawLabel,
          ...(days && Number.isFinite(days) && days > 0 ? { durationDays: Math.round(days) } : {}),
        };
      })
      .filter((o) => o.label && o.key);

    if (options.length === 0) {
      toast.error(t('licences.admin.atLeastOneChoice', 'Please enter at least one choice (one per line).'));
      return;
    }

    onSubmit({
      label: label.trim(),
      description: description.trim() || null,
      selectionMode,
      isRequired,
      sortOrder: Number(sortOrder) || 0,
      isActive: initial?.isActive ?? true,
      options,
    });
  };

  return (
    <div
      className="fixed inset-0 z-50 bg-black/50 flex items-center justify-center p-4"
      role="dialog"
      aria-modal="true"
      aria-labelledby="option-group-modal-title"
      onClick={(e) => {
        if (e.target === e.currentTarget && !isSubmitting) onClose();
      }}
    >
      <div className="bg-panel border border-line rounded-xl shadow-xl w-full max-w-lg max-h-[90vh] overflow-y-auto">
        <div className="flex items-center justify-between px-5 py-4 border-b border-line">
          <h2 id="option-group-modal-title" className="text-lg font-semibold text-heading">
            {initial
              ? t('licences.admin.editOptionGroup', 'Edit option group')
              : t('licences.admin.addOptionGroup', 'Add option group')}
          </h2>
          <button type="button" onClick={onClose} disabled={isSubmitting} className="text-muted hover:text-heading" aria-label={t('common.close', 'Close')}>
            <X className="w-5 h-5" />
          </button>
        </div>

        <form onSubmit={handleSubmit} className="p-5 space-y-4">
          <div>
            <label htmlFor="licence-group-label" className="block text-xs font-medium text-heading mb-1">
              {t('licences.admin.groupLabel', 'Group label')}
            </label>
            <Input id="licence-group-label" value={label} onChange={(e) => setLabel(e.target.value)} required />
          </div>

          <div>
            <label htmlFor="licence-group-description" className="block text-xs font-medium text-heading mb-1">
              {t('licences.admin.groupDescription', 'Description (optional)')}
            </label>
            <textarea
              id="licence-group-description"
              rows={2}
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              className="w-full rounded-md border border-line-strong bg-panel px-3 py-2 text-sm text-body"
            />
          </div>

          <div className="grid grid-cols-2 gap-3">
            <div>
              <label htmlFor="licence-group-mode" className="block text-xs font-medium text-heading mb-1">
                {t('licences.admin.selectionMode', 'Selection mode')}
              </label>
              <select
                id="licence-group-mode"
                value={selectionMode}
                onChange={(e) => setSelectionMode(e.target.value as 'single' | 'multiple')}
                className="w-full rounded-md border border-line-strong bg-panel px-3 py-2 text-sm text-body"
              >
                <option value="single">{t('licences.admin.singleSelect', 'Single choice')}</option>
                <option value="multiple">{t('licences.admin.multiSelect', 'Multiple choice')}</option>
              </select>
            </div>
            <div>
              <label htmlFor="licence-group-sort" className="block text-xs font-medium text-heading mb-1">
                {t('licences.admin.sortOrder', 'Sort order')}
              </label>
              <Input id="licence-group-sort" type="number" value={sortOrder} onChange={(e) => setSortOrder(e.target.value)} />
            </div>
          </div>

          <label className="flex items-center gap-2 text-sm text-body">
            <input
              type="checkbox"
              checked={isRequired}
              onChange={(e) => setIsRequired(e.target.checked)}
              className="h-4 w-4 rounded border-line-strong text-accent focus:ring-accent"
            />
            {t('licences.admin.requireSelection', 'Require requester to choose an option')}
          </label>

          <div>
            <label htmlFor="licence-group-choices" className="block text-xs font-medium text-heading mb-1">
              {t('licences.admin.choicesLabel', 'Choices (one per line; optional "Label | days" for duration)')}
            </label>
            <textarea
              id="licence-group-choices"
              rows={5}
              value={choicesText}
              onChange={(e) => setChoicesText(e.target.value)}
              placeholder={'1 Year | 365\n2 Years | 730\nPerpetual'}
              className="w-full rounded-md border border-line-strong bg-panel px-3 py-2 text-sm text-body font-mono"
              required
            />
          </div>

          <div className="flex justify-end gap-2 pt-2">
            <Button type="button" variant="outline" onClick={onClose} disabled={isSubmitting}>
              {t('common.cancel', 'Cancel')}
            </Button>
            <Button type="submit" variant="primary" isLoading={isSubmitting}>
              {t('common.save', 'Save')}
            </Button>
          </div>
        </form>
      </div>
    </div>
  );
};
