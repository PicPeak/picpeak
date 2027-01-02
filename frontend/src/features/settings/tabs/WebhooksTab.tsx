import React, { useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Link } from 'react-router-dom';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { toast } from 'react-toastify';
import { Trash2, Copy, Activity, CheckCircle2, XCircle, Pencil } from 'lucide-react';
import {
  Badge, Button, Card, Input, Loading, useConfirm, Notice,
  Table, TableHead, TableBody, TableRow, TableHeaderCell, TableCell, EmptyState, ErrorState,
} from '../../../components/common';
import { api } from '../../../config/api';
import { useLocalizedDate } from '../../../hooks/useLocalizedDate';

const WEBHOOK_EVENT_TYPES = [
  'event.created',
  'event.published',
  'event.archived',
  'event.expired',
  'photo.uploaded',
  'photo.deleted',
  'upload.completed',
  'upload.failed',
  'selection.submitted',
  'selection.changed',
  'external_scan.completed',
  'customer.created',
  'album.ready_for_design',
  'contract.updated',
  'reminder.sent',
] as const;
type WebhookEventType = typeof WEBHOOK_EVENT_TYPES[number];
type WebhookPreset = 'custom' | 'ntfy' | 'telegram' | 'whatsapp' | 'slack' | 'discord';

const RECOMMENDED_PRESET_EVENTS: WebhookEventType[] = [
  'selection.submitted',
  'selection.changed',
  'upload.completed',
  'upload.failed',
];

const NTFY_DEFAULT_TEMPLATE = 'PicPeak (${type})\nGallery: ${data.event.event_name}\n${data.event.admin_url}';
const TELEGRAM_DEFAULT_TEMPLATE = '{"chat_id":"YOUR_CHAT_ID","text":"PicPeak (${type})\\nGallery: ${data.event.event_name}\\n${data.event.admin_url}"}';
const WHATSAPP_DEFAULT_TEMPLATE = '{"event":"${type}","gallery":"${data.event.event_name}","admin_url":"${data.event.admin_url}","message":"PicPeak (${type})\\nGallery: ${data.event.event_name}\\n${data.event.admin_url}"}';
const SLACK_DEFAULT_TEMPLATE = '{"text":"PicPeak (${type})\\nGallery: ${data.event.event_name}\\n${data.event.admin_url}"}';
const DISCORD_DEFAULT_TEMPLATE = '{"content":"PicPeak (${type})\\nGallery: ${data.event.event_name}\\n${data.event.admin_url}"}';

interface WebhookRow {
  id: number;
  name: string;
  url: string;
  events: WebhookEventType[];
  active: boolean;
  secret_preview: string | null;
  filter?: Record<string, unknown>;
  template?: string | null;
  exclude_pii?: boolean;
  preset?: WebhookPreset | null;
  created_at: string;
  updated_at: string;
  last_success_at: string | null;
  last_failure_at: string | null;
  owner_username: string | null;
}

/**
 * Settings → Webhooks tab (#327). Mirrors the API Tokens tab pattern:
 * the signing secret is returned exactly once on creation and never
 * recoverable. Per-webhook delivery history lives on the dedicated
 * /admin/webhooks/:id/deliveries page (link in the table).
 */
export const WebhooksTab: React.FC = () => {
  const { t } = useTranslation();
  const confirm = useConfirm();
  const { formatDateTime: fmtDateTime } = useLocalizedDate();
  const queryClient = useQueryClient();
  const formCardRef = useRef<HTMLDivElement>(null);
  const [editingId, setEditingId] = useState<number | null>(null);
  const [name, setName] = useState('');
  const [url, setUrl] = useState('');
  const [events, setEvents] = useState<WebhookEventType[]>(['event.published']);
  const [filterText, setFilterText] = useState('{}');
  const [template, setTemplate] = useState('');
  const [excludePii, setExcludePii] = useState(false);
  const [preset, setPreset] = useState<WebhookPreset>('custom');
  const [showAdvanced, setShowAdvanced] = useState(false);
  const [justCreatedSecret, setJustCreatedSecret] = useState<string | null>(null);
  const [filterError, setFilterError] = useState<string | null>(null);

  const resetForm = () => {
    setEditingId(null);
    setName('');
    setUrl('');
    setEvents(['event.published']);
    setFilterText('{}');
    setTemplate('');
    setExcludePii(false);
    setPreset('custom');
    setShowAdvanced(false);
    setFilterError(null);
  };

  const applyPreset = (nextPreset: WebhookPreset) => {
    setPreset(nextPreset);
    const presetTemplates: Partial<Record<WebhookPreset, string>> = {
      ntfy: NTFY_DEFAULT_TEMPLATE,
      telegram: TELEGRAM_DEFAULT_TEMPLATE,
      whatsapp: WHATSAPP_DEFAULT_TEMPLATE,
      slack: SLACK_DEFAULT_TEMPLATE,
      discord: DISCORD_DEFAULT_TEMPLATE,
    };
    const nextTemplate = presetTemplates[nextPreset];
    if (nextTemplate) {
      setTemplate(nextTemplate);
      setEvents([...RECOMMENDED_PRESET_EVENTS]);
      setShowAdvanced(true);
    }
  };

  const startEdit = (wh: WebhookRow) => {
    setEditingId(wh.id);
    setName(wh.name);
    setUrl(wh.url);
    setEvents(Array.isArray(wh.events) ? wh.events : []);
    const hasFilter = wh.filter && Object.keys(wh.filter).length > 0;
    setFilterText(hasFilter ? JSON.stringify(wh.filter, null, 2) : '{}');
    setTemplate(wh.template || '');
    setExcludePii(Boolean(wh.exclude_pii));
    setPreset(wh.preset || 'custom');
    setShowAdvanced(Boolean(wh.template || hasFilter));
    setFilterError(null);
    formCardRef.current?.scrollIntoView?.({ behavior: 'smooth', block: 'nearest' });
  };

  const buildValidatedBody = (isUpdate: boolean) => {
    let parsedFilter: Record<string, unknown> = {};
    const trimmed = filterText.trim();
    if (trimmed && trimmed !== '{}') {
      try {
        const parsed = JSON.parse(trimmed);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          throw new Error('Filter must be a JSON object');
        }
        parsedFilter = parsed as Record<string, unknown>;
      } catch {
        setFilterError(t('settings.webhooks.filterError', 'Filter must be valid JSON'));
        throw new Error('Invalid filter JSON');
      }
    }
    setFilterError(null);
    const body: Record<string, unknown> = {
      name,
      url,
      events,
      exclude_pii: excludePii,
      preset,
    };
    if (!isUpdate) {
      body.active = true;
    }
    if (isUpdate) {
      body.filter = parsedFilter;
      body.template = template.trim() ? template : null;
    } else {
      if (Object.keys(parsedFilter).length > 0) body.filter = parsedFilter;
      if (template.trim()) body.template = template;
    }
    return body;
  };

  const { data: webhooks, isLoading, isError, isFetching, refetch } = useQuery({
    queryKey: ['admin-webhooks'],
    queryFn: async () => {
      const res = await api.get<WebhookRow[]>('/admin/webhooks');
      return res.data;
    },
  });

  const createMutation = useMutation({
    mutationFn: async () => {
      const body = buildValidatedBody(false);
      const res = await api.post<{ secret: string }>('/admin/webhooks', body);
      return res.data.secret;
    },
    onSuccess: (secret) => {
      setJustCreatedSecret(secret);
      resetForm();
      queryClient.invalidateQueries({ queryKey: ['admin-webhooks'] });
    },
    onError: (err: any) => {
      if (err?.message === 'Invalid filter JSON') return;
      toast.error(err?.response?.data?.errors?.[0]?.msg || err?.response?.data?.error || t('settings.webhooks.createError', 'Failed to create webhook'));
    },
  });

  const updateMutation = useMutation({
    mutationFn: async () => {
      if (editingId === null) throw new Error('No webhook selected');
      const body = buildValidatedBody(true);
      await api.put(`/admin/webhooks/${editingId}`, body);
    },
    onSuccess: () => {
      toast.success(t('settings.webhooks.updatedToast', 'Webhook updated'));
      resetForm();
      queryClient.invalidateQueries({ queryKey: ['admin-webhooks'] });
    },
    onError: (err: any) => {
      if (err?.message === 'Invalid filter JSON') return;
      toast.error(err?.response?.data?.errors?.[0]?.msg || err?.response?.data?.error || t('settings.webhooks.updateError', 'Failed to update webhook'));
    },
  });

  const toggleActiveMutation = useMutation({
    mutationFn: async ({ id, active }: { id: number; active: boolean }) =>
      api.put(`/admin/webhooks/${id}`, { active }),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ['admin-webhooks'] }),
    onError: () => toast.error(t('settings.webhooks.updateError', 'Failed to update webhook')),
  });

  const deleteMutation = useMutation({
    mutationFn: async (id: number) => api.delete(`/admin/webhooks/${id}`),
    onSuccess: (_data, deletedId) => {
      toast.success(t('settings.webhooks.deletedToast', 'Webhook deleted'));
      if (editingId === deletedId) resetForm();
      queryClient.invalidateQueries({ queryKey: ['admin-webhooks'] });
    },
    onError: () => toast.error(t('settings.webhooks.deleteError', 'Failed to delete webhook')),
  });

  const toggleEvent = (e: WebhookEventType) => {
    setEvents((prev) => (prev.includes(e) ? prev.filter((x) => x !== e) : [...prev, e]));
  };

  if (isLoading) {
    return (
      <div className="flex items-center justify-center min-h-[200px]">
        <Loading size="lg" />
      </div>
    );
  }

  const urlPlaceholder = (() => {
    switch (preset) {
      case 'ntfy':
        return t('settings.webhooks.urlPlaceholderNtfy', 'https://ntfy.sh/your-picpeak-topic');
      case 'telegram':
        return t('settings.webhooks.urlPlaceholderTelegram', 'https://api.telegram.org/bot<TOKEN>/sendMessage');
      case 'whatsapp':
        return t('settings.webhooks.urlPlaceholderWhatsapp', 'https://n8n.example.com/webhook/whatsapp');
      case 'slack':
        return t('settings.webhooks.urlPlaceholderSlack', 'https://hooks.slack.com/services/T000/B000/XXXX');
      case 'discord':
        return t('settings.webhooks.urlPlaceholderDiscord', 'https://discord.com/api/webhooks/<ID>/<TOKEN>');
      default:
        return t('settings.webhooks.urlPlaceholder', 'https://n8n.example.com/webhook/picpeak');
    }
  })();

  const isEditing = editingId !== null;
  const isSubmitting = createMutation.isPending || updateMutation.isPending;

  return (
    <div className="space-y-6">
      <div ref={formCardRef}>
      <Card padding="md">
        {/* No tab title here — the Settings shell renders the section
            heading (icon + label + divider) for every tab that isn't in
            SettingsPage's TABS_WITH_OWN_HEADER, and repeating it stacked
            two identical H2s on top of each other (QA warning). */}
        <p className="text-sm text-soft mb-4">
          {t('settings.webhooks.subtitle', 'POST event notifications to your URL the moment something happens — gallery published, photo uploaded, event archived, etc. Signed with HMAC-SHA256 in the X-PicPeak-Signature header.')}
        </p>

        {/* PII notice (#341). event.* payloads include customer contact
           fields (name / email / phone) plus the share token. Make sure
           admins know what flows to a webhook receiver before they wire
           one up to a third-party automation tool. */}
        <Notice tone="warning" size="sm" className="mb-4">
          {t(
            'settings.webhooks.piiNotice',
            'event.*, customer.*, album.*, contract.* and reminder.* payloads include customer contact info (name, email, phone) and the gallery share token if you have stored them. Only point webhooks at receivers you trust — they have everything needed to message the customer or open the gallery.'
          )}
        </Notice>

        {justCreatedSecret && (
          <Notice
            tone="warning"
            className="mb-4"
            title={t('settings.webhooks.copyNow', 'Copy this signing secret now — it will not be shown again.')}
          >
            <div className="mt-1 flex items-center gap-2">
              <code className="block flex-1 min-w-0 px-3 py-2 bg-shell border border-warning-line rounded text-xs font-mono break-all">
                {justCreatedSecret}
              </code>
              <Button
                size="sm"
                variant="outline"
                leftIcon={<Copy className="w-4 h-4" />}
                onClick={async () => {
                  try {
                    await navigator.clipboard.writeText(justCreatedSecret);
                    toast.success(t('settings.webhooks.copied', 'Copied'));
                  } catch {
                    toast.error(t('settings.webhooks.copyFailed', 'Copy failed'));
                  }
                }}
              >
                {t('settings.webhooks.copyButton', 'Copy')}
              </Button>
              <Button size="sm" variant="ghost" onClick={() => setJustCreatedSecret(null)}>
                {t('settings.webhooks.dismiss', 'Dismiss')}
              </Button>
            </div>
          </Notice>
        )}

        {isEditing && (
          <Notice
            tone="info"
            size="sm"
            className="mb-4"
            title={t('settings.webhooks.editingNotice', { name, defaultValue: `Editing "${name}"` })}
          />
        )}

        <div className="space-y-4">
          <div>
            <label className="block text-sm font-medium text-body mb-1.5">
              {t('settings.webhooks.presetLabel', 'Preset')}
            </label>
            <div className="flex flex-wrap gap-2">
              {([
                ['custom', t('settings.webhooks.presetCustom', 'Custom')],
                ['ntfy', t('settings.webhooks.presetNtfy', 'ntfy')],
                ['telegram', t('settings.webhooks.presetTelegram', 'Telegram')],
                ['whatsapp', t('settings.webhooks.presetWhatsapp', 'WhatsApp')],
                ['slack', t('settings.webhooks.presetSlack', 'Slack')],
                ['discord', t('settings.webhooks.presetDiscord', 'Discord')],
              ] as Array<[WebhookPreset, string]>).map(([value, label]) => (
                <button
                  key={value}
                  type="button"
                  aria-pressed={preset === value}
                  onClick={() => applyPreset(value)}
                  className={`px-3 py-1.5 rounded-lg text-sm border transition ${
                    preset === value
                      ? 'border-accent bg-accent-soft text-heading font-medium'
                      : 'border-line bg-subtle text-body hover:bg-hover'
                  }`}
                >
                  {label}
                </button>
              ))}
            </div>
            {preset === 'ntfy' && (
              <p className="text-xs text-muted mt-1.5">
                {t('settings.webhooks.presetNtfyHint', 'Pre-fills a plain-text notification body for ntfy.sh or your self-hosted ntfy server. Replace the topic name in the URL.')}
              </p>
            )}
            {preset === 'telegram' && (
              <p className="text-xs text-muted mt-1.5">
                {t('settings.webhooks.presetTelegramHint', 'Pre-fills a Telegram Bot API JSON payload. Replace <TOKEN> in the URL and YOUR_CHAT_ID in the template.')}
              </p>
            )}
            {preset === 'whatsapp' && (
              <p className="text-xs text-muted mt-1.5">
                {t('settings.webhooks.presetWhatsappHint', 'Pre-fills a JSON payload for a WhatsApp webhook bridge (e.g. n8n, Make, or Evolution API). For direct customer messages via Meta Cloud API, configure Settings → WhatsApp.')}
              </p>
            )}
            {preset === 'slack' && (
              <p className="text-xs text-muted mt-1.5">
                {t('settings.webhooks.presetSlackHint', 'Pre-fills a Slack Incoming Webhook JSON payload. Paste your Slack webhook URL above.')}
              </p>
            )}
            {preset === 'discord' && (
              <p className="text-xs text-muted mt-1.5">
                {t('settings.webhooks.presetDiscordHint', 'Pre-fills a Discord Webhook JSON payload. Paste your Discord channel webhook URL above.')}
              </p>
            )}
          </div>

          <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
            <div>
              <label className="block text-sm font-medium text-body mb-1">
                {t('settings.webhooks.name', 'Name')}
              </label>
              <Input value={name} onChange={(e) => setName(e.target.value)} placeholder={t('settings.webhooks.namePlaceholder', 'e.g. n8n WhatsApp')} />
            </div>
            <div>
              <label className="block text-sm font-medium text-body mb-1">
                {t('settings.webhooks.url', 'Receiver URL')}
              </label>
              <Input value={url} onChange={(e) => setUrl(e.target.value)} placeholder={urlPlaceholder} />
            </div>
          </div>

          <div>
            <label className="block text-sm font-medium text-body mb-2">
              {t('settings.webhooks.events', 'Subscribe to events')}
            </label>
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-2">
              {WEBHOOK_EVENT_TYPES.map((e) => (
                <label key={e} className="flex items-center gap-2 text-sm text-body">
                  <input
                    type="checkbox"
                    checked={events.includes(e)}
                    onChange={() => toggleEvent(e)}
                    className="w-4 h-4 text-accent rounded focus:ring-accent"
                  />
                  <code className="text-xs">{e}</code>
                </label>
              ))}
            </div>
          </div>

          <label className="flex items-start gap-2.5 p-3 rounded-lg bg-subtle border border-line cursor-pointer">
            <input
              type="checkbox"
              checked={excludePii}
              onChange={(e) => setExcludePii(e.target.checked)}
              className="mt-0.5 w-4 h-4 text-accent rounded focus:ring-accent"
            />
            <div>
              <span className="text-sm font-medium text-heading">
                {t('settings.webhooks.excludePii', 'Exclude customer contact data & share token')}
              </span>
              <p className="text-xs text-muted mt-0.5">
                {t('settings.webhooks.excludePiiHelp', 'Strips customer name, email, phone, and the gallery share link/token from payloads while keeping gallery IDs, names, filenames, and admin links.')}
              </p>
            </div>
          </label>

          <button
            type="button"
            onClick={() => setShowAdvanced((prev) => !prev)}
            className="text-sm text-accent hover:underline self-start"
          >
            {showAdvanced ? t('settings.webhooks.hideAdvanced', '− Hide advanced (filter, template)') : t('settings.webhooks.showAdvanced', '+ Advanced (filter, template)')}
          </button>

          {showAdvanced && (
            <div className="space-y-3 border-l-2 border-line pl-4">
              <div>
                <label className="block text-sm font-medium text-body mb-1">
                  {t('settings.webhooks.filter', 'Filter (JSON, optional)')}
                </label>
                <textarea
                  value={filterText}
                  onChange={(e) => { setFilterText(e.target.value); setFilterError(null); }}
                  placeholder='{"data.event.event_type": "wedding"}'
                  rows={3}
                  className="w-full px-3 py-2 border border-line-strong bg-panel text-heading rounded text-sm font-mono"
                />
                <p className="text-xs text-muted mt-1">
                  {t('settings.webhooks.filterHelp', 'Dot-path → expected value. All keys must match (AND). Use an array for "any of".')} <code>{'{"type": ["event.published", "event.archived"]}'}</code>
                </p>
                {filterError && <p className="text-xs text-danger-text mt-1">{filterError}</p>}
              </div>

              <div>
                <label className="block text-sm font-medium text-body mb-1">
                  {t('settings.webhooks.template', 'Template (optional)')}
                </label>
                <textarea
                  value={template}
                  onChange={(e) => setTemplate(e.target.value)}
                  placeholder={t('settings.webhooks.templatePlaceholder', 'New gallery: ${data.event.event_name} → ${data.event.share_url}')}
                  rows={3}
                  className="w-full px-3 py-2 border border-line-strong bg-panel text-heading rounded text-sm font-mono"
                />
                <p className="text-xs text-muted mt-1">
                  {t('settings.webhooks.templateHelp', 'Replaces the default JSON envelope as the request body. ${dot.path} substitution from the payload only — JSON templates auto-escape strings, or use ${json:dot.path}.')}
                </p>
              </div>
            </div>
          )}

          <div className="flex items-center gap-2">
            <Button
              variant="primary"
              onClick={() => (isEditing ? updateMutation.mutate() : createMutation.mutate())}
              isLoading={isSubmitting}
              disabled={!name.trim() || !url.trim() || events.length === 0}
            >
              {isEditing
                ? t('settings.webhooks.saveChanges', 'Save changes')
                : t('settings.webhooks.create', 'Create Webhook')}
            </Button>
            {isEditing && (
              <Button
                type="button"
                variant="outline"
                onClick={resetForm}
                disabled={isSubmitting}
              >
                {t('common.cancel', 'Cancel')}
              </Button>
            )}
          </div>
        </div>
      </Card>
      </div>

      <Card padding="md">
        <h3 className="text-base font-semibold text-heading mb-3">
          {t('settings.webhooks.existing', 'Existing webhooks')}
        </h3>
        {isError && !webhooks ? (
          <ErrorState
            title={t('settings.webhooks.loadFailed', 'Could not load the webhooks')}
            onRetry={() => refetch()}
            retrying={isFetching}
            size="inline"
          />
        ) : webhooks && webhooks.length > 0 ? (
          <Table>
            <TableHead>
              <tr>
                <TableHeaderCell>{t('settings.webhooks.colName', 'Name')}</TableHeaderCell>
                <TableHeaderCell>{t('settings.webhooks.colUrl', 'URL')}</TableHeaderCell>
                <TableHeaderCell>{t('settings.webhooks.colEvents', 'Events')}</TableHeaderCell>
                <TableHeaderCell>{t('settings.webhooks.colLastDelivery', 'Last delivery')}</TableHeaderCell>
                <TableHeaderCell>{t('settings.webhooks.colStatus', 'Status')}</TableHeaderCell>
                <TableHeaderCell align="right">{t('settings.webhooks.colActions', 'Actions')}</TableHeaderCell>
              </tr>
            </TableHead>
            <TableBody>
              {webhooks.map((wh) => {
                const lastSuccess = wh.last_success_at ? new Date(wh.last_success_at) : null;
                const lastFailure = wh.last_failure_at ? new Date(wh.last_failure_at) : null;
                const lastEither = lastFailure && (!lastSuccess || lastFailure > lastSuccess) ? 'failure' : (lastSuccess ? 'success' : 'none');
                return (
                  <TableRow
                    key={wh.id}
                    className={`align-top ${wh.id === editingId ? 'bg-accent-soft' : ''}`}
                  >
                    <TableCell className="font-medium text-heading">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span>{wh.name}</span>
                        {wh.exclude_pii && (
                          <Badge tone="neutral">
                            {t('settings.webhooks.privacyBadge', 'No PII')}
                          </Badge>
                        )}
                      </div>
                    </TableCell>
                    <TableCell className="text-xs font-mono text-soft max-w-xs truncate" title={wh.url}>{wh.url}</TableCell>
                    <TableCell className="text-xs text-muted">
                      {t('settings.webhooks.eventsSubscribed', { count: Array.isArray(wh.events) ? wh.events.length : 0 })}
                    </TableCell>
                    <TableCell className="text-xs text-muted">
                      {lastEither === 'success' && lastSuccess && (
                        <span className="flex items-center gap-1 text-success-text">
                          <CheckCircle2 className="w-3.5 h-3.5" />
                          {fmtDateTime(lastSuccess)}
                        </span>
                      )}
                      {lastEither === 'failure' && lastFailure && (
                        <span className="flex items-center gap-1 text-danger-text">
                          <XCircle className="w-3.5 h-3.5" />
                          {fmtDateTime(lastFailure)}
                        </span>
                      )}
                      {lastEither === 'none' && <span className="text-faint">—</span>}
                    </TableCell>
                    <TableCell>
                      <button
                        onClick={() => toggleActiveMutation.mutate({ id: wh.id, active: !wh.active })}
                        className={`text-xs px-2 py-0.5 rounded ${
                          wh.active
                            ? 'bg-success-soft text-success-text'
                            : 'bg-fill text-soft'
                        }`}
                        title={wh.active ? t('settings.webhooks.toggleToDisable', 'Click to disable') : t('settings.webhooks.toggleToEnable', 'Click to enable')}
                      >
                        {wh.active ? t('settings.webhooks.statusActive', 'Active') : t('settings.webhooks.statusDisabled', 'Disabled')}
                      </button>
                    </TableCell>
                    <TableCell align="right">
                      <div className="flex items-center justify-end gap-1">
                        <Button
                          size="sm"
                          variant="ghost"
                          leftIcon={<Pencil className="w-4 h-4" />}
                          onClick={() => startEdit(wh)}
                        >
                          {t('settings.webhooks.edit', 'Edit')}
                        </Button>
                        <Link
                          to={`/admin/webhooks/${wh.id}/deliveries`}
                          className="inline-flex items-center gap-1 px-2 py-1 text-xs text-soft hover:text-heading"
                        >
                          <Activity className="w-3.5 h-3.5" />
                          {t('settings.webhooks.deliveriesLink', 'Deliveries')}
                        </Link>
                        <Button
                          size="sm"
                          variant="ghost"
                          leftIcon={<Trash2 className="w-4 h-4" />}
                          onClick={async () => {
                            if (!(await confirm({
                              message: t('settings.webhooks.confirmDelete', { name: wh.name, defaultValue: `Delete "${wh.name}"? Pending deliveries are also removed.` }),
                              variant: 'danger',
                              confirmLabel: t('settings.webhooks.deleteAction', 'Delete webhook'),
                            }))) return;
                            deleteMutation.mutate(wh.id);
                          }}
                        >
                          {t('settings.webhooks.delete', 'Delete')}
                        </Button>
                      </div>
                    </TableCell>
                  </TableRow>
                );
              })}
            </TableBody>
          </Table>
        ) : (
          <EmptyState
            title={t('settings.webhooks.empty', 'No webhooks yet. Create one above to start receiving event notifications.')}
            size="inline"
          />
        )}
      </Card>
    </div>
  );
};
