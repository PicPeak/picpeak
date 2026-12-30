import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../config/api', () => ({ api: { post: vi.fn(), get: vi.fn() } }));
import { api } from '../../config/api';
import { galleryService } from '../gallery.service';
import { canTrySavingSelectionToDevice } from '../../utils/selectionDownload';
import { markGalleryLimited } from '../../utils/downloadLimit';
import { setDownloadIdentityGate } from '../../utils/downloadIdentity';
import { MAX_WEB_SHARE_BYTES } from '../gallery.service';
import { cancelShareTap, setShareTapHost, type ShareTapChoice } from '../shareTapPrompt';

const ios = (enabled = true, ipad = false) => Object.defineProperties(navigator, {
  userAgent: { configurable: true, value: enabled && !ipad ? 'iPhone' : 'Macintosh' },
  platform: { configurable: true, value: 'MacIntel' },
  maxTouchPoints: { configurable: true, value: ipad ? 5 : 0 },
});

beforeEach(() => {
  vi.clearAllMocks();
  ios();
  markGalleryLimited('party', false);
  vi.spyOn(galleryService, 'fetchPhotoBlob').mockImplementation(async (_slug, id) => ({
    blob: new Blob([`image-${id}`], { type: 'image/jpeg' }), serverFilename: `camera-${id}.jpg`,
  }));
  Object.defineProperties(navigator, {
    canShare: { configurable: true, value: vi.fn(() => true) },
    share: { configurable: true, value: vi.fn(async () => undefined) },
  });
});
afterEach(() => vi.restoreAllMocks());

describe('small iOS selection sharing', () => {
  it('checks selection eligibility without fetching files or opening the share sheet', () => {
    expect(canTrySavingSelectionToDevice('party', 0)).toBe(false);
    expect(canTrySavingSelectionToDevice('party', 25)).toBe(true);
    expect(canTrySavingSelectionToDevice('party', 26)).toBe(false);
    ios(false);
    expect(canTrySavingSelectionToDevice('party', 3)).toBe(false);
    ios(true, true);
    expect(canTrySavingSelectionToDevice('party', 3)).toBe(true);
    markGalleryLimited('party', true);
    expect(canTrySavingSelectionToDevice('party', 3)).toBe(false);
    expect(galleryService.fetchPhotoBlob).not.toHaveBeenCalled();
    expect(navigator.share).not.toHaveBeenCalled();
  });

  it('shares files with the server filenames and image types', async () => {
    expect(await galleryService.trySaveSelectedToDevice('party', [1, 2])).toBe('shared');
    expect(navigator.share).toHaveBeenCalledWith({ files: [
      expect.objectContaining({ name: 'camera-1.jpg', type: 'image/jpeg' }),
      expect.objectContaining({ name: 'camera-2.jpg', type: 'image/jpeg' }),
    ] });
    expect(api.post).not.toHaveBeenCalled();
  });
  it('supports iPadOS using its desktop user agent', async () => {
    ios(false, true);
    expect(await galleryService.trySaveSelectedToDevice('party', [1])).toBe('shared');
  });
  it('keeps dismissal distinct from a fallback', async () => {
    vi.mocked(navigator.share).mockRejectedValue(new DOMException('Cancelled', 'AbortError'));
    expect(await galleryService.trySaveSelectedToDevice('party', [1])).toBe('dismissed');
  });
  it.each(['desktop', 'large', 'limited', 'empty'])('does not fetch images for %s selections', async (mode) => {
    if (mode === 'desktop') ios(false);
    if (mode === 'limited') markGalleryLimited('party', true);
    const ids = mode === 'empty' ? [] : Array.from({ length: mode === 'large' ? 26 : 2 }, (_, i) => i + 1);
    expect(await galleryService.trySaveSelectedToDevice('party', ids)).toBe('fallback');
    expect(galleryService.fetchPhotoBlob).not.toHaveBeenCalled();
  });
  it('falls back after a missing capability, fetch error or unexpected share failure', async () => {
    vi.mocked(navigator.canShare).mockReturnValueOnce(false);
    expect(await galleryService.trySaveSelectedToDevice('party', [1])).toBe('fallback');
    vi.mocked(galleryService.fetchPhotoBlob).mockRejectedValueOnce(new Error('network'));
    expect(await galleryService.trySaveSelectedToDevice('party', [1])).toBe('fallback');
    vi.mocked(navigator.share).mockRejectedValueOnce(new Error('share'));
    expect(await galleryService.trySaveSelectedToDevice('party', [1])).toBe('fallback');
    expect(api.post).not.toHaveBeenCalled();
  });
});

describe('native archive transport', () => {
  it('preserves an explicitly empty selection so the server can refuse it', async () => {
    vi.mocked(api.post).mockResolvedValue({ data: { token: 'job', status: 'pending', resolution: 'original' } });
    await galleryService.startDownloadJob('party', undefined, []);
    expect(api.post).toHaveBeenCalledWith('/gallery/party/download-jobs', { photo_ids: [] });
  });
  it('passes gallery authentication through native URLs, including admin preview', async () => {
    const links: string[] = [];
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function () { links.push(this.href); });
    window.history.replaceState({}, '', '/gallery/party?admin_preview=1');
    await galleryService.downloadCachedArchive('party');
    await galleryService.downloadJobFile('party', 'job', { index: 1, total: 2 });
    await galleryService.downloadJobFile('party', 'selected-job', undefined, true);
    expect(links.map((href) => new URL(href).pathname + new URL(href).search)).toEqual([
      '/api/gallery/party/download-all?admin_preview=1',
      '/api/gallery/party/download-jobs/job/file?part=1&parts=2&admin_preview=1',
      '/api/gallery/party/download-jobs/selected-job/file?selected=1&admin_preview=1',
    ]);
    expect(api.get).not.toHaveBeenCalled();
    window.history.replaceState({}, '', '/');
  });
  it('asks again and retries an archive file whose guest identity the ticket route no longer accepts', async () => {
    const links: string[] = [];
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function () { links.push(this.href); });
    const gate = { required: true, ensure: vi.fn(async () => undefined), forget: vi.fn() };
    setDownloadIdentityGate('party', gate);
    try {
      // The email link opened on another device: the stored guest token is refused.
      vi.mocked(api.post)
        .mockRejectedValueOnce(Object.assign(new Error('refused'), {
          response: { status: 403, data: { code: 'GUEST_IDENTITY_REQUIRED' } },
        }))
        .mockResolvedValueOnce({ data: { ticket: 'fresh' } });
      await galleryService.downloadJobFile('party', 'job');
      expect(gate.forget).toHaveBeenCalledTimes(1);
      expect(gate.ensure).toHaveBeenCalledTimes(2);
      expect(links.map((href) => new URL(href).pathname + new URL(href).search))
        .toEqual(['/api/gallery/party/download-jobs/job/file?guest_ticket=fresh']);
    } finally {
      setDownloadIdentityGate('party', null);
    }
  });
});

// Issue 2787: fetching the originals outlasts the tap iOS requires for
// share(), which then fails with NotAllowedError. The guest is asked to tap
// again rather than getting a zip at once; and a selection too large to hold
// in memory goes to the zip without fetching it all.
describe('iOS share after the tap expired (issue 2787)', () => {
  const expired = () => vi.mocked(navigator.share).mockRejectedValueOnce(new DOMException('No gesture', 'NotAllowedError'));
  const host = (choice: ShareTapChoice) => {
    const seen: Array<{ files: File[]; fallback: string }> = [];
    const unmount = setShareTapHost({ show: (request) => { seen.push(request); request.resolve(choice); } });
    return { seen, unmount };
  };

  it('falls back to the zip when no prompt is mounted, as before', async () => {
    expired();
    expect(await galleryService.trySaveSelectedToDevice('party', [1, 2])).toBe('fallback');
  });

  it('asks for another tap with the fetched files and follows the guest\'s choice', async () => {
    for (const choice of ['shared', 'dismissed', 'fallback'] as const) {
      const { seen, unmount } = host(choice);
      expired();
      expect(await galleryService.trySaveSelectedToDevice('party', [1, 2])).toBe(choice);
      expect(seen).toHaveLength(1);
      expect(seen[0].fallback).toBe('zip');
      expect(seen[0].files.map((f) => f.name)).toEqual(['camera-1.jpg', 'camera-2.jpg']);
      unmount();
    }
  });

  it('stops fetching and goes to the zip once the selection passes the size cap', async () => {
    const big = Math.ceil(MAX_WEB_SHARE_BYTES / 2) + 1;
    vi.mocked(galleryService.fetchPhotoBlob).mockImplementation(async (_slug, id) => ({
      blob: new Blob([new Uint8Array(big)], { type: 'image/jpeg' }), serverFilename: `camera-${id}.jpg`,
    }));
    expect(await galleryService.trySaveSelectedToDevice('party', [1, 2, 3, 4])).toBe('too_large');
    // The second photo crossed it; the rest were never fetched.
    expect(galleryService.fetchPhotoBlob).toHaveBeenCalledTimes(2);
    expect(navigator.share).not.toHaveBeenCalled();
  });

  it('asks again for a single photo and downloads the file when the guest picks that', async () => {
    const download = vi.spyOn(galleryService, 'triggerBrowserDownload').mockImplementation(() => {});
    const shared = host('shared');
    expired();
    await galleryService.savePhotoToDeviceUnchecked('party', 1, 'a.jpg');
    expect(shared.seen[0].fallback).toBe('file');
    expect(download).not.toHaveBeenCalled();
    shared.unmount();

    const fallback = host('fallback');
    expired();
    await galleryService.savePhotoToDeviceUnchecked('party', 1, 'a.jpg');
    expect(download).toHaveBeenCalledTimes(1);
    fallback.unmount();
  });

  it('fetches nothing and asks nothing for a run the page has left (codex review)', async () => {
    const { seen, unmount } = host('shared');
    expect(await galleryService.trySaveSelectedToDevice('party', [1, 2], { isCurrent: () => false })).toBe('dismissed');
    expect(galleryService.fetchPhotoBlob).not.toHaveBeenCalled();
    expect(seen).toHaveLength(0);
    unmount();
  });

  it('passes real progress to each fetch', async () => {
    const onProgress = vi.fn();
    await galleryService.trySaveSelectedToDevice('party', [1, 2], { onProgress });
    expect(galleryService.fetchPhotoBlob).toHaveBeenCalledWith('party', 1, onProgress);
    expect(galleryService.fetchPhotoBlob).toHaveBeenCalledWith('party', 2, onProgress);
  });

  it('stops between photos once the gallery is left', async () => {
    const { seen, unmount } = host('shared');
    vi.mocked(galleryService.fetchPhotoBlob).mockImplementationOnce(async () => {
      cancelShareTap();
      return { blob: new Blob(['x'], { type: 'image/jpeg' }), serverFilename: 'a.jpg' };
    });
    expect(await galleryService.trySaveSelectedToDevice('party', [1, 2, 3])).toBe('dismissed');
    expect(galleryService.fetchPhotoBlob).toHaveBeenCalledTimes(1);
    expect(navigator.share).not.toHaveBeenCalled();
    expect(seen).toHaveLength(0);
    unmount();
  });

  it('saves nothing of a single photo once the gallery is left while it arrives', async () => {
    const download = vi.spyOn(galleryService, 'triggerBrowserDownload').mockImplementation(() => {});
    vi.mocked(galleryService.fetchPhotoBlob).mockImplementationOnce(async () => {
      cancelShareTap();
      return { blob: new Blob(['x'], { type: 'image/jpeg' }), serverFilename: 'a.jpg' };
    });
    await galleryService.savePhotoToDeviceUnchecked('party', 1, 'a.jpg');
    expect(navigator.share).not.toHaveBeenCalled();
    expect(download).not.toHaveBeenCalled();
  });

  it('keeps the busy guard alive only while the prompt waits', async () => {
    vi.useFakeTimers();
    try {
      let answer!: (c: ShareTapChoice) => void;
      const unmount = setShareTapHost({ show: (request) => { answer = request.resolve; } });
      const onProgress = vi.fn();
      expired();
      const result = galleryService.trySaveSelectedToDevice('party', [1], { onProgress });
      await vi.advanceTimersByTimeAsync(0);
      onProgress.mockClear();
      await vi.advanceTimersByTimeAsync(25_000);
      expect(onProgress).toHaveBeenCalledTimes(2);
      answer('dismissed');
      expect(await result).toBe('dismissed');
      onProgress.mockClear();
      await vi.advanceTimersByTimeAsync(30_000);
      expect(onProgress).not.toHaveBeenCalled();
      unmount();
    } finally {
      vi.useRealTimers();
    }
  });

  it('fetches nothing in a browser without Web Share', async () => {
    Object.defineProperty(navigator, 'share', { configurable: true, value: undefined });
    expect(await galleryService.trySaveSelectedToDevice('party', [1, 2])).toBe('fallback');
    expect(galleryService.fetchPhotoBlob).not.toHaveBeenCalled();
  });
});
