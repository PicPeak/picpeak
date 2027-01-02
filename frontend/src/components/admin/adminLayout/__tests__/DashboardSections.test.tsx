/** The dashboard's rows, and which items a role and its features allow. */
import React from 'react';
import { cleanup, render, renderHook, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AdminLayouts } from '../../../../services/adminLayout.service';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
  initReactI18next: { type: '3rdParty', init: () => {} },
}));
let denied = new Set<string>();
let isSuperAdmin = true;
let flags: Record<string, boolean> = {};
let layouts: AdminLayouts = { own: null, default: null };
vi.mock('../../../../contexts/PermissionsContext', () => ({
  usePermissions: () => ({ hasPermission: (p: string) => !denied.has(p), isSuperAdmin, isLoading: false }),
}));
vi.mock('../../../../contexts/FeatureFlagsContext', () => ({ useFeatureFlags: () => ({ flags, isLoading: false }) }));
vi.mock('../useStoredLayouts', () => ({ useStoredLayouts: () => ({ layouts, isPending: false }) }));

import { DASHBOARD_ITEMS, useDashboardLayout } from '../dashboardItems';
import { DashboardSections } from '../DashboardSections';

const ALL_ON = { clients: true, bills: true, quotes: true, projects: true, workflows: true, accounting: true, financialStatistics: true };
const shown = () => renderHook(() => useDashboardLayout()).result.current.items.map((item) => item.id);
const byId = (id: string) => DASHBOARD_ITEMS.find((item) => item.id === id)!;
const draw = (ids: string[]) => render(
  <DashboardSections items={ids.map(byId)} renderItem={(item) => <div data-testid={item.id} />} />,
);
/** Section by section: the items in document order. */
const rows = (container: HTMLElement) => [...container.firstElementChild!.children]
  .map((row) => [...row.querySelectorAll('[data-testid]')].map((el) => el.getAttribute('data-testid')));

afterEach(() => { cleanup(); denied = new Set(); isSuperAdmin = true; flags = {}; layouts = { own: null, default: null }; });

describe('which items there are', () => {
  it('has unique ids', () => {
    expect(new Set(DASHBOARD_ITEMS.map((item) => item.id)).size).toBe(DASHBOARD_ITEMS.length);
  });
  it('shows every allowed item in built-in order without a saved layout', () => {
    flags = ALL_ON;
    expect(shown()).toEqual(DASHBOARD_ITEMS.map((item) => item.id));
  });
  it('drops what a feature switch turns off, also when a layout names it', () => {
    layouts = { own: { dashboard: [{ id: 'crm-quotes' }, { id: 'projects' }, { id: 'activity' }] }, default: null };
    expect(shown().filter((id) => id.startsWith('crm-') || id === 'projects' || id === 'approvals')).toEqual([]);
  });
  it('drops what the role may not see', () => {
    flags = ALL_ON;
    isSuperAdmin = false;
    denied = new Set(['bills.view', 'analytics.view', 'settings.view']);
    expect(shown()).toEqual(['projects', 'expiring', 'awaiting-delivery', 'internal-deadlines', 'approvals', 'crm-quotes']);
  });
  it('offers the statistics only with both switches on and to a super admin', () => {
    flags = ALL_ON;
    expect(shown()).toContain('statistics');
    isSuperAdmin = false;
    expect(shown()).not.toContain('statistics');
    isSuperAdmin = true;
    for (const off of ['accounting', 'financialStatistics']) {
      flags = { ...ALL_ON, [off]: false };
      expect(shown()).not.toContain('statistics');
    }
  });
  it('follows the order and the hidden items of the layout', () => {
    layouts = { own: null, default: { dashboard: [{ id: 'activity' }, { id: 'stat-photos', hidden: true }] } };
    const ids = shown();
    expect(ids).not.toContain('stat-photos');
    expect(ids.indexOf('activity')).toBeLessThan(ids.indexOf('expiring'));
  });
});

describe('rows', () => {
  it('lays the built-in order out as before: numbers, projects, two columns, statistics, CRM', () => {
    const { container } = draw(DASHBOARD_ITEMS.map((item) => item.id));
    expect(rows(container)).toEqual([
      ['stat-active', 'stat-expiring', 'stat-photos', 'stat-storage', 'stat-views', 'stat-downloads', 'stat-archived', 'stat-health'],
      ['projects'].slice(1), // a full-width item is the row itself
      ['expiring', 'awaiting-delivery', 'internal-deadlines', 'approvals', 'activity'],
      ['statistics'].slice(1),
      ['crm-revenue-month', 'crm-revenue-quarter', 'crm-revenue-year', 'crm-outstanding', 'crm-quotes', 'crm-invoices'],
    ]);
  });
  it('starts a new row where the kind changes and names the CRM block once', () => {
    const { container } = draw(['crm-quotes', 'stat-photos', 'crm-invoices', 'stat-views']);
    expect(rows(container)).toEqual([['crm-quotes'], ['stat-photos'], ['crm-invoices'], ['stat-views']]);
    expect(screen.getAllByText('crmOverview.title')).toHaveLength(1);
  });
  it('gives one kind alone the full width', () => {
    const { container } = draw(['activity']);
    expect(container.querySelector('.lg\\:grid-cols-3')).toBeNull();
  });
  it('keeps the chosen order where the columns stack', () => {
    draw(['expiring', 'activity', 'approvals']);
    const order = (id: string) => (screen.getByTestId(id).parentElement as HTMLElement).style.order;
    expect(['expiring', 'activity', 'approvals'].map(order)).toEqual(['0', '1', '2']);
  });
});
