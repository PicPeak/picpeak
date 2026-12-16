/**
 * CRM → Bookings → Calendars tab (#2405).
 *
 * Connects external calendars for real-time availability conflict checks and
 * automatic two-way booking write-back:
 *   - Google Calendar (OAuth 2.0, Calendar API v3)
 *   - Microsoft 365 / Outlook (OAuth 2.0, Microsoft Graph v1.0)
 *   - CalDAV (Apple iCloud, Fastmail, Nextcloud, Radicale, Baïkal, Mailbox.org, Synology, etc.)
 *   - iCal URL (.ics / webcal:// read-only subscription feeds)
 */
import React, { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { toast } from 'react-toastify';
import { Calendar, RefreshCw, Trash2, AlertCircle, CheckCircle2, Copy, ExternalLink, Settings2 } from 'lucide-react';
import { Button, Card, Loading, Notice } from '../../components/common';
import { PermissionGate } from '../../components/admin/PermissionGate';
import {
  bookingService,
  type CalendarConnection,
  type CalendarProviderId,
  type OAuthCalendarProviderId,
  type OAuthProviderConfig,
  type WriteBackMode,
} from '../../services/booking.service';
import { useStudioTime } from './useStudioTime';
import { apiErrorText } from '../../utils/apiErrorText';

const inputCls = 'w-full px-3 py-2 rounded-md border border-line-strong bg-panel text-heading text-sm focus:outline-none focus-visible:ring-2 focus-visible:ring-accent focus-visible:ring-offset-2 focus-visible:ring-offset-panel';
const labelCls = 'block text-sm font-medium text-body mb-1';

const PRESET_HINTS = [
  { label: 'Apple iCloud', url: 'https://caldav.icloud.com/' },
  { label: 'Fastmail', url: 'https://caldav.fastmail.com/' },
  { label: 'Nextcloud', url: 'https://cloud.example.com/remote.php/dav/' },
  { label: 'Radicale / Baïkal', url: 'https://dav.example.com/' },
];

const PROVIDER_LABELS: Record<CalendarProviderId, string> = {
  google: 'Google Calendar',
  microsoft: 'Microsoft 365',
  caldav: 'CalDAV',
  ics: 'iCal URL',
};

interface OAuthPanelProps {
  provider: OAuthCalendarProviderId;
  providerName: string;
  consoleHint: string;
  namePlaceholder: string;
  connectButtonLabel: string;
  config?: OAuthProviderConfig;
  showTenantId?: boolean;
  onConfigSaved: () => void;
  onRedirect: (url: string) => void;
}

const OAuthProviderPanel: React.FC<OAuthPanelProps> = ({
  provider,
  providerName,
  consoleHint,
  namePlaceholder,
  connectButtonLabel,
  config,
  showTenantId = false,
  onConfigSaved,
  onRedirect,
}) => {
  const { t } = useTranslation();
  const configured = Boolean(config?.configured);
  const viaEnv = Boolean(config?.viaEnv);

  const [editingCreds, setEditingCreds] = useState(!configured);
  const [clientId, setClientId] = useState(config?.clientId || '');
  const [clientSecret, setClientSecret] = useState('');
  const [tenantId, setTenantId] = useState(config?.tenantId || 'common');
  const [savingCreds, setSavingCreds] = useState(false);

  const [connForm, setConnForm] = useState({
    name: '',
    writeBackMode: 'accepted' as WriteBackMode,
    failClosed: true,
  });
  const [startingOAuth, setStartingOAuth] = useState(false);

  useEffect(() => {
    setClientId(config?.clientId || '');
    if (config?.tenantId) setTenantId(config.tenantId);
    if (config?.configured) setEditingCreds(false);
    else setEditingCreds(true);
  }, [config?.clientId, config?.configured, config?.tenantId]);

  const copyRedirectUri = async () => {
    if (!config?.redirectUri) return;
    try {
      await navigator.clipboard?.writeText(config.redirectUri);
      toast.success(t('booking.admin.calendars.oauth.redirectCopied', 'Redirect URI copied.'));
    } catch {
      toast.info(config.redirectUri);
    }
  };

  const saveCredentials = async (e: React.FormEvent) => {
    e.preventDefault();
    setSavingCreds(true);
    try {
      await bookingService.saveOAuthConfig(provider, {
        clientId: clientId.trim(),
        ...(clientSecret.trim() ? { clientSecret: clientSecret.trim() } : {}),
        ...(showTenantId ? { tenantId: tenantId.trim() || 'common' } : {}),
      });
      setClientSecret('');
      setEditingCreds(false);
      toast.success(t('booking.admin.calendars.oauth.credsSaved', '{{provider}} OAuth credentials saved.', { provider: providerName }));
      onConfigSaved();
    } catch (err) {
      toast.error(apiErrorText(err));
    } finally {
      setSavingCreds(false);
    }
  };

  const startConnect = async (e: React.FormEvent) => {
    e.preventDefault();
    setStartingOAuth(true);
    try {
      const { authUrl } = await bookingService.startOAuthConnect(provider, {
        name: connForm.name.trim() || undefined,
        failClosed: connForm.failClosed,
        writeBackMode: connForm.writeBackMode,
      });
      onRedirect(authUrl);
    } catch (err) {
      toast.error(apiErrorText(err));
      setStartingOAuth(false);
    }
  };

  return (
    <div className="space-y-4">
      <p className="text-xs text-muted">{consoleHint}</p>

      {config?.redirectUri && (
        <div className="rounded-md border border-line bg-shell p-3">
          <div className="text-xs font-medium text-body mb-1">
            {t('booking.admin.calendars.oauth.redirectUriLabel', 'Authorized redirect URI')}
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <code className="flex-1 min-w-0 truncate rounded bg-panel px-2 py-1 text-xs text-heading border border-line-faint">
              {config.redirectUri}
            </code>
            <Button type="button" variant="outline" size="sm" onClick={copyRedirectUri}>
              <Copy className="w-3.5 h-3.5 mr-1" />
              {t('common.copy', 'Copy')}
            </Button>
          </div>
        </div>
      )}

      {viaEnv ? (
        <div className="rounded-md border border-line-faint bg-shell px-3 py-2 text-xs text-body flex items-center gap-2">
          <CheckCircle2 className="w-4 h-4 text-success-text shrink-0" />
          <span>
            {t(
              'booking.admin.calendars.oauth.configuredViaEnv',
              '{{provider}} OAuth credentials are configured via server environment variables.',
              { provider: providerName },
            )}
          </span>
        </div>
      ) : configured && !editingCreds ? (
        <div className="rounded-md border border-line-faint bg-shell px-3 py-2 text-xs text-body flex flex-wrap items-center justify-between gap-2">
          <span className="inline-flex items-center gap-2">
            <CheckCircle2 className="w-4 h-4 text-success-text shrink-0" />
            <span>
              {t('booking.admin.calendars.oauth.configuredBadge', '{{provider}} OAuth app configured', { provider: providerName })}
              {config?.clientId ? ` (${config.clientId.slice(0, 24)}${config.clientId.length > 24 ? '…' : ''})` : ''}
            </span>
          </span>
          <Button type="button" variant="outline" size="sm" onClick={() => setEditingCreds(true)}>
            <Settings2 className="w-3.5 h-3.5 mr-1" />
            {t('booking.admin.calendars.oauth.editCreds', 'Edit OAuth credentials')}
          </Button>
        </div>
      ) : (
        <form onSubmit={saveCredentials} className="space-y-3 rounded-md border border-line p-3">
          <div className="text-sm font-medium text-heading">
            {t('booking.admin.calendars.oauth.setupTitle', '{{provider}} OAuth app credentials', { provider: providerName })}
          </div>
          <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
            <div>
              <label htmlFor={`oauth-${provider}-client-id`} className={labelCls}>
                {t('booking.admin.calendars.oauth.clientId', 'Client ID')}
              </label>
              <input
                id={`oauth-${provider}-client-id`}
                required
                className={inputCls}
                value={clientId}
                onChange={(e) => setClientId(e.target.value)}
                placeholder={provider === 'google' ? '1234567890-xxxx.apps.googleusercontent.com' : '00000000-0000-0000-0000-000000000000'}
              />
            </div>
            <div>
              <label htmlFor={`oauth-${provider}-client-secret`} className={labelCls}>
                {t('booking.admin.calendars.oauth.clientSecret', 'Client secret')}
              </label>
              <input
                id={`oauth-${provider}-client-secret`}
                type="password"
                required={!configured}
                className={inputCls}
                value={clientSecret}
                onChange={(e) => setClientSecret(e.target.value)}
                placeholder={
                  configured
                    ? (t('booking.admin.calendars.oauth.keepSecretPlaceholder', 'Leave blank to keep saved secret') as string)
                    : ''
                }
              />
            </div>
            {showTenantId && (
              <div>
                <label htmlFor={`oauth-${provider}-tenant-id`} className={labelCls}>
                  {t('booking.admin.calendars.oauth.tenantId', 'Tenant ID (optional)')}
                </label>
                <input
                  id={`oauth-${provider}-tenant-id`}
                  className={inputCls}
                  value={tenantId}
                  onChange={(e) => setTenantId(e.target.value)}
                  placeholder="common"
                />
              </div>
            )}
          </div>
          <div className="flex justify-end gap-2">
            {configured && (
              <Button type="button" variant="outline" size="sm" onClick={() => setEditingCreds(false)}>
                {t('common.cancel', 'Cancel')}
              </Button>
            )}
            <Button
              type="submit"
              size="sm"
              disabled={savingCreds || !clientId.trim() || (!configured && !clientSecret.trim())}
            >
              {savingCreds
                ? t('common.saving', 'Saving…')
                : t('booking.admin.calendars.oauth.saveCreds', 'Save OAuth credentials')}
            </Button>
          </div>
        </form>
      )}

      <form onSubmit={startConnect} className="space-y-3 border-t border-line-faint pt-3">
        <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
          <div>
            <label htmlFor={`oauth-${provider}-label`} className={labelCls}>
              {t('booking.admin.calendars.fieldNameOptional', 'Label (optional)')}
            </label>
            <input
              id={`oauth-${provider}-label`}
              maxLength={120}
              className={inputCls}
              placeholder={namePlaceholder}
              value={connForm.name}
              onChange={(e) => setConnForm({ ...connForm, name: e.target.value })}
            />
          </div>
          <div>
            <label htmlFor={`oauth-${provider}-write-mode`} className={labelCls}>
              {t('booking.admin.calendars.writeBackMode', 'Write PicPeak bookings back')}
            </label>
            <select
              id={`oauth-${provider}-write-mode`}
              className={inputCls}
              value={connForm.writeBackMode}
              onChange={(e) => setConnForm({ ...connForm, writeBackMode: e.target.value as WriteBackMode })}
            >
              <option value="accepted">
                {t('booking.admin.calendars.modeAccepted', 'When a booking is accepted')}
              </option>
              <option value="pending">
                {t('booking.admin.calendars.modePending', 'On tentative holds and accepted bookings')}
              </option>
              <option value="off">
                {t('booking.admin.calendars.modeOff', 'Off (check conflicts only)')}
              </option>
            </select>
          </div>
        </div>
        <label className="inline-flex items-center gap-2 text-sm text-body cursor-pointer">
          <input
            type="checkbox"
            checked={connForm.failClosed}
            onChange={(e) => setConnForm({ ...connForm, failClosed: e.target.checked })}
          />
          {t('booking.admin.calendars.failClosed', 'Block slots if this calendar is unreachable')}
        </label>
        <div className="flex justify-end pt-1">
          <Button type="submit" disabled={!configured || startingOAuth}>
            <ExternalLink className="w-4 h-4 mr-1.5" />
            {startingOAuth
              ? t('booking.admin.calendars.oauth.redirecting', 'Redirecting…')
              : connectButtonLabel}
          </Button>
        </div>
      </form>
    </div>
  );
};

export interface BookingCalendarsTabProps {
  timezone: string;
  onRedirect?: (url: string) => void;
}

export const BookingCalendarsTab: React.FC<BookingCalendarsTabProps> = ({
  timezone,
  onRedirect = (url) => window.location.assign(url),
}) => {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const { at } = useStudioTime(timezone);

  const { data: connections = [], isLoading } = useQuery({
    queryKey: ['booking-calendars'],
    queryFn: () => bookingService.listCalendars(),
  });
  const { data: oauthConfigs = {} } = useQuery({
    queryKey: ['booking-calendars-oauth-config'],
    queryFn: () => bookingService.getOAuthConfig(),
  });

  const [providerTab, setProviderTab] = useState<CalendarProviderId>('google');
  const [form, setForm] = useState({
    name: '',
    serverUrl: '',
    username: '',
    password: '',
    allowPrivateNetwork: false,
    failClosed: true,
    writeBackMode: 'accepted' as WriteBackMode,
  });
  const [icsForm, setIcsForm] = useState({
    name: '',
    serverUrl: '',
    allowPrivateNetwork: false,
    failClosed: true,
  });
  const [submitting, setSubmitting] = useState(false);
  const [busyId, setBusyId] = useState<number | null>(null);

  const refreshList = () => qc.invalidateQueries({ queryKey: ['booking-calendars'] });
  const refreshOAuthConfig = () => qc.invalidateQueries({ queryKey: ['booking-calendars-oauth-config'] });

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const params = new URLSearchParams(window.location.search);
    const status = params.get('oauth');
    const error = params.get('oauthError');
    if (!status && !error) return;
    if (status === 'connected') {
      toast.success(t('booking.admin.calendars.connectedToast', 'Calendar connected and verified.'));
      qc.invalidateQueries({ queryKey: ['booking-calendars'] });
    } else if (error) {
      const errorFallbacks: Record<string, string> = {
        denied: 'Calendar authorization was cancelled.',
        state_invalid: 'OAuth session could not be verified. Please try connecting again.',
        state_expired: 'OAuth authorization session expired. Please try connecting again.',
        state_reused: 'OAuth session was already used. Please try connecting again.',
        browser_mismatch: 'OAuth callback did not match the browser session that started the connection.',
        not_configured: 'Calendar OAuth app credentials are not configured.',
        code_missing: 'Authorization code was missing from the calendar provider callback.',
        auth_failed: 'Calendar provider rejected authorization. Check Client ID, Secret, and Redirect URI.',
        disabled: 'Booking calendar sync is currently disabled.',
        failed: 'Calendar connection failed. Please try again.',
      };
      const code = Object.prototype.hasOwnProperty.call(errorFallbacks, error) ? error : 'failed';
      toast.error(t(`booking.admin.calendars.oauth.errors.${code}`, errorFallbacks[code]));
    }
    params.delete('oauth');
    params.delete('oauthError');
    const qs = params.toString();
    const nextUrl = `${window.location.pathname}${qs ? `?${qs}` : ''}${window.location.hash}`;
    window.history.replaceState({}, '', nextUrl);
  }, [qc, t]);

  const connectCaldav = async (e: React.FormEvent) => {
    e.preventDefault();
    setSubmitting(true);
    try {
      await bookingService.createCalendarConnection({
        provider: 'caldav',
        name: form.name.trim(),
        serverUrl: form.serverUrl.trim(),
        username: form.username.trim(),
        password: form.password,
        allowPrivateNetwork: form.allowPrivateNetwork,
        failClosed: form.failClosed,
        writeBackMode: form.writeBackMode,
      });
      setForm({
        name: '',
        serverUrl: '',
        username: '',
        password: '',
        allowPrivateNetwork: false,
        failClosed: true,
        writeBackMode: 'accepted',
      });
      toast.success(t('booking.admin.calendars.connectedToast', 'Calendar connected and verified.'));
      refreshList();
    } catch (err) {
      toast.error(apiErrorText(err));
    } finally {
      setSubmitting(false);
    }
  };

  const connectIcs = async (e: React.FormEvent) => {
    e.preventDefault();
    setSubmitting(true);
    try {
      await bookingService.createCalendarConnection({
        provider: 'ics',
        name: icsForm.name.trim(),
        serverUrl: icsForm.serverUrl.trim(),
        allowPrivateNetwork: icsForm.allowPrivateNetwork,
        failClosed: icsForm.failClosed,
        writeBackMode: 'off',
      });
      setIcsForm({
        name: '',
        serverUrl: '',
        allowPrivateNetwork: false,
        failClosed: true,
      });
      toast.success(t('booking.admin.calendars.connectedToast', 'Calendar connected and verified.'));
      refreshList();
    } catch (err) {
      toast.error(apiErrorText(err));
    } finally {
      setSubmitting(false);
    }
  };

  const updateConn = async (conn: CalendarConnection, patch: Parameters<typeof bookingService.updateCalendarConnection>[1]) => {
    setBusyId(conn.id);
    try {
      await bookingService.updateCalendarConnection(conn.id, patch);
      refreshList();
    } catch (err) {
      toast.error(apiErrorText(err));
    } finally {
      setBusyId(null);
    }
  };

  const testRefresh = async (id: number) => {
    setBusyId(id);
    try {
      await bookingService.refreshCalendarConnection(id);
      toast.success(t('booking.admin.calendars.refreshedToast', 'Calendars refreshed.'));
      refreshList();
    } catch (err) {
      toast.error(apiErrorText(err));
      refreshList();
    } finally {
      setBusyId(null);
    }
  };

  const disconnect = async (id: number) => {
    setBusyId(id);
    try {
      const { keptEvents } = await bookingService.deleteCalendarConnection(id);
      // Holds and events of requests that no longer hold a slot are removed
      // with the connection; confirmed bookings stay in that calendar.
      toast.success(keptEvents > 0
        ? t('booking.admin.calendars.disconnectedKeptToast', 'Calendar disconnected. Holds were removed; {{count}} confirmed bookings stay in that calendar.', { count: keptEvents })
        : t('booking.admin.calendars.disconnectedToast', 'Calendar disconnected.'));
      refreshList();
    } catch (err) {
      toast.error(apiErrorText(err));
    } finally {
      setBusyId(null);
    }
  };

  if (isLoading) return <Loading />;

  return (
    <div className="space-y-4">
      <p className="text-sm text-soft">
        {t(
          'booking.admin.calendars.intro',
          'Connect external calendars (Google Calendar, Apple iCloud, Fastmail, Nextcloud, Radicale, Mailbox.org, Synology and more) for real-time conflict checks and automatic two-way booking write-back.',
        )}
      </p>

      {connections.length > 0 && (
        <div className="space-y-3">
          {connections.map((conn) => (
            <Card key={conn.id} padding="lg">
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div className="space-y-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <Calendar className="w-4 h-4 text-accent" />
                    <span className="font-semibold text-heading">{conn.name}</span>
                    <span className="rounded bg-fill px-1.5 py-0.5 text-[11px] uppercase tracking-wide text-body">
                      {PROVIDER_LABELS[conn.provider] || conn.provider}
                    </span>
                    {!conn.enabled && (
                      <span className="rounded bg-warning-soft px-1.5 py-0.5 text-[11px] text-warning-text">
                        {t('booking.admin.calendars.paused', 'Paused')}
                      </span>
                    )}
                  </div>
                  {(conn.serverUrl || conn.username) && (
                    <div className="text-xs text-muted">
                      {[conn.serverUrl, conn.username].filter(Boolean).join(' · ')}
                    </div>
                  )}
                  <div className="flex items-center gap-1.5 text-xs">
                    {conn.lastError ? (
                      <span className="inline-flex items-center gap-1 text-danger-text">
                        <AlertCircle className="w-3.5 h-3.5" />
                        {conn.lastError}
                      </span>
                    ) : conn.lastCheckAt ? (
                      <span className="inline-flex items-center gap-1 text-success-text">
                        <CheckCircle2 className="w-3.5 h-3.5" />
                        {t('booking.admin.calendars.lastChecked', 'Last checked {{time}}', { time: at(conn.lastCheckAt) })}
                      </span>
                    ) : null}
                  </div>
                </div>

                <PermissionGate permission="quotes.manage">
                  <div className="flex flex-wrap items-center gap-2">
                    <Button
                      variant="outline"
                      size="sm"
                      disabled={busyId === conn.id}
                      onClick={() => updateConn(conn, { enabled: !conn.enabled })}
                    >
                      {conn.enabled
                        ? t('booking.admin.calendars.pause', 'Pause')
                        : t('booking.admin.calendars.resume', 'Resume')}
                    </Button>
                    <Button
                      variant="outline"
                      size="sm"
                      disabled={busyId === conn.id}
                      onClick={() => testRefresh(conn.id)}
                    >
                      <RefreshCw className="w-3.5 h-3.5 mr-1" />
                      {t('booking.admin.calendars.refresh', 'Test & refresh')}
                    </Button>
                    <Button
                      variant="outline"
                      size="sm"
                      disabled={busyId === conn.id}
                      aria-label={t('booking.admin.calendars.disconnect', 'Disconnect') as string}
                      onClick={() => disconnect(conn.id)}
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                    </Button>
                  </div>
                </PermissionGate>
              </div>

              {conn.lastError && (
                <div className="mt-3">
                  <Notice tone="danger" title={t('booking.admin.calendars.syncErrorTitle', 'Calendar check failed.')}>
                    {conn.lastError}
                  </Notice>
                </div>
              )}

              <div className="mt-4 grid grid-cols-1 md:grid-cols-2 gap-3 border-t border-line-faint pt-3">
                {conn.provider === 'ics' ? (
                  <div className="flex items-center text-xs text-muted">
                    {t(
                      'booking.admin.calendars.ics.cardReadOnlyNote',
                      'Read-only iCal feed — used for real-time availability conflict checks only.',
                    )}
                  </div>
                ) : (
                  <div>
                    <label htmlFor={`write-back-${conn.id}`} className={labelCls}>
                      {t('booking.admin.calendars.writeBackMode', 'Write PicPeak bookings back')}
                    </label>
                    <select
                      id={`write-back-${conn.id}`}
                      className={inputCls}
                      disabled={busyId === conn.id}
                      value={conn.writeBackMode}
                      onChange={(e) => updateConn(conn, { writeBackMode: e.target.value as WriteBackMode })}
                    >
                      <option value="accepted">
                        {t('booking.admin.calendars.modeAccepted', 'When a booking is accepted')}
                      </option>
                      <option value="pending">
                        {t('booking.admin.calendars.modePending', 'On tentative holds and accepted bookings')}
                      </option>
                      <option value="off">
                        {t('booking.admin.calendars.modeOff', 'Off (check conflicts only)')}
                      </option>
                    </select>
                  </div>
                )}
                <div className="flex items-end">
                  <label className="flex items-start gap-2 text-sm text-body cursor-pointer">
                    <input
                      type="checkbox"
                      className="mt-1 rounded border-line-strong"
                      checked={conn.failClosed}
                      disabled={busyId === conn.id}
                      onChange={(e) => updateConn(conn, { failClosed: e.target.checked })}
                    />
                    <span>
                      <span className="font-medium block">
                        {t('booking.admin.calendars.failClosed', 'Block slots if this calendar is unreachable')}
                      </span>
                      <span className="text-xs text-muted">
                        {t('booking.admin.calendars.failClosedHint', 'Prevents double-bookings during an external calendar outage.')}
                      </span>
                    </span>
                  </label>
                </div>
              </div>

              {conn.calendars.length > 0 && (
                <div className="mt-4 border-t border-line-faint pt-3">
                  <div className="text-xs font-medium uppercase tracking-wide text-muted mb-2">
                    {t('booking.admin.calendars.discovered', 'Calendars')}
                  </div>
                  <div className="divide-y divide-line-faint">
                    {conn.calendars.map((cal) => (
                      <div key={cal.id} className="py-2 flex flex-wrap items-center justify-between gap-3 text-sm">
                        <div className="flex items-center gap-2 min-w-0">
                          <span
                            className="inline-block w-2.5 h-2.5 rounded-full shrink-0"
                            style={{ backgroundColor: cal.color || 'var(--color-accent)' }}
                          />
                          <span className="font-medium text-heading truncate">{cal.displayName}</span>
                          {cal.readOnly && (
                            <span className="text-xs text-muted">
                              ({t('booking.admin.calendars.readOnly', 'read-only')})
                            </span>
                          )}
                        </div>
                        <div className="flex flex-wrap items-center gap-4 text-xs">
                          <label className="inline-flex items-center gap-1.5 text-body cursor-pointer">
                            <input
                              type="checkbox"
                              checked={cal.checkConflicts}
                              disabled={busyId === conn.id}
                              onChange={(e) => updateConn(conn, {
                                calendars: [{ id: cal.id, checkConflicts: e.target.checked }],
                              })}
                            />
                            {t('booking.admin.calendars.checkConflicts', 'Check for conflicts')}
                          </label>
                          {!cal.readOnly && (
                            <label className="inline-flex items-center gap-1.5 text-body cursor-pointer">
                              <input
                                type="checkbox"
                                checked={cal.writeTarget}
                                disabled={busyId === conn.id}
                                onChange={(e) => updateConn(conn, {
                                  calendars: [{ id: cal.id, writeTarget: e.target.checked }],
                                })}
                              />
                              {t('booking.admin.calendars.writeTarget', 'Add new bookings here')}
                            </label>
                          )}
                        </div>
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </Card>
          ))}
        </div>
      )}

      <PermissionGate permission="quotes.manage">
        <Card padding="lg">
          <div className="flex flex-wrap items-center justify-between gap-3 mb-3">
            <h3 className="text-base font-semibold text-heading">
              {t('booking.admin.calendars.connectAnyTitle', 'Connect a calendar')}
            </h3>
            <div role="tablist" aria-label={t('booking.admin.calendars.providerSelector', 'Calendar provider') as string} className="inline-flex flex-wrap rounded-md border border-line bg-shell p-0.5">
              {(['google', 'microsoft', 'caldav', 'ics'] as CalendarProviderId[]).map((pid) => (
                <button
                  key={pid}
                  type="button"
                  role="tab"
                  aria-selected={providerTab === pid}
                  onClick={() => setProviderTab(pid)}
                  className={`px-3 py-1 text-xs font-medium rounded transition-colors ${
                    providerTab === pid
                      ? 'bg-panel text-heading shadow-xs'
                      : 'text-soft hover:text-heading'
                  }`}
                >
                  {PROVIDER_LABELS[pid]}
                </button>
              ))}
            </div>
          </div>

          {providerTab === 'google' && (
            <OAuthProviderPanel
              provider="google"
              providerName="Google Calendar"
              consoleHint={t(
                'booking.admin.calendars.google.hint',
                'Create a Web application OAuth client in Google Cloud Console with the Google Calendar API enabled, add the redirect URI below, and authorize your Google account.',
              )}
              namePlaceholder={t('booking.admin.calendars.google.namePlaceholder', 'Studio Google Calendar') as string}
              connectButtonLabel={t('booking.admin.calendars.google.connectButton', 'Connect with Google') as string}
              config={oauthConfigs.google}
              onConfigSaved={refreshOAuthConfig}
              onRedirect={onRedirect}
            />
          )}

          {providerTab === 'microsoft' && (
            <OAuthProviderPanel
              provider="microsoft"
              providerName="Microsoft 365"
              consoleHint={t(
                'booking.admin.calendars.microsoft.hint',
                'Register a Web application in Microsoft Entra ID (Azure) with Calendars.ReadWrite and User.Read delegated permissions, add the redirect URI below, and authorize your Microsoft 365 or Outlook.com account.',
              )}
              namePlaceholder={t('booking.admin.calendars.microsoft.namePlaceholder', 'Studio Outlook Calendar') as string}
              connectButtonLabel={t('booking.admin.calendars.microsoft.connectButton', 'Connect with Microsoft') as string}
              config={oauthConfigs.microsoft}
              showTenantId
              onConfigSaved={refreshOAuthConfig}
              onRedirect={onRedirect}
            />
          )}

          {providerTab === 'ics' && (
            <form onSubmit={connectIcs} className="space-y-3">
              <p className="text-xs text-muted">
                {t(
                  'booking.admin.calendars.ics.hint',
                  'Subscribe to any read-only .ics or webcal:// feed (Proton Calendar, shared team calendars, Airbnb/Booking.com, etc.) to block conflicting slots. Feed URLs are stored encrypted.',
                )}
              </p>
              <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                <div>
                  <label htmlFor="ics-name" className={labelCls}>
                    {t('booking.admin.calendars.fieldName', 'Label')}
                  </label>
                  <input
                    id="ics-name"
                    required
                    maxLength={120}
                    className={inputCls}
                    placeholder={t('booking.admin.calendars.ics.namePlaceholder', 'Proton Calendar (read-only)') as string}
                    value={icsForm.name}
                    onChange={(e) => setIcsForm({ ...icsForm, name: e.target.value })}
                  />
                </div>
                <div>
                  <label htmlFor="ics-url" className={labelCls}>
                    {t('booking.admin.calendars.ics.fieldUrl', 'iCal / webcal feed URL')}
                  </label>
                  <input
                    id="ics-url"
                    required
                    className={inputCls}
                    placeholder="https://calendar.example.com/private/basic.ics"
                    value={icsForm.serverUrl}
                    onChange={(e) => setIcsForm({ ...icsForm, serverUrl: e.target.value })}
                  />
                </div>
              </div>
              <div className="flex flex-col gap-2">
                <label className="inline-flex items-center gap-2 text-sm text-body cursor-pointer">
                  <input
                    type="checkbox"
                    checked={icsForm.failClosed}
                    onChange={(e) => setIcsForm({ ...icsForm, failClosed: e.target.checked })}
                  />
                  {t('booking.admin.calendars.failClosed', 'Block slots if this calendar is unreachable')}
                </label>
                <label className="inline-flex items-center gap-2 text-sm text-body cursor-pointer">
                  <input
                    type="checkbox"
                    checked={icsForm.allowPrivateNetwork}
                    onChange={(e) => setIcsForm({ ...icsForm, allowPrivateNetwork: e.target.checked })}
                  />
                  {t('booking.admin.calendars.allowPrivate', 'Allow self-hosted LAN / private network server')}
                </label>
              </div>
              <div className="flex justify-end pt-1">
                <Button type="submit" disabled={submitting || !icsForm.name.trim() || !icsForm.serverUrl.trim()}>
                  {submitting
                    ? t('booking.admin.calendars.connecting', 'Testing & connecting…')
                    : t('booking.admin.calendars.ics.connectButton', 'Connect iCal feed')}
                </Button>
              </div>
            </form>
          )}

          {providerTab === 'caldav' && (
            <div>
              <p className="text-xs text-muted mb-3">
                {t(
                  'booking.admin.calendars.connectHint',
                  'Use an app-specific password where your provider requires one (such as Apple iCloud or Fastmail). Credentials are stored encrypted.',
                )}
              </p>
              <div className="flex flex-wrap gap-1.5 mb-4">
                {PRESET_HINTS.map((p) => (
                  <button
                    key={p.label}
                    type="button"
                    onClick={() => setForm((prev) => ({
                      ...prev,
                      name: prev.name || p.label,
                      serverUrl: p.url,
                    }))}
                    className="rounded-full border border-line px-2.5 py-0.5 text-xs text-body hover:border-accent hover:text-heading transition-colors"
                  >
                    {p.label}
                  </button>
                ))}
              </div>
              <form onSubmit={connectCaldav} className="space-y-3">
                <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                  <div>
                    <label htmlFor="caldav-name" className={labelCls}>
                      {t('booking.admin.calendars.fieldName', 'Label')}
                    </label>
                    <input
                      id="caldav-name"
                      required
                      maxLength={120}
                      className={inputCls}
                      placeholder={t('booking.admin.calendars.namePlaceholder', 'Studio iCloud Calendar') as string}
                      value={form.name}
                      onChange={(e) => setForm({ ...form, name: e.target.value })}
                    />
                  </div>
                  <div>
                    <label htmlFor="caldav-url" className={labelCls}>
                      {t('booking.admin.calendars.fieldUrl', 'CalDAV server or calendar URL')}
                    </label>
                    <input
                      id="caldav-url"
                      type="url"
                      required
                      className={inputCls}
                      placeholder="https://caldav.icloud.com/"
                      value={form.serverUrl}
                      onChange={(e) => setForm({ ...form, serverUrl: e.target.value })}
                    />
                  </div>
                  <div>
                    <label htmlFor="caldav-user" className={labelCls}>
                      {t('booking.admin.calendars.fieldUsername', 'Username')}
                    </label>
                    <input
                      id="caldav-user"
                      required
                      maxLength={255}
                      className={inputCls}
                      placeholder="studio@example.com"
                      value={form.username}
                      onChange={(e) => setForm({ ...form, username: e.target.value })}
                    />
                  </div>
                  <div>
                    <label htmlFor="caldav-pass" className={labelCls}>
                      {t('booking.admin.calendars.fieldPassword', 'Password / app-specific password')}
                    </label>
                    <input
                      id="caldav-pass"
                      type="password"
                      required
                      className={inputCls}
                      value={form.password}
                      onChange={(e) => setForm({ ...form, password: e.target.value })}
                    />
                  </div>
                  <div>
                    <label htmlFor="caldav-write-mode" className={labelCls}>
                      {t('booking.admin.calendars.writeBackMode', 'Write PicPeak bookings back')}
                    </label>
                    <select
                      id="caldav-write-mode"
                      className={inputCls}
                      value={form.writeBackMode}
                      onChange={(e) => setForm({ ...form, writeBackMode: e.target.value as WriteBackMode })}
                    >
                      <option value="accepted">
                        {t('booking.admin.calendars.modeAccepted', 'When a booking is accepted')}
                      </option>
                      <option value="pending">
                        {t('booking.admin.calendars.modePending', 'On tentative holds and accepted bookings')}
                      </option>
                      <option value="off">
                        {t('booking.admin.calendars.modeOff', 'Off (check conflicts only)')}
                      </option>
                    </select>
                  </div>
                  <div className="flex flex-col justify-end gap-2">
                    <label className="inline-flex items-center gap-2 text-sm text-body cursor-pointer">
                      <input
                        type="checkbox"
                        checked={form.failClosed}
                        onChange={(e) => setForm({ ...form, failClosed: e.target.checked })}
                      />
                      {t('booking.admin.calendars.failClosed', 'Block slots if this calendar is unreachable')}
                    </label>
                    <label className="inline-flex items-center gap-2 text-sm text-body cursor-pointer">
                      <input
                        type="checkbox"
                        checked={form.allowPrivateNetwork}
                        onChange={(e) => setForm({ ...form, allowPrivateNetwork: e.target.checked })}
                      />
                      {t('booking.admin.calendars.allowPrivate', 'Allow self-hosted LAN / private network server')}
                    </label>
                  </div>
                </div>
                <div className="flex justify-end pt-1">
                  <Button type="submit" disabled={submitting || !form.name || !form.serverUrl || !form.username || !form.password}>
                    {submitting
                      ? t('booking.admin.calendars.connecting', 'Testing & connecting…')
                      : t('booking.admin.calendars.connectButton', 'Connect & discover calendars')}
                  </Button>
                </div>
              </form>
            </div>
          )}
        </Card>
      </PermissionGate>
    </div>
  );
};
