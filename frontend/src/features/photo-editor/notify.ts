import { toast } from 'react-toastify';

/** The server's message of a failed request, when it sent one. */
const serverMessage = (error: unknown): string | undefined => (
  (error as { response?: { data?: { error?: string } } } | null | undefined)?.response?.data?.error
);

/** The editor's own toast container: inside its root, so fullscreen shows its messages. */
export const EDITOR_TOASTS = 'photo-editor';
const here = { containerId: EDITOR_TOASTS };

/** The photo editor's toasts. */
export const notify = {
  success: (message: string) => { toast.success(message, here); },
  info: (message: string) => { toast.info(message, here); },
  error: (message: string) => { toast.error(message, here); },
  /** One message at a time under `id`: a drag that keeps hitting the same wall says it once. */
  once: (id: string, message: string) => { toast.error(message, { ...here, toastId: id }); },
  /** A failed request: what the server said, else `fallback`. */
  failure: (error: unknown, fallback: string) => { toast.error(serverMessage(error) || fallback, here); },
};
