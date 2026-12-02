/**
 * Settings → General: the welcome message field names the Markdown the
 * gallery renders (issue 2701).
 */
import { describe, it, expect, vi } from 'vitest';
import { render, screen } from '@testing-library/react';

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
    render(<GeneralSection f={eventFieldsFromEvent(event, null)} set={() => undefined} phoneFieldEnabled={false} event={event} />);
    const hint = screen.getByText(/\*\*bold\*\*, \*italic\*, \[link text\]\(https:\/\/…\)/);
    expect(hint).toHaveAttribute('id', 'settings-welcome-hint');
  });
});
