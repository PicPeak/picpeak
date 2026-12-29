/**
 * Branding and Email host cards that store their own data (saveCard.ts). The
 * page's one save bar covers them: an edit in a card turns it on, and saving
 * writes that card without writing the rest of the page.
 */
import React from 'react';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { beforeEach, expect, it, vi } from 'vitest';
import { ConfirmDialogProvider } from '../../../components/common/ConfirmDialog';
import { ThemeProvider } from '../../../contexts/ThemeContext';

vi.mock('react-i18next', async () => {
  const actual = await vi.importActual<typeof import('react-i18next')>('react-i18next');
  const t = (k: string, fb?: unknown) => (typeof fb === 'string' ? fb : k);
  return { ...actual, useTranslation: () => ({ t, i18n: { language: 'en' } }) };
});
vi.mock('react-toastify', () => ({ toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() } }));
vi.mock('../../../contexts/FeatureFlagsContext', () => ({
  useFeatureFlags: () => ({ flags: { messaging: true, customerPortal: true } }),
  useFeatureEnabled: () => true,
}));
vi.mock('../../../hooks/usePublicSettings', () => ({ PUBLIC_SETTINGS_QUERY_KEY: ['public-settings'], usePublicSettings: () => ({ data: {} }) }));

const m = vi.hoisted(() => ({
  put: vi.fn(async () => ({ data: {} })), updateBranding: vi.fn(async () => undefined), updateTheme: vi.fn(async () => undefined),
  updateSettings: vi.fn(async () => undefined), updateConfig: vi.fn(async () => undefined), saveMail: vi.fn(async () => undefined),
}));
vi.mock('../../../config/api', async () => {
  const actual = await vi.importActual<typeof import('../../../config/api')>('../../../config/api');
  return { ...actual, api: { get: async () => ({ data: { customer_show_logo: true, customer_show_company_name: true } }), put: m.put } };
});
vi.mock('../../../services/settings.service', async () => {
  const actual = await vi.importActual<typeof import('../../../services/settings.service')>('../../../services/settings.service');
  return {
    ...actual,
    settingsService: {
      ...actual.settingsService,
      getSettingsByType: async () => ({}), getAllSettings: async () => ({}),
      updateBranding: m.updateBranding, updateTheme: m.updateTheme, updateSettings: m.updateSettings,
    },
  };
});
vi.mock('../../../services/fonts.service', () => ({ fontsService: { list: async () => [] }, extractFamilyName: (s: string) => s, FONTS_QUERY_KEY: ['fonts'] }));
vi.mock('../../../services/businessProfile.service', () => ({ businessProfileService: { get: async () => ({ profile: {} }), update: vi.fn() } }));
vi.mock('../../../services/email.service', () => ({
  emailService: {
    getConfig: async () => ({ smtp_host: 'smtp.example.com', smtp_port: 587, smtp_user: '', smtp_pass: '', from_email: 'a@example.com', from_name: '' }),
    getTemplates: async () => [], getTemplate: async () => null,
    listMailAccounts: async () => [{ account_key: 'customers', imap_host: 'imap.example.com', imap_port: 993, imap_secure: true, imap_user: 'hello@example.com', enabled: true }],
    updateConfig: m.updateConfig, saveMailAccount: m.saveMail,
  },
}));
vi.mock('../../../components/admin/PdfTypographyCard', () => ({ PdfTypographyCard: () => null }));
vi.mock('../../../components/admin/PdfThemeCard', () => ({
  PdfThemeCard: () => null,
  usePdfThemeDrafts: () => ({ isDirty: false, invalidScopes: [], save: async () => [], discard: () => {} }),
}));
vi.mock('../../../components/admin/EmailTemplateEditor', () => ({ EmailTemplateEditor: () => null }));
vi.mock('../../../components/admin', async () => {
  const actual = await vi.importActual<typeof import('../../../components/admin')>('../../../components/admin');
  return { ...actual, GalleryPreview: () => null };
});

import { BrandingPage } from '../BrandingPage';
import { EmailConfigPage } from '../EmailConfigPage';

const open = (page: React.ReactElement) => render(
  <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
    <MemoryRouter><ConfirmDialogProvider><ThemeProvider>{page}</ThemeProvider></ConfirmDialogProvider></MemoryRouter>
  </QueryClientProvider>,
);
const button = (name: string) => within(screen.getByTestId('settings-save-bar')).getByRole('button', { name });

beforeEach(() => vi.clearAllMocks());

it('Branding saves the customer header switches, and nothing else, when only they changed', async () => {
  open(<BrandingPage />);
  const logo = await screen.findByRole('switch', { name: /show logo in customer header/i });
  await waitFor(() => expect(button('Save changes')).toBeDisabled());
  fireEvent.click(logo);
  await waitFor(() => expect(button('Save changes')).toBeEnabled());
  fireEvent.click(button('Save changes'));
  await waitFor(() => expect(m.put).toHaveBeenCalledWith('/admin/settings/customer-surface', { customer_show_logo: false }));
  expect(m.updateBranding).not.toHaveBeenCalled();
  expect(m.updateTheme).not.toHaveBeenCalled();
});

it('Branding discards the switches too', async () => {
  open(<BrandingPage />);
  const logo = await screen.findByRole('switch', { name: /show logo in customer header/i });
  fireEvent.click(logo);
  await waitFor(() => expect(button('Discard')).toBeEnabled());
  fireEvent.click(button('Discard'));
  expect(logo).toBeChecked();
});

it('Email saves the customer mailbox, and nothing else, when only it changed', async () => {
  open(<EmailConfigPage />);
  fireEvent.change(await screen.findByDisplayValue('imap.example.com'), { target: { value: 'mail.example.com' } });
  await waitFor(() => expect(button('Save changes')).toBeEnabled());
  fireEvent.click(button('Save changes'));
  await waitFor(() => expect(m.saveMail).toHaveBeenCalledWith(expect.objectContaining({ imap_host: 'mail.example.com' })));
  expect(m.updateConfig).not.toHaveBeenCalled();
  expect(m.updateSettings).not.toHaveBeenCalled();
});

it('Email discards the customer mailbox too', async () => {
  open(<EmailConfigPage />);
  fireEvent.change(await screen.findByDisplayValue('imap.example.com'), { target: { value: 'mail.example.com' } });
  await waitFor(() => expect(button('Discard')).toBeEnabled());
  fireEvent.click(button('Discard'));
  expect(await screen.findByDisplayValue('imap.example.com')).toBeInTheDocument();
});
