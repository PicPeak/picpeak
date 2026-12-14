/**
 * Bulk categories with several categories per photo (issue 2742): besides
 * replacing them, the dialog adds or removes one category and keeps the
 * others. Add and remove need a category; "Uncategorized" is not offered.
 */
import React from 'react';
import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';

import { BulkCategoryModal } from '../BulkCategoryModal';

vi.mock('react-i18next', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react-i18next')>()),
  useTranslation: () => ({
    t: (key: string, fallback?: unknown) => (typeof fallback === 'string' ? fallback : key),
    i18n: { language: 'en' },
  }),
}));

const categories = [{ id: 1, name: 'Party' }, { id: 2, name: 'Food' }, { id: 3, name: 'Friday', is_folder: true }];
const show = (allowAddRemove: boolean) => {
  const onConfirm = vi.fn().mockResolvedValue(undefined);
  render(<BulkCategoryModal isOpen onClose={vi.fn()} onConfirm={onConfirm} photoCount={3}
    categories={categories} isLoading={false} allowAddRemove={allowAddRemove} />);
  return onConfirm;
};

describe('BulkCategoryModal modes', () => {
  it('offers only replacing without several categories per photo', () => {
    const onConfirm = show(false);
    expect(screen.queryByRole('radio')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Move Photos' }));
    expect(onConfirm).toHaveBeenCalledWith(null, 'set');
  });

  it('adds a category, preselecting the first and without Uncategorized', () => {
    const onConfirm = show(true);
    fireEvent.click(screen.getByRole('radio', { name: 'Add a category' }));
    const select = screen.getByLabelText('Select category') as HTMLSelectElement;
    expect([...select.options].map((o) => o.textContent)).toEqual(['Party', 'Food']);
    fireEvent.change(select, { target: { value: '2' } });
    fireEvent.click(screen.getByRole('button', { name: 'Add category' }));
    expect(onConfirm).toHaveBeenCalledWith(2, 'add');
  });

  it('removes a category', () => {
    const onConfirm = show(true);
    fireEvent.click(screen.getByRole('radio', { name: 'Remove a category' }));
    fireEvent.click(screen.getByRole('button', { name: 'Remove category' }));
    expect(onConfirm).toHaveBeenCalledWith(1, 'remove');
  });
});
