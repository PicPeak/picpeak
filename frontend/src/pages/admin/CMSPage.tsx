import React, { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { FileText, Globe } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { Link } from 'react-router-dom';
import { toast } from 'react-toastify';

import { Button, Card, Loading, Notice, useConfirm } from '../../components/common';
import { useFeatureEnabled, useFeatureFlags } from '../../contexts/FeatureFlagsContext';
import { usePermission } from '../../hooks/usePermission';
import { websiteService } from '../../services/website.service';
import { apiErrorText } from '../../utils/apiErrorText';
import { CmsPageEditor } from '../../components/admin/cms/CmsPageEditor';
import { LegacyLandingPageCard } from '../../components/admin/cms/LegacyLandingPageCard';
import { useCanReadLandingPage } from '../../components/admin/cms/landingPagePermissions';
import { useCmsPageTitle } from '../../components/admin/cms/cmsPageTitle';
import { cmsService, type CMSPage as CMSPageRow } from '../../services/cms.service';
import { SectionPageHeader } from '../../components/admin/SectionPageHeader';
import { settingsTabHref } from '../../features/settings/settingsNav';

/**
 * Settings › CMS: the CMS pages (legal pages, error pages). The landing page
 * is edited in the website builder (issue 2618): while the builder is off
 * this tab says so and links to its switch; while it is on, the builder's
 * Pages panel edits the CMS pages too (the same data, the same editor) and
 * this tab links each one there. While the builder is off, a landing page
 * the install had before it still shows at the site root, and this tab is
 * where it can be taken offline (the builder has that switch otherwise).
 *
 * A build that does not offer the builder (stable, backend
 * utils/releaseChannel.js) edits and switches the landing page here, as
 * before the builder (LegacyLandingPageCard), and says nothing about it.
 */
export const CMSPage: React.FC = () => {
  const { t } = useTranslation();
  const websiteBuilderOn = useFeatureEnabled('websiteBuilder');
  // With the builder, the landing page is the website's; without it, it is edited here.
  const { availabilityKnown, isAvailable } = useFeatureFlags();
  const landingInBuilder = isAvailable('websiteBuilder');
  // Until the build is known, neither the landing editor nor the builder's
  // notices: either could be the wrong one.
  // And only for an admin the server lets read it (LANDING_PAGE_READ):
  // anyone else on this tab gets the CMS pages without it, not a 403.
  const canReadLanding = useCanReadLandingPage();
  const legacyLanding = availabilityKnown && !landingInBuilder && canReadLanding;
  const builderLanding = availabilityKnown && landingInBuilder;
  const confirm = useConfirm();
  const [selected, setSelected] = useState<string | null>(null);
  const [hasUnsavedChanges, setHasUnsavedChanges] = useState(false);
  const queryClient = useQueryClient();
  // A site-wide switch: settings.edit on top of cms.edit, as on the server.
  const canEditCms = usePermission('cms.edit');
  const canEditSettings = usePermission('settings.edit');
  const canSwitchSite = canEditCms && canEditSettings;
  const siteVisible = useQuery({
    queryKey: ['website-visibility'],
    queryFn: websiteService.getVisibility,
    enabled: builderLanding && !websiteBuilderOn && canSwitchSite,
  });
  const takeOffline = useMutation({
    mutationFn: () => websiteService.setVisibility(false),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['website-visibility'] });
      toast.success(t('cms.landingOfflineDone', 'The landing page is offline.'));
    },
    onError: (err) => toast.error(apiErrorText(err)),
  });
  const confirmTakeOffline = async () => {
    const ok = await confirm({
      title: t('website.landingOfflineTitle', 'Take the landing page offline?'),
      message: t('cms.landingOfflineMessage', 'Visitors no longer see it at the site root. It stays stored: switch on the website builder to show it again or to build a new site.'),
      confirmLabel: t('website.landingOffline', 'Take the landing page offline'),
      variant: 'danger',
    });
    if (ok) takeOffline.mutate();
  };

  const { data: pages, isLoading } = useQuery({
    queryKey: ['cms-pages'],
    queryFn: cmsService.getPages,
  });
  const listed = pages || [];
  const selectedPage = selected && listed.some((p) => p.slug === selected) ? selected : listed[0]?.slug || null;
  const titleOf = useCmsPageTitle();
  const pageTitle = (page: CMSPageRow) => titleOf(page.slug, page);

  if (isLoading) {
    return (
      <div className="flex items-center justify-center min-h-[400px]">
        <Loading size="lg" text={t('cms.loadingPages')} />
      </div>
    );
  }

  return (
    <div>
      <SectionPageHeader
        icon={FileText}
        title={t('cms.title')}
        description={t('cms.subtitle')}
      />

      {websiteBuilderOn && (
        <Card padding="md">
          <Notice tone="info" size="sm">
            {t('cms.managedInWebsite', 'These pages are managed under Website › Pages while the website is on, and shown in its design.')}
          </Notice>
          <ul className="mt-4 space-y-2">
            {listed.map((page) => (
              <li key={page.slug}>
                <Link to={`/admin/website?panel=pages&cms=${page.slug}`}
                  className="flex items-center gap-3 rounded-lg border border-line px-4 py-3 hover:bg-hover">
                  <FileText className="w-5 h-5 flex-shrink-0 text-soft" aria-hidden="true" />
                  <span className="flex-1 min-w-0">
                    <span className="block font-medium text-heading truncate">{pageTitle(page)}</span>
                    <span className="block text-sm text-muted">/{page.slug}</span>
                  </span>
                  <span className="text-sm font-medium text-accent">{t('cms.editInWebsite', 'Edit in Website')}</span>
                </Link>
              </li>
            ))}
          </ul>
        </Card>
      )}

      {legacyLanding && <LegacyLandingPageCard canEdit={canEditSettings} />}

      {builderLanding && !websiteBuilderOn && (
        <Notice tone="info" size="sm" className="mb-4"
          action={<Link to={settingsTabHref('features')} className="text-sm font-medium text-accent hover:underline">{t('cms.openFeatures', 'Open Features')}</Link>}>
          {t('cms.landingMoved', 'The landing page is edited under Website now. To build or change it, switch on “Website builder” in Settings › Features; a landing page you already have stays as it is until then.')}
        </Notice>
      )}

      {builderLanding && !websiteBuilderOn && canSwitchSite && siteVisible.isError && (
        <Notice tone="danger" size="sm" className="mb-4"
          action={(
            <Button size="sm" variant="ghost" isLoading={siteVisible.isFetching} onClick={() => { void siteVisible.refetch(); }}>
              {t('common.retry', 'Retry')}
            </Button>
          )}>
          {t('cms.landingLiveUnknown', 'Could not check whether your landing page is still shown at the site root.')}
        </Notice>
      )}

      {builderLanding && !websiteBuilderOn && canSwitchSite && siteVisible.data?.enabled && (
        <Notice tone="warning" size="sm" className="mb-4"
          action={(
            <Button size="sm" variant="ghost" isLoading={takeOffline.isPending} onClick={() => { void confirmTakeOffline(); }}>
              {t('website.landingOffline', 'Take the landing page offline')}
            </Button>
          )}>
          {t('cms.landingLive', 'Your landing page is still shown at the site root. You can take it offline here.')}
        </Notice>
      )}

      {!websiteBuilderOn && selectedPage && (
        <div className="grid grid-cols-1 lg:grid-cols-4 gap-6">
          {/* Page Selection */}
          <div className="lg:col-span-1">
            <Card padding="md">
              <h2 className="text-lg font-semibold text-heading mb-4">{t('cms.pages')}</h2>
              <div className="space-y-2">
                {listed.map((page) => (
                  <button
                    key={page.slug}
                    onClick={async () => {
                      if (page.slug === selectedPage) return;
                      // Switching pages drops the edits to this one: ask first.
                      if (hasUnsavedChanges && !(await confirm({
                        message: t('cms.discardOnSwitch', 'Discard your unsaved changes to this page?'),
                        variant: 'danger',
                        confirmLabel: t('cms.discardAndSwitch', 'Discard and switch'),
                      }))) return;
                      setSelected(page.slug);
                    }}
                    className={`w-full text-left px-4 py-3 rounded-lg transition-colors flex items-center gap-3 border ${
                      selectedPage === page.slug
                        ? 'tile-selected'
                        : 'bg-panel border-line hover:bg-hover text-heading'
                    }`}
                  >
                    <FileText className="w-5 h-5 flex-shrink-0" />
                    <div className="flex-1 min-w-0">
                      {/* Fall back to the page's own English title for slugs
                          that don't have a fixed translation key (e.g. the new
                          not-found / gallery-not-found error pages). */}
                      <p className="font-medium truncate">
                        {pageTitle(page)}
                      </p>
                      <p className="text-sm text-muted">/{page.slug}</p>
                    </div>
                    {selectedPage === page.slug && hasUnsavedChanges && (
                      <div className="w-2 h-2 bg-warning rounded-full flex-shrink-0" />
                    )}
                  </button>
                ))}
              </div>
            </Card>

            <Card padding="md" className="mt-4">
              <h3 className="text-sm font-semibold text-heading mb-3">{t('cms.previewLinks')}</h3>
              <div className="space-y-2 text-sm">
                <a
                  href={`${window.location.origin}/${selectedPage}?lang=en`}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="flex items-center gap-2 text-accent hover:opacity-80"
                >
                  <Globe className="w-4 h-4" />
                  {t('cms.englishVersion')}
                </a>
                <a
                  href={`${window.location.origin}/${selectedPage}?lang=de`}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="flex items-center gap-2 text-accent hover:opacity-80"
                >
                  <Globe className="w-4 h-4" />
                  {t('cms.germanVersion')}
                </a>
              </div>
            </Card>
          </div>

          {/* Editor */}
          <div className="lg:col-span-3">
            <Card padding="md">
              <CmsPageEditor key={selectedPage} slug={selectedPage} onDirtyChange={setHasUnsavedChanges} />
            </Card>
          </div>
        </div>
      )}
    </div>
  );
};
