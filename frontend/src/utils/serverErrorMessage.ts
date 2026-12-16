import i18n from 'i18next';

/** Whether the visitor's UI language is Polish. */
export function isPolishUi(): boolean {
  return (i18n.resolvedLanguage || i18n.language || '').toLowerCase().startsWith('pl');
}

/**
 * The message to show a customer or guest for a failed request.
 *
 * Most API errors arrive as an English sentence without a code. A Polish UI
 * gets `polish`, the page's translated message (or the translated rate-limit
 * message for HTTP 429), instead of English in the middle of a Polish page.
 * Every other language gets `original`, exactly what the page showed before.
 */
export function serverErrorMessage(error: unknown, original: string, polish: string): string {
  if (!isPolishUi()) return original;
  const status = (error as { response?: { status?: number } } | null)?.response?.status;
  if (status === 429) {
    return i18n.t('errors.tooManyRequests', 'Too many attempts. Please wait a moment and try again.');
  }
  return polish;
}
