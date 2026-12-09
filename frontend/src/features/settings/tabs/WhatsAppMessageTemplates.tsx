import React from 'react';
import { useTranslation } from 'react-i18next';
import { ChevronUp, ChevronDown } from 'lucide-react';
import { Card, CardContent, Input } from '../../../components/common';
import type {
  WhatsAppMessageParam,
  WhatsAppMessageTemplate,
  WhatsAppMessageType,
} from '../../../services/whatsapp.service';

const TYPE_LABELS: Record<WhatsAppMessageType, string> = {
  event_reminder: 'Event reminder',
  portal_invitation_reminder: 'Customer portal invitation reminder',
  custom_1: 'Workflow message 1',
  custom_2: 'Workflow message 2',
  custom_3: 'Workflow message 3',
};

const TYPE_HINTS: Record<WhatsAppMessageType, string> = {
  event_reminder: 'Sent with the pre-event reminder email when "Also send by WhatsApp" is on (Reminder emails settings), and by the workflow block.',
  portal_invitation_reminder: 'Sent with the reminder for customer portal invitations that were not accepted (CRM settings).',
  custom_1: 'Free slot for the "Send WhatsApp" workflow block.',
  custom_2: 'Free slot for the "Send WhatsApp" workflow block.',
  custom_3: 'Free slot for the "Send WhatsApp" workflow block.',
};

const PARAM_LABELS: Record<WhatsAppMessageParam, string> = {
  customer_name: 'Customer name',
  event_name: 'Event name',
  event_date: 'Event date',
  days_until: 'Days until the event',
  portal_link: 'Customer portal link',
  invitation_link: 'Invitation link',
  expiry_date: 'Invitation expiry date',
  business_name: 'Business name',
};

// Meta template names: lowercase letters, digits and underscores.
const NAME_RE = /^[a-z0-9_]*$/;

interface Props {
  templates: WhatsAppMessageTemplate[];
  onChange: (next: WhatsAppMessageTemplate[]) => void;
}

/**
 * Per-kind Meta templates (migration 394). Meta delivers a business-initiated
 * message only through a template it approved, so every kind of message names
 * its own template, language and parameter order. A kind that is not enabled
 * is never sent.
 */
export const WhatsAppMessageTemplates: React.FC<Props> = ({ templates, onChange }) => {
  const { t } = useTranslation();

  const update = (type: WhatsAppMessageType, patch: Partial<WhatsAppMessageTemplate>) => {
    onChange(templates.map((tpl) => (tpl.message_type === type ? { ...tpl, ...patch } : tpl)));
  };

  const toggleParam = (tpl: WhatsAppMessageTemplate, key: WhatsAppMessageParam) => {
    const params = tpl.template_params.includes(key)
      ? tpl.template_params.filter((k) => k !== key)
      : [...tpl.template_params, key];
    update(tpl.message_type, { template_params: params });
  };

  const moveParam = (tpl: WhatsAppMessageTemplate, idx: number, delta: -1 | 1) => {
    const target = idx + delta;
    if (target < 0 || target >= tpl.template_params.length) return;
    const params = [...tpl.template_params];
    [params[idx], params[target]] = [params[target], params[idx]];
    update(tpl.message_type, { template_params: params });
  };

  return (
    <Card>
      <CardContent className="p-5 space-y-4">
        <div>
          <h3 className="text-sm font-semibold uppercase tracking-wider text-muted">
            {t('settings.whatsapp.messageTemplates.heading', 'Message templates')}
          </h3>
          <p className="mt-1 text-xs text-muted">
            {t(
              'settings.whatsapp.messageTemplates.hint',
              'WhatsApp only delivers messages through templates Meta approved, so every kind of message needs its own template. Register each template in Meta Business Manager, then enter its name, language and the order of its parameters here. A message is only sent to customers who agreed to WhatsApp messages and have a phone number.',
            )}
          </p>
        </div>

        <ul className="space-y-4">
          {templates.map((tpl) => {
            const label = t(`settings.whatsapp.messageTemplates.types.${tpl.message_type}`, TYPE_LABELS[tpl.message_type] || tpl.message_type);
            const allowed = (tpl.allowed_params && tpl.allowed_params.length > 0)
              ? tpl.allowed_params
              : tpl.template_params;
            const nameInvalid = !NAME_RE.test(tpl.template_name);
            return (
              <li
                key={tpl.message_type}
                className="rounded-lg border border-line p-4 space-y-3"
                data-testid={`whatsapp-template-${tpl.message_type}`}
              >
                <div className="flex items-start justify-between gap-3">
                  <div>
                    <p className="text-sm font-medium text-heading">{label}</p>
                    <p className="text-xs text-muted">
                      {t(`settings.whatsapp.messageTemplates.typeHints.${tpl.message_type}`, TYPE_HINTS[tpl.message_type] || '')}
                    </p>
                  </div>
                  <label className="flex items-center gap-2 text-sm text-body shrink-0">
                    <input
                      type="checkbox"
                      checked={tpl.enabled}
                      onChange={(e) => update(tpl.message_type, { enabled: e.target.checked })}
                      className="rounded border-line-strong"
                      aria-label={t('settings.whatsapp.messageTemplates.enabledFor', 'Send {{type}}', { type: label }) as string}
                    />
                    {t('settings.whatsapp.messageTemplates.enabled', 'Enabled')}
                  </label>
                </div>

                <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                  <div>
                    <label className="block text-xs font-medium text-body mb-1" htmlFor={`wa-name-${tpl.message_type}`}>
                      {t('settings.whatsapp.templateName', 'Template name')}
                    </label>
                    <Input
                      id={`wa-name-${tpl.message_type}`}
                      value={tpl.template_name}
                      onChange={(e) => update(tpl.message_type, { template_name: e.target.value.trim() })}
                      placeholder={tpl.message_type}
                    />
                    {nameInvalid && (
                      <p className="mt-1 text-xs text-danger-text" role="alert">
                        {t('settings.whatsapp.messageTemplates.nameInvalid', 'Use lowercase letters, digits and underscores only, as in Meta Business Manager.')}
                      </p>
                    )}
                    {tpl.enabled && !tpl.template_name && (
                      <p className="mt-1 text-xs text-danger-text" role="alert">
                        {t('settings.whatsapp.messageTemplates.nameRequired', 'A template name is required to enable this message.')}
                      </p>
                    )}
                  </div>
                  <div>
                    <label className="block text-xs font-medium text-body mb-1" htmlFor={`wa-lang-${tpl.message_type}`}>
                      {t('settings.whatsapp.templateLanguage', 'Template language')}
                    </label>
                    <Input
                      id={`wa-lang-${tpl.message_type}`}
                      value={tpl.template_language}
                      onChange={(e) => update(tpl.message_type, { template_language: e.target.value })}
                      placeholder={t('settings.whatsapp.templateLanguagePlaceholder', 'e.g. en_US, de_DE, ar, pt_BR') as string}
                    />
                  </div>
                </div>

                <div>
                  <p className="text-xs font-medium text-body mb-1">
                    {t('settings.whatsapp.templateParams', 'Template parameters')}
                  </p>
                  <ul className="min-w-0 rounded-lg border border-line divide-y divide-line">
                    {allowed.map((key) => {
                      const idx = tpl.template_params.indexOf(key);
                      const included = idx >= 0;
                      const paramLabel = t(`settings.whatsapp.messageTemplates.params.${key}`, PARAM_LABELS[key] || key) as string;
                      return (
                        <li key={key} className="flex items-center gap-3 p-2 bg-shell">
                          <input
                            type="checkbox"
                            checked={included}
                            onChange={() => toggleParam(tpl, key)}
                            className="rounded border-line-strong"
                            aria-label={`${label}: ${paramLabel}`}
                          />
                          <span className="flex-1 min-w-0 break-words text-sm text-body">
                            <span className="font-mono text-xs text-muted mr-2">
                              {included ? `{{${idx + 1}}}` : '—'}
                            </span>
                            {paramLabel}
                          </span>
                          {included && (
                            <div className="flex flex-none items-center gap-1">
                              <button
                                type="button"
                                onClick={() => moveParam(tpl, idx, -1)}
                                disabled={idx === 0}
                                className="p-1 disabled:opacity-30"
                                aria-label={t('settings.whatsapp.paramMoveUp', 'Move up') as string}
                              >
                                <ChevronUp className="w-4 h-4" />
                              </button>
                              <button
                                type="button"
                                onClick={() => moveParam(tpl, idx, 1)}
                                disabled={idx === tpl.template_params.length - 1}
                                className="p-1 disabled:opacity-30"
                                aria-label={t('settings.whatsapp.paramMoveDown', 'Move down') as string}
                              >
                                <ChevronDown className="w-4 h-4" />
                              </button>
                            </div>
                          )}
                        </li>
                      );
                    })}
                  </ul>
                </div>
              </li>
            );
          })}
        </ul>
      </CardContent>
    </Card>
  );
};

/** Whether every template can be saved as it stands (mirrors the server). */
export function messageTemplatesValid(templates: WhatsAppMessageTemplate[]): boolean {
  return templates.every((tpl) => NAME_RE.test(tpl.template_name) && (!tpl.enabled || tpl.template_name.length > 0));
}

export default WhatsAppMessageTemplates;
