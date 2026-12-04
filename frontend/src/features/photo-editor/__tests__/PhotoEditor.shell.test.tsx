/**
 * The photo editor as a window (issue 2619): where the focus goes, leaving
 * the page, where it hands back, and what its footer says of failed edits.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { openEditor, photos, resetEditorMocks, service } from './editorTestKit';

beforeEach(resetEditorMocks);

describe('focus', () => {
  it('starts on the editor and stays inside it', async () => {
    const outside = document.createElement('button');
    document.body.append(outside);
    outside.focus();
    const view = await openEditor();
    const editor = screen.getByRole('dialog', { name: 'Edit photo' });
    expect(editor.contains(document.activeElement)).toBe(true);
    const stops = [...editor.querySelectorAll<HTMLElement>('button:not([disabled]), input:not([disabled]), a[href], [tabindex="0"]')];
    stops[stops.length - 1].focus();
    fireEvent.keyDown(stops[stops.length - 1], { key: 'Tab' });
    expect(document.activeElement).toBe(stops[0]);
    fireEvent.keyDown(stops[0], { key: 'Tab', shiftKey: true });
    expect(document.activeElement).toBe(stops[stops.length - 1]);
    // Closed, the focus is back where it was.
    view.unmount();
    expect(document.activeElement).toBe(outside);
    outside.remove();
  });
});

describe('closing', () => {
  it('hands back the photo it was closed on', async () => {
    const onClose = vi.fn();
    await openEditor({ onClose });
    await userEvent.click(screen.getByRole('button', { name: 'Next photo' }));
    await waitFor(() => expect(service.get).toHaveBeenCalledWith(1, 2));
    await waitFor(() => expect(screen.getByLabelText('photoEditor.sliders.exposure')).not.toBeDisabled());
    fireEvent.keyDown(window, { key: 'Escape' });
    await waitFor(() => expect(onClose).toHaveBeenCalledWith(2));
  });
});

describe('failed edits in the footer', () => {
  const failed = (id: number, filename: string, edit_error: string) => ({ id, filename, media_type: 'image', edit_rev: 2, edit_applied_rev: 1, edit_failed: true, edit_error });

  it('names the photo and what failed', async () => {
    await openEditor({ photos: [...photos, failed(5, 'ceremony-0412.jpg', 'render')] as any });
    expect(screen.getByText('ceremony-0412.jpg could not be updated: the edited photo could not be rendered.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Retry' })).toBeInTheDocument();
  });

  it('names several, and says what failed where they agree', async () => {
    await openEditor({ photos: [...photos, failed(5, 'a.jpg', 'renditions'), failed(6, 'b.jpg', 'renditions'), failed(7, 'c.jpg', 'renditions'), failed(8, 'd.jpg', 'renditions')] as any });
    expect(screen.getByText('4 photos could not be updated (a.jpg, b.jpg, c.jpg, …): their previews could not be rebuilt.')).toBeInTheDocument();
  });

  it('counts a lost render being made again as an update in progress', async () => {
    await openEditor({ photos: [...photos, { id: 5, filename: 'lost.jpg', media_type: 'image', edit_rev: 1, edit_applied_rev: 1, edit_recovering: true }] as any });
    expect(screen.getByText('Updating previews and downloads for 1 photos…')).toBeInTheDocument();
  });

  it('says when a RAW develop cannot be made because LibRaw is missing on the server', async () => {
    await openEditor({ photos: [...photos, failed(5, 'dsc-0001.nef', 'develop')] as any });
    expect(screen.getByText('dsc-0001.nef could not be updated: its RAW develop needs LibRaw (dcraw_emu), which is not installed on the server.')).toBeInTheDocument();
  });

  it('says when a spot is too large for the server to work out (Codex round 66)', async () => {
    await openEditor({ photos: [...photos, failed(5, 'a.jpg', 'retouch')] as any });
    expect(screen.getByText('a.jpg could not be updated: a heal or clone spot covers too much of it to be worked out on the server; make the spot smaller or split it into shorter strokes.')).toBeInTheDocument();
  });
});
