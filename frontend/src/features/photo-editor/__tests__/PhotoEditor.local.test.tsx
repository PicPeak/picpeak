/**
 * The editor's local tools (issue 2619, round 5): masks (brush, linear and
 * radial gradients) with their own sliders, spot removal and red-eye, from
 * the panel and the stage, with their keys, the overlay, undo and save.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { Modal } from '../../../components/common';
import userEvent from '@testing-library/user-event';
import { lastFrame, openEditor, resetEditorMocks, service, state, toast } from './editorTestKit';

beforeEach(resetEditorMocks);

const key = (init: KeyboardEventInit) => fireEvent.keyDown(window, init);
const overlay = () => screen.getByTestId('local-overlay');
// jsdom's PointerEvent carries no coordinates: mouse events of the pointer's names, as the crop frame's tests send.
const pointer = (target: EventTarget, type: string, x: number, y: number, init: MouseEventInit = {}) => fireEvent(
  target as Element, new MouseEvent(type, { bubbles: true, cancelable: true, clientX: x, clientY: y, button: 0, buttons: 1, ...init }),
);
// A drag over the picture, in the overlay's own pixels (jsdom lays nothing out: the overlay starts at 0, 0).
const drag = (points: Array<[number, number]>, init: MouseEventInit = {}, target: Element = overlay()) => {
  const [first, ...rest] = points;
  pointer(target, 'pointerdown', first[0], first[1], init);
  for (const [x, y] of rest) pointer(window, 'pointermove', x, y, init);
  const last = points[points.length - 1];
  pointer(window, 'pointerup', last[0], last[1], init);
};
const jpeg = (id: number, params: unknown = null) => ({ ...state(id, params), raw: false });
const saved = () => service.save.mock.calls[service.save.mock.calls.length - 1][2];

describe('masks', () => {
  beforeEach(() => {
    service.get.mockImplementation(async (_e: number, id: number) => jpeg(id));
    service.save.mockImplementation(async (_e: number, id: number, params: any) => jpeg(id, params));
  });

  it('draws a linear gradient with M, gives it sliders of its own, and saves it in the source frame', async () => {
    await openEditor();
    key({ key: 'm' });
    expect(screen.getByRole('button', { name: 'Linear gradient' })).toHaveAttribute('aria-pressed', 'true');
    drag([[100, 50], [100, 120], [100, 200]]);
    expect(await screen.findByRole('button', { name: 'Linear gradient 1', pressed: true })).toBeInTheDocument();
    expect(screen.getByTestId('linear-handles')).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('photoEditor.sliders.exposure', { selector: '#photo-edit-mask-exposure' }), { target: { value: '-1.5' } });
    // The overlay comes on with a new mask; O takes it away.
    expect(lastFrame().overlay).toBe(0);
    key({ key: 'o' });
    expect(lastFrame().overlay).toBeNull();
    key({ key: 's', ctrlKey: true });
    await waitFor(() => expect(service.save).toHaveBeenCalled());
    const [mask] = saved().masks;
    expect(mask).toMatchObject({ kind: 'linear', name: 'Linear gradient 1', amount: 100, adjust: expect.objectContaining({ exposure: -1.5 }) });
    // Fractions of the source: the picture is drawn whole, so the drag maps straight.
    expect(mask.linear.x1).toBeCloseTo(mask.linear.x2, 3);
    expect(mask.linear.y2).toBeGreaterThan(mask.linear.y1);
  });

  it('paints brush strokes with K (Shift: a straight line), each stroke one step of undo', async () => {
    await openEditor();
    key({ key: 'k' });
    // Size in per cent of the long side: 6 % is 0.06.
    fireEvent.change(screen.getByLabelText('Size', { selector: '#photo-edit-brush-size' }), { target: { value: '6' } });
    pointer(overlay(), 'pointermove', 60, 60);
    expect(screen.getByTestId('brush-cursor')).toBeInTheDocument();
    drag([[50, 50], [80, 60], [120, 70], [160, 90]]);
    drag([[50, 200], [90, 210], [300, 260]], { shiftKey: true });
    expect(screen.getByRole('button', { name: 'Brush 1', pressed: true })).toBeInTheDocument();
    key({ key: 'z', ctrlKey: true });
    key({ key: 's', ctrlKey: true });
    await waitFor(() => expect(service.save).toHaveBeenCalled());
    const strokes = saved().masks[0].strokes;
    expect(strokes).toHaveLength(1);
    expect(strokes[0].radius).toBe(0.06);
    expect(strokes[0].points.length).toBeGreaterThan(4);
    key({ key: 'z', ctrlKey: true, shiftKey: true });
    key({ key: 's', ctrlKey: true });
    await waitFor(() => expect(service.save).toHaveBeenCalledTimes(2));
    // The straight line keeps its two ends only.
    expect(saved().masks[0].strokes[1].points).toHaveLength(4);
  });

  it('draws a radial gradient with Shift+M; the list renames, hides, inverts, duplicates and deletes', async () => {
    await openEditor();
    key({ key: 'M', shiftKey: true });
    drag([[200, 150], [240, 150], [260, 150]]);
    expect(screen.getByTestId('radial-handles')).toBeInTheDocument();
    const list = screen.getByRole('list', { name: 'Masks of this photo' });
    await userEvent.click(within(list).getByRole('button', { name: 'Rename Radial gradient 1' }));
    const field = screen.getByRole('textbox', { name: 'New name for Radial gradient 1' });
    await userEvent.clear(field);
    await userEvent.type(field, 'Face{Enter}');
    await userEvent.click(within(list).getByRole('button', { name: 'Hide Face' }));
    await userEvent.click(within(list).getByRole('button', { name: 'Invert Face' }));
    await userEvent.click(within(list).getByRole('button', { name: 'Duplicate Face' }));
    expect(within(list).getAllByRole('listitem')).toHaveLength(2);
    await userEvent.click(within(list).getByRole('button', { name: 'Delete Face copy' }));
    key({ key: 's', ctrlKey: true });
    await waitFor(() => expect(service.save).toHaveBeenCalled());
    expect(saved().masks).toEqual([expect.objectContaining({ name: 'Face', kind: 'radial', hidden: true, invert: true, radial: expect.objectContaining({ angle: 0, feather: 50 }) })]);
    expect(saved().masks[0].radial.rx).toBeGreaterThan(0.05);
  });
});

describe('spot removal and red-eye', () => {
  beforeEach(() => {
    service.get.mockImplementation(async (_e: number, id: number) => jpeg(id));
    service.save.mockImplementation(async (_e: number, id: number, params: any) => jpeg(id, params));
  });

  it('adds a spot with Q and a click, picks its source, lets it be dragged elsewhere and deleted', async () => {
    await openEditor();
    key({ key: 'q' });
    // Its cursor shows the size a new spot takes, as the brush's does (round 5b).
    pointer(overlay(), 'pointermove', 150, 150);
    expect(screen.getByTestId('spot-cursor').querySelector('circle')!.getAttribute('r')).not.toBe('0');
    drag([[150, 150]]);
    expect(await screen.findByTestId('spot-0')).toBeInTheDocument();
    expect(screen.getByTestId('spot-source-0')).toBeInTheDocument();
    key({ key: 's', ctrlKey: true });
    await waitFor(() => expect(service.save).toHaveBeenCalled());
    const [spot] = saved().spots;
    expect(spot).toMatchObject({ kind: 'heal', points: [expect.any(Number), expect.any(Number)], radius: 0.015, feather: 25, opacity: 100 });
    expect(Math.abs(spot.dx) + Math.abs(spot.dy)).toBeGreaterThan(0);
    // The source dragged: one step.
    drag([[200, 150], [260, 170]], {}, screen.getByTestId('spot-source-0'));
    await userEvent.click(screen.getByRole('radio', { name: 'Clone' }));
    key({ key: 's', ctrlKey: true });
    await waitFor(() => expect(service.save).toHaveBeenCalledTimes(2));
    expect(saved().spots[0].kind).toBe('clone');
    expect(saved().spots[0].dx).not.toBe(spot.dx);
    key({ key: 'Delete' });
    expect(screen.queryByTestId('spot-0')).toBeNull();
    // A new spot is picked: Escape lets it go (the sliders then set what the next one takes), a second Escape puts the tool away.
    drag([[100, 100]]);
    key({ key: 'Escape' });
    fireEvent.change(screen.getByLabelText('Size', { selector: '#photo-edit-spot-size' }), { target: { value: '3' } });
    drag([[300, 100]]);
    key({ key: 's', ctrlKey: true });
    await waitFor(() => expect(service.save).toHaveBeenCalledTimes(3));
    expect(saved().spots.map((s: { radius: number }) => s.radius)).toEqual([0.015, 0.03]);
    key({ key: 'Escape' });
    key({ key: 'Escape' });
    expect(screen.queryByTestId('local-overlay')).toBeNull();
  });

  it('leaves the picked spot or eye alone while a dialog is on top: Delete there is the dialog\'s (Codex round 64)', async () => {
    await openEditor();
    key({ key: 'q' });
    drag([[150, 150]]);
    expect(await screen.findByTestId('spot-0')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Red eye' }));
    drag([[400, 100], [410, 100]]);
    expect(screen.getByTestId('eye-0')).toBeInTheDocument();
    const onTop = render(<Modal open onClose={() => {}} title="On top"><button type="button">Fine</button></Modal>);
    const button = screen.getByRole('button', { name: 'Fine' });
    button.focus();
    fireEvent.keyDown(button, { key: 'Delete' });
    fireEvent.keyDown(button, { key: 'Backspace' });
    expect(screen.getByTestId('eye-0')).toBeInTheDocument();
    onTop.unmount();
    // Back on the editor, Delete takes the picked eye away.
    key({ key: 'Delete' });
    expect(screen.queryByTestId('eye-0')).toBeNull();
  });

  it('paints a spot along a wire, and takes out a red eye with a drag', async () => {
    await openEditor();
    key({ key: 'q' });
    drag([[50, 300], [80, 300], [120, 300], [200, 300]]);
    await userEvent.click(screen.getByRole('button', { name: 'Red eye' }));
    drag([[400, 100], [410, 100]]);
    expect(screen.getByTestId('eye-0')).toBeInTheDocument();
    key({ key: 's', ctrlKey: true });
    await waitFor(() => expect(service.save).toHaveBeenCalled());
    expect(saved().spots[0].points.length).toBeGreaterThan(4);
    expect(saved().redEye).toEqual([expect.objectContaining({ pupil: 70, darken: 50 })]);
  });

  it('a tool ends with Escape before the editor closes, and crop mode puts it away', async () => {
    await openEditor();
    key({ key: 'q' });
    expect(screen.getByTestId('local-overlay')).toHaveAttribute('role', 'application');
    key({ key: 'Escape' });
    expect(screen.queryByTestId('local-overlay')).toBeNull();
    expect(screen.getByRole('dialog', { name: 'Edit photo' })).toBeInTheDocument();
    key({ key: 'k' });
    await act(async () => { key({ key: 'r' }); });
    expect(screen.queryByTestId('local-overlay')).toBeNull();
  });
});

describe('presets and copies of local work', () => {
  it('a preset with a gradient puts its masks on the photo; saving one says what it leaves out', async () => {
    const gradient = { id: 'sky', name: 'Sky', kind: 'linear', hidden: false, invert: false, amount: 100, linear: { x1: 0.5, y1: 0, x2: 0.5, y2: 0.5 },
      adjust: { exposure: -1, contrast: 0, highlights: 0, shadows: 0, whites: 0, blacks: 0, temperature: 0, tint: 0, saturation: 0, clarity: 0 } };
    service.listPresets.mockResolvedValue([{ id: 7, name: 'Dark sky', params: { contrast: 10, masks: [gradient] } }]);
    service.get.mockImplementation(async (_e: number, id: number) => jpeg(id));
    service.save.mockImplementation(async (_e: number, id: number, params: any) => jpeg(id, params));
    await openEditor();
    await userEvent.click(await screen.findByRole('button', { name: 'Dark sky' }));
    key({ key: 'k' });
    drag([[50, 50], [90, 60]]);
    expect(screen.getByText(/A preset keeps gradients, not brush strokes/)).toBeInTheDocument();
    key({ key: 's', ctrlKey: true });
    await waitFor(() => expect(service.save).toHaveBeenCalled());
    expect(saved()).toMatchObject({ contrast: 10, masks: [expect.objectContaining({ id: 'sky' }), expect.objectContaining({ kind: 'brush' })] });
  });
});

describe('local work kept whole (Codex round 56)', () => {
  beforeEach(() => {
    service.get.mockImplementation(async (_e: number, id: number) => jpeg(id));
    service.save.mockImplementation(async (_e: number, id: number, params: any) => jpeg(id, params));
  });

  it('gives back every part of the edit when the duplicate cannot be made: masks, spots and red eyes too', async () => {
    service.duplicate.mockRejectedValue({ response: { status: 409, data: { error: 'The gallery is full' } } });
    await openEditor();
    key({ key: 'k' });
    drag([[50, 50], [90, 60], [130, 80]]);
    key({ key: 'q' });
    drag([[200, 200]]);
    key({ key: 'Escape' });
    await userEvent.click(screen.getByRole('button', { name: 'Red eye' }));
    drag([[300, 100]]);
    fireEvent.change(screen.getByLabelText('photoEditor.sliders.exposure', { selector: '#photo-edit-exposure' }), { target: { value: '0.5' } });
    key({ key: 's', ctrlKey: true, shiftKey: true });
    await waitFor(() => expect(service.duplicate).toHaveBeenCalled());
    await waitFor(() => expect(screen.getByText('Not saved')).toBeInTheDocument());
    key({ key: 's', ctrlKey: true });
    await waitFor(() => expect(service.save).toHaveBeenCalled());
    expect(saved()).toMatchObject({ exposure: 0.5, masks: [expect.objectContaining({ kind: 'brush' })], spots: [expect.any(Object)], redEye: [expect.any(Object)] });
  });

  it('puts every part back in the grid\'s Reset to original, so no edit is left', async () => {
    service.copyTo.mockImplementation(async (_e: number, ids: number[]) => ({ queued: ids.length, skipped: [] }));
    await openEditor();
    key({ key: 'g' });
    await screen.findByRole('listbox', { name: 'Photos' });
    await userEvent.click(screen.getByRole('button', { name: 'Reset to original' }));
    await waitFor(() => expect(service.copyTo).toHaveBeenCalled());
    expect(service.copyTo.mock.calls[0][3]).toEqual(['tone', 'geometry', 'filter', 'masks', 'retouch']);
  });
});

describe('local work that could not be saved (challenge of Codex round 60)', () => {
  const stroke = (y: number) => ({ erase: false, radius: 0.01, feather: 50, flow: 80, points: Array.from({ length: 1000 }, (_, i) => (i % 2 ? y : (i / 2) / 600)) });
  const brush = { id: 'big', name: 'Big', kind: 'brush', hidden: false, invert: false, amount: 100,
    adjust: { exposure: 1, contrast: 0, highlights: 0, shadows: 0, whites: 0, blacks: 0, temperature: 0, tint: 0, saturation: 0, clarity: 0 },
    strokes: [0.1, 0.2, 0.3, 0.4, 0.5].map(stroke) };

  it('refuses a duplicate of a mask that would go past the points one photo may hold, and says so', async () => {
    service.get.mockImplementation(async (_e: number, id: number) => jpeg(id, { masks: [brush] }));
    await openEditor();
    await userEvent.click(screen.getByRole('button', { name: 'Big' }));
    await userEvent.click(screen.getByRole('button', { name: 'Duplicate Big' }));
    expect(within(screen.getByRole('list', { name: 'Masks of this photo' })).getAllByRole('listitem')).toHaveLength(1);
    expect(toast.error).toHaveBeenCalledWith(expect.stringContaining('4000 points'), expect.anything());
    expect(screen.queryByText('Not saved')).toBeNull();
  });

  it('refuses a spot the server could not work out within its budget, and says so (challenge of round 68)', async () => {
    // A budget of 1 MiB on the 6000 x 4000 picture the server retouches: a large spot is over it.
    service.get.mockImplementation(async (_e: number, id: number) => ({ ...jpeg(id), retouch: { width: 6000, height: 4000, budget_bytes: 2 ** 20 } }));
    await openEditor();
    key({ key: 'q' });
    fireEvent.change(screen.getByLabelText('Size', { selector: '#photo-edit-spot-size' }), { target: { value: '8' } });
    drag([[150, 150]]);
    expect(screen.queryByTestId('spot-0')).toBeNull();
    expect(toast.error).toHaveBeenCalledWith(expect.stringContaining('too large for the server'), expect.anything());
    // A small one fits.
    fireEvent.change(screen.getByLabelText('Size', { selector: '#photo-edit-spot-size' }), { target: { value: '0.2' } });
    drag([[300, 150]]);
    expect(await screen.findByTestId('spot-0')).toBeInTheDocument();
  });

  it('keeps a linear gradient\'s ends apart when one is dragged onto the other', async () => {
    service.get.mockImplementation(async (_e: number, id: number) => jpeg(id));
    service.save.mockImplementation(async (_e: number, id: number, params: any) => jpeg(id, params));
    await openEditor();
    key({ key: 'm' });
    drag([[100, 50], [100, 120], [100, 200]]);
    const handles = screen.getByTestId('linear-handles');
    const end = within(handles).getByRole('slider', { name: 'End of the gradient' });
    drag([[100, 200], [100, 120], [100, 51], [100, 50]], {}, end);
    key({ key: 's', ctrlKey: true });
    await waitFor(() => expect(service.save).toHaveBeenCalled());
    const { linear } = saved().masks[0];
    expect(Math.hypot(linear.x2 - linear.x1, linear.y2 - linear.y1)).toBeGreaterThanOrEqual(0.001);
  });

  it('drops a spot being made when the photo changes under the pointer: nothing goes onto the next photo', async () => {
    service.get.mockImplementation(async (_e: number, id: number) => jpeg(id));
    service.save.mockImplementation(async (_e: number, id: number, params: any) => jpeg(id, params));
    await openEditor();
    key({ key: 'q' });
    pointer(overlay(), 'pointerdown', 150, 150);
    // Still held: the arrow key moves on.
    key({ key: 'ArrowRight' });
    await waitFor(() => expect(service.get).toHaveBeenCalledWith(1, 2));
    await waitFor(() => expect(screen.getByLabelText('Edited preview').getAttribute('data-backend')).toBeTruthy());
    pointer(window, 'pointerup', 150, 150);
    expect(screen.queryByText('Not saved')).toBeNull();
    key({ key: 's', ctrlKey: true });
    expect(service.save).not.toHaveBeenCalled();
  });
});
