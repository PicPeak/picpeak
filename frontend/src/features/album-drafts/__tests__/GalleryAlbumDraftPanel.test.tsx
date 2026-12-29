import React from 'react';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { GalleryAlbumDraftPanel } from '../GalleryAlbumDraftPanel';
import { albumDraftsApi, type ClientAlbumDraft } from '../model';

vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: vi.fn() },
  useTranslation: () => ({
    t: (_key: string, fallback?: unknown, opts?: Record<string, unknown>) => {
      let text = typeof fallback === 'string' ? fallback : _key;
      if (opts) {
        for (const [k, v] of Object.entries(opts)) {
          text = text.replaceAll(`{{${k}}}`, String(v));
        }
      }
      return text;
    },
  }),
}));

vi.mock('react-toastify', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock('../../../components/common/AuthenticatedImage', () => ({
  AuthenticatedImage: ({ src, fallbackSrc, alt, className, style }: Record<string, unknown>) => (
    <img src={String(src)} data-fallback={String(fallbackSrc || '')} alt={String(alt || '')} className={String(className || '')} style={style as React.CSSProperties} />
  ),
}));
vi.mock('../model', async () => {
  const actual = await vi.importActual<typeof import('../model')>('../model');
  return {
    ...actual,
    albumDraftsApi: {
      ...actual.albumDraftsApi,
      clientList: vi.fn(),
      clientComment: vi.fn(),
      clientApprove: vi.fn(),
    },
  };
});

const draftFixture: ClientAlbumDraft = {
  id: 'draft-1',
  title: 'Wedding Proof',
  revisionId: 'rev-2',
  revisionNumber: 2,
  designSha256: 'a'.repeat(64),
  sourceManifestSha256: 'b'.repeat(64),
  formatSpec: { shape: 'landscape', spreadRatio: 2.67, label: 'Landscape (2.67:1)' },
  coverPhotoId: 101,
  coverCrop: { focusX: 0.5, focusY: 0.5 },
  spreads: [
    {
      id: 'sp-001',
      chapter: null,
      layout: 'adapt_1_full',
      rects: [[0, 0, 1, 1]],
      slots: [{ photoId: 101, focusX: 0.5, focusY: 0.5, available: true }],
    },
  ],
  fresh: true,
  missingPhotoCount: 0,
  changedPhotoCount: 0,
  approvalStatus: 'none',
  latestApproval: null,
  publishedAt: '2026-06-14T11:00:00Z',
  comments: [],
  readOnly: false,
};

describe('GalleryAlbumDraftPanel (#2251)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(albumDraftsApi.clientApprove).mockResolvedValue({
      id: 'app-1',
      draftId: 'draft-1',
      revisionId: 'rev-2',
      designSha256: draftFixture.designSha256,
      sourceManifestSha256: draftFixture.sourceManifestSha256,
      approvalSha256: 'c'.repeat(64),
      actorType: 'client',
      actorName: 'Alice',
      notes: null,
      approvedAt: '2026-06-14T12:00:00Z',
      status: 'fresh',
      staleReason: null,
    });
  });

  it('renders preview URLs with thumbnail fallback and submits exact-version approval', async () => {
    vi.mocked(albumDraftsApi.clientList).mockResolvedValue([{
      ...draftFixture,
      comments: [{
        id: 'c-1', draftId: 'draft-1', revisionId: 'rev-2', spreadId: 'sp-001',
        authorType: 'client', authorName: 'Alice', body: 'Swap left and right please',
        resolvedAt: null, createdAt: '2026-06-14T11:30:00Z',
      }],
    }]);
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={client}>
        <GalleryAlbumDraftPanel slug="wedding-slug" />
      </QueryClientProvider>,
    );

    const img = await screen.findByAltText('Spread 1, photo 1');
    expect(img).toHaveAttribute('src', '/api/gallery/wedding-slug/preview/101');
    expect(img).toHaveAttribute('data-fallback', '/api/gallery/wedding-slug/thumbnail/101');
    expect(screen.getByText('Swap left and right please')).toBeInTheDocument();

    const user = userEvent.setup();
    await user.type(screen.getByPlaceholderText('Your name'), 'Alice');
    await user.click(screen.getByRole('button', { name: 'Approve this exact draft' }));
    await waitFor(() => expect(albumDraftsApi.clientApprove).toHaveBeenCalledWith('wedding-slug', 'draft-1', {
      revisionId: 'rev-2',
      designSha256: draftFixture.designSha256,
      sourceManifestSha256: draftFixture.sourceManifestSha256,
      name: 'Alice',
      notes: undefined,
    }));
  });

  it('shows stale warning banner and disables approval when source photos changed', async () => {
    vi.mocked(albumDraftsApi.clientList).mockResolvedValue([{
      ...draftFixture,
      fresh: false,
      changedPhotoCount: 1,
      approvalStatus: 'stale',
    }]);
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={client}>
        <GalleryAlbumDraftPanel slug="wedding-slug" />
      </QueryClientProvider>,
    );

    expect(await screen.findByText(/changed since the previous approval/i)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Approve this exact draft' })).toBeDisabled();
  });

  it('shows retry notice on non-403 server errors instead of swallowing them', async () => {
    vi.mocked(albumDraftsApi.clientList).mockRejectedValue({ response: { status: 500 } });
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={client}>
        <GalleryAlbumDraftPanel slug="wedding-slug" />
      </QueryClientProvider>,
    );

    expect(await screen.findByText(/temporarily unavailable/i)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Try again' })).toBeInTheDocument();
  });
});
