import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { vi } from 'vitest';

const reorderPresets = vi.fn().mockResolvedValue(undefined);
const createPackage = vi.fn().mockResolvedValue({ id: 10 });
const reorderPackages = vi.fn().mockResolvedValue(undefined);
const listPackages = vi.fn();

vi.mock('../../../../../services/quotes.service', () => ({
  quotesService: {
    listLineItemPresets: vi.fn().mockResolvedValue({
      presets: [
        { id: 1, name: 'Service A', description: '', unitPriceMinor: 10000, currency: 'CHF', quantityDefault: 1, displayOrder: 0, isActive: true, vatCode: 'UN81', priceMode: 'fixed', factorIds: [], optionPresetIds: [] },
        { id: 2, name: 'Service B', description: '', unitPriceMinor: 20000, currency: 'CHF', quantityDefault: 1, displayOrder: 1, isActive: true, vatCode: null, priceMode: 'fixed', factorIds: [], optionPresetIds: [] },
      ],
    }),
    updateLineItemPreset: vi.fn(),
    createLineItemPreset: vi.fn(),
    archiveLineItemPreset: vi.fn(),
    reorderLineItemPresets: (...args: unknown[]) => reorderPresets(...args),
  },
}));
vi.mock('../../../../../services/vatCodes.service', () => ({ vatCodesService: { listOutput: vi.fn().mockResolvedValue([]) } }));
vi.mock('../../../../../services/quoteCatalog.service', async () => {
  const actual = await vi.importActual<object>('../../../../../services/quoteCatalog.service');
  return {
    ...actual,
    quoteCatalogService: {
      listFactors: vi.fn().mockResolvedValue([]),
      listPackages: (...args: unknown[]) => listPackages(...args),
      createPackage: (...args: unknown[]) => createPackage(...args),
      updatePackage: vi.fn(),
      archivePackage: vi.fn(),
      reorderPackages: (...args: unknown[]) => reorderPackages(...args),
    },
  };
});
vi.mock('../../../../../contexts/FeatureFlagsContext', () => ({ useFeatureEnabled: () => false }));
vi.mock('../../../../../components/admin/PermissionGate', () => ({
  PermissionGate: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));
vi.mock('../../../../../features/album-products/CrmProductFields', () => ({ CrmProductFields: () => null }));
vi.mock('react-toastify', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

import { QuoteCatalogPage } from '../QuoteCatalogPage';

const renderAt = (entry = '/') => render(
  <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
    <MemoryRouter initialEntries={[entry]}><QuoteCatalogPage /></MemoryRouter>
  </QueryClientProvider>,
);

beforeEach(() => {
  vi.clearAllMocks();
  listPackages.mockResolvedValue([
    { id: 10, name: 'Pkg One', description: null, currency: 'CHF', pricingMode: 'fixed', fixedPriceMinor: 99000, displayOrder: 0, isActive: true, items: [{ presetId: 1, presetName: 'Service A', quantity: 1 }] },
    { id: 11, name: 'Pkg Two', description: null, currency: 'CHF', pricingMode: 'sum', fixedPriceMinor: null, displayOrder: 1, isActive: true, items: [{ presetId: 2, presetName: 'Service B', quantity: 1 }] },
  ]);
});

test('shows VAT code badge and reorders services', async () => {
  renderAt('/?tab=services');
  expect(await screen.findByText(/VAT: UN81/)).toBeInTheDocument();

  const moveDown = screen.getByRole('button', { name: 'Move Service A down' });
  await userEvent.click(moveDown);
  expect(reorderPresets).toHaveBeenCalledWith([2, 1]);
});

test('displays fixed vs sum pricing on packages, reorders packages, and creates a fixed-price package', async () => {
  renderAt('/?tab=packages');
  expect(await screen.findByText('Pkg One')).toBeInTheDocument();
  expect(screen.getByText('Fixed')).toBeInTheDocument();
  expect(screen.getByText('Sum of items')).toBeInTheDocument();

  await userEvent.click(screen.getByRole('button', { name: 'Move Pkg Two up' }));
  expect(reorderPackages).toHaveBeenCalledWith([11, 10]);

  await userEvent.click(screen.getByRole('button', { name: /new package/i }));
  await userEvent.type(screen.getByLabelText('Name'), 'Fixed Deal');
  await userEvent.selectOptions(screen.getByLabelText('Pricing'), 'fixed');
  await userEvent.click(screen.getByRole('button', { name: /add item/i }));
  const saveBtn = screen.getByRole('button', { name: /save/i });
  expect(saveBtn).toBeDisabled();

  await userEvent.type(screen.getByLabelText('Package price'), '1250');
  expect(saveBtn).toBeEnabled();
  await userEvent.click(saveBtn);
  expect(createPackage).toHaveBeenCalledWith(expect.objectContaining({
    name: 'Fixed Deal',
    pricingMode: 'fixed',
    fixedPriceMinor: 125000,
  }));
});
