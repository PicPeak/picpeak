import React, { useEffect, useMemo, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { toast } from 'react-toastify';
import { Globe, ShieldCheck, Sparkles } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import DOMPurify from 'dompurify';

import { Button, Card, ErrorState, Loading, useConfirm } from '../../common';
import { settingsService, type PublicSiteBranding } from '../../../services/settings.service';
import { useUnsavedChanges } from '../../../contexts/UnsavedChangesContext';
import { applyBrandTokens } from './publicSiteTokens';
import {
  INITIAL_LANDING, dirtyFields, discardDraft, editDraft, hydrateDraft, resetDraft, savedDraft,
  type LandingState, type LandingValues,
} from './landingDraft';

/**
 * The single-page landing page shown at the site root: its HTML, CSS and
 * on/off switch, with the default template and a sandboxed preview. Saved
 * through the general settings. Only on a build that does not offer the
 * website builder (stable, backend utils/releaseChannel.js); with the
 * builder, the landing page is the website's.
 */
interface LegacyLandingPageCardProps {
  /** settings.edit: without it the page is shown, not changed (the server refuses). */
  canEdit: boolean;
}

export const LegacyLandingPageCard: React.FC<LegacyLandingPageCardProps> = ({ canEdit }) => {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const [form, setForm] = useState<LandingState>(INITIAL_LANDING);
  const { enabled: publicSiteEnabled, html: publicSiteHtml, css: publicSiteCss } = form.draft;
  const setPublicSiteEnabled = (value: boolean) => setForm((s) => editDraft(s, 'enabled', value));
  const setPublicSiteHtml = (value: string) => setForm((s) => editDraft(s, 'html', value));
  const setPublicSiteCss = (value: string) => setForm((s) => editDraft(s, 'css', value));
  const [publicSiteBaseCss, setPublicSiteBaseCss] = useState('');
  const [publicSiteBranding, setPublicSiteBranding] = useState<PublicSiteBranding | undefined>(undefined);

  const confirm = useConfirm();
  const {
    data: adminSettings, isLoading: isLoadingAdminSettings, isError: settingsFailed, refetch: refetchSettings, isFetching: settingsFetching,
  } = useQuery({
    queryKey: ['admin-settings'],
    queryFn: () => settingsService.getAllSettings(),
  });

  const { data: publicSiteDefaults, isLoading: isLoadingPublicDefaults } = useQuery({
    queryKey: ['public-site-defaults'],
    queryFn: () => settingsService.getPublicSiteDefaults(),
  });

  const publicSiteSaveMutation = useMutation({
    mutationFn: async (sent: LandingValues) => {
      const trimmedHtml = sent.html.trim();
      if (sent.enabled && !trimmedHtml) {
        throw new Error('PUBLIC_SITE_HTML_REQUIRED');
      }
      const answer = await settingsService.updatePublicSite({ enabled: sent.enabled, html: trimmedHtml, css: sent.css });
      // What the server stored (the CSS sanitised, the HTML trimmed), which
      // the form shows as saved; what was sent if the answer lacks it.
      return answer?.publicSite ?? { enabled: sent.enabled, html: trimmedHtml, css: sent.css };
    },
    onSuccess: async (stored, sent) => {
      // Reconciled from the save itself: a save the server stores unchanged
      // (only whitespace added) brings no new settings object to hydrate from.
      setForm((s) => savedDraft(s, sent, stored));
      toast.success(t('settings.publicSite.saveSuccess'));
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ['admin-settings'] }),
        queryClient.invalidateQueries({ queryKey: ['public-site-defaults'] }),
      ]);
    },
    onError: (error: Error) => {
      if (error?.message === 'PUBLIC_SITE_HTML_REQUIRED') {
        toast.error(t('settings.publicSite.htmlRequired'));
        return;
      }
      toast.error(t('settings.publicSite.saveError'));
    },
  });

  const publicSiteResetMutation = useMutation({
    // The draft when the reset started, for reconciling (resetDraft).
    mutationFn: async (_atStart: LandingValues) => settingsService.resetPublicSite(),
    onSuccess: async (data, atStart) => {
      toast.success(t('settings.publicSite.resetSuccess'));
      // The template is stored now; fields typed into meanwhile keep their edit.
      setForm((s) => resetDraft(s, atStart, { html: data.html || '', css: data.css || '' }));
      setPublicSiteBaseCss(data.baseCss || '');
      setPublicSiteBranding(data.branding ?? publicSiteDefaults?.branding);
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ['admin-settings'] }),
        queryClient.invalidateQueries({ queryKey: ['public-site-defaults'] }),
      ]);
    },
    onError: () => {
      toast.error(t('settings.publicSite.resetError'));
    },
  });

  useEffect(() => {
    if (publicSiteDefaults) {
      setPublicSiteBaseCss(publicSiteDefaults.baseCss || '');
      setPublicSiteBranding(publicSiteDefaults.branding);
    }
  }, [publicSiteDefaults]);

  // Every load of the settings (first, after a save, or a background refetch
  // such as the maintenance banner's poll): changed fields stay as typed.
  useEffect(() => {
    if (!adminSettings) return;
    setForm((s) => hydrateDraft(s, {
      enabled: Boolean(adminSettings.general_public_site_enabled),
      html: (adminSettings.general_public_site_html as string) || '',
      css: (adminSettings.general_public_site_custom_css as string) || '',
    }));
  }, [adminSettings]);

  // No autosave: every edit is saved or discarded on purpose. The CMS page
  // editor below has the page's save bar, so this card saves on its own.
  const publicSiteDirty = dirtyFields(form).length > 0;
  // The template replaces the stored, possibly live page at once, and
  // Discard cannot bring it back: ask first.
  const confirmReset = async () => {
    const atStart = form.draft;
    const ok = await confirm({
      title: t('settings.publicSite.resetConfirmTitle'),
      message: t('settings.publicSite.resetConfirmMessage'),
      confirmLabel: t('settings.publicSite.resetConfirm'),
      variant: 'danger',
    });
    if (ok) publicSiteResetMutation.mutate(atStart);
  };
  const discardPublicSite = () => setForm(discardDraft);
  useUnsavedChanges(canEdit && publicSiteDirty, discardPublicSite);

  const publicSiteSanitizedHtml = useMemo(() => DOMPurify.sanitize(publicSiteHtml || '', {
    ALLOWED_TAGS: [
      'a', 'article', 'aside', 'blockquote', 'br', 'button', 'caption', 'div', 'em',
      'figure', 'figcaption', 'footer', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'header',
      'hr', 'img', 'li', 'main', 'nav', 'ol', 'p', 'section', 'span', 'strong', 'sup',
      'sub', 'table', 'tbody', 'td', 'tfoot', 'th', 'thead', 'tr', 'ul'
    ],
    ALLOWED_ATTR: ['class', 'id', 'role', 'aria-label', 'aria-hidden', 'href', 'target', 'rel', 'src', 'alt', 'title', 'loading', 'decoding', 'width', 'height'],
    ALLOW_UNKNOWN_PROTOCOLS: false,
    ADD_ATTR: ['data-*'],
  }), [publicSiteHtml]);

  const publicSiteSanitizedCss = useMemo(() => sanitizeCss(publicSiteCss || ''), [publicSiteCss]);

  const publicSitePreview = useMemo(() => {
    const branding = publicSiteBranding || publicSiteDefaults?.branding;
    const substitutedHtml = applyBrandTokens(publicSiteSanitizedHtml, branding);
    const inlineStyles = [
      branding ? `:root {\n  --brand-primary: ${branding.colors.primary};\n  --brand-accent: ${branding.colors.accent};\n  --brand-background: ${branding.colors.background};\n  --brand-text: ${branding.colors.text};\n  --brand-surface: ${branding.colors.surface || '#ffffff'};\n  --brand-elevated: ${branding.colors.elevated || '#f5f5f5'};\n  --brand-border: ${branding.colors.border || '#e5e5e5'};\n  --brand-muted-text: ${branding.colors.mutedText || '#737373'};\n}` : '',
      publicSiteBaseCss,
      publicSiteSanitizedCss ? `/* Custom styles */\n${publicSiteSanitizedCss}` : ''
    ].filter(Boolean).join('\n\n');

    const logo = branding?.logoUrl ? `<img src="${branding.logoUrl}" alt="${branding.companyName || 'Brand logo'}" class="brand-logo" loading="lazy" decoding="async" />` : '';
    const tagline = branding?.companyTagline ? `<p class="brand-tagline">${branding.companyTagline}</p>` : '';
    const support = branding?.supportEmail ? `<a href="mailto:${branding.supportEmail}">${branding.supportEmail}</a>` : '';
    const footerNote = branding?.footerText ? `<p>${branding.footerText}</p>` : '';

    const displayName = branding?.companyName || 'Celebration Stories';

    return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <style>${inlineStyles}</style>
</head>
<body>
  <div class="site-shell">
    <header class="site-header">
      <div class="header-inner">
        <div class="brand">
          ${logo}
          <div class="brand-copy">
            <p class="brand-label">${displayName}</p>
            ${tagline}
          </div>
        </div>
        <nav class="site-nav">
          <a href="#collections">Collections</a>
          <a href="#features">Features</a>
          <a href="#stories">Stories</a>
          <a href="#contact">Contact</a>
        </nav>
      </div>
    </header>
    <main class="site-main">
      ${substitutedHtml}
    </main>
    <footer class="site-footer" id="contact">
      <div class="footer-inner">
        <div>
          <h2>${displayName}</h2>
          ${footerNote}
        </div>
        <div class="footer-contact">
          <span>${support}</span>
        </div>
      </div>
    </footer>
  </div>
</body>
</html>`;
  }, [publicSiteBranding, publicSiteDefaults, publicSiteSanitizedHtml, publicSiteBaseCss, publicSiteSanitizedCss]);

  const publicSiteLoading = isLoadingAdminSettings || isLoadingPublicDefaults;

  return (
    <div className="mb-8">
      <Card className="space-y-6">
        <div className="flex items-start justify-between gap-4">
          <div>
            <div className="flex items-center gap-2 text-accent mb-1">
              <Globe className="w-5 h-5" />
              <span className="text-sm font-semibold uppercase tracking-wide">{t('settings.publicSite.badge')}</span>
            </div>
            <h2 className="text-2xl font-semibold text-heading">{t('settings.publicSite.title')}</h2>
            <p className="text-soft mt-1 max-w-2xl">{t('settings.publicSite.subtitle')}</p>
          </div>
          <label className={`flex items-center gap-2 select-none ${canEdit ? 'cursor-pointer' : 'cursor-not-allowed opacity-60'}`}>
            <input
              type="checkbox"
              className="sr-only"
              checked={publicSiteEnabled}
              disabled={!canEdit}
              onChange={() => setPublicSiteEnabled(!publicSiteEnabled)}
            />
            <span
              aria-hidden="true"
              className={`relative inline-flex h-6 w-11 items-center rounded-full transition-colors ${
                publicSiteEnabled ? 'bg-accent-dark' : 'bg-fill-strong'
              }`}
            >
              <span
                className={`inline-block h-5 w-5 transform rounded-full bg-white shadow transition ${
                  publicSiteEnabled ? 'translate-x-5' : 'translate-x-1'
                }`}
              />
            </span>
            <span className="text-sm font-medium text-body">
              {publicSiteEnabled ? t('settings.publicSite.enabled') : t('settings.publicSite.disabled')}
            </span>
          </label>
        </div>

        {settingsFailed && !adminSettings ? (
          // Never an empty form: edits to it could not be saved over a page
          // that could not be read (UX.md § 4).
          <ErrorState
            size="inline"
            title={t('settings.publicSite.loadError')}
            onRetry={() => { void refetchSettings(); }}
            retrying={settingsFetching}
          />
        ) : publicSiteLoading ? (
          <div className="flex items-center justify-center min-h-[240px]">
            <Loading size="lg" text={t('settings.publicSite.loading')} />
          </div>
        ) : (
          <div className="grid grid-cols-1 xl:grid-cols-2 gap-6">
            <div className="space-y-4">
              <div>
                <label className="flex items-center gap-2 text-sm font-medium text-body mb-2">
                  <Sparkles className="w-4 h-4 text-accent" />
                  {t('settings.publicSite.htmlLabel')}
                </label>
                <textarea
                  className="w-full h-64 font-mono text-sm rounded-lg border border-line-strong bg-panel text-heading focus:outline-none focus:ring-2 focus:ring-accent focus:border-accent-dark disabled:bg-inset disabled:text-muted"
                  value={publicSiteHtml}
                  onChange={(event) => setPublicSiteHtml(event.target.value)}
                  disabled={!canEdit || !publicSiteEnabled}
                  placeholder={t('settings.publicSite.htmlPlaceholder') || ''}
                />
                <p className="text-xs text-muted mt-1">
                  {t('settings.publicSite.htmlHelp')}
                </p>
              </div>

              <div>
                <label className="flex items-center gap-2 text-sm font-medium text-body mb-2">
                  <ShieldCheck className="w-4 h-4 text-accent" />
                  {t('settings.publicSite.cssLabel')}
                </label>
                <textarea
                  className="w-full h-48 font-mono text-sm rounded-lg border border-line-strong bg-panel text-heading focus:outline-none focus:ring-2 focus:ring-accent focus:border-accent-dark disabled:bg-inset disabled:text-muted"
                  value={publicSiteCss}
                  onChange={(event) => setPublicSiteCss(event.target.value)}
                  disabled={!canEdit || !publicSiteEnabled}
                  placeholder={t('settings.publicSite.cssPlaceholder') || ''}
                />
                <p className="text-xs text-muted mt-1">
                  {t('settings.publicSite.cssHelp')}
                </p>
              </div>

              {canEdit ? (
                <div className="flex flex-wrap gap-3">
                  <Button
                    variant="secondary"
                    onClick={() => { void confirmReset(); }}
                    disabled={publicSiteResetMutation.isPending}
                    isLoading={publicSiteResetMutation.isPending}
                  >
                    {publicSiteResetMutation.isPending ? t('settings.publicSite.resetting') : t('settings.publicSite.resetCta')}
                  </Button>
                  <div className="ml-auto flex gap-2">
                    <Button
                      variant="secondary"
                      onClick={discardPublicSite}
                      disabled={!publicSiteDirty || publicSiteSaveMutation.isPending}
                    >
                      {t('common.discard', 'Discard')}
                    </Button>
                    <Button
                      variant="primary"
                      onClick={() => publicSiteSaveMutation.mutate(form.draft)}
                      disabled={!publicSiteDirty}
                      isLoading={publicSiteSaveMutation.isPending}
                    >
                      {t('settings.publicSite.save')}
                    </Button>
                  </div>
                </div>
              ) : (
                <p className="text-sm text-muted">{t('settings.publicSite.readOnly')}</p>
              )}

              <div className="rounded-lg bg-subtle border border-line p-3 text-xs text-soft leading-relaxed">
                <p className="font-semibold mb-1">{t('settings.publicSite.sanitizationNotice')}</p>
                <p>{t('settings.publicSite.htmlHelp')}</p>
              </div>
            </div>

            <div className="flex flex-col gap-4">
              <div className="flex items-center justify-between">
                <h3 className="text-sm font-semibold text-body uppercase tracking-wide">
                  {t('settings.publicSite.previewTitle')}
                </h3>
                <span className="text-xs text-muted">{t('settings.publicSite.previewSandboxed')}</span>
              </div>
              {publicSiteEnabled ? (
                <div className="rounded-xl border border-line overflow-hidden shadow-sm bg-panel">
                  <iframe
                    title="public-site-preview"
                    sandbox=""
                    referrerPolicy="no-referrer"
                    className="w-full h-[480px] bg-white"
                    srcDoc={publicSitePreview}
                  />
                </div>
              ) : (
                <div className="rounded-xl border border-dashed border-line-strong bg-subtle p-8 text-center text-sm text-muted">
                  {t('settings.publicSite.previewDisabled')}
                </div>
              )}
            </div>
          </div>
        )}
      </Card>
    </div>
  );
};

function sanitizeCss(css: string): string {
  if (!css) {
    return '';
  }

  let sanitized = css;
  const disallowedPatterns = [
    /@import[^;]+;?/gi,
    /@charset[^;]+;?/gi,
    /expression\s*\([^)]*\)/gi,
    /url\s*\(\s*(['"])\s*javascript:[^)]*\)/gi,
    /url\s*\(\s*(['"])\s*data:text\/javascript[^)]*\)/gi
  ];

  disallowedPatterns.forEach((pattern) => {
    sanitized = sanitized.replace(pattern, '');
  });

  sanitized = sanitized.replace(/[\u0000-\u001F\u007F]/g, '');

  const MAX_LENGTH = 100 * 1024;
  if (sanitized.length > MAX_LENGTH) {
    sanitized = sanitized.slice(0, MAX_LENGTH);
  }

  return sanitized.trim();
}
