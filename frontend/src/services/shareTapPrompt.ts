/**
 * "Save to Photos" under a fresh tap (issue 2787).
 *
 * iOS lets navigator.share() run only inside a user gesture. Downloading
 * the photos first takes longer than that gesture lasts, so share() is then
 * refused with NotAllowedError. Instead of falling back to a zip or a plain
 * download right away, the gallery asks the guest to tap once more: the
 * prompt calls share() inside that tap.
 *
 * The prompt (SaveToPhotosPrompt) registers itself here. Without one mounted
 * the request answers 'fallback' at once, which is the old behaviour.
 */
export type ShareTapChoice = 'shared' | 'dismissed' | 'fallback';

export interface ShareTapRequest {
  files: File[];
  title?: string;
  /** What the other button hands over instead: one file, or a zip of all. */
  fallback: 'file' | 'zip';
  resolve: (choice: ShareTapChoice) => void;
}

interface ShareTapHost {
  show: (request: ShareTapRequest) => void;
  /** Close an open prompt without sharing (the gallery or its access changed). */
  cancel?: () => void;
  /** Tell the guest a selection was too large for Photos and comes as a zip. */
  tooLarge?: () => void;
}

let host: ShareTapHost | null = null;
// Bumped by cancelShareTap: a request started before it belongs to a gallery
// or access the page has left (codex review).
let generation = 0;

/** The current generation; a download captures it before it starts. */
export function shareGeneration(): number {
  return generation;
}

/** Whether the page has left the gallery a download started in. */
export function isStaleShare(startedIn: number): boolean {
  return startedIn !== generation;
}

/** Mount a prompt; the returned function unmounts it. */
export function setShareTapHost(next: ShareTapHost): () => void {
  host = next;
  return () => {
    if (host === next) host = null;
  };
}

export function requestShareTap(files: File[], fallback: 'file' | 'zip', title?: string, startedIn?: number): Promise<ShareTapChoice> {
  // A download from a gallery the page has left asks nothing and hands
  // nothing over.
  if (startedIn !== undefined && isStaleShare(startedIn)) return Promise.resolve('dismissed');
  const current = host;
  if (!current) return Promise.resolve('fallback');
  return new Promise((resolve) => current.show({ files, title, fallback, resolve }));
}

/**
 * Close an open prompt as dismissed: its files belong to a gallery, or an
 * access, the page has left (codex review).
 */
export function cancelShareTap(): void {
  generation += 1;
  host?.cancel?.();
}

/** The selection goes to the zip because it is too large (issue 2787); the prompt says so. */
export function notifyShareTooLarge(): void {
  host?.tooLarge?.();
}

/** Whether share() was refused because the tap that started it has expired. */
export function isExpiredGesture(error: unknown): boolean {
  return (error as DOMException)?.name === 'NotAllowedError';
}
