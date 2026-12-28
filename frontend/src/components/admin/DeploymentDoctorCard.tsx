import React, { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  AlertTriangle,
  CheckCircle2,
  MailCheck,
  MinusCircle,
  RefreshCw,
  Stethoscope,
  XCircle,
} from 'lucide-react';
import { Button, Card } from '../common';
import { usePermissions } from '../../contexts/PermissionsContext';
import { useLocalizedDate } from '../../hooks/useLocalizedDate';
import {
  systemHealthService,
  type DoctorCheckStatus,
  type DoctorReport,
} from '../../services/systemHealth.service';

const STATUS_BADGE: Record<DoctorCheckStatus, { className: string; icon: React.ReactNode }> = {
  pass: {
    className: 'bg-success-soft text-success-text border-success-line',
    icon: <CheckCircle2 className="w-3.5 h-3.5 shrink-0" />,
  },
  warn: {
    className: 'bg-warning-soft text-warning-text border-warning-line',
    icon: <AlertTriangle className="w-3.5 h-3.5 shrink-0" />,
  },
  fail: {
    className: 'bg-danger-soft text-danger-text border-danger-line',
    icon: <XCircle className="w-3.5 h-3.5 shrink-0" />,
  },
  skip: {
    className: 'bg-subtle text-muted border-line',
    icon: <MinusCircle className="w-3.5 h-3.5 shrink-0" />,
  },
};

const OVERALL_TONE: Record<DoctorReport['status'], string> = {
  pass: 'text-success-text',
  warn: 'text-warning-text',
  fail: 'text-danger-text',
};

const DOCTOR_QUERY_KEY = ['system-health-doctor'] as const;

export const DeploymentDoctorCard: React.FC = () => {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const { hasAnyPermission } = usePermissions();
  const { formatDateTime } = useLocalizedDate();
  const canTestSmtp = hasAnyPermission(['system.manage', 'settings.edit']);

  const [activeRunType, setActiveRunType] = useState<'standard' | 'smtp' | null>(null);

  const {
    data: report,
    isFetching,
    error: queryError,
  } = useQuery({
    queryKey: DOCTOR_QUERY_KEY,
    queryFn: () => systemHealthService.getDoctorReport({ testSmtp: false }),
    enabled: false,
    staleTime: 60_000,
    retry: false,
  });

  const runMutation = useMutation({
    mutationFn: (testSmtp: boolean) => systemHealthService.getDoctorReport({ testSmtp }),
    onSuccess: (nextReport) => {
      queryClient.setQueryData(DOCTOR_QUERY_KEY, nextReport);
    },
    onSettled: () => {
      setActiveRunType(null);
    },
  });

  const isRunning = isFetching || runMutation.isPending;
  const isLoading = isRunning && !report;
  const error = runMutation.error || queryError;

  const handleRunDiagnostics = () => {
    setActiveRunType('standard');
    runMutation.mutate(false);
  };

  const handleRunWithSmtp = () => {
    if (!canTestSmtp) return;
    setActiveRunType('smtp');
    runMutation.mutate(true);
  };

  return (
    <Card padding="lg" className="mb-4">
      <div className="flex flex-col sm:flex-row sm:items-start justify-between gap-3">
        <div className="flex items-start gap-3 min-w-0 flex-1">
          <Stethoscope className="w-5 h-5 mt-0.5 text-accent shrink-0" />
          <div className="min-w-0">
            <h2 className="text-lg font-semibold text-heading">
              {t('systemHealth.doctor.title', 'Deployment Diagnostics')}
            </h2>
            <p className="text-sm text-soft mt-0.5">
              {t(
                'systemHealth.doctor.description',
                'Checks database, Redis, storage paths, HTTPS, reverse-proxy headers, cookies, SMTP, port exposure, and container resources.',
              )}
            </p>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2 shrink-0">
          <Button
            type="button"
            variant="outline"
            size="sm"
            isLoading={isRunning && activeRunType !== 'smtp'}
            disabled={isRunning}
            onClick={handleRunDiagnostics}
            leftIcon={<RefreshCw className="w-3.5 h-3.5" />}
          >
            {t('systemHealth.doctor.runDiagnostics', 'Run diagnostics')}
          </Button>
          {canTestSmtp && (
            <Button
              type="button"
              variant="outline"
              size="sm"
              isLoading={isRunning && activeRunType === 'smtp'}
              disabled={isRunning}
              onClick={handleRunWithSmtp}
              leftIcon={<MailCheck className="w-3.5 h-3.5" />}
            >
              {t('systemHealth.doctor.includeSmtpTest', 'Include SMTP test')}
            </Button>
          )}
        </div>
      </div>

      {isLoading && !report && (
        <div className="mt-4 py-6 text-sm text-muted flex items-center gap-2">
          <RefreshCw className="w-4 h-4 animate-spin" />
          <span>{t('systemHealth.doctor.running', 'Running deployment diagnostics…')}</span>
        </div>
      )}

      {!isLoading && error && (
        <div role="alert" className="mt-4 rounded-lg border border-danger-line bg-danger-soft p-3 text-sm text-danger-text">
          {t('systemHealth.doctor.loadError', 'Could not load deployment diagnostics. Try running again.')}
        </div>
      )}

      {report && (
        <div className="mt-4 space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted border-b border-line pb-2">
            <span className={`font-medium ${OVERALL_TONE[report.status]}`}>
              {t(`systemHealth.doctor.overall.${report.status}`, report.status)}
              {' · '}
              {t('systemHealth.doctor.summaryCounts', '{{pass}} passed, {{warn}} warning(s), {{fail}} failed, {{skip}} skipped', report.summary)}
            </span>
            <span>
              {t('systemHealth.doctor.runtimeMeta', '{{mode}} · {{platform}}/{{arch}} · Node {{node}} · {{when}}', {
                mode: report.mode === 'aio'
                  ? t('systemHealth.doctor.modeAio', 'Single-container')
                  : t('systemHealth.doctor.modeCompose', 'Compose'),
                platform: report.runtime.platform,
                arch: report.runtime.arch,
                node: report.runtime.nodeVersion,
                when: formatDateTime(report.timestamp),
              })}
            </span>
          </div>

          <ul className="divide-y divide-line">
            {report.checks.map((check) => {
              const badge = STATUS_BADGE[check.status];
              return (
                <li key={check.id} className="py-2.5 flex items-start justify-between gap-3">
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="text-sm font-medium text-heading">
                        {t(`systemHealth.doctor.checks.${check.id}`, check.label)}
                      </span>
                      <span
                        className={`inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-xs font-medium ${badge.className}`}
                      >
                        {badge.icon}
                        {t(`systemHealth.doctor.status.${check.status}`, check.status.toUpperCase())}
                      </span>
                    </div>
                    <p className="text-sm text-soft mt-0.5 break-words">{check.summary}</p>
                    {check.remediation && (check.status === 'warn' || check.status === 'fail' || check.status === 'skip') && (
                      <p className="text-xs text-muted mt-1 break-words">
                        <span className="font-medium text-body">
                          {t('systemHealth.doctor.remediationLabel', 'Suggested fix:')}
                        </span>{' '}
                        {check.remediation}
                      </p>
                    )}
                  </div>
                </li>
              );
            })}
          </ul>
        </div>
      )}
    </Card>
  );
};
