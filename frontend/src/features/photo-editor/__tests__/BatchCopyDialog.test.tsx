/**
 * Copying an edit to other photos (issue 2619).
 */
import React from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { resetEditorMocks, service } from './editorTestKit';
import { BatchCopyDialog } from '../BatchCopyDialog';
import { DEFAULT_PARAMS } from '../editMath';

// Tiles report themselves to an observer; tests say which came into view.
const watched = new Map<Element, (entries: Array<{ target: Element; isIntersecting: boolean }>) => void>();
const seen = (target: Element) => watched.get(target)?.([{ target, isIntersecting: true }]);
beforeEach(() => {
  resetEditorMocks();
  watched.clear();
  (globalThis as any).IntersectionObserver = class {
    private readonly mine: Element[] = [];
    constructor(private readonly callback: (entries: Array<{ target: Element; isIntersecting: boolean }>) => void) {}
    observe(target: Element) { this.mine.push(target); watched.set(target, this.callback); }
    disconnect() { for (const target of this.mine) watched.delete(target); }
  };
});

const params = { ...DEFAULT_PARAMS, exposure: 1 };
const rows = (count: number, extra: (i: number) => object = () => ({})) => (
  Array.from({ length: count }, (_, i) => ({ id: i + 10, filename: `x${i}.jpg`, media_type: 'image', thumbnail_url: `/t/${i}`, ...extra(i) })) as any
);
const open = (photos: any, props: Partial<React.ComponentProps<typeof BatchCopyDialog>> = {}) => {
  const onClose = vi.fn();
  const onQueued = vi.fn();
  render(<BatchCopyDialog open onClose={onClose} eventId={1} photos={photos} sourceId={1} params={params} onQueued={onQueued} {...props} />);
  return { onClose, onQueued };
};

describe('BatchCopyDialog', () => {
  it('sends more than a request takes in parts and adds up the result', async () => {
    service.copyTo.mockImplementation(async (_e: number, ids: number[]) => ({ queued: ids.length, skipped: [] }));
    const { onQueued } = open(rows(1500));
    await userEvent.click(screen.getByRole('button', { name: 'Select all' }));
    await userEvent.click(screen.getByRole('button', { name: /Copy to 1500 photos/ }));
    await waitFor(() => expect(onQueued).toHaveBeenCalled());
    expect(service.copyTo.mock.calls.map((call) => call[1].length)).toEqual([1000, 500]);
    expect(onQueued.mock.calls[0][0]).toHaveLength(1500);
  // 1500 tiles take longer than the default 5 s in a loaded full run.
  }, 30000);

  it('loads a thumbnail only once its tile comes into view', async () => {
    open(rows(40));
    expect(screen.queryAllByTestId('thumbnail')).toHaveLength(0);
    const tiles = screen.getAllByRole('button', { name: /^x\d+\.jpg/ });
    // The thumbnail inside a tile is what is watched.
    act(() => { seen(tiles[0].firstElementChild!); seen(tiles[3].firstElementChild!); });
    expect(screen.getAllByTestId('thumbnail')).toHaveLength(2);
  });

  it('marks the photos that already have an edit, and says that theirs is replaced', async () => {
    open(rows(4, (i) => ({ edited: i < 2 })));
    expect(screen.getAllByText('Edited')).toHaveLength(2);
    expect(screen.queryByText(/already have an edit/)).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: /^x0\.jpg/ }));
    await userEvent.click(screen.getByRole('button', { name: /^x3\.jpg/ }));
    expect(screen.getByText(/^1 of the chosen photos already ha(s|ve) an edit/)).toBeInTheDocument();
  });

  it('cannot be left while a copy is on its way', async () => {
    let finish: (value: unknown) => void = () => {};
    service.copyTo.mockImplementation(() => new Promise((resolve) => { finish = resolve; }));
    const { onClose } = open(rows(3));
    await userEvent.click(screen.getByRole('button', { name: 'Select all' }));
    await userEvent.click(screen.getByRole('button', { name: /Copy to 3 photos/ }));
    expect(screen.getByRole('button', { name: 'Cancel' })).toBeDisabled();
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(onClose).not.toHaveBeenCalled();
    await act(async () => { finish({ queued: 3, skipped: [] }); });
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
  });
});

describe('the masks and the retouch as parts (round 5)', () => {
  it('offers them off by default and sends them only when ticked, with what they mean', async () => {
    service.copyTo.mockImplementation(async (_e: number, ids: number[]) => ({ queued: ids.length, skipped: [] }));
    open(rows(2));
    const masks = screen.getByRole('checkbox', { name: 'Masks' });
    const retouch = screen.getByRole('checkbox', { name: 'Spot removal and red eye' });
    expect(masks).not.toBeChecked();
    expect(retouch).not.toBeChecked();
    await userEvent.click(masks);
    await userEvent.click(retouch);
    expect(screen.getByText(/the same place in each photo, not on the same subject/)).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Select all' }));
    await userEvent.click(screen.getByRole('button', { name: /Copy to 2 photos/ }));
    await waitFor(() => expect(service.copyTo).toHaveBeenCalledWith(1, [10, 11], params, ['tone', 'masks', 'retouch']));
  });
});
