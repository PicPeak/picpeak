import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('../../config/api', () => ({
  api: {
    post: vi.fn(),
    delete: vi.fn().mockResolvedValue({}),
  },
}));

import { api } from '../../config/api';
import { isUploadInterrupted, subscribeUploadInterruptions } from '../guestChunkedUpload';
import { photosService } from '../photos.service';

const MB = 1024 * 1024;
const mockFile = (name: string, size: number, type = 'video/mp4') => {
  const f = new File(['x'], name, { type });
  Object.defineProperty(f, 'size', { value: size });
  return f;
};

describe('photosService.uploadLargeFile (via uploadFileInChunks)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('sends init/chunk/complete under /admin/photos/:eventId with placement, detect_duplicates, and floored byte progress', async () => {
    const file = mockFile('ceremony.mp4', 15 * MB);
    const seenProgress: number[] = [];
    vi.mocked(api.post).mockImplementation((url, _body, config) => {
      if (url.endsWith('/chunked-upload/init')) {
        return Promise.resolve({ data: { uploadId: 'up-1', chunkSize: 10 * MB, expectedChunks: 2 } }) as never;
      }
      if (url.includes('/chunk/0')) {
        config?.onUploadProgress?.({ loaded: 5 * MB, total: 10 * MB } as never);
        config?.onUploadProgress?.({ loaded: 10 * MB, total: 10 * MB } as never);
        return Promise.resolve({ data: { progress: 67, complete: false } }) as never;
      }
      if (url.includes('/chunk/1')) {
        config?.onUploadProgress?.({ loaded: 5 * MB, total: 5 * MB } as never);
        return Promise.resolve({ data: { progress: 100, complete: true } }) as never;
      }
      if (url.endsWith('/complete')) {
        return Promise.resolve({ data: { success: true, uploaded: 1, photos: [{ id: 42 }] } }) as never;
      }
      throw new Error(`Unexpected POST ${url}`);
    });

    const photos = await photosService.uploadLargeFile(
      9,
      file,
      3,
      (pct) => seenProgress.push(pct),
      { folderRequestId: 7 },
      true
    );

    expect(photos).toEqual([{ id: 42 }]);
    expect(vi.mocked(api.post).mock.calls[0]).toEqual([
      '/admin/photos/9/chunked-upload/init',
      { filename: 'ceremony.mp4', fileSize: 15 * MB, mimeType: 'video/mp4' },
      { headers: {} },
    ]);
    expect(vi.mocked(api.post).mock.calls[3]).toEqual([
      '/admin/photos/9/chunked-upload/up-1/complete',
      { category_id: 3, folder_request_id: 7, detect_duplicates: true },
      { headers: {}, timeout: 0 },
    ]);
    expect(seenProgress).toEqual([33, 66, 100]);
    expect(api.delete).not.toHaveBeenCalled();
  });

  it('retries a transient 502 chunk without re-sending earlier chunks', async () => {
    const file = mockFile('film.mp4', 15 * MB);
    let chunk1Calls = 0;
    const urls: string[] = [];
    vi.mocked(api.post).mockImplementation((url) => {
      urls.push(url);
      if (url.endsWith('/chunked-upload/init')) {
        return Promise.resolve({ data: { uploadId: 'up-2', chunkSize: 10 * MB, expectedChunks: 2 } }) as never;
      }
      if (url.includes('/chunk/1')) {
        chunk1Calls += 1;
        if (chunk1Calls === 1) {
          return Promise.reject({ response: { status: 502, data: { error: 'Bad Gateway' } } });
        }
      }
      if (url.endsWith('/complete')) {
        return Promise.resolve({ data: { success: true, uploaded: 1, photos: [{ id: 99 }] } }) as never;
      }
      return Promise.resolve({ data: { progress: 100, complete: false } }) as never;
    });

    const promise = photosService.uploadLargeFile(9, file);
    await vi.runAllTimersAsync();
    const photos = await promise;

    expect(photos).toEqual([{ id: 99 }]);
    expect(urls.filter((u) => u.includes('/chunk/0'))).toHaveLength(1);
    expect(urls.filter((u) => u.includes('/chunk/1'))).toHaveLength(2);
    expect(api.delete).not.toHaveBeenCalled();
  });

  it('does not retry coded 409 refusals and aborts the upload', async () => {
    const file = mockFile('dup.mp4', 10 * MB);
    const refusal = { response: { status: 409, data: { code: 'DUPLICATE_PHOTO', error: 'Already exists' } } };
    vi.mocked(api.post).mockImplementation((url) => {
      if (url.endsWith('/chunked-upload/init')) {
        return Promise.resolve({ data: { uploadId: 'up-3', chunkSize: 10 * MB, expectedChunks: 1 } }) as never;
      }
      if (url.endsWith('/complete')) {
        return Promise.reject(refusal);
      }
      return Promise.resolve({ data: { progress: 100, complete: true } }) as never;
    });

    await expect(photosService.uploadLargeFile(9, file, null, undefined, {}, true)).rejects.toBe(refusal);
    expect(api.delete).toHaveBeenCalledWith('/admin/photos/9/chunked-upload/up-3', { headers: {} });
  });

  it('forwards AbortSignal, stops retries on abort, and does not drive the global interrupted flag', async () => {
    const file = mockFile('cancel.mp4', 15 * MB);
    const controller = new AbortController();
    const seenInterrupted: boolean[] = [];
    const unsubscribe = subscribeUploadInterruptions(() => seenInterrupted.push(isUploadInterrupted()));
    vi.mocked(api.post).mockImplementation((url) => {
      if (url.endsWith('/chunked-upload/init')) {
        return Promise.resolve({ data: { uploadId: 'up-4', chunkSize: 10 * MB, expectedChunks: 2 } }) as never;
      }
      if (url.includes('/chunk/1')) {
        return Promise.reject({ response: { status: 502, data: { error: 'Bad Gateway' } } });
      }
      return Promise.resolve({ data: { progress: 67, complete: false } }) as never;
    });

    const promise = photosService.uploadLargeFile(9, file, null, undefined, {}, false, controller.signal);
    const settled = promise.catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(0);
    expect(seenInterrupted).toEqual([]);
    expect(isUploadInterrupted()).toBe(false);

    controller.abort();
    await vi.advanceTimersByTimeAsync(0);
    unsubscribe();

    await expect(settled).resolves.toMatchObject({ name: 'AbortError' });
    for (const [, , config] of vi.mocked(api.post).mock.calls) {
      expect((config as { signal?: AbortSignal })?.signal).toBe(controller.signal);
    }
    expect(api.delete).toHaveBeenCalledWith('/admin/photos/9/chunked-upload/up-4', { headers: {} });
  });
});
