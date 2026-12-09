/**
 * The customer WhatsApp opt-in (migration 394): a checkbox with the note that
 * the customer must have agreed, the consent date while on, and a warning
 * when no phone number is set.
 */
import React from 'react';
import { describe, it, expect, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { CustomerWhatsAppConsentCard } from '../CustomerWhatsAppConsentCard';

vi.mock('react-i18next', async () => ({
  ...(await vi.importActual<typeof import('react-i18next')>('react-i18next')),
  useTranslation: () => ({
    t: (key: string, fallback?: unknown, opts?: Record<string, unknown>) => {
      const text = typeof fallback === 'string' ? fallback : key;
      return opts ? text.replace(/\{\{(\w+)\}\}/g, (_m, k) => String(opts[k] ?? '')) : text;
    },
  }),
}));

const formatDate = (value: string) => `on ${value.slice(0, 10)}`;

describe('CustomerWhatsAppConsentCard', () => {
  it('is off by default and explains that the customer must have agreed', async () => {
    const onChange = vi.fn();
    render(<CustomerWhatsAppConsentCard checked={false} onChange={onChange} phone="+41 79 000 00 00" formatDate={formatDate} />);
    const box = screen.getByRole('checkbox', { name: /Customer agreed to WhatsApp messages/ });
    expect(box).not.toBeChecked();
    expect(screen.getByText(/once the customer has agreed/)).toBeInTheDocument();
    expect(screen.queryByText(/^Since/)).toBeNull();

    await userEvent.click(box);
    expect(onChange).toHaveBeenCalledWith(true);
  });

  it('shows since when, and warns when there is no phone number', () => {
    const { rerender } = render(
      <CustomerWhatsAppConsentCard checked onChange={() => {}} since="2026-12-01T10:00:00.000Z" phone="+41 79 000 00 00" formatDate={formatDate} />,
    );
    expect(screen.getByRole('checkbox')).toBeChecked();
    expect(screen.getByText('Since on 2026-12-01')).toBeInTheDocument();
    expect(screen.queryByRole('note')).toBeNull();

    rerender(<CustomerWhatsAppConsentCard checked onChange={() => {}} since={null} phone="  " formatDate={formatDate} />);
    expect(screen.getByRole('note')).toHaveTextContent('No phone number is set');
  });
});
