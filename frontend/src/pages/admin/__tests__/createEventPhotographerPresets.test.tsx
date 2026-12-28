/**
 * Create gallery: Photographer Presets page-level integration tests.
 * Covers selecting/deselecting presets, omitted protection_level after deselect,
 * late-arriving install settings updating the pre-preset snapshot, and event-type
 * theme preservation.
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
      t: (k: string, fb?: unknown, opts?: Record<string, unknown>) => {
        if (typeof fb === 'string') {
          return Object.entries(opts || {}).reduce(
            (acc, [key, val]) => acc.replace(new RegExp(`\\{\\{${key}\\}\\}`, 'g'), String(val)),
            fb,
          );
        }
        return k;
      },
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

const getAllSettings = vi.fn();
vi.mock('../../../services/settings.service', () => ({
  settingsService: { getAllSettings: (...args: unknown[]) => getAllSettings(...args) },
}));

vi.mock('../../../services/cssTemplates.service', () => ({
  cssTemplatesService: { getEnabledTemplates: vi.fn(async () => []) },
}));
const getActiveEventTypes = vi.fn();
vi.mock('../../../services/eventTypes.service', () => ({
  eventTypesService: {
    getActiveEventTypes: (...args: unknown[]) => getActiveEventTypes(...args),
  },
}));
vi.mock('../../../services/userManagement.service', () => ({
  userManagementService: { getUsers: vi.fn(async () => []) },
}));

let mockPublicSettings: Record<string, unknown> | undefined = {
  event_require_customer_name: false,
  event_require_customer_email: false,
  event_require_admin_email: false,
  event_require_event_date: false,
  event_require_expiration: true,
  event_default_require_password: false,
};
vi.mock('../../../hooks/usePublicSettings', () => ({
  PUBLIC_SETTINGS_QUERY_KEY: ['public-settings'],
  usePublicSettings: () => ({ data: mockPublicSettings }),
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
  const view = render(
    <QueryClientProvider client={qc}>
      <MemoryRouter>
        <CreateEventPage />
      </MemoryRouter>
    </QueryClientProvider>,
  );
  return { ...view, qc };
}

const daysInput = () =>
  screen.getByText('events.galleryExpiration').parentElement!
    .querySelector('input[type="number"]') as HTMLInputElement;

beforeEach(() => {
  createEvent.mockReset();
  createEvent.mockImplementation(() => new Promise(() => {}));
  mockPublicSettings = {
    event_require_customer_name: false,
    event_require_customer_email: false,
    event_require_admin_email: false,
    event_require_event_date: false,
    event_require_expiration: true,
    event_default_require_password: false,
  };
  getAllSettings.mockReset();
  getAllSettings.mockResolvedValue({
    general_default_expiration_days: 30,
    default_protection_level: 'standard',
  });
  getActiveEventTypes.mockReset();
  getActiveEventTypes.mockResolvedValue([
    { id: 1, slug_prefix: 'wedding', name: 'Wedding', emoji: '💍', theme_preset: 'minimalModern' },
    { id: 2, slug_prefix: 'portrait', name: 'Portrait', emoji: '📷', theme_preset: 'cleanGrid' },
  ]);
});

describe('CreateEventPage — photographer presets', () => {
  it('applies preset defaults, restores pre-preset values on deselect, and omits protection_level after deselect', async () => {
    renderPage();
    await waitFor(() => expect(getAllSettings).toHaveBeenCalledTimes(1));

    const weddingTile = screen.getByRole('radio', { name: /Wedding/i });
    fireEvent.click(weddingTile);
    expect(weddingTile.getAttribute('aria-checked')).toBe('true');
    expect(daysInput().value).toBe('180');

    // Deselect restores the pre-preset expiration (30 days)
    fireEvent.click(screen.getByRole('button', { name: /Deselect preset/i }));
    expect(weddingTile.getAttribute('aria-checked')).toBe('false');
    expect(daysInput().value).toBe('30');

    // Submitting after deselect omits protection_level so backend default applies
    fireEvent.change(screen.getByPlaceholderText('events.eventNamePlaceholder'), {
      target: { value: 'Deselected Preset Gallery' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'events.createEvent' }));
    await waitFor(() => expect(createEvent).toHaveBeenCalledTimes(1));
    expect(createEvent.mock.calls[0][0]).toMatchObject({ expiration_days: 30 });
    expect(createEvent.mock.calls[0][0]).not.toHaveProperty('protection_level');
  });

  it('restores late-arriving install defaults if settings and publicSettings resolve after a preset is clicked', async () => {
    mockPublicSettings = undefined;
    let resolveSettings!: (v: Record<string, unknown>) => void;
    getAllSettings.mockImplementation(
      () => new Promise((resolve) => { resolveSettings = resolve; }),
    );

    const { qc, rerender } = renderPage();

    // Click preset BEFORE settings or publicSettings finish loading
    const weddingTile = screen.getByRole('radio', { name: /Wedding/i });
    fireEvent.click(weddingTile);
    expect(daysInput().value).toBe('180');

    // Both admin settings and publicSettings arrive while preset is active
    mockPublicSettings = {
      event_require_customer_name: false,
      event_require_customer_email: false,
      event_require_admin_email: false,
      event_require_event_date: false,
      event_require_expiration: true,
      event_default_require_password: false,
      event_default_download_limit: 5,
    };
    resolveSettings({
      general_default_expiration_days: 60,
      default_protection_level: 'enhanced',
    });
    rerender(
      <QueryClientProvider client={qc}>
        <MemoryRouter>
          <CreateEventPage />
        </MemoryRouter>
      </QueryClientProvider>,
    );
    // Wait until React Query has delivered the resolved admin-settings and effects have flushed
    await waitFor(() => expect(qc.getQueryState(['admin-settings'])?.status).toBe('success'));
    // Active preset value stays 180 while selected
    expect(daysInput().value).toBe('180');

    // Deselecting synchronously restores the install default (60), not the hard-coded 30
    fireEvent.click(screen.getByRole('button', { name: /Deselect preset/i }));
    expect(daysInput().value).toBe('60');
  });

  it('preserves the preset theme when selecting a preset whose event_type has a different default theme', async () => {
    renderPage();
    await waitFor(() => expect(getAllSettings).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(getActiveEventTypes).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(screen.getByText('Portrait', { selector: 'span, div, p' })).toBeTruthy());

    // Portrait preset uses theme_preset: 'artisticMosaic' while eventType portrait uses 'cleanGrid'
    const portraitTile = screen.getByRole('radio', { name: /Portrait/i });
    fireEvent.click(portraitTile);
    expect(portraitTile.getAttribute('aria-checked')).toBe('true');

    fireEvent.change(screen.getByPlaceholderText('events.eventNamePlaceholder'), {
      target: { value: 'Portrait Session' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'events.createEvent' }));
    await waitFor(() => expect(createEvent).toHaveBeenCalledTimes(1));
    expect(createEvent.mock.calls[0][0]).toMatchObject({
      event_type: 'portrait',
      protection_level: 'enhanced',
    });
    // Preset's artisticMosaic layout (mosaic) was not clobbered by portrait event_type's cleanGrid
    expect(JSON.parse(createEvent.mock.calls[0][0].color_theme)).toMatchObject({
      galleryLayout: 'mosaic',
    });
  });
});
