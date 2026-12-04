/**
 * The guest name prompt over the lightbox owns the keys (issue 2700), with
 * the real guest identity context: an unregistered guest likes a photo, the
 * prompt opens on top, and neither typing in it nor keys on its buttons
 * page, download or close the lightbox under it.
 */
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Photo } from '../../../types';

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (k: string, d?: unknown) => (typeof d === 'string' ? d : k) }) }));
vi.mock('../../../hooks/useDevToolsProtection', () => ({ useDevToolsProtection: () => undefined }));
const saveToDevice = vi.hoisted(() => vi.fn());
vi.mock('../../../hooks/useGallery', () => ({ useSavePhotoToDevice: () => ({ mutate: saveToDevice, isPending: false }) }));
vi.mock('../../../hooks/useFeedbackLimitModal', () => ({ useFeedbackLimitModal: () => ({ modal: null, handleError: () => false }) }));
vi.mock('../../../services/feedback.service', () => ({
  feedbackService: {
    getGalleryFeedbackSettings: vi.fn().mockResolvedValue({ feedback_enabled: true, allow_ratings: false, allow_likes: true, allow_comments: false }),
    getPhotoFeedback: vi.fn().mockResolvedValue({ feedback: [], my_feedback: {}, summary: {} }),
    submitFeedback: vi.fn().mockResolvedValue({}),
  },
}));
vi.mock('../../../services/guests.service', () => ({ guestsService: { register: vi.fn(), redeemInvite: vi.fn() } }));
vi.mock('../../../services/gallery.service', () => ({ galleryService: { trackPhotoView: vi.fn() } }));
vi.mock('../../common', async () => ({
  Button: (await import('../../common/Button')).Button,
  Input: (await import('../../common/Input')).Input,
  AuthenticatedImage: ({ alt }: { alt: string }) => <img alt={alt} />,
}));
vi.mock('react-toastify', () => ({ toast: { error: vi.fn(), success: vi.fn() } }));

import { feedbackService } from '../../../services/feedback.service';
import { GuestIdentityProvider } from '../../../contexts/GuestIdentityContext';
import { GuestNamePromptModal } from '../GuestNamePromptModal';
import { PhotoLightbox } from '../PhotoLightbox';

vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });

const photos = [10, 11, 12].map((id) => ({ id, filename: `${id}.jpg`, url: `/p/${id}`, thumbnail_url: `/t/${id}`, type: 'individual' } as Photo));

describe('PhotoLightbox under the guest name prompt (issue 2700)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
    sessionStorage.clear();
    window.history.replaceState({}, '', '/gallery/g');
    vi.mocked(feedbackService.getGalleryFeedbackSettings).mockResolvedValue({ feedback_enabled: true, allow_ratings: false, allow_likes: true, allow_comments: false } as never);
  });

  it('leaves every key to the prompt, and Escape closes the prompt only', async () => {
    const onClose = vi.fn();
    const onCurrentPhotoChange = vi.fn();
    render(
      <QueryClientProvider client={new QueryClient()}>
        <GuestIdentityProvider slug="g" identityMode="guest">
          <GuestNamePromptModal />
          <PhotoLightbox photos={photos} initialIndex={1} onClose={onClose} slug="g" feedbackEnabled onCurrentPhotoChange={(id) => onCurrentPhotoChange(id)} />
        </GuestIdentityProvider>
      </QueryClientProvider>,
    );
    // The feedback settings arrive asynchronously; the heart shows then.
    const like = await waitFor(() => screen.getByRole('button', { name: /^like photo$/i }), { timeout: 4000 });
    await act(async () => { fireEvent.click(like); });
    const dialog = await screen.findByRole('dialog');

    const name = screen.getByPlaceholderText('Enter your name');
    for (const key of ['d', '+', '-', 'ArrowRight']) fireEvent.keyDown(name, { key });
    // Tab to the submit button: keys there are not typing, still the prompt's.
    const submit = screen.getByRole('button', { name: 'Continue' });
    submit.focus();
    for (const key of ['ArrowRight', 'ArrowLeft', 'd', '+']) fireEvent.keyDown(submit, { key });
    expect(onCurrentPhotoChange).toHaveBeenCalledTimes(1); // the opening photo only
    expect(saveToDevice).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: /zoom out/i })).toBeDisabled();

    fireEvent.keyDown(submit, { key: 'Escape' });
    expect(dialog).not.toBeInTheDocument();
    expect(onClose).not.toHaveBeenCalled();

    fireEvent.keyDown(document.body, { key: 'ArrowRight' });
    expect(onCurrentPhotoChange).toHaveBeenLastCalledWith(12);
  });
});
