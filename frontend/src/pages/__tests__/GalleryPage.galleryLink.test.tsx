/**
 * Issue 2707, gallery page side.
 *
 * - A gallery converted from a quote or a contract before 1fbba12bd carries
 *   a 64-hex share token, so its link is /gallery/<64 hex>. The page once
 *   took only 32 hex for a token, looked the 64-hex value up as a slug and
 *   showed "Gallery not found". It must resolve it like any other short link.
 * - The gallery's own logo overrides the branding logo for this gallery, so
 *   the password page shows it too.
 */
import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';

const LEGACY_TOKEN = 'ab12'.repeat(16);
const SLUG = 'quote-q-2026-0001-a1b2c3';
const auth = { isAuthenticated: true };
const info: { expires_at: string | number } = { expires_at: '2027-12-24' };

vi.mock('../../hooks/useShowAgbLink', () => ({ useShowAgbLink: () => false }));
vi.mock('../../contexts', () => ({
  useGalleryAuth: () => ({ isAuthenticated: auth.isAuthenticated, isLoading: false, event: { id: 5, event_name: 'Quote gallery' }, login: vi.fn() }),
  useTheme: () => ({ setTheme: vi.fn() }),
}));

const infoCalls: Array<string | undefined> = [];
vi.mock('../../hooks/useGallery', () => ({
  useGalleryInfo: (slug?: string) => {
    infoCalls.push(slug);
    if (slug !== SLUG) {
      return { data: undefined, isLoading: false, error: slug ? { response: { status: 404 } } : null };
    }
    return {
      data: {
        event_name: 'Quote gallery', event_type: 'wedding', event_date: '2026-12-24',
        expires_at: info.expires_at, requires_password: true, allow_downloads: true,
        hero_logo_url: '/uploads/logos/events/event-5-logo-1.png',
      },
      isLoading: false,
      error: null,
    };
  },
}));

vi.mock('../../hooks/usePublicSettings', () => ({
  usePublicSettings: () => ({ data: { branding_logo_url: '/uploads/logos/brand.png', branding_company_name: 'Studio' }, isLoading: false }),
}));

vi.mock('../../hooks/useLocalizedDate', () => ({
  useLocalizedDate: () => ({ format: () => '24 December 2026' }),
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (_key: string, fallback?: string) => fallback ?? _key, i18n: { language: 'en' } }),
}));

vi.mock('../../components/gallery', () => ({
  GalleryView: () => <div data-testid="gallery-view" />,
}));

vi.mock('../../components/gallery/GallerySkeleton', () => ({
  GallerySkeleton: () => <div data-testid="gallery-skeleton" />,
}));

vi.mock('../../components/common', () => ({
  Card: ({ children }: { children?: React.ReactNode }) => <div>{children}</div>,
  CardContent: ({ children }: { children?: React.ReactNode }) => <div>{children}</div>,
  Input: () => <input />,
  Button: ({ children }: { children?: React.ReactNode }) => <button>{children}</button>,
  ReCaptcha: () => null,
  CMSContentBlock: ({ slug }: { slug: string }) => <div data-testid={`cms-${slug}`} />,
  PoweredBy: () => null,
}));

vi.mock('../../services/analytics.service', () => ({ analyticsService: { trackGalleryEvent: vi.fn() } }));
vi.mock('../../services', () => ({
  galleryService: { resolveIdentifier: vi.fn(async () => ({ slug: SLUG, token: LEGACY_TOKEN })) },
}));

import { GalleryPage } from '../GalleryPage';

const renderAt = (path: string) => render(
  <MemoryRouter initialEntries={[path]}>
    <Routes><Route path="/gallery/:slug/:token?" element={<GalleryPage />} /></Routes>
  </MemoryRouter>,
);

afterEach(() => {
  cleanup();
  infoCalls.length = 0;
  auth.isAuthenticated = true;
  info.expires_at = '2027-12-24';
});

describe('GalleryPage — gallery link of a gallery converted from a quote', () => {
  it('resolves a 64-hex share token and opens the gallery', async () => {
    const { galleryService } = await import('../../services');
    renderAt(`/gallery/${LEGACY_TOKEN}`);
    await waitFor(() => expect(screen.getByTestId('gallery-view')).toBeTruthy());
    expect(galleryService.resolveIdentifier).toHaveBeenCalledWith(LEGACY_TOKEN);
    expect(infoCalls).not.toContain(LEGACY_TOKEN);
    expect(screen.queryByTestId('cms-gallery-not-found')).toBeNull();
  });

  it("shows the gallery's own logo on the password page", async () => {
    auth.isAuthenticated = false;
    renderAt(`/gallery/${SLUG}`);
    const logo = await screen.findByRole('img', { name: 'Studio' });
    expect(logo.getAttribute('src')).toContain('/uploads/logos/events/event-5-logo-1.png');
  });

  it('opens when the API sends expires_at as epoch ms (SQLite, older conversions)', async () => {
    auth.isAuthenticated = false;
    info.expires_at = Date.UTC(2027, 11, 24);
    renderAt(`/gallery/${SLUG}`);
    expect(await screen.findByRole('img', { name: 'Studio' })).toBeTruthy();
    expect(screen.getByText('Quote gallery')).toBeTruthy();
  });
});
