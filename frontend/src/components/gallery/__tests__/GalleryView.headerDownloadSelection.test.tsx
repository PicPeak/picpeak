/**
 * The sticky header Download CTA routes to the selected-photo download when
 * selection mode is active with at least one photo chosen, and falls back to
 * downloading the full gallery when nothing is selected.
 */
import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, render, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

type LayoutProps = {
  children?: React.ReactNode;
  onHeaderDownload?: () => void | Promise<void>;
  headerDownloadCount?: number;
  isDownloading?: boolean;
};
type GridProps = {
  onSelectionChange: (ids: Set<number>) => void;
  onToggleSelectionMode: () => void;
};

const captured = vi.hoisted(() => ({
  layout: null as unknown as LayoutProps,
  grid: null as unknown as GridProps,
}));

const downloadAllMutate = vi.hoisted(() => vi.fn());
const stable = vi.hoisted(() => ({
  auth: { logout: () => {}, endSession: () => {}, isClient: false, viaCustomer: false },
  theme: { setTheme: () => {}, theme: { controlsStyle: 'toolbar' } },
  download: { mutate: downloadAllMutate, isPending: false },
  settings: { data: {} },
  watermark: { watermarkEnabled: false },
  t: (key: string) => key,
  photos: null as unknown,
}));

const service = vi.hoisted(() => ({
  downloadPhoto: vi.fn().mockResolvedValue(undefined),
  downloadSelectedPhotos: vi.fn().mockResolvedValue(true),
}));

vi.mock('../../../contexts/ArchiveDownloadContext', () => ({
  ArchiveDownloadProvider: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  ArchiveDownloadDialog: () => null,
  useArchiveDownload: () => service,
}));

vi.mock('../../../contexts', () => ({
  useGalleryAuth: () => stable.auth,
  useTheme: () => stable.theme,
}));

vi.mock('../../../hooks/useGallery', () => ({
  useGalleryPhotos: () => stable.photos,
  useDownloadAllPhotos: () => stable.download,
}));

vi.mock('../../../hooks/usePublicSettings', () => ({ usePublicSettings: () => stable.settings }));
vi.mock('../../../hooks/useWatermarkSettings', () => ({ useWatermarkSettings: () => stable.watermark }));
vi.mock('../../../hooks/useGalleryCustomCss', () => ({ useGalleryCustomCss: () => undefined }));
vi.mock('../../../hooks/useDevToolsProtection', () => ({ useDevToolsProtection: () => undefined }));

vi.mock('react-i18next', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react-i18next')>()),
  useTranslation: () => ({ t: stable.t, i18n: { language: 'en' } }),
}));

vi.mock('../../../services/analytics.service', () => ({
  analyticsService: { track: vi.fn(), trackGalleryEvent: vi.fn(), trackSearch: vi.fn(), trackExpirationWarning: vi.fn() },
}));
vi.mock('../../../services/gallery.service', () => ({
  galleryService: {
    getPeople: vi.fn().mockResolvedValue({ people: [] }),
    downloadPhoto: service.downloadPhoto,
    downloadSelectedPhotos: service.downloadSelectedPhotos,
  },
}));
vi.mock('../../../services/feedback.service', () => ({
  feedbackService: {
    getGalleryFeedbackSettings: vi.fn().mockResolvedValue({ feedback_enabled: false }),
    getMyFeedback: vi.fn().mockResolvedValue({}),
  },
}));

vi.mock('../GalleryLayout', () => ({
  GalleryLayout: (props: LayoutProps) => {
    captured.layout = props;
    return <div>{props.children}</div>;
  },
}));
vi.mock('../PhotoGridWithLayouts', () => ({
  PhotoGridWithLayouts: (props: GridProps) => {
    captured.grid = props;
    return null;
  },
}));

import { GalleryView } from '../GalleryView';

const event = {
  id: 1,
  event_name: 'Hoa Wedding',
  event_type: 'wedding',
  event_date: '2026-09-19',
  expires_at: '2027-09-19T00:00:00Z',
};

const photo = (id: number, filename: string) => ({
  id, filename, url: `/${filename}`, thumbnail_url: `/t-${filename}`, type: 'photo', size: 1,
  uploaded_at: '2026-09-19T10:00:00Z',
});

function renderGallery() {
  stable.photos = {
    data: {
      event: { ...event, allow_downloads: true },
      categories: [],
      photos: [photo(7, 'ceremony.jpg'), photo(8, 'dinner.jpg'), photo(9, 'dance.jpg')],
    },
    isLoading: false,
    error: null,
    refetch: vi.fn(),
  };
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <GalleryView slug="wedding" event={event} />
    </QueryClientProvider>,
  );
}

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('GalleryView header download CTA selection routing', () => {
  it('downloads the full gallery when nothing is selected, including in selection mode', async () => {
    renderGallery();
    expect(captured.layout.headerDownloadCount).toBe(0);

    await act(() => captured.layout.onHeaderDownload?.());
    expect(downloadAllMutate).toHaveBeenCalledTimes(1);
    expect(service.downloadSelectedPhotos).not.toHaveBeenCalled();

    // Entering selection mode with 0 photos still falls back to full gallery
    act(() => captured.grid.onToggleSelectionMode());
    expect(captured.layout.headerDownloadCount).toBe(0);
    await act(() => captured.layout.onHeaderDownload?.());
    expect(downloadAllMutate).toHaveBeenCalledTimes(2);
    expect(service.downloadSelectedPhotos).not.toHaveBeenCalled();
  });

  it('downloads only selected photos and reflects in-flight state when photos are selected', async () => {
    let finishSelected!: (value: boolean) => void;
    service.downloadSelectedPhotos.mockImplementationOnce(
      () => new Promise<boolean>((resolve) => { finishSelected = resolve; }),
    );

    renderGallery();
    act(() => {
      captured.grid.onToggleSelectionMode();
      captured.grid.onSelectionChange(new Set([7, 8]));
    });

    await waitFor(() => expect(captured.layout.headerDownloadCount).toBe(2));

    let pendingRun!: Promise<void> | void;
    act(() => {
      pendingRun = captured.layout.onHeaderDownload?.();
    });

    await waitFor(() => expect(captured.layout.isDownloading).toBe(true));
    expect(downloadAllMutate).not.toHaveBeenCalled();
    expect(service.downloadSelectedPhotos).toHaveBeenCalledTimes(1);
    expect([...service.downloadSelectedPhotos.mock.calls[0][1]].sort()).toEqual([7, 8]);

    await act(async () => {
      finishSelected(true);
      await pendingRun;
    });
    expect(captured.layout.isDownloading).toBe(false);
  });
});
