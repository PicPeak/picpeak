/**
 * Guests' markings over the editor's preview (issue 2619): off until asked
 * for, placed on the edit being worked on, with who drew what.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { lastFrame, openEditor, resetEditorMocks, service } from './editorTestKit';

const arrow = (from: [number, number], to: [number, number]) => [{ t: 'arrow' as const, c: 0, p: [from, to] }];
// The photo's comments as the server lists them, drawings in the original's frame.
const comment = (id: number, guest_name: string | null, created_at: string, comment_text: string, flags: object, strokes: unknown[]) => ({
  id, feedback_type: 'comment', guest_name, created_at, comment_text, is_hidden: false, is_approved: true, ...flags, annotation: { v: 1, strokes },
});
const two = [
  comment(1, 'Ann', '2026-11-01T10:00:00Z', 'crop the left away', {}, arrow([0.75, 0.5], [0.9, 0.5])),
  comment(2, null, '2026-11-02T09:30:00Z', 'this corner', { is_hidden: true }, [{ t: 'free', c: 2, p: [[0.1, 0.1], [0.2, 0.2], [0.3, 0.1]] }]),
  comment(3, 'Cy', '2026-11-03T09:30:00Z', 'no drawing', {}, []),
];

beforeEach(() => {
  resetEditorMocks();
  service.drawnComments.mockResolvedValue(two);
});

const toggle = () => screen.findByRole('button', { name: 'Markings (2)' });
const overlays = () => screen.queryAllByTestId('markings-overlay');
const key = (init: KeyboardEventInit) => fireEvent.keyDown(window, init);

describe('markings', () => {
  it('are offered only when the photo has comments with drawings, and start off', async () => {
    await openEditor();
    expect(await toggle()).toHaveAttribute('aria-pressed', 'false');
    expect(overlays()).toHaveLength(0);
    expect(service.drawnComments).toHaveBeenCalledWith(1, 1);
  });

  it('are not offered for a photo without any', async () => {
    service.drawnComments.mockResolvedValue([]);
    await openEditor();
    await waitFor(() => expect(service.drawnComments).toHaveBeenCalled());
    expect(screen.queryByRole('button', { name: /Markings/ })).toBeNull();
    key({ key: 'm' });
    expect(overlays()).toHaveLength(0);
  });

  it('lie over the preview once switched on, each numbered, with a list of who drew what', async () => {
    await openEditor();
    await userEvent.click(await toggle());
    const [overlay] = overlays();
    expect(overlay.querySelectorAll('path')).toHaveLength(2);
    expect(within(overlay).getByText('1')).toBeInTheDocument();
    expect(within(overlay).getByText('2')).toBeInTheDocument();
    const list = screen.getByRole('list', { name: 'Markings' });
    // Beside the picture, never over it.
    expect(screen.getByRole('complementary', { name: 'Adjustments' }).contains(list)).toBe(true);
    expect(screen.getByTestId('editor-stage').contains(list)).toBe(false);
    const items = within(list).getAllByRole('listitem');
    expect(items[0]).toHaveTextContent('Ann');
    expect(items[0]).toHaveTextContent('crop the left away');
    // No name: a guest. Hidden from guests: labelled, as in the viewer.
    expect(items[1]).toHaveTextContent('Guest');
    expect(items[1]).toHaveTextContent('Hidden');
    // Never part of what is drawn into the picture.
    expect(lastFrame()).not.toHaveProperty('markings');
  });

  it('highlights the drawing of the entry under the pointer or chosen', async () => {
    await openEditor();
    await userEvent.click(await toggle());
    const items = within(screen.getByRole('list', { name: 'Markings' })).getAllByRole('listitem');
    const drawing = (id: number) => overlays()[0].querySelector(`[data-marking="${id}"]`) as HTMLElement;
    expect(drawing(1)).toHaveAttribute('data-highlight', 'none');
    fireEvent.pointerEnter(items[1]);
    expect(drawing(2)).toHaveAttribute('data-highlight', 'on');
    expect(drawing(1)).toHaveAttribute('data-highlight', 'dimmed');
    fireEvent.pointerLeave(items[1]);
    expect(drawing(1)).toHaveAttribute('data-highlight', 'none');
    await userEvent.click(within(items[0]).getByRole('button'));
    expect(drawing(1)).toHaveAttribute('data-highlight', 'on');
  });

  it('follow the edit being worked on: within the crop, and on the whole frame in crop mode', async () => {
    await openEditor();
    await userEvent.click(await toggle());
    const first = () => overlays()[0].querySelector('[data-marking="1"] path')!.getAttribute('d')!;
    expect(first().startsWith('M0.75 0.5')).toBe(true);
    // Turned upside down: the point at (0.75, 0.5) is at (0.25, 0.5).
    key({ key: '.' });
    key({ key: '.' });
    expect(first().startsWith('M0.25 0.5')).toBe(true);
    key({ key: 'r' });
    expect(overlays()).toHaveLength(1);
    expect(lastFrame().mode).toBe('frame');
    expect(first().startsWith('M0.25 0.5')).toBe(true);
  });

  it('show on both pictures of a comparison, toggle with M, and stay on for the next photo', async () => {
    await openEditor();
    key({ key: 'm' });
    await waitFor(() => expect(overlays()).toHaveLength(1));
    key({ key: 'y' });
    expect(overlays()).toHaveLength(2);
    await userEvent.click(screen.getByRole('button', { name: 'Next photo' }));
    await waitFor(() => expect(service.drawnComments).toHaveBeenCalledWith(1, 2));
    await waitFor(() => expect(overlays()).toHaveLength(2));
    key({ key: 'M' });
    expect(overlays()).toHaveLength(0);
  });
});
