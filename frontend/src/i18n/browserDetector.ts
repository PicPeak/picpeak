import LanguageDetector from 'i18next-browser-languagedetector';

// Only an explicit signed-out choice (setup, login, etc.) is a browser
// preference. Applying an account, gallery or document locale must not cache it.
export const browserDetector = new LanguageDetector();

export function rememberBrowserLanguage(language: string) {
  browserDetector.cacheUserLanguage(language, ['localStorage', 'cookie']);
}
