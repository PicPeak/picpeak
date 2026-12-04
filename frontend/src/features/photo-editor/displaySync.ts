/**
 * The link between the photo editor and its second display (issue 2619): a
 * BroadcastChannel of the editor's own, over which the display window is
 * told what the editor shows. Photo ids and edit parameters only; the
 * display fetches the picture itself, through the editor's endpoints.
 */
import type { EditParams } from './editMath';
import type { CompareMode, Zoom } from './viewLayout';

/** What the editor shows: enough for the display to show the same. */
export interface DisplayState {
  eventId: number;
  photoId: number;
  /** The edit being worked on (a preset being tried included). */
  params: EditParams;
  compare: CompareMode;
  split: number;
  zoom: Zoom;
  /** Guests' markings are shown, and the one that stands out. */
  markings: boolean;
  highlighted: number | null;
}

type ToDisplay = { type: 'state'; state: DisplayState } | { type: 'closed' };
type ToEditor = { type: 'hello' } | { type: 'bye' };

/** The channel of one editor: its display window is opened with the same id. */
export const displayChannel = (session: string) => `picpeak.photo-editor.display.${session}`;

/** An id for one open editor. Pairs two windows of one browser; no secret. */
export const newDisplaySession = () => `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`;

interface EditorEndOptions {
  /** A display window is listening (it opened, or was reloaded). */
  onAttached: () => void;
  /** It left: closed, or let go. */
  onDetached: () => void;
}

/**
 * The editor's end. `publish` takes what the editor shows as often as it
 * likes; a listening display is sent the newest once an animation frame.
 */
export function openEditorEnd(session: string, { onAttached, onDetached }: EditorEndOptions) {
  const channel = new BroadcastChannel(displayChannel(session));
  const send = (message: ToDisplay) => channel.postMessage(message);
  let latest: DisplayState | null = null;
  let attached = false;
  let open = true;
  // Whether `latest` is newer than what was sent, and a frame is asked for.
  let stale = false;
  let scheduled = false;
  const flush = () => {
    scheduled = false;
    if (!open || !attached || !stale || !latest) return;
    stale = false;
    send({ type: 'state', state: latest });
  };
  channel.onmessage = (event: MessageEvent<ToEditor>) => {
    if (event.data?.type === 'hello') {
      attached = true;
      onAttached();
      if (latest) {
        stale = false;
        send({ type: 'state', state: latest });
      }
    } else if (event.data?.type === 'bye') {
      attached = false;
      onDetached();
    }
  };
  /** Sends the display away; it may come back (a `hello`). */
  const release = () => {
    send({ type: 'closed' });
    if (attached) onDetached();
    attached = false;
  };
  return {
    publish(state: DisplayState) {
      latest = state;
      stale = true;
      if (!attached || scheduled) return;
      scheduled = true;
      requestAnimationFrame(flush);
    },
    release,
    /** The editor closes: the display is sent away and the channel given up. Once: its page going and the component going may both say so. */
    close() {
      if (!open) return;
      release();
      open = false;
      channel.close();
    },
  };
}

interface DisplayEndOptions {
  onState: (state: DisplayState) => void;
  /** The editor closed, or let this display go. */
  onClosed: () => void;
}

/** The display window's end: asks for the editor when it opens, and says when it leaves. */
export function openDisplayEnd(session: string, { onState, onClosed }: DisplayEndOptions) {
  const channel = new BroadcastChannel(displayChannel(session));
  const send = (message: ToEditor) => channel.postMessage(message);
  channel.onmessage = (event: MessageEvent<ToDisplay>) => {
    if (event.data?.type === 'state') onState(event.data.state);
    else if (event.data?.type === 'closed') onClosed();
  };
  send({ type: 'hello' });
  let open = true;
  return {
    /** Once: the page going away and the component going may both say so. */
    close() {
      if (!open) return;
      open = false;
      send({ type: 'bye' });
      channel.close();
    },
  };
}
