import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ArchiveDownloadProvider, ArchiveDownloadDialog, useArchiveDownload } from '../ArchiveDownloadContext';
import { galleryService, MAX_WEB_SHARE_BYTES } from '../../services/gallery.service';
import { beginPhotoDownload, endPhotoDownload, isPhotoDownloadPending } from '../../hooks/usePhotoDownloadPending';
import { toast } from 'react-toastify';
import { DownloadIdentityCancelledError, markGalleryLimited } from '../../utils/downloadLimit';

vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: vi.fn() },
  useTranslation: () => ({ t: (key: string) => key }),
}));
vi.mock('../../components/gallery/DownloadResolutionModal', () => ({
  DownloadResolutionModal: ({ shareTooLarge }: { shareTooLarge: boolean }) => <div>{shareTooLarge ? 'too large' : 'zip job'}</div>,
}));

const handoff = vi.fn();
const refused = vi.fn();
function Actions({ count }: { count: number }) {
  const downloads = useArchiveDownload();
  return <>
    <button onClick={() => downloads.downloadSelectedPhotos('g', Array.from({ length: count }, (_, i) => i),
      { deviceChoices: true }).then(handoff, refused)}>selection</button>
    <button onClick={() => downloads.downloadSelectedPhotos('g', [0, 1])}>folder</button>
    <button onClick={() => downloads.downloadPhotosInParts('g', [0, 1])}>people</button>
    <button onClick={() => downloads.downloadAllPhotos('g', true)}>all</button>
  </>;
}

function view(count = 2, size = 100, available = true) {
  const photos = Array.from({ length: count }, (_, id) => ({
    id, size, filename: id === 1 ? 'clip.mp4' : 'image.jpg',
    media_type: id === 1 ? 'video' as const : 'photo' as const,
  }));
  return <ArchiveDownloadProvider renderDialog={false}>
    <Actions count={count} />
    <ArchiveDownloadDialog available={available} photos={photos} />
  </ArchiveDownloadProvider>;
}
const click = (label: string) => fireEvent.click(screen.getByText(label));
const device = (userAgent: string) => vi.stubGlobal('navigator', { userAgent, share: vi.fn(), canShare: vi.fn() });
beforeEach(() => {
  handoff.mockClear();
  refused.mockClear();
  vi.spyOn(toast, 'info').mockReturnValue('notice');
  device('iPhone');
  vi.spyOn(galleryService, 'savePhotoToDevice').mockResolvedValue(true);
  vi.spyOn(galleryService, 'trySaveSelectedToDevice').mockResolvedValue('shared');
  vi.spyOn(galleryService, 'downloadCachedArchive').mockResolvedValue();
  vi.spyOn(galleryService, 'startDownloadJob').mockResolvedValue({ token: 'job', status: 'ready', resolution: 'original' });
});
afterEach(() => {
  cleanup();
  markGalleryLimited('g', false);
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('mobile gallery download actions', () => {
  it.each(['folder', 'people'])('sends %s downloads directly to the ZIP job', async action => {
    render(view());
    click(action);
    await screen.findByText('zip job');
    expect(galleryService.trySaveSelectedToDevice).not.toHaveBeenCalled();
    expect(galleryService.savePhotoToDevice).not.toHaveBeenCalled();
  });
  it.each(['Android', 'iPhone'])('uses a single grant on limited %s galleries regardless of count', async ua => {
    device(ua);
    markGalleryLimited('g', true);
    render(view(26));
    click('selection');
    await screen.findByText('zip job');
    expect(galleryService.savePhotoToDevice).not.toHaveBeenCalled();
    expect(galleryService.startDownloadJob).toHaveBeenCalledTimes(1);
  });
  it('skips the count hint without iOS file sharing', async () => {
    vi.stubGlobal('navigator', { userAgent: 'iPhone' });
    render(view(26));
    click('selection');
    await screen.findByText('zip job');
  });
  it('does not charge Android selections file by file on limited galleries', async () => {
    device('Android');
    markGalleryLimited('g', true);
    render(view());
    click('selection');
    await screen.findByText('zip job');
    expect(galleryService.savePhotoToDevice).not.toHaveBeenCalled();
  });
  it('propagates a cancelled Android name prompt without a blocked message', async () => {
    device('Android');
    const cancelled = new DownloadIdentityCancelledError();
    vi.mocked(galleryService.savePhotoToDevice).mockRejectedValueOnce(cancelled);
    render(view());
    click('selection');
    click('gallery.mobileDownload.individual');
    await waitFor(() => expect(refused).toHaveBeenCalledWith(cancelled));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(galleryService.startDownloadJob).not.toHaveBeenCalled();
  });
  it('waits for an explicit choice on iPadOS and handles real bytes exceeding the estimate', async () => {
    vi.stubGlobal('navigator', { platform: 'MacIntel', maxTouchPoints: 5, share: vi.fn(), canShare: vi.fn() });
    vi.mocked(galleryService.trySaveSelectedToDevice).mockResolvedValue('too_large');
    render(view());
    click('selection');
    expect(galleryService.trySaveSelectedToDevice).not.toHaveBeenCalled();
    expect(screen.getByText('gallery.mobileDownload.media')).toBeInTheDocument();
    click('gallery.saveToPhotos.save');
    await screen.findByText('too large');
    expect(galleryService.startDownloadJob).toHaveBeenCalledExactlyOnceWith('g', undefined, [0, 1]);
  });
  it.each([[26, 1, 'iosLimit'], [2, MAX_WEB_SHARE_BYTES, 'size']] as const)('explains ZIP-only for %i files of %i bytes', async (count, size, reason) => {
    render(view(count, size));
    click('selection');
    expect(screen.getByText('gallery.mobileDownload.' + reason)).toBeInTheDocument();
    expect(screen.queryByText('gallery.saveToPhotos.save')).toBeNull();
    click('gallery.mobileDownload.zip');
    await screen.findByText('zip job');
    expect(galleryService.trySaveSelectedToDevice).not.toHaveBeenCalled();
  });
  it('delivers one selection through the tile path', () => {
    render(view(1));
    click('selection');
    expect(galleryService.savePhotoToDevice).toHaveBeenCalledWith('g', 0, 'image.jpg', expect.any(Function), undefined, false);
    expect(screen.queryByRole('dialog')).toBeNull();
  });
  it('starts the cached ZIP immediately with missing sizes', () => {
    render(view(2, 0));
    click('all');
    expect(galleryService.downloadCachedArchive).toHaveBeenCalledWith('g');
  });
  it('cancels a whole-gallery estimate when access disappears', async () => {
    const { rerender } = render(view());
    click('all');
    expect(screen.getByText('gallery.mobileDownload.gallery')).toBeInTheDocument();
    rerender(view(2, 100, false));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(galleryService.downloadCachedArchive).not.toHaveBeenCalled();
  });
  it('paces mixed Android files through the quota-aware path and offers ZIP for silent blocks', async () => {
    device('Android');
    render(view());
    click('selection');
    click('gallery.mobileDownload.individual');
    await waitFor(() => expect(galleryService.savePhotoToDevice).toHaveBeenCalledTimes(1));
    await screen.findByText('gallery.mobileDownload.started');
    expect(galleryService.savePhotoToDevice).toHaveBeenLastCalledWith('g', 1, 'clip.mp4', expect.any(Function), undefined, true);
    expect(galleryService.trySaveSelectedToDevice).not.toHaveBeenCalled();
    click('gallery.mobileDownload.zip');
    await screen.findByText('zip job');
  });
  it('offers ZIP after an explicit failure without automatically requesting it', async () => {
    device('Android');
    vi.mocked(galleryService.savePhotoToDevice).mockRejectedValue(new Error('blocked'));
    render(view());
    click('selection');
    click('gallery.mobileDownload.individual');
    await screen.findByText('gallery.mobileDownload.blocked');
    expect(isPhotoDownloadPending(0)).toBe(false);
    expect(galleryService.startDownloadJob).not.toHaveBeenCalled();
  });
  it('skips the dialog for a narrow desktop window', async () => {
    device('Mozilla/5.0 (X11; Linux x86_64)');
    vi.stubGlobal('innerWidth', 320);
    vi.mocked(galleryService.trySaveSelectedToDevice).mockResolvedValue('fallback');
    render(view());
    click('selection');
    await screen.findByText('zip job');
  });
  it('bypasses direct sharing for a limited iPhone gallery', async () => {
    markGalleryLimited('g', true);
    render(view());
    click('selection');
    await screen.findByText('zip job');
    expect(galleryService.trySaveSelectedToDevice).not.toHaveBeenCalled();
  });
  it('keeps a preview-only video out of individual downloads', async () => {
    device('Android');
    function Preview() {
      const downloads = useArchiveDownload();
      return <button onClick={() => downloads.downloadSelectedPhotos('g', [0, 1], { deviceChoices: true })}>preview</button>;
    }
    render(<ArchiveDownloadProvider renderDialog={false}>
      <Preview />
      <ArchiveDownloadDialog photos={[{ id: 0, size: 1, filename: 'allowed.jpg' }]} />
    </ArchiveDownloadProvider>);
    click('preview');
    await screen.findByText('zip job');
    expect(galleryService.savePhotoToDevice).not.toHaveBeenCalled();
  });
  it('caps Android individual downloads at 25 even with tiny files', () => {
    device('Android');
    render(view(26));
    click('selection');
    expect(screen.getByText('gallery.mobileDownload.androidLimit')).toBeInTheDocument();
    expect(screen.queryByText('gallery.mobileDownload.individual')).toBeNull();
  });
  it('does not fetch anything if the guest cancels at the iOS boundary', () => {
    render(view(2, MAX_WEB_SHARE_BYTES / 2));
    click('selection');
    expect(screen.getByText('gallery.saveToPhotos.save')).toBeInTheDocument();
    click('common.cancel');
    expect(galleryService.trySaveSelectedToDevice).not.toHaveBeenCalled();
    expect(galleryService.startDownloadJob).not.toHaveBeenCalled();
  });
  it('keeps the selection on cancellation and allows repeated saves after handoff', async () => {
    vi.mocked(galleryService.savePhotoToDevice).mockResolvedValueOnce(false);
    render(view(1));
    click('selection');
    await waitFor(() => expect(handoff).toHaveBeenNthCalledWith(1, false));
    expect(isPhotoDownloadPending(0)).toBe(false);
    for (const attempt of [2, 3]) {
      click('selection');
      expect(isPhotoDownloadPending(0)).toBe(true);
      expect(beginPhotoDownload(0)).toBeNull();
      await waitFor(() => expect(handoff).toHaveBeenNthCalledWith(attempt, true));
      expect(isPhotoDownloadPending(0)).toBe(false);
    }
    expect(galleryService.savePhotoToDevice).toHaveBeenCalledTimes(3);
    expect(galleryService.startDownloadJob).not.toHaveBeenCalled();
  });
  it('does not fetch a single photo already being prepared in the lightbox', async () => {
    const token = beginPhotoDownload(0)!;
    try {
      render(view(1));
      click('selection');
      await waitFor(() => expect(handoff).toHaveBeenCalledWith(false));
      expect(galleryService.savePhotoToDevice).not.toHaveBeenCalled();
      expect(isPhotoDownloadPending(0)).toBe(true);
    } finally {
      endPhotoDownload(0, token);
    }
  });
  it('releases only its own marks on an iOS batch conflict', async () => {
    const token = beginPhotoDownload(1)!;
    try {
      render(view());
      click('selection');
      click('gallery.saveToPhotos.save');
      await waitFor(() => expect(handoff).toHaveBeenCalledWith(false));
      expect(isPhotoDownloadPending(0)).toBe(false);
      expect(isPhotoDownloadPending(1)).toBe(true);
      expect(toast.info).toHaveBeenCalledTimes(1);
      expect(galleryService.trySaveSelectedToDevice).not.toHaveBeenCalled();
      expect(galleryService.startDownloadJob).not.toHaveBeenCalled();
    } finally {
      endPhotoDownload(1, token);
    }
  });
  it('marks all files only during iOS share preparation', async () => {
    vi.mocked(galleryService.trySaveSelectedToDevice).mockImplementationOnce(async () => {
      expect([0, 1].every(isPhotoDownloadPending)).toBe(true);
      return 'dismissed';
    });
    render(view());
    click('selection');
    expect([0, 1].some(isPhotoDownloadPending)).toBe(false);
    click('gallery.saveToPhotos.save');
    await waitFor(() => expect(handoff).toHaveBeenCalledWith(false));
    expect([0, 1].some(isPhotoDownloadPending)).toBe(false);
  });
  it('downloads only the remaining Android files while a tile is busy', async () => {
    device('Android');
    const token = beginPhotoDownload(0)!;
    try {
      render(view());
      click('selection');
      click('gallery.mobileDownload.individual');
      await screen.findByText('gallery.mobileDownload.started');
      expect(galleryService.savePhotoToDevice).toHaveBeenCalledExactlyOnceWith(
        'g', 1, 'clip.mp4', expect.any(Function), undefined, true,
      );
      expect(isPhotoDownloadPending(0)).toBe(true);
      expect(isPhotoDownloadPending(1)).toBe(false);
    } finally {
      endPhotoDownload(0, token);
    }
  });
});
