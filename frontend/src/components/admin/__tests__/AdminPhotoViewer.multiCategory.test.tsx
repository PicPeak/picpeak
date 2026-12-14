/**
 * Several categories per photo in the admin viewer (issue 2742): the menu
 * ticks categories instead of picking one, unticking the first makes the next
 * the primary, and the Category line names them all.
 */
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
// Only multiCategory on; the photo editor (issue 2619) stays off.
vi.mock('../../../contexts/FeatureFlagsContext', () => ({ useFeatureEnabled: (key: string) => key === 'multiCategory' }));
const updatePhotoCategories = vi.hoisted(() => vi.fn());
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

import { AdminPhotoViewer } from '../AdminPhotoViewer';
import type { AdminPhoto } from '../../../services/photos.service';

// Delete and archive ask through the app's confirm dialog; these cases never
// reach one, so a provider-free stub keeps the render self-contained.
vi.mock('../../common', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../common')>()),
  useConfirm: () => async () => true,
}));
vi.mock('react-toastify', () => ({ toast: { error: vi.fn(), success: vi.fn() } }));
vi.mock('../../../hooks/usePermission', () => ({ usePermission: () => true }));

vi.mock('react-i18next', async () => {
  const actual = await vi.importActual<typeof import('react-i18next')>('react-i18next');
  return {
    ...actual,
    useTranslation: () => ({
      t: (_key: string, fallback?: unknown) => (typeof fallback === 'string' ? fallback : _key),
      i18n: { language: 'en' },
    }),
  };
});

vi.mock('../AdminAuthenticatedImage', () => ({
  AdminAuthenticatedImage: ({ alt }: { alt: string }) => <img alt={alt} />,
}));
vi.mock('../AdminAuthenticatedVideo', () => ({ AdminAuthenticatedVideo: () => null }));

vi.mock('../../../services/photos.service', () => ({
  photosService: { formatBytes: (n: number) => `${n} B`, setPhotoCredit: vi.fn(), updatePhotoCategories },
}));

vi.mock('../../../services/feedback.service', async () => {
  const actual = await vi.importActual<typeof import('../../../services/feedback.service')>('../../../services/feedback.service');
  return {
    ...actual,
    feedbackService: { getEventFeedback: vi.fn().mockResolvedValue({ feedback: [] }) },
  };
});

const categories = [
  { id: 1, name: 'Party', slug: 'party' },
  { id: 2, name: 'Food', slug: 'food' },
  { id: 3, name: 'Portraits', slug: 'portraits' },
];
const photo = {
  id: 7, filename: 'a.jpg', path: '/a', url: '/a', thumbnail_url: '/t/a', type: 'individual',
  category_id: 1, category_name: 'Party', category_slug: 'party', category_ids: [1, 2],
  size: 1, uploaded_at: '2026-01-01T00:00:00Z',
} as unknown as AdminPhoto;

const onPhotoDeleted = vi.fn();
const renderViewer = () => render(
  <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
    <AdminPhotoViewer photos={[photo]} initialIndex={0} eventId={42} onClose={vi.fn()} onPhotoDeleted={onPhotoDeleted} categories={categories} />
  </QueryClientProvider>
);

describe('AdminPhotoViewer with several categories per photo (issue 2742)', () => {
  it('names every category of the photo', () => {
    renderViewer();
    expect(screen.getByText('Party, Food')).toBeInTheDocument();
  });

  it('ticks the photo\'s categories and sends the new list', async () => {
    updatePhotoCategories.mockResolvedValue({});
    renderViewer();
    fireEvent.click(screen.getByText('Change'));
    const group = screen.getByRole('group', { name: 'Categories of this photo' });
    const box = (name: string) => screen.getByRole('checkbox', { name }) as HTMLInputElement;
    expect(group).toBeInTheDocument();
    expect(box('Party').checked).toBe(true);
    expect(box('Food').checked).toBe(true);
    expect(box('Portraits').checked).toBe(false);

    fireEvent.click(box('Portraits'));
    await waitFor(() => expect(updatePhotoCategories).toHaveBeenCalledWith(42, 7, [1, 2, 3]));
    await waitFor(() => expect(box('Party').disabled).toBe(false));
    // The next tick builds on the first one (codex review): the photo prop
    // still holds the old list here.
    fireEvent.click(box('Party'));
    await waitFor(() => expect(updatePhotoCategories).toHaveBeenLastCalledWith(42, 7, [2, 3]));
    // The viewer stays open for more ticks.
    expect(onPhotoDeleted).not.toHaveBeenCalled();
  });

  it('waits while one tick is saved, so a second cannot overwrite it', async () => {
    let finish!: () => void;
    updatePhotoCategories.mockReset();
    updatePhotoCategories.mockReturnValueOnce(new Promise<void>((r) => { finish = r; }));
    renderViewer();
    fireEvent.click(screen.getByText('Change'));
    const box = (name: string) => screen.getByRole('checkbox', { name }) as HTMLInputElement;
    fireEvent.click(box('Portraits'));
    expect(box('Party').disabled).toBe(true);
    fireEvent.click(box('Party'));
    expect(updatePhotoCategories).toHaveBeenCalledTimes(1);
    finish();
    await waitFor(() => expect(box('Party').disabled).toBe(false));
  });

  it('shows a refreshed list once the saved one came back', async () => {
    updatePhotoCategories.mockReset();
    updatePhotoCategories.mockResolvedValue({});
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const view = (p: AdminPhoto) => (
      <QueryClientProvider client={client}>
        <AdminPhotoViewer photos={[p]} initialIndex={0} eventId={42} onClose={vi.fn()} onPhotoDeleted={vi.fn()} categories={categories} />
      </QueryClientProvider>
    );
    const { rerender } = render(view(photo));
    fireEvent.click(screen.getByText('Change'));
    const box = (name: string) => screen.getByRole('checkbox', { name }) as HTMLInputElement;
    fireEvent.click(box('Portraits'));
    await waitFor(() => expect(box('Party').disabled).toBe(false));
    // The refetch brings the saved list, then someone else's change.
    rerender(view({ ...photo, category_ids: [1, 2, 3] } as AdminPhoto));
    rerender(view({ ...photo, category_ids: [3] } as AdminPhoto));
    await waitFor(() => expect(box('Party').checked).toBe(false));
    expect(box('Portraits').checked).toBe(true);
  });
});
