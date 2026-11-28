import { toast } from 'react-toastify';

/** The server's message of a failed request, when it sent one. */
const serverMessage = (error: unknown): string | undefined => (
  (error as { response?: { data?: { error?: string } } } | null | undefined)?.response?.data?.error
);

/** The photo editor's toasts (issue 2619). */
export const notify = {
  success: (message: string) => { toast.success(message); },
  info: (message: string) => { toast.info(message); },
  /** A failed request: what the server said, else `fallback`. */
  failure: (error: unknown, fallback: string) => { toast.error(serverMessage(error) || fallback); },
};
