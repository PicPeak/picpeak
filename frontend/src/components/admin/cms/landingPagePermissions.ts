import { usePermission } from '../../../hooks/usePermission';

/**
 * Who may see the single-page landing page in Settings › CMS: every one of
 * `all` and at least one of `any`. The server's rule for GET
 * /admin/settings/public-site (adminSettings.js landingPageReader); a test
 * keeps the two equal.
 */
export const LANDING_PAGE_READ = {
  all: ['cms.view'],
  any: ['settings.view', 'settings.edit'],
} as const;

/** Whether this admin may read the landing page (LANDING_PAGE_READ). */
export function useCanReadLandingPage(): boolean {
  const [cmsView] = LANDING_PAGE_READ.all;
  const [settingsView, settingsEdit] = LANDING_PAGE_READ.any;
  const canReachCms = usePermission(cmsView);
  const canView = usePermission(settingsView);
  const canEdit = usePermission(settingsEdit);
  return canReachCms && (canView || canEdit);
}
