/**
 * The per-kind WhatsApp templates section (migration 394): edits flow back
 * through onChange, parameters are picked from the kind's allowed list and
 * reordered, and an invalid name blocks saving.
 */
import React, { useState } from 'react';
import { describe, it, expect, vi } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { WhatsAppMessageTemplates, messageTemplatesValid } from '../WhatsAppMessageTemplates';
import type { WhatsAppMessageTemplate } from '../../../../services/whatsapp.service';

vi.mock('react-i18next', async () => ({
  ...(await vi.importActual<typeof import('react-i18next')>('react-i18next')),
  useTranslation: () => ({
    t: (key: string, fallback?: unknown, opts?: Record<string, unknown>) => {
      const text = typeof fallback === 'string' ? fallback : key;
      return opts ? text.replace(/\{\{(\w+)\}\}/g, (_m, k) => String(opts[k] ?? '')) : text;
    },
  }),
}));

const initial: WhatsAppMessageTemplate[] = [
  {
    message_type: 'event_reminder', template_name: '', template_language: '', enabled: false,
    template_params: ['customer_name', 'event_name', 'event_date'],
    allowed_params: ['customer_name', 'event_name', 'event_date', 'days_until', 'portal_link', 'business_name'],
  },
  {
    message_type: 'portal_invitation_reminder', template_name: 'portal_nudge', template_language: 'de_DE', enabled: true,
    template_params: ['invitation_link'],
    allowed_params: ['customer_name', 'invitation_link', 'expiry_date', 'business_name'],
  },
];

function Harness({ onState }: { onState: (t: WhatsAppMessageTemplate[]) => void }) {
  const [templates, setTemplates] = useState(initial);
  return (
    <WhatsAppMessageTemplates
      templates={templates}
      onChange={(next) => { setTemplates(next); onState(next); }}
    />
  );
}

describe('WhatsAppMessageTemplates', () => {
  it('lists each kind with its allowed parameters and positions', () => {
    render(<Harness onState={() => {}} />);
    const reminder = screen.getByTestId('whatsapp-template-event_reminder');
    expect(within(reminder).getByText('Event reminder')).toBeInTheDocument();
    expect(within(reminder).getByText('{{3}}')).toBeInTheDocument();
    expect(within(reminder).getByLabelText('Event reminder: Days until the event')).not.toBeChecked();
    const invite = screen.getByTestId('whatsapp-template-portal_invitation_reminder');
    expect(within(invite).getByLabelText('Customer portal invitation reminder: Invitation link')).toBeChecked();
    expect(within(invite).queryByText('Days until the event')).toBeNull();
  });

  it('edits name, enabled flag and parameter order', async () => {
    const user = userEvent.setup();
    let state = initial;
    render(<Harness onState={(t) => { state = t; }} />);
    const reminder = screen.getByTestId('whatsapp-template-event_reminder');

    await user.type(within(reminder).getByLabelText('Template name'), 'wedding_soon');
    await user.click(within(reminder).getByLabelText('Send Event reminder'));
    await user.click(within(reminder).getByLabelText('Event reminder: Days until the event'));
    // Move the newly added 4th parameter up one place.
    const upButtons = within(reminder).getAllByLabelText('Move up');
    await user.click(upButtons[upButtons.length - 1]);

    const tpl = state.find((t) => t.message_type === 'event_reminder')!;
    expect(tpl.template_name).toBe('wedding_soon');
    expect(tpl.enabled).toBe(true);
    expect(tpl.template_params).toEqual(['customer_name', 'event_name', 'days_until', 'event_date']);
    expect(messageTemplatesValid(state)).toBe(true);
  });

  it('flags a name Meta would reject and an enabled kind without a name', async () => {
    const user = userEvent.setup();
    let state = initial;
    render(<Harness onState={(t) => { state = t; }} />);
    const invite = screen.getByTestId('whatsapp-template-portal_invitation_reminder');
    const name = within(invite).getByLabelText('Template name');

    await user.clear(name);
    expect(within(invite).getByText('A template name is required to enable this message.')).toBeInTheDocument();
    expect(messageTemplatesValid(state)).toBe(false);

    await user.type(name, 'Portal-Nudge');
    expect(within(invite).getByText(/lowercase letters, digits and underscores/)).toBeInTheDocument();
    expect(messageTemplatesValid(state)).toBe(false);
  });
});
