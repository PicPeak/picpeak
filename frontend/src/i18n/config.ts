import i18n from 'i18next';
import { initReactI18next } from 'react-i18next';
import LanguageDetector from 'i18next-browser-languagedetector';

const localeFiles = import.meta.glob<Record<string, string>>('./locales/*.json', { eager: true, import: 'default' });

const resources = Object.fromEntries(
  Object.entries(localeFiles).map(([path, translations]) => {
    const lang = path.match(/\/(\w+)\.json$/)?.[1];
    return [lang, { translation: translations }];
  })
);

// Keep the existing browser preference for the admin UI. A gallery default
// or portal profile can change the active language without changing that choice.
const isAdminPath = (path: string) => /^\/(admin|setup)(?:\/|$)/i.test(path);
const detectionOptions = (admin: boolean) => ({
  order: ['localStorage', 'cookie', 'navigator', 'htmlTag'],
  caches: ['localStorage', 'cookie'],
  lookupLocalStorage: admin ? 'i18nextLng' : 'picpeakGuestLng',
  lookupCookie: admin ? 'i18next' : 'picpeakGuestLng',
});

let adminScope = isAdminPath(window.location.pathname);
const detector = new LanguageDetector();

i18n
  .use(detector)
  .use(initReactI18next)
  .init({
    fallbackLng: 'en',
    debug: false,

    // i18next defaults this to `true`, which makes an empty-string translation
    // a *valid* lookup — it renders as blank UI instead of falling through to
    // `fallbackLng`. ar/nl/pt/ru/fr/sl/es are deliberately partial locales, so an
    // empty value landing in one of them must fail safe to English rather than
    // silently blanking the label. No managed locale has one today; this keeps
    // it true by construction rather than by vigilance.
    returnEmptyString: false,

    resources,

    interpolation: {
      escapeValue: false,
    },

    // Use v4 format for pluralization (_one/_other instead of _plural suffix)
    compatibilityJSON: 'v4',

    detection: detectionOptions(adminScope),
  });

// A client-side navigation reuses the same i18next instance. Re-detect
// before the next route renders, including browser Back and Forward.
export function syncLanguageScope(pathname: string) {
  const admin = isAdminPath(pathname);
  if (admin === adminScope) return;
  adminScope = admin;
  detector.init(i18n.services, detectionOptions(admin));
  void i18n.changeLanguage();
}

// Keep the document language in sync for screen readers and crawlers.
const syncHtmlLang = (lng: string | undefined) => {
  if (lng) {
    document.documentElement.lang = lng.split('-')[0];
    document.documentElement.dir = i18n.dir(i18n.resolvedLanguage || 'en');
  }
};
syncHtmlLang(i18n.language);
i18n.on('languageChanged', syncHtmlLang);

export default i18n;
