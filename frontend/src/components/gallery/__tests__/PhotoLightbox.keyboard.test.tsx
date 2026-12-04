/**
 * The lightbox's keys stay out of fields and dialogs (issue 1973).
 *
 * The document-level handler paged, zoomed, downloaded and closed on any
 * keydown: the arrows moving the caret in the comment field changed the
 * photo, and Escape in the name-and-e-mail prompt closed the lightbox under
 * it. Keys from a field, and every key while a dialog is open on top, are
 * now left alone.
 */
import React from 'react';
import { flushSync } from 'react-dom';
import { act, render, screen, fireEvent } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Photo } from '../../../types';

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (k: string, d?: unknown) => (typeof d === 'string' ? d : k) }) }));
vi.mock('../../../hooks/useDevToolsProtection', () => ({ useDevToolsProtection: () => undefined }));
const saveToDevice = vi.hoisted(() => vi.fn());
vi.mock('../../../hooks/useGallery', () => ({ useSavePhotoToDevice: () => ({ mutate: saveToDevice, isPending: false }) }));
vi.mock('../../../hooks/useFeedbackLimitModal', () => ({ useFeedbackLimitModal: () => ({ modal: null, handleError: () => false }) }));
vi.mock('../../../contexts/GuestIdentityContext', () => ({ useGuestIdentityOptional: () => null }));
vi.mock('../../../services/feedback.service', () => ({
  feedbackService: {
    getGalleryFeedbackSettings: vi.fn().mockResolvedValue({
      feedback_enabled: true, allow_ratings: false, allow_likes: true, allow_comments: false, require_name_email: true,
    }),
    getPhotoFeedback: vi.fn().mockResolvedValue({ feedback: [], my_feedback: {}, summary: {} }),
    submitFeedback: vi.fn().mockResolvedValue({}),
  },
}));
vi.mock('../../../services/gallery.service', () => ({ galleryService: { trackPhotoView: vi.fn() } }));
// The real Button and Input: the identity prompt below is the real one.
vi.mock('../../common', async () => ({
  Button: (await import('../../common/Button')).Button,
  Input: (await import('../../common/Input')).Input,
  AuthenticatedImage: ({ alt }: { alt: string }) => <img alt={alt} />,
}));
vi.mock('react-toastify', () => ({ toast: { error: vi.fn(), success: vi.fn() } }));

import { PhotoLightbox } from '../PhotoLightbox';
import { FeedbackLimitReachedModal } from '../FeedbackLimitReachedModal';
import { FeedbackIdentityModal } from '../FeedbackIdentityModal';

vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });

const photos = [10, 11, 12].map((id) => ({ id, filename: `${id}.jpg`, url: `/p/${id}`, thumbnail_url: `/t/${id}`, type: 'individual' } as Photo));

function renderLightbox() {
  const onClose = vi.fn();
  const onCurrentPhotoChange = vi.fn();
  render(
    <QueryClientProvider client={new QueryClient()}>
      <PhotoLightbox photos={photos} initialIndex={1} onClose={onClose} slug="g" feedbackEnabled onCurrentPhotoChange={(id) => onCurrentPhotoChange(id)} />
    </QueryClientProvider>,
  );
  return { onClose, onCurrentPhotoChange };
}

describe('PhotoLightbox keys (issue 1973)', () => {
  beforeEach(() => { vi.clearAllMocks(); });

  it('pages and closes on keys pressed outside a field', () => {
    const { onClose, onCurrentPhotoChange } = renderLightbox();
    fireEvent.keyDown(document.body, { key: 'ArrowRight' });
    expect(onCurrentPhotoChange).toHaveBeenLastCalledWith(12);
    fireEvent.keyDown(document.body, { key: 'Escape' });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('ignores the arrows, Escape, +, - and d typed into a field', () => {
    const { onClose, onCurrentPhotoChange } = renderLightbox();
    const field = document.createElement('textarea');
    document.body.appendChild(field);
    try {
      for (const key of ['ArrowRight', 'ArrowLeft', 'Escape', '+', '-', 'd']) {
        fireEvent.keyDown(field, { key });
      }
    } finally {
      field.remove();
    }
    expect(onCurrentPhotoChange).toHaveBeenCalledTimes(1); // the opening photo only
    expect(onClose).not.toHaveBeenCalled();
  });

  it('neither zooms nor downloads on +, - and d typed into a field (issue 2700)', () => {
    renderLightbox();
    const zoomOut = screen.getByRole('button', { name: /zoom out/i });
    const field = document.createElement('input');
    document.body.appendChild(field);
    try {
      for (const key of ['+', '=', 'd', 'D']) fireEvent.keyDown(field, { key });
      expect(saveToDevice).not.toHaveBeenCalled();
      // Not zoomed in: zoom out is still at its floor.
      expect(zoomOut).toBeDisabled();
      // The same keys outside a field do zoom and download.
      fireEvent.keyDown(document.body, { key: '+' });
      expect(zoomOut).not.toBeDisabled();
      fireEvent.keyDown(document.body, { key: 'd' });
      expect(saveToDevice).toHaveBeenCalledTimes(1);
    } finally {
      field.remove();
    }
  });

  it('lets Escape leave a field first, then close the lightbox (issue 2700)', () => {
    const { onClose } = renderLightbox();
    const field = document.createElement('textarea');
    document.body.appendChild(field);
    try {
      field.focus();
      fireEvent.keyDown(field, { key: 'Escape' });
      expect(document.activeElement).not.toBe(field);
      expect(onClose).not.toHaveBeenCalled();
      // An Escape that ends an IME composition stays with the field.
      field.focus();
      fireEvent.keyDown(field, { key: 'Escape', isComposing: true });
      expect(document.activeElement).toBe(field);
      fireEvent.keyDown(document.body, { key: 'Escape' });
      expect(onClose).toHaveBeenCalledTimes(1);
    } finally {
      field.remove();
    }
  });

  it('does not close on the auto-repeat of an Escape held in a field (issue 2700)', () => {
    const { onClose } = renderLightbox();
    const field = document.createElement('textarea');
    document.body.appendChild(field);
    try {
      field.focus();
      fireEvent.keyDown(field, { key: 'Escape' });
      // The held key repeats; the field has lost focus, so it targets body.
      fireEvent.keyDown(document.body, { key: 'Escape', repeat: true });
      fireEvent.keyDown(document.body, { key: 'Escape', repeat: true });
      expect(onClose).not.toHaveBeenCalled();
      fireEvent.keyDown(document.body, { key: 'Escape' });
      expect(onClose).toHaveBeenCalledTimes(1);
    } finally {
      field.remove();
    }
  });

  it('leaves the keys to the identity prompt while it is open on top', async () => {
    const { onClose, onCurrentPhotoChange } = renderLightbox();
    fireEvent.click(await screen.findByRole('button', { name: /^like photo$/i }));
    const dialog = await screen.findByRole('dialog');

    // Pressed on the dialog, not in a field: the photo the prompt is about
    // stays on screen.
    fireEvent.keyDown(dialog, { key: 'ArrowRight' });
    fireEvent.keyDown(dialog, { key: 'ArrowLeft' });
    expect(onCurrentPhotoChange).toHaveBeenCalledTimes(1);

    // Escape closes the prompt, not the lightbox under it.
    fireEvent.keyDown(dialog, { key: 'Escape' });
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(onClose).not.toHaveBeenCalled();

    // With the prompt gone the lightbox has its keys back.
    fireEvent.keyDown(document.body, { key: 'ArrowRight' });
    expect(onCurrentPhotoChange).toHaveBeenLastCalledWith(12);
  });

  it('leaves Escape to the feedback limit notice open on top', () => {
    const { onClose, onCurrentPhotoChange } = renderLightbox();
    const closeNotice = vi.fn();
    render(<FeedbackLimitReachedModal open feedbackType="like" limit={3} currentCount={3} onClose={closeNotice} />);
    const dialog = screen.getByRole('dialog');

    fireEvent.keyDown(dialog, { key: 'ArrowRight' });
    fireEvent.keyDown(dialog, { key: 'Escape' });
    expect(closeNotice).toHaveBeenCalledTimes(1);
    expect(onClose).not.toHaveBeenCalled();
    expect(onCurrentPhotoChange).toHaveBeenCalledTimes(1);
  });

  it('stays under a dialog that was already open when it mounted', () => {
    // Browser Forward reopens a photo while a page dialog painted above the
    // lightbox (the guest name prompt, a notice) is still up.
    const closeNotice = vi.fn();
    const notice = <FeedbackLimitReachedModal open feedbackType="like" limit={3} currentCount={3} onClose={closeNotice} />;
    const onClose = vi.fn();
    const onCurrentPhotoChange = vi.fn();
    const client = new QueryClient();
    const view = (withLightbox: boolean) => (
      <QueryClientProvider client={client}>
        {notice}
        {withLightbox && <PhotoLightbox photos={photos} initialIndex={1} onClose={onClose} slug="g" onCurrentPhotoChange={(id) => onCurrentPhotoChange(id)} />}
      </QueryClientProvider>
    );
    const { rerender } = render(view(false));
    rerender(view(true));
    const dialog = screen.getByRole('dialog');

    fireEvent.keyDown(dialog, { key: 'ArrowRight' });
    fireEvent.keyDown(dialog, { key: 'Escape' });
    expect(closeNotice).toHaveBeenCalledTimes(1);
    expect(onClose).not.toHaveBeenCalled();
    expect(onCurrentPhotoChange).toHaveBeenCalledTimes(1); // the opening photo only
  });

  it('lets one Escape close only the identity prompt that was open before the lightbox (issue 2700)', async () => {
    // Masonry: the prompt opens from a tile's like, then the lightbox mounts
    // under it. One Escape closes the prompt, not both: the prompt really
    // unmounts (and leaves the dialog stack) while the event is still out.
    const onClose = vi.fn();
    const client = new QueryClient();
    let showLightbox: () => void = () => {};
    const Page = () => {
      const [prompt, setPrompt] = React.useState(true);
      const [lightbox, setLightbox] = React.useState(false);
      showLightbox = () => setLightbox(true);
      return (
        <QueryClientProvider client={client}>
          {/* flushSync: in a browser the prompt's close is flushed between
              two listeners of the same keydown, so it has left the stack
              before the lightbox's listener runs. */}
          <FeedbackIdentityModal isOpen={prompt} onClose={() => flushSync(() => setPrompt(false))} onSubmit={vi.fn()} feedbackType="like" />
          {lightbox && <PhotoLightbox photos={photos} initialIndex={1} onClose={onClose} slug="g" />}
        </QueryClientProvider>
      );
    };
    render(<Page />);
    act(() => showLightbox());
    const dialog = screen.getByRole('dialog');
    await act(async () => { fireEvent.keyDown(dialog, { key: 'Escape' }); });
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(onClose).not.toHaveBeenCalled();
  });
});
