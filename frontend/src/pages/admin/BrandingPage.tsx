import React, { useState, useEffect, useRef } from 'react';
import { Eye, Palette, Upload } from 'lucide-react';
import { toast } from 'react-toastify';
import { Button, Card, Input, ErrorBoundary, Loading, MarkdownContent, Tabs } from '../../components/common';
import { ThemeColorPreview, type ColorKey } from '../../components/admin/theme-customizer/ThemeColorPreview';
import { ThemeCustomizerEnhanced, GalleryPreview } from '../../components/admin';
import { useTheme, type ThemeConfig, GALLERY_THEME_PRESETS } from '../../contexts/ThemeContext';
import { matchThemePreset } from '../../types/theme.types';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { settingsService, type BrandingSettings } from '../../services/settings.service';
import { businessProfileService } from '../../services/businessProfile.service';
import { useTranslation } from 'react-i18next';
import { buildResourceUrl, isAbsoluteHttpUrl } from '../../utils/url';
import { useFeatureEnabled, useFeatureFlags } from '../../contexts/FeatureFlagsContext';
import { CustomerDashboardBrandingCard } from '../../components/admin/CustomerDashboardBrandingCard';
import { useSaveCardHost } from '../../components/admin/saveCard';
import { PdfTypographyCard } from '../../components/admin/PdfTypographyCard';
import { PdfThemeCard, usePdfThemeDrafts } from '../../components/admin/PdfThemeCard';
import { PdfFontsCard } from '../../components/admin/PdfFontsCard';
import { FontsCard } from '../../components/admin/FontsCard';
import { usePublicSettings } from '../../hooks/usePublicSettings';
import { useMutationWithToast } from '../../hooks';
import { SectionPageHeader } from '../../components/admin/SectionPageHeader';
import { SettingsSaveBar } from '../../components/admin/SettingsSaveBar';
import { cssTemplatesService } from '../../services/cssTemplates.service';

const INITIAL_BRANDING: BrandingSettings = {
  company_name: '',
  company_tagline: '',
  footer_text: '',
  support_email: '',
  watermark_enabled: false,
  watermark_position: 'bottom-right',
  watermark_opacity: 50,
  watermark_size: 15,
  watermark_logo_url: '',
  favicon_url: '',
  logo_url: '',
  logo_size: 'medium',
  logo_max_height: 48,
  logo_position: 'left',
  logo_display_header: true,
  logo_display_hero: true,
  logo_display_mode: 'logo_and_text',
  hide_powered_by: false,
  force_color_mode: null,
  status_colors: {},
  login_logo_frame_enabled: true,
  login_logo_size: 'medium',
  website_url: '',
  facebook_url: '',
  instagram_url: '',
  whatsapp_url: '',
  twitter_url: '',
  youtube_url: '',
  promo_markdown: '',
  promo_position: 'above_footer',
  promo_alignment: 'center',
  info_markdown: '',
};

export const BrandingPage: React.FC = () => {
  const { t } = useTranslation();
  const { theme, setTheme } = useTheme();
  // Used to gate the PDF typography card — when no PDF-producing
  // feature is enabled the setting has no surface to apply to.
  const { flags } = useFeatureFlags();
  const [brandingSettings, setBrandingSettings] = useState<BrandingSettings>(INITIAL_BRANDING);

  const [currentTheme, setCurrentTheme] = useState<ThemeConfig>(theme);
  const { data: cssTemplates = [] } = useQuery({
    queryKey: ['css-templates-enabled'],
    queryFn: () => cssTemplatesService.getEnabledTemplates(),
  });
  const [currentThemeName, setCurrentThemeName] = useState('default');
  // What the server last sent for everything handleSave writes, so the save
  // bar can tell dirty from clean and Discard can put the draft back.
  const [loadedBranding, setLoadedBranding] = useState<BrandingSettings>(INITIAL_BRANDING);
  const [loadedTheme, setLoadedTheme] = useState<ThemeConfig>(theme);
  const [loadedThemeName, setLoadedThemeName] = useState('default');
  const [loadedPdfFontFamily, setLoadedPdfFontFamily] = useState<string | null>(null);
  const [isPreviewMode, setIsPreviewMode] = useState(false);
  // PDF body font selection (migration 121). Lives on this page so the
  // top-level Save button can persist it together with branding +
  // theme — no card-local save button. Null = "no preference,
  // fall back to Helvetica" — same encoding the column uses.
  const [pdfFontFamily, setPdfFontFamily] = useState<string | null>(null);
  const faviconInputRef = useRef<HTMLInputElement>(null);
  // The PDF theme (quotes, invoices, contracts) sits under the Colours card
  // and saves with this page's save bar.
  const pdfEnabled = !!(flags.quotes || flags.bills || flags.taxReport || flags.contracts);
  const pdfTheme = usePdfThemeDrafts(pdfEnabled);

  // Fetch current settings
  const { data: settings, isLoading } = useQuery({
    queryKey: ['admin-settings', 'branding'],
    queryFn: () => settingsService.getSettingsByType('branding'),
  });

  // Fetch theme settings
  const { data: themeSettings } = useQuery({
    queryKey: ['admin-settings', 'theme'],
    queryFn: () => settingsService.getSettingsByType('theme'),
  });

  // Fetch business profile snapshot — needed to hydrate the PDF
  // typography card with the saved pdfFontFamily value. The PDF
  // typography card is rendered only when a PDF-producing feature is
  // enabled, but the query is cheap and the page already issues other
  // settings queries on mount, so we always fetch.
  const { data: businessProfileSnapshot } = useQuery({
    queryKey: ['business-profile-snapshot'],
    queryFn: () => businessProfileService.get(),
    staleTime: 5 * 60 * 1000,
  });

  // Update branding mutation
  const queryClient = useQueryClient();
  
  const brandingMutation = useMutationWithToast({
    mutationFn: settingsService.updateBranding,
    successMessage: t('toast.brandingUpdated'),
    errorMessage: () => t('toast.saveError'),
    // Invalidate all settings queries to refresh data
    invalidateKeys: [['admin-settings'], ['public-settings']],
  });

  // Update theme mutation
  const themeMutation = useMutationWithToast({
    mutationFn: settingsService.updateTheme,
    successMessage: t('toast.themeUpdated'),
    errorMessage: () => t('toast.saveError'),
    // Refresh both the admin settings cache (which the page reads from) and
    // the public-settings cache (which the gallery reads from) so the saved
    // theme is reflected without a manual reload (#317).
    invalidateKeys: [['admin-settings'], ['public-settings']],
  });

  // Initialize settings from database
  useEffect(() => {
    if (settings) {
      const formatted = settingsService.formatBrandingSettings(settings);
      // Include logo_url from branding settings
      setBrandingSettings(prev => ({ ...prev, ...formatted }));
      setLoadedBranding(prev => ({ ...prev, ...formatted }));
    }
  }, [settings]);

  // Studio website: when none is saved, start from the business profile's
  // website (the one on quotes and invoices). It goes into the draft only, so
  // the page reads as unsaved and no gallery links anywhere until the admin
  // saves.
  const profileWebsite = businessProfileSnapshot?.profile?.website?.trim() || '';
  const [websiteFromProfile, setWebsiteFromProfile] = useState(false);
  useEffect(() => {
    if (!settings || websiteFromProfile || !isAbsoluteHttpUrl(profileWebsite)) return;
    if (settingsService.formatBrandingSettings(settings).website_url?.trim()) return;
    setWebsiteFromProfile(true);
    setBrandingSettings(prev => (prev.website_url?.trim() ? prev : { ...prev, website_url: profileWebsite }));
  }, [settings, profileWebsite, websiteFromProfile]);
  const websiteShowsProfileValue = websiteFromProfile
    && !loadedBranding.website_url?.trim()
    && brandingSettings.website_url === profileWebsite;

  // Hydrate the PDF font selection once the business profile arrives.
  useEffect(() => {
    if (businessProfileSnapshot?.profile) {
      setPdfFontFamily(businessProfileSnapshot.profile.pdfFontFamily || null);
      setLoadedPdfFontFamily(businessProfileSnapshot.profile.pdfFontFamily || null);
    }
  }, [businessProfileSnapshot?.profile?.pdfFontFamily]);

  // Initialize theme from database
  useEffect(() => {
    if (themeSettings) {
      const formatted = settingsService.formatThemeSettings(themeSettings) as ThemeConfig;

      if (formatted && Object.keys(formatted).length > 0) {
        // Use the theme's logo URL as stored in the theme config
        setCurrentTheme(formatted);
        setLoadedTheme(formatted);
        setTheme(formatted);

        // Only sync logo URL from theme if it exists there (logo is stored in branding settings)
        if (formatted.logoUrl) {
          setBrandingSettings(prev => ({ ...prev, logo_url: formatted.logoUrl }));
          setLoadedBranding(prev => ({ ...prev, logo_url: formatted.logoUrl }));
        }

        // Try to identify which preset this matches (a `logoUrl` preserved
        // through preset changes, see handlePresetChange, still matches).
        const matchedPreset = matchThemePreset(formatted);
        if (matchedPreset) {
          setCurrentThemeName(matchedPreset);
          setLoadedThemeName(matchedPreset);
        }
      }
    }
  }, [themeSettings, setTheme]);

  const handleBrandingChange = (key: string, value: any) => {
    setBrandingSettings(prev => ({ ...prev, [key]: value }));
  };

  // Force color mode is a setting like the rest: it goes through the draft
  // and the save bar (UX.md § 2), and the colour preview shows its effect
  // before it is saved.
  const handleForceColorModeChange = (value: 'dark' | 'light' | null) => {
    handleBrandingChange('force_color_mode', value);
  };

  // The colour picker being hovered or edited, so the preview can point at
  // where it lands; focusing one brings the colour preview forward.
  const [colorFocus, setColorFocus] = useState<ColorKey | null>(null);
  const [previewTab, setPreviewTab] = useState<'colors' | 'gallery'>('colors');
  const handleColorFocus = (key: ColorKey | null) => {
    setColorFocus(key);
    if (key) setPreviewTab('colors');
  };

  const handleThemeChange = (newTheme: ThemeConfig) => {
    // Preset configs don't carry a logoUrl or customCss, so a preset change
    // inside the customizer arrives here with those fields undefined. Keep
    // the existing values instead of wiping the persisted ones on save
    // (#317 for logoUrl, #645 for customCss).
    const mergedTheme: ThemeConfig = {
      ...newTheme,
      logoUrl: newTheme.logoUrl ?? currentTheme.logoUrl,
      customCss: newTheme.customCss ?? currentTheme.customCss,
      cssTemplateId: newTheme.cssTemplateId !== undefined ? newTheme.cssTemplateId : currentTheme.cssTemplateId,
    };
    setCurrentTheme(mergedTheme);
    if (newTheme.logoUrl !== undefined && newTheme.logoUrl !== currentTheme.logoUrl) {
      setBrandingSettings(prev => ({ ...prev, logo_url: newTheme.logoUrl || '' }));
    }
    if (isPreviewMode) {
      setTheme(mergedTheme);
    }
  };

  const handlePresetChange = (presetName: string) => {
    setCurrentThemeName(presetName);
    // Get the preset theme config
    const preset = GALLERY_THEME_PRESETS[presetName];
    if (preset) {
      // Preserve the existing logo + custom CSS when switching presets
      // (#317 for logo, #645 for customCss). Presets define a look; they
      // shouldn't silently drop the admin's persisted styling extras.
      setCurrentTheme(prev => ({
        ...preset.config,
        logoUrl: prev.logoUrl,
        customCss: prev.customCss,
        cssTemplateId: prev.cssTemplateId,
      }));
      if (isPreviewMode) {
        setTheme({
          ...preset.config,
          logoUrl: currentTheme.logoUrl,
          customCss: currentTheme.customCss
        });
      }
    }
  };

  const handleFaviconUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (file) {
      try {
        const faviconUrl = await settingsService.uploadFavicon(file);
        setBrandingSettings(prev => ({ ...prev, favicon_url: faviconUrl }));
        // The upload endpoint stores the URL and deletes the old file, so
        // the snapshot moves with it: Discard must not put back a URL that
        // no longer resolves, and a later save must not re-persist it.
        setLoadedBranding(prev => ({ ...prev, favicon_url: faviconUrl }));
        toast.success(t('toast.uploadSuccess'));
      } catch (error) {
        console.error('Failed to upload favicon:', error);
        toast.error(t('toast.uploadError'));
      }
    }
  };

  const handleLogoUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (file) {
      try {
        const logoUrl = await settingsService.uploadLogo(file);
        // The upload endpoint stores branding_logo_url and deletes the old
        // file. The logo also lives in theme_config.logoUrl, which is what
        // the page reads back on load, so that copy is stored here as well —
        // on the SAVED theme, not the draft, so other unsaved theme edits are
        // neither persisted nor lost. Both snapshots then move with the
        // draft: an upload alone is not a pending change, and Discard cannot
        // put a deleted file's URL back.
        // The upload is done whatever happens next, so the branding half
        // moves first; if storing the theme copy fails, the theme half stays
        // dirty and Save writes it — the deleted file's URL is never the one
        // a later Save or reload would pick up.
        setBrandingSettings(prev => ({ ...prev, logo_url: logoUrl }));
        setLoadedBranding(prev => ({ ...prev, logo_url: logoUrl }));
        let themeStored = false;
        if (themeSettings) {
          try {
            const storedTheme: ThemeConfig = { ...loadedTheme, logoUrl };
            await settingsService.updateTheme(storedTheme);
            themeStored = true;
          } catch (themeError) {
            console.error('Failed to store the logo in the theme:', themeError);
          }
        }
        if (themeStored) setLoadedTheme(prev => ({ ...prev, logoUrl }));
        setCurrentTheme(prev => {
          const updated = { ...prev, logoUrl };
          if (isPreviewMode) {
            setTheme(updated);
          }
          return updated;
        });
        toast.success(t('toast.uploadSuccess'));
      } catch (error) {
        console.error('Failed to upload logo:', error);
        toast.error(t('toast.uploadError'));
      }
    }
  };

  const handleRemoveLogo = () => {
    setBrandingSettings(prev => ({ ...prev, logo_url: '' }));
    setCurrentTheme(prev => {
      const updated = { ...prev, logoUrl: '' };
      if (isPreviewMode) {
        setTheme(updated);
      }
      return updated;
    });
  };

  // Dark-mode logo — self-contained (the upload endpoint persists
  // branding_logo_url_dark directly; not part of the theme payload).
  // Consumers (admin header, gallery) pick it when the theme is dark.
  const { data: pubSettings } = usePublicSettings();
  const [logoDarkUrl, setLogoDarkUrl] = useState('');
  useEffect(() => {
    if (pubSettings?.branding_logo_url_dark !== undefined) {
      setLogoDarkUrl(pubSettings.branding_logo_url_dark || '');
    }
  }, [pubSettings?.branding_logo_url_dark]);

  const refreshSettings = () => {
    queryClient.invalidateQueries({ queryKey: ['public-settings'] });
    queryClient.invalidateQueries({ queryKey: ['admin-settings'] });
  };

  const handleDarkLogoUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      const url = await settingsService.uploadLogo(file, 'dark');
      setLogoDarkUrl(url);
      refreshSettings();
      toast.success(t('toast.uploadSuccess'));
    } catch (error) {
      console.error('Failed to upload dark logo:', error);
      toast.error(t('toast.uploadError'));
    }
  };

  const handleRemoveDarkLogo = async () => {
    try {
      await settingsService.removeLogo('dark');
      setLogoDarkUrl('');
      refreshSettings();
    } catch (error) {
      console.error('Failed to remove dark logo:', error);
      toast.error(t('toast.saveError'));
    }
  };

  const handleWatermarkLogoUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (file) {
      try {
        const watermarkLogoUrl = await settingsService.uploadWatermarkLogo(file);
        setBrandingSettings(prev => ({ ...prev, watermark_logo_url: watermarkLogoUrl }));
        // Stored by the upload endpoint (old file deleted) — see the favicon handler.
        setLoadedBranding(prev => ({ ...prev, watermark_logo_url: watermarkLogoUrl }));
        toast.success(t('toast.uploadSuccess'));
      } catch (error) {
        console.error('Failed to upload watermark logo:', error);
        toast.error(t('toast.uploadError'));
      }
    }
  };

  // Covers the whole save: branding, theme, PDF font and every PDF scope.
  const [isSaving, setIsSaving] = useState(false);
  // The studio website becomes a link on every gallery, so the backend takes
  // only an absolute http(s) address; say so here instead of a failed save.
  const websiteUrlInvalid = !!brandingSettings.website_url?.trim()
    && !isAbsoluteHttpUrl(brandingSettings.website_url);

  // The customer dashboard header card stores its two switches itself.
  const customerPortalEnabled = useFeatureEnabled('customerPortal');
  const customerHeader = useSaveCardHost();

  // Everything saveBranding writes. The upload endpoints store their URL on
  // the spot, so the upload handlers move the snapshot along with the draft
  // and an upload alone does not read as dirty.
  const brandingDirty = pdfTheme.isDirty
    || JSON.stringify([brandingSettings, currentTheme, currentThemeName, pdfFontFamily])
      !== JSON.stringify([loadedBranding, loadedTheme, loadedThemeName, loadedPdfFontFamily]);
  const isDirty = brandingDirty || customerHeader.dirty;

  const handleSave = async () => {
    // Each on its own: an invalid field in the branding form is no reason to
    // hold back the card's switches, and neither waits for the other. Safe in
    // parallel: the endpoints upsert app_settings by key, and share no key.
    await Promise.all([
      customerHeader.dirty ? customerHeader.save() : undefined,
      brandingDirty ? saveBranding() : undefined,
    ]);
  };

  const saveBranding = async () => {
    if (websiteUrlInvalid) {
      toast.error(t('branding.websiteUrlInvalid'));
      return;
    }
    if (pdfTheme.invalidScopes.length > 0) {
      toast.error(t('branding.pdfTheme.invalid', 'The PDF theme for {{scopes}} has a margin or colour that is not valid. Fix it before saving.', {
        scopes: pdfTheme.invalidScopes.map((scope) => t(`branding.pdfTheme.scope.${scope}`, scope)).join(', '),
      }));
      return;
    }
    setIsSaving(true);
    try {
      // Sync logo URL from theme to branding settings, but never let an
      // undefined/empty theme.logoUrl wipe a logo that is still configured in
      // branding settings (#317 — preset selection does not imply logo removal).
      const updatedBrandingSettings = {
        ...brandingSettings,
        logo_url: currentTheme.logoUrl || brandingSettings.logo_url || ''
      };

      // Save branding settings to database
      await brandingMutation.mutateAsync(updatedBrandingSettings);

      // Save theme settings to database
      await themeMutation.mutateAsync(currentTheme);

      // Persist PDF font family if it changed. Skipped when the value
      // matches the snapshot to avoid touching business_profile on
      // every Branding save (the row carries unrelated settings).
      const savedPdfFontFamily = businessProfileSnapshot?.profile?.pdfFontFamily || null;
      if (savedPdfFontFamily !== pdfFontFamily) {
        await businessProfileService.update({
          pdfFontFamily: pdfFontFamily ? pdfFontFamily : null,
        });
        queryClient.invalidateQueries({ queryKey: ['business-profile-snapshot'] });
      }

      // PDF theme: each changed document type on its own; the failed ones
      // stay as drafts and are named.
      const failedPdfScopes = await pdfTheme.save();
      if (failedPdfScopes.length > 0) {
        toast.error(t('branding.pdfTheme.saveFailedScopes', 'Could not save the PDF theme for: {{scopes}}', {
          scopes: failedPdfScopes
            .map(({ scope, message }) => `${t(`branding.pdfTheme.scope.${scope}`, scope)}${message ? ` (${message})` : ''}`)
            .join(', '),
        }));
      }

      // Apply theme globally
      setTheme(currentTheme);

      // Update local state to reflect saved values
      setBrandingSettings(updatedBrandingSettings);
      setLoadedBranding(updatedBrandingSettings);
      setLoadedTheme(currentTheme);
      setLoadedThemeName(currentThemeName);
      setLoadedPdfFontFamily(pdfFontFamily);
    } catch (error) {
      console.error('Failed to save settings:', error);
    } finally {
      setIsSaving(false);
    }
  };

  const handleDiscard = () => {
    setBrandingSettings(loadedBranding);
    setCurrentTheme(loadedTheme);
    setCurrentThemeName(loadedThemeName);
    setPdfFontFamily(loadedPdfFontFamily);
    pdfTheme.discard();
    customerHeader.discard();
    if (isPreviewMode) {
      setTheme(loadedTheme);
    }
  };

  const handlePreview = () => {
    const previewWindow = window.open('/gallery/preview', '_blank');
    if (previewWindow) {
      // Send theme data to preview window
      setTimeout(() => {
        previewWindow.postMessage({
          type: 'THEME_PREVIEW',
          theme: currentTheme,
          branding: brandingSettings
        }, window.location.origin);
      }, 1000);
    }
  };

  if (isLoading) {
    return (
      <div className="flex items-center justify-center min-h-[400px]">
        <Loading size="lg" text={t('branding.loadingBranding')} />
      </div>
    );
  }

  return (
    <ErrorBoundary>
      <div>
        {/* Page Header */}
        <SectionPageHeader
          icon={Palette}
          title={t('branding.title')}
          description={t('branding.subtitle')}
          actions={(
            <>
              <Button
                variant="outline"
                leftIcon={<Eye className="w-4 h-4" />}
                onClick={handlePreview}
              >
                {t('branding.preview')}
              </Button>
            </>
          )}
        />

        {/* Company Branding */}
        <Card padding="md" className="mb-6">
          <h2 className="text-lg font-semibold text-heading mb-4">{t('branding.companyInfo')}</h2>
          <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
            <Input
              label={t('branding.companyName')}
              value={brandingSettings.company_name}
              onChange={(e) => handleBrandingChange('company_name', e.target.value)}
              placeholder={t('branding.companyName')}
              helperText={t('branding.companyNameHelp')}
            />
            <Input
              label={t('branding.companyTagline')}
              value={brandingSettings.company_tagline}
              onChange={(e) => handleBrandingChange('company_tagline', e.target.value)}
              placeholder={t('branding.companyTagline')}
              helperText={t('branding.companyTaglineHelp')}
            />
            <Input
              label={t('branding.supportEmail')}
              type="email"
              value={brandingSettings.support_email}
              onChange={(e) => handleBrandingChange('support_email', e.target.value)}
              placeholder="support@yourcompany.com"
              helperText={t('branding.supportEmailHelp')}
            />
            {/* Studio website: the gallery's logo and studio name link to it. */}
            <Input
              label={t('branding.websiteUrl')}
              type="url"
              value={brandingSettings.website_url || ''}
              onChange={(e) => handleBrandingChange('website_url', e.target.value)}
              placeholder="https://yourstudio.com"
              maxLength={2048}
              helperText={websiteShowsProfileValue
                ? t('branding.websiteUrlFromProfile')
                : t('branding.websiteUrlHelp')}
              error={websiteUrlInvalid ? t('branding.websiteUrlInvalid') : undefined}
            />
            <div>
              <label className="block text-sm font-medium text-body mb-2">
                {t('branding.footerText')}
              </label>
              <textarea
                value={brandingSettings.footer_text}
                onChange={(e) => handleBrandingChange('footer_text', e.target.value)}
                className="w-full px-3 py-2 border border-line-strong bg-panel text-heading rounded-lg focus:ring-2 focus:ring-accent"
                rows={2}
                placeholder={t('branding.footerTextPlaceholder', { year: new Date().getFullYear(), defaultValue: '© {{year}} Your Company. All rights reserved.' })}
              />
            </div>
          </div>

          {/* Social media links (#441) — appear as icons in the gallery
              footer above the legal-links row. Empty = hidden. */}
          <div className="mt-6 pt-6 border-t border-line">
            <h3 className="text-sm font-semibold text-heading mb-3">
              {t('branding.socialMedia.title', 'Social Media')}
            </h3>
            <p className="text-xs text-muted mb-4">
              {t('branding.socialMedia.help', 'Add URLs to render social-media icons in the gallery footer. Leave a field empty to hide that icon.')}
            </p>
            <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
              <Input
                label="Facebook"
                type="url"
                value={brandingSettings.facebook_url || ''}
                onChange={(e) => handleBrandingChange('facebook_url', e.target.value)}
                placeholder="https://facebook.com/yourstudio"
              />
              <Input
                label="Instagram"
                type="url"
                value={brandingSettings.instagram_url || ''}
                onChange={(e) => handleBrandingChange('instagram_url', e.target.value)}
                placeholder="https://instagram.com/yourstudio"
              />
              <Input
                label="WhatsApp"
                type="text"
                value={brandingSettings.whatsapp_url || ''}
                onChange={(e) => handleBrandingChange('whatsapp_url', e.target.value)}
                placeholder="https://wa.me/491234567890 or +491234567890"
                helperText={t('branding.socialMedia.whatsappHelp', 'A wa.me URL or a phone number with country code (will be converted).')}
              />
              <Input
                label="X / Twitter"
                type="url"
                value={brandingSettings.twitter_url || ''}
                onChange={(e) => handleBrandingChange('twitter_url', e.target.value)}
                placeholder="https://x.com/yourstudio"
              />
              <Input
                label="YouTube"
                type="url"
                value={brandingSettings.youtube_url || ''}
                onChange={(e) => handleBrandingChange('youtube_url', e.target.value)}
                placeholder="https://youtube.com/@yourstudio"
              />
            </div>
          </div>

          {/* Promotional banner (#440) — markdown content rendered above
              or below the gallery footer. Per-event override is set on
              the Edit Event form; this is the global default. */}
          <div className="mt-6 pt-6 border-t border-line">
            <h3 className="text-sm font-semibold text-heading mb-3">
              {t('branding.promo.title', 'Gallery Promotional Banner')}
            </h3>
            <p className="text-xs text-muted mb-4">
              {t('branding.promo.help', 'Markdown shown above or below the gallery footer (e.g. seasonal offer, print discount). Per-event overrides take priority.')}
            </p>
            <div className="space-y-3">
              <div className="flex flex-col sm:flex-row gap-3">
                <div className="flex-1">
                  <label className="block text-sm font-medium text-body mb-2">
                    {t('branding.promo.position', 'Position')}
                  </label>
                  <select
                    value={brandingSettings.promo_position || 'above_footer'}
                    onChange={(e) => handleBrandingChange('promo_position', e.target.value as 'above_footer' | 'below_footer')}
                    className="w-full px-3 py-2 border border-line-strong bg-panel text-heading rounded-lg focus:ring-2 focus:ring-accent"
                  >
                    <option value="above_footer">{t('branding.promo.aboveFooter', 'Above footer')}</option>
                    <option value="below_footer">{t('branding.promo.belowFooter', 'Below footer')}</option>
                  </select>
                </div>
                {/* Horizontal alignment (#482). Defaults to center
                    so the banner aligns with the gallery footer. */}
                <div className="flex-1">
                  <label className="block text-sm font-medium text-body mb-2">
                    {t('branding.promo.alignment', 'Alignment')}
                  </label>
                  <select
                    value={brandingSettings.promo_alignment || 'center'}
                    onChange={(e) => handleBrandingChange('promo_alignment', e.target.value as 'left' | 'center' | 'right')}
                    className="w-full px-3 py-2 border border-line-strong bg-panel text-heading rounded-lg focus:ring-2 focus:ring-accent"
                  >
                    <option value="left">{t('branding.promo.alignLeft', 'Left')}</option>
                    <option value="center">{t('branding.promo.alignCenter', 'Center (default — matches footer)')}</option>
                    <option value="right">{t('branding.promo.alignRight', 'Right')}</option>
                  </select>
                </div>
              </div>
              <div>
                <label className="block text-sm font-medium text-body mb-2">
                  {t('branding.promo.content', 'Content (markdown)')}
                </label>
                <textarea
                  value={brandingSettings.promo_markdown || ''}
                  onChange={(e) => handleBrandingChange('promo_markdown', e.target.value)}
                  className="w-full px-3 py-2 border border-line-strong bg-panel text-heading rounded-lg focus:ring-2 focus:ring-accent font-mono text-sm"
                  rows={5}
                  placeholder={t('branding.promo.placeholder', '**Spring offer**: 20% off prints with code SPRING — see the [print shop](https://example.com).')}
                />
                <p className="text-xs text-muted mt-1">
                  {t('branding.promo.markdownHelp', 'Bold, italic, links, lists, and headings supported. HTML is stripped.')}
                </p>
              </div>
              {brandingSettings.promo_markdown && brandingSettings.promo_markdown.trim() && (
                <div className="rounded-lg border border-line p-4 bg-neutral-50 dark:bg-neutral-800/40">
                  <div className="text-xs uppercase tracking-wider text-muted mb-2">
                    {t('branding.promo.preview', 'Preview')}
                  </div>
                  {/* Preview mirrors the live gallery render — same
                      alignment class so the admin sees what guests
                      will see (#482). */}
                  <MarkdownContent
                    source={brandingSettings.promo_markdown}
                    className={`text-sm text-body prose prose-sm dark:prose-invert max-w-none prose-a:text-accent ${
                      brandingSettings.promo_alignment === 'left' ? 'text-left'
                        : brandingSettings.promo_alignment === 'right' ? 'text-right'
                        : 'text-center'
                    }`}
                  />
                </div>
              )}
            </div>
          </div>

          {/* Gallery info banner (#932) — markdown rendered ABOVE the photo
              grid, so guests see it on load. Distinct from the promotional
              banner above, which stays by the footer for marketing copy.
              Per-event override lives on the Edit Event form; this is the
              global default that applies to every gallery. */}
          <div className="mt-6 pt-6 border-t border-line">
            <h3 className="text-sm font-semibold text-heading mb-3">
              {t('branding.infoBanner.title', 'Gallery Info Banner')}
            </h3>
            <p className="text-xs text-muted mb-4">
              {t('branding.infoBanner.description', 'A short note shown at the top of every gallery, above the photos — useful for usage hints. Leave empty to hide it. Individual events can override or switch it off.')}
            </p>
            <div className="space-y-4">
              <div>
                <label className="block text-sm font-medium text-body mb-2">
                  {t('branding.infoBanner.content', 'Content (markdown)')}
                </label>
                <textarea
                  value={brandingSettings.info_markdown || ''}
                  onChange={(e) => handleBrandingChange('info_markdown', e.target.value)}
                  className="w-full px-3 py-2 border border-line-strong bg-panel text-heading rounded-lg focus:ring-2 focus:ring-accent font-mono text-sm"
                  rows={3}
                  placeholder={t('branding.infoBanner.placeholder', 'Use the menu button in the top-left corner to filter the photos.')}
                />
                <p className="text-xs text-muted mt-1">
                  {t('branding.infoBanner.markdownHelp', 'Bold, italic, links, lists, and headings supported. HTML is stripped.')}
                </p>
              </div>
              {brandingSettings.info_markdown && brandingSettings.info_markdown.trim() && (
                <div className="rounded-lg border border-line p-4 bg-neutral-50 dark:bg-neutral-800/40">
                  <div className="text-xs uppercase tracking-wider text-muted mb-2">
                    {t('branding.infoBanner.preview', 'Preview')}
                  </div>
                  {/* Mirrors the live gallery render — centred, same prose
                      classes — so the admin sees what guests will see. */}
                  <MarkdownContent
                    source={brandingSettings.info_markdown}
                    className="text-sm text-body prose prose-sm dark:prose-invert max-w-none prose-a:text-accent text-center"
                  />
                </div>
              )}
            </div>
          </div>

          <div className="mt-6 pt-6 border-t border-line">
            <div>
              <label className="block text-sm font-medium text-body mb-2">
                {t('branding.favicon')}
              </label>
              <div className="space-y-2">
                {brandingSettings.favicon_url && (
                  <div className="flex items-center gap-2">
                    <img 
                      src={brandingSettings.favicon_url.startsWith('http') ? brandingSettings.favicon_url : buildResourceUrl(brandingSettings.favicon_url)} 
                      alt="" 
                      className="w-8 h-8"
                    />
                    <span className="text-sm text-soft">{t('branding.currentFavicon')}</span>
                    <Button
                      variant="ghost"
                      size="sm"
                      onClick={() => handleBrandingChange('favicon_url', '')}
                    >
                      {t('branding.removeFavicon')}
                    </Button>
                  </div>
                )}
                <div>
                  <input
                    ref={faviconInputRef}
                    type="file"
                    accept="image/png,image/x-icon"
                    onChange={handleFaviconUpload}
                    className="hidden"
                  />
                  <Button
                    variant="secondary"
                    size="sm"
                    onClick={() => faviconInputRef.current?.click()}
                    leftIcon={<Upload className="w-4 h-4" />}
                  >
                    {t('branding.uploadFavicon')}
                  </Button>
                  <p className="text-xs text-soft mt-1">{t('branding.faviconHelp')}</p>
                </div>
              </div>
            </div>
          </div>

          {/* Logo Customization Settings */}
          <div className="mt-6 pt-6 border-t border-line">
            <h3 className="text-md font-semibold text-heading mb-4">{t('branding.logoCustomization', 'Logo Customization')}</h3>

            <div className="space-y-4">
              {/* Logo Upload */}
              <div>
                <label className="block text-sm font-medium text-body mb-2">
                  {t('branding.logo', 'Logo')}
                </label>
                <div className="flex items-center gap-4">
                  {brandingSettings.logo_url && (
                    <div className="relative">
                      <img 
                        src={brandingSettings.logo_url.startsWith('http') ? brandingSettings.logo_url : buildResourceUrl(brandingSettings.logo_url)} 
                        alt={t('branding.logo', 'Logo')}
                        className="h-16 object-contain bg-inset rounded p-2"
                      />
                      <button
                        type="button"
                        onClick={handleRemoveLogo}
                        className="absolute -top-2 -right-2 bg-danger text-white rounded-full w-6 h-6 flex items-center justify-center hover:opacity-90"
                      >
                        ×
                      </button>
                    </div>
                  )}
                  <div>
                    <input
                      type="file"
                      accept="image/png,image/jpeg,image/svg+xml"
                      onChange={handleLogoUpload}
                      className="hidden"
                      id="logo-upload"
                    />
                    <Button
                      variant="secondary"
                      size="sm"
                      onClick={() => document.getElementById('logo-upload')?.click()}
                      leftIcon={<Upload className="w-4 h-4" />}
                    >
                      {brandingSettings.logo_url ? t('branding.changeLogo', 'Change Logo') : t('branding.uploadLogo', 'Upload Logo')}
                    </Button>
                  </div>
                </div>
                <p className="text-xs text-soft mt-1">
                  {t('branding.logoHelp', 'PNG, JPG or SVG format, recommended width: 200px')}
                </p>
              </div>
              {/* Dark-mode logo */}
              <div>
                <label className="block text-sm font-medium text-body mb-2">
                  {t('branding.logoDark', 'Dark-mode logo')}
                </label>
                <div className="flex items-center gap-4">
                  {logoDarkUrl && (
                    <div className="relative">
                      <img
                        src={logoDarkUrl.startsWith('http') ? logoDarkUrl : buildResourceUrl(logoDarkUrl)}
                        alt={t('branding.logoDark', 'Dark-mode logo')}
                        className="h-16 object-contain bg-neutral-800 rounded p-2"
                      />
                      <button
                        type="button"
                        onClick={handleRemoveDarkLogo}
                        className="absolute -top-2 -right-2 bg-danger text-white rounded-full w-6 h-6 flex items-center justify-center hover:opacity-90"
                      >
                        ×
                      </button>
                    </div>
                  )}
                  <div>
                    <input
                      type="file"
                      accept="image/png,image/jpeg,image/svg+xml"
                      onChange={handleDarkLogoUpload}
                      className="hidden"
                      id="logo-dark-upload"
                    />
                    <Button
                      variant="secondary"
                      size="sm"
                      onClick={() => document.getElementById('logo-dark-upload')?.click()}
                      leftIcon={<Upload className="w-4 h-4" />}
                    >
                      {logoDarkUrl ? t('branding.changeLogo', 'Change Logo') : t('branding.uploadLogo', 'Upload Logo')}
                    </Button>
                  </div>
                </div>
                <p className="text-xs text-soft mt-1">
                  {t('branding.logoDarkHelp', 'Optional. Shown on dark themes / dark mode; falls back to the main logo when unset.')}
                </p>
              </div>
              {/* Logo Size */}
              <div>
                <label className="block text-sm font-medium text-body mb-2">
                  {t('branding.logoSize', 'Logo Size')}
                </label>
                <select
                  value={brandingSettings.logo_size || 'medium'}
                  onChange={(e) => handleBrandingChange('logo_size', e.target.value)}
                  className="w-full px-3 py-2 border border-line-strong bg-panel text-heading rounded-lg focus:ring-2 focus:ring-accent"
                >
                  <option value="small">{t('branding.logoSizeSmall', 'Small (32px)')}</option>
                  <option value="medium">{t('branding.logoSizeMedium', 'Medium (48px)')}</option>
                  <option value="large">{t('branding.logoSizeLarge', 'Large (64px)')}</option>
                  <option value="xlarge">{t('branding.logoSizeXLarge', 'Extra Large (96px)')}</option>
                  <option value="custom">{t('branding.logoSizeCustom', 'Custom')}</option>
                </select>
              </div>

              {/* Custom Height (only shown when size is custom) */}
              {brandingSettings.logo_size === 'custom' && (
                <div>
                  <label className="block text-sm font-medium text-body mb-2">
                    {t('branding.logoMaxHeight', 'Maximum Height (pixels)')}
                  </label>
                  <input
                    type="number"
                    min="20"
                    max="200"
                    value={brandingSettings.logo_max_height || 48}
                    onChange={(e) => handleBrandingChange('logo_max_height', parseInt(e.target.value))}
                    className="w-full px-3 py-2 border border-line-strong bg-panel text-heading rounded-lg focus:ring-2 focus:ring-accent"
                  />
                  <p className="text-xs text-soft mt-1">
                    {t('branding.logoMaxHeightHelp', 'Set a custom maximum height for the logo (20-200 pixels)')}
                  </p>
                </div>
              )}

              {/* Logo Position
                  - left / center / right: position inside the gallery header bar.
                  - sidepanel: moves the logo out of the gallery header
                    and into the admin sidebar's brand row (replaces the
                    "PicPeak Admin" text; the favicon takes over when
                    the sidebar is collapsed). The gallery falls back
                    to 'left' for its own rendering. */}
              <div>
                <label className="block text-sm font-medium text-body mb-2">
                  {t('branding.logoPosition', 'Logo Position in Header')}
                </label>
                <div className="flex flex-wrap gap-2">
                  {(['sidepanel', 'left', 'center', 'right'] as const).map((position) => (
                    <button
                      key={position}
                      type="button"
                      onClick={() => handleBrandingChange('logo_position', position)}
                      className={`px-4 py-2 rounded-lg text-sm font-medium transition-colors ${
                        brandingSettings.logo_position === position
                          ? 'bg-accent-dark text-white'
                          : 'bg-inset text-body hover:bg-neutral-200 dark:hover:bg-neutral-600'
                      }`}
                    >
                      {t(`branding.position${position.charAt(0).toUpperCase() + position.slice(1)}`, position.charAt(0).toUpperCase() + position.slice(1))}
                    </button>
                  ))}
                </div>
                {brandingSettings.logo_position === 'sidepanel' && (
                  <p className="text-xs text-soft mt-2">
                    {t('branding.positionSidepanelHelp',
                      'The logo appears in the admin sidebar instead of the header. When the sidebar is collapsed, the favicon is shown.')}
                  </p>
                )}
              </div>

              {/* Display Mode */}
              <div>
                <label className="block text-sm font-medium text-body mb-2">
                  {t('branding.logoDisplayMode', 'Display Mode')}
                </label>
                <select
                  value={brandingSettings.logo_display_mode || 'logo_and_text'}
                  onChange={(e) => handleBrandingChange('logo_display_mode', e.target.value)}
                  className="w-full px-3 py-2 border border-line-strong bg-panel text-heading rounded-lg focus:ring-2 focus:ring-accent"
                >
                  <option value="logo_only">{t('branding.logoOnly', 'Logo Only')}</option>
                  <option value="text_only">{t('branding.textOnly', 'Company Name Only')}</option>
                  <option value="logo_and_text">{t('branding.logoAndText', 'Logo and Company Name')}</option>
                </select>
              </div>

              {/* Display Options */}
              <div className="space-y-3">
                <label className="flex items-center gap-3 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={brandingSettings.logo_display_header !== false}
                    onChange={(e) => handleBrandingChange('logo_display_header', e.target.checked)}
                    className="rounded border-line-strong text-accent focus:ring-accent"
                  />
                  <div>
                    <span className="text-sm font-medium text-heading">
                      {t('branding.showLogoInHeader', 'Show logo in gallery header')}
                    </span>
                    <p className="text-xs text-soft">
                      {t('branding.showLogoInHeaderHelp', 'Display the logo in the main header bar')}
                    </p>
                  </div>
                </label>

                <label className="flex items-center gap-3 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={brandingSettings.logo_display_hero !== false}
                    onChange={(e) => handleBrandingChange('logo_display_hero', e.target.checked)}
                    className="rounded border-line-strong text-accent focus:ring-accent"
                  />
                  <div>
                    <span className="text-sm font-medium text-heading">
                      {t('branding.showLogoInHero', 'Show logo in hero section')}
                    </span>
                    <p className="text-xs text-soft">
                      {t('branding.showLogoInHeroHelp', 'Display the logo in hero sections (for non-grid layouts)')}
                    </p>
                  </div>
                </label>
              </div>
            </div>
          </div>

          {/* Login-page-only logo controls (#354 follow-up). These do
             NOT affect gallery/admin headers — those keep their own
             logo_size knob above. */}
          <div className="mt-6 pt-6 border-t border-line">
            <h3 className="text-md font-semibold text-heading mb-1">
              {t('branding.loginLogo.title', 'Login pages logo')}
            </h3>
            <p className="text-xs text-muted mb-4">
              {t('branding.loginLogo.subtitle', 'Controls only /admin/login and /customer/login. Gallery and admin chrome use the logo settings above.')}
            </p>

            <div className="space-y-4">
              {/* Frame toggle */}
              <label className="flex items-start gap-3 cursor-pointer">
                <input
                  type="checkbox"
                  checked={brandingSettings.login_logo_frame_enabled !== false}
                  onChange={(e) => handleBrandingChange('login_logo_frame_enabled', e.target.checked)}
                  className="mt-0.5 rounded border-line-strong text-accent focus:ring-accent"
                />
                <div>
                  <span className="text-sm font-medium text-heading">
                    {t('branding.loginLogo.frame', 'Show tinted frame behind the logo')}
                  </span>
                  <p className="text-xs text-soft">
                    {t(
                      'branding.loginLogo.frameHelp',
                      'When off, the logo sits directly on the page background. Useful for logos that already include their own backdrop.',
                    )}
                  </p>
                </div>
              </label>

              {/* Size selector */}
              <div>
                <label className="block text-sm font-medium text-body mb-2">
                  {t('branding.loginLogo.size', 'Logo size on login pages')}
                </label>
                <select
                  value={brandingSettings.login_logo_size || 'medium'}
                  onChange={(e) => handleBrandingChange('login_logo_size', e.target.value as 'small' | 'medium' | 'large' | 'xlarge')}
                  className="w-full px-3 py-2 border border-line-strong bg-panel text-heading rounded-lg focus:ring-2 focus:ring-accent"
                >
                  <option value="small">{t('branding.loginLogo.sizeSmall', 'Small')}</option>
                  <option value="medium">{t('branding.loginLogo.sizeMedium', 'Medium (default)')}</option>
                  <option value="large">{t('branding.loginLogo.sizeLarge', 'Large')}</option>
                  <option value="xlarge">{t('branding.loginLogo.sizeXLarge', 'Extra large')}</option>
                </select>
              </div>
            </div>
          </div>

          {/* White Label Settings */}
          <div className="mt-6 pt-6 border-t border-line">
            <h3 className="text-md font-semibold text-heading mb-4">{t('branding.whiteLabel', 'White Label')}</h3>
            <label className="flex items-center gap-3 cursor-pointer">
              <input
                type="checkbox"
                checked={brandingSettings.hide_powered_by === true}
                onChange={(e) => handleBrandingChange('hide_powered_by', e.target.checked)}
                className="rounded border-line-strong text-accent focus:ring-accent"
              />
              <div>
                <span className="text-sm font-medium text-heading">
                  {t('branding.hidePoweredBy', 'Hide "Powered by PicPeak" branding')}
                </span>
                <p className="text-xs text-soft">
                  {t('branding.hidePoweredByHelp', 'Remove the PicPeak attribution from gallery footers for a fully white-labeled experience')}
                </p>
              </div>
            </label>
          </div>

          <div className="mt-6 pt-6 border-t border-line">
            <label className="flex items-center gap-3 cursor-pointer">
              <input
                type="checkbox"
                checked={brandingSettings.watermark_enabled}
                onChange={(e) => handleBrandingChange('watermark_enabled', e.target.checked)}
                className="rounded border-line-strong text-accent focus:ring-accent"
              />
              <div>
                <span className="text-sm font-medium text-heading">{t('branding.enableWatermarks')}</span>
                <p className="text-xs text-soft">{t('branding.watermarkHelp')}</p>
              </div>
            </label>
          </div>

          {/* Watermark Settings */}
          {brandingSettings.watermark_enabled && (
            <div className="mt-6 space-y-6 border-t border-line pt-6">
              <h3 className="text-md font-semibold text-heading">{t('branding.watermarkSettings')}</h3>

              {/* Watermark Logo Upload */}
              <div>
                <label className="block text-sm font-medium text-body mb-2">
                  {t('branding.watermarkLogo')}
                </label>
                <div className="space-y-2">
                  {brandingSettings.watermark_logo_url && (
                    <div className="flex items-center gap-2">
                      <img 
                        src={brandingSettings.watermark_logo_url.startsWith('http') ? brandingSettings.watermark_logo_url : buildResourceUrl(brandingSettings.watermark_logo_url)} 
                        alt="" 
                        className="h-16 w-auto object-contain bg-inset p-2 rounded"
                      />
                      <span className="text-sm text-soft">{t('branding.currentWatermark')}</span>
                      <Button
                        variant="ghost"
                        size="sm"
                        onClick={() => handleBrandingChange('watermark_logo_url', '')}
                      >
                        {t('common.delete')}
                      </Button>
                    </div>
                  )}
                  <div>
                    <input
                      type="file"
                      accept="image/png"
                      onChange={handleWatermarkLogoUpload}
                      className="hidden"
                      id="watermark-upload"
                    />
                    <label htmlFor="watermark-upload">
                      <Button
                        variant="secondary"
                        size="sm"
                        onClick={() => document.getElementById('watermark-upload')?.click()}
                        leftIcon={<Upload className="w-4 h-4" />}
                      >
                        {t('branding.uploadWatermarkLogo')}
                      </Button>
                    </label>
                    <p className="text-xs text-soft mt-1">{t('branding.watermarkHelp')}</p>
                  </div>
                </div>
              </div>

              {/* Position Selector */}
              <div>
                <label className="block text-sm font-medium text-body mb-2">
                  {t('branding.watermarkPosition')}
                </label>
                <div className="grid grid-cols-3 gap-2 max-w-xs">
                  {[
                    { value: 'top-left', label: t('branding.topLeft') },
                    { value: 'top-right', label: t('branding.topRight') },
                    { value: 'center', label: t('branding.center') },
                    { value: 'bottom-left', label: t('branding.bottomLeft') },
                    { value: 'bottom-right', label: t('branding.bottomRight') }
                  ].map((position) => (
                    <button
                      key={position.value}
                      type="button"
                      onClick={() => handleBrandingChange('watermark_position', position.value)}
                      className={`px-3 py-2 text-sm rounded-lg border transition-colors ${
                        brandingSettings.watermark_position === position.value
                          ? 'bg-accent-dark text-white border-accent-dark'
                          : 'bg-panel text-body border-line-strong hover:bg-hover'
                      }`}
                    >
                      {position.label}
                    </button>
                  ))}
                </div>
              </div>

              {/* Opacity Slider */}
              <div>
                <label className="block text-sm font-medium text-body mb-2">
                  {t('branding.watermarkOpacity')}: {brandingSettings.watermark_opacity || 50}%
                </label>
                <input
                  type="range"
                  min="10"
                  max="100"
                  step="10"
                  value={brandingSettings.watermark_opacity || 50}
                  onChange={(e) => handleBrandingChange('watermark_opacity', parseInt(e.target.value))}
                  className="w-full slider"
                  style={{
                    WebkitAppearance: 'none',
                    appearance: 'none',
                    height: '8px',
                    background: 'var(--ui-fill-strong)',
                    borderRadius: '4px',
                    outline: 'none'
                  }}
                />
                <div className="flex justify-between text-xs text-muted mt-1">
                  <span>10%</span>
                  <span>50%</span>
                  <span>100%</span>
                </div>
              </div>

              {/* Size Slider */}
              <div>
                <label className="block text-sm font-medium text-body mb-2">
                  {t('branding.watermarkSize')}: {brandingSettings.watermark_size || 15}%
                </label>
                <input
                  type="range"
                  min="5"
                  max="30"
                  step="5"
                  value={brandingSettings.watermark_size || 15}
                  onChange={(e) => handleBrandingChange('watermark_size', parseInt(e.target.value))}
                  className="w-full slider"
                  style={{
                    WebkitAppearance: 'none',
                    appearance: 'none',
                    height: '8px',
                    background: 'var(--ui-fill-strong)',
                    borderRadius: '4px',
                    outline: 'none'
                  }}
                />
                <div className="flex justify-between text-xs text-muted mt-1">
                  <span>5%</span>
                  <span>15%</span>
                  <span>30%</span>
                </div>
              </div>
            </div>
          )}
        </Card>

        {/* Customer dashboard branding (#354). Sits between "Company
            Information" and "Gallery Theme" so it stays adjacent to the
            other brand-visibility controls. Self-hides when the
            customerPortal feature flag is off. */}
        <div className="mb-6">
          {customerPortalEnabled && <CustomerDashboardBrandingCard {...customerHeader.card} />}
        </div>

        {/* Theme Customization */}
        <div className="mb-6">
          <h2 className="text-lg font-semibold text-heading mb-4 flex items-center gap-2">
            <Palette className="w-5 h-5" />
            {t('branding.galleryTheme')}
          </h2>
          <div className="mb-4">
            <label className="flex items-center gap-2 cursor-pointer">
              <input
                type="checkbox"
                checked={isPreviewMode}
                onChange={(e) => setIsPreviewMode(e.target.checked)}
                className="rounded border-line-strong text-accent focus:ring-accent"
              />
              <span className="text-sm text-body">{t('branding.applyLivePreview')}</span>
            </label>
          </div>
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
            {/* Left side - Theme Customizer.
                The PDF typography card is injected via the
                customizer's `slotBeforeCustomCss` so it sits
                immediately after the web Typography & Style section
                and before the (often bulky) Custom CSS editor —
                keeps all typography choices visually grouped.
                Hidden when no PDF-producing feature is on; persisted
                via the top-level Save button (handleSave). */}
            <div>
              <ThemeCustomizerEnhanced
                value={currentTheme}
                onChange={handleThemeChange}
                presetName={currentThemeName}
                onPresetChange={handlePresetChange}
                forceColorMode={brandingSettings.force_color_mode ?? null}
                onForceColorModeChange={handleForceColorModeChange}
                statusColors={brandingSettings.status_colors || {}}
                onStatusColorsChange={(next) => handleBrandingChange('status_colors', next)}
                onColorFocus={handleColorFocus}
                slotAfterColors={pdfEnabled
                  ? <PdfThemeCard state={pdfTheme} brandAccent={currentTheme.accentDarkColor} />
                  : null}
                // The global CSS template: every gallery without custom
                // styling renders with it (backend services/galleryTheme).
                cssTemplates={cssTemplates}
                cssTemplateId={currentTheme.cssTemplateId ?? null}
                onCssTemplateChange={(cssTemplateId) => handleThemeChange({ ...currentTheme, cssTemplateId })}
                slotBeforeCustomCss={
                  (flags.quotes || flags.bills || flags.taxReport)
                    ? <PdfTypographyCard value={pdfFontFamily} onChange={setPdfFontFamily} />
                    : null
                }
              />
            </div>

            {/* Right side: the preview, next to the pickers. Colours shows
                only the palette being edited (and where a hovered colour
                lands); Gallery renders it as a gallery page. */}
            <div className="lg:sticky lg:top-4 lg:h-fit">
              <Card className="p-4">
                <Tabs
                  aria-label={t('branding.livePreview')}
                  items={[
                    { id: 'colors' as const, label: t('branding.colorPreview.colorsTab', 'Colours') },
                    { id: 'gallery' as const, label: t('branding.colorPreview.galleryTab', 'Gallery') },
                  ]}
                  value={previewTab}
                  onChange={setPreviewTab}
                  className="mb-4"
                />
                {previewTab === 'colors' ? (
                  <ThemeColorPreview
                    theme={currentTheme}
                    statusColors={brandingSettings.status_colors || {}}
                    forceColorMode={brandingSettings.force_color_mode ?? null}
                    highlight={colorFocus}
                  />
                ) : (
                  <GalleryPreview
                    theme={currentTheme}
                    branding={{ ...brandingSettings, logo_url_dark: logoDarkUrl }}
                    className="shadow-lg"
                  />
                )}
              </Card>
            </div>
          </div>
        </div>

        <FontsCard />
        {(flags.quotes || flags.bills || flags.taxReport || flags.contracts) && <PdfFontsCard />}

        {/* Event-Specific Themes Info */}
        <Card padding="md" className="bg-info-soft border-info-line">
          <div className="flex items-start gap-3">
            <Palette className="w-5 h-5 text-info-text flex-shrink-0 mt-0.5" />
            <div>
              <h3 className="text-sm font-medium text-info-text">{t('branding.eventSpecificThemes')}</h3>
              <p className="text-sm text-info-text mt-1">
                {t('branding.eventThemesInfo')}
              </p>
            </div>
          </div>
        </Card>

        <SettingsSaveBar
          isDirty={isDirty}
          isSaving={isSaving || customerHeader.saving}
          onSave={() => { void handleSave(); }}
          onDiscard={handleDiscard}
        />
      </div>
    </ErrorBoundary>
  );
};
