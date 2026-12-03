/**
 * The lightbox's keys stay out of fields and dialogs (issue 2700).
 *
 * The document-level handler paged, zoomed, downloaded and closed on any
 * keydown: typing "d" into the comment field or the name-and-e-mail prompt
 * downloaded the photo, "+" and "-" zoomed it, and Escape in the prompt
 * closed the lightbox under it. Keys from a field, and every key while a
 * dialog is open on top, are now left alone.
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
const trackPhotoView = vi.hoisted(() => vi.fn());
vi.mock('../../../services/gallery.service', () => ({ galleryService: { trackPhotoView } }));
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
import { ConfirmDialogProvider, useConfirm } from '../../common/ConfirmDialog';

vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });

const photos = [10, 11, 12].map((id) => ({ id, filename: `${id}.jpg`, url: `/p/${id}`, thumbnail_url: `/t/${id}`, type: 'individual' } as Photo));

/** The photo ids the lightbox has shown, in order. */
const shown = () => trackPhotoView.mock.calls.map((call) => call[1]);

function renderLightbox() {
  const onClose = vi.fn();
  render(
    <QueryClientProvider client={new QueryClient()}>
      <PhotoLightbox photos={photos} initialIndex={1} onClose={onClose} slug="g" feedbackEnabled />
    </QueryClientProvider>,
  );
  return { onClose };
}

function withField<T>(tag: 'input' | 'textarea', run: (field: HTMLElement) => T): T {
  const field = document.createElement(tag);
  document.body.appendChild(field);
  try {
    return run(field);
  } finally {
    field.remove();
  }
}

describe('PhotoLightbox keys (issue 2700)', () => {
  beforeEach(() => { vi.clearAllMocks(); });

  it('pages, zooms, downloads and closes on keys pressed outside a field', () => {
    const { onClose } = renderLightbox();
    const zoomOut = screen.getByRole('button', { name: /zoom out/i });
    fireEvent.keyDown(document.body, { key: 'ArrowRight' });
    expect(shown()).toEqual([11, 12]);
    fireEvent.keyDown(document.body, { key: '+' });
    expect(zoomOut).not.toBeDisabled();
    fireEvent.keyDown(document.body, { key: 'd' });
    expect(saveToDevice).toHaveBeenCalledTimes(1);
    fireEvent.keyDown(document.body, { key: 'Escape' });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('ignores the arrows, Escape, +, -, = and d typed into a field', () => {
    const { onClose } = renderLightbox();
    const zoomOut = screen.getByRole('button', { name: /zoom out/i });
    for (const tag of ['input', 'textarea'] as const) {
      withField(tag, (field) => {
        for (const key of ['ArrowRight', 'ArrowLeft', 'Escape', '+', '=', '-', '_', 'd', 'D']) {
          fireEvent.keyDown(field, { key });
        }
      });
    }
    expect(shown()).toEqual([11]); // the opening photo only
    expect(zoomOut).toBeDisabled(); // never zoomed in
    expect(saveToDevice).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
  });

  it('ignores the keys typed into a contenteditable', () => {
    const { onClose } = renderLightbox();
    const editable = document.createElement('div');
    editable.contentEditable = 'true';
    // jsdom does not derive isContentEditable from the attribute.
    Object.defineProperty(editable, 'isContentEditable', { value: true });
    document.body.appendChild(editable);
    try {
      for (const key of ['ArrowRight', 'Escape', 'd']) fireEvent.keyDown(editable, { key });
    } finally {
      editable.remove();
    }
    expect(shown()).toEqual([11]);
    expect(saveToDevice).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
  });

  it('lets Escape leave a field first, then close the lightbox', () => {
    const { onClose } = renderLightbox();
    withField('textarea', (field) => {
      field.focus();
      fireEvent.keyDown(field, { key: 'Escape' });
      expect(document.activeElement).not.toBe(field);
      expect(onClose).not.toHaveBeenCalled();
      // An Escape that ends an IME composition stays with the field.
      field.focus();
      fireEvent.keyDown(field, { key: 'Escape', isComposing: true });
      expect(document.activeElement).toBe(field);
    });
    fireEvent.keyDown(document.body, { key: 'Escape' });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('leaves the keys to the identity prompt while it is open on top', async () => {
    const { onClose } = renderLightbox();
    fireEvent.click(await screen.findByRole('button', { name: /^like photo$/i }));
    const dialog = await screen.findByRole('dialog');

    // Typed into the prompt's name field: no download, no zoom.
    const name = screen.getByPlaceholderText('Enter your name');
    for (const key of ['d', '+', '-']) fireEvent.keyDown(name, { key });
    expect(saveToDevice).not.toHaveBeenCalled();

    // Pressed on the dialog, not in a field: the photo the prompt is about
    // stays on screen and is not downloaded.
    fireEvent.keyDown(dialog, { key: 'ArrowRight' });
    fireEvent.keyDown(dialog, { key: 'ArrowLeft' });
    fireEvent.keyDown(dialog, { key: 'd' });
    expect(shown()).toEqual([11]);
    expect(saveToDevice).not.toHaveBeenCalled();

    // Escape closes the prompt, not the lightbox under it.
    fireEvent.keyDown(dialog, { key: 'Escape' });
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(onClose).not.toHaveBeenCalled();

    // With the prompt gone the lightbox has its keys back.
    fireEvent.keyDown(document.body, { key: 'ArrowRight' });
    expect(shown()).toEqual([11, 12]);
  });

  it('leaves Escape to the feedback limit notice open on top', () => {
    const { onClose } = renderLightbox();
    const closeNotice = vi.fn();
    render(<FeedbackLimitReachedModal open feedbackType="like" limit={3} currentCount={3} onClose={closeNotice} />);
    const dialog = screen.getByRole('dialog');

    fireEvent.keyDown(dialog, { key: 'ArrowRight' });
    fireEvent.keyDown(dialog, { key: 'Escape' });
    expect(closeNotice).toHaveBeenCalledTimes(1);
    expect(onClose).not.toHaveBeenCalled();
    expect(shown()).toEqual([11]);
  });

  it('stays under a dialog that was already open when it mounted', () => {
    const closeNotice = vi.fn();
    const notice = <FeedbackLimitReachedModal open feedbackType="like" limit={3} currentCount={3} onClose={closeNotice} />;
    const onClose = vi.fn();
    const client = new QueryClient();
    const view = (withLightbox: boolean) => (
      <QueryClientProvider client={client}>
        {notice}
        {withLightbox && <PhotoLightbox photos={photos} initialIndex={1} onClose={onClose} slug="g" />}
      </QueryClientProvider>
    );
    const { rerender } = render(view(false));
    rerender(view(true));
    const dialog = screen.getByRole('dialog');

    fireEvent.keyDown(dialog, { key: 'ArrowRight' });
    fireEvent.keyDown(dialog, { key: 'Escape' });
    expect(closeNotice).toHaveBeenCalledTimes(1);
    expect(onClose).not.toHaveBeenCalled();
    expect(shown()).toEqual([11]);
  });

  it('does not close on the auto-repeat of an Escape held in a field', () => {
    const { onClose } = renderLightbox();
    withField('textarea', (field) => {
      field.focus();
      fireEvent.keyDown(field, { key: 'Escape' });
      fireEvent.keyDown(document.body, { key: 'Escape', repeat: true });
      fireEvent.keyDown(document.body, { key: 'Escape', repeat: true });
    });
    expect(onClose).not.toHaveBeenCalled();
    fireEvent.keyDown(document.body, { key: 'Escape' });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('leaves keys that are part of an IME composition alone', () => {
    const { onClose } = renderLightbox();
    for (const key of ['ArrowRight', 'd', '+', 'Escape']) {
      fireEvent.keyDown(document.body, { key, isComposing: true });
      fireEvent.keyDown(document.body, { key, keyCode: 229 });
    }
    expect(shown()).toEqual([11]);
    expect(saveToDevice).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
  });

  it('lets one Escape close only the identity prompt that was open before the lightbox', async () => {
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
    await act(async () => { fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' }); });
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(onClose).not.toHaveBeenCalled();
  });

  it('leaves Escape to a confirm opened over the lightbox', async () => {
    const onClose = vi.fn();
    let ask: () => Promise<boolean> = async () => false;
    const Asker = () => { const confirm = useConfirm(); ask = () => confirm({ title: 'Sure?', message: 'Really?' }); return null; };
    render(
      <QueryClientProvider client={new QueryClient()}>
        <ConfirmDialogProvider>
          <Asker />
          <PhotoLightbox photos={photos} initialIndex={1} onClose={onClose} slug="g" />
        </ConfirmDialogProvider>
      </QueryClientProvider>,
    );
    let answer: Promise<boolean> = Promise.resolve(true);
    act(() => { answer = ask(); });
    await screen.findByText('Really?');
    await act(async () => { fireEvent.keyDown(document.body, { key: 'Escape' }); });
    await expect(answer).resolves.toBe(false);
    expect(onClose).not.toHaveBeenCalled();
  });
});

