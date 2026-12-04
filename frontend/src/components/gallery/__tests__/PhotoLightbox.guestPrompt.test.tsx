/**
 * The guest name prompt and the recovery dialog over the lightbox own the
 * keys (issue 2700), with the real guest identity context: an unregistered
 * guest likes a photo, the prompt opens on top, and neither typing in it nor
 * keys on its buttons page, download or close the lightbox under it.
 */
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Photo } from '../../../types';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (k: string, d?: unknown) => (typeof d === 'string' ? d : k) }),
  initReactI18next: { type: '3rdParty', init: () => {} },
}));
vi.mock('../../../hooks/useDevToolsProtection', () => ({ useDevToolsProtection: () => undefined }));
const saveToDevice = vi.hoisted(() => vi.fn());
vi.mock('../../../hooks/useGallery', () => ({ useSavePhotoToDevice: () => ({ mutate: saveToDevice, isPending: false }) }));
vi.mock('../../../hooks/useFeedbackLimitModal', () => ({ useFeedbackLimitModal: () => ({ modal: null, handleError: () => false }) }));
vi.mock('../../../services/feedback.service', () => ({
  feedbackService: {
    getGalleryFeedbackSettings: vi.fn(),
    getPhotoFeedback: vi.fn().mockResolvedValue({ feedback: [], my_feedback: {}, summary: {} }),
    submitFeedback: vi.fn().mockResolvedValue({}),
  },
}));
vi.mock('../../../services/guests.service', () => ({ guestsService: { registerGuest: vi.fn(), redeemInvite: vi.fn() } }));
const trackPhotoView = vi.hoisted(() => vi.fn());
vi.mock('../../../services/gallery.service', () => ({ galleryService: { trackPhotoView } }));
vi.mock('../../common', async () => ({
  Button: (await import('../../common/Button')).Button,
  Input: (await import('../../common/Input')).Input,
  AuthenticatedImage: ({ alt }: { alt: string }) => <img alt={alt} />,
}));
vi.mock('react-toastify', () => ({ toast: { error: vi.fn(), success: vi.fn() } }));

import { feedbackService } from '../../../services/feedback.service';
import { GuestIdentityProvider } from '../../../contexts/GuestIdentityContext';
import { GuestNamePromptModal } from '../GuestNamePromptModal';
import { GuestRecoveryModal } from '../GuestRecoveryModal';
import { PhotoLightbox } from '../PhotoLightbox';

vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });

const photos = [10, 11, 12].map((id) => ({ id, filename: `${id}.jpg`, url: `/p/${id}`, thumbnail_url: `/t/${id}`, type: 'individual' } as Photo));
const shown = () => trackPhotoView.mock.calls.map((call) => call[1]);

async function openPrompt() {
  const onClose = vi.fn();
  render(
    <QueryClientProvider client={new QueryClient()}>
      <GuestIdentityProvider slug="g" identityMode="guest">
        <GuestNamePromptModal />
        <GuestRecoveryModal />
        <PhotoLightbox photos={photos} initialIndex={1} onClose={onClose} slug="g" feedbackEnabled />
      </GuestIdentityProvider>
    </QueryClientProvider>,
  );
  const like = await waitFor(() => screen.getByRole('button', { name: /^like photo$/i }), { timeout: 4000 });
  await act(async () => { fireEvent.click(like); });
  await screen.findByPlaceholderText('Enter your name');
  return { onClose };
}

const pressAround = (element: HTMLElement) => {
  for (const key of ['ArrowRight', 'ArrowLeft', 'd', '+']) fireEvent.keyDown(element, { key });
};

describe('PhotoLightbox under the guest prompts (issue 2700)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
    sessionStorage.clear();
    window.history.replaceState({}, '', '/gallery/g');
    vi.mocked(feedbackService.getGalleryFeedbackSettings).mockResolvedValue({ feedback_enabled: true, allow_ratings: false, allow_likes: true, allow_comments: false } as never);
  });

  it('leaves every key to the name prompt, and Escape closes the prompt only', async () => {
    const { onClose } = await openPrompt();
    pressAround(screen.getByPlaceholderText('Enter your name'));
    const submit = screen.getByRole('button', { name: 'Continue' });
    submit.focus();
    pressAround(submit);
    expect(shown()).toEqual([11]);
    expect(saveToDevice).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: /zoom out/i })).toBeDisabled();

    await act(async () => { fireEvent.keyDown(submit, { key: 'Escape' }); });
    expect(screen.queryByPlaceholderText('Enter your name')).toBeNull();
    expect(onClose).not.toHaveBeenCalled();

    fireEvent.keyDown(document.body, { key: 'ArrowRight' });
    expect(shown()).toEqual([11, 12]);
  });

  it('leaves every key to the recovery dialog, and Escape closes it only', async () => {
    const { onClose } = await openPrompt();
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Get them back' })); });
    const email = await screen.findByPlaceholderText('you@example.com');
    pressAround(email);
    const dialogButton = screen.getAllByRole('button').find((b) => b.closest('.fixed') && b !== email)!;
    dialogButton.focus();
    pressAround(dialogButton);
    expect(shown()).toEqual([11]);
    expect(saveToDevice).not.toHaveBeenCalled();

    await act(async () => { fireEvent.keyDown(email, { key: 'Escape' }); });
    expect(screen.queryByPlaceholderText('you@example.com')).toBeNull();
    expect(onClose).not.toHaveBeenCalled();
  });
});
