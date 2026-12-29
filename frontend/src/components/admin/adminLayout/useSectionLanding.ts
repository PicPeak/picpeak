import { useFeatureFlags } from '../../../contexts/FeatureFlagsContext';
import { usePermissions } from '../../../contexts/PermissionsContext';
import { mergeEntries, visibleItems, type PageSection, type SectionPage } from './layout';
import { useStoredLayouts } from './useStoredLayouts';

/** Whether what a role or a feature switch decides is still unknown. */
export function useAccessPending(): boolean {
  const { isLoading: flagsLoading } = useFeatureFlags();
  const { isLoading: permissionsLoading } = usePermissions();
  return flagsLoading || permissionsLoading;
}

/**
 * The page a section opens on: the admin's topmost visible one. When they hid
 * them all (the section root is still reachable by link), the first they can
 * reach. Null until the layout, the flags and the permissions are known.
 */
export function useSectionLanding(section: PageSection, reachable: SectionPage[]): string | null {
  const { layouts, isPending } = useStoredLayouts();
  const accessPending = useAccessPending();
  if (isPending || accessPending || reachable.length === 0) return null;
  const entries = mergeEntries(reachable.map((page) => page.key),
    layouts.own?.sections?.[section], layouts.default?.sections?.[section]);
  return (visibleItems(reachable, (page) => page.key, entries)[0] ?? reachable[0]).to;
}
