import React from 'react';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createMemoryRouter, MemoryRouter, Outlet, Route, RouterProvider, Routes } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ConfirmDialogProvider } from '../../../components/common/ConfirmDialog';
import { UnsavedChangesProvider } from '../../../contexts/UnsavedChangesContext';
import { AlbumDraftEditorPage } from '../AlbumDraftEditorPage';
import { albumDraftsApi, type AlbumDraftDetailResponse } from '../model';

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
vi.mock('../../../hooks/usePermission', () => ({ usePermission: () => true }));
vi.mock('../../../components/admin/AdminAuthenticatedImage', () => ({
  AdminAuthenticatedImage: (props: Record<string, unknown>) => <img {...props} />,
}));
vi.mock('../model', async () => {
  const actual = await vi.importActual<typeof import('../model')>('../model');
  return {
    ...actual,
    albumDraftsApi: {
      ...actual.albumDraftsApi,
      get: vi.fn(),
      saveRevision: vi.fn(),
      publish: vi.fn(),
      activateRevision: vi.fn(),
      generate: vi.fn(),
      reflow: vi.fn(),
      unpublish: vi.fn(),
      resolveComment: vi.fn(),
    },
  };
});

const fixture: AlbumDraftDetailResponse = {
  draft: {
    id: 'draft-1',
    eventId: 7,
    title: 'Alice & Bob Album',
    linkedOfferId: null,
    currentRevisionId: 'rev-2',
    publishedRevisionId: null,
    publishedAt: null,
    mustUsePhotoIds: [],
    excludedPhotoIds: [],
    approvalStatus: 'none',
    createdAt: '2026-06-14T10:00:00Z',
    updatedAt: '2026-06-14T10:05:00Z',
  },
  currentRevision: {
    id: 'rev-2',
    draftId: 'draft-1',
    revisionNumber: 2,
    parentRevisionId: 'rev-1',
    sourceKind: 'generated',
    strategy: 'timestamp_v1',
    formatSpec: { shape: 'landscape', spreadRatio: 2.67, label: 'Landscape (2.67:1)' },
    spreads: [
      {
        id: 'sp-001',
        chapter: null,
        layout: 'adapt_2_pair_full',
        rects: [[0.015, 0.025, 0.47, 0.95], [0.515, 0.025, 0.47, 0.95]],
        slots: [
          { photoId: 101, focusX: 0.5, focusY: 0.5 },
          { photoId: 102, focusX: 0.5, focusY: 0.5 },
        ],
      },
    ],
    coverPhotoId: 101,
    coverCrop: { focusX: 0.5, focusY: 0.5 },
    sourceManifestSha256: 'a'.repeat(64),
    designSha256: 'b'.repeat(64),
    generatorReport: {
      strategy: 'timestamp_v1',
      inputCount: 60,
      eligibleCount: 60,
      selectedCount: 50,
      requestedCount: 50,
      mustUseCount: 0,
      excludedCount: 0,
      missingCaptureTimes: 3,
      mixedOffsets: false,
      identicalCaptureTimes: false,
      sampling: 'photo_order',
      fallbackReason: 'missing_capture_times',
    },
    isFrozen: false,
    createdAt: '2026-06-14T10:05:00Z',
  },
  preflight: { fresh: true, missingPhotoIds: [], changedPhotoIds: [], warningCount: 0, warnings: [] },
  publishedFreshness: null,
  revisions: [
    {
      id: 'rev-2', revisionNumber: 2, parentRevisionId: 'rev-1', sourceKind: 'generated',
      strategy: 'timestamp_v1', spreadCount: 1, photoCount: 2, isFrozen: false, isCurrent: true,
      isPublished: false, hasApproval: false, designSha256: 'b'.repeat(64), createdAt: '2026-06-14T10:05:00Z',
    },
    {
      id: 'rev-1', revisionNumber: 1, parentRevisionId: null, sourceKind: 'manual_edit',
      strategy: 'timestamp_v1', spreadCount: 1, photoCount: 2, isFrozen: false, isCurrent: false,
      isPublished: false, hasApproval: false, designSha256: 'c'.repeat(64), createdAt: '2026-06-14T10:00:00Z',
    },
  ],
  latestJob: null,
  jobs: [],
  approvals: [],
  comments: [],
  eligiblePhotoCount: 60,
  availablePhotos: [],
  linkedOffers: [],
};

describe('AlbumDraftEditorPage (#2251)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(albumDraftsApi.get).mockResolvedValue(fixture);
    vi.mocked(albumDraftsApi.saveRevision).mockResolvedValue({
      revision: { ...fixture.currentRevision!, id: 'rev-3', revisionNumber: 3 },
      idempotentReplay: false,
    });
    vi.mocked(albumDraftsApi.publish).mockResolvedValue(fixture);
    vi.mocked(albumDraftsApi.activateRevision).mockResolvedValue(fixture);
  });

  it('shows fallback reason banner, supports slot swap & save, history switch, and explicit publish', async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={client}>
        <MemoryRouter initialEntries={['/admin/events/7/album-drafts/draft-1']}>
          <Routes>
            <Route path="/admin/events/:id/album-drafts/:draftId" element={<AlbumDraftEditorPage />} />
          </Routes>
        </MemoryRouter>
      </QueryClientProvider>,
    );

    expect(await screen.findByText('Alice & Bob Album')).toBeInTheDocument();
    expect(screen.getByText(/Gallery order fallback \(missing_capture_times\)/i)).toBeInTheDocument();
    expect(screen.getByAltText('Photo 101')).toHaveAttribute('src', '/admin/photos/7/preview/101');

    const user = userEvent.setup();
    // Explicit publish works before dirty edits.
    await user.click(screen.getByRole('button', { name: 'Publish for client' }));
    await waitFor(() => expect(albumDraftsApi.publish).toHaveBeenCalledWith(7, 'draft-1', 'rev-2'));

    // Swap first two photos marks dirty and saves as a new revision.
    await user.click(screen.getByRole('button', { name: 'Swap first two photos' }));
    await user.click(screen.getByRole('button', { name: 'Save revision' }));
    await waitFor(() => expect(albumDraftsApi.saveRevision).toHaveBeenCalled());
    const savedPayload = vi.mocked(albumDraftsApi.saveRevision).mock.calls[0][2];
    expect(savedPayload.spreads[0].slots.map((s) => s.photoId)).toEqual([102, 101]);

    // History drawer allows switching back to revision #1.
    await user.click(screen.getByRole('button', { name: /History \(2\)/i }));
    await user.click(screen.getByRole('button', { name: 'Switch to this revision' }));
    await waitFor(() => expect(albumDraftsApi.activateRevision).toHaveBeenCalledWith(7, 'draft-1', 'rev-1'));
  });

  describe('save bar', () => {
    const openEditor = async () => {
      const router = createMemoryRouter([{
        element: <UnsavedChangesProvider><Outlet /></UnsavedChangesProvider>,
        children: [
          { path: '/admin/events/:id/album-drafts/:draftId', element: <AlbumDraftEditorPage /> },
          { path: '*', element: <p>elsewhere</p> },
        ],
      }], { initialEntries: ['/admin/events/7/album-drafts/draft-1'] });
      const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      render(<QueryClientProvider client={client}><ConfirmDialogProvider><RouterProvider router={router} /></ConfirmDialogProvider></QueryClientProvider>);
      await screen.findByText('Alice & Bob Album');
      return userEvent.setup();
    };
    const photoOrder = () => screen.getAllByAltText(/^Photo /).map((el) => el.getAttribute('alt'));

    it('puts the saved spreads back on Discard', async () => {
      const user = await openEditor();
      expect(screen.getByRole('button', { name: 'Save revision' })).toBeDisabled();
      const before = photoOrder();
      await user.click(screen.getByRole('button', { name: 'Swap first two photos' }));
      expect(photoOrder()).not.toEqual(before);
      await user.click(screen.getByRole('button', { name: 'Discard' }));
      await waitFor(() => expect(photoOrder()).toEqual(before));
      expect(screen.getByRole('button', { name: 'Save revision' })).toBeDisabled();
    });

    it('asks before leaving with edits', async () => {
      const user = await openEditor();
      await user.click(screen.getByRole('button', { name: 'Swap first two photos' }));
      await user.click(screen.getByRole('link', { name: 'Back to gallery' }));
      await user.click(await screen.findByRole('button', { name: 'Discard and leave' }));
      expect(await screen.findByText('elsewhere')).toBeInTheDocument();
    });

    it('asks before another revision replaces the edits', async () => {
      const user = await openEditor();
      await user.click(screen.getByRole('button', { name: 'Swap first two photos' }));
      const edited = photoOrder();
      await user.click(screen.getByRole('button', { name: /^History/ }));
      await user.click(screen.getByRole('button', { name: 'Switch to this revision' }));
      await user.click(await screen.findByRole('button', { name: 'Cancel' }));
      expect(albumDraftsApi.activateRevision).not.toHaveBeenCalled();
      expect(photoOrder()).toEqual(edited);
    });

    it('is clean as soon as the save is through, before the refetch is', async () => {
      const user = await openEditor();
      await user.click(screen.getByRole('button', { name: 'Swap first two photos' }));
      const edited = photoOrder();
      vi.mocked(albumDraftsApi.saveRevision).mockImplementation(async (_e, _d, sent) => ({
        revision: { ...fixture.currentRevision!, id: 'rev-3', revisionNumber: 3, spreads: sent.spreads },
        idempotentReplay: false,
      }));
      vi.mocked(albumDraftsApi.get).mockReturnValue(new Promise(() => {}));
      await user.click(screen.getByRole('button', { name: 'Save revision' }));
      expect(await screen.findByText('Rev #3')).toBeInTheDocument();
      expect(photoOrder()).toEqual(edited);
      await user.click(screen.getByRole('link', { name: 'Back to gallery' }));
      expect(await screen.findByText('elsewhere')).toBeInTheDocument();
    });

    it('keeps an edit made while the save runs', async () => {
      let done!: (v: unknown) => void;
      vi.mocked(albumDraftsApi.saveRevision).mockReturnValue(new Promise((r) => { done = r; }) as never);
      const user = await openEditor();
      const before = photoOrder();
      await user.click(screen.getByRole('button', { name: 'Swap first two photos' }));
      await user.click(screen.getByRole('button', { name: 'Save revision' }));
      await user.click(screen.getByRole('button', { name: 'Swap first two photos' }));
      done({ revision: { ...fixture.currentRevision!, id: 'rev-3', revisionNumber: 3 }, idempotentReplay: false });
      vi.mocked(albumDraftsApi.get).mockResolvedValue({
        ...fixture,
        currentRevision: { ...fixture.currentRevision!, id: 'rev-3', revisionNumber: 3, spreads: [{ ...fixture.currentRevision!.spreads[0], slots: [...fixture.currentRevision!.spreads[0].slots].reverse() }] },
      });
      await screen.findByText('Rev #3');
      await waitFor(() => expect(screen.getByRole('button', { name: 'Save revision' })).toBeEnabled());
      expect(photoOrder()).toEqual(before);
    });
  });
});
