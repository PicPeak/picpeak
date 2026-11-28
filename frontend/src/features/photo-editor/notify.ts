import { toast } from 'react-toastify';

/** The server's message of a failed request, when it sent one. */
const serverMessage = (error: unknown): string | undefined => (
  (error as { response?: { data?: { error?: string } } } | null | undefined)?.response?.data?.error
);

/** The editor's own toast container: inside its root, so fullscreen shows its messages. */
export const EDITOR_TOASTS = 'photo-editor';
const here = { containerId: EDITOR_TOASTS };

/** The photo editor's toasts (issue 2619). */
export const notify = {
  success: (message: string) => { toast.success(message, here); },
  info: (message: string) => { toast.info(message, here); },
  error: (message: string) => { toast.error(message, here); },
  /** A failed request: what the server said, else `fallback`. */
  failure: (error: unknown, fallback: string) => { toast.error(serverMessage(error) || fallback, here); },
};
