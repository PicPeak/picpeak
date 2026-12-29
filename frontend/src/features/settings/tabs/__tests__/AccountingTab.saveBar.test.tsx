/**
 * Settings → Accounting has one save bar for the rates, the VAT maps and the
 * chart-of-accounts mappings. Each part stores its own data, so only the
 * changed parts are written, and one that is refused stays unsaved.
 */
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { toast } from 'react-toastify';
import { beforeEach, expect, it, vi } from 'vitest';
import { ConfirmDialogProvider } from '../../../../components/common/ConfirmDialog';

vi.mock('react-i18next', async () => {
  const actual = await vi.importActual<typeof import('react-i18next')>('react-i18next');
  const t = (k: string, fb?: unknown) => (typeof fb === 'string' ? fb : k);
  return { ...actual, useTranslation: () => ({ t, i18n: { language: 'en' } }) };
});
vi.mock('react-toastify', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock('../../../../contexts/FeatureFlagsContext', () => ({ useFeatureFlags: () => ({ flags: {} }) }));
const m = vi.hoisted(() => ({ settings: vi.fn(), profile: vi.fn(), ledger: vi.fn(), category: vi.fn() }));
vi.mock('../../../../services/accounting.service', () => ({
  categoryLabel: (c: { name: string }) => c.name,
  accountingService: {
    getSettings: async () => ({
      accounting_km_rate_minor: 70, accounting_per_diem_rate_minor: 0, accounting_require_proof: false,
      accounting_rebill_attach_proof: false, accounting_vat_registered: true, accounting_vat_reclaim_countries: [],
    }),
    updateSettings: m.settings,
  },
}));
vi.mock('../../../../services/businessProfile.service', () => ({
  businessProfileService: { get: async () => ({ profile: { vatLabel: 'MwSt.' } }), update: m.profile },
}));
vi.mock('../../../../services/vatCodes.service', () => ({ vatCodesService: { listOutput: async () => [] } }));
vi.mock('../../../../services/ledger.service', () => ({
  ledgerService: {
    listAccounts: async () => [{ id: 3, number: '6800', name: 'Other', type: 'expense', active: true }],
    listVatCodes: async () => [{ id: 2, code: 'VST81', name: 'Input', rate: 8.1, direction: 'input', active: true }],
    getMappings: async () => ({ settings: {}, categories: [{ id: 12, name: 'Misc', ledger_account_id: null }] }),
    updateSettings: m.ledger,
    setCategoryAccount: m.category,
  },
}));

import { AccountingTab } from '../AccountingTab';

const pick = (label: string, value: string) => fireEvent.change(
  within(screen.getByText(label).parentElement!).getByRole('combobox'), { target: { value } });
const bar = () => within(screen.getByTestId('settings-save-bar'));
const save = () => bar().getByRole('button', { name: 'Save changes' });

beforeEach(async () => {
  vi.clearAllMocks();
  m.settings.mockResolvedValue({}); m.profile.mockResolvedValue({}); m.ledger.mockResolvedValue({}); m.category.mockResolvedValue({});
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(<QueryClientProvider client={qc}><ConfirmDialogProvider><AccountingTab /></ConfirmDialogProvider></QueryClientProvider>);
  await screen.findByText('Misc');
  await screen.findByText('import_goods');
});

it('writes only the managers when only they changed, and says so once', async () => {
  expect(screen.getAllByRole('button', { name: /^save/i })).toHaveLength(1);
  expect(save()).toBeDisabled();
  pick('import_goods', 'VST81');
  pick('Misc', '3');
  await waitFor(() => expect(save()).toBeEnabled());
  fireEvent.click(save());
  await waitFor(() => expect(m.category).toHaveBeenCalledWith(12, 3));
  expect(m.ledger).toHaveBeenCalledWith({ ledger_vat_map: { import_goods: 'VST81' } });
  await waitFor(() => expect(toast.success).toHaveBeenCalledTimes(1));
  expect(m.settings).not.toHaveBeenCalled();
  expect(m.profile).not.toHaveBeenCalled();
});

it('still saves the managers when the rates are refused, and names no success', async () => {
  m.settings.mockRejectedValue(new Error('refused'));
  fireEvent.change(screen.getByDisplayValue('MwSt.'), { target: { value: 'VAT' } });
  pick('Misc', '3');
  await waitFor(() => expect(save()).toBeEnabled());
  fireEvent.click(save());
  await waitFor(() => expect(m.category).toHaveBeenCalledWith(12, 3));
  await waitFor(() => expect(toast.error).toHaveBeenCalledTimes(1));
  expect(toast.success).not.toHaveBeenCalled();
  await waitFor(() => expect(save()).toBeEnabled());
});

it('discards every part', async () => {
  fireEvent.change(screen.getByDisplayValue('MwSt.'), { target: { value: 'VAT' } });
  pick('Misc', '3');
  await waitFor(() => expect(save()).toBeEnabled());
  fireEvent.click(bar().getByRole('button', { name: 'Discard' }));
  await waitFor(() => expect(save()).toBeDisabled());
  expect(screen.getByDisplayValue('MwSt.')).toBeInTheDocument();
  expect(within(screen.getByText('Misc').parentElement!).getByRole('combobox')).toHaveValue('');
});
