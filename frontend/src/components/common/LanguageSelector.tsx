import React from 'react';
import { useTranslation } from 'react-i18next';
import { browserDetector } from '../../i18n/browserDetector';
import { Globe } from 'lucide-react';
import { useOnClickOutside } from '../../hooks/useOnClickOutside';

// SVG Flag Components
const GBFlag: React.FC<{ className?: string }> = ({ className = "w-5 h-5" }) => (
  <svg className={className} viewBox="0 0 640 480" xmlns="http://www.w3.org/2000/svg">
    <path fill="#012169" d="M0 0h640v480H0z"/>
    <path fill="#FFF" d="m75 0 244 181L562 0h78v62L400 241l240 178v61h-80L320 301 81 480H0v-60l239-178L0 64V0h75z"/>
    <path fill="#C8102E" d="m424 281 216 159v40L369 281h55zm-184 20 6 35L54 480H0l240-179zM640 0v3L391 191l2-44L590 0h50zM0 0l239 176h-60L0 42V0z"/>
    <path fill="#FFF" d="M241 0v480h160V0H241zM0 160v160h640V160H0z"/>
    <path fill="#C8102E" d="M0 193v96h640v-96H0zM273 0v480h96V0h-96z"/>
  </svg>
);

const DEFlag: React.FC<{ className?: string }> = ({ className = "w-5 h-5" }) => (
  <svg className={className} viewBox="0 0 640 480" xmlns="http://www.w3.org/2000/svg">
    <path fill="#000" d="M0 0h640v160H0z"/>
    <path fill="#D00" d="M0 160h640v160H0z"/>
    <path fill="#FFCE00" d="M0 320h640v160H0z"/>
  </svg>
);

const RUFlag: React.FC<{ className?: string }> = ({ className = "w-5 h-5" }) => (
  <svg className={className} viewBox="0 0 640 480" xmlns="http://www.w3.org/2000/svg">
    <path fill="#FFF" d="M0 0h640v160H0z"/>
    <path fill="#0039A6" d="M0 160h640v160H0z"/>
    <path fill="#D52B1E" d="M0 320h640v160H0z"/>
  </svg>
);

const PTBRFlag: React.FC<{ className?: string }> = ({ className = "w-5 h-5" }) => (
  <svg className={className} viewBox="0 0 640 480" xmlns="http://www.w3.org/2000/svg">
    <path fill="#009B3A" d="M0 0h640v480H0z"/>
    <path fill="#FEDF00" d="M320 39.4 590.4 240 320 440.6 49.6 240z"/>
    <circle fill="#002776" cx="320" cy="240" r="95"/>
    <path fill="#FFF" d="M226.3 262.8c0-27 12.8-51 32.7-66.3a95.3 95.3 0 0 0-3.5 120.6c-17.8-14.8-29.2-37-29.2-54.3z" opacity=".5"/>
  </svg>
);

const NLFlag: React.FC<{ className?: string }> = ({ className = "w-5 h-5" }) => (
  <svg className={className} viewBox="0 0 640 480" xmlns="http://www.w3.org/2000/svg">
    <path fill="#AE1C28" d="M0 0h640v160H0z"/>
    <path fill="#FFF" d="M0 160h640v160H0z"/>
    <path fill="#21468B" d="M0 320h640v160H0z"/>
  </svg>
);

const FRFlag: React.FC<{ className?: string }> = ({ className = "w-5 h-5" }) => (
  <svg className={className} viewBox="0 0 640 480" xmlns="http://www.w3.org/2000/svg">
    <path fill="#002395" d="M0 0h213.3v480H0z"/>
    <path fill="#fff" d="M213.3 0h213.4v480H213.3z"/>
    <path fill="#ED2939" d="M426.7 0H640v480H426.7z"/>
  </svg>
);

const ESFlag: React.FC<{ className?: string }> = ({ className = "w-5 h-5" }) => (
  <svg className={className} viewBox="0 0 640 480" xmlns="http://www.w3.org/2000/svg">
    <path fill="#AA151B" d="M0 0h640v120H0z"/>
    <path fill="#F1BF00" d="M0 120h640v240H0z"/>
    <path fill="#AA151B" d="M0 360h640v120H0z"/>
  </svg>
);

const SLFlag: React.FC<{ className?: string }> = ({ className = "w-5 h-5" }) => (
  <svg className={className} viewBox="0 0 640 480" xmlns="http://www.w3.org/2000/svg">
    <path fill="#fff" d="M0 0h640v160H0z"/>
    <path fill="#005DA4" d="M0 160h640v160H0z"/>
    <path fill="#ED1C24" d="M0 320h640v160H0z"/>
    <path fill="#005DA4" d="M160 80h120v120c0 60-60 90-60 90s-60-30-60-90V80z"/>
    <path fill="#fff" d="M172 96h96v100c0 36-28 61-48 74-20-13-48-38-48-74V96z"/>
    <path fill="#005DA4" d="M184 108h72v82c0 26-18 46-36 59-18-13-36-33-36-59v-82z"/>
    <path fill="#fff" d="m198 178 22-36 22 36h-44z"/>
    <path fill="#ED1C24" d="M184 202h72c-6 21-24 37-36 45-12-8-30-24-36-45z"/>
    <circle fill="#FFD700" cx="198" cy="122" r="5"/>
    <circle fill="#FFD700" cx="220" cy="116" r="5"/>
    <circle fill="#FFD700" cx="242" cy="122" r="5"/>
  </svg>
);

const PLFlag: React.FC<{ className?: string }> = ({ className = "w-5 h-5" }) => (
  <svg className={className} viewBox="0 0 640 480" xmlns="http://www.w3.org/2000/svg">
    <path fill="#fff" d="M0 0h640v240H0z"/>
    <path fill="#DC143C" d="M0 240h640v240H0z"/>
  </svg>
);

const ArabicLabel: React.FC<{ className?: string }> = ({ className }) => (
  <span aria-hidden="true" className={`inline-grid place-items-center font-bold ${className}`}>ع</span>
);

export const SUPPORTED_LANGUAGES = [
  { code: 'en', name: 'English', Flag: GBFlag },
  { code: 'de', name: 'Deutsch', Flag: DEFlag },
  { code: 'ru', name: 'Русский', Flag: RUFlag },
  { code: 'pt', name: 'Português', Flag: PTBRFlag },
  { code: 'nl', name: 'Nederlands', Flag: NLFlag },
  { code: 'fr', name: 'Français', Flag: FRFlag },
  { code: 'es', name: 'Español', Flag: ESFlag },
  { code: 'sl', name: 'Slovenščina', Flag: SLFlag },
  { code: 'pl', name: 'Polski', Flag: PLFlag },
  { code: 'ar', name: 'العربية', Flag: ArabicLabel },
];

interface LanguageSelectorProps {
  /**
   * Language codes to offer, in this order. Omitted: every UI language.
   * The gallery passes the languages it has texts in (issue 2550).
   */
  languages?: string[];
  onLanguageChange?: (language: string) => void;
  /** 'gallery' draws with the gallery theme's tokens instead of the admin UI's. */
  variant?: 'admin' | 'gallery';
  className?: string;
}

export const LanguageSelector: React.FC<LanguageSelectorProps> = ({ languages, onLanguageChange, variant = 'admin', className = '' }) => {
  const { t, i18n } = useTranslation();
  const [isOpen, setIsOpen] = React.useState(false);
  const rootRef = React.useRef<HTMLDivElement>(null);
  useOnClickOutside(rootRef, () => setIsOpen(false));

  const offered = languages
    ? languages.map((code) => SUPPORTED_LANGUAGES.find((lang) => lang.code === code)).filter((lang): lang is typeof SUPPORTED_LANGUAGES[number] => !!lang)
    : SUPPORTED_LANGUAGES;
  const activeCode = (i18n?.resolvedLanguage || i18n?.language || '').split('-')[0];
  const currentLanguage = SUPPORTED_LANGUAGES.find(lang => lang.code === activeCode) || offered[0] || SUPPORTED_LANGUAGES[0];

  const handleLanguageChange = (languageCode: string) => {
    if (onLanguageChange) {
      onLanguageChange(languageCode);
    } else {
      browserDetector.cacheUserLanguage(languageCode, ['localStorage', 'cookie']);
      void i18n.changeLanguage(languageCode);
    }
    setIsOpen(false);
  };

  const gallery = variant === 'gallery';
  return (
    <div ref={rootRef} className={`relative ${className}`}>
      <button
        type="button"
        onClick={() => setIsOpen(!isOpen)}
        className={gallery
          ? 'gallery-btn gallery-language-switcher inline-flex items-center gap-2 px-2 sm:px-3 h-9 text-sm font-medium rounded-lg border border-border-token bg-surface text-theme hover-surface focus:outline-none focus-visible:ring-2 focus-visible:ring-offset-2'
          : 'flex items-center gap-2 px-2 sm:px-3 py-2 text-sm font-medium text-body bg-panel border border-line-strong rounded-lg hover:bg-hover focus:outline-none focus:ring-2 focus:ring-accent'}
        // On <sm the language *name* is hidden — the Globe + flag pair
        // is enough recognition on its own and stops this control from
        // pushing into the company-name title on narrow mobile widths
        // (#523). Full name stays on sm+ where there's room.
        aria-label={gallery ? `${t('gallery.language.switch', 'Language')}: ${currentLanguage.name}` : currentLanguage.name}
        title={currentLanguage.name}
        aria-expanded={isOpen}
        aria-haspopup="menu"
      >
        <Globe className="w-4 h-4" />
        <currentLanguage.Flag className="w-5 h-5" />
        <span className="hidden sm:inline">{currentLanguage.name}</span>
      </button>

      {isOpen && (
        <div
          role="menu"
          className={gallery
            ? 'absolute end-0 mt-2 max-h-[65vh] overflow-y-auto w-48 bg-surface rounded-lg shadow-lg border border-border-token py-1 z-50'
            : 'absolute end-0 mt-2 max-h-[65vh] overflow-y-auto w-48 bg-panel rounded-lg shadow-lg border border-line py-1 z-50'}
        >
          {offered.map((language) => (
            <button
              key={language.code}
              type="button"
              role="menuitemradio"
              aria-checked={language.code === currentLanguage.code}
              lang={language.code}
              onClick={() => handleLanguageChange(language.code)}
              className={gallery
                ? `w-full text-left px-4 py-2 text-sm hover-surface flex items-center gap-3 ${
                  language.code === currentLanguage.code ? 'bg-accent-dark text-accent-fg' : 'text-muted-theme'
                }`
                : `w-full text-left px-4 py-2 text-sm hover:bg-hover flex items-center gap-3 ${
                  language.code === i18n.language
                    ? 'text-accent bg-accent-dark/15'
                    : 'text-body'
                }`}
            >
              <language.Flag className="w-5 h-5" />
              <span>{language.name}</span>
            </button>
          ))}
        </div>
      )}
    </div>
  );
};

LanguageSelector.displayName = 'LanguageSelector';