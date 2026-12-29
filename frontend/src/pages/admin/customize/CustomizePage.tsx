/**
 * Customize: each admin arranges their own side menu and dashboard; whoever
 * may edit settings also arranges the layout everyone starts from.
 */
import React, { useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { LayoutDashboard, PanelLeft, RotateCcw, SlidersHorizontal } from 'lucide-react';
import { Button, ErrorState, Loading, Notice, Tabs } from '../../../components/common';
import { useConfirm } from '../../../components/common/ConfirmDialog';
import { SectionPageHeader } from '../../../components/admin/SectionPageHeader';
import { SettingsSaveBar } from '../../../components/admin/SettingsSaveBar';
import { useLeaveGuard } from '../../../contexts/UnsavedChangesContext';
import { usePermissions } from '../../../contexts/PermissionsContext';
import { useMutationWithToast } from '../../../hooks';
import { adminLayoutService, type AdminLayoutData, type LayoutScope } from '../../../services/adminLayout.service';
import { applyEdits, changedLayout, resolveLayout, type LayoutLists } from '../../../components/admin/adminLayout/layout';
import { useAvailableDashboardItems } from '../../../components/admin/adminLayout/dashboardItems';
import { useReachableMenu } from '../../../components/admin/adminLayout/useAdminMenu';
import { useAccessPending } from '../../../components/admin/adminLayout/useSectionLanding';
import { useStoredLayouts } from '../../../components/admin/adminLayout/useStoredLayouts';
import { DashboardEditor } from './DashboardEditor';
import { MenuEditor } from './MenuEditor';

export const CustomizePage: React.FC = () => {
  const { t } = useTranslation();
  const confirm = useConfirm();
  const { confirmLeave } = useLeaveGuard();
  const { hasPermission } = usePermissions();
  const [params, setParams] = useSearchParams();
  const menu = useReachableMenu();
  const dashboardItems = useAvailableDashboardItems();
  const accessPending = useAccessPending();
  const { layouts, isPending, isError, refetch, isFetching, store } = useStoredLayouts();
  // Only the lists the admin changed: the others keep following the server.
  const [draft, setDraft] = useState<AdminLayoutData | null>(null);

  const mayEditDefault = hasPermission('settings.edit');
  const scope: LayoutScope = mayEditDefault && params.get('scope') === 'default' ? 'default' : 'own';
  const tab = params.get('tab') === 'dashboard' ? 'dashboard' : 'menu';
  const setParam = (key: string, value: string | null) => setParams((prev) => {
    const next = new URLSearchParams(prev);
    if (value === null) next.delete(key); else next.set(key, value);
    return next;
  }, { replace: true });

  const saved = resolveLayout({
    main: menu.entries.map((entry) => entry.id),
    sections: Object.fromEntries(Object.entries(menu.pages).map(([key, pages]) => [key, pages.map((page) => page.key)])),
    dashboard: dashboardItems.map((item) => item.id),
  }, layouts, scope);
  const lists = applyEdits(saved, draft);
  const edit = (after: LayoutLists) => setDraft(changedLayout(saved, after));
  const dashboardDirty = !!draft?.dashboard;
  const menuDirty = !!(draft?.main || draft?.sections);

  const save = useMutationWithToast({
    mutationFn: (edits: AdminLayoutData) => adminLayoutService.save(scope, edits),
    successMessage: t('adminLayout.saved', 'Layout saved') as string,
    errorMessage: t('adminLayout.saveFailed', 'Could not save the layout') as string,
    // What was changed while the save was on its way is still unsaved.
    onSuccess: (result, sent) => { store(result); setDraft((now) => (now === sent ? null : now)); },
  });
  const reset = useMutationWithToast({
    mutationFn: () => adminLayoutService.reset(scope),
    successMessage: t('adminLayout.resetDone', 'Layout reset') as string,
    errorMessage: t('adminLayout.saveFailed', 'Could not save the layout') as string,
    onSuccess: (result) => { store(result); setDraft(null); },
  });
  const busy = save.isPending || reset.isPending;

  const askReset = async () => {
    const ok = await confirm({
      title: t('adminLayout.reset', 'Reset to default') as string,
      message: (scope === 'default'
        ? t('adminLayout.resetDefaultConfirm', 'The default menu and dashboard go back to how PicPeak ships them. Admins with a layout of their own keep it.')
        : t('adminLayout.resetOwnConfirm', 'Your menu and dashboard go back to the default. Your own arrangement is deleted.')) as string,
      confirmLabel: t('adminLayout.reset', 'Reset to default') as string,
      variant: 'warning',
    });
    if (ok) reset.mutate();
  };

  const switchScope = async (to: LayoutScope) => {
    if (to === scope || !(await confirmLeave())) return;
    setDraft(null);
    setParam('scope', to === 'default' ? 'default' : null);
  };

  const unsaved = t('settings.saveBar.unsaved', 'You have unsaved changes') as string;
  const scopes: { id: LayoutScope; label: string; hint: string }[] = [
    { id: 'own', label: t('adminLayout.scopeOwn', 'My layout'), hint: t('adminLayout.scopeOwnHint', 'Only you see it.') },
    { id: 'default', label: t('adminLayout.scopeDefault', 'Default for everyone'), hint: t('adminLayout.scopeDefaultHint', 'For every admin without a layout of their own.') },
  ];

  let body: React.ReactNode;
  if (isPending || accessPending) {
    body = <Loading />;
  } else if (isError) {
    // Without the stored layout, saving would replace it unseen.
    body = <ErrorState onRetry={refetch} retrying={isFetching} />;
  } else {
    body = (
      <>
        {mayEditDefault && (
          <div className="mb-6 grid gap-3 sm:grid-cols-2" role="radiogroup" aria-label={t('adminLayout.scope', 'Which layout') as string}>
            {scopes.map((option) => {
              const on = option.id === scope;
              return (
                <label
                  key={option.id}
                  className={`flex items-start gap-3 rounded-xl border p-3 cursor-pointer ${on ? 'border-accent tile-selected' : 'border-line bg-panel hover:bg-hover-soft'}`}
                >
                  <input type="radio" name="layout-scope" className="mt-1" checked={on} disabled={busy} onChange={() => void switchScope(option.id)} />
                  <span>
                    <span className={`block text-sm font-medium ${on ? 'text-on-accent-soft' : 'text-heading'}`}>{option.label}</span>
                    <span className={`block text-sm ${on ? 'text-on-accent-soft' : 'text-muted'}`}>{option.hint}</span>
                  </span>
                </label>
              );
            })}
          </div>
        )}
        {scope === 'default' && (tab === 'dashboard' ? layouts.own?.dashboard : layouts.own?.main || layouts.own?.sections) && (
          <Notice size="sm" className="mb-6">
            {t('adminLayout.ownWins', 'You have a layout of your own, so changes here do not show in your menu or dashboard.')}
          </Notice>
        )}
        <Tabs
          className="mb-6"
          aria-label={t('adminLayout.title', 'Customize menu and dashboard') as string}
          value={tab}
          onChange={(id) => setParam('tab', id)}
          items={[
            { id: 'menu', label: t('adminLayout.menuTab', 'Menu'), icon: <PanelLeft />, dirty: menuDirty, dirtyLabel: unsaved },
            { id: 'dashboard', label: t('navigation.dashboard', 'Dashboard'), icon: <LayoutDashboard />, dirty: dashboardDirty, dirtyLabel: unsaved },
          ]}
        />
        {tab === 'menu'
          ? <MenuEditor menu={menu} lists={lists} onChange={edit} />
          : <DashboardEditor entries={lists.dashboard} onChange={(dashboard) => edit({ ...lists, dashboard })} />}
        <SettingsSaveBar isDirty={!!draft} isSaving={busy} onSave={() => { if (draft) save.mutate(draft); }} onDiscard={() => setDraft(null)} />
      </>
    );
  }

  return (
    <div>
      <SectionPageHeader
        icon={SlidersHorizontal}
        title={t('adminLayout.title', 'Customize menu and dashboard')}
        description={t('adminLayout.subtitle', 'Put what you use most on top and hide what you do not need.')}
        actions={layouts[scope] ? (
          <Button variant="outline" leftIcon={<RotateCcw className="w-4 h-4" />} disabled={busy} onClick={() => void askReset()}>
            {t('adminLayout.reset', 'Reset to default')}
          </Button>
        ) : undefined}
      />
      {body}
    </div>
  );
};
