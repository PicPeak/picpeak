/**
 * Arrange photos: the dialog loads the gallery in the photographer's order,
 * moves a photo, and saves exactly the new order (Save stays off until
 * something changed); it offers only the categories and folders that hold
 * photos here, since the category list also carries unused global ones. A
 * photo can be in several categories (issue 2742): a category held only as an
 * extra is offered, and the dialog says how many photos of the picked
 * category also show in another one, since they move there too. The
 * gallery's default sort changes only through the "show guests this order"
 * box (events.edit). A photo deleted meanwhile reloads the list and keeps
 * the order. Thumbnails load only when their tile comes into view.
 */
import React from 'react';
import { act, render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach } from 'vitest';

const getEventPhotos = vi.fn();
const savePhotoOrder = vi.fn();
vi.mock('../../../services/photos.service', () => ({
  photosService: {
    getEventPhotos: (...a: unknown[]) => getEventPhotos(...a),
    savePhotoOrder: (...a: unknown[]) => savePhotoOrder(...a),
  },
}));
vi.mock('../AdminAuthenticatedImage', () => ({
  AdminAuthenticatedImage: ({ alt }: { alt?: string }) => <img alt={alt} />,
}));
const { toast } = vi.hoisted(() => ({ toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn() } }));
vi.mock('react-toastify', () => ({ toast }));
// One stable t, like the real hook: a new one per render would re-run the
// load effect forever.
const { t } = vi.hoisted(() => ({
  t: (key: string, opts?: unknown) => {
    if (opts && typeof opts === 'object' && 'name' in opts) return `${key}:${(opts as { name: string }).name}`;
    if (opts && typeof opts === 'object' && 'count' in opts) return `${key}:${(opts as { count: number }).count}`;
    return key;
  },
}));
vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: () => {} },
  useTranslation: () => ({ t, i18n: { language: 'en' } }),
}));

import { PhotoArrangeModal } from '../PhotoArrangeModal';

const photo = (id: number, categoryId: number | null = null, extra: { category_ids?: number[]; folder_id?: number | null } = {}) => ({
  id, filename: `${id}.jpg`, original_filename: `IMG_${id}.jpg`, path: '', url: '',
  thumbnail_url: `/admin/photos/1/thumbnail/${id}`, type: 'individual', size: 1, uploaded_at: '2026-01-01',
  category_id: categoryId, ...extra,
});
const optionValues = () => within(screen.getByRole('combobox')).getAllByRole('option').map((o) => (o as HTMLOptionElement).value);

const order = () => within(screen.getByTestId('arrange-grid')).getAllByRole('img').map((i) => i.getAttribute('alt'));

const renderModal = (props: Partial<React.ComponentProps<typeof PhotoArrangeModal>> = {}) => render(
  <PhotoArrangeModal open eventId={7} categories={[]} onClose={() => {}} onSaved={() => {}} {...props} />,
);

describe('PhotoArrangeModal', () => {
  beforeEach(() => {
    getEventPhotos.mockReset().mockResolvedValue([photo(1), photo(2), photo(3)]);
    savePhotoOrder.mockReset().mockResolvedValue({ updated: 2, total: 3 });
  });

  it("loads the photographer's order and shows it", async () => {
    renderModal();
    await waitFor(() => expect(order()).toEqual(['IMG_1.jpg', 'IMG_2.jpg', 'IMG_3.jpg']));
    expect(getEventPhotos).toHaveBeenCalledWith(7, { sort: 'custom' });
  });

  it('moves a photo and saves exactly the new order', async () => {
    const onSaved = vi.fn();
    renderModal({ onSaved });
    await waitFor(() => expect(order()).toHaveLength(3));

    const save = screen.getByRole('button', { name: 'admin.photos.arrange.save' });
    expect(save).toBeDisabled();

    fireEvent.click(screen.getByRole('button', { name: 'admin.photos.arrange.later:IMG_1.jpg' }));
    expect(order()).toEqual(['IMG_2.jpg', 'IMG_1.jpg', 'IMG_3.jpg']);
    expect(save).toBeEnabled();

    fireEvent.click(save);
    await waitFor(() => expect(savePhotoOrder).toHaveBeenCalledWith(7, [2, 1, 3], false));
    await waitFor(() => expect(onSaved).toHaveBeenCalled());
    expect(save).toBeDisabled();
  });

  it('cannot move past the ends', async () => {
    renderModal();
    await waitFor(() => expect(order()).toHaveLength(3));
    expect(screen.getByRole('button', { name: 'admin.photos.arrange.earlier:IMG_1.jpg' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'admin.photos.arrange.later:IMG_3.jpg' })).toBeDisabled();
  });

  it('gives every photo a drag handle named after it', async () => {
    renderModal();
    await waitFor(() => expect(order()).toHaveLength(3));
    expect(screen.getByRole('button', { name: 'admin.photos.arrange.dragHandle:IMG_2.jpg' })).toBeInTheDocument();
  });

  it('offers only the categories that hold photos in this gallery', async () => {
    getEventPhotos.mockResolvedValue([photo(1, 12), photo(2, 12)]);
    renderModal({ categories: [{ id: 1, name: 'Ceremony' }, { id: 12, name: 'Ceremony' }, { id: 13, name: 'Reception' }] });
    await waitFor(() => expect(order()).toHaveLength(2));
    expect(optionValues()).toEqual(['', 'c12']);
  });

  it('loads one category when it is picked', async () => {
    getEventPhotos.mockResolvedValue([photo(1, 12), photo(2), photo(3)]);
    renderModal({ categories: [{ id: 12, name: 'Ceremony' }] });
    await waitFor(() => expect(order()).toHaveLength(3));
    fireEvent.change(screen.getByRole('combobox'), { target: { value: 'c12' } });
    await waitFor(() => expect(getEventPhotos).toHaveBeenLastCalledWith(7, { sort: 'custom', category_id: '12' }));
  });

  it('offers a category a photo is in only as an extra one', async () => {
    getEventPhotos.mockResolvedValue([photo(1, 12, { category_ids: [12, 13] }), photo(2, 12, { category_ids: [12] })]);
    renderModal({ categories: [{ id: 12, name: 'Ceremony' }, { id: 13, name: 'Reception' }, { id: 14, name: 'Unused' }] });
    await waitFor(() => expect(order()).toHaveLength(2));
    expect(optionValues()).toEqual(['', 'c12', 'c13']);
  });

  it('says how many photos of the picked category are in another one too', async () => {
    const all = [photo(1, 12, { category_ids: [12, 13] }), photo(2, 12, { category_ids: [12] }), photo(3, 13, { category_ids: [13] })];
    getEventPhotos.mockImplementation((_e: number, f: { category_id?: string }) => Promise.resolve(
      f.category_id ? all.filter((p) => p.category_ids!.includes(Number(f.category_id))) : all,
    ));
    renderModal({ categories: [{ id: 12, name: 'Ceremony' }, { id: 13, name: 'Reception' }] });
    await waitFor(() => expect(order()).toHaveLength(3));
    expect(screen.queryByText(/admin\.photos\.arrange\.shared/)).not.toBeInTheDocument();

    fireEvent.change(screen.getByRole('combobox'), { target: { value: 'c13' } });
    await waitFor(() => expect(order()).toEqual(['IMG_1.jpg', 'IMG_3.jpg']));
    expect(screen.getByText('admin.photos.arrange.shared:1')).toBeInTheDocument();
  });

  it('offers the folders that hold photos, by path, and loads one folder', async () => {
    getEventPhotos.mockResolvedValue([photo(1, null, { folder_id: 21 }), photo(2, null, { folder_id: null }), photo(3, null, { folder_id: 21 })]);
    renderModal({
      folders: [
        { id: 20, name: 'Day 1', parent_id: null },
        { id: 21, name: 'Portraits', parent_id: 20 },
        { id: 22, name: 'Empty', parent_id: null },
      ],
    });
    await waitFor(() => expect(order()).toHaveLength(3));
    expect(optionValues()).toEqual(['', 'froot', 'f21']);
    expect(screen.getByRole('option', { name: 'Day 1 / Portraits' })).toBeInTheDocument();

    fireEvent.change(screen.getByRole('combobox'), { target: { value: 'f21' } });
    await waitFor(() => expect(getEventPhotos).toHaveBeenLastCalledWith(7, { sort: 'custom', folder_id: 21 }));
    fireEvent.change(screen.getByRole('combobox'), { target: { value: 'froot' } });
    await waitFor(() => expect(getEventPhotos).toHaveBeenLastCalledWith(7, { sort: 'custom', folder_id: 'root' }));
  });

  describe('the "show guests this order by default" box', () => {
    const box = () => screen.queryByRole('checkbox', { name: 'admin.photos.arrange.makeDefault' }) as HTMLInputElement | null;
    const moveAndSave = async () => {
      await waitFor(() => expect(order()).toHaveLength(3));
      fireEvent.click(screen.getByRole('button', { name: 'admin.photos.arrange.later:IMG_1.jpg' }));
      fireEvent.click(screen.getByRole('button', { name: 'admin.photos.arrange.save' }));
    };

    it('starts ticked while the default is untouched, and saves with it', async () => {
      const onSaved = vi.fn();
      savePhotoOrder.mockResolvedValue({ updated: 2, total: 3, default_photo_sort: 'custom_asc', defaultChanged: true });
      renderModal({ canChangeDefault: true, defaultSort: 'upload_date_desc', onSaved });
      await moveAndSave();
      expect(box()?.checked).toBe(true);
      await waitFor(() => expect(savePhotoOrder).toHaveBeenCalledWith(7, [2, 1, 3], true));
      await waitFor(() => expect(onSaved).toHaveBeenCalledWith(expect.objectContaining({ defaultChanged: true })));
    });

    it('starts unticked when the photographer chose another default', async () => {
      renderModal({ canChangeDefault: true, defaultSort: 'capture_date_asc' });
      await waitFor(() => expect(box()).not.toBeNull());
      expect(box()?.checked).toBe(false);
      await moveAndSave();
      await waitFor(() => expect(savePhotoOrder).toHaveBeenCalledWith(7, [2, 1, 3], false));
    });

    it('can be unticked', async () => {
      renderModal({ canChangeDefault: true });
      await waitFor(() => expect(box()?.checked).toBe(true));
      fireEvent.click(box() as HTMLInputElement);
      await moveAndSave();
      await waitFor(() => expect(savePhotoOrder).toHaveBeenCalledWith(7, [2, 1, 3], false));
    });

    it("is hidden without events.edit, and once it is the default", async () => {
      const { unmount } = renderModal({ defaultSort: 'upload_date_desc' });
      await waitFor(() => expect(order()).toHaveLength(3));
      expect(box()).toBeNull();
      unmount();
      renderModal({ canChangeDefault: true, defaultSort: 'custom_asc' });
      await waitFor(() => expect(order()).toHaveLength(3));
      expect(box()).toBeNull();
    });
  });

  it('a photo deleted meanwhile: reloads, keeps the order of the rest, and stays unsaved', async () => {
    savePhotoOrder.mockRejectedValue({ response: { status: 400, data: { code: 'PHOTOS_NOT_IN_GALLERY', photoIds: [1] } } });
    renderModal();
    await waitFor(() => expect(order()).toHaveLength(3));
    fireEvent.click(screen.getByRole('button', { name: 'admin.photos.arrange.earlier:IMG_3.jpg' }));
    expect(order()).toEqual(['IMG_1.jpg', 'IMG_3.jpg', 'IMG_2.jpg']);
    getEventPhotos.mockResolvedValue([photo(2), photo(3), photo(4)]);
    fireEvent.click(screen.getByRole('button', { name: 'admin.photos.arrange.save' }));
    await waitFor(() => expect(order()).toEqual(['IMG_3.jpg', 'IMG_2.jpg', 'IMG_4.jpg']));
    expect(toast.warning).toHaveBeenCalledWith('admin.photos.arrange.changed');
    expect(screen.getByRole('button', { name: 'admin.photos.arrange.save' })).toBeEnabled();
  });

  it("shows the server's reason when a save fails otherwise", async () => {
    savePhotoOrder.mockRejectedValue({ response: { status: 400, data: { error: 'photo ids repeat' } } });
    renderModal();
    await waitFor(() => expect(order()).toHaveLength(3));
    fireEvent.click(screen.getByRole('button', { name: 'admin.photos.arrange.later:IMG_1.jpg' }));
    fireEvent.click(screen.getByRole('button', { name: 'admin.photos.arrange.save' }));
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('admin.photos.arrange.saveFailed: photo ids repeat'));
  });

  it('fetches a thumbnail only once its tile comes into view', async () => {
    const observed: Array<{ el: Element; fire: () => void }> = [];
    class FakeObserver {
      cb: IntersectionObserverCallback;
      constructor(cb: IntersectionObserverCallback) { this.cb = cb; }
      observe(el: Element) {
        observed.push({ el, fire: () => this.cb([{ isIntersecting: true, target: el } as IntersectionObserverEntry], this as unknown as IntersectionObserver) });
      }
      disconnect() {}
      unobserve() {}
      takeRecords() { return []; }
    }
    vi.stubGlobal('IntersectionObserver', FakeObserver);
    try {
      renderModal();
      await waitFor(() => expect(screen.getAllByTestId('arrange-thumb-pending')).toHaveLength(3));
      expect(within(screen.getByTestId('arrange-grid')).queryAllByRole('img')).toHaveLength(0);
      act(() => observed[1].fire());
      expect(order()).toEqual(['IMG_2.jpg']);
      expect(screen.getAllByTestId('arrange-thumb-pending')).toHaveLength(2);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
