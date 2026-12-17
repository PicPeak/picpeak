/**
 * CRM → Bookings → Calendars tab (#2405).
 *
 * Connects open-standard CalDAV accounts (Apple iCloud, Fastmail, Nextcloud,
 * Radicale, Baïkal, Stalwart, Mailbox.org, Synology, etc.) for real-time
 * availability conflict checks and two-way booking write-back.
 */
import React, { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { toast } from 'react-toastify';
import { Calendar, RefreshCw, Trash2, AlertCircle, CheckCircle2 } from 'lucide-react';
import { Button, Card, Loading, Notice } from '../../components/common';
import { PermissionGate } from '../../components/admin/PermissionGate';
import {
  bookingService,
  type CalendarConnection,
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

export const BookingCalendarsTab: React.FC<{ timezone: string }> = ({ timezone }) => {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const { at } = useStudioTime(timezone);
  const { data: connections = [], isLoading } = useQuery({
    queryKey: ['booking-calendars'],
    queryFn: () => bookingService.listCalendars(),
  });

  const [form, setForm] = useState({
    name: '',
    serverUrl: '',
    username: '',
    password: '',
    allowPrivateNetwork: false,
    failClosed: true,
    writeBackMode: 'accepted' as WriteBackMode,
  });
  const [submitting, setSubmitting] = useState(false);
  const [busyId, setBusyId] = useState<number | null>(null);

  const refreshList = () => qc.invalidateQueries({ queryKey: ['booking-calendars'] });

  const connect = async (e: React.FormEvent) => {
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
          'Connect external CalDAV calendars (Apple iCloud, Fastmail, Nextcloud, Radicale, Mailbox.org, Synology and more) for real-time conflict checks and automatic two-way booking write-back.',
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
                      {conn.provider}
                    </span>
                    {!conn.enabled && (
                      <span className="rounded bg-warning-soft px-1.5 py-0.5 text-[11px] text-warning-text">
                        {t('booking.admin.calendars.paused', 'Paused')}
                      </span>
                    )}
                  </div>
                  <div className="text-xs text-muted">
                    {conn.serverUrl} {conn.username ? `· ${conn.username}` : ''}
                  </div>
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
          <h3 className="text-base font-semibold text-heading mb-1">
            {t('booking.admin.calendars.connectTitle', 'Connect a CalDAV calendar')}
          </h3>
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
          <form onSubmit={connect} className="space-y-3">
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
        </Card>
      </PermissionGate>
    </div>
  );
};
