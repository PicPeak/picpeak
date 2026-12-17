/**
 * Gallery Share button: in every header style while the gallery has a share
 * link, never without one. On a computer it opens a disclosure panel (copy
 * link, email, apps) that always carries the gallery's own link; on a touch
 * device it hands the link to the system share sheet, and falls back to the
 * panel when that fails. Escape closes the panel and returns focus.
 */
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MemoryRouter } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { HeaderStyleType } from '../../../types/theme.types';

import { GalleryLayout } from '../GalleryLayout';
import { ShareButton, buildShareTargets } from '../ShareButton';

const { t } = vi.hoisted(() => ({
  t: (key: string, second?: unknown) => (typeof second === 'string' ? second : key),
}));

vi.mock('react-i18next', async () => {
  const actual = await vi.importActual<typeof import('react-i18next')>('react-i18next');
  return { ...actual, useTranslation: () => ({ t, i18n: { language: 'en' } }) };
});
vi.mock('../../../contexts/ThemeContext', async () => {
  const actual = await vi.importActual<typeof import('../../../contexts/ThemeContext')>('../../../contexts/ThemeContext');
  return { ...actual, useTheme: () => ({ theme: {} }) };
});
vi.mock('../../../services/cms.service', () => ({
  cmsService: { getPublicPage: vi.fn().mockRejectedValue(new Error('no cms')) },
}));
vi.mock('../../../contexts/GuestIdentityContext', () => ({ useGuestIdentityOptional: () => null }));

const GALLERY_URL = 'https://photos.example.test/gallery/zztest-wedding/abc123';

const setTouch = (touch: boolean) => {
  Object.defineProperty(window, 'matchMedia', {
    configurable: true,
    value: (q: string) => ({
      matches: touch && q === '(pointer: coarse)', media: q,
      addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {},
    }),
  });
};

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  delete (navigator as { share?: unknown }).share;
});

const renderLayout = (headerStyle: HeaderStyleType, shareUrl: string | null) => {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={queryClient}>
      <MemoryRouter>
        <GalleryLayout
          event={{ event_name: 'ZZTEST Wedding' }}
          headerStyle={headerStyle}
          showHeaderDownload
          onHeaderDownload={vi.fn()}
          shareUrl={shareUrl}
        >
          <div>photos</div>
        </GalleryLayout>
      </MemoryRouter>
    </QueryClientProvider>,
  );
};

describe('GalleryLayout Share button', () => {
  it.each<HeaderStyleType>(['standard', 'banner', 'minimal', 'hero', 'none'])(
    'renders in the %s header when the gallery has a share link',
    (headerStyle) => {
      renderLayout(headerStyle, GALLERY_URL);
      expect(screen.getAllByRole('button', { name: 'Share' }).length).toBeGreaterThan(0);
    },
  );

  it('is absent when sharing is off for the gallery', () => {
    renderLayout('standard', null);
    expect(screen.queryByRole('button', { name: 'Share' })).toBeNull();
  });

  it('turns a path into a link on this site', () => {
    setTouch(false);
    renderLayout('standard', '/gallery/zztest-wedding/abc123');
    fireEvent.click(screen.getByRole('button', { name: 'Share' }));
    expect(screen.getByText(`${window.location.origin}/gallery/zztest-wedding/abc123`)).toBeTruthy();
  });
});

describe('ShareButton', () => {
  it('builds app links that all carry the gallery link', () => {
    const targets = buildShareTargets(GALLERY_URL, 'ZZTEST Wedding');
    expect(targets.map((target) => target.id)).toEqual(['email', 'whatsapp', 'facebook', 'x', 'threads']);
    for (const target of targets) expect(target.href).toContain(encodeURIComponent(GALLERY_URL));
  });

  it('on a computer opens the panel, and Copy link copies the gallery link', async () => {
    setTouch(false);
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
    Object.defineProperty(window, 'isSecureContext', { configurable: true, value: true });
    render(<ShareButton url={GALLERY_URL} title="ZZTEST Wedding" />);
    const trigger = screen.getByRole('button', { name: 'Share' });
    fireEvent.click(trigger);
    expect(trigger.getAttribute('aria-expanded')).toBe('true');
    expect(screen.queryByRole('menu')).toBeNull();
    expect(document.getElementById(trigger.getAttribute('aria-controls') as string)).toBeTruthy();
    expect(screen.getByRole('link', { name: /WhatsApp/ }).getAttribute('href')).toContain('wa.me');
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /Copy link/ }));
    });
    expect(writeText).toHaveBeenCalledWith(GALLERY_URL);
    expect(screen.getByText('Link copied')).toBeTruthy();
  });

  it('closes the panel on Escape and puts focus back on the button', () => {
    setTouch(false);
    render(<ShareButton url={GALLERY_URL} title="ZZTEST Wedding" />);
    const trigger = screen.getByRole('button', { name: 'Share' });
    fireEvent.click(trigger);
    screen.getByRole('link', { name: /Email/ }).focus();
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByRole('link', { name: /Email/ })).toBeNull();
    expect(trigger.getAttribute('aria-expanded')).toBe('false');
    expect(document.activeElement).toBe(trigger);
  });

  it('on a touch device uses the share sheet and shows no panel', async () => {
    setTouch(true);
    const share = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'share', { configurable: true, value: share });
    render(<ShareButton url={GALLERY_URL} title="ZZTEST Wedding" />);
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Share' }));
    });
    expect(share).toHaveBeenCalledWith({ title: 'ZZTEST Wedding', url: GALLERY_URL });
    expect(screen.queryByRole('button', { name: /Copy link/ })).toBeNull();
  });

  it('falls back to the panel when the share sheet fails', async () => {
    setTouch(true);
    const share = vi.fn().mockRejectedValue(Object.assign(new Error('blocked'), { name: 'NotAllowedError' }));
    Object.defineProperty(navigator, 'share', { configurable: true, value: share });
    render(<ShareButton url={GALLERY_URL} title="ZZTEST Wedding" />);
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Share' }));
    });
    expect(screen.getByRole('button', { name: /Copy link/ })).toBeTruthy();
  });
});
