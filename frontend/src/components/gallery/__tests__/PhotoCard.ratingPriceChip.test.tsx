/**
 * The tile's rating row and the photo-sales price chip (codex review of issue
 * 2776): the chip sits in the bottom-left corner, so on a tile shorter than
 * 184 px it would cover the stars and take their clicks. The row is withheld
 * there while the chip is shown, and kept on the same tile without one.
 */
import React from 'react';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, fireEvent, waitFor, act } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

import { PhotoCard } from '../PhotoCard';
import { __inputModeTesting } from '../../../hooks/useInputMode';
import type { Photo } from '../../../types';

vi.mock('../../common', () => ({
  AuthenticatedImage: ({ src, alt }: { src: string; alt?: string }) => (
    <img data-testid="tile" src={src} alt={alt} />
  ),
  // The identity modal's form controls, plain enough to type into.
  Button: ({ children, ...rest }: React.ButtonHTMLAttributes<HTMLButtonElement>) => <button {...rest}>{children}</button>,
  Input: ({ label: _label, error: _error, ...rest }: React.InputHTMLAttributes<HTMLInputElement> & { label?: string; error?: string }) => <input {...rest} />,
}));

// Switchable per test: null = simple/shared mode, 'guest' = guest identity mode.
let guestIdentityContext: null | {
  identityMode: 'guest';
  /** The identity the provider holds before the call; null = not registered yet. */
  identity: { id: number } | null;
  ensureIdentity: () => Promise<{ id: number }>;
} = null;
vi.mock('../../../contexts/GuestIdentityContext', () => ({
  useGuestIdentityOptional: () => guestIdentityContext,
}));

vi.mock('../../../services/feedback.service', () => ({
  feedbackService: { submitFeedback: vi.fn(), getPhotoFeedback: vi.fn() },
}));

const sales = vi.hoisted(() => ({ checkoutReady: true }));
vi.mock('../../../features/photo-sales/PhotoSalesContext', () => ({
  usePhotoSales: () => ({
    checkoutReady: sales.checkoutReady, price: 5, currency: 'EUR', cartItemIds: new Set<number>(),
    addToCart: vi.fn(), removeFromCart: vi.fn(),
  }),
}));

vi.mock('react-toastify', () => ({ toast: { error: vi.fn(), success: vi.fn() } }));

// Default strings with {{count}} filled in, so the aria-labels read as shipped.
vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (_key: string, fallback: string, opts?: { count?: number }) =>
      fallback.replace('{{count}}', String(opts?.count ?? '')),
  }),
}));

const SLUG = 'x';
const PHOTO = {
  id: 7,
  filename: 'IMG_0001.jpg',
  url: '/api/gallery/x/photo/7',
  thumbnail_url: '/api/gallery/x/thumbnail/7',
  type: 'individual',
  size: 1,
  uploaded_at: '2026-01-01T00:00:00Z',
  my_rating: null,
} as Photo;

/** A mouse, so a tile click opens straight away instead of revealing the overlay. */
function stubPointerDevice() {
  Object.defineProperty(window, 'matchMedia', {
    configurable: true,
    writable: true,
    value: (query: string) => ({
      matches: false,
      media: query,
      addEventListener: () => {},
      removeEventListener: () => {},
      addListener: () => {},
      removeListener: () => {},
      onchange: null,
      dispatchEvent: () => false,
    }),
  });
  Object.defineProperty(navigator, 'maxTouchPoints', { configurable: true, value: 0 });
  delete (window as any).ontouchstart;
  __inputModeTesting.reset();
}

function renderCard(photo: Photo) {
  return render(
    <QueryClientProvider client={new QueryClient()}>
      <PhotoCard
        photo={photo}
        isSelected={false}
        isSelectionMode={false}
        onClick={() => {}}
        onDownload={() => {}}
        onToggleSelect={() => {}}
        className="group tile"
        overlayBaseClassName="absolute inset-0 flex items-center justify-center gap-2"
        imageProps={{ src: photo.thumbnail_url!, alt: photo.filename }}
        feedbackEnabled
        feedbackOptions={{ allowLikes: true, allowRatings: true }}
        slug={SLUG}
      />
    </QueryClientProvider>,
  );
}

const stars = () => screen.queryAllByRole('button', { name: /^Rate \d stars?$|^Remove rating$/ });

describe('PhotoCard rating row beside the price chip', () => {
  let observers: Array<(entries: Array<{ contentRect: { height: number } }>) => void>;
  beforeEach(() => {
    stubPointerDevice();
    sales.checkoutReady = true;
    observers = [];
    vi.stubGlobal('ResizeObserver', class {
      constructor(cb: (entries: Array<{ contentRect: { height: number } }>) => void) { observers.push(cb); }
      observe() {} unobserve() {} disconnect() {}
    });
  });
  afterEach(() => vi.unstubAllGlobals());

  const resize = (height: number) => act(() => observers.forEach((cb) => cb([{ contentRect: { height } }])));

  it('withholds the stars on a short tile that shows the price chip', async () => {
    renderCard({ ...PHOTO, sale_token: 'tok' } as Photo);
    resize(150);
    await waitFor(() => expect(stars()).toHaveLength(0));
    resize(190);
    await waitFor(() => expect(stars()).toHaveLength(5));
  });

  it('withholds them on a short collage tile, whose chip sits in the same corner', async () => {
    sales.checkoutReady = false;
    renderCard({ ...PHOTO, type: 'collage' } as Photo);
    resize(150);
    await waitFor(() => expect(stars()).toHaveLength(0));
  });

  it('keeps them on the same tile without a chip', async () => {
    renderCard(PHOTO);
    resize(150);
    await waitFor(() => expect(stars()).toHaveLength(5));
  });

  // Codex review: the row's place, its pill and the chip are rem, so the
  // height they need grows with the browser's font size.
  it('needs more height with a larger browser font size', async () => {
    document.documentElement.style.fontSize = '24px';
    try {
      renderCard({ ...PHOTO, sale_token: 'tok' } as Photo);
      resize(200);
      await waitFor(() => expect(stars()).toHaveLength(0));
      resize(290);
      await waitFor(() => expect(stars()).toHaveLength(5));
    } finally {
      document.documentElement.style.fontSize = '';
    }
  });

  // Codex review: a font size change resizes no tile, and still counts.
  it('re-checks when the browser font size changes, without a tile resize', async () => {
    const targets: Array<{ el: Element; cb: (entries: unknown[]) => void }> = [];
    vi.stubGlobal('ResizeObserver', class {
      cb: (entries: unknown[]) => void;
      constructor(cb: (entries: unknown[]) => void) { this.cb = cb; }
      observe(el: Element) { targets.push({ el, cb: this.cb }); }
      unobserve() {} disconnect() {}
    });
    const height = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'offsetHeight');
    Object.defineProperty(HTMLElement.prototype, 'offsetHeight', { configurable: true, get: () => 200 });
    try {
      renderCard({ ...PHOTO, sale_token: 'tok' } as Photo);
      await waitFor(() => expect(stars()).toHaveLength(5));
      document.documentElement.style.fontSize = '24px';
      const sentinel = targets.find((t) => (t.el as HTMLElement).style?.width === '1rem');
      expect(sentinel).toBeDefined();
      act(() => sentinel!.cb([]));
      await waitFor(() => expect(stars()).toHaveLength(0));
    } finally {
      document.documentElement.style.fontSize = '';
      if (height) Object.defineProperty(HTMLElement.prototype, 'offsetHeight', height);
    }
  });
});
