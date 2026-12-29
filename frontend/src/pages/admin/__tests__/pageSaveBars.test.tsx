/**
 * The admin pages that used to have a Save button of their own save through
 * the standard bar (UX.md § 2): clean until something changed, Discard puts
 * the saved values back, leaving with edits asks, and a role that may only
 * look gets a notice instead of the bar (§ 3).
 */
import React from 'react';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { createMemoryRouter, Outlet, RouterProvider } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ConfirmDialogProvider } from '../../../components/common/ConfirmDialog';
import { UnsavedChangesProvider } from '../../../contexts/UnsavedChangesContext';

vi.mock('react-i18next', async () => {
  const actual = await vi.importActual<typeof import('react-i18next')>('react-i18next');
  const t = (k: string, fb?: unknown) => (typeof fb === 'string' ? fb : k);
  return { ...actual, useTranslation: () => ({ t, i18n: { language: 'en', resolvedLanguage: 'en' } }) };
});
vi.mock('react-toastify', () => ({ toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() } }));

const denied = vi.hoisted(() => ({ current: [] as string[] }));
vi.mock('../../../contexts/PermissionsContext', async () => {
  const actual = await vi.importActual<typeof import('../../../contexts/PermissionsContext')>('../../../contexts/PermissionsContext');
  return {
    ...actual,
    usePermissions: () => ({
      hasPermission: (p: string) => !denied.current.includes(p),
      hasAnyPermission: () => true, hasAllPermissions: () => true, isSuperAdmin: false, isLoading: false,
    }),
  };
});
vi.mock('../../../contexts/FeatureFlagsContext', async () => {
  const actual = await vi.importActual<typeof import('../../../contexts/FeatureFlagsContext')>('../../../contexts/FeatureFlagsContext');
  return { ...actual, useFeatureFlags: () => ({ flags: actual.DEFAULT_FLAGS }), useFeatureEnabled: () => true };
});
vi.mock('../../../contexts/AdminDarkModeContext', () => ({ useAdminDarkMode: () => ({ isDark: false }) }));
vi.mock('../../../components/admin/SectionPageHeader', () => ({ SectionPageHeader: ({ actions }: { actions?: React.ReactNode }) => <div>{actions}</div> }));
vi.mock('../../../hooks/usePublicBaseUrl', () => ({ usePublicBaseUrl: () => 'https://example.com' }));
vi.mock('../../../hooks/useLocalizedDate', () => ({ useLocalizedDate: () => ({ format: String, formatDateTime: String }) }));
vi.mock('../../../features/booking/useStudioTime', () => ({ useStudioTime: () => ({ at: String }) }));

const m = vi.hoisted(() => ({
  booking: { getSettings: vi.fn(), saveSettings: vi.fn(), listRequests: vi.fn() },
  gifts: { getRules: vi.fn(), updateRules: vi.fn(), listItems: vi.fn(), listSuggestions: vi.fn() },
  blocks: { listBlocks: vi.fn(), updateBlock: vi.fn(), createBlock: vi.fn(), deleteBlock: vi.fn() },
  catalog: {
    getTemplate: vi.fn(), updateTemplate: vi.fn(), publishTemplate: vi.fn(), archiveTemplate: vi.fn(),
    listPackages: vi.fn(async () => []), listPromotions: vi.fn(async () => []), listTextBlocks: vi.fn(async () => []),
  },
  workflows: { get: vi.fn(), update: vi.fn(), list: vi.fn(async () => []) },
}));
vi.mock('../../../services/booking.service', () => ({ bookingService: m.booking }));
vi.mock('../../../services/gifts.service', () => ({ giftsService: m.gifts }));
vi.mock('../../../services/contracts.service', async () => {
  const actual = await vi.importActual<typeof import('../../../services/contracts.service')>('../../../services/contracts.service');
  return { ...actual, contractsService: m.blocks };
});
vi.mock('../../../services/quoteCatalog.service', () => ({ quoteCatalogService: m.catalog }));
vi.mock('../../../services/workflows.service', () => ({ workflowsService: m.workflows }));
vi.mock('../../../services/quotes.service', () => ({
  quotesService: {
    listLineItemPresets: async () => ({ presets: [] }),
    listPaymentNetDaysTemplates: async () => ({ templates: [] }),
    listPaymentTimingTemplates: async () => ({ templates: [] }),
  },
}));
vi.mock('../../../services/eventTypes.service', () => ({ eventTypesService: { getActiveEventTypes: async () => [] } }));
vi.mock('../../../services/contractTemplates.service', () => ({ contractTemplatesService: { list: async () => ({ templates: [] }) } }));
vi.mock('../../../components/admin/VatRateSelect', () => ({ VatRateSelect: () => null }));
vi.mock('../../../config/api', () => ({ api: { get: async () => ({ data: [] }) } }));
vi.mock('../workflows/NodeConfigPanel', () => ({ NodeConfigPanel: () => null }));
// jsdom cannot lay React Flow out: keep its state, draw nodes as buttons
// that select on click and move on drag.
type FlowNode = { id: string; position: { x: number; y: number } };
type FlowProps = {
  nodes: FlowNode[]; onNodesChange: (id: string) => void; onNodeClick: (e: unknown, n: FlowNode) => void;
  nodesDraggable: boolean; nodesConnectable: boolean; deleteKeyCode: string | null; children: React.ReactNode;
};
vi.mock('@xyflow/react', async () => {
  const { useState } = await import('react');
  const useItems = (initial: unknown[]) => { const [v, set] = useState(initial); return [v, set, () => {}]; };
  return {
    // A node dragged 5 to the right, and the switches that lock the canvas.
    ReactFlow: ({ nodes, onNodesChange, onNodeClick, nodesDraggable, nodesConnectable, deleteKeyCode, children }: FlowProps) => (
      <div data-testid="canvas" data-locked={!nodesDraggable && !nodesConnectable && !deleteKeyCode}>
        {nodes.map((n) => (
          <button key={n.id} onClick={(e) => onNodeClick(e, n)} onDragEnd={() => onNodesChange(n.id)}>{`${n.id}@${n.position.x} `}</button>
        ))}
        {children}
      </div>
    ),
    Background: () => null,
    Controls: ({ showInteractive }: { showInteractive: boolean }) => (showInteractive ? <button>padlock</button> : null),
    MiniMap: () => null, Handle: () => null,
    Position: {}, addEdge: (e: unknown, es: unknown[]) => [...es, e],
    useEdgesState: useItems,
    useNodesState: (initial: FlowNode[]) => {
      const [v, set] = useState(initial);
      return [v, set, (id: string) => set((ns) => ns.map((n) => (n.id === id ? { ...n, position: { ...n.position, x: n.position.x + 5 } } : n)))];
    },
  };
});

import { BookingsPage } from '../clients/BookingsPage';
import { GiftsPage } from '../clients/GiftsPage';
import { BlockLibraryPage } from '../contracts/BlockLibraryPage';
import { QuoteTemplateEditorPage } from '../quotes/catalog/QuoteTemplateEditorPage';
import { WorkflowEditorPage } from '../workflows/WorkflowEditorPage';

function open(path: string, element: React.ReactElement, at: string) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const router = createMemoryRouter([{
    element: <UnsavedChangesProvider><Outlet /></UnsavedChangesProvider>,
    children: [{ path, element }, { path: '*', element: <p>elsewhere</p> }],
  }], { initialEntries: [at] });
  render(<QueryClientProvider client={qc}><ConfirmDialogProvider><RouterProvider router={router} /></ConfirmDialogProvider></QueryClientProvider>);
  return { qc, router };
}
const bar = () => within(screen.getByTestId('settings-save-bar'));
const save = (name = 'Save changes') => bar().getByRole('button', { name });
const discard = () => bar().getByRole('button', { name: 'Discard' });
const type = (el: HTMLElement, value: string) => fireEvent.change(el, { target: { value } });
const click = (name: string | RegExp) => fireEvent.click(screen.getByRole('button', { name }));

beforeEach(() => {
  vi.clearAllMocks();
  denied.current = [];
});

describe('Bookings → Settings', () => {
  const settings = { leadTimeHours: 24, horizonDays: 90, slotStepMinutes: 30, bufferMinutes: 0, holdHours: 48, maxOpenRequests: 5, introText: null };
  const openPage = () => open('/bookings', <BookingsPage />, '/bookings?tab=settings');
  beforeEach(() => {
    m.booking.getSettings.mockResolvedValue({ settings, timezone: 'UTC', hasBusinessHours: true });
    m.booking.saveSettings.mockImplementation(async (p: object) => ({ ...settings, ...p }));
    m.booking.listRequests.mockResolvedValue([]);
  });

  it('saves only the changed field and settles clean', async () => {
    openPage();
    const lead = await screen.findByLabelText('Minimum notice (hours)');
    expect(save()).toBeDisabled();
    type(lead, '12');
    m.booking.getSettings.mockResolvedValue({ settings: { ...settings, leadTimeHours: 12 }, timezone: 'UTC', hasBusinessHours: true });
    fireEvent.click(save());
    await waitFor(() => expect(m.booking.saveSettings).toHaveBeenCalledWith({ leadTimeHours: 12 }));
    await waitFor(() => expect(save()).toBeDisabled());
  });

  it('asks before another tab of the page takes the edits away', async () => {
    openPage();
    const lead = await screen.findByLabelText('Minimum notice (hours)');
    type(lead, '12');
    fireEvent.click(screen.getByRole('tab', { name: 'Requests' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Stay' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(lead).toHaveValue(12);
    fireEvent.click(screen.getByRole('tab', { name: 'Requests' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Discard and leave' }));
    await waitFor(() => expect(screen.queryByLabelText('Minimum notice (hours)')).toBeNull());
  });

  it('is read-only without quotes.manage', async () => {
    denied.current = ['quotes.manage'];
    openPage();
    expect(await screen.findByLabelText('Minimum notice (hours)')).toBeDisabled();
    expect(screen.getByText(/see these settings but not change/)).toBeInTheDocument();
    expect(screen.queryByTestId('settings-save-bar')).toBeNull();
  });
});

describe('Gifts → Rules', () => {
  const rules = { milestoneYears: [3, 5], minBookings: 3, activityMinInvoices: 1, activityPeriodYears: 2, rhythmMarginMonths: 3, graceDays: 60 };
  beforeEach(() => {
    m.gifts.getRules.mockResolvedValue(rules);
    m.gifts.updateRules.mockImplementation(async (p: object) => ({ ...rules, ...p }));
    m.gifts.listItems.mockResolvedValue([]);
    m.gifts.listSuggestions.mockResolvedValue({ due: [], notQualified: [] });
  });

  it('saves only the changed rule, and not while the milestones are invalid', async () => {
    open('/gifts', <GiftsPage />, '/gifts');
    const milestones = await screen.findByLabelText('Milestones (years)');
    type(milestones, 'x');
    expect(save()).toBeDisabled();
    expect(screen.getByText(/whole years from 1 to 100/)).toBeInTheDocument();
    type(milestones, '3, 10');
    fireEvent.click(save());
    await waitFor(() => expect(m.gifts.updateRules).toHaveBeenCalledWith({ milestoneYears: [3, 10] }));
  });

  it('is read-only without customers.gifts.manage', async () => {
    denied.current = ['customers.gifts.manage'];
    open('/gifts', <GiftsPage />, '/gifts');
    expect(await screen.findByLabelText('Milestones (years)')).toBeDisabled();
    expect(screen.getByText(/see these settings but not change/)).toBeInTheDocument();
    expect(screen.queryByTestId('settings-save-bar')).toBeNull();
  });
});

describe('Contract block library', () => {
  const block = (id: number, extra: object = {}) => ({
    id, slug: `b${id}`, section: 'basics', name: `Block ${id}`, description: null, bodyText: `Text ${id}`,
    bodyTextDe: `Deutsch ${id}`, bodyTextRu: null, bodyTextPt: null, bodyTextNl: null, bodyTextFr: null, bodyTextPl: null,
    isSystem: false, isActive: true, displayOrder: id, ...extra,
  });
  const openPage = () => open('/blocks', <BlockLibraryPage />, '/blocks');
  const body = () => screen.getByDisplayValue(/^Text /);
  beforeEach(() => {
    m.blocks.listBlocks.mockResolvedValue({ blocks: [block(1), block(2)] });
    m.blocks.updateBlock.mockImplementation(async (id: number, p: object) => ({ block: block(id, p) }));
  });

  it('sends the changed text only', async () => {
    openPage();
    type(await screen.findByDisplayValue('Text 1'), 'Text new');
    m.blocks.listBlocks.mockResolvedValue({ blocks: [block(1, { bodyText: 'Text new' }), block(2)] });
    fireEvent.click(save());
    await waitFor(() => expect(m.blocks.updateBlock).toHaveBeenCalledWith(1, { bodyText: 'Text new' }));
    await waitFor(() => expect(save()).toBeDisabled());
    expect(body()).toHaveValue('Text new');
  });

  it('asks before another block takes the edits away', async () => {
    openPage();
    type(await screen.findByDisplayValue('Text 1'), 'Text new');
    click(/Block 2/);
    fireEvent.click(await screen.findByRole('button', { name: 'Stay' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(body()).toHaveValue('Text new');
    click(/Block 2/);
    fireEvent.click(await screen.findByRole('button', { name: 'Discard and leave' }));
    expect(await screen.findByDisplayValue('Text 2')).toBeInTheDocument();
    expect(save()).toBeDisabled();
  });

  it('keeps unsaved text when the block is switched off', async () => {
    openPage();
    type(await screen.findByDisplayValue('Text 1'), 'Text new');
    m.blocks.listBlocks.mockResolvedValue({ blocks: [block(1, { isActive: false }), block(2)] });
    fireEvent.click(screen.getByRole('checkbox', { name: 'Active' }));
    await waitFor(() => expect(m.blocks.updateBlock).toHaveBeenCalledWith(1, { isActive: false }));
    expect(await screen.findByRole('checkbox', { name: 'Inactive' })).not.toBeChecked();
    expect(body()).toHaveValue('Text new');
    expect(save()).toBeEnabled();
  });

  const GONE = /This block was deleted elsewhere/;

  it('keeps unsaved text of a block deleted elsewhere, and saves it as a new block', async () => {
    m.blocks.createBlock.mockResolvedValue({ block: block(3, { name: 'Block 1', bodyText: 'Text new' }) });
    const { qc } = openPage();
    type(await screen.findByDisplayValue('Text 1'), 'Text new');
    m.blocks.listBlocks.mockResolvedValue({ blocks: [block(2)] });
    await act(() => qc.invalidateQueries());
    expect(await screen.findByText(GONE)).toBeInTheDocument();
    expect(body()).toHaveValue('Text new');
    m.blocks.listBlocks.mockResolvedValue({ blocks: [block(2), block(3, { name: 'Block 1', bodyText: 'Text new' })] });
    fireEvent.click(save());
    await waitFor(() => expect(m.blocks.createBlock).toHaveBeenCalledWith(expect.objectContaining({ name: 'Block 1', bodyText: 'Text new', bodyTextDe: 'Deutsch 1' })));
    await waitFor(() => expect(screen.queryByText(GONE)).toBeNull());
    expect(body()).toHaveValue('Text new');
    expect(save()).toBeDisabled();
    expect(m.blocks.updateBlock).not.toHaveBeenCalled();
  });

  it('finds out on save that the block is gone, and Discard goes on with the first one', async () => {
    openPage();
    type(await screen.findByDisplayValue('Text 1'), 'Text new');
    m.blocks.updateBlock.mockRejectedValue({ response: { status: 404, data: { error: 'Block not found' } } });
    m.blocks.listBlocks.mockResolvedValue({ blocks: [block(2)] });
    fireEvent.click(save());
    expect(await screen.findByText(GONE)).toBeInTheDocument();
    expect(body()).toHaveValue('Text new');
    fireEvent.click(discard());
    expect(await screen.findByDisplayValue('Text 2')).toBeInTheDocument();
    expect(screen.queryByText(GONE)).toBeNull();
  });

  it('moves on without a word when a block without edits is deleted elsewhere', async () => {
    const { qc } = openPage();
    await screen.findByDisplayValue('Text 1');
    m.blocks.listBlocks.mockResolvedValue({ blocks: [block(2)] });
    await act(() => qc.invalidateQueries());
    expect(await screen.findByDisplayValue('Text 2')).toBeInTheDocument();
    expect(screen.queryByText(GONE)).toBeNull();
  });

  it('creates a block and goes on with the stored one', async () => {
    m.blocks.createBlock.mockResolvedValue({ block: block(3) });
    openPage();
    await screen.findByDisplayValue('Text 1');
    click('New block');
    const [name] = await screen.findAllByRole('textbox');
    expect(name).toHaveValue('');
    type(name, 'Block 3');
    expect(save()).toBeDisabled();
    expect(screen.getByText('A block needs a name and an English text')).toBeInTheDocument();
    type(screen.getAllByRole('textbox').at(-1)!, 'Text 3');
    m.blocks.listBlocks.mockResolvedValue({ blocks: [block(1), block(2), block(3)] });
    fireEvent.click(save());
    await waitFor(() => expect(m.blocks.createBlock).toHaveBeenCalledWith(expect.objectContaining({ name: 'Block 3', bodyText: 'Text 3', section: 'basics' })));
    expect(await screen.findByText('Edit block')).toBeInTheDocument();
    expect(screen.getByDisplayValue('Block 3')).toBeInTheDocument();
    expect(save()).toBeDisabled();
  });

  it('is read-only without contracts.manage', async () => {
    denied.current = ['contracts.manage'];
    openPage();
    expect(await screen.findByDisplayValue('Text 1')).toBeDisabled();
    expect(screen.queryByTestId('settings-save-bar')).toBeNull();
    expect(screen.queryByRole('button', { name: /new block|delete/i })).toBeNull();
    expect(screen.queryByRole('checkbox', { name: 'Active' })).toBeNull();
  });
});

describe('Quote template editor', () => {
  const template = (extra: object = {}) => ({
    template: {
      id: 5, name: 'Wedding', description: null, eventType: null, language: 'de', currency: 'CHF', status: 'draft', currentVersion: null,
      defaultContractTemplateId: null,
      draft: {
        sections: [{ type: 'line', line: { description: 'Shooting', quantity: 1, unitPriceMinor: 0 }, children: [], isOptional: false }],
        introTextBlockId: null, introText: null, outroTextBlockId: null, outroText: null, promotionIds: [], hours: null, days: null,
        validityDays: 30, paymentNetDaysTemplateId: null, paymentTimingTemplateId: null, bookingWorkflowId: null, vatRate: 0, vatCode: null,
      },
      ...extra,
    },
    versions: [],
  });
  const openPage = () => open('/templates/:id', <QuoteTemplateEditorPage />, '/templates/5');
  beforeEach(() => {
    m.catalog.getTemplate.mockResolvedValue(template());
    m.catalog.updateTemplate.mockResolvedValue({});
    m.catalog.publishTemplate.mockResolvedValue({ version: 1 });
    m.catalog.archiveTemplate.mockResolvedValue(undefined);
  });

  it('saves the changed field from the bar', async () => {
    openPage();
    const name = await screen.findByDisplayValue('Wedding');
    expect(save('Save draft')).toBeDisabled();
    type(name, 'Portrait');
    m.catalog.getTemplate.mockResolvedValue(template({ name: 'Portrait' }));
    fireEvent.click(save('Save draft'));
    await waitFor(() => expect(m.catalog.updateTemplate).toHaveBeenCalledWith(5, { name: 'Portrait' }));
    await waitFor(() => expect(discard()).toBeDisabled());
  });

  it('shows a language and currency that were never chosen as the default', async () => {
    m.catalog.getTemplate.mockResolvedValue(template({ language: null, currency: null }));
    openPage();
    const currency = await screen.findByLabelText('Currency');
    expect(currency).toHaveValue('');
    expect(screen.getByLabelText('Language')).toHaveValue('');
    type(currency, 'CHF');
    fireEvent.click(save('Save draft'));
    await waitFor(() => expect(m.catalog.updateTemplate).toHaveBeenCalledWith(5, { currency: 'CHF' }));
  });

  it('publishes unsaved edits too, by saving them first', async () => {
    openPage();
    type(await screen.findByDisplayValue('Shooting'), 'Album');
    click('Publish');
    await waitFor(() => expect(m.catalog.publishTemplate).toHaveBeenCalledWith(5));
    expect(m.catalog.updateTemplate.mock.calls[0][1].draft.sections[0].line.description).toBe('Album');
    expect(m.catalog.updateTemplate.mock.invocationCallOrder[0]).toBeLessThan(m.catalog.publishTemplate.mock.invocationCallOrder[0]);
  });

  it('asks before leaving with edits', async () => {
    openPage();
    type(await screen.findByDisplayValue('Wedding'), 'Portrait');
    click('Cancel');
    fireEvent.click(await screen.findByRole('button', { name: 'Discard and leave' }));
    expect(await screen.findByText('elsewhere')).toBeInTheDocument();
  });

  it('archives after one confirm that says the edits go', async () => {
    openPage();
    type(await screen.findByDisplayValue('Wedding'), 'Portrait');
    click('Archive');
    const dialog = within(await screen.findByRole('dialog'));
    expect(dialog.getByText(/unsaved changes on this page will be discarded/i)).toBeInTheDocument();
    fireEvent.click(dialog.getByRole('button', { name: 'Archive' }));
    expect(await screen.findByText('elsewhere')).toBeInTheDocument();
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it.each([
    ['an archived template', () => m.catalog.getTemplate.mockResolvedValue(template({ status: 'archived' })), /archived\. It can no longer/],
    ['a role without quotes.manage', () => { denied.current = ['quotes.manage']; }, /see this template but not change/],
  ])('is read-only for %s', async (_label, arrange, notice) => {
    arrange();
    openPage();
    expect(await screen.findByDisplayValue('Wedding')).toBeDisabled();
    expect(screen.getByText(notice)).toBeInTheDocument();
    expect(screen.queryByTestId('settings-save-bar')).toBeNull();
    expect(screen.queryByRole('button', { name: /^(archive|publish)$/i })).toBeNull();
  });
});

describe('Workflow editor', () => {
  const workflow = (extra: object = {}) => ({
    id: 9, name: 'Reminders', enabled: 1, version: 1, trigger_type: 'invoice.sent', trigger_config: null,
    nodes: [{ node_key: 'start', type: 'trigger', config: {}, pos_x: 10, pos_y: 20 }],
    edges: [], ...extra,
  });
  const openPage = () => open('/workflows/:id', <WorkflowEditorPage />, '/workflows/9');
  const canvas = () => screen.getByTestId('canvas');
  beforeEach(() => {
    m.workflows.get.mockResolvedValue(workflow());
    m.workflows.update.mockResolvedValue({ id: 9, version: 2 });
  });

  it('starts clean, and counts a change of the canvas', async () => {
    openPage();
    await waitFor(() => expect(canvas()).toHaveTextContent('start@10'));
    expect(save()).toBeDisabled();
    click('+ wait');
    await waitFor(() => expect(save()).toBeEnabled());
    fireEvent.click(discard());
    await waitFor(() => expect(canvas()).not.toHaveTextContent('wait_1'));
    expect(save()).toBeDisabled();
  });

  it('counts a dragged node', async () => {
    openPage();
    fireEvent.dragEnd(await screen.findByRole('button', { name: 'start@10' }));
    await waitFor(() => expect(save()).toBeEnabled());
    expect(canvas()).toHaveTextContent('start@15');
    expect(screen.getByRole('button', { name: 'padlock' })).toBeInTheDocument();
  });

  it('saves the whole flow and settles clean, an empty name as Untitled', async () => {
    openPage();
    type(await screen.findByDisplayValue('Reminders'), ' ');
    m.workflows.get.mockResolvedValue(workflow({ name: 'Untitled' }));
    fireEvent.click(save());
    await waitFor(() => expect(m.workflows.update).toHaveBeenCalledWith(9, {
      name: 'Untitled', trigger_type: 'invoice.sent', trigger_config: {}, enabled: true,
      nodes: [{ node_key: 'start', type: 'trigger', config: {}, pos_x: 10, pos_y: 20 }], edges: [],
    }));
    expect(await screen.findByDisplayValue('Untitled')).toBeInTheDocument();
    expect(save()).toBeDisabled();
  });

  it('keeps a name typed on while the save runs', async () => {
    let done!: (v: unknown) => void;
    m.workflows.update.mockReturnValue(new Promise((resolve) => { done = resolve; }));
    openPage();
    const name = await screen.findByDisplayValue('Reminders');
    type(name, 'First');
    fireEvent.click(save());
    type(name, 'Second');
    m.workflows.get.mockResolvedValue(workflow({ name: 'First' }));
    await act(async () => { done({}); });
    expect(screen.getByDisplayValue('Second')).toBeInTheDocument();
    await waitFor(() => expect(save()).toBeEnabled());
  });

  it('keeps edits on the canvas through a refetch', async () => {
    const { qc } = openPage();
    await waitFor(() => expect(canvas()).toHaveTextContent('start@10'));
    click('+ wait');
    m.workflows.get.mockResolvedValue(workflow({ name: 'Renamed' }));
    await act(() => qc.invalidateQueries({ queryKey: ['workflow', 9] }));
    expect(await screen.findByDisplayValue('Renamed')).toBeInTheDocument();
    expect(canvas()).toHaveTextContent('wait_1');
  });

  it('does not save while the text is not loaded into the editor', async () => {
    openPage();
    await waitFor(() => expect(canvas()).toHaveTextContent('start@10'));
    click('Text');
    const box = screen.getAllByRole('textbox').at(-1)! as HTMLTextAreaElement;
    type(box, box.value.replace('Reminders', 'From text'));
    expect(screen.getByText('Load the text into the editor before saving')).toBeInTheDocument();
    expect(save()).toBeDisabled();
    click('Load into editor');
    expect(await screen.findByDisplayValue('From text')).toBeInTheDocument();
    expect(save()).toBeEnabled();
  });

  it('asks before the canvas replaces changed text', async () => {
    openPage();
    await waitFor(() => expect(canvas()).toHaveTextContent('start@10'));
    click('Text');
    type(screen.getAllByRole('textbox').at(-1)!, 'half done');
    click('Canvas');
    fireEvent.click(await screen.findByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(screen.getByDisplayValue('half done')).toBeInTheDocument();
  });

  it('is read-only without workflows.manage', async () => {
    denied.current = ['workflows.manage'];
    openPage();
    expect(await screen.findByDisplayValue('Reminders')).toBeDisabled();
    expect(screen.getByText(/see this workflow but not change/)).toBeInTheDocument();
    expect(screen.queryByTestId('settings-save-bar')).toBeNull();
    expect(screen.queryByRole('button', { name: '+ wait' })).toBeNull();
    expect(canvas()).toHaveAttribute('data-locked', 'true');
    expect(screen.queryByRole('button', { name: 'padlock' })).toBeNull();
    fireEvent.click(await screen.findByRole('button', { name: 'start@10' }));
    expect(screen.getByText(/· start$/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Delete' })).toBeNull();
  });
});
