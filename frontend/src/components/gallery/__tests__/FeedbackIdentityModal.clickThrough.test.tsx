/**
 * The name-and-e-mail prompt is rendered inside a photo tile in the masonry
 * layout. A click anywhere in it bubbled (through React's tree) to the tile
 * and opened the lightbox under the prompt (issue 2700).
 */
import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (k: string, d?: unknown) => (typeof d === 'string' ? d : k) }),
  initReactI18next: { type: '3rdParty', init: () => {} },
}));

import { FeedbackIdentityModal } from '../FeedbackIdentityModal';

describe('FeedbackIdentityModal inside a clickable tile', () => {
  it('keeps its clicks from reaching the tile', () => {
    const openLightbox = vi.fn();
    const onClose = vi.fn();
    render(
      <div onClick={openLightbox}>
        <FeedbackIdentityModal isOpen onClose={onClose} onSubmit={vi.fn()} feedbackType="like" />
      </div>,
    );
    fireEvent.click(screen.getByText('Your Information Required'));
    fireEvent.click(screen.getByPlaceholderText('Enter your name'));
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(openLightbox).not.toHaveBeenCalled();
  });
});
