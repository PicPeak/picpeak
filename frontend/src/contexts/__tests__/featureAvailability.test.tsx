/**
 * Which features the build offers comes from the admin session, which every
 * admin can read (a role without settings.view gets 403 from the feature
 * flags). While neither answer is in, or both failed, nothing beta-only is
 * taken as available.
 */
import React from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { renderHook, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

const flagsGet = vi.fn();
vi.mock('../../services/featureFlags.service', () => ({
  featureFlagsService: { get: () => flagsGet(), update: vi.fn() },
}));
const sessionGet = vi.fn();
vi.mock('../../config/api', () => ({ api: { get: (url: string) => sessionGet(url) } }));

import { FeatureFlagsProvider, useFeatureFlags } from '../FeatureFlagsContext';

function renderFlags() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const wrapper = ({ children }: { children: React.ReactNode }) => (
    <QueryClientProvider client={qc}><FeatureFlagsProvider>{children}</FeatureFlagsProvider></QueryClientProvider>
  );
  return renderHook(() => useFeatureFlags(), { wrapper });
}

beforeEach(() => { flagsGet.mockReset(); sessionGet.mockReset(); });

describe('build feature availability', () => {
  it('a role the feature flags refuse still learns it from the session', async () => {
    flagsGet.mockRejectedValue(Object.assign(new Error('Forbidden'), { response: { status: 403 } }));
    sessionGet.mockResolvedValue({ data: { valid: true, type: 'admin', unavailableFeatures: ['photoEditor', 'websiteBuilder'] } });
    const { result } = renderFlags();
    await waitFor(() => expect(result.current.availabilityKnown).toBe(true));
    expect(sessionGet).toHaveBeenCalledWith('/auth/session');
    expect(result.current.isAvailable('websiteBuilder')).toBe(false);
    expect(result.current.isAvailable('quotes')).toBe(true);
  });

  it('on a build offering everything, the session says so', async () => {
    flagsGet.mockRejectedValue(new Error('Forbidden'));
    sessionGet.mockResolvedValue({ data: { valid: true, type: 'admin', unavailableFeatures: [] } });
    const { result } = renderFlags();
    await waitFor(() => expect(result.current.availabilityKnown).toBe(true));
    expect(result.current.isAvailable('websiteBuilder')).toBe(true);
  });

  it('when neither answer is in, nothing counts as available', async () => {
    flagsGet.mockRejectedValue(new Error('down'));
    sessionGet.mockRejectedValue(new Error('down'));
    const { result } = renderFlags();
    await waitFor(() => expect(sessionGet).toHaveBeenCalled());
    await new Promise((r) => setTimeout(r, 20));
    expect(result.current.availabilityKnown).toBe(false);
    expect(result.current.isAvailable('websiteBuilder')).toBe(false);
  });
});
