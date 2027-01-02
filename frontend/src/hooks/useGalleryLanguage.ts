import { useLayoutEffect } from 'react';
import { useTranslation } from 'react-i18next';
import { baseLanguage, type GalleryTextConfig } from '../utils/galleryText';

// A guest may switch albums in the same tab. A selection belongs only to
// this album and only while it still offers that language.
export function useGalleryLanguage(
  slug: string, config: GalleryTextConfig, languages: string[] | undefined, guestDefault?: string,
) {
  const { i18n } = useTranslation();
  const key = 'picpeak.gallery.language.' + slug;
  const offered = languages?.join(',');
  const { mode, primary } = config;
  useLayoutEffect(() => {
    if (offered === undefined) return;
    const choices = offered ? offered.split(',') : [];
    let saved: string | null = null;
    try { saved = sessionStorage.getItem(key); } catch { /* private browsing */ }
    const browser = (navigator.languages || [navigator.language]).map(baseLanguage)
      .find(code => choices.includes(code));
    const fallback = mode === 'off' ? guestDefault : primary || guestDefault;
    const language = saved && choices.includes(saved) ? saved
      : mode === 'visitor' ? browser || fallback : fallback;
    if (language) void i18n.changeLanguage(language);
  }, [i18n, key, mode, primary, offered, guestDefault]);

  return (language: string) => {
    try { sessionStorage.setItem(key, language); } catch { /* still switch in memory */ }
    void i18n.changeLanguage(language);
  };
}
