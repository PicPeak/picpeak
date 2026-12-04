/**
 * The single-page landing editor (stable builds): edits typed while a save
 * is on its way survive the refetch after it, a save sends only the changed
 * fields, and the preview is the page as the server renders it.
 */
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
type Partial3 = { enabled?: boolean; html?: string; css?: string };
const updatePublicSite = vi.fn((s: Partial3) => new Promise<{ message: string; publicSite: typeof server }>((resolve) => {
  releaseSave = () => {
    Object.assign(server, s, s.css !== undefined ? { css: sanitise(s.css) } : {});
    resolve({ message: 'ok', publicSite: { ...server } });
  };
}));
let previewFail = false;
const previewPublicSite = vi.fn((draft: { html: string; css: string }) => (previewFail ? Promise.reject(new Error('down')) : Promise.resolve(
  `<!DOCTYPE html><html><body><main>${draft.html}</main><style>${draft.css}</style><footer class="site-footer"><div class="footer-links"><a href="/datenschutz">Privacy Policy</a></div></footer></body></html>`,
)));
let settingsFail = false;
let releaseReset: () => void = () => {};
const resetPublicSite = vi.fn(() => new Promise<{ html: string; css: string; baseCss: string }>((resolve) => {
  releaseReset = () => { Object.assign(server, { html: '<h1>Default</h1>', css: '' }); resolve({ html: '<h1>Default</h1>', css: '', baseCss: '' }); };
}));
vi.mock('../../../../services/settings.service', () => ({
  settingsService: {
    // The landing page's own read (GET /admin/settings/public-site), which
    // a role without settings.view may use too.
    getPublicSite: () => (settingsFail ? Promise.reject(new Error('offline')) : Promise.resolve({ ...server })),
    updatePublicSite: (s: Partial3) => updatePublicSite(s),
    previewPublicSite: (draft: { html: string; css: string }) => previewPublicSite(draft),
    resetPublicSite: () => resetPublicSite(),
  },
}));

// A split-origin install: the backend's resources live on another origin.
vi.mock('../../../../utils/url', async (original) => ({
  ...(await original<typeof import('../../../../utils/url')>()),
  buildResourceUrl: (p: string) => `https://api.example.test${p}`,
}));

const confirmAnswer = vi.fn((_options: { variant?: string; message: string }) => Promise.resolve(true));
vi.mock('../../../common', async (original) => ({
  ...(await original<typeof import('../../../common')>()),
  useConfirm: () => (options: { variant?: string; message: string }) => confirmAnswer(options),
}));

import { LegacyLandingPageCard } from '../LegacyLandingPageCard';

// jsdom has no layout, so no ResizeObserver; the preview frame keeps scale 1.
globalThis.ResizeObserver = class {
  observe() {}
  unobserve() {}
  disconnect() {}
} as unknown as typeof ResizeObserver;

let client: QueryClient;
function renderCard(canEdit = true) {
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(<QueryClientProvider client={client}><LegacyLandingPageCard canEdit={canEdit} /></QueryClientProvider>);
}
const html = () => screen.getByPlaceholderText('settings.publicSite.htmlPlaceholder') as HTMLTextAreaElement;
const css = () => screen.getByPlaceholderText('settings.publicSite.cssPlaceholder') as HTMLTextAreaElement;
const previewFrame = () => screen.getByTestId('website-preview-frame').querySelector('iframe') as HTMLIFrameElement;
const save = () => screen.getByRole('button', { name: 'settings.publicSite.save' });

beforeEach(() => {
  Object.assign(server, { enabled: true, html: '<h1>One</h1>', css: '.one{}' });
  updatePublicSite.mockClear(); resetPublicSite.mockClear(); confirmAnswer.mockClear();
  confirmAnswer.mockImplementation(() => Promise.resolve(true));
  settingsFail = false;
  previewFail = false;
});

describe('saving', () => {
  it('keeps what was typed while the save was on its way', async () => {
    renderCard();
    await waitFor(() => expect(html().value).toBe('<h1>One</h1>'));
    fireEvent.change(html(), { target: { value: '<h1>Two</h1>' } });
    fireEvent.click(save());
    await waitFor(() => expect(updatePublicSite).toHaveBeenCalledWith({ html: '<h1>Two</h1>' }));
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
    await act(async () => { await client.invalidateQueries({ queryKey: ['public-site'] }); });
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
    await waitFor(() => expect(updatePublicSite).toHaveBeenCalledWith({ html: '<h1>One</h1>' }));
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

describe('one write at a time', () => {
  it('Reset waits while a save is on its way, and Save while a reset is', async () => {
    renderCard();
    await waitFor(() => expect(html().value).toBe('<h1>One</h1>'));
    const reset = () => screen.getByRole('button', { name: 'settings.publicSite.resetCta' });
    fireEvent.change(html(), { target: { value: '<h1>Two</h1>' } });
    fireEvent.click(save());
    await waitFor(() => expect(updatePublicSite).toHaveBeenCalled());
    expect(reset()).toBeDisabled();
    await act(async () => { releaseSave(); });
    await waitFor(() => expect(reset()).toBeEnabled());

    fireEvent.change(css(), { target: { value: '.two{}' } });
    fireEvent.click(reset());
    await waitFor(() => expect(resetPublicSite).toHaveBeenCalled());
    expect(save()).toBeDisabled();
    await act(async () => { releaseReset(); });
  });
});

describe('only what changed', () => {
  it('an HTML edit sends the HTML alone: the switch and the CSS another admin may have changed stay theirs', async () => {
    renderCard();
    await waitFor(() => expect(html().value).toBe('<h1>One</h1>'));
    fireEvent.change(html(), { target: { value: '<h1>Mine</h1>' } });
    fireEvent.click(save());
    await waitFor(() => expect(updatePublicSite).toHaveBeenCalled());
    expect(updatePublicSite.mock.calls[0][0]).toEqual({ html: '<h1>Mine</h1>' });
    // Meanwhile another admin took the page offline: the answer says so, and the form follows.
    server.enabled = false;
    await act(async () => { releaseSave(); });
    await waitFor(() => expect(screen.getByRole('checkbox')).not.toBeChecked());
    expect(save()).toBeDisabled();
  });
});

describe('preview', () => {
  it('says when it could not be rendered and retries, instead of updating forever', async () => {
    previewFail = true;
    renderCard();
    await waitFor(() => expect(html().value).toBe('<h1>One</h1>'));
    expect(await screen.findByText('settings.publicSite.previewError')).toBeInTheDocument();
    expect(screen.queryByText('Updating preview…')).toBeNull();
    previewFail = false;
    fireEvent.click(screen.getByRole('button', { name: /common.retry|Retry/ }));
    await waitFor(() => expect(previewFrame().getAttribute('srcdoc') || '').toContain('<h1>One</h1>'));
  });

  it('is the website preview frame: backend resources from the backend origin, nothing runs', async () => {
    renderCard();
    await waitFor(() => expect(previewFrame()).toBeTruthy());
    await waitFor(() => expect(previewFrame().getAttribute('srcdoc') || '').toContain('<base href="https://api.example.test/">'));
    expect(previewFrame().getAttribute('sandbox')).toBe('allow-same-origin');
  });

  it('shows the page as the server renders it, its own footer included', async () => {
    renderCard();
    await waitFor(() => expect(html().value).toBe('<h1>One</h1>'));
    fireEvent.change(html(), { target: { value: '<h1>Previewed</h1>' } });
    await waitFor(() => expect(previewPublicSite).toHaveBeenLastCalledWith({ html: '<h1>Previewed</h1>', css: '.one{}' }));
    await waitFor(() => {
      const doc = previewFrame().getAttribute('srcdoc') || '';
      expect(doc).toContain('<h1>Previewed</h1>');
      expect(doc).toContain('class="footer-links"');
    });
  });
});
