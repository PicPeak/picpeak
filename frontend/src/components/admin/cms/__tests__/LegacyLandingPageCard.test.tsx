/**
 * The single-page landing editor (stable builds): edits typed while a save
 * is on its way survive the refetch after it, and the preview fills the
 * same brand tokens as the published page (publicSiteService.applyBrandTokens).
 */
import fs from 'fs';
import path from 'path';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('react-i18next', async () => ({
  ...(await vi.importActual<typeof import('react-i18next')>('react-i18next')),
  useTranslation: () => ({ t: (k: string, fb?: unknown) => (typeof fb === 'string' ? fb : k) }),
}));
vi.mock('react-toastify', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

const server = { enabled: true, html: '<h1>One</h1>', css: '.one{}' };
let releaseSave: () => void = () => {};
const sanitise = (css: string) => css.replace(/@import[^;]+;?\s*/gi, '');
const updatePublicSite = vi.fn((s: { enabled: boolean; html: string; css: string }) => new Promise<{ message: string; publicSite: typeof s }>((resolve) => {
  releaseSave = () => {
    Object.assign(server, { ...s, css: sanitise(s.css) });
    resolve({ message: 'ok', publicSite: { ...server } });
  };
}));
let settingsFail = false;
let releaseReset: () => void = () => {};
const resetPublicSite = vi.fn(() => new Promise<{ html: string; css: string; baseCss: string }>((resolve) => {
  releaseReset = () => { Object.assign(server, { html: '<h1>Default</h1>', css: '' }); resolve({ html: '<h1>Default</h1>', css: '', baseCss: '' }); };
}));
const branding = {
  companyName: 'Lumen <Studio>', companyTagline: 'Photos', supportEmail: 'hi@lumen.example',
  logoUrl: '/uploads/logo.png', footerText: null,
  colors: { primary: '#112233', accent: '#445566', background: '#ffffff', text: '#000000' },
};
vi.mock('../../../../services/settings.service', () => ({
  settingsService: {
    getAllSettings: () => (settingsFail ? Promise.reject(new Error('offline')) : Promise.resolve({
      general_public_site_enabled: server.enabled,
      general_public_site_html: server.html,
      general_public_site_custom_css: server.css,
    })),
    getPublicSiteDefaults: () => Promise.resolve({ html: '', css: '', baseCss: '', branding }),
    updatePublicSite: (s: { enabled: boolean; html: string; css: string }) => updatePublicSite(s),
    resetPublicSite: () => resetPublicSite(),
  },
}));

const confirmAnswer = vi.fn((_options: { variant?: string; message: string }) => Promise.resolve(true));
vi.mock('../../../common', async (original) => ({
  ...(await original<typeof import('../../../common')>()),
  useConfirm: () => (options: { variant?: string; message: string }) => confirmAnswer(options),
}));

import { LegacyLandingPageCard } from '../LegacyLandingPageCard';
import { PUBLIC_SITE_TOKENS } from '../publicSiteTokens';

let client: QueryClient;
function renderCard(canEdit = true) {
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(<QueryClientProvider client={client}><LegacyLandingPageCard canEdit={canEdit} /></QueryClientProvider>);
}
const html = () => screen.getByPlaceholderText('settings.publicSite.htmlPlaceholder') as HTMLTextAreaElement;
const css = () => screen.getByPlaceholderText('settings.publicSite.cssPlaceholder') as HTMLTextAreaElement;
const save = () => screen.getByRole('button', { name: 'settings.publicSite.save' });

beforeEach(() => {
  Object.assign(server, { enabled: true, html: '<h1>One</h1>', css: '.one{}' });
  updatePublicSite.mockClear(); resetPublicSite.mockClear(); confirmAnswer.mockClear();
  confirmAnswer.mockImplementation(() => Promise.resolve(true));
  settingsFail = false;
});

describe('saving', () => {
  it('keeps what was typed while the save was on its way', async () => {
    renderCard();
    await waitFor(() => expect(html().value).toBe('<h1>One</h1>'));
    fireEvent.change(html(), { target: { value: '<h1>Two</h1>' } });
    fireEvent.click(save());
    await waitFor(() => expect(updatePublicSite).toHaveBeenCalledWith({ enabled: true, html: '<h1>Two</h1>', css: '.one{}' }));
    // Typed after Save, before the answer.
    fireEvent.change(html(), { target: { value: '<h1>Three</h1>' } });
    await act(async () => { releaseSave(); });
    await waitFor(() => expect(updatePublicSite).toHaveBeenCalledTimes(1));
    // The refetch brings back what was sent; the newer draft stays, unsaved.
    await new Promise((r) => setTimeout(r, 50));
    expect(html().value).toBe('<h1>Three</h1>');
    expect(css().value).toBe('.one{}');
    expect(save()).toBeEnabled();
  });

  it('a save nothing was typed after leaves the form clean', async () => {
    renderCard();
    await waitFor(() => expect(html().value).toBe('<h1>One</h1>'));
    fireEvent.change(css(), { target: { value: '.two{}' } });
    fireEvent.click(save());
    await waitFor(() => expect(updatePublicSite).toHaveBeenCalled());
    await act(async () => { releaseSave(); });
    await waitFor(() => expect(save()).toBeDisabled());
    expect(css().value).toBe('.two{}');
  });
});

describe('reset to default', () => {
  it('asks first, as a destructive action, and does nothing when declined', async () => {
    confirmAnswer.mockImplementation(() => Promise.resolve(false));
    renderCard();
    await waitFor(() => expect(html().value).toBe('<h1>One</h1>'));
    fireEvent.click(screen.getByRole('button', { name: 'settings.publicSite.resetCta' }));
    await waitFor(() => expect(confirmAnswer).toHaveBeenCalledWith(expect.objectContaining({ variant: 'danger' })));
    await new Promise((r) => setTimeout(r, 20));
    expect(resetPublicSite).not.toHaveBeenCalled();
    expect(html().value).toBe('<h1>One</h1>');
  });

  it('keeps what was typed while the reset was on its way', async () => {
    renderCard();
    await waitFor(() => expect(html().value).toBe('<h1>One</h1>'));
    fireEvent.click(screen.getByRole('button', { name: 'settings.publicSite.resetCta' }));
    await waitFor(() => expect(resetPublicSite).toHaveBeenCalled());
    fireEvent.change(html(), { target: { value: '<h1>Typed during reset</h1>' } });
    await act(async () => { releaseReset(); });
    await waitFor(() => expect(css().value).toBe(''));
    await new Promise((r) => setTimeout(r, 50));
    expect(html().value).toBe('<h1>Typed during reset</h1>');
    expect(save()).toBeEnabled();
  });
});

describe('a save the server sanitises', () => {
  it('shows the stored CSS as saved, not what was sent', async () => {
    renderCard();
    await waitFor(() => expect(html().value).toBe('<h1>One</h1>'));
    fireEvent.change(css(), { target: { value: '@import url(x.css); .one{}' } });
    fireEvent.click(save());
    await waitFor(() => expect(updatePublicSite).toHaveBeenCalled());
    await act(async () => { releaseSave(); });
    await waitFor(() => expect(css().value).toBe('.one{}'));
    expect(save()).toBeDisabled();
  });
});

describe('when the settings cannot be read', () => {
  it('shows an error with retry instead of an empty form, and loads on retry', async () => {
    settingsFail = true;
    renderCard();
    expect(await screen.findByRole('alert')).toBeInTheDocument();
    expect(screen.queryByPlaceholderText('settings.publicSite.htmlPlaceholder')).toBeNull();
    expect(screen.queryByRole('button', { name: 'settings.publicSite.save' })).toBeNull();
    settingsFail = false;
    fireEvent.click(screen.getByRole('button', { name: /common.retry|Retry/ }));
    await waitFor(() => expect(html().value).toBe('<h1>One</h1>'));
  });
});

describe('background refetches', () => {
  it('keep a changed field and update untouched ones', async () => {
    renderCard();
    await waitFor(() => expect(html().value).toBe('<h1>One</h1>'));
    fireEvent.change(html(), { target: { value: '<h1>Mine</h1>' } });
    // Another admin saves; the maintenance banner's poll refetches the settings.
    Object.assign(server, { html: '<h1>Theirs</h1>', css: '.theirs{}' });
    await act(async () => { await client.invalidateQueries({ queryKey: ['admin-settings'] }); });
    await waitFor(() => expect(css().value).toBe('.theirs{}'));
    expect(html().value).toBe('<h1>Mine</h1>');
    expect(save()).toBeEnabled();
  });
});

describe('a save the server stores unchanged', () => {
  it('reads clean although the settings come back the same', async () => {
    renderCard();
    await waitFor(() => expect(html().value).toBe('<h1>One</h1>'));
    fireEvent.change(html(), { target: { value: '<h1>One</h1>   ' } });
    fireEvent.click(save());
    await waitFor(() => expect(updatePublicSite).toHaveBeenCalledWith({ enabled: true, html: '<h1>One</h1>', css: '.one{}' }));
    // The server trims: what it stores is what it had.
    await act(async () => { releaseSave(); });
    await waitFor(() => expect(save()).toBeDisabled());
    expect(html().value).toBe('<h1>One</h1>');
  });
});

describe('without settings.edit', () => {
  it('shows the landing page read-only, with no save, reset or switch to use', async () => {
    renderCard(false);
    await waitFor(() => expect(html().value).toBe('<h1>One</h1>'));
    expect(html()).toBeDisabled();
    expect(css()).toBeDisabled();
    expect(screen.getByRole('checkbox')).toBeDisabled();
    expect(screen.queryByRole('button', { name: 'settings.publicSite.save' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'settings.publicSite.resetCta' })).toBeNull();
    expect(screen.getByText('settings.publicSite.readOnly')).toBeInTheDocument();
  });
});

describe('preview', () => {
  it('fills the logo, colour and text tokens as the published page, escaped', async () => {
    server.html = '<img src="{{brand_logo_url}}" alt="{{company_name}}"><p style="color:{{brand_primary_hex}}">{{brand_accent_hex}} {{brand_background_hex}} {{brand_text_hex}} {{company_tagline}} {{support_email}}</p>';
    renderCard();
    await waitFor(() => expect(html().value).toContain('brand_logo_url'));
    const doc = (screen.getByTitle('public-site-preview') as HTMLIFrameElement).getAttribute('srcdoc') || '';
    expect(doc).not.toMatch(/\{\{\s*\w+\s*\}\}/);
    expect(doc).toContain('src="/uploads/logo.png"');
    expect(doc).toContain('#445566 #ffffff #000000 Photos hi@lumen.example');
    expect(doc).toContain('alt="Lumen &lt;Studio&gt;"');
  });

  it('knows the same tokens as the public renderer', () => {
    const source = fs.readFileSync(path.resolve(__dirname, '../../../../../../backend/src/services/publicSiteService.js'), 'utf8');
    const match = /function applyBrandTokens[\s\S]*?\\\{\\\{\\s\*\(([a-z_|]+)\)/.exec(source);
    expect(match).not.toBeNull();
    expect([...PUBLIC_SITE_TOKENS].sort()).toEqual(match![1].split('|').sort());
  });
});
