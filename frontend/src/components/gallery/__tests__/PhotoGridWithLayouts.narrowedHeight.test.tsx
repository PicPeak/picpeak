/**
 * A filter change keeps the guest's place (issue 2785). The empty message
 * used to render without the hero and the welcome box, so a filter that found
 * nothing took the hero's height off the page; and a filter that left a row
 * made the page shorter than where the guest had scrolled. Both pulled the
 * view up to the hero.
 */
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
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

  // Codex review round 2.
  it('shows no hero above a gallery that has nothing left at all', () => {
    renderGrid({ emptyIsFiltered: false });
    expect(screen.queryByTestId('hero')).toBeNull();
  });

  // Codex review: clearing a filter must not shrink a short grid at once.
  it('keeps the height after the filter is cleared, while mounted', () => {
    const view = (narrowed: boolean) => (
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <MemoryRouter>
          <PhotoGridWithLayouts slug="demo" headerStyle="hero" welcomeMessage="Hello" afterHero={<div data-testid="bar" />} photos={[photo] as never} narrowed={narrowed} />
        </MemoryRouter>
      </QueryClientProvider>
    );
    const { rerender } = render(view(true));
    rerender(view(false));
    expect((screen.getByTestId('bar').nextElementSibling as HTMLElement).style.minHeight).toBe('100svh');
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

  // Codex review: deep in the grid, a narrowing filter used to leave the
  // results above the place the browser clamps to.
  describe('narrowing deep in the grid', () => {
    const rect = (top: number, height: number) => ({ top, bottom: top + height, height, left: 0, right: 0, width: 300, x: 0, y: top, toJSON: () => ({}) }) as DOMRect;
    let scrollTo: ReturnType<typeof vi.spyOn>;
    beforeEach(() => {
      scrollTo = vi.spyOn(window, 'scrollTo').mockImplementation(() => {});
      Object.defineProperty(window, 'scrollY', { configurable: true, value: 5000 });
    });
    afterEach(() => vi.restoreAllMocks());

    const other = { ...photo, id: 2 };
    const narrowTo = (props: Record<string, unknown>) => {
      const view = (p: Record<string, unknown>) => (
        <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
          <MemoryRouter>
            <PhotoGridWithLayouts slug="demo" headerStyle="hero" welcomeMessage="Hello" afterHero={<div data-testid="bar" />} photos={[]} {...p as never} />
          </MemoryRouter>
        </QueryClientProvider>
      );
      // Mounted with the whole set, then narrowed: a filter change.
      const result = render(view({ photos: [photo, other], narrowed: false }));
      result.rerender(view(props));
      return result;
    };

    it('brings the results back under the top when none of them is in view', () => {
      vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
        // The wrapper starts 600 px above the viewport, its content ends 400 px above it.
        return this.style.minHeight === '100svh' ? rect(-600, 844) : rect(-600, 200);
      });
      narrowTo({ photos: [photo], narrowed: true });
      expect(scrollTo).toHaveBeenCalledWith({ top: 4400 });
    });

    it('leaves the view alone on a mount that starts narrowed (a folder switch)', () => {
      vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
        return this.style.minHeight === '100svh' ? rect(-600, 844) : rect(-600, 200);
      });
      renderGrid({ photos: [photo], narrowed: true });
      expect(scrollTo).not.toHaveBeenCalled();
    });

    it('leaves the view alone while the results are still in view', () => {
      vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
        return this.style.minHeight === '100svh' ? rect(-100, 844) : rect(-100, 400);
      });
      narrowTo({ photos: [photo], narrowed: true });
      expect(scrollTo).not.toHaveBeenCalled();
    });

    it('does not move the view for a new array with the same results', () => {
      vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
        return this.style.minHeight === '100svh' ? rect(-600, 844) : rect(-600, 200);
      });
      const { rerender } = narrowTo({ photos: [photo], narrowed: true });
      expect(scrollTo).toHaveBeenCalledTimes(1);
      rerender(
        <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
          <MemoryRouter>
            <PhotoGridWithLayouts slug="demo" headerStyle="hero" welcomeMessage="Hello" afterHero={<div data-testid="bar" />} photos={[{ ...photo }] as never} narrowed />
          </MemoryRouter>
        </QueryClientProvider>,
      );
      expect(scrollTo).toHaveBeenCalledTimes(1);
    });

    it('puts the results under a toolbar stuck below the header', () => {
      const toolbar = document.createElement('div');
      toolbar.className = 'gallery-toolbar';
      toolbar.style.position = 'sticky';
      toolbar.style.top = '56px';
      document.body.appendChild(toolbar);
      try {
        vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
          if (this === toolbar) return rect(56, 60);
          return this.style.minHeight === '100svh' ? rect(-600, 844) : rect(-600, 200);
        });
        narrowTo({ photos: [photo], narrowed: true });
        // 5000 - 600 - (56 + 60)
        expect(scrollTo).toHaveBeenCalledWith({ top: 4284 });
      } finally {
        toolbar.remove();
      }
    });
  });
});
