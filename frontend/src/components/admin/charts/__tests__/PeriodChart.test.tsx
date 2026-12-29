import { describe, expect, it } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { PeriodChart, axisTicks } from '../PeriodChart';

const chart = (props: Partial<React.ComponentProps<typeof PeriodChart>> = {}) => render(
  <PeriodChart
    labels={['Jan', 'Feb', 'Mar']}
    bars={[
      { key: 'a', label: 'Services', color: 'red', values: [100, 0, -40] },
      { key: 'b', label: 'Prints', color: 'blue', values: [50, 0, 0] },
    ]}
    target={{ label: 'Target', values: [120, 0, 90] }}
    shade={{ label: 'Holidays', values: [0, 1, 0] }}
    totalLabel="Revenue"
    format={(v) => `CHF ${v}`}
    formatTick={String}
    ariaLabel="Revenue by month"
    {...props}
  />,
);

describe('axisTicks', () => {
  it('uses round steps, spans the data and always holds 0', () => {
    expect(axisTicks(0, 950)).toEqual([0, 250, 500, 750, 1000]);
    const mixed = axisTicks(-300, 900);
    expect(mixed).toContain(0);
    expect(mixed[0]).toBeLessThanOrEqual(-300);
    expect(mixed[mixed.length - 1]).toBeGreaterThanOrEqual(900);
    expect(axisTicks(0, 0)).toEqual([0]);
  });
});

describe('PeriodChart', () => {
  it('draws only segments with a value, the targets and the holidays', () => {
    const { container } = chart();
    expect(container.querySelectorAll('path[data-series]')).toHaveLength(3);
    expect(screen.getAllByTestId('chart-target')).toHaveLength(2);
    expect(screen.getAllByTestId('chart-shade')).toHaveLength(1);
  });

  it('reads the periods out by keyboard, with the net total', () => {
    chart();
    const svg = screen.getByRole('application', { name: 'Revenue by month' });
    fireEvent.keyDown(svg, { key: 'ArrowRight' });
    expect(screen.getByRole('status')).toHaveTextContent('Jan');
    expect(screen.getByRole('status')).toHaveTextContent('CHF 150');
    expect(screen.getByRole('status')).toHaveTextContent('CHF 120');
    fireEvent.keyDown(svg, { key: 'ArrowRight' });
    expect(screen.getByRole('status')).toHaveTextContent('Holidays');
    fireEvent.keyDown(svg, { key: 'ArrowRight' });
    expect(screen.getByRole('status')).toHaveTextContent('CHF -40');
    fireEvent.keyDown(svg, { key: 'Escape' });
    expect(screen.getByRole('status')).toBeEmptyDOMElement();
  });

  it('survives a chart without any value', () => {
    const { container } = chart({ bars: [], target: undefined, shade: undefined });
    expect(container.innerHTML).not.toContain('NaN');
  });
});
