/**
 * A BroadcastChannel for tests: every channel of one name hears what the
 * others of that name post, at once. `install()` in beforeEach.
 */
import { vi } from 'vitest';

const hub = new Map<string, Set<FakeBroadcastChannel>>();

export class FakeBroadcastChannel {
  onmessage: ((event: { data: unknown }) => void) | null = null;
  private open = true;

  constructor(readonly name: string) {
    if (!hub.has(name)) hub.set(name, new Set());
    hub.get(name)!.add(this);
  }

  postMessage(data: unknown) {
    if (!this.open) throw new Error('The channel is closed');
    for (const other of [...hub.get(this.name)!]) {
      if (other !== this) other.onmessage?.({ data: structuredClone(data) });
    }
  }

  close() {
    this.open = false;
    hub.get(this.name)?.delete(this);
  }
}

export function installBroadcastChannel() {
  hub.clear();
  vi.stubGlobal('BroadcastChannel', FakeBroadcastChannel);
}

/** A listener on a channel: what it heard, and a way to speak. */
export function tap(name: string) {
  const channel = new FakeBroadcastChannel(name);
  const heard: any[] = [];
  channel.onmessage = (event) => heard.push(event.data);
  return { heard, say: (data: unknown) => channel.postMessage(data), close: () => channel.close() };
}
