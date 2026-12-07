/**
 * "Photographer's order" in the gallery sort menu: offered only where the
 * gallery has an arrangement, and without the direction buttons (a hand-made
 * order has one direction).
 */
import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import { GallerySortMenu } from '../GallerySortMenu';

vi.mock('react-i18next', async () => {
  const actual = await vi.importActual<typeof import('react-i18next')>('react-i18next');
  return {
    ...actual,
    useTranslation: () => ({
      t: (key: string, fallback?: unknown) => (typeof fallback === 'string' ? fallback : key),
      i18n: { language: 'en' },
    }),
  };
});

const open = () => fireEvent.click(screen.getAllByRole('button')[0]);

describe("GallerySortMenu photographer's order", () => {
  it('is not offered without an arrangement', () => {
    render(<GallerySortMenu sortBy="date" onSortChange={vi.fn()} onSortDescChange={vi.fn()} />);
    open();
    expect(screen.queryByText("Photographer's order")).toBeNull();
  });

  it('is offered first where the gallery has one, and picks the custom sort', () => {
    const onSortChange = vi.fn();
    render(<GallerySortMenu sortBy="date" onSortChange={onSortChange} onSortDescChange={vi.fn()} showCustomOrder />);
    open();
    const options = screen.getAllByRole('button').slice(1).map((b) => b.textContent);
    expect(options[0]).toBe("Photographer's order");
    fireEvent.click(screen.getByText("Photographer's order"));
    expect(onSortChange).toHaveBeenCalledWith('custom');
  });

  it('names the button and hides the direction while it is applied', () => {
    render(<GallerySortMenu sortBy="custom" onSortChange={vi.fn()} onSortDescChange={vi.fn()} showCustomOrder />);
    expect(screen.getByRole('button', { name: "Photographer's order" })).toBeInTheDocument();
    open();
    expect(screen.queryByText('Sort ascending')).toBeNull();
    expect(screen.queryByText('Sort descending')).toBeNull();
  });
});
