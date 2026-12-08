/**
 * Issue 2760: a catalogue service carries an output VAT code, which print
 * sales and album product orders bill with. The service form offers the
 * active output VAT codes (or none), loads the stored one and sends it.
 */
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { vi } from 'vitest';

const { preset, update, create, listOutput } = vi.hoisted(() => {
  const make = (over: Record<string, unknown>) => ({
    id: 1, name: 'Print 10x15', description: '', unitPriceMinor: 450, currency: 'EUR', quantityDefault: 1, displayOrder: 0,
    isActive: true, unit: null, detailsText: null, category: null, vatCode: null, priceMode: 'fixed', pinnedRateMinor: null,
    productId: null, productSurcharges: [], factorIds: [], optionPresetIds: [], ...over,
  });
  return { preset: make, update: vi.fn(), create: vi.fn(), listOutput: vi.fn() };
});
vi.mock('../../../../../services/quotes.service', () => ({
  quotesService: {
    listLineItemPresets: vi.fn().mockResolvedValue({
      presets: [preset({ id: 1, name: 'Print 10x15', vatCode: 'UN81' })],
    }),
    updateLineItemPreset: (...args: unknown[]) => update(...args),
    createLineItemPreset: (...args: unknown[]) => create(...args),
    archiveLineItemPreset: vi.fn(),
  },
}));
vi.mock('../../../../../services/vatCodes.service', () => ({ vatCodesService: { listOutput: () => listOutput() } }));
vi.mock('../../../../../services/quoteCatalog.service', async () => {
  const actual = await vi.importActual<object>('../../../../../services/quoteCatalog.service');
  return { ...actual, quoteCatalogService: { listFactors: vi.fn().mockResolvedValue([]) } };
});
vi.mock('../../../../../contexts/FeatureFlagsContext', () => ({ useFeatureEnabled: () => false }));
vi.mock('../../../../../components/admin/PermissionGate', () => ({
  PermissionGate: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));
vi.mock('../../../../../features/album-products/CrmProductFields', () => ({ CrmProductFields: () => null }));
vi.mock('react-toastify', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

import { QuoteCatalogPage } from '../QuoteCatalogPage';

const renderPage = () => render(
  <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
    <MemoryRouter><QuoteCatalogPage /></MemoryRouter>
  </QueryClientProvider>,
);

const codes = [
  { id: 1, code: 'UN81', name: 'Normal rate', rate: 8.1, direction: 'output' },
  { id: 2, code: 'UR26', name: 'Reduced rate', rate: 2.6, direction: 'output' },
];

beforeEach(() => {
  update.mockReset(); update.mockResolvedValue({ preset: preset({}) });
  create.mockReset(); create.mockResolvedValue({ preset: preset({}) });
  listOutput.mockReset(); listOutput.mockResolvedValue(codes);
});

test('a new service sends the chosen output VAT code', async () => {
  renderPage();
  await userEvent.click(await screen.findByRole('button', { name: /new service/i }));
  await userEvent.type(screen.getByLabelText('Name'), 'Print 13x18');
  const select = await screen.findByLabelText('Output VAT code');
  expect((select as HTMLSelectElement).value).toBe('');
  await screen.findByRole('option', { name: 'Reduced rate (2.6%)' });
  await userEvent.selectOptions(select, 'UR26');
  await userEvent.click(screen.getByRole('button', { name: /save/i }));
  expect(create).toHaveBeenCalledTimes(1);
  expect(create.mock.calls[0][0]).toMatchObject({ name: 'Print 13x18', vatCode: 'UR26' });
});

test('an edit loads the stored code, and "None" clears it', async () => {
  renderPage();
  const row = (await screen.findByText('Print 10x15')).closest('tr') as HTMLElement;
  await userEvent.click(within(row).getByRole('button', { name: /edit/i }));
  const select = await screen.findByLabelText('Output VAT code') as HTMLSelectElement;
  await screen.findByRole('option', { name: 'Normal rate (8.1%)' });
  expect(select.value).toBe('UN81');
  await userEvent.selectOptions(select, '');
  await userEvent.click(screen.getByRole('button', { name: /save/i }));
  expect(update.mock.calls[0]).toEqual([1, expect.objectContaining({ vatCode: null })]);
});

test('without any output VAT code the field is not shown', async () => {
  listOutput.mockResolvedValue([]);
  renderPage();
  await userEvent.click(await screen.findByRole('button', { name: /new service/i }));
  expect(screen.queryByLabelText('Output VAT code')).toBeNull();
  await userEvent.type(screen.getByLabelText('Name'), 'Plain');
  await userEvent.click(screen.getByRole('button', { name: /save/i }));
  expect(create.mock.calls[0][0]).toMatchObject({ vatCode: null });
});
