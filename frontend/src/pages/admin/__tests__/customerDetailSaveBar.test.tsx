/**
 * The customer detail page saves through the standard save bar, like every
 * other admin form: Save and Discard stay off until something changed, the
 * "unsaved changes" hint shows once it has, and Discard puts the saved
 * values back. Deactivate is not on the bar (it acts at once) and, when it
 * leaves the page with unsaved edits, its own confirm says so instead of
 * the leave guard asking a second time.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { createMemoryRouter, Outlet, RouterProvider } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { ConfirmDialogProvider } from '../../../components/common/ConfirmDialog';
import { UnsavedChangesProvider } from '../../../contexts/UnsavedChangesContext';

vi.mock('react-i18next', async () => {
  const actual = await vi.importActual<typeof import('react-i18next')>('react-i18next');
  return {
    ...actual,
    useTranslation: () => ({
      t: (k: string, fb?: unknown) => (typeof fb === 'string' ? fb : k),
      i18n: { language: 'en' },
    }),
  };
});

vi.mock('react-toastify', () => ({
  toast: { success: vi.fn(), warn: vi.fn(), error: vi.fn(), info: vi.fn() },
}));

const flagOverrides = vi.hoisted(() => ({ current: {} as Record<string, boolean> }));
const hasPermission = vi.fn((_name: string) => true);
vi.mock('../../../contexts/PermissionsContext', () => ({
  usePermissions: () => ({
    hasPermission: (name: string) => hasPermission(name),
    hasAnyPermission: () => true,
    hasAllPermissions: () => true,
    isSuperAdmin: true,
    isLoading: false,
  }),
}));

vi.mock('../../../contexts/FeatureFlagsContext', async () => {
  const actual = await vi.importActual<typeof import('../../../contexts/FeatureFlagsContext')>('../../../contexts/FeatureFlagsContext');
  return { ...actual, useFeatureFlags: () => ({ flags: { ...actual.DEFAULT_FLAGS, ...flagOverrides.current } }) };
});

vi.mock('../../../hooks/useUkBusiness', () => ({ useUkBusiness: () => false }));

// The cards below the form fetch their own data; none of them is under test.
vi.mock('../../../components/admin/CustomerGroupsCard', () => ({
  CustomerGroupsCard: ({ groups }: { groups?: { name: string }[] }) => <p>groups: {(groups || []).map((g) => g.name).join()}</p>,
}));
vi.mock('../../../components/admin/CustomerGiftsCard', () => ({ CustomerGiftsCard: () => null }));
vi.mock('../../../components/admin/CustomerContactsCard', () => ({ CustomerContactsCard: () => null }));
vi.mock('../../../components/admin/CustomerCrmPanels', () => ({ CustomerCrmPanels: () => null }));
vi.mock('../../../components/admin/HoursSection', () => ({ HoursSection: () => null }));
vi.mock('../../../components/admin/CustomerDocumentsCard', () => ({ CustomerDocumentsCard: () => null }));
vi.mock('../../../components/admin/CustomerActivityCard', () => ({ CustomerActivityCard: () => null }));
vi.mock('../../../components/admin/AssignedEventsDialog', () => ({ AssignedEventsDialog: () => null }));

// The brief card keeps a draft and a leave guard entry of its own.
vi.mock('../../../features/briefs/CustomerBriefCard', async () => {
  const { useUnsavedChanges } = await import('../../../contexts/UnsavedChangesContext');
  const DirtyBrief = () => { useUnsavedChanges(true); return <p>dirty brief</p>; };
  return { CustomerBriefCard: DirtyBrief };
});

const get = vi.fn();
const update = vi.fn();
const deactivate = vi.fn();
vi.mock('../../../services/customerAdmin.service', () => ({
  customerAdminService: {
    get: (...a: unknown[]) => get(...a),
    update: (...a: unknown[]) => update(...a),
    deactivate: (...a: unknown[]) => deactivate(...a),
    getMonthlyDraft: vi.fn().mockResolvedValue({ draft: null }),
  },
}));

vi.mock('../../../services/businessProfile.service', () => ({
  businessProfileService: { get: vi.fn().mockResolvedValue({ profile: {} }) },
}));

import { CustomerDetailPage } from '../CustomerDetailPage';

const record = (extra: Record<string, unknown> = {}) => ({
  id: 7,
  email: 'anna@example.com',
  salutation: null,
  firstName: 'Anna',
  lastName: null,
  displayName: 'Anna',
  phone: null,
  companyName: null,
  billingEmail: null,
  vatId: null,
  customerKind: null,
  addressLine1: null,
  addressLine2: null,
  postalCode: null,
  city: 'Vaduz',
  state: null,
  countryCode: null,
  countryName: null,
  preferredLanguage: null,
  notes: null,
  billingCadence: 'per_event',
  billingCycleDay: 1,
  isActive: true,
  isPassive: false,
  events: [],
  ...extra,
});

function renderPage() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const router = createMemoryRouter(
    [{
      element: (
        <UnsavedChangesProvider>
          <Outlet />
        </UnsavedChangesProvider>
      ),
      children: [
        { path: '/admin/clients/accounts/:id', element: <CustomerDetailPage /> },
        { path: '/admin/clients/accounts', element: <p>accounts list</p> },
        { path: '/admin/elsewhere', element: <p>elsewhere</p> },
      ],
    }],
    { initialEntries: ['/admin/clients/accounts/7'] },
  );
  const view = render(
    <QueryClientProvider client={qc}>
      <ConfirmDialogProvider>
        <RouterProvider router={router} />
      </ConfirmDialogProvider>
    </QueryClientProvider>,
  );
  return { ...view, qc, router };
}

const bar = () => screen.getByTestId('settings-save-bar');
const saveButton = () => within(bar()).getByRole('button', { name: /save changes/i });
const discardButton = () => within(bar()).getByRole('button', { name: /discard/i });

beforeEach(() => {
  vi.clearAllMocks();
  flagOverrides.current = {};
  hasPermission.mockImplementation(() => true);
  get.mockResolvedValue(record());
});

describe('CustomerDetailPage — the standard save bar', () => {
  it('starts clean: Save and Discard are off and there is no hint', async () => {
    renderPage();
    await screen.findByDisplayValue('Vaduz');

    expect(saveButton()).toBeDisabled();
    expect(discardButton()).toBeDisabled();
    expect(screen.queryByText('You have unsaved changes')).toBeNull();
  });

  it('is the only Save button, and Deactivate is not on it', async () => {
    renderPage();
    await screen.findByDisplayValue('Vaduz');

    expect(screen.getAllByRole('button', { name: /save changes/i })).toHaveLength(1);
    expect(within(bar()).queryByRole('button', { name: /deactivate/i })).toBeNull();
    expect(screen.getByRole('button', { name: /deactivate/i })).toBeInTheDocument();
  });

  it('marks an edit, saves it, and settles back to clean', async () => {
    const user = userEvent.setup();
    update.mockImplementation(async (_id: number, form: Record<string, unknown>) => record(form));
    renderPage();
    const city = await screen.findByDisplayValue('Vaduz');

    await user.clear(city);
    await user.type(city, 'Schaan');
    expect(screen.getByText('You have unsaved changes')).toBeInTheDocument();
    expect(saveButton()).toBeEnabled();

    await user.click(saveButton());
    await waitFor(() => expect(update).toHaveBeenCalledWith(7, { city: 'Schaan' }));
    await waitFor(() => expect(saveButton()).toBeDisabled());
    expect(screen.queryByText('You have unsaved changes')).toBeNull();
  });

  it('settles clean when the server stores a normalised value', async () => {
    const user = userEvent.setup();
    // updateCustomer lowercases the email, as the backend does.
    update.mockImplementation(async (_id: number, form: Record<string, unknown>) =>
      record({ ...form, email: String(form.email).toLowerCase() }));
    renderPage();
    const email = await screen.findByDisplayValue('anna@example.com');

    await user.clear(email);
    await user.type(email, 'Anna@Example.org');
    await user.click(saveButton());

    await waitFor(() => expect(update).toHaveBeenCalled());
    expect(await screen.findByDisplayValue('anna@example.org')).toBeInTheDocument();
    expect(saveButton()).toBeDisabled();
    expect(screen.queryByText('You have unsaved changes')).toBeNull();
  });

  it('puts the saved values back on Discard', async () => {
    const user = userEvent.setup();
    renderPage();
    const city = await screen.findByDisplayValue('Vaduz');

    await user.clear(city);
    await user.type(city, 'Schaan');
    await user.click(discardButton());

    expect(await screen.findByDisplayValue('Vaduz')).toBeInTheDocument();
    expect(saveButton()).toBeDisabled();
  });

  it('does not count an emptied field that was null as an edit', async () => {
    const user = userEvent.setup();
    renderPage();
    const city = await screen.findByDisplayValue('Vaduz');

    // Type into a null field and take it out again: '' and null are the same.
    const phone = screen.getAllByRole('textbox').find((el) => el !== city && (el as HTMLInputElement).value === '')!;
    await user.type(phone, 'x');
    await user.clear(phone);

    expect(saveButton()).toBeDisabled();
  });

  it('deactivates with unsaved edits after one confirm that says they go, and leaves without a second prompt', async () => {
    const user = userEvent.setup();
    deactivate.mockResolvedValue(undefined);
    renderPage();
    const city = await screen.findByDisplayValue('Vaduz');

    await user.clear(city);
    await user.type(city, 'Schaan');
    await user.click(screen.getByRole('button', { name: /deactivate/i }));

    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText(/unsaved changes on this page will be discarded/i)).toBeInTheDocument();
    await user.click(within(dialog).getByRole('button', { name: 'Deactivate' }));

    expect(await screen.findByText('accounts list')).toBeInTheDocument();
    expect(deactivate).toHaveBeenCalledTimes(1);
    expect(update).not.toHaveBeenCalled();
    expect(screen.queryByText('Discard and leave')).toBeNull();
  });

  it('says nothing about discarding when there is nothing to discard', async () => {
    const user = userEvent.setup();
    renderPage();
    await screen.findByDisplayValue('Vaduz');

    await user.click(screen.getByRole('button', { name: /deactivate/i }));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).queryByText(/will be discarded/i)).toBeNull();
  });

  it('is read-only without customers.edit: a notice, disabled fields, no save bar', async () => {
    hasPermission.mockImplementation((name: string) => name !== 'customers.edit');
    flagOverrides.current = { bills: true };
    get.mockResolvedValue(record({ billingCadence: 'monthly' }));
    renderPage();
    expect(await screen.findByDisplayValue('Vaduz')).toBeDisabled();

    expect(screen.getByText(/can see this customer but not change/i)).toBeInTheDocument();
    expect(screen.getByDisplayValue('anna@example.com')).toBeDisabled();
    expect(screen.queryByTestId('settings-save-bar')).toBeNull();
    expect(screen.queryByRole('button', { name: /trigger invoice now/i })).toBeNull();
    // Its own permission, so still there.
    expect(screen.getByRole('button', { name: /deactivate/i })).toBeEnabled();
  });

  it.each([
    ['bills.manage', /trigger invoice now/i, {}],
    ['customers.events', 'Manage galleries', {}],
    ['customers.create', /send password reset/i, {}],
    ['customers.create', /send portal invitation/i, { isPassive: true }],
  ])('offers the action that needs %s only with it (%s)', async (permission, name, extra) => {
    flagOverrides.current = { bills: true };
    get.mockResolvedValue(record({ billingCadence: 'monthly', ...extra }));
    const { unmount } = renderPage();
    expect(await screen.findByRole('button', { name })).toBeInTheDocument();
    unmount();
    hasPermission.mockImplementation((p: string) => p !== permission);
    renderPage();
    expect(await screen.findByDisplayValue('Vaduz')).toBeEnabled();
    expect(screen.queryByRole('button', { name })).toBeNull();
  });

  it.each([
    ['an active', true],
    ['a deactivated', false],
  ])('does not offer the account status actions for %s customer without customers.delete', async (_label, isActive) => {
    hasPermission.mockImplementation((name: string) => name !== 'customers.delete');
    get.mockResolvedValue(record({ isActive }));
    renderPage();
    expect(await screen.findByDisplayValue('Vaduz')).toBeEnabled();

    expect(screen.queryByText('Account status')).toBeNull();
    expect(screen.queryByRole('button', { name: /deactivate|reactivate|erase/i })).toBeNull();
    expect(screen.queryByText(/can see this customer but not change/i)).toBeNull();
  });

  it('saves the WhatsApp opt-in through the bar', async () => {
    const user = userEvent.setup();
    flagOverrides.current = { whatsapp: true };
    update.mockImplementation(async (_id: number, form: Record<string, unknown>) => record(form));
    renderPage();
    await screen.findByDisplayValue('Vaduz');
    expect(saveButton()).toBeDisabled();

    await user.click(screen.getByRole('checkbox', { name: /agreed to WhatsApp messages/i }));
    expect(saveButton()).toBeEnabled();
    await user.click(saveButton());

    await waitFor(() => expect(update).toHaveBeenCalledWith(7, { whatsappOptIn: true }));
    await waitFor(() => expect(saveButton()).toBeDisabled());
    expect(screen.getByRole('checkbox', { name: /agreed to WhatsApp messages/i })).toBeChecked();
  });

  it('takes a change made elsewhere on refetch, and keeps the edit', async () => {
    const user = userEvent.setup();
    const { qc } = renderPage();
    const city = await screen.findByDisplayValue('Vaduz');

    // Untouched form: the new value shows and is not an edit.
    get.mockResolvedValue(record({ lastName: 'Beck' }));
    await act(() => qc.invalidateQueries({ queryKey: ['admin-customer', 7] }));
    expect(await screen.findByDisplayValue('Beck')).toBeInTheDocument();
    expect(saveButton()).toBeDisabled();

    // Edited form: the edited field stays, the others follow.
    await user.clear(city);
    await user.type(city, 'Schaan');
    get.mockResolvedValue(record({ lastName: 'Frick' }));
    await act(() => qc.invalidateQueries({ queryKey: ['admin-customer', 7] }));
    expect(await screen.findByDisplayValue('Frick')).toBeInTheDocument();
    expect(screen.getByDisplayValue('Schaan')).toBeInTheDocument();
    expect(saveButton()).toBeEnabled();
  });

  it('does not carry edits over to another customer', async () => {
    const user = userEvent.setup();
    const { router } = renderPage();
    const city = await screen.findByDisplayValue('Vaduz');
    await user.clear(city);
    await user.type(city, 'Schaan');

    get.mockResolvedValue(record({ id: 8, city: 'Triesen' }));
    act(() => { void router.navigate('/admin/clients/accounts/8'); });
    await user.click(await screen.findByRole('button', { name: 'Discard and leave' }));

    expect(await screen.findByDisplayValue('Triesen')).toBeInTheDocument();
    expect(screen.queryByDisplayValue('Schaan')).toBeNull();
    expect(saveButton()).toBeDisabled();
  });

  it('says an unsaved brief goes too when deactivating', async () => {
    const user = userEvent.setup();
    flagOverrides.current = { projects: true };
    renderPage();
    await screen.findByText('dirty brief');
    expect(saveButton()).toBeDisabled();

    await user.click(screen.getByRole('button', { name: /deactivate/i }));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText(/unsaved changes on this page will be discarded/i)).toBeInTheDocument();
  });

  it('keeps what was typed while the save was running', async () => {
    const user = userEvent.setup();
    let answer!: (value: unknown) => void;
    update.mockReturnValue(new Promise((resolve) => { answer = resolve; }));
    renderPage();
    const city = await screen.findByDisplayValue('Vaduz');
    await user.clear(city);
    await user.type(city, 'Schaan');
    await user.click(saveButton());

    // Another field, and the saved field itself put back to its old value.
    await user.type(screen.getByDisplayValue('anna@example.com'), 'x');
    await user.clear(city);
    await user.type(city, 'Vaduz');
    await act(async () => { answer(record({ city: 'Schaan' })); });

    expect(screen.getByDisplayValue('anna@example.comx')).toBeInTheDocument();
    expect(screen.getByDisplayValue('Vaduz')).toBeInTheDocument();
    await waitFor(() => expect(saveButton()).toBeEnabled());
  });

  it('keeps the groups after a save, whose response has none', async () => {
    const user = userEvent.setup();
    get.mockResolvedValue(record({ groups: [{ id: 1, name: 'Weddings' }] }));
    update.mockResolvedValue(record({ city: 'Schaan' }));
    renderPage();
    const city = await screen.findByDisplayValue('Vaduz');
    await user.clear(city);
    await user.type(city, 'Schaan');
    await user.click(saveButton());

    await waitFor(() => expect(saveButton()).toBeDisabled());
    expect(screen.getByText('groups: Weddings')).toBeInTheDocument();
  });

  it('does not pull the admin back when deactivating ends after they left', async () => {
    const user = userEvent.setup();
    let done!: () => void;
    deactivate.mockReturnValue(new Promise<void>((resolve) => { done = resolve; }));
    const { router } = renderPage();
    await screen.findByDisplayValue('Vaduz');
    await user.click(screen.getByRole('button', { name: /deactivate/i }));
    await user.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Deactivate' }));
    await act(() => router.navigate('/admin/elsewhere'));
    await act(async () => { done(); });

    expect(screen.getByText('elsewhere')).toBeInTheDocument();
  });
});
