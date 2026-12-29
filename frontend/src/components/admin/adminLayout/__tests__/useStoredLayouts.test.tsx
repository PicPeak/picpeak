import React from 'react';
import { renderHook, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { useStoredLayouts } from '../useStoredLayouts';

const { get } = vi.hoisted(() => ({ get: vi.fn() }));
vi.mock('../../../../contexts', () => ({ useAdminAuth: () => ({ user: { id: 1 } }) }));
vi.mock('../../../../services/adminLayout.service', () => ({ adminLayoutService: { get } }));

// As in App.tsx: a failed query is tried once more unless it says otherwise.
const setup = () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: 1 } } });
  const wrapper = ({ children }: { children: React.ReactNode }) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  );
  return () => renderHook(() => useStoredLayouts(), { wrapper });
};

describe('useStoredLayouts', () => {
  beforeEach(() => { get.mockReset(); });

  it('stops waiting after the first failure', async () => {
    get.mockRejectedValue(new Error('timeout'));
    const { result } = setup()();
    expect(result.current.isPending).toBe(true);
    await waitFor(() => expect(result.current.isPending).toBe(false), { timeout: 500 });
    expect(get).toHaveBeenCalledTimes(1);
    expect(result.current).toMatchObject({ layouts: { own: null, default: null }, isError: true });
  });

  it('asks again on the next page, without going back to waiting', async () => {
    const layouts = { own: { main: [{ id: 'settings' }] }, default: null };
    get.mockRejectedValueOnce(new Error('timeout')).mockResolvedValue(layouts);
    const render = setup();
    const first = render();
    await waitFor(() => expect(first.result.current.isError).toBe(true));
    const next = render();
    expect(next.result.current.isPending).toBe(false);
    await waitFor(() => expect(next.result.current.layouts).toEqual(layouts));
  });
});
