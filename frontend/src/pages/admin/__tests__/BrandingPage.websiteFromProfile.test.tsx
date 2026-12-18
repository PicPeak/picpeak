/**
 * Studio website on the Branding page: with none saved, the field starts from
 * the business profile's website (quotes and invoices) as an unsaved draft;
 * a saved value, or a profile website that is not an http(s) address, is left
 * alone.
 */
import { render, screen, waitFor } from '@testing-library/react';
import { vi } from 'vitest';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

const state = vi.hoisted(() => ({ savedWebsite: '', profileWebsite: '' }));

// --- mocks -----------------------------------------------------------------
vi.mock('react-i18next', async () => {
  const actual = await vi.importActual<typeof import('react-i18next')>('react-i18next');
  return {
    ...actual,
    useTranslation: () => ({ t: (k: string, fb?: unknown) => (typeof fb === 'string' ? fb : k) })
  };
});

vi.mock('react-toastify', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

vi.mock('../../../services/settings.service', async () => {
  const actual = await vi.importActual<any>('../../../services/settings.service');
  return {
    ...actual,
    settingsService: {
      ...actual.settingsService,
      getSettingsByType: vi.fn(async (type: string) =>
        type === 'branding' ? { branding_website_url: state.savedWebsite } : {}
      ),
      getAllSettings: vi.fn(async () => ({ thumbnail_width: '800', thumbnail_height: '800' })),
      updateTheme: vi.fn(async () => undefined),
      updateBranding: vi.fn(async () => undefined),
    },
  };
});

vi.mock('../../../services/fonts.service', () => ({
  fontsService: { list: vi.fn(async () => []) },
  extractFamilyName: (s: string) => s,
  FONTS_QUERY_KEY: ['fonts'],
}));

vi.mock('../../../services/businessProfile.service', () => ({
  businessProfileService: { get: vi.fn(async () => ({ profile: { website: state.profileWebsite } })), update: vi.fn() },
}));

vi.mock('../../../hooks/usePublicSettings', () => ({
  PUBLIC_SETTINGS_QUERY_KEY: ['public-settings'],
  usePublicSettings: () => ({ data: { branding_force_color_mode: null } }),
}));

vi.mock('../../../contexts/FeatureFlagsContext', () => ({
  useFeatureFlags: () => ({ flags: {} }),
  useFeatureEnabled: () => false,
}));

// Heavy/unrelated children — stub to keep the test focused on the CSS textarea.
vi.mock('../../../components/admin/CustomerDashboardBrandingCard', () => ({
  CustomerDashboardBrandingCard: () => null,
}));
vi.mock('../../../components/admin/PdfTypographyCard', () => ({
  PdfTypographyCard: () => null,
}));
vi.mock('../../../components/admin/PdfThemeCard', () => ({
  PdfThemeCard: () => null,
  usePdfThemeDrafts: () => ({ isDirty: false, invalidScopes: [], save: async () => [], discard: () => {} }),
}));
vi.mock('../../../components/admin', async () => {
  const actual = await vi.importActual<any>('../../../components/admin');
  return { ...actual, GalleryPreview: () => null };
});

import { BrandingPage } from '../BrandingPage';
import { ThemeProvider } from '../../../contexts/ThemeContext';

const renderPage = () => {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <ThemeProvider>
        <BrandingPage />
      </ThemeProvider>
    </QueryClientProvider>
  );
};

const websiteField = async () =>
  (await screen.findByPlaceholderText('https://yourstudio.com')) as HTMLInputElement;

describe('BrandingPage studio website from the business profile', () => {
  beforeEach(() => localStorage.clear());

  it('starts an empty website from the business profile and says so', async () => {
    state.savedWebsite = '';
    state.profileWebsite = 'https://studio.example';
    renderPage();
    const input = await websiteField();
    await waitFor(() => expect(input.value).toBe('https://studio.example'));
    expect(screen.getByText('branding.websiteUrlFromProfile')).toBeInTheDocument();
  });

  it('keeps a saved website', async () => {
    state.savedWebsite = 'https://saved.example';
    state.profileWebsite = 'https://studio.example';
    renderPage();
    const input = await websiteField();
    await waitFor(() => expect(input.value).toBe('https://saved.example'));
    expect(screen.queryByText('branding.websiteUrlFromProfile')).toBeNull();
  });

  it('ignores a profile website that is not an http(s) address', async () => {
    state.savedWebsite = '';
    state.profileWebsite = 'studio.example';
    renderPage();
    const input = await websiteField();
    await new Promise((r) => setTimeout(r, 50));
    expect(input.value).toBe('');
  });
});
