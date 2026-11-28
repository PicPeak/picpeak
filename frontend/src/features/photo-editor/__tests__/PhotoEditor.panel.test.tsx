/**
 * The adjustments panel through the editor (issue 2619): aspect chips,
 * resets of one group, values typed in.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { fireEvent, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { openEditor, resetEditorMocks } from './editorTestKit';

beforeEach(resetEditorMocks);

const chip = (name: string) => screen.getByRole('radio', { name });
const slider = (key: string) => screen.getByLabelText(`photoEditor.sliders.${key}`) as HTMLInputElement;

describe('aspect chips', () => {
  it('a chip crops and opens crop mode; clearing the crop puts the chips back to Free', async () => {
    await openEditor();
    await userEvent.click(chip('4:5'));
    expect(chip('4:5')).toHaveAttribute('aria-checked', 'true');
    expect(screen.getByRole('button', { name: 'Done' })).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Clear crop' }));
    expect(chip('4:5')).toHaveAttribute('aria-checked', 'false');
    expect(chip('Free')).toHaveAttribute('aria-checked', 'true');
  });

  it('does not keep a chip lit after a turn or a reset', async () => {
    await openEditor();
    await userEvent.click(chip('4:5'));
    await userEvent.click(screen.getByRole('button', { name: 'Rotate right' }));
    expect(chip('Free')).toHaveAttribute('aria-checked', 'true');
    await userEvent.click(chip('16:9'));
    fireEvent.keyDown(window, { key: 'R', shiftKey: true });
    expect(chip('Free')).toHaveAttribute('aria-checked', 'true');
  });

  it('swaps portrait and landscape with X and its button, the chip going with it', async () => {
    await openEditor();
    await userEvent.click(chip('4:5'));
    fireEvent.keyDown(window, { key: 'x' });
    expect(chip('5:4')).toHaveAttribute('aria-checked', 'true');
    await userEvent.click(screen.getByRole('button', { name: 'Swap portrait and landscape' }));
    expect(chip('4:5')).toHaveAttribute('aria-checked', 'true');
  });

  it('moves between the chips with the arrow keys, as a radio group does', async () => {
    await openEditor();
    chip('Free').focus();
    fireEvent.keyDown(chip('Free'), { key: 'ArrowRight' });
    expect(chip('Original')).toHaveAttribute('aria-checked', 'true');
    expect(document.activeElement).toBe(chip('Original'));
    fireEvent.keyDown(chip('Original'), { key: 'ArrowLeft' });
    expect(document.activeElement).toBe(chip('Free'));
    // Only the chosen chip is a tab stop.
    expect(chip('Free')).toHaveAttribute('tabindex', '0');
    expect(chip('4:5')).toHaveAttribute('tabindex', '-1');
  });
});

describe('resetting one group', () => {
  it('puts back Light and leaves Colour and the crop', async () => {
    await openEditor();
    fireEvent.change(slider('exposure'), { target: { value: '1' } });
    fireEvent.change(slider('temperature'), { target: { value: '30' } });
    await userEvent.click(chip('1:1'));
    expect(screen.getByRole('button', { name: 'Reset Detail' })).toBeDisabled();
    await userEvent.click(screen.getByRole('button', { name: 'Reset Light' }));
    expect(slider('exposure')).toHaveValue('0');
    expect(slider('temperature')).toHaveValue('30');
    expect(chip('1:1')).toHaveAttribute('aria-checked', 'true');
    await userEvent.click(screen.getByRole('button', { name: 'Reset Crop and rotate' }));
    expect(chip('Free')).toHaveAttribute('aria-checked', 'true');
    expect(slider('temperature')).toHaveValue('30');
  });
});

describe('typing a value', () => {
  it('sets the slider from the number typed', async () => {
    await openEditor();
    await userEvent.click(screen.getByRole('button', { name: /photoEditor.sliders.contrast:/ }));
    const field = screen.getByRole('textbox', { name: 'photoEditor.sliders.contrast' });
    await userEvent.clear(field);
    await userEvent.type(field, '-35{Enter}');
    expect(slider('contrast')).toHaveValue('-35');
    expect(screen.getByText('Not saved')).toBeInTheDocument();
  });
});

describe('the histogram', () => {
  const frames = async () => (await import('./editorTestKit')).lastFrame();

  it('shows the edited picture\'s levels and folds away', async () => {
    await openEditor();
    const graph = await screen.findByRole('img', { name: 'Histogram' });
    expect(graph.querySelectorAll('path')).toHaveLength(4);
    await userEvent.click(screen.getByRole('button', { name: 'Histogram' }));
    expect(screen.queryByRole('img', { name: 'Histogram' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Histogram' })).toHaveAttribute('aria-expanded', 'false');
  });

  it('shows clipped highlights and shadows on the preview with J, or one of them from its corner', async () => {
    await openEditor();
    expect((await frames()).clipping).toEqual({ highlights: false, shadows: false });
    fireEvent.keyDown(window, { key: 'j' });
    expect((await frames()).clipping).toEqual({ highlights: true, shadows: true });
    fireEvent.keyDown(window, { key: 'J' });
    expect((await frames()).clipping).toEqual({ highlights: false, shadows: false });
    await userEvent.click(screen.getByRole('button', { name: 'Show clipped highlights' }));
    expect((await frames()).clipping).toEqual({ highlights: true, shadows: false });
    expect(screen.getByRole('button', { name: 'Show clipped highlights' })).toHaveAttribute('aria-pressed', 'true');
    // Only the result is marked, never "before".
    fireEvent.keyDown(window, { key: 'y' });
    expect((await frames()).panes.map((p: any) => p.before)).toEqual([true, false]);
  });
});
