/**
 * Admin upload with several categories per photo (issue 2742).
 */
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { PhotoUpload } from '../PhotoUpload';
import { renderWithUploadSession as renderWithClient } from './uploadTestUtils';

vi.mock('react-i18next', async () => {
  const actual = await vi.importActual<typeof import('react-i18next')>('react-i18next');
  return {
    ...actual,
    useTranslation: () => ({ t: (key: string) => key }),
  };
});

vi.mock('react-toastify', () => ({
  toast: { warning: vi.fn(), info: vi.fn(), error: vi.fn(), success: vi.fn() },
}));

const postMock = vi.fn();
vi.mock('../../../config/api', () => ({ api: { post: (...a: any[]) => postMock(...a), get: vi.fn() } }));

const uploadLargeFile = vi.fn();
vi.mock('../../../services/photos.service', async () => {
  const actual = await vi.importActual<typeof import('../../../services/photos.service')>(
    '../../../services/photos.service'
  );
  return {
    ...actual,
    photosService: {
      ...actual.photosService,
      shouldUseChunkedUpload: (size: number, threshold?: number) =>
        actual.photosService.shouldUseChunkedUpload(size, threshold),
      uploadLargeFile: (...a: any[]) => uploadLargeFile(...a),
    },
  };
});

// Three quick retries instead of ten over four minutes.
vi.mock('../../../utils/uploadCapacityRetry', async () => ({
  ...(await vi.importActual<typeof import('../../../utils/uploadCapacityRetry')>('../../../utils/uploadCapacityRetry')),
  CAPACITY_RETRY_DELAYS_MS: [20, 20, 20],
}));

vi.mock('../../../hooks/useUploadProgress', () => ({
  useUploadProgress: () => ({
    snapshots: {},
    error: null,
    aggregate: { total: 0, pending: 0, processing: 0, complete: 0, failed: 0, failedPhotos: [], isComplete: false, isReady: true },
  }),
}));

vi.mock('../../../services/categories.service', () => ({
  categoriesService: { getEventCategories: vi.fn().mockResolvedValue([
    { id: 1, name: 'Party', slug: 'party', is_global: false },
    { id: 2, name: 'Food', slug: 'food', is_global: false },
  ]) },
}));

// 2MB batch cap, generous per-file caps so the size guard does not interfere.
vi.mock('../../../services/settings.service', () => ({
  settingsService: {
    getAllSettings: vi.fn().mockResolvedValue({
      general_allowed_file_types: 'jpg,jpeg,png,webp,mp4',
      general_max_file_size_mb: 100,
      general_max_video_size_mb: 100,
      general_max_upload_batch_size_mb: 2,
    }),
  },
}));


const file = (name: string, type: string, mb: number) =>
  new File([new Uint8Array(Math.round(mb * 1024 * 1024))], name, { type });

describe('PhotoUpload with several categories (issue 2742)', () => {
  beforeEach(() => {
    postMock.mockReset();
    postMock.mockResolvedValue({ data: { successCount: 1, count: 1, upload_id: 'u1', errors: [] } });
  });

  it('sends the chosen category and the ticked ones as category_ids', async () => {
    const user = userEvent.setup();
    const { container } = renderWithClient(<PhotoUpload eventId={7} multiCategory />);
    await waitFor(() => expect(screen.getByText('upload.videoSizeLimit')).toBeInTheDocument());
    await waitFor(() => expect(screen.getByRole('option', { name: /Party/ })).toBeInTheDocument());
    const select = screen.getAllByRole('combobox').find((el) => within(el).queryByRole('option', { name: /Party/ }))!;
    await user.selectOptions(select, '1');
    await user.click(screen.getByRole('checkbox', { name: 'Food' }));
    await user.upload(container.querySelector('input[type="file"]') as HTMLInputElement, [file('a.jpg', 'image/jpeg', 1)]);
    await user.click(screen.getByRole('button', { name: /common\.upload/ }));
    await waitFor(() => expect(postMock).toHaveBeenCalledTimes(1));
    const form = postMock.mock.calls[0][1] as FormData;
    expect(form.get('category_id')).toBe('1');
    expect(form.get('category_ids')).toBe('[1,2]');
  });

  it('offers no extra categories without several per photo', async () => {
    renderWithClient(<PhotoUpload eventId={7} />);
    await waitFor(() => expect(screen.getByRole('option', { name: /Party/ })).toBeInTheDocument());
    expect(screen.queryByRole('checkbox', { name: 'Food' })).toBeNull();
  });
});
