/**
 * Modal and the confirm dialog while an element that holds dialogs fills
 * the screen (the photo editor, issue 2619), and unchanged everywhere else.
 *
 *  - The Escape with which the browser leaves fullscreen is the browser's:
 *    it dismisses and cancels nothing, neither while the host is in
 *    fullscreen nor in the moment after it left.
 *  - A dialog opened in the host stays where it is when fullscreen ends:
 *    the same buttons, the focus where it was.
 */
import { useState } from 'react';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ConfirmDialogProvider, useConfirm } from '../ConfirmDialog';
import { Modal } from '../Modal';
import { escapeIsBrowsers, setFullscreenDialogHost } from '../../../utils/fullscreenHost';

vi.mock('react-i18next', async () => {
  const actual = await vi.importActual<typeof import('react-i18next')>('react-i18next');
  return { ...actual, useTranslation: () => ({ t: (key: string, fallback?: unknown) => (typeof fallback === 'string' ? fallback : key) }) };
});

let fullscreenElement: Element | null = null;
const fullscreen = (element: Element | null) => {
  fullscreenElement = element;
  act(() => { document.dispatchEvent(new Event('fullscreenchange')); });
};
// The grace after leaving fullscreen is over.
const later = () => new Promise((resolve) => setTimeout(resolve, 600));
const escape = (target: Window | Document = window) => fireEvent.keyDown(target === window ? document.body : target, { key: 'Escape' });

let host: HTMLDivElement;
beforeEach(() => {
  fullscreenElement = null;
  Object.defineProperty(document, 'fullscreenElement', { configurable: true, get: () => fullscreenElement });
  host = document.createElement('div');
  document.body.appendChild(host);
});
afterEach(() => {
  setFullscreenDialogHost(null);
  host.remove();
});

const answers: boolean[] = [];
const Asker = () => {
  const confirm = useConfirm();
  return (
    <button onClick={() => { void confirm({ title: 'Develop them all?', message: 'This takes a while.', confirmLabel: 'Develop' }).then((ok) => answers.push(ok)); }}>ask</button>
  );
};
const openConfirm = () => {
  answers.length = 0;
  const view = render(<ConfirmDialogProvider><Asker /></ConfirmDialogProvider>);
  fireEvent.click(screen.getByRole('button', { name: 'ask' }));
  return view;
};

describe('the Escape that leaves fullscreen', () => {
  it('cancels no confirmation while its host fills the screen, nor just after', async () => {
    setFullscreenDialogHost(host);
    fullscreen(host);
    openConfirm();
    expect(escapeIsBrowsers()).toBe(true);
    escape();
    expect(screen.getByText('Develop them all?')).toBeInTheDocument();
    // The browser left fullscreen first and delivers the key then.
    fullscreen(null);
    escape();
    expect(screen.getByText('Develop them all?')).toBeInTheDocument();
    expect(answers).toEqual([]);
    // A later Escape is the dialog's again.
    await later();
    escape();
    expect(screen.queryByText('Develop them all?')).toBeNull();
    await act(async () => {});
    expect(answers).toEqual([false]);
  });

  it('dismisses no Modal while its host fills the screen, nor just after', async () => {
    const onClose = vi.fn();
    setFullscreenDialogHost(host);
    fullscreen(host);
    render(<Modal open onClose={onClose} title="Copy settings to photos"><p>body</p></Modal>);
    fireEvent.keyDown(document, { key: 'Escape' });
    fullscreen(null);
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(onClose).not.toHaveBeenCalled();
    await later();
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('is the dialog\'s as always when nothing that holds dialogs fills the screen', () => {
    const onClose = vi.fn();
    // No host at all (every page but the photo editor).
    expect(escapeIsBrowsers()).toBe(false);
    const modal = render(<Modal open onClose={onClose} title="Any dialog"><p>body</p></Modal>);
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(onClose).toHaveBeenCalledTimes(1);
    modal.unmount();
    openConfirm();
    escape();
    expect(screen.queryByText('Develop them all?')).toBeNull();
  });

  it('is the dialog\'s as always while something else fills the screen (a video), and while the host is merely open', () => {
    const onClose = vi.fn();
    const video = document.createElement('video');
    document.body.appendChild(video);
    try {
      setFullscreenDialogHost(host);
      fullscreen(video);
      expect(escapeIsBrowsers()).toBe(false);
      render(<Modal open onClose={onClose} title="Any dialog"><p>body</p></Modal>);
      fireEvent.keyDown(document, { key: 'Escape' });
      expect(onClose).toHaveBeenCalledTimes(1);
      fullscreen(null);
      fireEvent.keyDown(document, { key: 'Escape' });
      expect(onClose).toHaveBeenCalledTimes(2);
    } finally {
      video.remove();
    }
  });
});

describe('a dialog open while fullscreen ends', () => {
  it('keeps the confirmation where it is: the same buttons, the focus on Cancel, and Enter confirms nothing', async () => {
    setFullscreenDialogHost(host);
    fullscreen(host);
    const view = openConfirm();
    const cancel = screen.getByRole('button', { name: 'Cancel' });
    expect(host.contains(cancel)).toBe(true);
    expect(document.activeElement).toBe(cancel);
    // The browser's own control leaves fullscreen; the page renders again, the dialog's provider with it.
    fullscreen(null);
    view.rerender(<ConfirmDialogProvider><Asker /></ConfirmDialogProvider>);
    expect(screen.getByRole('button', { name: 'Cancel' })).toBe(cancel);
    expect(document.activeElement).toBe(cancel);
    fireEvent.keyDown(document.activeElement!, { key: 'Enter' });
    await act(async () => {});
    expect(answers).not.toContain(true);
    expect(screen.getByText('Develop them all?')).toBeInTheDocument();
  });

  it('keeps a Modal in the host it opened in', () => {
    const Page = () => {
      const [, again] = useState(0);
      return (
        <>
          <button onClick={() => again((n) => n + 1)}>render again</button>
          <Modal open onClose={() => {}} title="Copy settings to photos"><input aria-label="name" /></Modal>
        </>
      );
    };
    setFullscreenDialogHost(host);
    fullscreen(host);
    render(<Page />);
    const field = screen.getByLabelText('name');
    expect(host.contains(field)).toBe(true);
    fullscreen(null);
    fireEvent.click(screen.getByRole('button', { name: 'render again' }));
    expect(screen.getByLabelText('name')).toBe(field);
    expect(host.contains(field)).toBe(true);
  });

  it('opens in the page as always when nothing that holds dialogs fills the screen', () => {
    setFullscreenDialogHost(host);
    render(<Modal open onClose={() => {}} title="Any dialog"><input aria-label="name" /></Modal>);
    expect(host.contains(screen.getByLabelText('name'))).toBe(false);
    openConfirm();
    expect(host.contains(screen.getByText('Develop them all?'))).toBe(false);
  });
});
