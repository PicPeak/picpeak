import React from 'react';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { api } from '../../../../config/api';
import { WebhooksTab } from '../WebhooksTab';

vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: vi.fn() },
  useTranslation: () => ({
    i18n: { language: 'en' },
    t: (key: string, fallback?: unknown) => {
      if (typeof fallback === 'string') return fallback;
      if (fallback && typeof fallback === 'object' && 'defaultValue' in fallback) {
        return String((fallback as { defaultValue: string }).defaultValue);
      }
      return key;
    },
  }),
}));

vi.mock('react-toastify', () => ({ toast: { error: vi.fn(), success: vi.fn() } }));
vi.mock('../../../../config/api', () => ({
  api: { get: vi.fn(), post: vi.fn(), put: vi.fn(), delete: vi.fn() },
}));
vi.mock('../../../../hooks/useLocalizedDate', () => ({
  useLocalizedDate: () => ({ formatDateTime: (d: Date) => d.toISOString() }),
}));

const SAMPLE_WEBHOOK = {
  id: 7,
  name: 'Studio Telegram',
  url: 'https://api.telegram.org/bot123/sendMessage',
  events: ['selection.submitted', 'selection.changed'],
  active: true,
  secret_preview: 'abcd1234',
  filter: { 'data.event.event_type': 'wedding' },
  template: '{"chat_id":"1","text":"${data.event.event_name}"}',
  exclude_pii: true,
  preset: 'telegram',
  created_at: '2026-10-01T10:00:00Z',
  updated_at: '2026-10-01T10:00:00Z',
  last_success_at: null,
  last_failure_at: null,
  owner_username: 'admin',
};

function renderTab() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  render(
    <MemoryRouter>
      <QueryClientProvider client={client}>
        <WebhooksTab />
      </QueryClientProvider>
    </MemoryRouter>,
  );
  return { user: userEvent.setup() };
}

describe('WebhooksTab', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(api.get).mockResolvedValue({ data: [SAMPLE_WEBHOOK] });
    vi.mocked(api.post).mockResolvedValue({ data: { secret: 'whsec_test_123' } });
    vi.mocked(api.put).mockResolvedValue({ data: SAMPLE_WEBHOOK });
  });

  it('lists upload.completed, upload.failed, and selection.changed and supports presets + exclude_pii', async () => {
    const { user } = renderTab();
    expect(await screen.findByText('upload.completed')).toBeInTheDocument();
    expect(screen.getByText('upload.failed')).toBeInTheDocument();
    expect(screen.getByText('selection.changed')).toBeInTheDocument();
    expect(screen.getByText('No PII')).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Telegram' }));
    expect(screen.getByPlaceholderText('https://api.telegram.org/bot<TOKEN>/sendMessage')).toBeInTheDocument();
    const textareas = screen.getAllByRole('textbox');
    const templateArea = textareas[textareas.length - 1] as HTMLTextAreaElement;
    expect(templateArea.value).toContain('YOUR_CHAT_ID');

    await user.type(screen.getByPlaceholderText('e.g. n8n WhatsApp'), 'My Bot');
    await user.type(screen.getByPlaceholderText('https://api.telegram.org/bot<TOKEN>/sendMessage'), 'https://api.telegram.org/botxyz/sendMessage');
    await user.click(screen.getByRole('checkbox', { name: /Exclude customer contact data/i }));
    await user.click(screen.getByRole('button', { name: 'Create Webhook' }));

    await waitFor(() => {
      expect(api.post).toHaveBeenCalledWith('/admin/webhooks', expect.objectContaining({
        name: 'My Bot',
        url: 'https://api.telegram.org/botxyz/sendMessage',
        exclude_pii: true,
        preset: 'telegram',
        events: ['selection.submitted', 'selection.changed', 'upload.completed', 'upload.failed'],
      }));
    });
  });

  it('allows editing an existing webhook and saving via PUT', async () => {
    const { user } = renderTab();
    await user.click(await screen.findByRole('button', { name: 'Edit' }));

    const nameInput = screen.getByPlaceholderText('e.g. n8n WhatsApp') as HTMLInputElement;
    expect(nameInput.value).toBe('Studio Telegram');
    await user.clear(nameInput);
    await user.type(nameInput, 'Updated Hook');

    await user.click(screen.getByRole('button', { name: 'Save changes' }));
    await waitFor(() => {
      expect(api.put).toHaveBeenCalledWith('/admin/webhooks/7', expect.objectContaining({
        name: 'Updated Hook',
        exclude_pii: true,
        preset: 'telegram',
      }));
    });
  });

  it('supports WhatsApp, Slack, and Discord presets with tailored templates and URL placeholders', async () => {
    const { user } = renderTab();
    await screen.findByText('upload.completed');

    await user.click(screen.getByRole('button', { name: 'WhatsApp' }));
    expect(screen.getByPlaceholderText('https://n8n.example.com/webhook/whatsapp')).toBeInTheDocument();
    let textareas = screen.getAllByRole('textbox');
    expect((textareas[textareas.length - 1] as HTMLTextAreaElement).value).toContain('"message"');

    await user.click(screen.getByRole('button', { name: 'Slack' }));
    expect(screen.getByPlaceholderText('https://hooks.slack.com/services/T000/B000/XXXX')).toBeInTheDocument();
    textareas = screen.getAllByRole('textbox');
    expect((textareas[textareas.length - 1] as HTMLTextAreaElement).value).toContain('"text"');

    await user.click(screen.getByRole('button', { name: 'Discord' }));
    expect(screen.getByPlaceholderText('https://discord.com/api/webhooks/<ID>/<TOKEN>')).toBeInTheDocument();
    textareas = screen.getAllByRole('textbox');
    expect((textareas[textareas.length - 1] as HTMLTextAreaElement).value).toContain('"content"');
  });
});
