import React from 'react';
import { useTranslation } from 'react-i18next';
import { MessageCircle } from 'lucide-react';
import { Card } from '../common';

interface Props {
  checked: boolean;
  onChange: (next: boolean) => void;
  /** When the opt-in was switched on (stored value), if it is on. */
  since?: string | null;
  /** The phone number currently in the form. */
  phone?: string | null;
  formatDate: (value: string) => string;
}

/**
 * WhatsApp consent of a customer (migration 394). Opt-IN: reminders and
 * workflow messages go to the customer by WhatsApp only while this is on
 * and a phone number is set. The admin switches it on once the customer
 * agreed; the server stamps when.
 */
export const CustomerWhatsAppConsentCard: React.FC<Props> = ({ checked, onChange, since, phone, formatDate }) => {
  const { t } = useTranslation();
  return (
    <Card padding="lg">
      <h2 className="text-lg font-semibold text-heading mb-4 flex items-center gap-2">
        <MessageCircle className="w-5 h-5" />
        {t('customers.detail.whatsappSection', 'WhatsApp messages')}
      </h2>
      <label className="flex items-start justify-between gap-3 cursor-pointer">
        <span className="text-sm">
          <span className="font-medium text-heading">
            {t('customers.field.whatsappOptIn', 'Customer agreed to WhatsApp messages')}
          </span>
          <span className="block text-xs text-muted mt-0.5">
            {t('customers.field.whatsappOptInHelp',
              'Only switch this on once the customer has agreed to receive messages by WhatsApp. Reminders and workflow messages are then also sent to their phone number.')}
          </span>
          {checked && since && (
            <span className="block text-xs text-faint mt-1">
              {t('customers.field.whatsappOptInSince', 'Since {{date}}', { date: formatDate(since) })}
            </span>
          )}
          {checked && !String(phone || '').trim() && (
            <span className="block text-xs text-warning-text mt-1" role="note">
              {t('customers.field.whatsappOptInNoPhone', 'No phone number is set, so nothing can be sent by WhatsApp yet.')}
            </span>
          )}
        </span>
        <input
          type="checkbox"
          className="mt-1 h-4 w-4 shrink-0"
          checked={checked}
          onChange={(e) => onChange(e.target.checked)}
        />
      </label>
    </Card>
  );
};

export default CustomerWhatsAppConsentCard;
