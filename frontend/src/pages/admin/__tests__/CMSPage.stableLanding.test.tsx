/**
 * A build without the website builder (stable) keeps the single-page landing
 * page editor in Settings › CMS: HTML, CSS, the on/off switch, the default
 * template and its reset, saved through the general settings as before the
 * builder. The CMS pages are edited below it as usual.
 */
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter } from 'react-router-dom';
import { beforeEach, expect, it, vi } from 'vitest';

vi.mock('react-i18next', async () => {
  const actual = await vi.importActual<typeof import('react-i18next')>('react-i18next');
  return {
    ...actual,
    useTranslation: () => ({ t: (k: string, fb?: unknown) => (typeof fb === 'string' ? fb : (fb as { defaultValue?: string })?.defaultValue ?? k), i18n: { language: 'en' } }),
  };
});
vi.mock('react-toastify', () => ({ toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() } }));
vi.mock('../../../hooks/useLocalizedDate', () => ({
  useLocalizedDate: () => ({ format: String, formatDateTime: String, formatTime: String }),
}));
vi.mock('../../../components/admin/CMSEditor', () => ({ CMSEditor: () => <div>editor</div> }));
vi.mock('../../../services/cms.service', async (original) => ({
  ...(await original<typeof import('../../../services/cms.service')>()),
  cmsService: { getPages: () => Promise.resolve([{ id: 1, slug: 'impressum', title_en: 'Impressum', title_de: 'Impressum', content_en: '', content_de: '', logo_url: null, use_external_url: false, external_url: null, updated_at: '' }]), updatePage: vi.fn(), uploadPageLogo: vi.fn(), clearPageLogo: vi.fn() },
}));
const builderAvailable = vi.fn(() => false);
const availabilityKnown = vi.fn(() => true);
vi.mock('../../../contexts/FeatureFlagsContext', () => ({
  useFeatureEnabled: () => false,
  useFeatureFlags: () => ({ availabilityKnown: availabilityKnown(), isAvailable: (key: string) => (key === 'websiteBuilder' ? builderAvailable() : true) }),
}));
const granted = vi.fn((_permission: string) => true);
vi.mock('../../../hooks/usePermission', () => ({ usePermission: (permission: string) => granted(permission) }));
const getVisibility = vi.fn(() => Promise.resolve({ enabled: true }));
vi.mock('../../../services/website.service', () => ({
  websiteService: { getVisibility: () => getVisibility(), setVisibility: vi.fn() },
}));
const getPublicSite = vi.fn(() => Promise.resolve({ enabled: true, html: '<h1>Stored landing</h1>', css: '.stored{}' }));
const updatePublicSite = vi.fn((_s: { enabled?: boolean; html?: string; css?: string }) => Promise.resolve());
const resetPublicSite = vi.fn(() => Promise.resolve({ html: '<h1>Default</h1>', css: '', baseCss: '.base{}' }));
vi.mock('../../../services/settings.service', async (original) => ({
  ...(await original<typeof import('../../../services/settings.service')>()),
  settingsService: {
    getPublicSite: () => getPublicSite(),
    previewPublicSite: () => Promise.resolve('<!DOCTYPE html><html><body>preview</body></html>'),
    updatePublicSite: (s: { enabled?: boolean; html?: string; css?: string }) => updatePublicSite(s),
    resetPublicSite: () => resetPublicSite(),
  },
}));

import { CMSPage } from '../CMSPage';

// jsdom has no layout, so no ResizeObserver; the preview frame keeps scale 1.
globalThis.ResizeObserver = class {
  observe() {}
  unobserve() {}
  disconnect() {}
} as unknown as typeof ResizeObserver;


function renderPage() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter><CMSPage /></MemoryRouter>
    </QueryClientProvider>,
  );
}

beforeEach(() => { vi.clearAllMocks(); builderAvailable.mockReturnValue(false); availabilityKnown.mockReturnValue(true); granted.mockImplementation(() => true); });

const htmlField = () => screen.getByPlaceholderText('settings.publicSite.htmlPlaceholder') as HTMLTextAreaElement;

it('on a build without the builder, edits the landing page here and saves it through the general settings', async () => {
  renderPage();
  expect(await screen.findByText('settings.publicSite.title')).toBeInTheDocument();
  await waitFor(() => expect(htmlField().value).toBe('<h1>Stored landing</h1>'));
  fireEvent.change(htmlField(), { target: { value: '<h1>Edited</h1>' } });
  fireEvent.click(screen.getByRole('button', { name: 'settings.publicSite.save' }));
  await waitFor(() => expect(updatePublicSite).toHaveBeenCalledWith({ html: '<h1>Edited</h1>' }));
  // The CMS pages are still edited below it, and nothing points at a builder this build does not have.
  expect(screen.getAllByText('editor').length).toBeGreaterThan(0);
  expect(screen.queryByText(/edited under Website now/)).toBeNull();
  expect(screen.queryByText(/still shown at the site root/)).toBeNull();
  expect(getVisibility).not.toHaveBeenCalled();
});

it('switches the landing page off and on again', async () => {
  renderPage();
  await waitFor(() => expect(htmlField().value).toBe('<h1>Stored landing</h1>'));
  const toggle = screen.getByRole('checkbox', { name: /settings.publicSite.enabled/ });
  fireEvent.click(toggle);
  fireEvent.click(screen.getByRole('button', { name: 'settings.publicSite.save' }));
  await waitFor(() => expect(updatePublicSite).toHaveBeenLastCalledWith({ enabled: false }));
});

it('resets the template to the default', async () => {
  renderPage();
  await waitFor(() => expect(htmlField().value).toBe('<h1>Stored landing</h1>'));
  // Rendered without the app's dialog provider, the confirm falls back to the browser's.
  vi.spyOn(window, 'confirm').mockReturnValue(true);
  fireEvent.click(screen.getByRole('button', { name: 'settings.publicSite.resetCta' }));
  await waitFor(() => expect(resetPublicSite).toHaveBeenCalled());
  await waitFor(() => expect(htmlField().value).toBe('<h1>Default</h1>'));
});

it('on a build with the builder, has no landing page editor', async () => {
  builderAvailable.mockReturnValue(true);
  renderPage();
  await screen.findAllByText('editor');
  expect(screen.queryByText('settings.publicSite.title')).toBeNull();
});

it('the admin role without settings.edit sees the landing page read-only', async () => {
  granted.mockImplementation((permission: string) => permission !== 'settings.edit');
  renderPage();
  await waitFor(() => expect(htmlField().value).toBe('<h1>Stored landing</h1>'));
  expect(htmlField()).toBeDisabled();
  expect(screen.queryByRole('button', { name: 'settings.publicSite.save' })).toBeNull();
  expect(screen.queryByRole('button', { name: 'settings.publicSite.resetCta' })).toBeNull();
});

it('until the build is known, offers neither the landing editor nor the builder notices', async () => {
  availabilityKnown.mockReturnValue(false);
  builderAvailable.mockReturnValue(false);
  renderPage();
  await screen.findAllByText('editor');
  expect(screen.queryByText('settings.publicSite.title')).toBeNull();
  expect(screen.queryByText(/edited under Website now/)).toBeNull();
});

it('a role with cms.view but no settings permission gets the legal pages, no landing card and no request for it', async () => {
  granted.mockImplementation((permission: string) => permission === 'cms.view');
  renderPage();
  await screen.findAllByText('editor');
  await new Promise((r) => setTimeout(r, 20));
  expect(screen.queryByText('settings.publicSite.title')).toBeNull();
  expect(screen.queryByRole('alert')).toBeNull();
  expect(getPublicSite).not.toHaveBeenCalled();
});

it('the landing card follows the server\'s read rule for GET /admin/settings/public-site', async () => {
  const fs = await import('fs');
  const path = await import('path');
  const { LANDING_PAGE_READ } = await import('../../../components/admin/cms/landingPagePermissions');
  const source = fs.readFileSync(path.resolve(__dirname, '../../../../../backend/src/routes/adminSettings.js'), 'utf8');
  const rule = /const landingPageReader = \[requirePermission\('([a-z.]+)'\), requirePermission\(\[([^\]]+)\]\)\]/.exec(source);
  expect(rule).not.toBeNull();
  expect(LANDING_PAGE_READ.all).toEqual([rule![1]]);
  expect(LANDING_PAGE_READ.any).toEqual(rule![2].split(',').map((p) => p.trim().replace(/'/g, '')));
});
