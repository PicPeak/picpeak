import { useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { Badge, Button, ErrorState, Input, Loading, Notice } from '../../components/common';
import { useLocalizedDate } from '../../hooks/useLocalizedDate';
import { errorMessage } from '../album-products/model';
import { ProfileMappingsEditor } from './ProfileMappingsEditor';
import {
  printLabConnections,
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
  const [busyId, setBusyId] = useState<string | null>(null);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [expandedMappings, setExpandedMappings] = useState<Record<string, boolean>>({});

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

  const submitForm = async () => {
    if (!form) return;
    setBusyId(form.id || 'new');
    setError('');
    setNotice('');
    try {
      const payload: LabConnectionInput = {
        name: form.name.trim(),
        baseUrl: form.baseUrl.trim(),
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
        setNotice(t('printSales.connectionCreated', 'API connection created.'));
      }
      setForm(null);
      await queryClient.invalidateQueries({ queryKey });
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusyId(null);
    }
  };

  const runAction = async (id: string, action: 'disable' | 'reactivate' | 'test') => {
    setBusyId(id);
    setError('');
    setNotice('');
    try {
      if (action === 'disable') {
        await printLabConnections.disable(id);
        setNotice(t('printSales.connectionDisabled', 'Connection disabled. Existing order history is preserved.'));
      } else if (action === 'reactivate') {
        await printLabConnections.reactivate(id);
        setNotice(t('printSales.connectionReactivated', 'Connection reactivated.'));
      } else {
        const result = await printLabConnections.test(id);
        setNotice(
          t(
            'printSales.connectionTestOk',
            'Read-only capability check passed for {{provider}} ({{mode}}).',
            { provider: result.capabilities.providerLabel, mode: result.capabilities.mode.toUpperCase() }
          )
        );
      }
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      await queryClient.invalidateQueries({ queryKey });
      setBusyId(null);
    }
  };

  return (
    <section className="rounded-lg border border-line p-4 space-y-4">
      <div className="space-y-1">
        <h2 className="text-lg font-semibold">
          {t('printSales.apiConnectionsTitle', 'API connections (print-lab-connector/v1)')}
        </h2>
        <p className="text-sm text-muted">
          {t(
            'printSales.apiConnectionsHelp',
            'Studio-managed HTTP connector endpoints for automated lab quotes and submissions. Separate from manual labs; secrets are write-only and never returned to the browser. Connection mode (test/live) is immutable after creation.'
          )}
        </p>
      </div>

      {!enabled && (
        <Notice>
          {t(
            'printSales.apiConnectionsFlagOff',
            'Print Lab API connections are disabled (feature flag printLabApi is off). Manual print fulfilment continues normally.'
          )}
        </Notice>
      )}

      {enabled && !canManageConnections && (
        <Notice>
          {t(
            'printSales.apiConnectionsReadOnly',
            'Only super admins can create, modify, disable, or test API connections and credentials.'
          )}
        </Notice>
      )}

      {notice && <p role="status" className="text-sm text-success-text">{notice}</p>}
      {error && <Notice tone="danger">{error}</Notice>}

      {enabled && (
        <>
          {connectionsQuery.isPending && <Loading />}
          {connectionsQuery.isError && (
            <ErrorState
              size="inline"
              title={t('printSales.connectionsFailed', 'Could not load API connections')}
              message={errorMessage(connectionsQuery.error)}
              onRetry={() => { void connectionsQuery.refetch(); }}
            />
          )}

          {connectionsQuery.isSuccess && connections.length === 0 && !form && (
            <p className="text-sm text-muted">
              {t('printSales.noApiConnections', 'No API connections configured yet.')}
            </p>
          )}

          <div className="space-y-3">
            {connections.map((conn) => {
              const isBusy = busyId === conn.id;
              const isExpanded = Boolean(expandedMappings[conn.id]);
              return (
                <article key={conn.id} className="rounded-md border border-line p-3 space-y-3">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-semibold">{conn.name}</span>
                      <Badge tone={conn.mode === 'live' ? 'danger' : 'info'}>
                        {conn.mode.toUpperCase()}
                      </Badge>
                      <Badge tone={conn.status === 'active' ? 'success' : 'neutral'}>
                        {conn.status === 'active'
                          ? t('common.active', 'Active')
                          : t('printSales.connectionStatusDisabled', 'Disabled')}
                      </Badge>
                      <Badge tone="neutral">v{conn.contractVersion}</Badge>
                    </div>
                    <div className="flex flex-wrap gap-2">
                      <Button
                        variant="ghost"
                        size="sm"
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
                            variant="secondary"
                            size="sm"
                            disabled={isBusy}
                            onClick={() => runAction(conn.id, 'test')}
                          >
                            {t('printSales.testConnection', 'Test (read-only)')}
                          </Button>
                          <Button
                            variant="ghost"
                            size="sm"
                            disabled={isBusy}
                            onClick={() => startEdit(conn)}
                          >
                            {t('common.edit', 'Edit')}
                          </Button>
                          {conn.status === 'active' ? (
                            <Button
                              variant="ghost"
                              size="sm"
                              disabled={isBusy}
                              onClick={() => runAction(conn.id, 'disable')}
                            >
                              {t('printSales.disableConnection', 'Disable')}
                            </Button>
                          ) : (
                            <Button
                              variant="secondary"
                              size="sm"
                              disabled={isBusy}
                              onClick={() => runAction(conn.id, 'reactivate')}
                            >
                              {t('printSales.reactivateConnection', 'Reactivate')}
                            </Button>
                          )}
                        </>
                      )}
                    </div>
                  </div>

                  <p className="text-xs text-muted break-all">
                    {t('printSales.endpoint', 'Endpoint')}: <code>{conn.baseUrl}</code> ·{' '}
                    {t('printSales.secretSource', 'Secrets')}:{' '}
                    <code>
                      {conn.secretSource === 'env_ref'
                        ? conn.secretEnvName || 'env_ref'
                        : t('printSales.encryptedDb', 'Encrypted database')}
                    </code>
                  </p>

                  <div className="flex flex-wrap gap-2 text-xs">
                    <Badge tone={conn.secretStatus.outboundConfigured ? 'success' : 'warning'}>
                      {conn.secretStatus.outboundConfigured
                        ? t('printSales.outboundSecretReady', 'Outbound secret ready')
                        : t('printSales.outboundSecretMissing', 'Outbound secret missing')}
                    </Badge>
                    <Badge tone={conn.secretStatus.webhookConfigured ? 'success' : 'warning'}>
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
                      <span className="text-warning-text">
                        {t('printSales.missingEnvVars', 'Missing: {{vars}}', {
                          vars: conn.secretStatus.missingEnvVars.join(', '),
                        })}
                      </span>
                    )}
                  </div>

                  {(conn.lastTestedAt || conn.lastTestStatus) && (
                    <p className="text-xs text-muted">
                      {t('printSales.lastTest', 'Last test')}:{' '}
                      {conn.lastTestedAt ? formatDateTime(conn.lastTestedAt) : '—'} ·{' '}
                      <span className={conn.lastTestStatus === 'ok' ? 'text-success-text' : 'text-danger-text'}>
                        {conn.lastTestStatus}
                      </span>
                      {conn.lastConformanceVersion ? ` · ${conn.lastConformanceVersion}` : ''}
                      {conn.lastTestError ? ` — ${conn.lastTestError}` : ''}
                    </p>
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

          {canManageConnections && form && (
            <fieldset disabled={busyId !== null} className="rounded-md border border-line p-4 space-y-3">
              <legend className="text-sm font-semibold">
                {form.id
                  ? t('printSales.editConnection', 'Edit API connection')
                  : t('printSales.addConnection', 'Add API connection')}
              </legend>
              <div className="grid gap-3 sm:grid-cols-2">
                <Input
                  label={t('printSales.connectionName', 'Connection name')}
                  maxLength={120}
                  value={form.name}
                  onChange={(e) => setForm({ ...form, name: e.target.value })}
                />
                <label className="block text-sm">
                  {t('printSales.connectionMode', 'Mode (immutable after creation)')}
                  <select
                    className="input w-full"
                    value={form.mode}
                    disabled={Boolean(form.id)}
                    onChange={(e) =>
                      setForm({ ...form, mode: e.target.value === 'live' ? 'live' : 'test' })
                    }
                  >
                    <option value="test">TEST</option>
                    <option value="live">LIVE</option>
                  </select>
                </label>
                <Input
                  label={t('printSales.connectorBaseUrl', 'Connector base URL')}
                  maxLength={512}
                  placeholder="https://connector.studio.example"
                  value={form.baseUrl}
                  onChange={(e) => setForm({ ...form, baseUrl: e.target.value })}
                />
                <label className="block text-sm">
                  {t('printSales.secretSourceLabel', 'Secret storage')}
                  <select
                    className="input w-full"
                    value={form.secretSource}
                    onChange={(e) =>
                      setForm({
                        ...form,
                        secretSource:
                          e.target.value === 'encrypted_db' ? 'encrypted_db' : 'env_ref',
                      })
                    }
                  >
                    <option value="env_ref">
                      {t('printSales.secretSourceEnv', 'Environment reference (PICPEAK_PRINT_LAB_*)')}
                    </option>
                    <option value="encrypted_db">
                      {t('printSales.secretSourceDb', 'Encrypted database (AES-256-GCM)')}
                    </option>
                  </select>
                </label>
              </div>

              {form.secretSource === 'env_ref' ? (
                <Input
                  label={t('printSales.secretEnvName', 'Environment variable prefix (reads _OUTBOUND and _WEBHOOK)')}
                  maxLength={128}
                  placeholder="PICPEAK_PRINT_LAB_SANDBOX"
                  value={form.secretEnvName}
                  onChange={(e) => setForm({ ...form, secretEnvName: e.target.value })}
                />
              ) : (
                <div className="grid gap-3 sm:grid-cols-2">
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

              <div className="flex gap-2 justify-end">
                <Button variant="ghost" onClick={() => setForm(null)}>
                  {t('common.cancel', 'Cancel')}
                </Button>
                <Button
                  disabled={!form.name.trim() || !form.baseUrl.trim()}
                  onClick={submitForm}
                >
                  {form.id
                    ? t('printSales.saveConnection', 'Save connection')
                    : t('printSales.createConnection', 'Create connection')}
                </Button>
              </div>
            </fieldset>
          )}

          {canManageConnections && !form && (
            <Button variant="secondary" onClick={() => setForm(emptyForm())}>
              {t('printSales.addApiConnection', 'Add API connection')}
            </Button>
          )}
        </>
      )}
    </section>
  );
}
