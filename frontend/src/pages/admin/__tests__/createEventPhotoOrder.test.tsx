/**
 * The photo order of a new gallery: its own card ("Photo order"), no longer
 * under the download limit, pre-filled from Settings > Events.
 */
import React from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

vi.mock('../../../hooks/usePermission', () => ({ usePermission: () => true, useAnyPermission: () => true }));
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

vi.mock('react-toastify', () => ({ toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() } }));

const createEvent = vi.fn();
vi.mock('../../../services/events.service', () => ({
  eventsService: { createEvent: (...args: unknown[]) => createEvent(...args) },
}));

vi.mock('../../../services/categories.service', () => ({
  categoriesService: { getCategories: vi.fn(async () => []) },
}));
vi.mock('../../../services/settings.service', () => ({
  settingsService: { getAllSettings: vi.fn(async () => ({})) },
}));
vi.mock('../../../services/cssTemplates.service', () => ({
  cssTemplatesService: { getEnabledTemplates: vi.fn(async () => []) },
}));
vi.mock('../../../services/eventTypes.service', () => ({
  eventTypesService: { getEventTypes: vi.fn(async () => []) },
}));
vi.mock('../../../services/userManagement.service', () => ({
  userManagementService: { getUsers: vi.fn(async () => []) },
}));

// Mutable, so a test can hand the page a refreshed settings payload.
const mockSettings = vi.hoisted(() => ({
  event_require_customer_name: false,
  event_require_customer_email: false,
  event_require_admin_email: false,
  event_require_event_date: false,
  event_require_expiration: false,
  event_default_require_password: false,
  event_default_photo_sort: 'capture_date_asc',
}));
vi.mock('../../../hooks/usePublicSettings', () => ({
  PUBLIC_SETTINGS_QUERY_KEY: ['public-settings'],
  usePublicSettings: () => ({ data: { ...mockSettings } }),
}));

vi.mock('../../../contexts/AdminAuthContext', () => ({ useAdminAuth: () => ({ user: null }) }));
vi.mock('../../../contexts/FeatureFlagsContext', () => ({
  useFeatureFlags: () => ({ flags: {}, isLoading: false }),
  useFeatureEnabled: () => false,
}));

vi.mock('../../../components/admin', async () => {
  const actual = await vi.importActual<any>('../../../components/admin');
  return {
    ...actual,
    ThemeCustomizerEnhanced: () => null,
    GalleryPreview: () => null,
    WelcomeMessageEditor: () => null,
    FeedbackSettings: () => null,
  };
});
vi.mock('../../../components/admin/CustomerAccountPicker', () => ({
  CustomerAccountPicker: () => null,
}));

import { CreateEventPage } from '../CreateEventPage';

function renderPage() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  // A fresh element each time, so a rerender really renders the page again.
  const ui = () => (
    <QueryClientProvider client={qc}>
      <MemoryRouter>
        <CreateEventPage />
      </MemoryRouter>
    </QueryClientProvider>
  );
  const view = render(ui());
  return { ...view, refresh: () => view.rerender(ui()) };
}

beforeEach(() => {
  mockSettings.event_default_photo_sort = 'capture_date_asc';
  createEvent.mockReset();
  createEvent.mockImplementation(() => new Promise(() => {}));
});

describe('CreateEventPage — photo order', () => {
  it('sits under its own heading and starts at the default from Settings > Events', async () => {
    renderPage();
    expect(screen.getByRole('heading', { name: 'Photo order' })).toBeInTheDocument();
    await waitFor(() => expect(screen.getByLabelText('Default Photo Sort')).toHaveValue('capture_date_asc'));
  });

  it('sends the chosen order with the new gallery', async () => {
    renderPage();
    fireEvent.change(screen.getByPlaceholderText('events.eventNamePlaceholder'), { target: { value: 'ZZTEST photo order' } });
    await waitFor(() => expect(screen.getByLabelText('Default Photo Sort')).toHaveValue('capture_date_asc'));
    fireEvent.change(screen.getByLabelText('Default Photo Sort'), { target: { value: 'filename_asc' } });
    fireEvent.click(screen.getByRole('button', { name: 'events.createEvent' }));
    await waitFor(() => expect(createEvent).toHaveBeenCalledTimes(1));
    expect(createEvent.mock.calls[0][0]).toMatchObject({ default_photo_sort: 'filename_asc' });
  });

  it('follows a refreshed default until the admin picks an order', async () => {
    const view = renderPage();
    const select = () => screen.getByLabelText('Default Photo Sort');
    await waitFor(() => expect(select()).toHaveValue('capture_date_asc'));
    // A cached payload came first; the refetch after a save brings the new default.
    mockSettings.event_default_photo_sort = 'filename_asc';
    view.refresh();
    await waitFor(() => expect(select()).toHaveValue('filename_asc'));
    fireEvent.change(select(), { target: { value: 'upload_date_asc' } });
    mockSettings.event_default_photo_sort = 'capture_date_desc';
    view.refresh();
    await waitFor(() => expect(select()).toHaveValue('upload_date_asc'));
  });

  it('leaves the order to the server when the settings never arrived and the admin chose none', async () => {
    // @ts-expect-error -- the setting is missing from this payload
    delete mockSettings.event_default_photo_sort;
    renderPage();
    fireEvent.change(screen.getByPlaceholderText('events.eventNamePlaceholder'), { target: { value: 'ZZTEST no settings' } });
    fireEvent.click(screen.getByRole('button', { name: 'events.createEvent' }));
    await waitFor(() => expect(createEvent).toHaveBeenCalledTimes(1));
    expect(createEvent.mock.calls[0][0].default_photo_sort).toBeUndefined();
  });
});
