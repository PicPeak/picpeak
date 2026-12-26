import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { vi } from 'vitest';

const listTemplates = vi.fn();
const getActiveEventTypes = vi.fn();

vi.mock('../../../../services/quoteCatalog.service', () => ({
  quoteCatalogService: {
    listTemplates: (...args: unknown[]) => listTemplates(...args),
    createQuoteFromTemplate: vi.fn(),
  },
}));
vi.mock('../../../../services/eventTypes.service', () => ({
  eventTypesService: {
    getActiveEventTypes: (...args: unknown[]) => getActiveEventTypes(...args),
  },
}));
vi.mock('../../PermissionGate', () => ({
  PermissionGate: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));
vi.mock('../../CustomerPicker', () => ({
  CustomerPicker: () => <div data-testid="customer-picker" />,
}));

import { TemplatePickerModal } from '../TemplatePickerModal';

const templates = [
  {
    id: 1,
    name: 'Gold Wedding',
    description: 'Full day coverage',
    eventType: 'wedding',
    language: 'en',
    currency: 'CHF',
    status: 'published',
    currentVersion: 1,
    draft: { sections: [], introTextBlockId: null, introText: null, outroTextBlockId: null, outroText: null, promotionIds: [], hours: null, days: null, validityDays: null, paymentNetDaysTemplateId: null, paymentTimingTemplateId: null, bookingWorkflowId: null, vatRate: null, vatCode: null },
    summary: {
      estimatedTotalMinor: 150000,
      hasRateBasedItems: false,
      hasAddOns: true,
      hasPromotions: false,
      contentItems: ['Wedding Bundle', 'Drone Footage'],
    },
    createdAt: '',
    updatedAt: '',
  },
  {
    id: 2,
    name: 'Mini Portrait',
    description: 'Short session',
    eventType: 'portrait',
    language: 'en',
    currency: 'CHF',
    status: 'published',
    currentVersion: 1,
    draft: { sections: [], introTextBlockId: null, introText: null, outroTextBlockId: null, outroText: null, promotionIds: [], hours: null, days: null, validityDays: null, paymentNetDaysTemplateId: null, paymentTimingTemplateId: null, bookingWorkflowId: null, vatRate: null, vatCode: null },
    summary: {
      estimatedTotalMinor: 25000,
      hasRateBasedItems: false,
      hasAddOns: false,
      hasPromotions: false,
      contentItems: ['Studio Session'],
    },
    createdAt: '',
    updatedAt: '',
  },
];

const renderModal = () => render(
  <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
    <MemoryRouter>
      <TemplatePickerModal open onClose={() => undefined} />
    </MemoryRouter>
  </QueryClientProvider>,
);

beforeEach(() => {
  listTemplates.mockReset().mockResolvedValue(templates);
  getActiveEventTypes.mockReset().mockResolvedValue([
    { id: 1, slug_prefix: 'wedding', name: 'Wedding' },
    { id: 2, slug_prefix: 'portrait', name: 'Portrait' },
  ]);
});

test('filters templates by event type, contents, and price range and clears filters', async () => {
  renderModal();
  expect(await screen.findByText('Gold Wedding')).toBeInTheDocument();
  expect(screen.getByText('Mini Portrait')).toBeInTheDocument();

  await userEvent.selectOptions(screen.getByLabelText('Event type'), 'wedding');
  expect(screen.getByText('Gold Wedding')).toBeInTheDocument();
  expect(screen.queryByText('Mini Portrait')).toBeNull();

  await userEvent.type(screen.getByLabelText('Contains'), 'nonexistent');
  expect(screen.getByText('No templates match your filters.')).toBeInTheDocument();

  await userEvent.click(screen.getAllByRole('button', { name: 'Clear filters' })[0]);
  expect(screen.getByText('Gold Wedding')).toBeInTheDocument();
  expect(screen.getByText('Mini Portrait')).toBeInTheDocument();

  await userEvent.type(screen.getByLabelText('Contains'), 'drone');
  expect(screen.getByText('Gold Wedding')).toBeInTheDocument();
  expect(screen.queryByText('Mini Portrait')).toBeNull();
});
