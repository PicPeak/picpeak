import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useAdminAuth } from '../../../contexts';
import { adminLayoutService, type AdminLayouts } from '../../../services/adminLayout.service';

const NONE: AdminLayouts = { own: null, default: null };

/**
 * The signed-in admin's stored layouts. Keyed by account: signing in as
 * someone else in the same tab must not show the previous admin's menu. When
 * they cannot be read, the built-in menu and dashboard are shown.
 */
export function useStoredLayouts(): {
  layouts: AdminLayouts;
  isPending: boolean;
  isError: boolean;
  refetch: () => void;
  isFetching: boolean;
  store: (layouts: AdminLayouts) => void;
} {
  const { user } = useAdminAuth();
  const queryClient = useQueryClient();
  const queryKey = ['admin-ui-layout', user?.id ?? null];
  const { data, isFetched, refetch, isFetching } = useQuery({
    queryKey,
    queryFn: () => adminLayoutService.get(),
    staleTime: 5 * 60_000,
    // The main menu waits for this: after one failure the built-in one shows,
    // and the next page that reads the layout asks again.
    retry: false,
  });
  return {
    layouts: data ?? NONE,
    // Until the first answer only: a failed read is tried again whenever a page
    // that uses it opens, and the menu must not go blank each time.
    isPending: !isFetched,
    isError: isFetched && !data,
    refetch: () => { void refetch(); },
    isFetching,
    store: (layouts) => queryClient.setQueryData(queryKey, layouts),
  };
}
