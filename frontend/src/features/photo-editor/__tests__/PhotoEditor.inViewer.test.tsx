/**
 * The real editor inside the real admin viewer (issue 2619): while the
 * editor is open it is the window on top. The viewer under it neither takes
 * the keys nor closes, and never takes an unsaved edit with it.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { editorReady, resetEditorMocks } from './editorTestKit';
import { AdminPhotoViewer } from '../../../components/admin/AdminPhotoViewer';
import type { AdminPhoto } from '../../../services/photos.service';

vi.mock('../../../contexts/FeatureFlagsContext', () => ({ useFeatureEnabled: () => true }));
vi.mock('../../../hooks/usePermission', () => ({ usePermission: () => true }));
vi.mock('../../../hooks/usePublicSettings', () => ({ usePublicSettings: () => ({ data: undefined }) }));
vi.mock('../../../components/admin/AdminAuthenticatedVideo', () => ({ AdminAuthenticatedVideo: () => null }));
vi.mock('../../../services/photos.service', () => ({ photosService: { formatBytes: (n: number) => `${n} B` } }));
vi.mock('../../../services/feedback.service', async () => {
  const actual = await vi.importActual<typeof import('../../../services/feedback.service')>('../../../services/feedback.service');
  return { ...actual, feedbackService: { getEventFeedback: vi.fn().mockResolvedValue({ feedback: [] }) } };
});

const photo = (id: number) => ({
  id, filename: `p${id}.jpg`, url: `/p${id}.jpg`, thumbnail_url: `/t${id}.jpg`, type: 'photo', media_type: 'image', mime_type: 'image/jpeg',
  category_id: null, size: 1, uploaded_at: '2026-01-01T00:00:00Z',
}) as unknown as AdminPhoto;
const two = [photo(1), photo(2)];
const onClose = vi.fn();

async function openEditorInViewer() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const viewer = (photos: AdminPhoto[]) => (
    <QueryClientProvider client={client}>
      <AdminPhotoViewer photos={photos} initialIndex={0} eventId={1} onClose={onClose} onPhotoDeleted={vi.fn()} categories={[]} />
    </QueryClientProvider>
  );
  const view = render(viewer(two));
  await userEvent.click(screen.getByRole('button', { name: 'Edit photo' }));
  await editorReady();
  return { lists: (photos: AdminPhoto[]) => view.rerender(viewer(photos)) };
}
const editor = () => screen.queryByRole('dialog', { name: 'Edit photo' });
const edit = () => fireEvent.change(screen.getByLabelText('photoEditor.sliders.exposure'), { target: { value: '1' } });
const question = () => screen.queryByRole('dialog', { name: 'Save the edit?' });

beforeEach(() => {
  resetEditorMocks();
  onClose.mockClear();
  Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1280 });
  Object.defineProperty(window, 'innerHeight', { configurable: true, value: 800 });
});

describe('the viewer under an open editor', () => {
  it('leaves Escape to the editor, also after its content came back from an empty list', async () => {
    const { lists } = await openEditorInViewer();
    edit();
    // The list empties for a moment and fills again: the viewer's content is built anew.
    lists([]);
    lists(two);
    expect(editor()).toBeInTheDocument();
    fireEvent.keyDown(window, { key: 'Escape' });
    // The editor's own question, not the viewer's close.
    expect(await screen.findByRole('dialog', { name: 'Save the edit?' })).toBeInTheDocument();
    expect(onClose).not.toHaveBeenCalled();
    expect(screen.getByText('Not saved')).toBeInTheDocument();
  });

  it('keeps its other keys to itself as well: the arrows page nothing behind the editor', async () => {
    const { lists } = await openEditorInViewer();
    lists([]);
    lists(two);
    fireEvent.keyDown(window, { key: 'ArrowRight' });
    // The viewer is still on its first photo (its own heading), whatever the editor did with the key.
    const viewerHeadings = screen.getAllByRole('heading').filter((heading) => !editor()!.contains(heading)).map((heading) => heading.textContent);
    expect(viewerHeadings).toContain('p1.jpg');
    expect(viewerHeadings).not.toContain('p2.jpg');
  });

  it('does not close while the editor is open: its close button asks the editor to close instead', async () => {
    await openEditorInViewer();
    edit();
    // The viewer's own X (no name), under the editor.
    const viewerClose = screen.getAllByRole('button').find((button) => !button.textContent && !button.getAttribute('aria-label') && !button.getAttribute('title'))!;
    await userEvent.click(viewerClose);
    expect(onClose).not.toHaveBeenCalled();
    expect(await screen.findByRole('dialog', { name: 'Save the edit?' })).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Keep editing' }));
    expect(editor()).toBeInTheDocument();
    expect(screen.getByText('Not saved')).toBeInTheDocument();
    // Discarded there, the editor goes; the viewer stays, and is its own again.
    await userEvent.click(viewerClose);
    await userEvent.click(await screen.findByRole('button', { name: 'Discard' }));
    await waitFor(() => expect(editor()).toBeNull());
    expect(onClose).not.toHaveBeenCalled();
    expect(question()).toBeNull();
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('closes a clean editor without a question when asked through the viewer', async () => {
    await openEditorInViewer();
    const viewerClose = screen.getAllByRole('button').find((button) => !button.textContent && !button.getAttribute('aria-label') && !button.getAttribute('title'))!;
    await userEvent.click(viewerClose);
    await waitFor(() => expect(editor()).toBeNull());
    expect(question()).toBeNull();
    expect(onClose).not.toHaveBeenCalled();
  });
});
