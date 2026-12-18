/**
 * Studio website link in the gallery chrome: with branding website_url set,
 * the studio logo and name link to it (new tab) in the standard and banner
 * headers, the hero style's top bar, and the footer copyright line. Without a
 * website nothing becomes a link.
 */
import { render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { MemoryRouter } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { HeaderStyleType } from '../../../types/theme.types';

import { GalleryLayout } from '../GalleryLayout';

const { t } = vi.hoisted(() => ({
  t: (key: string, second?: unknown) => (typeof second === 'string' ? second : key),
}));

vi.mock('react-i18next', async () => {
  const actual = await vi.importActual<typeof import('react-i18next')>('react-i18next');
  return { ...actual, useTranslation: () => ({ t, i18n: { language: 'en' } }) };
});

vi.mock('../../../contexts/ThemeContext', async () => {
  const actual = await vi.importActual<typeof import('../../../contexts/ThemeContext')>(
    '../../../contexts/ThemeContext'
  );
  return { ...actual, useTheme: () => ({ theme: {} }) };
});

vi.mock('../../../services/cms.service', () => ({
  cmsService: { getPublicPage: vi.fn().mockRejectedValue(new Error('no cms')) },
}));

const WEBSITE = 'https://studio.example/';

const renderLayout = (
  headerStyle: HeaderStyleType,
  website_url?: string,
  { logo_url = '/uploads/logos/logo.png', company_name = 'Studio Nord', eventLogoUrl }:
    { logo_url?: string; company_name?: string; eventLogoUrl?: string } = {},
) => {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={queryClient}>
      <MemoryRouter>
        <GalleryLayout
          event={{ event_name: 'ZZTEST Wedding' }}
          headerStyle={headerStyle}
          eventLogoUrl={eventLogoUrl}
          brandingSettings={{
            company_name,
            logo_url,
            website_url,
          }}
        >
          <div>photos</div>
        </GalleryLayout>
      </MemoryRouter>
    </QueryClientProvider>
  );
};

const websiteLinks = () => screen.queryAllByRole('link').filter((a) => a.getAttribute('href') === WEBSITE);

describe('GalleryLayout studio website link', () => {
  it.each<HeaderStyleType>(['standard', 'banner', 'hero'])(
    'links the header logo and the footer name with headerStyle "%s"',
    (headerStyle) => {
      const { container, unmount } = renderLayout(headerStyle, 'https://studio.example');
      const links = websiteLinks();
      // Header (or banner / hero top bar) plus the footer copyright name.
      expect(links.length).toBeGreaterThanOrEqual(2);
      for (const a of links) {
        expect(a).toHaveAttribute('target', '_blank');
        expect(a).toHaveAttribute('rel', 'noopener noreferrer');
      }
      expect(links.some((a) => a.querySelector('img[alt="Studio Nord"]'))).toBe(true);
      expect(container.querySelector('footer a.gallery-brand-link')).toHaveTextContent('Studio Nord');
      unmount();
    }
  );

  it.each<HeaderStyleType>(['standard', 'banner', 'hero'])(
    'links nothing without a website (headerStyle "%s")',
    (headerStyle) => {
      const { container, unmount } = renderLayout(headerStyle);
      expect(container.querySelector('a.gallery-brand-link')).toBeNull();
      expect(container.querySelector('footer')).toHaveTextContent('Studio Nord. All rights reserved.');
      unmount();
    }
  );

  it('underlines the footer link so it reads as a link without hovering', () => {
    const { container } = renderLayout('standard', 'https://studio.example');
    expect(container.querySelector('footer a.gallery-brand-link')).toHaveClass('underline');
  });

  it.each<HeaderStyleType>(['standard', 'banner'])(
    'links only the studio name over the default PicPeak logo (headerStyle "%s")',
    (headerStyle) => {
      const { container, unmount } = renderLayout(headerStyle, 'https://studio.example', { logo_url: '' });
      expect(container.querySelector('img[src="/picpeak-logo-transparent.png"]')?.closest('a')).toBeNull();
      expect(websiteLinks().some((a) => a.textContent?.includes('Studio Nord') && !a.querySelector('img'))).toBe(true);
      unmount();
    }
  );

  it.each<HeaderStyleType>(['standard', 'banner'])(
    "does not link a gallery's own logo to the studio site (headerStyle \"%s\")",
    (headerStyle) => {
      const { unmount } = renderLayout(headerStyle, 'https://studio.example', { eventLogoUrl: '/uploads/events/monogram.png' });
      expect(websiteLinks().some((a) => a.querySelector('img'))).toBe(false);
      unmount();
    }
  );

  it('names the hero top-bar link when the studio has a logo but no name', () => {
    renderLayout('hero', 'https://studio.example', { company_name: '' });
    expect(screen.getByRole('link', { name: 'Studio website' })).toHaveAttribute('href', WEBSITE);
  });

  it('reads the studio name once in the standard header link', () => {
    renderLayout('standard', 'https://studio.example');
    const headerLink = websiteLinks().find((a) => a.querySelector('img[alt="Studio Nord"]'));
    expect(headerLink?.querySelector('span')).toHaveAttribute('aria-hidden', 'true');
  });
});
