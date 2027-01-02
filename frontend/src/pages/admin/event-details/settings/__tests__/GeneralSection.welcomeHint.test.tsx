/**
 * Settings → General: the welcome message field names the Markdown the
 * gallery renders (issue 2701).
 */
import { describe, it, expect, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

import { GeneralSection } from '../sections';
import { eventFieldsFromEvent } from '../draft';
import type { Event } from '../../../../../types';

vi.mock('../../../../../hooks/usePermission', () => ({ usePermission: () => true }));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, fallback?: unknown) => (typeof fallback === 'string' ? fallback : key),
    i18n: { language: 'en' },
  }),
  initReactI18next: { type: '3rdParty', init: () => {} },
}));
vi.mock('../../../../../components/admin/CustomerAccountPicker', () => ({ CustomerAccountPicker: () => null }));
vi.mock('../../../../../components/admin/TeamMemberPicker', () => ({ TeamMemberPicker: () => null }));

describe('GeneralSection — welcome message hint', () => {
  it('names the supported Markdown next to the welcome message field', () => {
    const event = { id: 1, event_name: 'G', welcome_message: 'Hi' } as unknown as Event;
    render(<QueryClientProvider client={new QueryClient()}><GeneralSection f={eventFieldsFromEvent(event, null)} set={() => undefined} phoneFieldEnabled={false} event={event} /></QueryClientProvider>);
    const hint = screen.getByText(/\*\*bold\*\*, \*italic\*, \[link text\]\(https:\/\/…\)/);
    expect(hint).toHaveAttribute('id', 'settings-welcome-hint');
  });

  it('caps the welcome message and its translations at 10,000 characters as a person counts them', () => {
    const event = { id: 1, event_name: 'G', welcome_message: '' } as unknown as Event;
    const set = vi.fn();
    render(<QueryClientProvider client={new QueryClient()}><GeneralSection f={eventFieldsFromEvent(event, null)} set={set} phoneFieldEnabled={false} event={event} /></QueryClientProvider>);
    const field = document.getElementById('settings-welcome') as HTMLTextAreaElement;
    expect(field).not.toHaveAttribute('maxLength');
    fireEvent.change(field, { target: { value: '\u{1F600}'.repeat(10001) } });
    const sent = set.mock.calls.at(-1)?.[0].welcome_message as string;
    expect(Array.from(sent)).toHaveLength(10000);
  });
});

