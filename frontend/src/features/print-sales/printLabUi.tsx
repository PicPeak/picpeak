import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Check, Copy, FlaskConical, ShieldAlert } from 'lucide-react';
import { Badge, Button, type BadgeTone } from '../../components/common';

/**
 * Consistent, unmistakable mode badge for print-lab-connector/v1 connections,
 * quotes, and submissions. LIVE is always danger-toned with a warning icon so
 * photographers cannot confuse billable production endpoints with TEST sandboxes.
 */
export function ModeBadge({
  mode,
  verbose = false,
  className,
}: {
  mode: 'test' | 'live';
  verbose?: boolean;
  className?: string;
}) {
  const { t } = useTranslation();
  if (mode === 'live') {
    return (
      <Badge
        tone="danger"
        caps
        icon={<ShieldAlert />}
        className={className}
        title={t('printSales.modeLiveTitle', 'Live mode places real, billable orders with the connected lab.')}
      >
        {verbose
          ? t('printSales.liveModeWarningBadge', 'LIVE — BILLABLE LAB ORDER')
          : t('printSales.modeLiveShort', 'LIVE · BILLABLE')}
      </Badge>
    );
  }
  return (
    <Badge
      tone="info"
      caps
      icon={<FlaskConical />}
      className={className}
      title={t('printSales.modeTestTitle', 'Test mode uses a sandbox connector and never places live print orders.')}
    >
      {verbose
        ? t('printSales.testModeBadge', 'TEST MODE')
        : t('printSales.modeTestShort', 'TEST · SANDBOX')}
    </Badge>
  );
}

/**
 * Compact copy-to-clipboard button with accessible status feedback.
 */
export function CopyValueButton({
  value,
  label,
  className,
}: {
  value: string;
  label: string;
  className?: string;
}) {
  const { t } = useTranslation();
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<number | null>(null);

  useEffect(() => () => {
    if (timerRef.current !== null) window.clearTimeout(timerRef.current);
  }, []);

  const handleCopy = async () => {
    try {
      if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
        await navigator.clipboard.writeText(value);
      } else {
        const area = document.createElement('textarea');
        area.value = value;
        area.setAttribute('readonly', '');
        area.style.position = 'fixed';
        area.style.opacity = '0';
        document.body.appendChild(area);
        area.select();
        document.execCommand('copy');
        document.body.removeChild(area);
      }
      setCopied(true);
      if (timerRef.current !== null) window.clearTimeout(timerRef.current);
      timerRef.current = window.setTimeout(() => setCopied(false), 2000);
    } catch {
      setCopied(false);
    }
  };

  return (
    <Button
      type="button"
      variant="ghost"
      size="sm"
      className={className}
      aria-label={copied ? t('common.copied', 'Copied') : label}
      onClick={() => { void handleCopy(); }}
      leftIcon={copied ? <Check className="w-3.5 h-3.5 text-success-text" /> : <Copy className="w-3.5 h-3.5" />}
    >
      {copied ? t('common.copied', 'Copied') : t('common.copy', 'Copy')}
    </Button>
  );
}

export interface StatusPresentation {
  label: string;
  tone: BadgeTone;
}

/**
 * Human-readable status presentation for lab submissions, external orders,
 * line allocations, and shipments.
 */
export function getLabStatusPresentation(
  status: string,
  t: (key: string, defaultValue: string) => string,
): StatusPresentation {
  switch (status) {
  case 'submitting':
    return { label: t('printSales.labStatusSubmitting', 'Submitting'), tone: 'info' };
  case 'queued':
    return { label: t('printSales.labStatusQueued', 'Queued'), tone: 'info' };
  case 'accepted':
    return { label: t('printSales.labStatusAccepted', 'Accepted'), tone: 'info' };
  case 'in_production':
  case 'processing':
    return { label: t('printSales.labStatusInProduction', 'In production'), tone: 'info' };
  case 'partially_dispatched':
    return { label: t('printSales.labStatusPartiallyDispatched', 'Partially dispatched'), tone: 'info' };
  case 'dispatched':
    return { label: t('printSales.labStatusDispatched', 'Dispatched'), tone: 'success' };
  case 'delivered':
    return { label: t('printSales.labStatusDelivered', 'Delivered'), tone: 'success' };
  case 'in_transit':
    return { label: t('printSales.labStatusInTransit', 'In transit'), tone: 'info' };
  case 'pending':
    return { label: t('printSales.labStatusPending', 'Pending'), tone: 'neutral' };
  case 'uncertain':
    return { label: t('printSales.labStatusUncertain', 'Uncertain — reconcile'), tone: 'warning' };
  case 'cancel_requested':
    return { label: t('printSales.labStatusCancelRequested', 'Cancel requested'), tone: 'storno' };
  case 'cancel_refused':
    return { label: t('printSales.labStatusCancelRefused', 'Cancel refused'), tone: 'warning' };
  case 'cancelled':
    return { label: t('printSales.labStatusCancelled', 'Cancelled'), tone: 'storno' };
  case 'rejected':
    return { label: t('printSales.labStatusRejected', 'Rejected'), tone: 'danger' };
  case 'failed':
    return { label: t('printSales.labStatusFailed', 'Failed'), tone: 'danger' };
  case 'resolved':
    return { label: t('printSales.labStatusResolved', 'Closed manually'), tone: 'neutral' };
  default:
    return { label: status.replace(/_/g, ' '), tone: 'neutral' };
  }
}

/**
 * Returns an actionable troubleshooting hint for common connector test/setup
 * failures without leaking provider-specific details.
 */
export function getConnectionErrorHint(
  errorText: string | null | undefined,
  mode: 'test' | 'live',
  t: (key: string, defaultValue: string) => string,
): string | null {
  if (!errorText) return null;
  const lower = errorText.toLowerCase();

  if (lower.includes('integration_private_origins') || lower.includes('private') || lower.includes('not permitted')) {
    return t(
      'printSales.hintPrivateOrigin',
      'Add this connector’s exact origin (scheme, host, and port) to PicPeak’s INTEGRATION_PRIVATE_ORIGINS backend environment variable and restart PicPeak.',
    );
  }
  if (lower.includes('https://') || (mode === 'live' && lower.includes('https'))) {
    return t(
      'printSales.hintLiveHttps',
      'LIVE mode strictly requires an https:// endpoint behind a reverse proxy (Traefik, Caddy, Nginx, or Cloudflare Tunnel).',
    );
  }
  if (lower.includes('401') || lower.includes('403') || lower.includes('signature') || lower.includes('unauthorized') || lower.includes('secret')) {
    return t(
      'printSales.hintSecretMismatch',
      'Verify that the connector’s OUTBOUND_SECRET matches PicPeak’s configured outbound secret (or <PREFIX>_OUTBOUND env var) and that container clocks are in sync.',
    );
  }
  if (lower.includes('mode')) {
    return t(
      'printSales.hintModeMismatch',
      'The connector reported a different mode than this connection. Confirm LAB_MODE on the connector matches this connection’s mode.',
    );
  }
  if (lower.includes('timed out') || lower.includes('timeout') || lower.includes('econnrefused') || lower.includes('enotfound') || lower.includes('unreachable')) {
    return t(
      'printSales.hintUnreachable',
      'Confirm the connector container is running, listening on the configured port, and reachable from the PicPeak backend network.',
    );
  }
  if (lower.includes('environment variable') || lower.includes('missing')) {
    return t(
      'printSales.hintMissingEnv',
      'Set both <PREFIX>_OUTBOUND and <PREFIX>_WEBHOOK on the PicPeak backend container and restart PicPeak.',
    );
  }
  return null;
}
