/**
 * Customer portal cache-clear on logout/session-loss (#1594).
 *
 * The customer portal's React Query keys aren't scoped to the account, and
 * the QueryClient is a single instance shared across the whole app (see
 * App.tsx). Losing a session (401) doesn't hard-navigate — the SPA stays
 * mounted — so without clearing the query cache, the next customer signing
 * in on the same device/tab can briefly render the previous customer's
 * cached dashboard before their own data arrives.
 */
import React from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor, act } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter } from 'react-router-dom';

import type { CustomerDashboard, CustomerProfile } from '../../services/customer.service';

// Resolve against the real en.json, same convention as
// pages/customer/__tests__/customerDocuments.test.tsx, so a missing key
// shows up as a failing label instead of a silent fallback.
vi.mock('react-i18next', async () => {
  const actual = await vi.importActual<typeof import('react-i18next')>('react-i18next');
  const en = (await import('../../i18n/locales/en.json')).default as Record<string, unknown>;
  const lookup = (key: string): string | undefined =>
    key.split('.').reduce<unknown>(
      (node, part) => (node && typeof node === 'object'
        ? (node as Record<string, unknown>)[part] : undefined),
      en
    ) as string | undefined;
  return {
    ...actual,
    useTranslation: () => ({
      t: (k: string, fb?: unknown, opts?: Record<string, unknown>) => {
        const base = lookup(k) ?? (typeof fb === 'string' ? fb : k);
        const vars = (typeof fb === 'object' && fb ? fb : opts) as Record<string, unknown> | undefined;
        if (!vars) return base;
        return base.replace(/\{\{(\w+)\}\}/g, (_m, key) => String(vars[key] ?? ''));
      },
      i18n: { language: 'en' },
    }),
  };
});

vi.mock('react-toastify', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

vi.mock('../../hooks/useLocalizedDate', () => ({
  useLocalizedDate: () => ({
    format: (d: string) => String(d).slice(0, 10),
    formatDateTime: (d: string) => String(d),
  }),
}));

// CustomerAuthContext talks to i18n/config directly (not via the
// react-i18next hook above) to apply the customer's preferred language.
// Stub it out so the real LanguageDetector init never runs.
vi.mock('../../i18n/config', () => ({
  default: { language: 'en', changeLanguage: vi.fn(() => Promise.resolve()) },
}));

const updateProfile = vi.hoisted(() => vi.fn());
const sessionSpy = vi.fn();
const dashboardSpy = vi.fn();
const agreementsSpy = vi.fn();

vi.mock('../../services/customer.service', () => ({
  customerService: {
    updateProfile,
    session: (...a: unknown[]) => sessionSpy(...a),
    logout: vi.fn(async () => undefined),
    getDashboard: (...a: unknown[]) => dashboardSpy(...a),
    listAgreements: (...a: unknown[]) => agreementsSpy(...a),
  },
  DEFAULT_CUSTOMER_FEATURES: {
    calendar: false, quotes: false, bills: false, contracts: false, documents: false,
  },
}));

import { CustomerAuthProvider, useCustomerAuth } from '../CustomerAuthContext';
import { CustomerDashboardPage } from '../../pages/customer/CustomerDashboardPage';
import { CustomerAgreementsPage } from '../../pages/customer/CustomerAgreementsPage';

const features = { calendar: false, quotes: false, bills: false, contracts: false, documents: false };
const branding = { showLogo: true, showCompanyName: true };

const customerA: CustomerProfile = {
  id: 1, email: 'a@example.com', displayName: 'Customer A', firstName: 'A', lastName: null, preferredLanguage: 'en',
};
const customerB: CustomerProfile = {
  id: 2, email: 'b@example.com', displayName: 'Customer B', firstName: 'B', lastName: null, preferredLanguage: 'en',
};

function dashboardWith(eventName: string): CustomerDashboard {
  return {
    needsAction: { quotes: [], contracts: [], invoices: [] },
    galleries: {
      active: [{
        id: 1, slug: 'evt', eventName, eventType: 'wedding', eventDate: '2026-01-01',
        expiresAt: null, isActive: true, assignedAt: '2026-01-01', availability: 'active',
      }],
      expired: [],
    },
  };
}

/** Mirrors CustomerLayout's own gate: no dashboard mounted while logged out. */
function TestApp({ page = <CustomerDashboardPage /> }: { page?: React.ReactElement }) {
  const { isAuthenticated, isLoading } = useCustomerAuth();
  if (isLoading) return <div>auth-loading</div>;
  if (!isAuthenticated) return <div>login-page</div>;
  return page;
}

function renderApp(qc: QueryClient, page?: React.ReactElement) {
  return render(
    <QueryClientProvider client={qc}>
      <MemoryRouter>
        <CustomerAuthProvider>
          <TestApp page={page} />
        </CustomerAuthProvider>
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

describe('customer portal query cache clears on session loss (#1594)', () => {
  beforeEach(() => {
    sessionSpy.mockReset();
    dashboardSpy.mockReset();
    agreementsSpy.mockReset();
    sessionStorage.clear();
  });

  it('drops the cached agreements (issue 2678), so the next customer never sees them', async () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const agreement = (title: string) => [{
      id: 1, title, updatedAt: '2027-01-01T10:00:00Z', fields: [], sharedArrangements: '', price: null, deposit: null,
    }];
    sessionSpy.mockResolvedValue({ customer: customerA, features: { ...features, agreements: true }, branding });
    agreementsSpy.mockResolvedValue(agreement('Alpha Agreement'));
    renderApp(qc, <CustomerAgreementsPage />);
    expect(await screen.findByText('Alpha Agreement')).toBeInTheDocument();

    sessionSpy.mockResolvedValue(null);
    await act(async () => { window.dispatchEvent(new Event('focus')); });
    await waitFor(() => expect(screen.getByText('login-page')).toBeInTheDocument());
    expect(qc.getQueryData(['customer-agreements'])).toBeUndefined();

    let resolveB: (value: unknown) => void = () => {};
    agreementsSpy.mockReturnValue(new Promise((resolve) => { resolveB = resolve; }));
    sessionSpy.mockResolvedValue({ customer: customerB, features: { ...features, agreements: true }, branding });
    await act(async () => { window.dispatchEvent(new Event('focus')); });
    // While B's own list loads, nothing of A's is on screen.
    await waitFor(() => expect(screen.queryByText('login-page')).not.toBeInTheDocument());
    expect(screen.queryByText('Alpha Agreement')).not.toBeInTheDocument();
    await act(async () => { resolveB(agreement('Beta Agreement')); });
    expect(await screen.findByText('Beta Agreement')).toBeInTheDocument();
  });

  it('drops the cached dashboard when the session is revoked, so the next customer never sees it', async () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });

    // Customer A is signed in; the dashboard query populates the cache.
    sessionSpy.mockResolvedValue({ customer: customerA, features, branding });
    dashboardSpy.mockResolvedValue(dashboardWith('Alpha Wedding'));
    renderApp(qc);

    expect(await screen.findByText('Alpha Wedding')).toBeInTheDocument();
    expect(qc.getQueryData(['customer-dashboard'])).toBeTruthy();

    // Session gets revoked server-side (401) — e.g. sign-out elsewhere, an
    // erasure-forced logout, or the session simply expiring. This path
    // never hard-navigates, so the SPA (and its QueryClient) stays mounted.
    sessionSpy.mockResolvedValue(null);
    await act(async () => {
      window.dispatchEvent(new Event('focus'));
    });
    await waitFor(() => expect(screen.getByText('login-page')).toBeInTheDocument());

    // The regression: without clearing the cache here, Customer A's
    // dashboard data would still sit under ['customer-dashboard'].
    expect(qc.getQueryData(['customer-dashboard'])).toBeUndefined();

    // Customer B signs in on the same tab/device.
    sessionSpy.mockResolvedValue({ customer: customerB, features, branding });
    dashboardSpy.mockResolvedValue(dashboardWith('Beta Shoot'));
    await act(async () => {
      window.dispatchEvent(new Event('focus'));
    });

    expect(await screen.findByText('Beta Shoot')).toBeInTheDocument();
    // At no point should Customer A's gallery have rendered for Customer B.
    expect(screen.queryByText('Alpha Wedding')).not.toBeInTheDocument();
  });

  it('drops the cached Recent activity feed when the session is revoked', async () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    sessionSpy.mockResolvedValue({ customer: customerA, features, branding });
    dashboardSpy.mockResolvedValue(dashboardWith('Alpha Wedding'));
    renderApp(qc);
    expect(await screen.findByText('Alpha Wedding')).toBeInTheDocument();

    // CustomerActivityPage caches Customer A's feed under ['customer-activity'].
    qc.setQueryData(['customer-activity'], { items: [{ title: 'Alpha contract signed' }] });

    sessionSpy.mockResolvedValue(null);
    await act(async () => {
      window.dispatchEvent(new Event('focus'));
    });
    await waitFor(() => expect(screen.getByText('login-page')).toBeInTheDocument());

    expect(qc.getQueryData(['customer-activity'])).toBeUndefined();
  });

  it('drops the cached dashboard when refreshSession resolves as a different customer without an intervening 401', async () => {
    // customer_token is a single domain-wide cookie (customer.service.ts):
    // Tab B can log out customer A and log back in as customer B while Tab A
    // stays open. Tab A's next refreshSession() then gets a plain 200 for
    // customer B — it never sees a 401 — so the success branch itself must
    // clear the cache when the resolved identity changes.
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });

    sessionSpy.mockResolvedValue({ customer: customerA, features, branding });
    dashboardSpy.mockResolvedValue(dashboardWith('Alpha Wedding'));
    renderApp(qc);

    expect(await screen.findByText('Alpha Wedding')).toBeInTheDocument();
    expect(qc.getQueryData(['customer-dashboard'])).toBeTruthy();

    // No 401 in between — the cookie was swapped out from under this tab by
    // another tab, so the very next refreshSession() call resolves straight
    // to customer B with a 200.
    const removeQueriesSpy = vi.spyOn(qc, 'removeQueries');
    sessionSpy.mockResolvedValue({ customer: customerB, features, branding });
    dashboardSpy.mockResolvedValue(dashboardWith('Beta Shoot'));
    await act(async () => {
      window.dispatchEvent(new Event('focus'));
    });

    // The clear must happen as part of resolving customer B's session, not
    // as an incidental side effect of the dashboard query simply refetching.
    expect(removeQueriesSpy).toHaveBeenCalled();
    expect(await screen.findByText('Beta Shoot')).toBeInTheDocument();
    // At no point should Customer A's gallery have rendered for Customer B.
    expect(screen.queryByText('Alpha Wedding')).not.toBeInTheDocument();
  });

  it('drops the cached dashboard when setSession switches straight to a different customer', async () => {
    // A login through CustomerLoginPage calls setSession directly. If the
    // SPA still holds customer A's queries (no logout, no 401 observed),
    // switching to customer B there must clear them the same way logout does.
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    let switchSession: ReturnType<typeof useCustomerAuth>['setSession'] | undefined;
    function Capture() {
      switchSession = useCustomerAuth().setSession;
      return null;
    }

    sessionSpy.mockResolvedValue({ customer: customerA, features, branding });
    dashboardSpy.mockResolvedValue(dashboardWith('Alpha Wedding'));
    render(
      <QueryClientProvider client={qc}>
        <MemoryRouter>
          <CustomerAuthProvider>
            <Capture />
            <TestApp />
          </CustomerAuthProvider>
        </MemoryRouter>
      </QueryClientProvider>,
    );

    expect(await screen.findByText('Alpha Wedding')).toBeInTheDocument();
    const removeQueriesSpy = vi.spyOn(qc, 'removeQueries');

    // Same customer again (e.g. a re-login as A): nothing stale, keep the cache.
    act(() => { switchSession!({ customer: customerA, features, branding }); });
    expect(removeQueriesSpy).not.toHaveBeenCalled();
    expect(qc.getQueryData(['customer-dashboard'])).toBeTruthy();

    dashboardSpy.mockResolvedValue(dashboardWith('Beta Shoot'));
    act(() => { switchSession!({ customer: customerB, features, branding }); });
    expect(removeQueriesSpy).toHaveBeenCalled();
    expect(await screen.findByText('Beta Shoot')).toBeInTheDocument();
    expect(screen.queryByText('Alpha Wedding')).not.toBeInTheDocument();
  });
});

it('changes only the signed-in contact language and updates the cached session', async () => {
  const contact = { ...customerA, contactId: 42 };
  sessionSpy.mockResolvedValue({ customer: contact, features, branding });
  updateProfile.mockResolvedValue({ portalLanguage: 'ar' });
  function Picker() {
    const { customer, saveLanguage } = useCustomerAuth();
    return <button onClick={() => saveLanguage('ar')}>{customer?.portalLanguage || customer?.preferredLanguage}</button>;
  }
  renderApp(new QueryClient(), <Picker />);
  const button = await screen.findByRole('button', { name: 'en' });
  await act(async () => button.click());
  expect(updateProfile).toHaveBeenCalledWith({ portalLanguage: 'ar' });
  expect(button.textContent).toBe('ar');
  expect(JSON.parse(sessionStorage.getItem('customer_profile')!)).toMatchObject({
    contactId: 42, preferredLanguage: 'en', portalLanguage: 'ar',
  });
});

describe('overlapping language saves and session refreshes', () => {
  const contact = { ...customerA, contactId: 42, rights: { company: 'act' } };
  const restricted = { ...contact, rights: { company: 'none' } };

  function Picker() {
    const { customer, saveLanguage } = useCustomerAuth();
    return <button onClick={() => saveLanguage('ar')}>
      {customer?.email}:{customer?.portalLanguage || customer?.preferredLanguage}:{customer?.rights?.company}
    </button>;
  }

  async function start(next: CustomerProfile | typeof restricted | null) {
    sessionStorage.clear();
    sessionSpy.mockResolvedValue({ customer: contact, features, branding });
    const qc = new QueryClient();
    renderApp(qc, <Picker />);
    const button = await screen.findByRole('button', { name: 'a@example.com:en:act' });
    qc.setQueryData(['customer-dashboard'], 'private');
    let finishSave!: () => void;
    let finishRefresh!: () => void;
    updateProfile.mockReturnValueOnce(new Promise(resolve => {
      finishSave = () => resolve({ portalLanguage: 'ar' });
    }));
    sessionSpy.mockReturnValueOnce(new Promise(resolve => {
      finishRefresh = () => resolve(next ? { customer: next, features, branding } : null);
    }));
    await act(async () => {
      button.click();
      window.dispatchEvent(new Event('focus'));
    });
    return { qc, button, save: () => act(async () => finishSave()), refresh: () => act(async () => finishRefresh()) };
  }

  it.each([null, customerB, customerA])('still processes logout or identity switch to %j after saving', async next => {
    const { qc, save, refresh } = await start(next);
    await save();
    await refresh();
    expect(qc.getQueryData(['customer-dashboard'])).toBeUndefined();
    expect(JSON.parse(sessionStorage.getItem('customer_profile') || 'null')).toEqual(next);
    if (!next) expect(screen.getByText('login-page')).toBeInTheDocument();
  });

  it.each([null, customerB, customerA])('ignores a late save after logout or a switch to %j', async next => {
    const { save, refresh } = await start(next);
    await refresh();
    await save();
    expect(JSON.parse(sessionStorage.getItem('customer_profile') || 'null')).toEqual(next);
    if (!next) expect(screen.getByText('login-page')).toBeInTheDocument();
  });

  it.each(['save', 'refresh'] as const)('keeps fresh rights and language when %s finishes first', async first => {
    const pending = await start(restricted);
    await pending[first]();
    await pending[first === 'save' ? 'refresh' : 'save']();
    expect(pending.button.textContent).toBe('a@example.com:ar:none');
    expect(JSON.parse(sessionStorage.getItem('customer_profile')!)).toEqual({
      ...restricted, portalLanguage: 'ar',
    });
  });
});

describe('portal language persistence', () => {
  beforeEach(() => {
    sessionStorage.clear();
    updateProfile.mockReset();
    sessionSpy.mockReset().mockResolvedValue({ customer: customerA, features, branding });
  });

  function Picker() {
    const { customer, saveLanguage } = useCustomerAuth();
    return <>
      <span>{customer?.email}:{customer?.portalLanguage || customer?.preferredLanguage}</span>
      {['ar', 'fr', 'de'].map(code =>
        <button key={code} onClick={() => saveLanguage(code)}>{code}</button>)}
    </>;
  }

  it('can save from a cached profile after a transient session error', async () => {
    sessionStorage.setItem('customer_profile', JSON.stringify(customerA));
    sessionSpy.mockRejectedValueOnce(new Error('temporary network failure'));
    updateProfile.mockResolvedValueOnce({ portalLanguage: 'ar' });
    renderApp(new QueryClient(), <Picker />);
    const button = await screen.findByText('ar');
    await act(async () => button.click());
    expect(updateProfile).toHaveBeenCalledWith({ portalLanguage: 'ar' });
    expect(screen.getByText('a@example.com:ar')).toBeInTheDocument();
  });

  async function startSave(firstFails = false) {
    let finish!: () => void;
    updateProfile.mockReturnValueOnce(new Promise((resolve, reject) => {
      finish = () => firstFails ? reject(new Error('save failed')) : resolve({ portalLanguage: 'ar' });
    })).mockResolvedValue({ portalLanguage: 'de' });
    renderApp(new QueryClient(), <Picker />);
    const button = await screen.findByText('ar');
    button.click();
    screen.getByText('fr').click();
    screen.getByText('de').click();
    expect(updateProfile).toHaveBeenCalledTimes(1);
    return () => act(async () => finish());
  }

  it.each([false, true])('saves the latest pending choice when firstFails=%s', async firstFails => {
    const finish = await startSave(firstFails);
    await finish();
    expect(updateProfile.mock.calls).toEqual([[{ portalLanguage: 'ar' }], [{ portalLanguage: 'de' }]]);
    expect(screen.getByText('a@example.com:de')).toBeInTheDocument();
    expect(JSON.parse(sessionStorage.getItem('customer_profile')!)).toEqual({ ...customerA, portalLanguage: 'de' });
  });

  it('discards pending choices when the account changes', async () => {
    const finish = await startSave();
    sessionSpy.mockResolvedValueOnce({ customer: customerB, features, branding });
    await act(async () => { window.dispatchEvent(new Event('focus')); });
    await finish();
    expect(updateProfile).toHaveBeenCalledTimes(1);
    expect(screen.getByText('b@example.com:en')).toBeInTheDocument();
  });
});
