import React, { useEffect, useId, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  AlertCircle,
  CheckCircle,
  Download,
  Eye,
  FileArchive,
  Loader2,
  ShieldCheck,
  Trash2,
} from 'lucide-react';
import { toast } from 'react-toastify';
import { Badge, Button, Card, ErrorState, Loading, Modal, Notice, useConfirm } from '../common';
import { usePermissions } from '../../contexts/PermissionsContext';
import { useMutationWithToast } from '../../hooks';
import { useLocalizedDate } from '../../hooks/useLocalizedDate';
import {
  systemHealthService,
  type SupportBundle,
  type SupportBundleComponent,
} from '../../services/systemHealth.service';

const DEFAULT_TIME_WINDOWS = [1, 6, 24, 72, 168];
const DEFAULT_COMPONENTS: SupportBundleComponent[] = ['runtime', 'config', 'health', 'migrations', 'logs'];

function formatBytes(bytes: number | null | undefined): string {
  if (bytes === null || bytes === undefined || !Number.isFinite(bytes)) return '—';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function formatTimeWindowLabel(hours: number, t: ReturnType<typeof useTranslation>['t']): string {
  if (hours === 168) return t('systemHealth.supportBundle.window.7d', '7d');
  if (hours === 72) return t('systemHealth.supportBundle.window.72h', '3d (72h)');
  return t(`systemHealth.supportBundle.window.${hours}h`, `${hours}h`);
}

interface InspectModalProps {
  bundleId: string | null;
  onClose: () => void;
  onDownloaded: () => void;
}

const SupportBundleInspectModal: React.FC<InspectModalProps> = ({ bundleId, onClose, onDownloaded }) => {
  const { t } = useTranslation();
  const { formatDateTime: fmtDateTime } = useLocalizedDate();
  const confirmCheckboxId = useId();
  const tabIdPrefix = useId();
  const [selectedFile, setSelectedFile] = useState<string>('manifest.json');
  const [confirmedSafe, setConfirmedSafe] = useState(false);
  const [downloading, setDownloading] = useState(false);

  const previewQuery = useQuery({
    queryKey: ['support-bundle-preview', bundleId],
    queryFn: () => systemHealthService.previewSupportBundle(bundleId as string),
    enabled: Boolean(bundleId),
    staleTime: 30_000,
  });

  const { data: preview, isLoading, isError, error } = previewQuery;

  useEffect(() => {
    setConfirmedSafe(false);
    setSelectedFile('manifest.json');
    setDownloading(false);
  }, [bundleId]);

  useEffect(() => {
    if (preview?.files?.length && !preview.files.some((f) => f.name === selectedFile)) {
      setSelectedFile(preview.files[0].name);
    }
  }, [preview, selectedFile]);

  const activeFile = preview?.files.find((f) => f.name === selectedFile) ?? preview?.files[0] ?? null;
  const redactionEntries = Object.entries(preview?.manifest?.redaction?.byRule || {});
  const ruleDescriptionById = useMemo(() => {
    const map = new Map<string, string>();
    for (const rule of preview?.manifest?.redaction?.rulesApplied || []) {
      map.set(rule.id, rule.description);
    }
    return map;
  }, [preview?.manifest?.redaction?.rulesApplied]);

  const hasTruncatedFiles = Boolean(preview?.files?.some((f) => f.truncated));
  const previewErrorMsg = (error as { response?: { data?: { error?: string } } })?.response?.data?.error;

  const handleDownload = async () => {
    if (!bundleId || downloading) return;
    setDownloading(true);
    try {
      const blob = await systemHealthService.downloadSupportBundle(bundleId);
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = `picpeak-support-bundle-${bundleId}.zip`;
      document.body.appendChild(link);
      link.click();
      document.body.removeChild(link);
      URL.revokeObjectURL(url);
      onDownloaded();
    } catch (err: unknown) {
      const msg = (err as { response?: { data?: { error?: string } } })?.response?.data?.error;
      toast.error(msg || t('systemHealth.supportBundle.modal.downloadFailed', 'Could not download support bundle.'));
    } finally {
      setDownloading(false);
    }
  };

  const handleTabKeyDown = (e: React.KeyboardEvent, idx: number) => {
    const files = preview?.files || [];
    if (files.length < 2) return;
    if (e.key === 'ArrowRight') {
      e.preventDefault();
      setSelectedFile(files[(idx + 1) % files.length].name);
    } else if (e.key === 'ArrowLeft') {
      e.preventDefault();
      setSelectedFile(files[(idx - 1 + files.length) % files.length].name);
    }
  };

  return (
    <Modal
      open={Boolean(bundleId)}
      onClose={onClose}
      size="xl"
      title={t('systemHealth.supportBundle.modal.title', 'Inspect support bundle')}
      description={<span className="font-mono text-xs">{bundleId}</span>}
      footer={
        <div className="w-full flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <label
            htmlFor={confirmCheckboxId}
            className="flex items-start gap-2 text-xs text-body cursor-pointer text-left"
          >
            <input
              id={confirmCheckboxId}
              type="checkbox"
              checked={confirmedSafe}
              onChange={(e) => setConfirmedSafe(e.target.checked)}
              className="mt-0.5 rounded border-line-strong focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
            />
            <span>
              {t(
                'systemHealth.supportBundle.modal.confirmCheckbox',
                'I have inspected the redacted files and confirmed no sensitive studio or client data remains.',
              )}
            </span>
          </label>
          <div className="flex items-center justify-end gap-2 shrink-0">
            <Button variant="outline" size="sm" onClick={onClose} disabled={downloading}>
              {t('common.close', 'Close')}
            </Button>
            <Button
              variant="primary"
              size="sm"
              disabled={!confirmedSafe || isLoading || isError || !preview || downloading}
              isLoading={downloading}
              onClick={handleDownload}
              leftIcon={<Download className="w-4 h-4" />}
            >
              {t('systemHealth.supportBundle.modal.download', 'Download ZIP')}
            </Button>
          </div>
        </div>
      }
    >
      <div className="space-y-4">
        {isLoading ? (
          <div className="flex items-center justify-center gap-2 py-12 text-sm text-soft" role="status" aria-live="polite">
            <Loader2 className="w-4 h-4 animate-spin" />
            {t('systemHealth.supportBundle.modal.loading', 'Loading bundle preview…')}
          </div>
        ) : isError || !preview ? (
          <div role="alert">
            <ErrorState
              size="inline"
              title={t('systemHealth.supportBundle.modal.loadError', 'Could not load bundle preview.')}
              description={previewErrorMsg}
              onRetry={() => void previewQuery.refetch()}
            />
          </div>
        ) : (
          <>
            {hasTruncatedFiles && (
              <Notice tone="warning" size="sm">
                {t(
                  'systemHealth.supportBundle.modal.truncatedWarning',
                  'One or more files exceed 64 KB and are truncated in this preview. Extract and review the full archive locally before sharing publicly.',
                )}
              </Notice>
            )}

            {preview.manifest && (
              <div className="rounded-lg border border-line bg-subtle p-4 space-y-3">
                <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 text-sm">
                  <div>
                    <div className="text-xs text-muted">
                      {t('systemHealth.supportBundle.modal.generatedAt', 'Generated')}
                    </div>
                    <div className="text-body font-medium">
                      {fmtDateTime(preview.manifest.generatedAt)}
                    </div>
                  </div>
                  <div>
                    <div className="text-xs text-muted">
                      {t('systemHealth.supportBundle.modal.fileCount', 'Files')}
                    </div>
                    <div className="text-body font-medium tabular-nums">
                      {preview.files.length} · {formatBytes(preview.bundle.sizeBytes)}
                    </div>
                  </div>
                  <div>
                    <div className="text-xs text-muted">
                      {t('systemHealth.supportBundle.modal.redactions', 'Redactions applied')}
                    </div>
                    <div className="text-body font-medium tabular-nums">
                      {preview.manifest.redaction?.totalRedactions ?? preview.bundle.redactionCount}
                    </div>
                  </div>
                </div>

                {redactionEntries.length > 0 && (
                  <div className="flex flex-wrap gap-1.5 pt-1">
                    {redactionEntries.map(([rule, count]) => (
                      <span
                        key={rule}
                        title={ruleDescriptionById.get(rule) || rule}
                        className="inline-flex items-center gap-1 rounded border border-line bg-panel px-2 py-0.5 text-xs text-soft font-mono"
                      >
                        {rule}: {count}
                      </span>
                    ))}
                  </div>
                )}

                {preview.manifest.privacyNotice && (
                  <p className="text-xs text-muted">{preview.manifest.privacyNotice}</p>
                )}
              </div>
            )}

            <div>
              <div
                role="tablist"
                aria-label={t('systemHealth.supportBundle.modal.filesLabel', 'Bundle files')}
                className="flex flex-wrap gap-1.5 border-b border-line pb-2 mb-3"
              >
                {preview.files.map((file, idx) => {
                  const isActive = file.name === activeFile?.name;
                  const tabId = `${tabIdPrefix}-tab-${idx}`;
                  const panelId = `${tabIdPrefix}-panel`;
                  return (
                    <button
                      key={file.name}
                      id={tabId}
                      type="button"
                      role="tab"
                      aria-selected={isActive}
                      aria-controls={panelId}
                      onClick={() => setSelectedFile(file.name)}
                      onKeyDown={(e) => handleTabKeyDown(e, idx)}
                      className={`px-2.5 py-1 rounded-md text-xs font-mono border transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent ${
                        isActive
                          ? 'bg-accent-strong text-accent-fg border-transparent'
                          : 'bg-subtle text-body border-line hover:bg-hover'
                      }`}
                    >
                      {file.name}
                    </button>
                  );
                })}
              </div>

              {activeFile && (
                <div
                  id={`${tabIdPrefix}-panel`}
                  role="tabpanel"
                  aria-label={activeFile.name}
                  className="space-y-2"
                >
                  <div className="flex items-center justify-between text-xs text-muted">
                    <span className="font-mono">{activeFile.name}</span>
                    <span>
                      {formatBytes(activeFile.sizeBytes)}
                      {activeFile.truncated && (
                        <> · {t('systemHealth.supportBundle.modal.truncated', 'Preview truncated to first 64 KB')}</>
                      )}
                    </span>
                  </div>
                  <pre className="rounded-lg border border-line bg-inset p-3 text-xs font-mono text-body overflow-x-auto max-h-80 whitespace-pre-wrap break-words">
                    {activeFile.content || t('systemHealth.supportBundle.modal.emptyFile', '(empty file)')}
                  </pre>
                </div>
              )}
            </div>
          </>
        )}
      </div>
    </Modal>
  );
};

export const SupportBundleCard: React.FC = () => {
  const { t } = useTranslation();
  const { hasPermission } = usePermissions();
  const { formatDateTime: fmtDateTime } = useLocalizedDate();
  const confirm = useConfirm();
  const queryClient = useQueryClient();
  const windowGroupLabelId = useId();
  const componentIdPrefix = useId();

  const canManage = hasPermission('system.manage') || hasPermission('settings.edit');

  const [timeWindowHours, setTimeWindowHours] = useState<number>(24);
  const [selectedComponents, setSelectedComponents] = useState<SupportBundleComponent[]>(DEFAULT_COMPONENTS);
  const [inspectBundleId, setInspectBundleId] = useState<string | null>(null);
  const [deletingId, setDeletingId] = useState<string | null>(null);

  const listQuery = useQuery({
    queryKey: ['system-health-support-bundles'],
    queryFn: () => systemHealthService.listSupportBundles(),
    enabled: canManage,
    refetchInterval: (query) => {
      const bundles = query.state.data?.bundles ?? [];
      return bundles.some((b) => b.status === 'pending') ? 2000 : false;
    },
  });

  const estimateQuery = useQuery({
    queryKey: ['system-health-support-bundle-estimate', timeWindowHours, selectedComponents],
    queryFn: () => systemHealthService.estimateSupportBundle({
      timeWindowHours,
      components: selectedComponents,
    }),
    enabled: canManage && selectedComponents.length > 0,
  });

  const createMutation = useMutationWithToast({
    mutationFn: () => systemHealthService.createSupportBundle({
      timeWindowHours,
      components: selectedComponents,
    }),
    invalidateKeys: [['system-health-support-bundles']],
    successMessage: t('systemHealth.supportBundle.createdToast', 'Support bundle generation started.'),
    errorMessage: (error: unknown) => {
      const msg = (error as { response?: { data?: { error?: string } } })?.response?.data?.error;
      return msg || t('systemHealth.supportBundle.createFailed', 'Could not start support bundle generation.');
    },
  });

  const deleteMutation = useMutationWithToast({
    mutationFn: async (id: string) => {
      setDeletingId(id);
      try {
        return await systemHealthService.deleteSupportBundle(id);
      } finally {
        setDeletingId(null);
      }
    },
    invalidateKeys: [['system-health-support-bundles']],
    successMessage: t('systemHealth.supportBundle.deletedToast', 'Support bundle deleted.'),
    errorMessage: (error: unknown) => {
      const msg = (error as { response?: { data?: { error?: string } } })?.response?.data?.error;
      return msg || t('systemHealth.supportBundle.deleteFailed', 'Could not delete support bundle.');
    },
  });

  const bundles = useMemo(() => listQuery.data?.bundles ?? [], [listQuery.data]);
  const allowedWindows = listQuery.data?.metadata?.allowedTimeWindowsHours ?? DEFAULT_TIME_WINDOWS;
  const allComponents = listQuery.data?.metadata?.allComponents ?? DEFAULT_COMPONENTS;
  const hasPending = bundles.some((b) => b.status === 'pending');
  const logsSelected = selectedComponents.includes('logs');

  if (!canManage) return null;

  const toggleComponent = (component: SupportBundleComponent) => {
    setSelectedComponents((prev) => (
      prev.includes(component)
        ? prev.filter((c) => c !== component)
        : [...prev, component]
    ));
  };

  const handleDelete = async (bundle: SupportBundle) => {
    const ok = await confirm({
      title: t('systemHealth.supportBundle.deleteConfirmTitle', 'Delete support bundle?'),
      message: t(
        'systemHealth.supportBundle.deleteConfirmMessage',
        'This permanently deletes the temporary archive ({{id}}) from disk.',
        { id: bundle.id },
      ),
      confirmText: t('common.delete', 'Delete'),
      variant: 'danger',
    });
    if (ok) {
      deleteMutation.mutate(bundle.id);
    }
  };

  const renderStatusChip = (status: SupportBundle['status']) => {
    if (status === 'ready') {
      return (
        <Badge tone="success">
          <CheckCircle className="w-3.5 h-3.5 mr-1 inline" />
          {t('systemHealth.supportBundle.status.ready', 'Ready')}
        </Badge>
      );
    }
    if (status === 'pending') {
      return (
        <Badge tone="info">
          <Loader2 className="w-3.5 h-3.5 mr-1 inline animate-spin" />
          {t('systemHealth.supportBundle.status.pending', 'Generating')}
        </Badge>
      );
    }
    return (
      <Badge tone="danger">
        <AlertCircle className="w-3.5 h-3.5 mr-1 inline" />
        {t('systemHealth.supportBundle.status.failed', 'Failed')}
      </Badge>
    );
  };

  const componentHelpText: Record<SupportBundleComponent, string> = {
    runtime: t('systemHealth.supportBundle.componentHelp.runtime', 'PicPeak & Node versions, OS/arch'),
    config: t('systemHealth.supportBundle.componentHelp.config', 'Feature flags & safe operational settings'),
    health: t('systemHealth.supportBundle.componentHelp.health', 'Dependency probes & queue counts'),
    migrations: t('systemHealth.supportBundle.componentHelp.migrations', 'Applied database schema history'),
    logs: t('systemHealth.supportBundle.componentHelp.logs', 'Recent redacted application logs'),
  };

  return (
    <>
      <Card padding="lg" className="mb-4">
        <div className="flex items-start gap-3 mb-4">
          <FileArchive className="w-5 h-5 mt-0.5 text-muted shrink-0" />
          <div className="min-w-0 flex-1">
            <h2 className="text-lg font-semibold text-heading">
              {t('systemHealth.supportBundle.title', 'Privacy-safe support bundle')}
            </h2>
            <p className="text-sm text-soft mt-0.5">
              {t(
                'systemHealth.supportBundle.description',
                'Generate a temporary, automatically redacted diagnostic ZIP for bug reports or support requests.',
              )}
            </p>
          </div>
        </div>

        <div className="mb-4">
          <Notice tone="neutral" size="sm" icon={<ShieldCheck className="w-4 h-4" />}>
            {t(
              'systemHealth.supportBundle.privacyNotice',
              'Bundles are stored locally on your server and are never uploaded or sent automatically. Only allowlisted runtime, config, health, migration, and recent log summaries are collected — never photos, database dumps, or raw environment secrets. Automated redaction cannot guarantee 100% removal of free-form text in custom error messages, so always inspect contents before sharing. Archives expire automatically after 24 hours.',
            )}
          </Notice>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-2 gap-4 mb-4">
          <div className={!logsSelected ? 'opacity-60' : undefined}>
            <div id={windowGroupLabelId} className="text-xs font-medium uppercase tracking-wide text-muted mb-2">
              {t('systemHealth.supportBundle.timeWindowLabel', 'Log time window')}
            </div>
            <div role="group" aria-labelledby={windowGroupLabelId} className="flex flex-wrap gap-1.5">
              {allowedWindows.map((hours) => {
                const active = timeWindowHours === hours;
                return (
                  <button
                    key={hours}
                    type="button"
                    disabled={!logsSelected}
                    aria-pressed={active}
                    onClick={() => setTimeWindowHours(hours)}
                    className={`px-3 py-1.5 rounded-md text-xs font-medium border transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent disabled:cursor-not-allowed ${
                      active
                        ? 'bg-accent-strong text-accent-fg border-transparent'
                        : 'bg-panel text-body border-line hover:bg-hover'
                    }`}
                  >
                    {formatTimeWindowLabel(hours, t)}
                  </button>
                );
              })}
            </div>
            {!logsSelected && (
              <p className="text-xs text-muted mt-1.5">
                {t('systemHealth.supportBundle.timeWindowLogsOnly', 'Applies only when Application logs are included.')}
              </p>
            )}
          </div>

          <fieldset>
            <legend className="text-xs font-medium uppercase tracking-wide text-muted mb-2">
              {t('systemHealth.supportBundle.componentsLabel', 'Included components')}
            </legend>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
              {allComponents.map((component) => {
                const inputId = `${componentIdPrefix}-${component}`;
                return (
                  <label
                    key={component}
                    htmlFor={inputId}
                    className="flex items-start gap-2 text-sm text-body cursor-pointer"
                  >
                    <input
                      id={inputId}
                      type="checkbox"
                      checked={selectedComponents.includes(component)}
                      onChange={() => toggleComponent(component)}
                      className="mt-0.5 rounded border-line-strong focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
                    />
                    <span className="leading-tight">
                      <span className="block font-medium text-heading text-xs">
                        {t(`systemHealth.supportBundle.component.${component}`, component)}
                      </span>
                      <span className="block text-xs text-muted">
                        {componentHelpText[component]}
                      </span>
                    </span>
                  </label>
                );
              })}
            </div>
          </fieldset>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-3 pt-3 border-t border-line">
          <div className="text-xs text-muted" role="status" aria-live="polite">
            {selectedComponents.length === 0 ? (
              t('systemHealth.supportBundle.selectAtLeastOne', 'Select at least one component.')
            ) : hasPending ? (
              t('systemHealth.supportBundle.generatingNotice', 'A support bundle is currently being generated…')
            ) : estimateQuery.isLoading ? (
              t('systemHealth.supportBundle.estimating', 'Estimating size…')
            ) : estimateQuery.isError ? (
              t('systemHealth.supportBundle.estimateUnavailable', 'Size estimate unavailable.')
            ) : estimateQuery.data ? (
              t('systemHealth.supportBundle.estimatedSize', 'Estimated ZIP size: ~{{size}}', {
                size: formatBytes(estimateQuery.data.estimatedZipBytes),
              })
            ) : null}
          </div>

          <Button
            variant="primary"
            size="sm"
            disabled={selectedComponents.length === 0 || hasPending || createMutation.isPending}
            isLoading={createMutation.isPending}
            title={hasPending ? t('systemHealth.supportBundle.generatingNotice', 'A support bundle is currently being generated…') : undefined}
            onClick={() => createMutation.mutate()}
            leftIcon={<FileArchive className="w-4 h-4" />}
          >
            {t('systemHealth.supportBundle.createButton', 'Create support bundle')}
          </Button>
        </div>

        <div className="mt-5 pt-4 border-t border-line">
          <h3 className="text-sm font-semibold text-heading mb-2.5">
            {t('systemHealth.supportBundle.historyTitle', 'Recent bundles')}
          </h3>

          {listQuery.isLoading ? (
            <Loading />
          ) : listQuery.isError && !listQuery.data ? (
            <div role="alert">
              <ErrorState
                size="inline"
                title={t('systemHealth.supportBundle.listError', 'Could not load support bundles.')}
                onRetry={() => void listQuery.refetch()}
              />
            </div>
          ) : bundles.length === 0 ? (
            <p className="text-xs text-muted">
              {t('systemHealth.supportBundle.noBundles', 'No support bundles created yet.')}
            </p>
          ) : (
            <div className="divide-y divide-line rounded-lg border border-line bg-panel overflow-hidden">
              {bundles.map((bundle) => {
                const isDeletingThis = deletingId === bundle.id && deleteMutation.isPending;
                return (
                  <div
                    key={bundle.id}
                    className="p-3 flex flex-col sm:flex-row sm:items-center justify-between gap-3 hover:bg-hover transition-colors"
                  >
                    <div className="min-w-0 space-y-1">
                      <div className="flex flex-wrap items-center gap-2">
                        {renderStatusChip(bundle.status)}
                        <span className="font-mono text-xs text-heading">{bundle.id}</span>
                        {bundle.sizeBytes !== null && (
                          <span className="text-xs text-soft tabular-nums">
                            {formatBytes(bundle.sizeBytes)}
                          </span>
                        )}
                        {bundle.status === 'ready' && (
                          <span className="text-xs text-muted tabular-nums">
                            · {t('systemHealth.supportBundle.redactionCount', '{{count}} redactions', {
                              count: bundle.redactionCount,
                            })}
                          </span>
                        )}
                      </div>
                      <div className="text-xs text-muted flex flex-wrap gap-x-3 gap-y-0.5">
                        <span>
                          {t('systemHealth.supportBundle.createdAt', 'Created {{when}}', {
                            when: fmtDateTime(bundle.createdAt),
                          })}
                        </span>
                        <span>
                          {t('systemHealth.supportBundle.expiresAt', 'Expires {{when}}', {
                            when: fmtDateTime(bundle.expiresAt),
                          })}
                        </span>
                      </div>
                      {bundle.status === 'failed' && (
                        <p role="alert" className="text-xs text-danger-text">
                          {bundle.errorMessage || t('systemHealth.supportBundle.genericFailed', 'Support bundle generation failed.')}
                        </p>
                      )}
                    </div>

                    <div className="flex items-center gap-1.5 shrink-0">
                      {bundle.status === 'ready' && (
                        <Button
                          variant="outline"
                          size="sm"
                          onClick={() => setInspectBundleId(bundle.id)}
                          leftIcon={<Eye className="w-3.5 h-3.5" />}
                        >
                          {t('systemHealth.supportBundle.inspectAndDownload', 'Inspect & Download')}
                        </Button>
                      )}
                      <button
                        type="button"
                        disabled={bundle.status === 'pending' || isDeletingThis}
                        onClick={() => handleDelete(bundle)}
                        title={bundle.status === 'pending' ? t('systemHealth.supportBundle.cannotDeletePending', 'Wait until generation finishes before deleting.') : t('common.delete', 'Delete')}
                        aria-label={t('common.delete', 'Delete') as string}
                        className="p-1.5 rounded-md text-muted hover:text-danger-text hover:bg-danger-soft disabled:opacity-40 disabled:cursor-not-allowed focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
                      >
                        {isDeletingThis ? <Loader2 className="w-4 h-4 animate-spin" /> : <Trash2 className="w-4 h-4" />}
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </Card>

      <SupportBundleInspectModal
        bundleId={inspectBundleId}
        onClose={() => setInspectBundleId(null)}
        onDownloaded={() => {
          queryClient.invalidateQueries({ queryKey: ['system-health-support-bundles'] });
        }}
      />
    </>
  );
};
