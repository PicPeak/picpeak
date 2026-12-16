import { afterEach, describe, expect, it } from 'vitest';
import i18n from '../../i18n/config';
import { isPolishUi, serverErrorMessage } from '../serverErrorMessage';

const apiError = (status: number, error?: string) => ({ response: { status, data: error ? { error } : {} } });

describe('serverErrorMessage', () => {
  afterEach(async () => {
    await i18n.changeLanguage('en');
  });

  it.each(['en', 'de', 'fr', 'pt'])('leaves %s exactly as the page had it', async (language) => {
    await i18n.changeLanguage(language);
    expect(isPolishUi()).toBe(false);
    expect(serverErrorMessage(apiError(409, 'Slot taken.'), 'Slot taken.', 'Nie udało się.')).toBe('Slot taken.');
    expect(serverErrorMessage(apiError(429, 'Too many requests'), 'Too many requests', 'Nie udało się.')).toBe('Too many requests');
  });

  it('gives a Polish UI the Polish message instead of the English server sentence', async () => {
    await i18n.changeLanguage('pl');
    expect(isPolishUi()).toBe(true);
    expect(serverErrorMessage(apiError(409, 'Slot taken.'), 'Slot taken.', 'Nie udało się.')).toBe('Nie udało się.');
    expect(serverErrorMessage(new Error('Network Error'), 'Network Error', 'Nie udało się.')).toBe('Nie udało się.');
    expect(serverErrorMessage(apiError(429, 'Too many requests'), 'Too many requests', 'Nie udało się.'))
      .toBe('Zbyt wiele prób. Odczekaj chwilę i spróbuj ponownie.');
  });
});
