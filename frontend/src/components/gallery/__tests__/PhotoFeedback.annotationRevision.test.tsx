/**
 * A guest's drawing and the picture it lies on belong to one edit revision
 * (issue 2619). The server places listed drawings on the revision applied
 * when it is asked and says which; the picture on screen may be an older
 * one, from a list read before the photographer cropped or turned the
 * photo. Then the drawing is not offered, and the list is read again so the
 * picture catches up.
 */
import { render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

import { PhotoFeedback } from '../PhotoFeedback';
import { CommentAnnotationContext, type CommentAnnotationContextValue } from '../annotation/CommentAnnotationContext';

vi.mock('react-i18next', async () => {
  const actual = await vi.importActual<typeof import('react-i18next')>('react-i18next');
  return { ...actual, useTranslation: () => ({ t: (key: string, fallback?: unknown) => (typeof fallback === 'string' ? fallback : key), i18n: { language: 'en' } }) };
});
vi.mock('react-toastify', () => ({ toast: { error: vi.fn(), success: vi.fn(), info: vi.fn() } }));
vi.mock('../../../hooks/useGalleryFeedbackSettings', () => ({
  FEEDBACK_SETTINGS_STALE_TIME: 0,
  useGalleryFeedbackSettings: () => ({
    isLoading: false,
    data: { feedback_enabled: true, allow_comments: true, allow_annotations: true, show_feedback_to_guests: true },
  }),
}));
// The date format's settings are not this test's: no request for them.
vi.mock('../../../hooks/usePublicSettings', () => ({ usePublicSettings: () => ({ data: undefined }) }));
const getPhotoFeedback = vi.fn();
vi.mock('../../../services/feedback.service', async () => {
  const actual = await vi.importActual<typeof import('../../../services/feedback.service')>('../../../services/feedback.service');
  return { ...actual, feedbackService: { getPhotoFeedback: (...args: unknown[]) => getPhotoFeedback(...args) } };
});

const drawing = { v: 1, strokes: [{ t: 'arrow', c: 0, p: [[0.2, 0.2], [0.6, 0.6]] }] };
const listed = (placedFor: number) => ({
  feedback: [
    { id: 1, photo_id: 7, event_id: 1, feedback_type: 'comment', comment_text: 'Crop here', guest_name: 'Ann', is_approved: true, is_hidden: false,
      created_at: '2026-11-01T10:00:00Z', annotation: drawing, annotation_clipped: true, annotation_rev: placedFor },
    { id: 2, photo_id: 7, event_id: 1, feedback_type: 'comment', comment_text: 'Lovely', guest_name: 'Bob', is_approved: true, is_hidden: false,
      created_at: '2026-11-01T11:00:00Z', annotation: null },
  ],
  my_feedback: {},
  reactions: {},
});
const lightbox: CommentAnnotationContextValue = {
  canDraw: true, drawing: false, draft: null, draftRevision: 0, discard: vi.fn(), discardSent: vi.fn(), setSending: vi.fn(),
  shownCommentId: null, toggleShown: vi.fn(), hideShown: vi.fn(),
};

function open(shownRevision: number) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const invalidate = vi.spyOn(client, 'invalidateQueries');
  const panel = (revision: number) => (
    <QueryClientProvider client={client}>
      <CommentAnnotationContext.Provider value={lightbox}>
        <PhotoFeedback photoId="7" gallerySlug="summer" editRevision={revision} />
      </CommentAnnotationContext.Provider>
    </QueryClientProvider>
  );
  const view = render(panel(shownRevision));
  const listRefreshes = () => invalidate.mock.calls.filter(([filter]) => JSON.stringify(filter) === JSON.stringify({ queryKey: ['gallery-photos', 'summer'] })).length;
  return { listRefreshes, shows: (revision: number) => view.rerender(panel(revision)) };
}

beforeEach(() => getPhotoFeedback.mockReset());

describe('a drawing and the picture it lies on', () => {
  it('is offered when it was placed for the revision on screen', async () => {
    getPhotoFeedback.mockResolvedValue(listed(1));
    const { listRefreshes } = open(1);
    expect(await screen.findByRole('button', { name: 'Show drawing' })).toBeInTheDocument();
    expect(screen.getByText('Part of the drawing is outside the current crop.')).toBeInTheDocument();
    expect(listRefreshes()).toBe(0);
  });

  it('is not offered on an older picture; the list is read again, once, and then it is', async () => {
    // The photographer turned the photo: revision 2 on the server, revision 1 still on screen.
    getPhotoFeedback.mockResolvedValue(listed(2));
    const { listRefreshes, shows } = open(1);
    expect(await screen.findByText('Crop here')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Show drawing' })).toBeNull();
    // Nor the note about the crop: it is the new picture's.
    expect(screen.queryByText('Part of the drawing is outside the current crop.')).toBeNull();
    await waitFor(() => expect(listRefreshes()).toBe(1));
    // The same answer again (a refetch on focus) asks for nothing more.
    shows(1);
    expect(listRefreshes()).toBe(1);
    // The list came back: the picture is the new one, and the drawings are read for it.
    shows(2);
    expect(await screen.findByRole('button', { name: 'Show drawing' })).toBeInTheDocument();
    expect(getPhotoFeedback).toHaveBeenCalledTimes(2);
    expect(listRefreshes()).toBe(1);
  });

  it('is offered as before when the answer names no revision (a comment just sent, held locally)', async () => {
    const answer = listed(1);
    delete (answer.feedback[0] as { annotation_rev?: number }).annotation_rev;
    getPhotoFeedback.mockResolvedValue(answer);
    open(5);
    expect(await screen.findByRole('button', { name: 'Show drawing' })).toBeInTheDocument();
  });
});
