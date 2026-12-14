/**
 * Uploads with several categories (issue 2742): category_ids rides along with
 * category_id (the first) on the chunked body and the multipart form, only
 * when there is more than one.
 */
import { describe, expect, it } from 'vitest';
import { appendUploadPlacement, uploadPlacementBody } from '../photos.service';

describe('upload placement with several categories', () => {
  it('sends category_ids beside category_id when there are several', () => {
    expect(uploadPlacementBody({ categoryId: 3, categoryIds: [3, 5] })).toEqual({ category_id: 3, category_ids: [3, 5] });
    const form = new FormData();
    appendUploadPlacement(form, { categoryId: 3, categoryIds: [3, 5] });
    expect(form.get('category_id')).toBe('3');
    expect(form.get('category_ids')).toBe('[3,5]');
  });

  it('sends category_id alone for one category', () => {
    expect(uploadPlacementBody({ categoryId: 3, categoryIds: [3] })).toEqual({ category_id: 3 });
    const form = new FormData();
    appendUploadPlacement(form, { categoryId: 3 });
    expect(form.get('category_ids')).toBeNull();
  });
});
