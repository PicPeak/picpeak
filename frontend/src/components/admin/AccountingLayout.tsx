/**
 * Accounting section layout (migration 122).
 *
 * Wraps /admin/accounting/* routes, mirroring ClientsLayout. The section's
 * navigation is rendered by the admin sidebar from `useAccountingNavItems()`
 * while the admin is inside /admin/accounting; this layout only owns the
 * empty state (the sidebar carries the section title).
 */
import React from 'react';
import { Outlet, Navigate } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { Landmark, Calculator, Inbox, Wallet, BarChart3 } from 'lucide-react';
import type { LucideIcon } from 'lucide-react';
import { useFeatureFlags, type FeatureKey } from '../../contexts/FeatureFlagsContext';
import { useSectionLanding } from './adminLayout/useSectionLanding';

export interface AccountingNavItem {
  key: string;
  to: string;
  label: string;
  icon: LucideIcon;
  /** Feature flag that must be ON for this entry to render. */
  featureFlag: FeatureKey;
}

/** Sub-pages of the Accounting section that are switched on. */
export function useAccountingNavItems(): AccountingNavItem[] {
  const { t } = useTranslation();
  const { flags } = useFeatureFlags();

  const navItems: AccountingNavItem[] = [
    {
      key: 'inbox',
      to: '/admin/accounting/inbox',
      label: t('accounting.subnav.incomingInvoices', 'Incoming invoices'),
      icon: Inbox,
      featureFlag: 'incomingInvoices',
    },
    {
      key: 'expenses',
      to: '/admin/accounting/expenses',
      label: t('accounting.subnav.expenses', 'Expenses'),
      icon: Wallet,
      featureFlag: 'expenses',
    },
    {
      key: 'tax-report',
      // The Treuhänder export now lives ON the Tax page (same period/currency
      // filters, same data) instead of a separate sub-tab — see TaxReportPage.
      to: '/admin/accounting/tax-report',
      label: t('accounting.subnav.taxReport', 'Tax'),
      icon: Calculator,
      featureFlag: 'taxReport',
    },
    {
      key: 'statistics',
      to: '/admin/accounting/statistics',
      label: t('accounting.subnav.statistics', 'Statistics'),
      icon: BarChart3,
      featureFlag: 'financialStatistics',
    },
    // Chart of accounts moved to Settings → Accounting (all accounting config
    // lives there now); this section keeps only the operational pages.
    // Future: Erfolgsrechnung (Layer B).
  ];

  return navItems.filter((item) => flags[item.featureFlag]);
}

export const AccountingLayout: React.FC = () => {
  const { t } = useTranslation();
  const enabledItems = useAccountingNavItems();

  if (enabledItems.length === 0) {
    return (
      <div>
        <div className="rounded-xl border border-dashed border-line-strong bg-shell p-8 text-center">
          <Landmark className="w-10 h-10 mx-auto mb-3 text-faint" />
          <h2 className="text-lg font-semibold text-heading mb-1">
            {t('accounting.empty.title', 'No accounting features enabled')}
          </h2>
          <p className="text-sm text-soft">
            {t('accounting.empty.body', 'Enable the Tax report (or another accounting sub-feature) under Settings → Features to get started.')}
          </p>
        </div>
      </div>
    );
  }

  return (
    <div>
      <div className="min-w-0">
        <Outlet />
      </div>
    </div>
  );
};

/**
 * Index redirect for /admin/accounting — send to the topmost page of this
 * admin's menu. When none are on, render nothing; AccountingLayout shows its
 * empty state.
 */
export const AccountingIndex: React.FC = () => {
  const landing = useSectionLanding('accounting', useAccountingNavItems());
  return landing ? <Navigate to={landing} replace /> : null;
};
