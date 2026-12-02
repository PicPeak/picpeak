/**
 * The photo editor's entry in the admin viewer (issue 2619): offered for an
 * image to an admin with photos.edit while the photoEditor flag is on, not
 * for a video; E opens it; an edited photo downloads as the original or as
 * the edit.
 */
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

import { AdminPhotoViewer } from '../AdminPhotoViewer';
import type { AdminPhoto } from '../../../services/photos.service';

const { flags, canEdit, downloadPhoto } = vi.hoisted(() => ({
  flags: { photoEditor: true },
  canEdit: { value: true },
  downloadPhoto: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('../../../contexts/FeatureFlagsContext', () => ({ useFeatureEnabled: (key: 'photoEditor') => flags[key] }));
vi.mock('../../../hooks/usePermission', () => ({ usePermission: () => canEdit.value }));
vi.mock('../../common', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../common')>()),
  useConfirm: () => async () => true,
}));
vi.mock('react-toastify', () => ({ toast: { error: vi.fn(), success: vi.fn() } }));
vi.mock('react-i18next', async () => {
  const actual = await vi.importActual<typeof import('react-i18next')>('react-i18next');
  return {
    ...actual,
    useTranslation: () => ({ t: (key: string, fallback?: any) => (typeof fallback === 'string' ? fallback : key), i18n: { language: 'en' } }),
  };
});
vi.mock('../AdminAuthenticatedImage', () => ({ AdminAuthenticatedImage: ({ alt }: { alt: string }) => <img alt={alt} /> }));
vi.mock('../AdminAuthenticatedVideo', () => ({ AdminAuthenticatedVideo: () => null }));
const getEventPhotos = vi.hoisted(() => vi.fn().mockResolvedValue([]));
vi.mock('../../../services/photos.service', () => ({ photosService: { formatBytes: (n: number) => `${n} B`, downloadPhoto, getEventPhotos } }));
vi.mock('../../../services/feedback.service', async () => {
  const actual = await vi.importActual<typeof import('../../../services/feedback.service')>('../../../services/feedback.service');
  return { ...actual, feedbackService: { getEventFeedback: vi.fn().mockResolvedValue({ feedback: [] }) } };
});
// The editor chunk itself is not under test here: a marker stands in. It
// counts its mounts, as an editor that was taken away and put back would
// have lost its unsaved edit.
const editorMounts = vi.hoisted(() => ({ count: 0, props: [] as Array<Record<string, unknown>> }));
vi.mock('../../../features/photo-editor/PhotoEditor', async () => {
  const { useEffect } = await vi.importActual<typeof import('react')>('react');
  const EditorStub = (props: { onClose: (photoId?: number) => void }) => {
    const { onClose } = props;
    editorMounts.props.push(props as unknown as Record<string, unknown>);
    useEffect(() => { editorMounts.count += 1; }, []);
    return (
      <div role="dialog" aria-label="photo editor stub">
        <button type="button" onClick={() => onClose(9)}>close on photo 9</button>
      </div>
    );
  };
  return { default: EditorStub };
});

const image = {
  id: 7, filename: 'a.jpg', url: '/a.jpg', thumbnail_url: '/t/a.jpg', type: 'photo', media_type: 'image',
  category_id: null, size: 1, uploaded_at: '2026-01-01T00:00:00Z',
} as unknown as AdminPhoto;
const video = { ...image, id: 8, filename: 'b.mp4', media_type: 'video', mime_type: 'video/mp4' } as unknown as AdminPhoto;

const renderViewer = (photo: AdminPhoto) => render(
  <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
    <AdminPhotoViewer photos={[photo]} initialIndex={0} eventId={42} onClose={vi.fn()} onPhotoDeleted={vi.fn()} categories={[]} />
  </QueryClientProvider>,
);

const resizeTo = (width: number, height: number) => {
  Object.defineProperty(window, 'innerWidth', { configurable: true, value: width });
  Object.defineProperty(window, 'innerHeight', { configurable: true, value: height });
  window.dispatchEvent(new Event('resize'));
};

beforeEach(() => {
  editorMounts.count = 0;
  flags.photoEditor = true;
  canEdit.value = true;
  downloadPhoto.mockClear();
  resizeTo(1280, 800);
});

describe('AdminPhotoViewer photo editor entry', () => {
  it('opens the editor from the button and from E', async () => {
    const user = userEvent.setup();
    const { unmount } = renderViewer(image);
    await user.click(screen.getByRole('button', { name: 'Edit photo' }));
    expect(await screen.findByRole('dialog', { name: 'photo editor stub' })).toBeInTheDocument();
    unmount();
    renderViewer(image);
    await user.keyboard('e');
    expect(await screen.findByRole('dialog', { name: 'photo editor stub' })).toBeInTheDocument();
  });

  it('is not offered with the flag off, without photos.edit, or for a video', async () => {
    flags.photoEditor = false;
    const first = renderViewer(image);
    expect(screen.queryByRole('button', { name: 'Edit photo' })).toBeNull();
    // Nor by its key.
    await userEvent.setup().keyboard('e');
    await new Promise((r) => setTimeout(r, 20));
    expect(screen.queryByRole('dialog', { name: 'photo editor stub' })).toBeNull();
    first.unmount();
    flags.photoEditor = true;
    canEdit.value = false;
    const second = renderViewer(image);
    expect(screen.queryByRole('button', { name: 'Edit photo' })).toBeNull();
    second.unmount();
    canEdit.value = true;
    renderViewer(video);
    expect(screen.queryByRole('button', { name: 'Edit photo' })).toBeNull();
  });

  it('reads the photo\'s comments again when an edit is applied: their drawings are placed on the new picture', async () => {
    const { feedbackService } = await import('../../../services/feedback.service');
    const get = vi.mocked(feedbackService.getEventFeedback);
    get.mockClear();
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const view = (photo: AdminPhoto) => (
      <QueryClientProvider client={client}>
        <AdminPhotoViewer photos={[photo]} initialIndex={0} eventId={42} onClose={vi.fn()} onPhotoDeleted={vi.fn()} categories={[]} />
      </QueryClientProvider>
    );
    const { rerender } = render(view({ ...image, edit_applied_rev: 1 } as AdminPhoto));
    await waitFor(() => expect(get).toHaveBeenCalledTimes(1));
    rerender(view({ ...image, edit_applied_rev: 2 } as AdminPhoto));
    await waitFor(() => expect(get).toHaveBeenCalledTimes(2));
  });

  it('downloads an edited photo as the original or as the edit', async () => {
    const user = userEvent.setup();
    renderViewer({ ...image, edited: true } as AdminPhoto);
    await user.click(screen.getByRole('button', { name: 'Original' }));
    await user.click(screen.getByRole('button', { name: 'Edited' }));
    await waitFor(() => expect(downloadPhoto).toHaveBeenCalledTimes(2));
    expect(downloadPhoto.mock.calls[0]).toHaveLength(4);
    expect(downloadPhoto.mock.calls[1][4]).toEqual({ edited: true });
  });

  it('goes to the photo the editor was closed on', async () => {
    const user = userEvent.setup();
    const second = { ...image, id: 9, filename: 'second.jpg' } as unknown as AdminPhoto;
    render(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <AdminPhotoViewer photos={[image, second]} initialIndex={0} eventId={42} onClose={vi.fn()} onPhotoDeleted={vi.fn()} categories={[]} />
      </QueryClientProvider>,
    );
    expect(screen.getByRole('heading', { name: 'a.jpg' })).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Edit photo' }));
    await user.click(await screen.findByRole('button', { name: 'close on photo 9' }));
    expect(screen.queryByRole('dialog', { name: 'photo editor stub' })).toBeNull();
    expect(screen.getByRole('heading', { name: 'second.jpg' })).toBeInTheDocument();
  });

  it('does not open on a phone: the entry says what the editor needs instead', async () => {
    const user = userEvent.setup();
    for (const [width, height] of [[390, 844], [900, 480]]) {
      resizeTo(width, height);
      const view = renderViewer(image);
      expect(screen.getByText('The photo editor needs a tablet or computer screen.')).toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Edit photo' })).toBeDisabled();
      await user.keyboard('e');
      expect(screen.queryByRole('dialog', { name: 'photo editor stub' })).toBeNull();
      view.unmount();
    }
    // A tablet upright is enough.
    resizeTo(768, 1024);
    renderViewer(image);
    expect(screen.queryByText('The photo editor needs a tablet or computer screen.')).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Edit photo' }));
    expect(await screen.findByRole('dialog', { name: 'photo editor stub' })).toBeInTheDocument();
  });

  it('follows the window: turned or enlarged, the entry is there again', async () => {
    resizeTo(600, 800);
    renderViewer(image);
    expect(screen.getByRole('button', { name: 'Edit photo' })).toBeDisabled();
    const { act } = await import('@testing-library/react');
    act(() => resizeTo(1024, 768));
    expect(screen.getByRole('button', { name: 'Edit photo' })).toBeEnabled();
  });
});

describe('an open editor stays until it is closed', () => {
  const client = () => new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const viewer = (queryClient: QueryClient, photos: AdminPhoto[]) => (
    <QueryClientProvider client={queryClient}>
      <AdminPhotoViewer photos={photos} initialIndex={0} eventId={42} onClose={vi.fn()} onPhotoDeleted={vi.fn()} categories={[]} />
    </QueryClientProvider>
  );
  const other = { ...image, id: 9, filename: 'c.jpg' } as unknown as AdminPhoto;
  const editor = () => screen.queryByRole('dialog', { name: 'photo editor stub' });
  async function open(photos: AdminPhoto[]) {
    const queryClient = client();
    const view = render(viewer(queryClient, photos));
    await userEvent.click(screen.getByRole('button', { name: 'Edit photo' }));
    expect(await screen.findByRole('dialog', { name: 'photo editor stub' })).toBeInTheDocument();
    return { again: (next: AdminPhoto[]) => view.rerender(viewer(queryClient, next)) };
  }
  const stillTheSameEditor = () => {
    expect(editor()).toBeInTheDocument();
    expect(editorMounts.count).toBe(1);
  };

  it('when the list is read again and the viewer\'s own photo is gone, a video in its place', async () => {
    // The editor may be on another still photo by then, with unsaved adjustments.
    const { again } = await open([image, other]);
    again([video, other]);
    stillTheSameEditor();
    // The entry itself is for a photo that can be edited: none for the video.
    expect(screen.queryByRole('button', { name: 'Edit photo' })).toBeNull();
  });

  it('when the flag or the permission reads off for a moment', async () => {
    const { again } = await open([image, other]);
    flags.photoEditor = false;
    again([image, other]);
    stillTheSameEditor();
    flags.photoEditor = true;
    canEdit.value = false;
    again([image, other]);
    stillTheSameEditor();
  });

  it('when the list comes back empty, and when it fills again', async () => {
    const { again } = await open([image, other]);
    again([]);
    stillTheSameEditor();
    again([other]);
    stillTheSameEditor();
  });

  it('when the window gets too small for it to be opened', async () => {
    await open([image, other]);
    resizeTo(390, 844);
    await waitFor(() => expect(screen.getByText('The photo editor needs a tablet or computer screen.')).toBeInTheDocument());
    stillTheSameEditor();
  });

  it('and goes when it is closed, the viewer on the photo it was closed on', async () => {
    await open([image, other]);
    await userEvent.click(screen.getByRole('button', { name: 'close on photo 9' }));
    await waitFor(() => expect(editor()).toBeNull());
    expect(screen.getByRole('heading', { name: 'c.jpg' })).toBeInTheDocument();
  });
});

describe('a guest\'s drawing in the admin viewer', () => {
  const drawing = { v: 1, strokes: [{ t: 'arrow', c: 0, p: [[0.2, 0.2], [0.6, 0.6]] }] };
  const comment = (placedFor: number) => ({
    id: 1, photo_id: 7, event_id: 42, feedback_type: 'comment', comment_text: 'Crop here', guest_name: 'Ann', is_approved: true, is_hidden: false,
    created_at: '2026-11-01T10:00:00Z', annotation: drawing, annotation_clipped: true, annotation_rev: placedFor, edit_applied_rev: placedFor,
  });
  async function open(placedFor: number, shown: number) {
    const { feedbackService } = await import('../../../services/feedback.service');
    vi.mocked(feedbackService.getEventFeedback).mockResolvedValue({ feedback: [comment(placedFor)] } as never);
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const invalidate = vi.spyOn(queryClient, 'invalidateQueries');
    render(
      <QueryClientProvider client={queryClient}>
        <AdminPhotoViewer photos={[{ ...image, edit_applied_rev: shown } as AdminPhoto]} initialIndex={0} eventId={42} onClose={vi.fn()} onPhotoDeleted={vi.fn()} categories={[]} />
      </QueryClientProvider>,
    );
    await userEvent.click(await screen.findByRole('button', { name: /Comments/ }));
    expect(await screen.findByText('Crop here')).toBeInTheDocument();
    return () => invalidate.mock.calls.filter(([filter]) => JSON.stringify(filter) === JSON.stringify({ queryKey: ['admin-event-photos'] })).length;
  }

  it('is offered on the revision it was placed for', async () => {
    const listRefreshes = await open(2, 2);
    expect(screen.getByRole('button', { name: 'Show drawing' })).toBeInTheDocument();
    expect(listRefreshes()).toBe(0);
  });

  it('is not laid over an older picture: the list is read again instead (issue 2619)', async () => {
    // An edit was applied after the photo list was read: the picture on screen is revision 1.
    const listRefreshes = await open(2, 1);
    expect(screen.queryByRole('button', { name: 'Show drawing' })).toBeNull();
    expect(screen.queryByText('Part of the drawing is outside the current crop.')).toBeNull();
    await waitFor(() => expect(listRefreshes()).toBe(1));
  });
});


describe('the editor opened from the viewer (Codex round 63)', () => {
  it('reads its photos from the gallery\'s whole listing, so a failure after the save reaches its footer under a filter', async () => {
    const user = userEvent.setup();
    getEventPhotos.mockResolvedValue([{ ...image, edited: true, edit_rev: 1, edit_applied_rev: 0, edit_failed: true }]);
    renderViewer(image);
    await user.click(screen.getByRole('button', { name: 'Edit photo' }));
    await screen.findByRole('dialog', { name: 'photo editor stub' });
    await waitFor(() => expect((editorMounts.props.at(-1)!.photos as Array<{ edit_failed?: boolean }>)[0].edit_failed).toBe(true));
    expect(getEventPhotos).toHaveBeenCalledWith(42, {});
  });
});
