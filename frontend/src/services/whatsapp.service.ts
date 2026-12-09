import { api } from '../config/api';

/**
 * WhatsApp Business API admin config (#640D). The access token is masked on
 * GET — the server returns `'********'` when a token is stored, the empty
 * string when none is. The PUT silently preserves the stored token if the
 * masked sentinel is sent back unchanged.
 */
// Slot keys that map to the built-in `message_data` fields the queue
// processor knows how to substitute. Order = positional `{{N}}` order in the
// Meta-registered template body. Any other string is dropped server-side.
export type WhatsAppTemplateParam =
  | 'customer_name'
  | 'event_name'
  | 'gallery_link'
  | 'password_line'
  | 'expiry_date';

export const WHATSAPP_TEMPLATE_PARAMS: WhatsAppTemplateParam[] = [
  'customer_name',
  'event_name',
  'gallery_link',
  'password_line',
  'expiry_date',
];

export interface WhatsAppConfig {
  phone_number_id: string;
  waba_id: string;
  access_token: string; // masked '********' on GET when a real token is stored
  template_name: string;
  // Meta template language code (`ar`, `en_US`, `de_DE`, etc.) (#647). Must
  // match the language the operator registered with Meta for `template_name`,
  // otherwise Meta returns template_not_found_in_language (132001). Empty
  // string falls through to general_default_language.
  template_language: string;
  // Ordered slot list controlling which built-in values are sent as
  // positional `{{N}}` parameters to Meta, and in what order (#647
  // follow-up). Empty (server-side) falls back to the legacy 5-slot
  // gallery_ready shape so existing installs keep working unchanged.
  template_params: WhatsAppTemplateParam[];
  enabled: boolean;
  // Per-kind Meta templates (migration 394): every kind is listed, stored or
  // not. Sent back on PUT to save them.
  templates?: WhatsAppMessageTemplate[];
}

// Message kinds with their own Meta template. `custom_N` are free slots for
// the workflow "Send WhatsApp" block.
export type WhatsAppMessageType =
  | 'event_reminder'
  | 'portal_invitation_reminder'
  | 'custom_1'
  | 'custom_2'
  | 'custom_3';

// Values a kind can send. Which ones a kind accepts comes from the server
// (`allowed_params`); anything else is dropped there.
export type WhatsAppMessageParam =
  | 'customer_name'
  | 'event_name'
  | 'event_date'
  | 'days_until'
  | 'portal_link'
  | 'invitation_link'
  | 'expiry_date'
  | 'business_name';

export interface WhatsAppMessageTemplate {
  message_type: WhatsAppMessageType;
  template_name: string;
  template_language: string;
  template_params: WhatsAppMessageParam[];
  enabled: boolean;
  // Read-only, from GET.
  allowed_params?: WhatsAppMessageParam[];
}

export const whatsappService = {
  async getConfig(): Promise<WhatsAppConfig> {
    const response = await api.get<WhatsAppConfig>('/admin/whatsapp/config');
    return response.data;
  },

  async updateConfig(config: Partial<WhatsAppConfig>): Promise<{ success: true }> {
    const response = await api.put<{ success: true }>('/admin/whatsapp/config', config);
    return response.data;
  },

  // Sends a static test message to the supplied phone number using the
  // currently-saved config. Returns the Meta message ID on success.
  async sendTest(phone: string): Promise<{ success: boolean; messageId?: string }> {
    const response = await api.post<{ success: boolean; messageId?: string }>(
      '/admin/whatsapp/test',
      { phone },
    );
    return response.data;
  },
};
