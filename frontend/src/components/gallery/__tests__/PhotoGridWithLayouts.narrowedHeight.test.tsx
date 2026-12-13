/**
 * A filter change keeps the guest's place (issue 2785). The empty message
 * used to render without the hero and the welcome box, so a filter that found
 * nothing took the hero's height off the page; and a filter that left a row
 * made the page shorter than where the guest had scrolled. Both pulled the
 * view up to the hero.
 */
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MemoryRouter } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

import { PhotoGridWithLayouts } from '../PhotoGridWithLayouts';

vi.mock('react-i18next', async () => {
  const actual = await vi.importActual<typeof import('react-i18next')>('react-i18next');
  return { ...actual, useTranslation: () => ({ t: (key: string, second?: unknown) => (typeof second === 'string' ? second : key), i18n: { language: 'en' } }) };
});
vi.mock('../../../contexts/ThemeContext', async () => {
  const actual = await vi.importActual<typeof import('../../../contexts/ThemeContext')>('../../../contexts/ThemeContext');
  return { ...actual, useTheme: () => ({ theme: { galleryLayout: 'grid' } }) };
});
vi.mock('../../../hooks/useGallery', () => ({
  useDownloadPhoto: () => ({ mutate: vi.fn(), mutateAsync: vi.fn(), isPending: false }),
}));
vi.mock('../HeroHeader', () => ({ HeroHeader: () => <div data-testid="hero" /> }));

vi.stubGlobal('IntersectionObserver', class {
  observe() {}
  unobserve() {}
  disconnect() {}
  takeRecords() { return []; }
});

const photo = { id: 1, filename: 'a.jpg', url: '/a.jpg', thumbnail_url: '/a.jpg', type: 'individual', size: 1, uploaded_at: '2026-08-01T00:00:00Z' };

const renderGrid = (props: Record<string, unknown>) => render(
  <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
    <MemoryRouter>
      <PhotoGridWithLayouts slug="demo" headerStyle="hero" welcomeMessage="Hello" afterHero={<div data-testid="bar" />} photos={[]} {...props as never} />
    </MemoryRouter>
  </QueryClientProvider>,
);

afterEach(cleanup);

describe('PhotoGridWithLayouts keeps its height when narrowed (issue 2785)', () => {
  it('keeps the hero and the welcome box above a filter that found nothing', () => {
    renderGrid({ emptyIsFiltered: true, narrowed: true });
    expect(screen.getByTestId('hero')).toBeInTheDocument();
    expect(screen.getByText('Hello')).toBeInTheDocument();
    const empty = screen.getByTestId('bar').nextElementSibling as HTMLElement;
    expect(empty.style.minHeight).toBe('100svh');
  });

  it('gives a narrowed grid a screen of height, and an unfiltered one none', () => {
    const { container, unmount } = renderGrid({ photos: [photo], narrowed: true });
    const wrapper = (screen.getByTestId('bar').nextElementSibling as HTMLElement);
    expect(wrapper.style.minHeight).toBe('100svh');
    unmount();
    renderGrid({ photos: [photo], narrowed: false });
    expect((screen.getByTestId('bar').nextElementSibling as HTMLElement).style.minHeight).toBe('');
    expect(container).toBeTruthy();
  });
});
