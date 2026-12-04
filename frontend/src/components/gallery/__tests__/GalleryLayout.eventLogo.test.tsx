/**
 * A gallery's own logo (Event › Custom Event Logo) "overrides the global
 * branding logo for this gallery only". The standard and banner headers of
 * GalleryLayout (header bar, and the banner's coloured block) showed the
 * branding logo regardless, so a guest never saw the gallery's logo there
 * (issue 2707). The hero header style draws its logo in HeroHeader, which
 * already took the gallery's logo.
 */
import { render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { MemoryRouter } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { HeaderStyleType } from '../../../types/theme.types';

import { GalleryLayout } from '../GalleryLayout';

vi.mock('react-i18next', async () => {
  const actual = await vi.importActual<typeof import('react-i18next')>('react-i18next');
  return {
    ...actual,
    useTranslation: () => ({
      t: (key: string, second?: any) => (typeof second === 'string' ? second : key),
      i18n: { language: 'en' },
    }),
  };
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

const BRAND = '/uploads/logos/brand-logo.png';
const EVENT = '/uploads/logos/events/event-7-logo-1.png';

const logoSources = (headerStyle: HeaderStyleType, eventLogoUrl?: string | null) => {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const { unmount } = render(
    <QueryClientProvider client={queryClient}>
      <MemoryRouter>
        <GalleryLayout
          event={{ event_name: 'ZZTEST Wedding' }}
          headerStyle={headerStyle}
          brandingSettings={{ company_name: 'Studio', logo_url: BRAND }}
          eventLogoUrl={eventLogoUrl}
          heroLogoVisible
        >
          <div>photos</div>
        </GalleryLayout>
      </MemoryRouter>
    </QueryClientProvider>
  );
  const sources = screen.queryAllByRole('img', { name: 'Studio' }).map((img) => img.getAttribute('src') || '');
  unmount();
  return sources;
};

describe('GalleryLayout gallery logo', () => {
  it.each<HeaderStyleType>(['standard', 'banner'])(
    'shows the gallery logo instead of the branding logo (headerStyle "%s")',
    (headerStyle) => {
      const sources = logoSources(headerStyle, EVENT);
      expect(sources.length).toBeGreaterThan(0);
      for (const src of sources) {
        expect(src).toContain(EVENT);
      }
    }
  );

  it('keeps the branding logo when the gallery has none', () => {
    const sources = logoSources('standard', null);
    expect(sources.length).toBeGreaterThan(0);
    for (const src of sources) expect(src).toContain(BRAND);
  });
});
