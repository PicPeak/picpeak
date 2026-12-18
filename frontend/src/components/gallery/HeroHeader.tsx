import React, { useState, useEffect, useCallback } from 'react';
import { GallerySecondaryText } from '../../hooks/useGalleryText';
import { ChevronDown, Calendar, Clock } from 'lucide-react';
import { parseISO } from 'date-fns';
import { useTranslation } from 'react-i18next';
import { useLocalizedDate } from '../../hooks/useLocalizedDate';
import { useTheme } from '../../contexts/ThemeContext';
import { AuthenticatedImage } from '../common';
import { HeroDivider } from './HeroDivider';
import { buildResourceUrl, safeWebsiteUrl } from '../../utils/url';
import { BrandLink } from './BrandLink';
import type { Photo } from '../../types';
import { usePhotoLabels } from './PhotoLabels';
import { heroImageUrl } from './heroImage';
import type { HeroDividerStyle } from '../../types/theme.types';

interface HeroHeaderProps {
  photos: Photo[];
  slug: string;
  eventName?: string;
  eventLogo?: string | null;
  eventDate?: string | null;
  expiresAt?: string | null;
  heroPhotoOverride?: Photo | null;
  heroLogoVisible?: boolean;
  heroLogoSize?: 'small' | 'medium' | 'large' | 'xlarge';
  heroLogoPosition?: 'top' | 'center' | 'bottom';
  dividerStyle?: HeroDividerStyle;
  // Hero image anchor position (#162) – keyword or "X% Y%" focal point
  heroImageAnchor?: string;
  // Studio name shown under the logo, and the website both link to
  // (branding_company_name / branding_website_url). Name only shows with a
  // website. Pass websiteUrl only when eventLogo is the studio's own logo, not
  // the gallery's (hero_logo_url, e.g. a couple's monogram).
  companyName?: string;
  websiteUrl?: string;
}

export const HeroHeader: React.FC<HeroHeaderProps> = ({
  photos,
  slug,
  eventName,
  eventLogo,
  eventDate,
  expiresAt,
  heroPhotoOverride,
  heroLogoVisible = true,
  heroLogoSize = 'medium',
  heroLogoPosition = 'top',
  dividerStyle = 'wave',
  heroImageAnchor = 'center',
  companyName,
  websiteUrl
}) => {
  const { t } = useTranslation();
  const photoLabels = usePhotoLabels();
  const { format, formatExpiry } = useLocalizedDate();
  const { theme } = useTheme();
  const gallerySettings = theme.gallerySettings || {};

  // Selected on the first render, not in an effect (#1695). The hero used to
  // start as null and be chosen one commit later, by which time a layout that
  // mounts every tile at once had already put its thumbnails into the fetch
  // queue ahead of it — on a 266-photo Mosaic the hero was the last image to
  // arrive, ~35s in. The effects below still handle later prop changes.
  const [heroPhoto, setHeroPhoto] = useState<Photo | null>(() => {
    if (heroPhotoOverride) return heroPhotoOverride;
    const heroId = gallerySettings.heroImageId;
    const adminSelected = heroId ? photos.find(p => p.id === heroId) : undefined;
    return adminSelected ?? photos[0] ?? null;
  });
  const [hasInitialized, setHasInitialized] = useState(heroPhoto !== null);
  const overlayOpacity = gallerySettings.heroOverlayOpacity || 0.3;
  // The whole photo instead of the 16:9 crop (issue 2429); the crop position
  // only places a crop, so it does not apply.
  const wholeHero = theme.heroFit === 'contain';

  // Helper function to get logo size classes
  const getLogoSizeClasses = (size: string): string => {
    switch (size) {
      case 'small':
        return 'h-12 sm:h-14 lg:h-16';
      case 'medium':
        return 'h-20 sm:h-24 lg:h-32';
      case 'large':
        return 'h-28 sm:h-32 lg:h-40';
      case 'xlarge':
        return 'h-36 sm:h-40 lg:h-48';
      default:
        return 'h-20 sm:h-24 lg:h-32';
    }
  };

  // Scroll down by the hero section's height.
  const handleScrollToContent = useCallback(() => {
    window.scrollBy({ top: window.innerHeight * 0.9, behavior: 'smooth' });
  }, []);

  // If an override is provided, always use it and skip initialization logic
  useEffect(() => {
    if (heroPhotoOverride) {
      setHeroPhoto(heroPhotoOverride);
      setHasInitialized(true);
    }
  }, [heroPhotoOverride]);

  // Reset initialization when heroImageId changes
  useEffect(() => {
    if (gallerySettings.heroImageId) {
      setHasInitialized(false);
    }
  }, [gallerySettings.heroImageId]);

  // Select hero photo (admin-selected or first photo only if gallery was empty)
  useEffect(() => {
    // When an override is provided, the effect above has already set the hero.
    if (heroPhotoOverride) return;

    if (photos.length > 0) {
      const heroId = gallerySettings.heroImageId;
      // If admin has selected a specific hero image, always use it when available
      if (heroId) {
        const adminSelectedHero = photos.find(p => p.id === heroId);
        if (adminSelectedHero) {
          setHeroPhoto(adminSelectedHero);
          setHasInitialized(true);
          return;
        }
      }

      // Only auto-select first photo on initial load
      if (!hasInitialized) {
        setHeroPhoto(photos[0]);
        setHasInitialized(true);
      }
    }
  }, [photos, gallerySettings.heroImageId, hasInitialized, heroPhotoOverride]);

  if (!heroPhoto) return null;

  // One logo for all three positions; with a studio website it also carries
  // the studio name and links there (new tab). The default PicPeak logo (no
  // logo uploaded) is not the studio's, so then only the name links.
  const websiteHref = safeWebsiteUrl(websiteUrl);
  const logoHref = eventLogo ? websiteHref : undefined;
  const logoContent = (
    <BrandLink href={logoHref} className="inline-block">
      <img
        src={eventLogo ?
          buildResourceUrl(eventLogo) :
          '/picpeak-logo-transparent.png'
        }
        alt={(logoHref && companyName) || t('gallery.eventLogo', 'Event logo')}
        className={`${getLogoSizeClasses(heroLogoSize)} mx-auto`}
        style={{
          filter: eventLogo
            ? 'drop-shadow(0 4px 6px rgba(0, 0, 0, 0.5))'
            : 'brightness(0) invert(1) drop-shadow(0 4px 6px rgba(0, 0, 0, 0.5))'
        }}
      />
      {websiteHref && companyName && (
        // In the logo's link the logo's alt already names the studio.
        <BrandLink href={logoHref ? undefined : websiteHref} className="inline-block">
          <span
            className="gallery-brand-name mt-2 block text-sm sm:text-base font-semibold uppercase tracking-widest text-white drop-shadow-lg"
            aria-hidden={logoHref ? true : undefined}
          >
            {companyName}
          </span>
        </BrandLink>
      )}
    </BrandLink>
  );

  return (
    <div className="relative -mt-6">
      {/* Hero Section */}
      {/* A whole photo leaves room beside it; dark, like the overlay. */}
      <div className={`relative h-[60vh] sm:h-[70vh] lg:h-[80vh] max-h-[700px] -mx-4 sm:-mx-6 lg:-mx-8 mb-8${wholeHero ? ' bg-neutral-900' : ''}`}>
        <AuthenticatedImage
          src={heroImageUrl(heroPhoto, wholeHero)}
          fallbackSrc={heroPhoto.url}
          alt={photoLabels.of(heroPhoto, heroPhoto.filename)}
          className={`w-full h-full ${wholeHero ? 'object-contain' : 'object-cover'}`}
          style={wholeHero ? undefined : { objectPosition: heroImageAnchor }}
          isGallery={true}
          slug={slug}
          // Ahead of the tiles in the shared fetch queue: this is the
          // first thing the guest sees, and the queue is what the tiles
          // wait in (#1695).
          queuePriority="high"
        />

        {/* Overlay */}
        <div
          className="absolute inset-0 bg-black"
          style={{ opacity: overlayOpacity }}
        />

        {/* Hero Content */}
        <div className="absolute inset-0 flex items-center justify-center">
          <div className="text-center px-4">
            {/* Logo at top position */}
            {heroLogoVisible && heroLogoPosition === 'top' && (
              <div className="mb-6">
                {logoContent}
              </div>
            )}

            {/* Event Title */}
            {eventName && (
              <h1 className="text-3xl sm:text-4xl lg:text-5xl xl:text-6xl font-bold text-white drop-shadow-lg mb-4">
                {eventName}
                <GallerySecondaryText kind="title" />
              </h1>
            )}

            {/* Logo at center position (between title and dates) */}
            {heroLogoVisible && heroLogoPosition === 'center' && (
              <div className="my-6">
                {logoContent}
              </div>
            )}

            {/* Event Dates */}
            {(eventDate || expiresAt) && (
              <div className="flex flex-wrap items-center justify-center gap-4 sm:gap-6 text-white/90">
                {eventDate && (
                  <span className="flex items-center text-lg sm:text-xl">
                    <Calendar className="w-5 h-5 sm:w-6 sm:h-6 mr-2" />
                    {format(parseISO(eventDate))}
                  </span>
                )}
                {expiresAt && (
                  <span className="flex items-center text-lg sm:text-xl">
                    <Clock className="w-5 h-5 sm:w-6 sm:h-6 mr-2" />
                    {t('gallery.expires')} {formatExpiry(expiresAt)}
                  </span>
                )}
              </div>
            )}

            {/* Logo at bottom position */}
            {heroLogoVisible && heroLogoPosition === 'bottom' && (
              <div className="mt-6">
                {logoContent}
              </div>
            )}
          </div>
        </div>

        {/* Scroll Indicator */}
        <button
          onClick={handleScrollToContent}
          className="absolute bottom-8 left-1/2 transform -translate-x-1/2 animate-bounce cursor-pointer hover:scale-110 transition-transform focus:outline-none focus:ring-2 focus:ring-white focus:ring-opacity-50 rounded-full p-2"
          aria-label={t('gallery.scrollToGallery', 'Scroll to gallery')}
        >
          <ChevronDown className="w-8 h-8 text-white drop-shadow-lg" />
        </button>

        {/* Decorative Divider */}
        <HeroDivider style={dividerStyle} />
      </div>
    </div>
  );
};

HeroHeader.displayName = 'HeroHeader';
