import React, { useEffect, useState } from 'react';
import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { toast } from 'react-toastify';
import { Globe, ShieldCheck, Sparkles } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { Button, Card, ErrorState, Loading, useConfirm } from '../../common';
import { settingsService } from '../../../services/settings.service';
import { useUnsavedChanges } from '../../../contexts/UnsavedChangesContext';
import { PreviewFrame } from '../../../features/website/PreviewFrame';
import {
  INITIAL_LANDING, changedValues, dirtyFields, discardDraft, editDraft, hydrateDraft, resetDraft, savedDraft,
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

  const confirm = useConfirm();
  const {
    data: storedPage, isLoading: isLoadingAdminSettings, isError: settingsFailed, refetch: refetchSettings, isFetching: settingsFetching,
  } = useQuery({
    // The landing page's own read: also for a role that may change it
    // (settings.edit) without settings.view.
    queryKey: ['public-site'],
    queryFn: () => settingsService.getPublicSite(),
  });

  const publicSiteSaveMutation = useMutation({
    // `sent`: the draft when Save was clicked (for reconciling); `changes`:
    // the fields that differ from the stored page, the only ones sent, so a
    // switch or CSS another admin changed meanwhile is not written back.
    mutationFn: async ({ sent, changes }: { sent: LandingValues; changes: Partial<LandingValues> }) => {
      if (sent.enabled && !sent.html.trim()) {
        throw new Error('PUBLIC_SITE_HTML_REQUIRED');
      }
      const request = { ...changes, ...(changes.html !== undefined ? { html: changes.html.trim() } : {}) };
      const answer = await settingsService.updatePublicSite(request);
      // What the server stored (the CSS sanitised, the HTML trimmed), which
      // the form shows as saved; the sent values over the known ones if the
      // answer lacks it.
      return answer?.publicSite ?? { ...(form.server ?? sent), ...request };
    },
    onSuccess: async (stored, { sent }) => {
      // Reconciled from the save itself: a save the server stores unchanged
      // (only whitespace added) brings no new settings object to hydrate from.
      setForm((s) => savedDraft(s, sent, stored));
      toast.success(t('settings.publicSite.saveSuccess'));
      await queryClient.invalidateQueries({ queryKey: ['public-site'] });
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
      await queryClient.invalidateQueries({ queryKey: ['public-site'] });
    },
    onError: () => {
      toast.error(t('settings.publicSite.resetError'));
    },
  });

  // Every load of the settings (first, after a save, or a background refetch
  // such as the maintenance banner's poll): changed fields stay as typed.
  useEffect(() => {
    if (!storedPage) return;
    setForm((s) => hydrateDraft(s, storedPage));
  }, [storedPage]);

  // No autosave: every edit is saved or discarded on purpose. The CMS page
  // editor below has the page's save bar, so this card saves on its own.
  const publicSiteDirty = dirtyFields(form).length > 0;
  // One write at a time: a save and a reset finishing out of order would
  // leave the form showing the one that lost.
  const writing = publicSiteSaveMutation.isPending || publicSiteResetMutation.isPending;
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

  // The preview is the page as the server renders it (POST
  // /admin/settings/public-site/preview: the same builder as `/`, its own
  // header and footer), for the draft a moment after typing stops.
  const [previewDraft, setPreviewDraft] = useState({ html: publicSiteHtml, css: publicSiteCss });
  useEffect(() => {
    const timer = setTimeout(() => setPreviewDraft({ html: publicSiteHtml, css: publicSiteCss }), 400);
    return () => clearTimeout(timer);
  }, [publicSiteHtml, publicSiteCss]);
  const {
    data: publicSitePreview, isFetching: previewFetching, isError: previewFailed, refetch: refetchPreview,
  } = useQuery({
    queryKey: ['public-site-preview', previewDraft.html, previewDraft.css],
    queryFn: () => settingsService.previewPublicSite(previewDraft),
    enabled: !!form.server && publicSiteEnabled,
    placeholderData: keepPreviousData,
    staleTime: 30_000,
  });

  const publicSiteLoading = isLoadingAdminSettings;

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

        {settingsFailed && !storedPage ? (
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
                    disabled={writing}
                    isLoading={publicSiteResetMutation.isPending}
                  >
                    {publicSiteResetMutation.isPending ? t('settings.publicSite.resetting') : t('settings.publicSite.resetCta')}
                  </Button>
                  <div className="ml-auto flex gap-2">
                    <Button
                      variant="secondary"
                      onClick={discardPublicSite}
                      disabled={!publicSiteDirty || writing}
                    >
                      {t('common.discard', 'Discard')}
                    </Button>
                    <Button
                      variant="primary"
                      onClick={() => publicSiteSaveMutation.mutate({ sent: form.draft, changes: changedValues(form) })}
                      disabled={!publicSiteDirty || (writing && !publicSiteSaveMutation.isPending)}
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
                // The website builder's preview frame: the backend's resources
                // from its origin (a <base>), sandboxed with nothing running.
                previewFailed && !previewFetching ? (
                  // A failed render says so (UX.md § 4), never "Updating" forever.
                  <div className="flex h-[480px] items-center justify-center rounded-xl border border-line bg-inset">
                    <ErrorState
                      size="inline"
                      title={t('settings.publicSite.previewError')}
                      onRetry={() => { void refetchPreview(); }}
                    />
                  </div>
                ) : (
                  <div className="flex h-[480px] flex-col">
                    <PreviewFrame
                      html={publicSitePreview ?? null}
                      device="desktop"
                      selectedBlockId={null}
                      onSelectBlock={() => {}}
                      loading={previewFetching}
                    />
                  </div>
                )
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
