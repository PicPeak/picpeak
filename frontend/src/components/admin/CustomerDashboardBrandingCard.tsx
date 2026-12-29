/**
 * Customer dashboard branding card (#354 follow-up).
 *
 * Two toggles that govern what shows in the /customer/dashboard
 * header — the logo and the company-name text. Persisted under
 * setting_type='customer_surface' in app_settings via the dedicated
 * /admin/settings/customer-surface endpoint. The switches are part of
 * the Branding page's draft: its save bar saves them (see saveCard.ts).
 *
 * Mounted from BrandingPage and only rendered when the customerPortal
 * feature flag is on — see CustomerDashboardBrandingSection in
 * BrandingPage.tsx.
 */
import React, { forwardRef } from 'react';
import { useTranslation } from 'react-i18next';
import { useQuery } from '@tanstack/react-query';
import { Image as ImageIcon, Type, UserCog } from 'lucide-react';
import { Card, ErrorState, Loading, Switch } from '../common';
import { api } from '../../config/api';
import { useMutationWithToast } from '../../hooks';
import { useSaveDraft } from '../../hooks/useSaveDraft';
import { useSaveCard, type SaveCardHandle, type SaveCardProps } from './saveCard';

interface CustomerSurfaceSettings {
  customer_show_logo: boolean;
  customer_show_company_name: boolean;
}

// Migration 092 seeds these as JSON-encoded booleans. Treat anything
// other than literal false as on, matching the backend defaults so a
// brand-new install (no row yet) shows the same UI as an existing one.
function withDefaults(raw: Partial<CustomerSurfaceSettings> | null | undefined): CustomerSurfaceSettings {
  return {
    customer_show_logo: raw?.customer_show_logo !== false,
    customer_show_company_name: raw?.customer_show_company_name !== false,
  };
}

interface ToggleProps {
  enabled: boolean;
  onChange: () => void;
  label: string;
  hint?: string;
  icon: React.ComponentType<{ className?: string }>;
}

const Toggle: React.FC<ToggleProps> = ({ enabled, onChange, label, hint, icon: Icon }) => (
  <div className="flex items-start gap-3 py-3">
    <Icon className="w-5 h-5 mt-0.5 text-muted flex-shrink-0" />
    <Switch className="flex-1 min-w-0" checked={enabled} onChange={() => onChange()} label={label} description={hint} />
  </div>
);

export const CustomerDashboardBrandingCard = forwardRef<SaveCardHandle, SaveCardProps>(({ onStateChange }, ref) => {
  const { t } = useTranslation();

  const { data, isLoading, isRefetching, refetch } = useQuery({
    queryKey: ['admin-settings-customer-surface'],
    queryFn: async () => {
      const res = await api.get<Partial<CustomerSurfaceSettings>>('/admin/settings/customer-surface');
      return withDefaults(res.data);
    },
  });

  const { draft: form, setDraft, edited, isDirty, discard, markSaved } = useSaveDraft(data);

  const saveMutation = useMutationWithToast({
    mutationFn: (sent: Partial<CustomerSurfaceSettings>) => api.put('/admin/settings/customer-surface', sent),
    // The customer-side session response (/api/customer/auth/session)
    // also bundles these as branding flags — invalidate public-settings so
    // a customer tab refresh picks up the new visibility on the next focus.
    invalidateKeys: [['admin-settings-customer-surface'], ['public-settings']],
    successMessage: t('settings.customerSurface.saved', 'Customer dashboard branding saved'),
    // Named, because it can fail next to a branding save that went through.
    errorMessage: () => `${t('settings.customerSurface.brandingTitle', 'Customer dashboard header')}: ${t('settings.customerSurface.error', 'Could not save settings')}`,
    onSuccess: (_res, sent) => markSaved(sent),
  });

  const toggle = (key: keyof CustomerSurfaceSettings) => {
    setDraft((p) => ({ [key]: !p[key] }));
  };

  useSaveCard(ref, onStateChange, {
    dirty: isDirty,
    saving: saveMutation.isPending,
    save: () => saveMutation.mutateAsync(edited),
    discard,
  });

  if (isLoading) {
    return (
      <Card padding="md">
        <div className="py-6 flex justify-center"><Loading size="md" /></div>
      </Card>
    );
  }
  if (!form) {
    return (
      <Card padding="md">
        <ErrorState size="inline" onRetry={() => refetch()} retrying={isRefetching} />
      </Card>
    );
  }

  return (
    <Card padding="md">
      <div className="flex items-start gap-3 mb-4">
        <div className="w-10 h-10 rounded-lg bg-accent-soft text-on-accent-soft flex items-center justify-center flex-shrink-0">
          <UserCog className="w-5 h-5" />
        </div>
        <div>
          <h2 className="text-lg font-semibold text-heading">
            {t('settings.customerSurface.brandingTitle', 'Customer dashboard header')}
          </h2>
          <p className="text-sm text-muted mt-0.5">
            {t(
              'settings.customerSurface.brandingHint',
              'Controls what shows in the header of /customer/dashboard. Public galleries and admin surfaces are not affected.',
            )}
          </p>
        </div>
      </div>

      <div className="divide-y divide-line">
        <Toggle
          enabled={form.customer_show_logo}
          onChange={() => toggle('customer_show_logo')}
          label={t('settings.customerSurface.showLogo', 'Show logo in customer header')}
          hint={t('settings.customerSurface.showLogoHint', 'Uses the same branding logo configured above.')}
          icon={ImageIcon}
        />
        <Toggle
          enabled={form.customer_show_company_name}
          onChange={() => toggle('customer_show_company_name')}
          label={t('settings.customerSurface.showCompanyName', 'Show company name in customer header')}
          hint={t('settings.customerSurface.showCompanyNameHint', 'Hide if your logo already includes the company name.')}
          icon={Type}
        />
      </div>
    </Card>
  );
});

CustomerDashboardBrandingCard.displayName = 'CustomerDashboardBrandingCard';
