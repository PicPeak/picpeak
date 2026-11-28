/**
 * The link between the photo editor and its second display (issue 2619):
 * what goes over the channel, how often, and how either end comes and goes.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_PARAMS } from '../editMath';
import { type DisplayState, displayChannel, openDisplayEnd, openEditorEnd } from '../displaySync';
import { FIT } from '../viewLayout';
import { installBroadcastChannel, tap } from './fakeBroadcastChannel';

const state = (over: Partial<DisplayState> = {}): DisplayState => ({
  eventId: 1, photoId: 7, params: DEFAULT_PARAMS, compare: 'after', split: 0.5, zoom: FIT, markings: false, highlighted: null, ...over,
});

// Animation frames run when the test says so.
let frames: FrameRequestCallback[] = [];
const nextFrame = () => { const due = frames; frames = []; due.forEach((run) => run(0)); };

beforeEach(() => {
  installBroadcastChannel();
  frames = [];
  vi.stubGlobal('requestAnimationFrame', (run: FrameRequestCallback) => { frames.push(run); return frames.length; });
});

describe('the editor\'s end', () => {
  const open = () => {
    const calls = { attached: vi.fn(), detached: vi.fn() };
    return { calls, end: openEditorEnd('s1', { onAttached: calls.attached, onDetached: calls.detached }) };
  };

  it('says nothing until a display asks, then sends what it shows at once', () => {
    const display = tap(displayChannel('s1'));
    const { end, calls } = open();
    end.publish(state());
    nextFrame();
    expect(display.heard).toEqual([]);
    display.say({ type: 'hello' });
    expect(calls.attached).toHaveBeenCalledTimes(1);
    expect(display.heard).toEqual([{ type: 'state', state: state() }]);
  });

  it('sends at most one state an animation frame, the newest', () => {
    const display = tap(displayChannel('s1'));
    const { end } = open();
    display.say({ type: 'hello' });
    for (const exposure of [0.1, 0.2, 0.3]) end.publish(state({ params: { ...DEFAULT_PARAMS, exposure } }));
    expect(display.heard).toEqual([]);
    nextFrame();
    expect(display.heard).toHaveLength(1);
    expect(display.heard[0].state.params.exposure).toBe(0.3);
    // Nothing new: nothing sent.
    nextFrame();
    expect(display.heard).toHaveLength(1);
    end.publish(state({ photoId: 8 }));
    nextFrame();
    expect(display.heard[1].state.photoId).toBe(8);
  });

  it('stops when the display leaves, and takes it back when it returns', () => {
    const display = tap(displayChannel('s1'));
    const { end, calls } = open();
    display.say({ type: 'hello' });
    display.say({ type: 'bye' });
    expect(calls.detached).toHaveBeenCalledTimes(1);
    end.publish(state());
    nextFrame();
    expect(display.heard).toEqual([]);
    // A reloaded display window asks again.
    display.say({ type: 'hello' });
    expect(display.heard).toEqual([{ type: 'state', state: state() }]);
  });

  it('tells the display to go when it lets it go, and when the editor closes', () => {
    const display = tap(displayChannel('s1'));
    const { end, calls } = open();
    display.say({ type: 'hello' });
    end.release();
    expect(display.heard).toEqual([{ type: 'closed' }]);
    expect(calls.detached).toHaveBeenCalledTimes(1);
    display.say({ type: 'hello' });
    end.publish(state());
    end.close();
    expect(display.heard[display.heard.length - 1]).toEqual({ type: 'closed' });
    // A frame still due after the close sends nothing (and does not throw).
    expect(nextFrame).not.toThrow();
    expect(display.heard.filter((message) => message.type === 'state')).toHaveLength(0);
  });

  it('is heard only by the display of its own editor', () => {
    const other = tap(displayChannel('s2'));
    const { end } = open();
    tap(displayChannel('s1')).say({ type: 'hello' });
    end.publish(state());
    nextFrame();
    expect(other.heard).toEqual([]);
  });
});

describe('the display\'s end', () => {
  it('asks for the editor when it opens, takes its states, and says when it leaves', () => {
    const editor = tap(displayChannel('s1'));
    const onState = vi.fn();
    const onClosed = vi.fn();
    const end = openDisplayEnd('s1', { onState, onClosed });
    expect(editor.heard).toEqual([{ type: 'hello' }]);
    editor.say({ type: 'state', state: state({ photoId: 3 }) });
    expect(onState).toHaveBeenCalledWith(state({ photoId: 3 }));
    editor.say({ type: 'closed' });
    expect(onClosed).toHaveBeenCalledTimes(1);
    // Anything else on the channel is not for it.
    editor.say({ type: 'hello' });
    editor.say('nonsense');
    expect(onState).toHaveBeenCalledTimes(1);
    end.close();
    expect(editor.heard[editor.heard.length - 1]).toEqual({ type: 'bye' });
  });
});
