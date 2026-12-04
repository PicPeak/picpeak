/**
 * The photo editor under the admin's leave guard (issue 2619): an unsaved
 * edit is asked about before a navigation inside the app takes the editor
 * away (the browser's Back, a link), as for every other admin form.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { createMemoryRouter, Outlet, RouterProvider } from 'react-router-dom';
import { editorReady, photos, resetEditorMocks, service, state } from './editorTestKit';
import PhotoEditor from '../PhotoEditor';
import { ConfirmDialogProvider } from '../../../components/common/ConfirmDialog';
import { UnsavedChangesProvider, useLeaveGuard } from '../../../contexts/UnsavedChangesContext';

beforeEach(() => resetEditorMocks());

const onClose = vi.fn();
const Shell = () => <UnsavedChangesProvider><Outlet /></UnsavedChangesProvider>;
// The gallery's page keeps its tab in the query string and hosts the editor on one of them.
const Gallery = () => <PhotoEditor eventId={1} photos={photos} initialPhotoId={1} onClose={onClose} onChanged={vi.fn()} />;

async function openInApp() {
  const router = createMemoryRouter(
    [{
      element: <Shell />,
      children: [
        { path: '/admin/events', element: <p>the list of galleries</p> },
        { path: '/admin/events/1', element: <Gallery /> },
      ],
    }],
    { initialEntries: ['/admin/events', '/admin/events/1?tab=overview', '/admin/events/1?tab=photos'] },
  );
  render(<ConfirmDialogProvider><RouterProvider router={router} /></ConfirmDialogProvider>);
  await editorReady();
  return router;
}
const editor = () => screen.queryByRole('dialog', { name: 'Edit photo' });
const question = () => screen.queryByText('Discard unsaved changes?');
const edit = () => fireEvent.change(screen.getByLabelText('photoEditor.sliders.exposure'), { target: { value: '1' } });

describe('the leave guard', () => {
  it('asks before Back takes an unsaved edit away, and "Stay" keeps it', async () => {
    const router = await openInApp();
    edit();
    await act(() => router.navigate('/admin/events'));
    expect(await screen.findByText('Discard unsaved changes?')).toBeInTheDocument();
    expect(editor()).toBeInTheDocument();
    // One question for one action: the editor's own is for its own close.
    expect(screen.queryByRole('dialog', { name: 'Save the edit?' })).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: 'Stay' }));
    await waitFor(() => expect(question()).toBeNull());
    expect(editor()).toBeInTheDocument();
    expect(screen.getByText('Not saved')).toBeInTheDocument();
    expect(screen.getByLabelText('photoEditor.sliders.exposure')).toHaveValue('1');
    await act(() => router.navigate('/admin/events'));
    await userEvent.click(await screen.findByRole('button', { name: 'Discard and leave' }));
    expect(await screen.findByText('the list of galleries')).toBeInTheDocument();
  });

  it('asks on Back to another tab of the same page too: that takes the editor away as well', async () => {
    const router = await openInApp();
    edit();
    await act(() => router.navigate(-1));
    expect(await screen.findByText('Discard unsaved changes?')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Stay' }));
    expect(router.state.location.search).toBe('?tab=photos');
    expect(editor()).toBeInTheDocument();
  });

  it('follows a save that was already on its way when "Discard and leave" is answered', async () => {
    let stored: (value: unknown) => void = () => {};
    service.save.mockImplementation((_e: number, id: number, params: any) => new Promise((resolve) => { stored = () => resolve(state(id, params)); }));
    const router = await openInApp();
    edit();
    fireEvent.keyDown(window, { key: 's', ctrlKey: true });
    await waitFor(() => expect(service.save).toHaveBeenCalledTimes(1));
    await act(() => router.navigate('/admin/events/1?tab=photos&favorite_list=2'));
    await userEvent.click(await screen.findByRole('button', { name: 'Discard and leave' }));
    await waitFor(() => expect(router.state.location.search).toBe('?tab=photos&favorite_list=2'));
    await act(async () => { stored(undefined); });
    // What the save stored is the edit now: nothing is unsaved, and nothing
    // older than it is left to be saved over it.
    await waitFor(() => expect(screen.queryByText('Not saved')).toBeNull());
    expect(screen.getByLabelText('photoEditor.sliders.exposure')).toHaveValue('1');
    expect(service.save).toHaveBeenCalledTimes(1);
  });

  it('gives the edit up when "Discard and leave" is the answer and the editor stays: the page only changed its query', async () => {
    // Another favourite list of the same tab: the photos tab, and the editor over it, stay mounted.
    const router = await openInApp();
    edit();
    await act(() => router.navigate('/admin/events/1?tab=photos&favorite_list=2'));
    await userEvent.click(await screen.findByRole('button', { name: 'Discard and leave' }));
    await waitFor(() => expect(router.state.location.search).toBe('?tab=photos&favorite_list=2'));
    expect(editor()).toBeInTheDocument();
    await waitFor(() => expect(screen.queryByText('Not saved')).toBeNull());
    expect(screen.getByLabelText('photoEditor.sliders.exposure')).toHaveValue('0');
    // Nothing unsaved is left to ask about.
    await act(() => router.navigate('/admin/events'));
    expect(await screen.findByText('the list of galleries')).toBeInTheDocument();
    expect(question()).toBeNull();
  });

  it('asks nothing without unsaved changes, nor once they are saved', async () => {
    service.save.mockImplementation(async (_e: number, id: number, params: any) => state(id, params));
    const router = await openInApp();
    edit();
    await userEvent.click(screen.getAllByRole('button', { name: 'Save' })[0]);
    await waitFor(() => expect(screen.queryByText('Not saved')).toBeNull());
    await act(() => router.navigate('/admin/events'));
    expect(await screen.findByText('the list of galleries')).toBeInTheDocument();
    expect(question()).toBeNull();
  });

  it('is not asked by the editor\'s own close: that has its own question', async () => {
    await openInApp();
    edit();
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(await screen.findByRole('dialog', { name: 'Save the edit?' })).toBeInTheDocument();
    expect(question()).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: 'Discard' }));
    expect(onClose).toHaveBeenCalledWith(1);
    expect(question()).toBeNull();
  });

  it('shows its question inside the editor while that is in fullscreen', async () => {
    const router = await openInApp();
    edit();
    Object.defineProperty(document, 'fullscreenElement', { configurable: true, get: () => editor() });
    try {
      act(() => { document.dispatchEvent(new Event('fullscreenchange')); });
      await act(() => router.navigate('/admin/events'));
      const asked = await screen.findByText('Discard unsaved changes?');
      expect(editor()!.contains(asked)).toBe(true);
    } finally {
      Object.defineProperty(document, 'fullscreenElement', { configurable: true, get: () => null });
    }
  });

  it('arms the browser\'s own question for a reload or a closed tab through the same registry, while unsaved', async () => {
    service.save.mockImplementation(async (_e: number, id: number, params: any) => state(id, params));
    await openInApp();
    const leave = () => {
      const event = new Event('beforeunload', { cancelable: true });
      window.dispatchEvent(event);
      return event.defaultPrevented;
    };
    expect(leave()).toBe(false);
    edit();
    expect(leave()).toBe(true);
    await userEvent.click(screen.getAllByRole('button', { name: 'Save' })[0]);
    await waitFor(() => expect(screen.queryByText('Not saved')).toBeNull());
    expect(leave()).toBe(false);
  });

  it('gives up the edit when a guarded way out is answered with "Discard and leave"', async () => {
    // The sidebar, the header and the command palette ask through confirmLeave and then navigate.
    let confirmLeave: () => Promise<boolean> = async () => true;
    const Probe = () => { confirmLeave = useLeaveGuard().confirmLeave; return null; };
    const router = createMemoryRouter(
      [{ element: <UnsavedChangesProvider><Probe /><Outlet /></UnsavedChangesProvider>, children: [{ path: '/admin/events/1', element: <Gallery /> }] }],
      { initialEntries: ['/admin/events/1'] },
    );
    render(<ConfirmDialogProvider><RouterProvider router={router} /></ConfirmDialogProvider>);
    await editorReady();
    edit();
    let answer: Promise<boolean>;
    act(() => { answer = confirmLeave(); });
    await userEvent.click(await screen.findByRole('button', { name: 'Discard and leave' }));
    expect(await answer!).toBe(true);
    await waitFor(() => expect(screen.queryByText('Not saved')).toBeNull());
    expect(screen.getByLabelText('photoEditor.sliders.exposure')).toHaveValue('0');
  });
});

describe('the leave guard while a duplicate is made (Codex round 56)', () => {
  it('still asks while the edit lives only in the duplicate request', async () => {
    let finish: (value: unknown) => void = () => {};
    service.duplicate.mockImplementation(() => new Promise((resolve) => { finish = resolve; }));
    const router = await openInApp();
    edit();
    fireEvent.keyDown(window, { key: 's', ctrlKey: true, shiftKey: true });
    await waitFor(() => expect(service.duplicate).toHaveBeenCalled());
    await act(() => router.navigate('/admin/events'));
    expect(await screen.findByText('Discard unsaved changes?')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Stay' }));
    await act(async () => { finish({ id: 9, filename: 'x.jpg', original_filename: 'x.jpg' }); });
    // Made: nothing is left to lose, leaving asks nothing.
    await act(() => router.navigate('/admin/events'));
    expect(await screen.findByText('the list of galleries')).toBeInTheDocument();
  });
});
