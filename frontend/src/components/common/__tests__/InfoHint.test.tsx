import { expect, it } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { InfoHint } from '../InfoHint';

it('opens on tap and closes on a second tap, Escape or a click outside', () => {
  render(<InfoHint text="Why" />);
  const button = screen.getByRole('button', { name: 'Why' });
  fireEvent.click(button);
  expect(button).toHaveClass('is-open');
  fireEvent.click(button);
  expect(button).not.toHaveClass('is-open');
  fireEvent.click(button);
  fireEvent.keyDown(button, { key: 'Escape' });
  expect(button).not.toHaveClass('is-open');
  fireEvent.click(button);
  fireEvent.mouseDown(document.body);
  expect(button).not.toHaveClass('is-open');
});
