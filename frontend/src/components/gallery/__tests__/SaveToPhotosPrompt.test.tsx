/**
 * The "Save to Photos" prompt (issue 2787): shown when iOS refused the share
 * sheet because the tap had expired. Its button calls share() inside the
 * click; dismissing the sheet keeps the prompt; the other button and the
 * close resolve the request without sharing.
 */
import React from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { SaveToPhotosPrompt } from '../SaveToPhotosPrompt';
import { cancelShareTap, notifyShareTooLarge, requestShareTap } from '../../../services/shareTapPrompt';
import { toast } from 'react-toastify';

vi.mock('react-i18next', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react-i18next')>()),
  useTranslation: () => ({ t: (key: string, fallback?: unknown) => (typeof fallback === 'string' ? fallback : key), i18n: { language: 'en' } }),
}));

vi.mock('react-toastify', () => ({ toast: { info: vi.fn() } }));

const file = new File(['x'], 'a.jpg', { type: 'image/jpeg' });

beforeEach(() => {
  Object.defineProperty(navigator, 'share', { configurable: true, value: vi.fn(async () => undefined) });
});
afterEach(cleanup);

describe('SaveToPhotosPrompt', () => {
  it('answers fallback when it is not mounted', async () => {
    expect(await requestShareTap([file], 'zip')).toBe('fallback');
  });

  it('shares inside the click and resolves shared', async () => {
    render(<SaveToPhotosPrompt />);
    let result!: Promise<string>;
    act(() => { result = requestShareTap([file], 'zip'); });
    fireEvent.click(await screen.findByRole('button', { name: 'Save to Photos' }));
    // Called synchronously by the click handler.
    expect(navigator.share).toHaveBeenCalledWith({ files: [file] });
    expect(await result).toBe('shared');
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Save to Photos' })).toBeNull());
  });

  it('stays open when the share sheet is dismissed, and hands over the zip on request', async () => {
    vi.mocked(navigator.share).mockRejectedValueOnce(new DOMException('Cancelled', 'AbortError'));
    render(<SaveToPhotosPrompt />);
    let result!: Promise<string>;
    act(() => { result = requestShareTap([file], 'zip'); });
    fireEvent.click(await screen.findByRole('button', { name: 'Save to Photos' }));
    await waitFor(() => expect(navigator.share).toHaveBeenCalled());
    expect(screen.getByRole('button', { name: 'Save to Photos' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Download zip instead' }));
    expect(await result).toBe('fallback');
  });

  it('names the single file for a one-photo request', async () => {
    render(<SaveToPhotosPrompt />);
    act(() => { void requestShareTap([file], 'file'); });
    expect(await screen.findByRole('button', { name: 'Download file instead' })).toBeInTheDocument();
  });

  it('says why a selection too large for Photos comes as a zip', () => {
    render(<SaveToPhotosPrompt />);
    notifyShareTooLarge();
    expect(toast.info).toHaveBeenCalledWith(expect.stringContaining('over 30 MB'));
  });

  // Codex review.
  it('takes one tap while the share sheet opens, and no fallback meanwhile', async () => {
    let settle!: () => void;
    vi.mocked(navigator.share).mockReturnValueOnce(new Promise<void>((r) => { settle = r; }));
    render(<SaveToPhotosPrompt />);
    let result!: Promise<string>;
    act(() => { result = requestShareTap([file], 'zip'); });
    const save = await screen.findByRole('button', { name: 'Save to Photos' });
    fireEvent.click(save);
    fireEvent.click(save);
    expect(navigator.share).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('button', { name: 'Download zip instead' })).toBeDisabled();
    await act(async () => { settle(); });
    expect(await result).toBe('shared');
  });

  it('closes as dismissed when the gallery or its access changes', async () => {
    render(<SaveToPhotosPrompt />);
    let result!: Promise<string>;
    act(() => { result = requestShareTap([file], 'zip'); });
    await screen.findByRole('button', { name: 'Save to Photos' });
    act(() => cancelShareTap());
    expect(await result).toBe('dismissed');
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Save to Photos' })).toBeNull());
  });

  it('sits above the gallery bands and focuses Save to Photos', async () => {
    render(<SaveToPhotosPrompt />);
    act(() => { void requestShareTap([file], 'zip'); });
    const save = await screen.findByRole('button', { name: 'Save to Photos' });
    expect(save.closest('.fixed')?.className).toContain('z-[10000]');
    await waitFor(() => expect(document.activeElement).toBe(save));
  });

  // Codex review round 2.
  it('dismisses an open request when it unmounts', async () => {
    const { unmount } = render(<SaveToPhotosPrompt />);
    let result!: Promise<string>;
    act(() => { result = requestShareTap([file], 'file'); });
    await screen.findByRole('button', { name: 'Save to Photos' });
    unmount();
    expect(await result).toBe('dismissed');
  });

  it('lets a cancelled request\'s late share answer leave the next prompt alone', async () => {
    let settleFirst!: () => void;
    vi.mocked(navigator.share).mockReturnValueOnce(new Promise<void>((r) => { settleFirst = r; }));
    render(<SaveToPhotosPrompt />);
    act(() => { void requestShareTap([file], 'zip'); });
    fireEvent.click(await screen.findByRole('button', { name: 'Save to Photos' }));
    act(() => cancelShareTap());
    let second!: Promise<string>;
    act(() => { second = requestShareTap([file], 'file'); });
    expect(await screen.findByRole('button', { name: 'Download file instead' })).toBeInTheDocument();
    await act(async () => { settleFirst(); });
    // The second prompt is still there, and still unanswered.
    expect(screen.getByRole('button', { name: 'Download file instead' })).not.toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: 'Download file instead' }));
    expect(await second).toBe('fallback');
  });

  it('answers a request from a gallery the page has left without showing it', async () => {
    render(<SaveToPhotosPrompt />);
    const { shareGeneration } = await import('../../../services/shareTapPrompt');
    const startedIn = shareGeneration();
    act(() => cancelShareTap());
    let result!: Promise<string>;
    act(() => { result = requestShareTap([file], 'zip', undefined, startedIn); });
    expect(await result).toBe('dismissed');
    expect(screen.queryByRole('button', { name: 'Save to Photos' })).toBeNull();
  });

  // Codex review round 3.
  it('settles a request that arrives in the same update as the unmount', async () => {
    const { unmount } = render(<SaveToPhotosPrompt />);
    let result!: Promise<string>;
    act(() => {
      result = requestShareTap([file], 'zip');
      unmount();
    });
    expect(await result).toBe('dismissed');
  });
});
