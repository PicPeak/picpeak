/**
 * Cards whose fields save with the bar of the page around them (saveCard.ts):
 * none has a Save button of its own, each reports its edits, sends only what
 * changed, keeps the edits when the save fails, and discards on request.
 */
import React from 'react';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { toast } from 'react-toastify';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ConfirmDialogProvider } from '../../common/ConfirmDialog';
import { SettingsSaveBar } from '../SettingsSaveBar';
import { useSaveCardHost, type SaveCardHandle, type SaveCardProps } from '../saveCard';
import { CustomerDashboardBrandingCard } from '../CustomerDashboardBrandingCard';
import { CustomerMailboxCard } from '../CustomerMailboxCard';
import { VatCodesManager } from '../VatCodesManager';
import { ChartOfAccountsManager } from '../ChartOfAccountsManager';

vi.mock('react-i18next', async () => {
  const actual = await vi.importActual<typeof import('react-i18next')>('react-i18next');
  return { ...actual, useTranslation: () => ({ t: (k: string, fb?: unknown) => (typeof fb === 'string' ? fb : k), i18n: { language: 'en' } }) };
});
vi.mock('react-toastify', () => ({ toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() } }));

const m = vi.hoisted(() => ({
  apiGet: vi.fn(), apiPut: vi.fn(), listMail: vi.fn(), saveMail: vi.fn(),
  getMappings: vi.fn(), updateSettings: vi.fn(), setCategoryAccount: vi.fn(),
}));
vi.mock('../../../config/api', () => ({ api: { get: m.apiGet, put: m.apiPut } }));
vi.mock('../../../services/email.service', () => ({ emailService: { listMailAccounts: m.listMail, saveMailAccount: m.saveMail } }));
vi.mock('../../../services/ledger.service', () => ({
  ledgerService: {
    getMappings: m.getMappings,
    updateSettings: m.updateSettings,
    setCategoryAccount: m.setCategoryAccount,
    listAccounts: async () => [
      { id: 1, number: '1000', name: 'Cash', type: 'asset', active: true },
      { id: 2, number: '6700', name: 'Travel', type: 'expense', active: true },
      { id: 3, number: '6800', name: 'Other', type: 'expense', active: true },
    ],
    listVatCodes: async () => [
      { id: 1, code: 'UST81', name: 'Output', rate: 8.1, direction: 'output', active: true },
      { id: 2, code: 'VST81', name: 'Input', rate: 8.1, direction: 'input', active: true },
    ],
  },
}));

type Card = React.ForwardRefExoticComponent<SaveCardProps & React.RefAttributes<SaveCardHandle>>;
function renderCard(CardUnderTest: Card) {
  const Page: React.FC = () => {
    const host = useSaveCardHost();
    return (
      <>
        <CardUnderTest {...host.card} />
        <SettingsSaveBar isDirty={host.dirty} isSaving={host.saving} onSave={() => { void host.save(); }} onDiscard={host.discard} />
      </>
    );
  };
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(<QueryClientProvider client={qc}><ConfirmDialogProvider><Page /></ConfirmDialogProvider></QueryClientProvider>);
  return qc;
}
const bar = () => within(screen.getByTestId('settings-save-bar'));
const save = () => bar().getByRole('button', { name: 'Save changes' });
const discard = () => bar().getByRole('button', { name: 'Discard' });
const selectAfter = (label: string) => {
  const row = screen.getByText(label).parentElement!;
  return within(row).getByRole('combobox') as HTMLSelectElement;
};

const mailbox = { id: 4, account_key: 'customers', imap_host: 'imap.example.com', imap_port: 993, imap_secure: 1, imap_user: 'hello@example.com', imap_pass: '********', imap_folder: 'INBOX', smtp_port: 587, smtp_secure: 0, enabled: 1 };
const mappings = () => ({
  settings: { ledger_account_cash: '1000', ledger_vat_map: { domestic: 'VST81' }, ledger_output_vat_map: {} },
  categories: [{ id: 11, name: 'Fuel', ledger_account_id: 2 }, { id: 12, name: 'Misc', ledger_account_id: null }],
});

beforeEach(() => {
  vi.clearAllMocks();
  m.apiGet.mockResolvedValue({ data: { customer_show_logo: true, customer_show_company_name: true } });
  m.apiPut.mockResolvedValue({ data: {} });
  m.listMail.mockResolvedValue([mailbox]);
  m.saveMail.mockResolvedValue(undefined);
  m.getMappings.mockImplementation(async () => mappings());
  m.updateSettings.mockResolvedValue({ updated: [] });
  m.setCategoryAccount.mockResolvedValue({});
});

describe('CustomerDashboardBrandingCard', () => {
  it('saves the changed switch only, with the page', async () => {
    renderCard(CustomerDashboardBrandingCard);
    const logo = await screen.findByRole('switch', { name: /show logo/i });
    expect(screen.getAllByRole('button', { name: /save/i })).toHaveLength(1);
    expect(save()).toBeDisabled();
    fireEvent.click(logo);
    await waitFor(() => expect(save()).toBeEnabled());
    fireEvent.click(save());
    await waitFor(() => expect(m.apiPut).toHaveBeenCalledWith('/admin/settings/customer-surface', { customer_show_logo: false }));
  });

  it('puts the switch back on discard', async () => {
    renderCard(CustomerDashboardBrandingCard);
    const logo = await screen.findByRole('switch', { name: /show logo/i });
    fireEvent.click(logo);
    await waitFor(() => expect(discard()).toBeEnabled());
    fireEvent.click(discard());
    expect(logo).toBeChecked();
    await waitFor(() => expect(save()).toBeDisabled());
  });

  it('offers a retry instead of switches it could not load', async () => {
    m.apiGet.mockRejectedValue(new Error('offline'));
    renderCard(CustomerDashboardBrandingCard);
    await waitFor(() => expect(m.apiGet).toHaveBeenCalled());
    expect(await screen.findByRole('button', { name: /try again|retry/i })).toBeInTheDocument();
    expect(screen.queryByRole('switch')).toBeNull();
  });
});

describe('CustomerMailboxCard', () => {
  it('starts clean with the 0/1 flags of SQLite, and is clean again when a flag is put back', async () => {
    renderCard(CustomerMailboxCard);
    const poll = await screen.findByRole('checkbox');
    expect(poll).toBeChecked();
    expect(save()).toBeDisabled();
    fireEvent.click(poll);
    await waitFor(() => expect(save()).toBeEnabled());
    fireEvent.click(poll);
    await waitFor(() => expect(save()).toBeDisabled());
  });

  it('saves with the page, and has no Save button of its own', async () => {
    renderCard(CustomerMailboxCard);
    fireEvent.change(await screen.findByDisplayValue('imap.example.com'), { target: { value: 'mail.example.com' } });
    expect(screen.getAllByRole('button', { name: /save/i })).toHaveLength(1);
    await waitFor(() => expect(save()).toBeEnabled());
    m.listMail.mockResolvedValue([{ ...mailbox, imap_host: 'mail.example.com' }]);
    fireEvent.click(save());
    await waitFor(() => expect(m.saveMail).toHaveBeenCalledWith(expect.objectContaining({ account_key: 'customers', imap_host: 'mail.example.com', imap_pass: '********' })));
    await waitFor(() => expect(save()).toBeDisabled());
  });

  it('names itself and stays unsaved when a required field is empty', async () => {
    renderCard(CustomerMailboxCard);
    fireEvent.change(await screen.findByDisplayValue('imap.example.com'), { target: { value: '' } });
    await waitFor(() => expect(save()).toBeEnabled());
    fireEvent.click(save());
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(expect.stringMatching(/^Customer mailbox.*required/)));
    expect(m.saveMail).not.toHaveBeenCalled();
    expect(save()).toBeEnabled();
  });
});

describe('VatCodesManager', () => {
  it('sends the changed map whole and leaves the other one out', async () => {
    renderCard(VatCodesManager);
    await screen.findByText('8.1%');
    expect(screen.queryByRole('button', { name: /save mappings/i })).toBeNull();
    fireEvent.change(selectAfter('import_goods'), { target: { value: 'VST81' } });
    await waitFor(() => expect(save()).toBeEnabled());
    fireEvent.click(save());
    await waitFor(() => expect(m.updateSettings).toHaveBeenCalledWith({ ledger_vat_map: { domestic: 'VST81', import_goods: 'VST81' } }));
  });
});

describe('ChartOfAccountsManager', () => {
  it('holds a category choice back until the save', async () => {
    renderCard(ChartOfAccountsManager);
    await screen.findByText('ledger_account_cash');
    fireEvent.change(selectAfter('Misc'), { target: { value: '3' } });
    await waitFor(() => expect(save()).toBeEnabled());
    expect(m.setCategoryAccount).not.toHaveBeenCalled();
    fireEvent.click(save());
    await waitFor(() => expect(m.setCategoryAccount).toHaveBeenCalledWith(12, 3));
    expect(m.setCategoryAccount).toHaveBeenCalledTimes(1);
    expect(m.updateSettings).not.toHaveBeenCalled();
  });

  it('keeps an edit through the refetch another card causes', async () => {
    const qc = renderCard(ChartOfAccountsManager);
    await screen.findByText('ledger_account_cash');
    fireEvent.change(selectAfter('ledger_account_cash'), { target: { value: '6700' } });
    m.getMappings.mockImplementation(async () => {
      const next = mappings();
      next.categories[1].ledger_account_id = 3;
      return next;
    });
    await act(() => qc.invalidateQueries({ queryKey: ['ledger-mappings'] }));
    await waitFor(() => expect(selectAfter('Misc').value).toBe('3'));
    expect(selectAfter('ledger_account_cash').value).toBe('6700');
  });

  it('counts what went through as saved when a later part fails', async () => {
    m.setCategoryAccount.mockRejectedValue(new Error('refused'));
    renderCard(ChartOfAccountsManager);
    await screen.findByText('ledger_account_cash');
    fireEvent.change(selectAfter('ledger_account_cash'), { target: { value: '6700' } });
    fireEvent.change(selectAfter('Misc'), { target: { value: '3' } });
    // Not even the refetch can tell: only the save itself knows.
    m.getMappings.mockRejectedValue(new Error('offline'));
    await waitFor(() => expect(save()).toBeEnabled());
    fireEvent.click(save());
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Chart of accounts: refused'));
    expect(m.updateSettings).toHaveBeenCalledWith({ ledger_account_cash: '6700' });
    await waitFor(() => expect(save()).toBeEnabled());
    // Only the refused part is tried again.
    m.setCategoryAccount.mockResolvedValue({});
    fireEvent.click(save());
    await waitFor(() => expect(m.setCategoryAccount).toHaveBeenCalledTimes(2));
    expect(m.updateSettings).toHaveBeenCalledTimes(1);
  });
});
