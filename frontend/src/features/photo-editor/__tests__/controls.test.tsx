/**
 * The editor's slider row (issue 2619): keys, typing a value, the fill from
 * the origin, the reset, and the finer middle of the straighten slider.
 */
import React, { useState } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { EditSlider, Section, curvedScale } from '../controls';

vi.mock('react-i18next', async () => ({
  ...(await vi.importActual<typeof import('react-i18next')>('react-i18next')),
  useTranslation: () => ({
    t: (_key: string, fallback?: any) => (typeof fallback === 'string' ? fallback : String(fallback?.defaultValue ?? _key).replace(/\{\{(\w+)\}\}/g, (_: string, name: string) => String(fallback[name]))),
  }),
}));

type Props = Partial<React.ComponentProps<typeof EditSlider>>;
function Harness({ start = 0, onCommit = () => {}, ...props }: Props & { start?: number }) {
  const [value, setValue] = useState(start);
  return <EditSlider id="s" label="Exposure" value={value} min={-5} max={5} decimals={2} step={0.05} coarse={0.25} onChange={setValue} onCommit={onCommit} {...props} />;
}
const range = () => screen.getByRole('slider') as HTMLInputElement;
const shown = () => screen.getByRole('button', { name: /Exposure:/ });

describe('EditSlider keys', () => {
  it('steps by its own step, by the coarse one with Shift or Page keys, to the ends with Home and End', () => {
    render(<Harness />);
    fireEvent.keyDown(range(), { key: 'ArrowRight' });
    expect(shown()).toHaveTextContent('+0.05');
    fireEvent.keyDown(range(), { key: 'ArrowUp', shiftKey: true });
    expect(shown()).toHaveTextContent('+0.30');
    fireEvent.keyDown(range(), { key: 'PageDown' });
    fireEvent.keyDown(range(), { key: 'ArrowLeft' });
    expect(shown()).toHaveTextContent('0.00');
    fireEvent.keyDown(range(), { key: 'End' });
    expect(shown()).toHaveTextContent('+5.00');
    fireEvent.keyDown(range(), { key: 'Home' });
    expect(shown()).toHaveTextContent('-5.00');
  });

  it('leaves Ctrl/⌘ with an arrow to the editor (previous/next photo) and changes nothing', () => {
    const onCommit = vi.fn();
    render(<Harness onCommit={onCommit} />);
    for (const mod of [{ ctrlKey: true }, { metaKey: true }]) {
      for (const key of ['ArrowRight', 'ArrowLeft', 'ArrowUp', 'ArrowDown']) {
        // false: the default was prevented, so the browser does not step the range either.
        expect(fireEvent.keyDown(range(), { key, ...mod })).toBe(false);
        expect(shown()).toHaveTextContent('0.00');
      }
    }
  });

  it('ends a held key as one step of the history', () => {
    const onCommit = vi.fn();
    render(<Harness onCommit={onCommit} />);
    fireEvent.keyDown(range(), { key: 'ArrowRight' });
    fireEvent.keyDown(range(), { key: 'ArrowRight' });
    expect(onCommit).not.toHaveBeenCalled();
    fireEvent.keyUp(range(), { key: 'ArrowRight' });
    expect(onCommit).toHaveBeenCalledTimes(1);
  });
});

describe('EditSlider value', () => {
  it('is typed in: Enter takes it, kept inside the range and rounded', async () => {
    const onCommit = vi.fn();
    render(<Harness onCommit={onCommit} />);
    await userEvent.click(shown());
    const field = screen.getByRole('textbox', { name: 'Exposure' });
    await userEvent.clear(field);
    await userEvent.type(field, '1,236{Enter}');
    expect(shown()).toHaveTextContent('+1.24');
    expect(onCommit).toHaveBeenCalled();
    await userEvent.click(shown());
    await userEvent.clear(screen.getByRole('textbox', { name: 'Exposure' }));
    await userEvent.type(screen.getByRole('textbox', { name: 'Exposure' }), '99{Enter}');
    expect(shown()).toHaveTextContent('+5.00');
  });

  it('keeps the value on Escape and on something that is no number; Up and Down step while typing', async () => {
    render(<Harness start={1} />);
    await userEvent.click(shown());
    await userEvent.type(screen.getByRole('textbox', { name: 'Exposure' }), 'abc{Enter}');
    expect(shown()).toHaveTextContent('+1.00');
    await userEvent.click(shown());
    await userEvent.type(screen.getByRole('textbox', { name: 'Exposure' }), '{ArrowUp}{Shift>}{ArrowUp}{/Shift}{Enter}');
    expect(shown()).toHaveTextContent('+1.30');
    await userEvent.click(shown());
    await userEvent.type(screen.getByRole('textbox', { name: 'Exposure' }), '3{Escape}');
    expect(shown()).toHaveTextContent('+1.30');
  });

  it('shows no plus on a slider that only goes one way', () => {
    render(<Harness start={25} min={0} max={100} decimals={0} step={1} coarse={10} label="Sharpening" />);
    expect(screen.getByRole('button', { name: /Sharpening:/ })).toHaveTextContent(/^25$/);
  });

  it('goes back to its origin on a double click of the label, the value or the track', async () => {
    render(<Harness start={2} />);
    await userEvent.dblClick(screen.getByText('Exposure'));
    expect(shown()).toHaveTextContent('0.00');
    fireEvent.keyDown(range(), { key: 'End' });
    fireEvent.doubleClick(range());
    expect(shown()).toHaveTextContent('0.00');
    fireEvent.keyDown(range(), { key: 'End' });
    fireEvent.doubleClick(shown());
    expect(shown()).toHaveTextContent('0.00');
  });
});

describe('EditSlider track', () => {
  const fill = () => screen.getByTestId('slider-fill').style;

  it('fills from the middle on a slider that goes both ways: nothing at 0', () => {
    render(<Harness />);
    expect(fill().width).toBe('0%');
    fireEvent.keyDown(range(), { key: 'End' });
    expect(fill()).toMatchObject({ left: '50%', width: '50%' });
    fireEvent.keyDown(range(), { key: 'Home' });
    expect(fill()).toMatchObject({ left: '0%', width: '50%' });
  });

  it('fills from the left on a slider that only goes one way', () => {
    render(<Harness start={25} min={0} max={100} decimals={0} step={1} coarse={10} />);
    expect(fill()).toMatchObject({ left: '0%', width: '25%' });
  });
});

describe('curvedScale', () => {
  it('gives the common small angles half of the straighten track, and is its own inverse', () => {
    const scale = curvedScale(45, 10);
    expect(scale.toValue(0.5)).toBeCloseTo(10, 6);
    expect(scale.toValue(-0.5)).toBeCloseTo(-10, 6);
    expect(scale.toValue(1)).toBeCloseTo(45, 6);
    expect(scale.toValue(0)).toBe(0);
    for (const value of [-45, -10, -1, 0, 0.3, 7, 44]) expect(scale.toValue(scale.toPosition(value))).toBeCloseTo(value, 6);
    // The first degree gets far more of the track than a linear scale gives it.
    expect(scale.toPosition(1)).toBeGreaterThan(3 * (1 / 45));
  });
});

describe('Section', () => {
  it('offers a reset of its own while something in it is set', async () => {
    const onReset = vi.fn();
    const { rerender } = render(<Section title="Light" onReset={onReset} changed={false}>x</Section>);
    expect(screen.getByRole('button', { name: 'Reset Light' })).toBeDisabled();
    rerender(<Section title="Light" onReset={onReset} changed>x</Section>);
    await userEvent.click(screen.getByRole('button', { name: 'Reset Light' }));
    expect(onReset).toHaveBeenCalledTimes(1);
  });
});
