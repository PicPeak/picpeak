import { useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import {
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  FlaskConical,
  KeyRound,
  Lock,
  Plug,
  Plus,
  RefreshCw,
  ShieldAlert,
  Webhook,
} from 'lucide-react';
import { Badge, Button, EmptyState, ErrorState, Input, Loading, Notice } from '../../components/common';
import { useLocalizedDate } from '../../hooks/useLocalizedDate';
import { errorMessage } from '../album-products/model';
import { ProfileMappingsEditor } from './ProfileMappingsEditor';
import { CopyValueButton, ModeBadge, getConnectionErrorHint } from './printLabUi';
import {
  printLabConnections,
  type LabCapabilities,
  type LabConnection,
  type LabConnectionInput,
  type Profile,
} from './model';

interface FormState {
  id: string | null;
  expectedUpdatedAt?: string;
  name: string;
  mode: 'test' | 'live';
  baseUrl: string;
  secretSource: 'env_ref' | 'encrypted_db';
  secretEnvName: string;
  outboundSecret: string;
  webhookSecret: string;
}

type BusyAction = {
  id: string;
  action: 'save' | 'test' | 'disable' | 'reactivate';
};

type TestFeedback = {
  status: 'ok' | 'error';
  capabilities?: LabCapabilities;
  error?: string;
  testedAt?: string;
};

const emptyForm = (): FormState => ({
  id: null,
  name: '',
  mode: 'test',
  baseUrl: '',
  secretSource: 'env_ref',
  secretEnvName: 'PICPEAK_PRINT_LAB_',
  outboundSecret: '',
  webhookSecret: '',
});

const ENV_PREFIX_RE = /^PICPEAK_PRINT_LAB_[A-Z0-9_]+$/;

function parseOrigin(url: string): { valid: boolean; protocol: string; origin: string } {
  const trimmed = url.trim();
  if (!trimmed) return { valid: false, protocol: '', origin: '' };
  try {
    const parsed = new URL(trimmed);
    return {
      valid: parsed.protocol === 'http:' || parsed.protocol === 'https:',
      protocol: parsed.protocol,
      origin: parsed.origin,
    };
  } catch {
    return { valid: false, protocol: '', origin: '' };
  }
}

function buildWebhookUrl(connectionId: string): string {
  const origin = typeof window !== 'undefined' && window.location?.origin
    ? window.location.origin
    : 'https://picpeak.yourdomain.com';
  return `${origin}/api/print-sales/connectors/${connectionId}/events`;
}

export function ApiConnectionsSection({
  enabled,
  canView,
  canManageConnections,
  canManageMappings,
  profiles,
}: {
  enabled: boolean;
  canView: boolean;
  canManageConnections: boolean;
  canManageMappings: boolean;
  profiles: Profile[];
}) {
  const { t } = useTranslation();
  const { formatDateTime } = useLocalizedDate();
  const queryClient = useQueryClient();
  const queryKey = ['print-sales', 'connections'];

  const connectionsQuery = useQuery({
    queryKey,
    queryFn: printLabConnections.list,
    enabled: enabled && canView,
    refetchOnWindowFocus: false,
  });

  const [form, setForm] = useState<FormState | null>(null);
  const [busy, setBusy] = useState<BusyAction | null>(null);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [expandedMappings, setExpandedMappings] = useState<Record<string, boolean>>({});
  const [testFeedback, setTestFeedback] = useState<Record<string, TestFeedback>>({});

  if (!canView) return null;

  const connections: LabConnection[] = Array.isArray(connectionsQuery.data) ? connectionsQuery.data : [];

  const startEdit = (conn: LabConnection) => {
    setError('');
    setNotice('');
    setForm({
      id: conn.id,
      expectedUpdatedAt: conn.updatedAt,
      name: conn.name,
      mode: conn.mode,
      baseUrl: conn.baseUrl,
      secretSource: conn.secretSource,
      secretEnvName: conn.secretEnvName || 'PICPEAK_PRINT_LAB_',
      outboundSecret: '',
      webhookSecret: '',
    });
  };

  const parsedFormUrl = form ? parseOrigin(form.baseUrl) : { valid: false, protocol: '', origin: '' };
  const baseUrlTrimmed = form?.baseUrl.trim() || '';
  const liveHttpBlocked = Boolean(form && form.mode === 'live' && parsedFormUrl.protocol === 'http:');
  const baseUrlInvalid = Boolean(baseUrlTrimmed && !parsedFormUrl.valid);
  const baseUrlError = liveHttpBlocked
    ? t(
      'printSales.liveHttpsRequiredError',
      'LIVE mode strictly requires https://. Terminate TLS at your reverse proxy (Traefik, Caddy, Nginx, or Cloudflare Tunnel) before connecting.'
    )
    : baseUrlInvalid
      ? t('printSales.baseUrlInvalidError', 'Enter a full http:// or https:// URL without trailing query parameters.')
      : undefined;

  const trimmedEnvPrefix = form?.secretEnvName.trim() || '';
  const envPrefixReady = form?.secretSource !== 'env_ref' || ENV_PREFIX_RE.test(trimmedEnvPrefix);
  const envPrefixError = form?.secretSource === 'env_ref' && trimmedEnvPrefix && trimmedEnvPrefix !== 'PICPEAK_PRINT_LAB_' && !ENV_PREFIX_RE.test(trimmedEnvPrefix)
    ? t('printSales.envPrefixFormatError', 'Use uppercase letters, digits, and underscores starting with PICPEAK_PRINT_LAB_.')
    : undefined;

  const canSubmitForm = Boolean(
    form &&
    form.name.trim() &&
    baseUrlTrimmed &&
    !baseUrlError &&
    envPrefixReady &&
    (form.secretSource === 'env_ref' ||
      Boolean(form.id) ||
      (form.outboundSecret.trim() && form.webhookSecret.trim()))
  );

  const submitForm = async () => {
    if (!form || !canSubmitForm) return;
    setBusy({ id: form.id || 'new', action: 'save' });
    setError('');
    setNotice('');
    try {
      const payload: LabConnectionInput = {
        name: form.name.trim(),
        baseUrl: form.baseUrl.trim().replace(/\/+$/, ''),
        secretSource: form.secretSource,
        ...(form.secretSource === 'env_ref'
          ? { secretEnvName: form.secretEnvName.trim() }
          : {
              ...(form.outboundSecret.trim() ? { outboundSecret: form.outboundSecret.trim() } : {}),
              ...(form.webhookSecret.trim() ? { webhookSecret: form.webhookSecret.trim() } : {}),
            }),
      };
      if (form.id) {
        await printLabConnections.update(form.id, {
          ...payload,
          expectedUpdatedAt: form.expectedUpdatedAt,
        });
        setNotice(t('printSales.connectionUpdated', 'API connection saved.'));
      } else {
        await printLabConnections.create({
          ...payload,
          mode: form.mode,
          contractVersion: '1.0',
        });
        setNotice(
          t(
            'printSales.connectionCreatedNextStep',
            'API connection created. Copy its Connection ID and Webhook URL below if you use inbound push updates, then run Test connection.'
          )
        );
      }
      setForm(null);
      await queryClient.invalidateQueries({ queryKey });
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(null);
    }
  };

  const runAction = async (conn: LabConnection, action: 'disable' | 'reactivate' | 'test') => {
    setBusy({ id: conn.id, action });
    setError('');
    setNotice('');
    try {
      if (action === 'disable') {
        await printLabConnections.disable(conn.id);
        setNotice(t('printSales.connectionDisabled', 'Connection disabled. Existing order history and webhooks remain active.'));
      } else if (action === 'reactivate') {
        await printLabConnections.reactivate(conn.id);
        setNotice(t('printSales.connectionReactivated', 'Connection reactivated.'));
      } else {
        const result = await printLabConnections.test(conn.id);
        setTestFeedback((prev) => ({
          ...prev,
          [conn.id]: {
            status: 'ok',
            capabilities: result.capabilities,
            testedAt: result.connection?.lastTestedAt || new Date().toISOString(),
          },
        }));
        setNotice(
          t('printSales.connectionTestOk', {
            provider: result.capabilities.providerLabel,
            mode: result.capabilities.mode.toUpperCase(),
            defaultValue: 'Read-only capability check passed for {{provider}} ({{mode}}).',
          })
        );
      }
    } catch (err) {
      const message = errorMessage(err);
      if (action === 'test') {
        setTestFeedback((prev) => ({
          ...prev,
          [conn.id]: {
            status: 'error',
            error: message,
            testedAt: new Date().toISOString(),
          },
        }));
      } else {
        setError(message);
      }
    } finally {
      await queryClient.invalidateQueries({ queryKey });
      setBusy(null);
    }
  };

  const formErrorHint = error && form ? getConnectionErrorHint(error, form.mode, t) : null;

  return (
    <section className="rounded-xl border border-line bg-panel p-5 space-y-5">
      <div className="flex flex-col sm:flex-row sm:items-start sm:justify-between gap-3">
        <div className="flex items-start gap-3 min-w-0 flex-1">
          <span
            className="mt-0.5 inline-flex h-9 w-9 flex-shrink-0 items-center justify-center rounded-lg bg-info-soft text-info-text"
            aria-hidden="true"
          >
            <Plug className="w-5 h-5" />
          </span>
          <div className="space-y-1 min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <h2 className="text-base font-semibold text-heading">
                {t('printSales.apiConnectionsTitle', 'API connections (print-lab-connector/v1)')}
              </h2>
              <Badge tone={enabled ? 'info' : 'neutral'} appearance="outline">
                {enabled
                  ? t('printSales.savedImmediately', 'Saved immediately')
                  : t('printSales.flagOffShort', 'Flag off')}
              </Badge>
            </div>
            <p className="text-sm text-muted">
              {t(
                'printSales.apiConnectionsHelp',
                'Studio-managed HTTP connector endpoints for automated lab quotes, explicit releases, and shipment webhooks. Separate from manual labs; secrets are write-only and connection mode (test/live) is locked after creation.'
              )}
            </p>
          </div>
        </div>
        {enabled && canManageConnections && !form && connections.length > 0 && (
          <Button
            type="button"
            variant="secondary"
            size="sm"
            className="self-start flex-shrink-0"
            leftIcon={<Plus className="w-4 h-4" />}
            onClick={() => {
              setError('');
              setNotice('');
              setForm(emptyForm());
            }}
          >
            {t('printSales.addApiConnection', 'Add API connection')}
          </Button>
        )}
      </div>

      {!enabled && (
        <Notice tone="info">
          {t(
            'printSales.apiConnectionsFlagOff',
            'Print Lab API connections are disabled (feature flag printLabApi is off). Manual print fulfilment continues normally.'
          )}
        </Notice>
      )}

      {enabled && !canManageConnections && (
        <Notice tone="neutral">
          {t(
            'printSales.apiConnectionsReadOnly',
            'Only super admins can create, modify, disable, or test API connections and credentials.'
          )}
        </Notice>
      )}

      {notice && (
        <Notice tone="success" size="sm">
          {notice}
        </Notice>
      )}
      {error && (
        <Notice tone="danger" size="sm">
          <p>{error}</p>
          {formErrorHint && <p className="mt-1 text-xs text-muted">{formErrorHint}</p>}
        </Notice>
      )}

      {enabled && (
        <>
          {connectionsQuery.isPending && <Loading />}
          {connectionsQuery.isError && (
            <ErrorState
              size="inline"
              title={t('printSales.connectionsFailed', 'Could not load API connections')}
              message={errorMessage(connectionsQuery.error)}
              onRetry={() => { void connectionsQuery.refetch(); }}
              retrying={connectionsQuery.isFetching}
            />
          )}

          {connectionsQuery.isSuccess && connections.length === 0 && !form && (
            <EmptyState
              size="inline"
              className="rounded-lg border border-dashed border-line bg-subtle"
              icon={<Plug />}
              title={t('printSales.noApiConnectionsTitle', 'No API connections configured yet')}
              description={t(
                'printSales.noApiConnections',
                'Run picpeak-lab-connector --init on your connector host, then paste the printed Base URL, Mode, and Secret Prefix here to verify connectivity.'
              )}
              action={
                canManageConnections ? (
                  <Button
                    type="button"
                    variant="secondary"
                    size="sm"
                    leftIcon={<Plus className="w-4 h-4" />}
                    onClick={() => {
                      setError('');
                      setNotice('');
                      setForm(emptyForm());
                    }}
                  >
                    {t('printSales.addApiConnection', 'Add API connection')}
                  </Button>
                ) : undefined
              }
            />
          )}

          {connections.length > 0 && (
            <div className="space-y-4">
              {connections.map((conn) => {
                const isCardBusy = busy?.id === conn.id;
                const isTesting = isCardBusy && busy?.action === 'test';
                const isToggling = isCardBusy && (busy?.action === 'disable' || busy?.action === 'reactivate');
                const isExpanded = Boolean(expandedMappings[conn.id]);
                const liveFeedback = testFeedback[conn.id];
                const effectiveCaps = liveFeedback?.capabilities ?? conn.capabilities;
                const effectiveTestStatus = liveFeedback?.status ?? conn.lastTestStatus;
                const effectiveTestError = liveFeedback?.status === 'error'
                  ? liveFeedback.error
                  : (liveFeedback?.status === 'ok' ? null : conn.lastTestError);
                const effectiveTestedAt = liveFeedback?.testedAt ?? conn.lastTestedAt;
                const testErrorHint = effectiveTestError
                  ? getConnectionErrorHint(effectiveTestError, conn.mode, t)
                  : null;
                const webhookUrl = buildWebhookUrl(conn.id);

                return (
                  <article
                    key={conn.id}
                    className={`rounded-xl border bg-subtle p-4 space-y-4 ${
                      conn.mode === 'live'
                        ? 'border-danger-line border-l-4 border-l-danger'
                        : 'border-line'
                    }`}
                  >
                    <div className="flex flex-wrap items-start justify-between gap-3">
                      <div className="space-y-1.5 min-w-0">
                        <div className="flex flex-wrap items-center gap-2">
                          <h3 className="text-sm font-semibold text-heading">{conn.name}</h3>
                          <ModeBadge mode={conn.mode} />
                          <Badge dot tone={conn.status === 'active' ? 'success' : 'neutral'}>
                            {conn.status === 'active'
                              ? t('common.active', 'Active')
                              : t('printSales.connectionStatusDisabled', 'Disabled')}
                          </Badge>
                          <Badge tone="neutral" appearance="outline">
                            v{conn.contractVersion}
                          </Badge>
                        </div>
                        <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-muted">
                          <span className="break-all">
                            {t('printSales.endpoint', 'Endpoint')}:{' '}
                            <code className="font-mono text-body">{conn.baseUrl}</code>
                          </span>
                          <span>
                            {t('printSales.secretSource', 'Secrets')}:{' '}
                            <code className="font-mono text-body">
                              {conn.secretSource === 'env_ref'
                                ? conn.secretEnvName || 'env_ref'
                                : t('printSales.encryptedDb', 'Encrypted database')}
                            </code>
                          </span>
                        </div>
                      </div>

                      <div className="flex flex-wrap items-center gap-2">
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          aria-expanded={isExpanded}
                          rightIcon={isExpanded ? <ChevronUp className="w-3.5 h-3.5" /> : <ChevronDown className="w-3.5 h-3.5" />}
                          onClick={() =>
                            setExpandedMappings((prev) => ({ ...prev, [conn.id]: !isExpanded }))
                          }
                        >
                          {isExpanded
                            ? t('printSales.hideMappings', 'Hide mappings')
                            : t('printSales.manageMappings', 'Profile mappings')}
                        </Button>
                        {canManageConnections && (
                          <>
                            <Button
                              type="button"
                              variant="secondary"
                              size="sm"
                              isLoading={isTesting}
                              focusableWhileLoading
                              disabled={isCardBusy && !isTesting}
                              leftIcon={<RefreshCw className="w-3.5 h-3.5" />}
                              onClick={() => runAction(conn, 'test')}
                            >
                              {isTesting
                                ? t('printSales.testingConnection', 'Testing…')
                                : t('printSales.testConnection', 'Test (read-only)')}
                            </Button>
                            <Button
                              type="button"
                              variant="ghost"
                              size="sm"
                              disabled={isCardBusy}
                              onClick={() => startEdit(conn)}
                            >
                              {t('common.edit', 'Edit')}
                            </Button>
                            {conn.status === 'active' ? (
                              <Button
                                type="button"
                                variant="ghost"
                                size="sm"
                                isLoading={isToggling}
                                disabled={isCardBusy && !isToggling}
                                onClick={() => runAction(conn, 'disable')}
                              >
                                {t('printSales.disableConnection', 'Disable')}
                              </Button>
                            ) : (
                              <Button
                                type="button"
                                variant="secondary"
                                size="sm"
                                isLoading={isToggling}
                                disabled={isCardBusy && !isToggling}
                                onClick={() => runAction(conn, 'reactivate')}
                              >
                                {t('printSales.reactivateConnection', 'Reactivate')}
                              </Button>
                            )}
                          </>
                        )}
                      </div>
                    </div>

                    {/* Secret readiness */}
                    <div className="flex flex-wrap items-center gap-2 text-xs">
                      <Badge dot tone={conn.secretStatus.outboundConfigured ? 'success' : 'warning'}>
                        {conn.secretStatus.outboundConfigured
                          ? t('printSales.outboundSecretReady', 'Outbound secret ready')
                          : t('printSales.outboundSecretMissing', 'Outbound secret missing')}
                      </Badge>
                      <Badge dot tone={conn.secretStatus.webhookConfigured ? 'success' : 'warning'}>
                        {conn.secretStatus.webhookConfigured
                          ? t('printSales.webhookSecretReady', 'Webhook secret ready')
                          : t('printSales.webhookSecretMissing', 'Webhook secret missing')}
                      </Badge>
                      {conn.secretStatus.unreadable && (
                        <Badge tone="danger">
                          {t('printSales.secretUnreadable', 'Credentials unreadable — re-enter')}
                        </Badge>
                      )}
                      {conn.secretStatus.missingEnvVars.length > 0 && (
                        <span className="text-warning-text font-mono">
                          {t('printSales.missingEnvVars', {
                            vars: conn.secretStatus.missingEnvVars.join(', '),
                            defaultValue: 'Missing: {{vars}}',
                          })}
                        </span>
                      )}
                    </div>

                    {/* Copy-paste values for picpeak-lab-connector .env */}
                    <div className="rounded-lg border border-line bg-panel p-3 space-y-2">
                      <p className="text-xs font-medium text-heading flex items-center gap-1.5">
                        <Webhook className="w-3.5 h-3.5 text-muted" aria-hidden="true" />
                        {t('printSales.connectorCallbackValues', 'Connector callback settings (for sidecar .env)')}
                      </p>
                      <div className="grid gap-2 md:grid-cols-2">
                        <div className="flex items-center justify-between gap-2 rounded-md bg-inset px-2.5 py-1.5 min-w-0">
                          <div className="min-w-0">
                            <span className="block text-[11px] uppercase tracking-wide text-muted">
                              PICPEAK_CONNECTION_ID
                            </span>
                            <code className="block truncate font-mono text-xs text-heading" title={conn.id}>
                              {conn.id}
                            </code>
                          </div>
                          <CopyValueButton
                            value={conn.id}
                            label={t('printSales.copyConnectionId', 'Copy connection ID')}
                          />
                        </div>
                        <div className="flex items-center justify-between gap-2 rounded-md bg-inset px-2.5 py-1.5 min-w-0">
                          <div className="min-w-0">
                            <span className="block text-[11px] uppercase tracking-wide text-muted">
                              PICPEAK_WEBHOOK_URL
                            </span>
                            <code className="block truncate font-mono text-xs text-heading" title={webhookUrl}>
                              {webhookUrl}
                            </code>
                          </div>
                          <CopyValueButton
                            value={webhookUrl}
                            label={t('printSales.copyWebhookUrl', 'Copy webhook URL')}
                          />
                        </div>
                      </div>
                    </div>

                    {/* Test connection status & capabilities summary */}
                    {isTesting && (
                      <div role="status" className="rounded-lg border border-info-line bg-info-soft px-3 py-2 text-xs text-body">
                        {t(
                          'printSales.testingConnectionStatus',
                          'Checking GET /v1/capabilities (read-only — no orders will be placed)…'
                        )}
                      </div>
                    )}

                    {!isTesting && effectiveTestStatus === 'ok' && (
                      <div className="rounded-lg border border-success-line bg-panel p-3 space-y-2">
                        <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                          <span className="inline-flex items-center gap-1.5 font-medium text-success-text">
                            <CheckCircle2 className="w-4 h-4 flex-shrink-0" aria-hidden="true" />
                            {effectiveCaps?.providerLabel
                              ? t('printSales.testVerifiedWithProvider', {
                                provider: effectiveCaps.providerLabel,
                                defaultValue: 'Capability check passed · {{provider}}',
                              })
                              : t('printSales.testVerified', 'Capability check passed')}
                          </span>
                          <span className="text-muted">
                            {effectiveTestedAt ? formatDateTime(effectiveTestedAt) : '—'}
                            {conn.lastConformanceVersion ? ` · v${conn.lastConformanceVersion}` : ''}
                          </span>
                        </div>
                        {effectiveCaps?.capabilities && (
                          <div className="flex flex-wrap items-center gap-1.5">
                            <Badge tone={effectiveCaps.capabilities.quote ? 'success' : 'neutral'} appearance="outline">
                              {effectiveCaps.capabilities.quote
                                ? t('printSales.capQuotesSupported', 'Quotes: yes')
                                : t('printSales.capQuotesUnsupported', 'Quotes: no')}
                            </Badge>
                            <Badge tone={effectiveCaps.capabilities.cancel ? 'success' : 'neutral'} appearance="outline">
                              {effectiveCaps.capabilities.cancel
                                ? t('printSales.capCancelSupported', 'Cancel: yes')
                                : t('printSales.capCancelUnsupported', 'Cancel: no')}
                            </Badge>
                            <Badge tone={effectiveCaps.capabilities.statusPoll ? 'success' : 'neutral'} appearance="outline">
                              {effectiveCaps.capabilities.statusPoll
                                ? t('printSales.capPollSupported', 'Status poll: yes')
                                : t('printSales.capPollUnsupported', 'Status poll: no')}
                            </Badge>
                            {effectiveCaps.capabilities.formats && effectiveCaps.capabilities.formats.length > 0 && (
                              <Badge tone="neutral" appearance="outline">
                                {t('printSales.capFormats', {
                                  formats: effectiveCaps.capabilities.formats.join(', ').toUpperCase(),
                                  defaultValue: 'Formats: {{formats}}',
                                })}
                              </Badge>
                            )}
                            {effectiveCaps.capabilities.colourSpaces && effectiveCaps.capabilities.colourSpaces.length > 0 && (
                              <Badge tone="neutral" appearance="outline">
                                {t('printSales.capColours', {
                                  spaces: effectiveCaps.capabilities.colourSpaces.join(', '),
                                  defaultValue: 'Colour: {{spaces}}',
                                })}
                              </Badge>
                            )}
                          </div>
                        )}
                      </div>
                    )}

                    {!isTesting && effectiveTestStatus && effectiveTestStatus !== 'ok' && (
                      <Notice
                        tone="danger"
                        size="sm"
                        title={t('printSales.testFailedTitle', {
                          date: effectiveTestedAt ? formatDateTime(effectiveTestedAt) : '—',
                          defaultValue: 'Last capability check failed ({{date}})',
                        })}
                      >
                        <p className="break-words">{effectiveTestError || effectiveTestStatus}</p>
                        {testErrorHint && (
                          <p className="mt-1 text-xs text-muted">{testErrorHint}</p>
                        )}
                      </Notice>
                    )}

                    {isExpanded && (
                      <ProfileMappingsEditor
                        connectionId={conn.id}
                        profiles={profiles}
                        canManage={canManageMappings}
                      />
                    )}
                  </article>
                );
              })}
            </div>
          )}

          {canManageConnections && form && (
            <fieldset
              disabled={busy !== null}
              className="rounded-xl border border-line bg-subtle p-5 space-y-5"
            >
              <legend className="sr-only">
                {form.id
                  ? t('printSales.editConnection', 'Edit API connection')
                  : t('printSales.addConnection', 'Add API connection')}
              </legend>

              <div className="space-y-1">
                <h3 className="text-sm font-semibold text-heading">
                  {form.id
                    ? t('printSales.editConnection', 'Edit API connection')
                    : t('printSales.addConnection', 'Add API connection')}
                </h3>
                <p className="text-xs text-muted">
                  {t(
                    'printSales.initCopyPasteGuide',
                    'Paste the Name, Mode, Base URL, Secret Source, and Secret Prefix printed by picpeak-lab-connector --init.'
                  )}
                </p>
              </div>

              {/* Step 1: Mode (unmistakable two-tile radio picker on create; locked badge on edit) */}
              <div className="space-y-2">
                <span className="block text-sm font-medium text-body">
                  {t('printSales.connectionMode', 'Mode (immutable after creation)')}
                </span>
                {form.id ? (
                  <div className="flex flex-wrap items-center gap-2 rounded-lg border border-line bg-panel px-3 py-2 text-xs text-muted">
                    <Lock className="w-3.5 h-3.5 flex-shrink-0" aria-hidden="true" />
                    <ModeBadge mode={form.mode} />
                    <span>
                      {t(
                        'printSales.modeLockedNote',
                        'Connection mode cannot be changed after creation. Create a separate connection for the other mode.'
                      )}
                    </span>
                  </div>
                ) : (
                  <div
                    role="radiogroup"
                    aria-label={t('printSales.connectionMode', 'Mode (immutable after creation)')}
                    className="grid gap-3 sm:grid-cols-2"
                  >
                    <button
                      type="button"
                      role="radio"
                      aria-checked={form.mode === 'test'}
                      onClick={() => setForm({ ...form, mode: 'test' })}
                      className={`text-left rounded-lg border-2 p-3 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent ${
                        form.mode === 'test'
                          ? 'border-info-line bg-info-soft'
                          : 'border-line bg-panel hover:bg-hover-soft'
                      }`}
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="inline-flex items-center gap-1.5 text-sm font-semibold text-heading">
                          <FlaskConical className="w-4 h-4 text-info-text" aria-hidden="true" />
                          {t('printSales.modeTestOptionTitle', 'TEST (Sandbox)')}
                        </span>
                        <Badge tone="info" caps>TEST</Badge>
                      </div>
                      <p className="mt-1 text-xs text-muted">
                        {t(
                          'printSales.modeTestOptionDesc',
                          'Recommended first. Verifies quotes, releases, and webhooks without real lab charges. Allows http:// LAN/Docker hosts via INTEGRATION_PRIVATE_ORIGINS.'
                        )}
                      </p>
                    </button>

                    <button
                      type="button"
                      role="radio"
                      aria-checked={form.mode === 'live'}
                      onClick={() => setForm({ ...form, mode: 'live' })}
                      className={`text-left rounded-lg border-2 p-3 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent ${
                        form.mode === 'live'
                          ? 'border-danger-line bg-danger-soft'
                          : 'border-line bg-panel hover:bg-hover-soft'
                      }`}
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="inline-flex items-center gap-1.5 text-sm font-semibold text-heading">
                          <ShieldAlert className="w-4 h-4 text-danger-text" aria-hidden="true" />
                          {t('printSales.modeLiveOptionTitle', 'LIVE (Billable)')}
                        </span>
                        <Badge tone="danger" caps>LIVE</Badge>
                      </div>
                      <p className="mt-1 text-xs text-muted">
                        {t(
                          'printSales.modeLiveOptionDesc',
                          'Places real, paid print orders at your lab. Strictly requires https:// behind a reverse proxy. Cannot be switched back to TEST.'
                        )}
                      </p>
                    </button>
                  </div>
                )}

                {!form.id && form.mode === 'live' && (
                  <Notice
                    tone="warning"
                    size="sm"
                    title={t('printSales.liveGuardTitle', 'Live connection guardrail')}
                  >
                    {t(
                      'printSales.liveGuardBody',
                      'Orders released through a LIVE connection create billable production orders. Verify your mappings and sample print using a TEST connection first.'
                    )}
                  </Notice>
                )}
              </div>

              {/* Step 2: Name & Base URL */}
              <div className="grid gap-4 sm:grid-cols-2">
                <Input
                  label={t('printSales.connectionName', 'Connection name')}
                  placeholder={
                    form.mode === 'live'
                      ? t('printSales.connectionNamePlaceholderLive', 'e.g. Studio Print Lab (live)')
                      : t('printSales.connectionNamePlaceholderTest', 'e.g. Studio Print Lab (test)')
                  }
                  maxLength={120}
                  value={form.name}
                  onChange={(e) => setForm({ ...form, name: e.target.value })}
                />
                <Input
                  label={t('printSales.connectorBaseUrl', 'Connector base URL')}
                  maxLength={512}
                  placeholder={
                    form.mode === 'live'
                      ? 'https://lab-connector.yourdomain.com'
                      : 'http://picpeak-lab-connector:8080'
                  }
                  value={form.baseUrl}
                  error={baseUrlError}
                  helperText={
                    form.mode === 'live'
                      ? t(
                        'printSales.liveHttpsHelper',
                        'LIVE mode requires https:// terminated by a reverse proxy (Traefik, Caddy, Nginx, or Cloudflare Tunnel).'
                      )
                      : t(
                        'printSales.testPrivateOriginHelper',
                        'For self-hosted http:// LAN or Docker hosts, allowlist this exact origin in PicPeak’s INTEGRATION_PRIVATE_ORIGINS backend env var.'
                      )
                  }
                  onChange={(e) => setForm({ ...form, baseUrl: e.target.value })}
                />
              </div>

              {form.mode === 'test' && parsedFormUrl.valid && parsedFormUrl.protocol === 'http:' && (
                <Notice tone="info" size="sm">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="text-xs">
                      {t(
                        'printSales.privateOriginSnippetHint',
                        'Add this to your PicPeak backend environment so SSRF protection allows this LAN/Docker host:'
                      )}{' '}
                      <code className="font-mono text-heading">
                        INTEGRATION_PRIVATE_ORIGINS={parsedFormUrl.origin}
                      </code>
                    </span>
                    <CopyValueButton
                      value={`INTEGRATION_PRIVATE_ORIGINS=${parsedFormUrl.origin}`}
                      label={t('printSales.copyPrivateOriginsEnv', 'Copy INTEGRATION_PRIVATE_ORIGINS line')}
                    />
                  </div>
                </Notice>
              )}

              {/* Step 3: Secret Source & Credentials */}
              <div className="space-y-3">
                <span className="block text-sm font-medium text-body">
                  {t('printSales.secretSourceLabel', 'Secret storage')}
                </span>
                <div
                  role="radiogroup"
                  aria-label={t('printSales.secretSourceLabel', 'Secret storage')}
                  className="grid gap-3 sm:grid-cols-2"
                >
                  <button
                    type="button"
                    role="radio"
                    aria-checked={form.secretSource === 'env_ref'}
                    onClick={() => setForm({ ...form, secretSource: 'env_ref' })}
                    className={`text-left rounded-lg border-2 p-3 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent ${
                      form.secretSource === 'env_ref'
                        ? 'border-accent bg-panel'
                        : 'border-line bg-panel hover:bg-hover-soft'
                    }`}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="inline-flex items-center gap-1.5 text-sm font-medium text-heading">
                        <KeyRound className="w-4 h-4 text-muted" aria-hidden="true" />
                        {t('printSales.secretSourceEnvShort', 'Environment reference')}
                      </span>
                      <Badge tone="success" appearance="outline">
                        {t('common.recommended', 'Recommended')}
                      </Badge>
                    </div>
                    <p className="mt-1 text-xs text-muted">
                      {t(
                        'printSales.secretSourceEnvDesc',
                        'Matches --init (env_ref). Reads <PREFIX>_OUTBOUND and <PREFIX>_WEBHOOK from backend env vars; no secrets stored in DB.'
                      )}
                    </p>
                  </button>

                  <button
                    type="button"
                    role="radio"
                    aria-checked={form.secretSource === 'encrypted_db'}
                    onClick={() => setForm({ ...form, secretSource: 'encrypted_db' })}
                    className={`text-left rounded-lg border-2 p-3 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent ${
                      form.secretSource === 'encrypted_db'
                        ? 'border-accent bg-panel'
                        : 'border-line bg-panel hover:bg-hover-soft'
                    }`}
                  >
                    <span className="inline-flex items-center gap-1.5 text-sm font-medium text-heading">
                      <Lock className="w-4 h-4 text-muted" aria-hidden="true" />
                      {t('printSales.secretSourceDb', 'Encrypted database (AES-256-GCM)')}
                    </span>
                    <p className="mt-1 text-xs text-muted">
                      {t(
                        'printSales.secretSourceDbDesc',
                        'Store write-only secrets encrypted in PicPeak’s database. Stripped automatically from portable backups.'
                      )}
                    </p>
                  </button>
                </div>

                {form.secretSource === 'env_ref' ? (
                  <div className="space-y-2">
                    <Input
                      label={t('printSales.secretEnvName', 'Secret prefix (environment variable prefix)')}
                      maxLength={128}
                      placeholder="PICPEAK_PRINT_LAB_STUDIO_TEST"
                      value={form.secretEnvName}
                      error={envPrefixError}
                      className="font-mono text-sm"
                      helperText={t(
                        'printSales.secretEnvHelper',
                        'Paste the Secret Prefix from picpeak-lab-connector --init. PicPeak reads two distinct variables using this prefix:'
                      )}
                      onChange={(e) => setForm({ ...form, secretEnvName: e.target.value.toUpperCase() })}
                    />
                    {trimmedEnvPrefix && (
                      <div className="flex flex-wrap gap-2 text-xs font-mono text-muted">
                        <code className="rounded bg-inset px-2 py-0.5 text-body">
                          {trimmedEnvPrefix}_OUTBOUND
                        </code>
                        <code className="rounded bg-inset px-2 py-0.5 text-body">
                          {trimmedEnvPrefix}_WEBHOOK
                        </code>
                      </div>
                    )}
                  </div>
                ) : (
                  <div className="grid gap-4 sm:grid-cols-2">
                    <Input
                      type="password"
                      autoComplete="new-password"
                      label={
                        form.id
                          ? t('printSales.outboundSecretRotate', 'Outbound secret (leave blank to keep)')
                          : t('printSales.outboundSecret', 'Outbound secret (write-only)')
                      }
                      maxLength={512}
                      value={form.outboundSecret}
                      onChange={(e) => setForm({ ...form, outboundSecret: e.target.value })}
                    />
                    <Input
                      type="password"
                      autoComplete="new-password"
                      label={
                        form.id
                          ? t('printSales.webhookSecretRotate', 'Webhook secret (leave blank to keep)')
                          : t('printSales.webhookSecret', 'Webhook secret (write-only)')
                      }
                      maxLength={512}
                      value={form.webhookSecret}
                      onChange={(e) => setForm({ ...form, webhookSecret: e.target.value })}
                    />
                  </div>
                )}
              </div>

              {/* Step 4: Webhook URL hint / copy */}
              <div className="rounded-lg border border-line bg-panel p-3 text-xs text-muted space-y-1">
                <p className="font-medium text-heading">
                  {t('printSales.webhookUrlHeading', 'Inbound webhook callback URL')}
                </p>
                {form.id ? (
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <code className="font-mono text-body break-all">{buildWebhookUrl(form.id)}</code>
                    <CopyValueButton
                      value={buildWebhookUrl(form.id)}
                      label={t('printSales.copyWebhookUrl', 'Copy webhook URL')}
                    />
                  </div>
                ) : (
                  <p>
                    {t(
                      'printSales.webhookUrlAfterCreate',
                      'After creating this connection, copy its Connection ID and exact Webhook URL (/api/print-sales/connectors/<id>/events) into your connector’s .env if you enable inbound push updates.'
                    )}
                  </p>
                )}
              </div>

              <div className="flex flex-wrap items-center justify-end gap-2 pt-2 border-t border-line-faint">
                <Button type="button" variant="ghost" onClick={() => setForm(null)}>
                  {t('common.cancel', 'Cancel')}
                </Button>
                <Button
                  type="button"
                  variant={form.mode === 'live' && !form.id ? 'danger' : 'primary'}
                  isLoading={busy?.action === 'save'}
                  disabled={!canSubmitForm}
                  onClick={submitForm}
                >
                  {form.id
                    ? t('printSales.saveConnection', 'Save connection')
                    : form.mode === 'live'
                      ? t('printSales.createLiveConnection', 'Create LIVE connection')
                      : t('printSales.createConnection', 'Create connection')}
                </Button>
              </div>
            </fieldset>
          )}
        </>
      )}
    </section>
  );
}
