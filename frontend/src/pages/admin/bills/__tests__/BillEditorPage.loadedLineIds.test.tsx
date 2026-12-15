/**
 * The invoice editor sends the line ids it loaded, so the server can refuse a
 * save that would delete a re-billed line added while the editor was open
 * (409 INVOICE_LINES_CHANGED). After that refusal the editor fetches the
 * invoice again: otherwise it would re-send the same old copy and be refused
 * on every save.
 */
import React, { createRef } from 'react';
import { act, render, screen, waitFor } from '@testing-library/react';
import { vi } from 'vitest';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter } from 'react-router-dom';

vi.mock('react-i18next', async () => {
  const actual = await vi.importActual<typeof import('react-i18next')>('react-i18next');
  return {
    ...actual,
    useTranslation: () => ({ t: (k: string, fb?: unknown) => (typeof fb === 'string' ? fb : k), i18n: { language: 'en' } }),
  };
});
vi.mock('react-toastify', () => ({ toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() } }));
// Shared fields (date input, settings hooks) read settings over the API; no
// network in this test.
vi.mock('../../../../config/api', () => ({
  api: { get: () => Promise.resolve({ data: {} }), post: () => Promise.resolve({ data: {} }), put: () => Promise.resolve({ data: {} }) },
}));
vi.mock('../../../../hooks/usePermission', () => ({ usePermission: () => true }));
vi.mock('../../../../contexts/FeatureFlagsContext', () => ({ useFeatureEnabled: () => false }));
vi.mock('../../../../contexts/UnsavedChangesContext', () => ({ useLeaveGuard: () => undefined }));
vi.mock('../../../../contexts/AdminAuthContext', () => ({ useAdminAuth: () => ({ user: { id: 1 } }) }));
vi.mock('../../../../hooks/useUkBusiness', () => ({ useUkBusiness: () => false }));
vi.mock('../../projects/useProjectPrefill', () => ({ useProjectPrefill: () => ({ prefill: null, isLoading: false }) }));
vi.mock('../../../../components/admin/CustomerPicker', () => ({ CustomerPicker: () => null }));
vi.mock('../../../../components/admin/VatRateSelect', () => ({ VatRateSelect: () => null }));
vi.mock('../../../../components/admin/InstallmentsPanel', () => ({ InstallmentsPanel: () => null }));
vi.mock('../../../../components/admin/DocumentHeader', () => ({ DocumentHeader: () => null }));
vi.mock('../../../../components/admin/DocumentEditorFields', () => ({
  CcPdfField: () => null,
  PaymentTermSelects: () => null,
  useDefaultOutputVat: () => null,
  useDefaultPaymentTemplates: () => ({ netDaysTemplates: [], timingTemplates: [], appSettings: {}, defaults: {} }),
}));
vi.mock('../../../../components/admin/LineItemsTable', async () => {
  const actual = await vi.importActual<typeof import('../../../../components/admin/LineItemsTable')>('../../../../components/admin/LineItemsTable');
  // The descriptions show when the form has hydrated from the loaded invoice:
  // a save before that has no customer yet and never reaches update.
  return {
    ...actual,
    LineItemsTable: ({ items }: { items: Array<{ description: string }> }) => (
      <ul>{items.map((li) => <li key={li.description}>{li.description}</li>)}</ul>
    ),
  };
});
vi.mock('../../../../services/businessProfile.service', () => ({ businessProfileService: { listBankAccounts: () => Promise.resolve([]), get: () => Promise.resolve({}) } }));
vi.mock('../../../../services/quotes.service', () => ({ quotesService: { listLineItemPresets: () => Promise.resolve([]) } }));
vi.mock('../../../../services/quoteCatalog.service', () => ({ quoteCatalogService: { listPackages: () => Promise.resolve([]) } }));
vi.mock('../../../../services/contracts.service', () => ({ contractsService: {} }));
vi.mock('../../../../services/customerAdmin.service', () => ({ customerAdminService: {} }));

const line = (id: number, position: number, description: string) => ({
  id, position, quantity: 1, description, unitPriceMinor: 1000, lineTotalMinor: 1000, sourceIncomingInvoice: null,
});
const invoiceWith = (lineItems: ReturnType<typeof line>[]) => ({
  invoice: {
    id: 7, invoiceNumber: null, kind: 'invoice', status: 'scheduled', currency: 'CHF', customerAccountId: 3,
    customer: { email: 'anna@example.com', displayName: 'Anna Muster', companyName: null, isPassive: false },
    issueDate: '2026-12-14', dueDate: '2027-01-13', scheduledSendAt: null, vatRate: 0,
    netAmountMinor: 0, vatAmountMinor: 0, shippingAmountMinor: 0, totalAmountMinor: 0, paidAmountMinor: 0,
  },
  lineItems,
  payments: [],
});

const get = vi.fn();
const update = vi.fn();
vi.mock('../../../../services/bills.service', async () => {
  const actual = await vi.importActual<typeof import('../../../../services/bills.service')>('../../../../services/bills.service');
  return { ...actual, billsService: { get: (...a: unknown[]) => get(...a), update: (...a: unknown[]) => update(...a) } };
});

import { BillForm, type BillFormHandle } from '../BillEditorPage';

it('sends the loaded line ids, and after a 409 reloads so the next save sends the new ones', async () => {
  get.mockResolvedValueOnce(invoiceWith([line(10, 1, 'Shooting')]));
  // What the server has after a re-bill was appended to the draft.
  get.mockResolvedValue(invoiceWith([line(10, 1, 'Shooting'), line(11, 2, 'Druckerei AG')]));
  update.mockRejectedValueOnce({ response: { status: 409, data: { code: 'INVOICE_LINES_CHANGED', error: 'Reload it, then save again.' } } });
  update.mockResolvedValue({ invoice: { id: 7 } });

  const ref = createRef<BillFormHandle>();
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <MemoryRouter>
        <BillForm ref={ref} invoiceId={7} />
      </MemoryRouter>
    </QueryClientProvider>,
  );
  await screen.findByText('Shooting');

  await act(async () => { await ref.current!.save(); });
  expect(update.mock.calls[0][1].loadedLineIds).toEqual([10]);
  // The refusal triggers a fresh load of the invoice.
  await waitFor(() => expect(get).toHaveBeenCalledTimes(2));
  await screen.findByText('Druckerei AG');

  await act(async () => { await ref.current!.save(); });
  expect(update.mock.calls[1][1].loadedLineIds).toEqual([10, 11]);
});
