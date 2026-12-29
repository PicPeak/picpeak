/** The side menu follows the admin's own layout: order, hidden entries, pins. */
import React from 'react';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AdminLayouts } from '../../../services/adminLayout.service';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string, opts?: { returnObjects?: boolean }) => (opts?.returnObjects ? [] : key) }),
  initReactI18next: { type: '3rdParty', init: () => {} },
}));
let flags: Record<string, boolean> = {};
let flagsLoading = false;
let denied = new Set<string>();
vi.mock('../../../contexts/PermissionsContext', () => ({
  usePermissions: () => ({
    hasPermission: (p: string) => !denied.has(p),
    hasAnyPermission: (perms: string[]) => perms.some((p) => !denied.has(p)),
    isLoading: false,
  }),
}));
vi.mock('../../../contexts/FeatureFlagsContext', () => ({ useFeatureFlags: () => ({ flags, isLoading: flagsLoading }) }));
vi.mock('../../../contexts/AdminDarkModeContext', () => ({ useAdminDarkMode: () => ({ isDark: false }) }));
vi.mock('../../../contexts/UnsavedChangesContext', () => ({
  useLeaveGuard: () => ({ confirmLeave: async () => true, isAnyDirty: false }),
  useGuardedLinkClick: () => (_e: unknown, _href: string, opts: { after?: () => void } = {}) => opts.after?.(),
}));
vi.mock('../../../hooks/usePublicSettings', () => ({ usePublicSettings: () => ({ data: undefined }) }));
vi.mock('../../../services/settings.service', () => ({
  settingsService: { getStorageInfo: vi.fn().mockResolvedValue(undefined), formatBytes: () => '0 B' },
}));
vi.mock('../VersionInfo', () => ({ VersionInfo: () => null }));
let layouts: AdminLayouts = { own: null, default: null };
let layoutPending = false;
vi.mock('../adminLayout/useStoredLayouts', () => ({ useStoredLayouts: () => ({ layouts, isPending: layoutPending }) }));

import { AccountingIndex } from '../AccountingLayout';
import { AdminSidebar } from '../AdminSidebar';

const ALL_ON = {
  clients: true, customerPortal: true, quotes: true, bills: true, contracts: true, accounting: true, incomingInvoices: true, expenses: true, taxReport: true, messaging: true, workflows: true, transfers: true, ledger: true,
};
const Where = () => <span data-testid="where">{useLocation().pathname}</span>;
const show = (path: string) => render(
  <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
    <MemoryRouter initialEntries={[path]}>
      <AdminSidebar isOpen onClose={() => {}} />
      <Where />
      <Routes><Route path="/admin/accounting" element={<AccountingIndex />} /><Route path="*" element={null} /></Routes>
    </MemoryRouter>
  </QueryClientProvider>,
);
const nav = () => screen.getByRole('navigation');
const hrefs = () => within(nav()).queryAllByRole('link').map((a) => a.getAttribute('href'));

afterEach(() => {
  cleanup(); flags = {}; flagsLoading = false; denied = new Set(); layouts = { own: null, default: null }; layoutPending = false;
});

describe('main menu', () => {
  it('follows the saved order and leaves hidden entries out, but never Settings', () => {
    flags = ALL_ON;
    const before = (show('/admin/dashboard'), hrefs());
    cleanup();
    layouts = { own: { main: [{ id: 'settings', hidden: true }, { id: 'accounting' }, { id: 'clients', hidden: true }] }, default: null };
    show('/admin/dashboard');
    const now = hrefs();
    expect(now).not.toContain('/admin/clients');
    expect(now).toContain('/admin/settings');
    expect(now.indexOf('/admin/settings')).toBeLessThan(now.indexOf('/admin/accounting'));
    expect([...now].sort()).toEqual(before.filter((href) => href !== '/admin/clients').sort());
  });
  it('uses the default layout until the admin has one of their own', () => {
    flags = ALL_ON;
    layouts = { own: null, default: { main: [{ id: 'accounting', hidden: true }] } };
    show('/admin/dashboard');
    expect(hrefs()).not.toContain('/admin/accounting');
  });
  it('shows nothing while the layout is loading', () => {
    flags = ALL_ON;
    layoutPending = true;
    show('/admin/dashboard');
    expect(hrefs()).toEqual([]);
  });
  it('drops a section whose pages are all hidden', () => {
    layouts = { own: { sections: { sharing: [{ id: 'events', hidden: true }, { id: 'archives', hidden: true }, { id: 'transfers', hidden: true }] } }, default: null };
    show('/admin/dashboard');
    expect(hrefs()).not.toContain('/admin/events');
    expect(hrefs()).not.toContain('/admin/events/archives');
  });
});

describe('pins', () => {
  const pinned = { own: { main: [{ id: 'dashboard' }, { id: 'page:clients.accounts' }] }, default: null };

  it('puts a section page in the main menu, highlighted alone, and stays there after the click', () => {
    flags = ALL_ON;
    layouts = pinned;
    show('/admin/dashboard');
    fireEvent.click(within(nav()).getByRole('link', { name: 'clients.subnav.accounts' }));
    expect(screen.getByTestId('where').textContent).toBe('/admin/clients/accounts');
    expect(hrefs()).toContain('/admin/dashboard');
    const current = within(nav()).getAllByRole('link').filter((a) => a.getAttribute('aria-current') === 'page');
    expect(current.map((a) => a.getAttribute('href'))).toEqual(['/admin/clients/accounts']);
  });
  it('shows the section as usual when the page was reached another way', () => {
    flags = ALL_ON;
    layouts = pinned;
    show('/admin/clients/accounts');
    expect(hrefs()).not.toContain('/admin/dashboard');
  });
  it('is not rendered without the permission or the feature behind it', () => {
    flags = ALL_ON;
    denied = new Set(['customers.view']);
    layouts = pinned;
    show('/admin/dashboard');
    expect(hrefs()).not.toContain('/admin/clients/accounts');
    cleanup();
    denied = new Set();
    flags = { ...ALL_ON, clients: false };
    show('/admin/dashboard');
    expect(hrefs()).not.toContain('/admin/clients/accounts');
    expect(hrefs()).toContain('/admin/dashboard');
  });
});

describe('sections', () => {
  it('marks no sibling on a page that is hidden', () => {
    layouts = { own: { sections: { sharing: [{ id: 'events' }, { id: 'archives', hidden: true }] } }, default: null };
    show('/admin/events/archives');
    expect(hrefs()).toContain('/admin/events');
    expect(within(nav()).getByRole('link', { name: 'navigation.events' }).className).not.toContain('bg-accent-dark');
  });
  it('lists the pages in the saved order without the hidden ones', () => {
    flags = ALL_ON;
    show('/admin/accounting/inbox');
    const before = hrefs().filter((href) => href?.startsWith('/admin/accounting/'));
    cleanup();
    const keys = before.map((href) => href!.split('/').pop()!);
    expect(keys.length).toBeGreaterThan(2);
    layouts = { own: { sections: { accounting: [{ id: keys[2] }, { id: keys[0], hidden: true }, { id: keys[1] }] } }, default: null };
    show(before[1]!);
    const now = hrefs().filter((href) => href?.startsWith('/admin/accounting/'));
    expect(now[0]).toBe(before[2]);
    expect(now).not.toContain(before[0]);
  });
  it('opens on the topmost visible page, once the features are known', async () => {
    flags = ALL_ON;
    layouts = { own: { sections: { accounting: [{ id: 'inbox', hidden: true }, { id: 'expenses' }] } }, default: null };
    flagsLoading = true;
    show('/admin/accounting');
    expect(screen.getByTestId('where').textContent).toBe('/admin/accounting');
    cleanup();
    flagsLoading = false;
    show('/admin/accounting');
    await waitFor(() => expect(screen.getByTestId('where').textContent).toBe('/admin/accounting/expenses'));
  });
});
