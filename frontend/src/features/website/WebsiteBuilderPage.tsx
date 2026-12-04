/**
 * Website builder (issue 2618): pages built from blocks, previewed with the
 * server's own markup, edited as a draft and published in one step.
 */
import React, { useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useSearchParams } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { toast } from 'react-toastify';
import {
  ExternalLink, FileText, Globe, Layers, Monitor, Palette, PanelLeftClose, PanelLeftOpen, Redo2, Smartphone, Undo2,
} from 'lucide-react';
import { Badge, Button, Notice, Tabs } from '../../components/common';
import { ErrorState } from '../../components/common/EmptyState';
import { Loading } from '../../components/common/Loading';
import { useConfirm } from '../../components/common/ConfirmDialog';
import { SectionPageHeader } from '../../components/admin/SectionPageHeader';
import { SettingsSaveBar } from '../../components/admin/SettingsSaveBar';
import { useFillViewport } from '../../components/admin/fillViewport';
import { usePermission } from '../../hooks/usePermission';
import { mediaKey, SYSTEM_PAGE_SLUGS, websiteService, type SystemPageSlug } from '../../services/website.service';
import { cmsService, type CMSPage } from '../../services/cms.service';
import { useCmsPageTitle } from '../../components/admin/cms/cmsPageTitle';
import { apiErrorCode, apiErrorDetails, apiErrorText } from '../../utils/apiErrorText';
import { useLocalizedDate } from '../../hooks/useLocalizedDate';
import { collectImageRefs } from './blocks';
import { AddBlockModal } from './AddBlockModal';
import { BlocksPanel } from './BlocksPanel';
import { EditorNotices } from './EditorNotices';
import { useContactSettingsDraft } from './contactSettingsDraft';
import { MediaUrlsContext } from './fields';
import { PagesPanel, slugProblem } from './PagesPanel';
import { PreviewFrame, mediaOriginDiffers, publicSiteUrl, type PreviewDevice } from './PreviewFrame';
import { SitePanel } from './SitePanel';
import { EDITOR_QUERY_KEY, useWebsiteEditor } from './useWebsiteEditor';
import type { ValidationProblem, WebsiteDocument, WebsitePage } from './types';

type Panel = 'blocks' | 'pages' | 'site';

// Numbers the documents sent for preview, across mounts, so a query key never
// names an older document's preview.
let previewRun = 0;

// The editor's image URLs (in the preview and the thumbnails) work for one
// to two hours (backend media.js editorBase): both are fetched again well
// before, on a timer and when the tab comes back after that long.
const EDITOR_URL_REFRESH_MS = 45 * 60 * 1000;

/** A legal or the not-found page in the preview; `version` (its last save) renders it again once saved. */
interface SystemPreview { slug: SystemPageSlug; version: string }
type PreviewResult = { html: string | null; externalUrl?: string; systemPage: SystemPageSlug | null };

/**
 * The server-rendered preview of `doc`'s page `pageId`, or of a CMS page in
 * its design, as a query (`website-preview`), so a change that is not in the
 * document (a gallery taken off the website) can invalidate it.
 */
function usePreview(doc: WebsiteDocument | null, pageId: string, system: SystemPreview | null) {
  const systemPage = system?.slug ?? null;
  const version = system?.version ?? '';
  const [sent, setSent] = useState<{ run: number; doc: WebsiteDocument; pageId: string; systemPage: SystemPageSlug | null; version: string } | null>(null);
  useEffect(() => {
    if (!doc || !(pageId || systemPage)) return undefined;
    // Typing re-renders on a pause, not on every key.
    const timer = window.setTimeout(() => { previewRun += 1; setSent({ run: previewRun, doc, pageId, systemPage, version }); }, 350);
    return () => window.clearTimeout(timer);
  }, [doc, pageId, systemPage, version]);
  const preview = useQuery({
    queryKey: ['website-preview', sent?.run],
    queryFn: async (): Promise<PreviewResult> => (sent!.systemPage
      ? { ...(await websiteService.previewSystemPage(sent!.doc, sent!.systemPage)), systemPage: sent!.systemPage }
      : { html: await websiteService.preview(sent!.doc, sent!.pageId, { videoAsPoster: mediaOriginDiffers() }), systemPage: null }),
    enabled: !!sent,
    staleTime: EDITOR_URL_REFRESH_MS,
    refetchInterval: EDITOR_URL_REFRESH_MS,
    refetchOnWindowFocus: true,
    gcTime: 0,
    retry: false,
  });
  // The last good preview stays while the next renders, or if it fails.
  const lastGood = useRef<PreviewResult | null>(null);
  if (preview.data !== undefined) lastGood.current = preview.data;
  const waiting = !!doc && !!(pageId || systemPage)
    && (sent?.doc !== doc || sent?.pageId !== pageId || sent?.systemPage !== systemPage || sent?.version !== version);
  return {
    html: lastGood.current?.html ?? null,
    // The shown legal page leads to another address: said instead of a page.
    externalUrl: systemPage && lastGood.current?.systemPage === systemPage ? lastGood.current.externalUrl || null : null,
    loading: waiting || preview.isFetching,
    // The shown preview is an older one: the latest render failed.
    stale: preview.isError && !preview.isFetching,
    retry: () => { void preview.refetch(); },
  };
}

export const WebsiteBuilderPage: React.FC = () => {
  const { t } = useTranslation();
  useFillViewport();
  const confirm = useConfirm();
  const canEdit = usePermission('cms.edit');
  // Showing the website at the site root is a site-wide switch (server: settings.edit too).
  const canSwitchSite = usePermission('settings.edit') && canEdit;
  const { formatDateTime } = useLocalizedDate();
  const editor = useWebsiteEditor();
  const queryClient = useQueryClient();
  // Shown at the site root or not: an action like Publish, taken at once.
  const visibility = useMutation({
    mutationFn: (enabled: boolean) => websiteService.setVisibility(enabled),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: EDITOR_QUERY_KEY }),
    onError: (err) => toast.error(apiErrorText(err)),
  });
  const { draft, server } = editor;
  // The contact form settings' draft: here, not in the Design panel, so a
  // panel switch never drops it; saved through the same bar.
  const contactSettings = useContactSettingsDraft();
  // ?panel=pages opens on the Pages panel (Settings › CMS links its legal pages there).
  const [searchParams] = useSearchParams();
  const [panel, setPanel] = useState<Panel>(searchParams.get('panel') === 'pages' ? 'pages' : 'blocks');
  // The editing panel can be put away: on a laptop the preview beside it is
  // too narrow to read, and without it the preview has the whole width.
  const [panelOpen, setPanelOpen] = useState(true);
  const [pageId, setPageId] = useState('');
  const [blockId, setBlockId] = useState<string | null>(null);
  // A legal or the not-found page shown in the preview in place of `page`.
  const [systemPage, setSystemPage] = useState<SystemPageSlug | null>(null);
  const [device, setDevice] = useState<PreviewDevice>('desktop');
  const [adding, setAdding] = useState(false);
  const [problems, setProblems] = useState<ValidationProblem[]>([]);

  const page: WebsitePage | undefined = draft?.pages.find((p) => p.id === pageId) || draft?.pages.find((p) => p.isHome) || draft?.pages[0];
  useEffect(() => { if (page && page.id !== pageId) setPageId(page.id); }, [page, pageId]);
  const block = page?.blocks.find((b) => b.id === blockId) || null;
  // Choosing a block brings its page back into the preview.
  const selectBlock = (id: string | null) => { setBlockId(id); if (id) setSystemPage(null); };

  // The legal and not-found pages, as the CMS holds them (the Pages panel's
  // editor saves them there): the preview shows each in the draft's design.
  const pageTitle = useCmsPageTitle();
  const { data: cmsPages } = useQuery({ queryKey: ['cms-pages'], queryFn: cmsService.getPages });
  const systemPages = SYSTEM_PAGE_SLUGS
    .map((slug) => (cmsPages || []).find((p) => p.slug === slug))
    .filter((p): p is CMSPage => !!p);
  const shownSystem = systemPages.find((p) => p.slug === systemPage);
  const preview = usePreview(draft, page?.id || '', shownSystem ? { slug: shownSystem.slug as SystemPageSlug, version: shownSystem.updated_at } : null);

  const refs = useMemo(() => (draft ? collectImageRefs(draft) : []), [draft]);
  const refsKey = useMemo(() => [...new Set(refs.map(mediaKey))].sort().join(','), [refs]);
  const media = useQuery({
    queryKey: ['website-media', refsKey],
    queryFn: () => websiteService.resolveMedia(refs),
    enabled: refs.length > 0,
    staleTime: EDITOR_URL_REFRESH_MS,
    refetchInterval: EDITOR_URL_REFRESH_MS,
    refetchOnWindowFocus: true,
    placeholderData: (previous) => previous,
  });

  // Ctrl/Cmd+Z outside text editing steps through the draft's history. A
  // field, a select or the rich text editor (contenteditable) has its own
  // undo, and a key a handler already used is left alone.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented || !(e.metaKey || e.ctrlKey) || e.key.toLowerCase() !== 'z') return;
      const target = e.target instanceof Element ? e.target : null;
      if (target && target.closest('input, textarea, select, [contenteditable]:not([contenteditable="false"])')) return;
      e.preventDefault();
      if (e.shiftKey) editor.redo(); else editor.undo();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [editor]);

  if (editor.query.isLoading || (!draft && !editor.query.isError)) return <Loading />;
  // The full error only before anything loaded: once the editor holds a
  // draft, a failed refresh must not unmount it (and the save bar's guard).
  if (!draft || !server || !page) {
    return <ErrorState onRetry={() => editor.query.refetch()} message={apiErrorText(editor.query.error)} />;
  }

  // Every page's address, the home page's too: the server checks them all.
  const localProblem = draft.pages.some((p) => slugProblem(draft, p));
  // One write at a time: a save and a publish both act on the draft's revision.
  const busy = editor.save.isPending || editor.publish.isPending;

  const onSaveError = (err: unknown) => {
    const code = apiErrorCode(err);
    const refused = apiErrorDetails(err);
    if (code === 'WEBSITE_GALLERY_NOT_ON_WEBSITE') {
      const names = (Array.isArray(refused) ? refused as Array<{ name?: string }> : [])
        .map((d) => d.name).filter(Boolean).join(', ');
      toast.error(t('website.galleryOff', '{{names}} is not on the website. Remove the pick, or switch the gallery on in its settings or in the image picker.', { names }));
      return;
    }
    if (code === 'WEBSITE_ASSET_MISSING') {
      toast.error(t('website.assetMissing', 'An upload this website uses was deleted. Remove it from the page or pick another image, then save again.'));
      return;
    }
    const details = refused as ValidationProblem[] | undefined;
    if (code === 'WEBSITE_ONE_CONTACT_FORM' && Array.isArray(details) && details[0]?.pageId) {
      // Straight to the second form, where the notice says what to do.
      setSystemPage(null);
      setPageId(details[0].pageId);
      setPanel('blocks');
      setBlockId(details[0].blockId || null);
      toast.error(apiErrorText(err));
      return;
    }
    if (Array.isArray(details)) {
      setProblems(details);
      setPanel('pages');
      const firstPage = details.find((d) => d.pageId)?.pageId;
      if (firstPage) { setSystemPage(null); setPageId(firstPage); }
    }
    toast.error(apiErrorText(err));
  };

  // The bar saves what is unsaved: the website's draft, the contact form
  // settings (in effect at once), or both, each on its own request.
  const save = () => {
    if (busy) return;
    if (contactSettings.dirty) {
      contactSettings.save()
        .then(() => toast.success(t('website.contact.saved', 'Contact form settings saved')))
        .catch((err) => toast.error(apiErrorText(err)));
    }
    if (!editor.isDirty) return;
    editor.save.mutate(undefined, {
      onSuccess: () => { setProblems([]); toast.success(t('website.saved', 'Draft saved')); },
      onError: onSaveError,
    });
  };
  const saveLabel = !contactSettings.dirty
    ? t('website.saveDraft', 'Save draft')
    : (editor.isDirty ? t('website.saveAll', 'Save draft and contact settings') : t('website.contact.save', 'Save contact form settings'));

  const publish = async () => {
    if (busy) return;
    const ok = await confirm({
      title: t('website.publishTitle', 'Publish the website?'),
      message: server.publicSiteEnabled
        ? t('website.publishMessage', 'Visitors see this version right away. The draft is saved first.')
        : t('website.publishMessageOff', 'The website is not shown at the site root yet, so visitors will not see it until you show it there. The draft is saved first.'),
      confirmLabel: t('website.publish', 'Publish'),
    });
    if (!ok) return;
    editor.publish.mutate(undefined, {
      onSuccess: () => { setProblems([]); toast.success(t('website.published', 'Website published')); },
      onError: onSaveError,
    });
  };

  // What visitors see at the site root: the published website, or, until
  // the first publish, the landing page that was imported.
  const takeOffline = async () => {
    const ok = await confirm(server.published ? {
      title: t('website.takeOfflineTitle', 'Take the website offline?'),
      message: t('website.takeOfflineMessage', 'Visitors no longer see it at the site root; `/` leads to the gallery code page instead. The website and its draft stay as they are.'),
      confirmLabel: t('website.takeOfflineConfirm', 'Take the website offline'),
      variant: 'danger',
    } : {
      title: t('website.landingOfflineTitle', 'Take the landing page offline?'),
      message: t('website.landingOfflineMessage', 'Visitors no longer see it at the site root; `/` leads to the gallery code page instead. The draft here stays as it is.'),
      confirmLabel: t('website.landingOffline', 'Take the landing page offline'),
      variant: 'danger',
    });
    if (ok) visibility.mutate(false);
  };
  // One message in the save bar: the contact form settings apply as soon as
  // they are saved, which the draft does not.
  const unsavedHint = !contactSettings.dirty
    ? undefined
    : (editor.isDirty
      ? t('website.unsavedBoth', 'The draft and the contact form settings have unsaved changes. Contact form settings apply as soon as they are saved.')
      : t('website.contact.unsavedBar', 'Contact form settings are not saved yet. They apply as soon as they are saved.'));

  // When the version visitors see went out, as the status badge's tooltip.
  const publishedOn = server.published?.publishedAt
    ? t('website.status.publishedOn', 'Published on {{date}}', { date: formatDateTime(server.published.publishedAt) }) as string
    : undefined;
  const status = !server.published
    ? <Badge tone="neutral">{t('website.status.notPublished', 'Not published yet')}</Badge>
    : server.hasUnpublishedChanges || editor.isDirty
      ? <Badge tone="warning" dot title={publishedOn}>{t('website.status.changes', 'Unpublished changes')}</Badge>
      : <Badge tone="success" dot title={publishedOn}>{t('website.status.live', 'Published')}</Badge>;

  return (
    <MediaUrlsContext.Provider value={media.data || {}}>
      <div className="space-y-4 lg:flex-1 lg:min-h-0 lg:flex lg:flex-col lg:pb-4">
        <SectionPageHeader
          icon={Globe}
          title={t('website.title', 'Website')}
          description={t('website.description', 'Your public website, built from blocks. Edit the draft, then publish.')}
          feature="websiteBuilder"
          actions={(
            <div className="flex flex-wrap items-center gap-2">
              {status}
              {canSwitchSite && server.publicSiteEnabled && server.published && (
                <Button size="sm" variant="ghost" isLoading={visibility.isPending} onClick={() => { void takeOffline(); }}>
                  {t('website.takeOffline', 'Take offline')}
                </Button>
              )}
              {server.published && (
                <a href={publicSiteUrl(server.publicUrl)} target="_blank" rel="noopener noreferrer" className="btn btn-ghost btn-sm inline-flex items-center gap-1.5">
                  <ExternalLink className="w-4 h-4" aria-hidden="true" />{t('website.openSite', 'Open site')}
                </a>
              )}
              {canEdit && (
                <Button variant="primary" onClick={publish} isLoading={editor.publish.isPending}
                  disabled={busy || localProblem || (!editor.isDirty && !server.hasUnpublishedChanges && !!server.published)}>
                  {t('website.publish', 'Publish')}
                </Button>
              )}
            </div>
          )}
        />
        <EditorNotices editor={editor} server={server} canEdit={canEdit} canSwitchSite={canSwitchSite} visibility={visibility}
          takeOffline={takeOffline} setProblems={setProblems} />

        {/* From lg the editor fills the window and the page never scrolls: the
            row takes the height left (minmax(0,1fr), not its content's), the
            panel and the preview scroll inside their frames, and the save bar
            stays at the bottom edge. Below lg the page scrolls as a whole. */}
        <div data-testid="website-editor-grid" className={`grid grid-cols-1 gap-6 lg:flex-1 lg:min-h-0 lg:grid-rows-[minmax(0,1fr)] ${panelOpen ? 'lg:grid-cols-[340px_minmax(0,1fr)] xl:grid-cols-[400px_minmax(0,1fr)]' : ''}`}>
          {/* The frame stays put; only its content scrolls, inside the border.
              Put away, it is hidden, not unmounted: what is open in it stays. */}
          <aside hidden={!panelOpen} className={`min-w-0 lg:min-h-0 flex-col rounded-xl border border-line bg-panel overflow-hidden ${panelOpen ? 'flex' : 'hidden'}`}>
            <div className="px-4 pt-4">
              <Tabs<Panel>
                value={panel}
                onChange={setPanel}
                items={[
                  { id: 'pages', label: t('website.tabs.pages', 'Pages'), icon: <FileText className="w-4 h-4" />, dirty: problems.length > 0 || localProblem },
                  { id: 'blocks', label: t('website.tabs.blocks', 'Blocks'), icon: <Layers className="w-4 h-4" /> },
                  { id: 'site', label: t('website.tabs.site', 'Design'), icon: <Palette className="w-4 h-4" />, dirty: contactSettings.dirty },
                ]}
              />
            </div>
            {/* Positioned, so what is absolute in the panel (screen-reader
                labels, swatch overlays) scrolls with it; placed against the
                page instead, it lengthened the window and the whole admin
                scrolled up, leaving empty space below. */}
            <div className="panel-scroll relative lg:flex-1 lg:min-h-0 lg:overflow-y-auto px-4 pt-4 pb-8 space-y-4">
              {panel === 'blocks' && (
                <BlocksPanel editor={editor} draft={draft} page={page} block={block} canEdit={canEdit} brandColors={server.brandColors}
                  setBlockId={selectBlock} setAdding={setAdding} />
              )}
              {panel === 'pages' && (
                <PagesPanel doc={draft} pageId={page.id} onSelectPage={(id) => { setSystemPage(null); setPageId(id); setBlockId(null); }}
                  update={editor.update} serverProblems={problems} readOnly={!canEdit} />
              )}
              {panel === 'site' && <SitePanel doc={draft} contactSettings={contactSettings} update={editor.update} readOnly={!canEdit} />}
            </div>
          </aside>

          {/* A size container: the toolbar stays one row however narrow the
              column gets (panel open on a laptop), the device toggle then
              shows its icons only. Positioned, so the toolbar's screen-reader
              labels (absolute) stay inside it: placed against the page, one
              below the window made the whole window scroll. */}
          <section className="relative min-w-0 flex flex-col gap-3 lg:min-h-0 [container-type:inline-size]">
            <div data-testid="website-preview-toolbar" className="flex flex-nowrap items-center gap-2">
              <Button size="icon-sm" variant="ghost" aria-expanded={panelOpen} onClick={() => setPanelOpen((open) => !open)}
                aria-label={(panelOpen ? t('website.panel.hide', 'Hide the editing panel') : t('website.panel.show', 'Show the editing panel')) as string}
                title={(panelOpen ? t('website.panel.hide', 'Hide the editing panel') : t('website.panel.show', 'Show the editing panel')) as string}>
                {panelOpen ? <PanelLeftClose className="w-4 h-4" /> : <PanelLeftOpen className="w-4 h-4" />}
              </Button>
              <label className="sr-only" htmlFor="website-page-select">{t('website.previewPage', 'Page in the preview')}</label>
              {/* A CMS page's value is `cms:<slug>`: a page id has no colon. */}
              <select id="website-page-select" className="input w-auto min-w-0 max-w-[16rem]" value={shownSystem ? `cms:${shownSystem.slug}` : page.id}
                onChange={(e) => {
                  const { value } = e.target;
                  if (value.startsWith('cms:')) { setSystemPage(value.slice(4) as SystemPageSlug); return; }
                  setSystemPage(null);
                  setPageId(value);
                  setBlockId(null);
                }}>
                <optgroup label={t('website.previewPages', 'Website pages')}>
                  {draft.pages.map((p) => <option key={p.id} value={p.id}>{p.isHome ? `${p.title} (/)` : `${p.title} (/${p.slug})`}</option>)}
                </optgroup>
                {systemPages.length > 0 && (
                  <optgroup label={t('website.cmsPages.title', 'Legal & system pages')}>
                    {/* The not-found page has no address of its own: it answers every unknown one. */}
                    {systemPages.map((p) => (
                      <option key={p.slug} value={`cms:${p.slug}`}>
                        {p.slug === 'not-found' ? pageTitle(p.slug, p) : `${pageTitle(p.slug, p)} (/${p.slug})`}
                      </option>
                    ))}
                  </optgroup>
                )}
              </select>
              <div className="flex items-center gap-1">
                <Button size="icon-sm" variant="ghost" onClick={editor.undo} disabled={!editor.canUndo || !canEdit} aria-label={t('website.undo', 'Undo') as string}>
                  <Undo2 className="w-4 h-4" />
                </Button>
                <Button size="icon-sm" variant="ghost" onClick={editor.redo} disabled={!editor.canRedo || !canEdit} aria-label={t('website.redo', 'Redo') as string}>
                  <Redo2 className="w-4 h-4" />
                </Button>
              </div>
              <div className="ml-auto shrink-0 inline-flex rounded-lg border border-line p-0.5" role="group" aria-label={t('website.device', 'Preview size') as string}>
                {([['desktop', Monitor, t('website.desktop', 'Computer')], ['phone', Smartphone, t('website.phone', 'Phone')]] as const).map(([id, Icon, label]) => (
                  <button key={id} type="button" aria-pressed={device === id} onClick={() => setDevice(id)} title={label}
                    className={`inline-flex items-center gap-1.5 h-8 px-2 [@container(min-width:32rem)]:px-3 rounded-md text-sm ${device === id ? 'tile-selected' : 'text-body hover:bg-hover'}`}>
                    <Icon className="w-4 h-4" aria-hidden="true" />
                    <span className="sr-only [@container(min-width:32rem)]:not-sr-only">{label}</span>
                  </button>
                ))}
              </div>
            </div>
            {shownSystem && (
              <Notice tone="info" size="sm">
                {t('website.systemPreview.note', '{{name}} is not part of the draft: it is saved on its own, as soon as you save it in its editor (Pages › Legal & system pages). Shown here in the draft’s design, as the website will show it.', { name: pageTitle(shownSystem.slug, shownSystem) })}
              </Notice>
            )}
            {preview.stale && (
              <Notice
                tone="warning"
                size="sm"
                action={<Button size="sm" variant="secondary" onClick={preview.retry}>{t('website.previewRetry', 'Refresh preview')}</Button>}
              >
                {t('website.previewStale', 'Preview out of date: it could not be refreshed.')}
              </Notice>
            )}
            {shownSystem && preview.externalUrl ? (
              <div className="flex-1 min-h-[480px] lg:min-h-0 rounded-xl border border-line bg-inset p-6 text-sm text-body">
                <p>{t('website.systemPreview.external', '{{name}} leads to another address: visitors who open it go to', { name: pageTitle(shownSystem.slug, shownSystem) })}</p>
                <a href={preview.externalUrl} target="_blank" rel="noopener noreferrer" className="mt-1 inline-flex items-center gap-1.5 break-all font-medium text-accent hover:underline">
                  <ExternalLink className="w-4 h-4 shrink-0" aria-hidden="true" />{preview.externalUrl}
                </a>
              </div>
            ) : (
              <PreviewFrame html={preview.html} loading={preview.loading} device={device} selectedBlockId={block?.id || null}
                onSelectBlock={(id) => { setPanel('blocks'); selectBlock(id); setPanelOpen(true); }} />
            )}
          </section>
        </div>

        <AddBlockModal editor={editor} page={page} block={block} adding={adding} setAdding={setAdding} setBlockId={selectBlock} />

        {canEdit && (
          <SettingsSaveBar
            // The website's draft or the contact form settings: either one
            // arms the leave guard and the bar.
            isDirty={editor.isDirty || contactSettings.dirty}
            // Publish saves first: neither a second save nor a discard may
            // run against the revision it is writing.
            isSaving={busy || contactSettings.isSaving}
            onSave={save}
            onDiscard={() => { editor.discard(); contactSettings.discard(); setProblems([]); }}
            canSave={!localProblem}
            saveLabel={saveLabel}
            unsavedHint={unsavedHint}
          />
        )}
      </div>
    </MediaUrlsContext.Provider>
  );
};
