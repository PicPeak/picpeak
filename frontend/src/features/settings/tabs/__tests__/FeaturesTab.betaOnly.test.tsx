/**
 * A stable build does not offer the beta-only features (photo editor,
 * website builder): GET /admin/feature-flags lists them in `unavailable`,
 * and the Features tab shows no card for them. Saving the tab never sends
 * them back.
 */
import React from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

vi.mock('react-i18next', async () => {
  const actual = await vi.importActual<typeof import('react-i18next')>('react-i18next');
  return {
    ...actual,
    useTranslation: () => ({ t: (k: string, fb?: unknown) => (typeof fb === 'string' ? fb : k) }),
  };
});

vi.mock('../../../../config/api', () => ({
  api: { get: vi.fn(async () => ({ data: { single_container: false } })) },
}));

vi.mock('../../../../contexts/PermissionsContext', () => ({
  usePermissions: () => ({ hasPermission: () => true, hasAnyPermission: () => true, isLoading: false }),
}));

const server: { response: Record<string, unknown> } = { response: {} };
const update = vi.fn(async (flags: Record<string, boolean>) => ({ ...server.response, ...flags }));
vi.mock('../../../../services/featureFlags.service', () => ({
  featureFlagsService: {
    get: vi.fn(async () => server.response),
    update: (flags: Record<string, boolean>) => update(flags),
  },
}));

import { FeatureFlagsProvider, DEFAULT_FLAGS } from '../../../../contexts/FeatureFlagsContext';
import { FeaturesTab } from '../FeaturesTab';

function renderTab(unavailable: string[] | undefined) {
  server.response = { ...DEFAULT_FLAGS, ...(unavailable ? { unavailable } : {}) };
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <MemoryRouter>
        <FeatureFlagsProvider>
          <FeaturesTab />
        </FeatureFlagsProvider>
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

describe('Features tab and beta-only features', () => {
  beforeEach(() => update.mockClear());

  it('hides the photo editor and website builder cards when the API marks them unavailable', async () => {
    renderTab(['photoEditor', 'websiteBuilder']);
    expect((await screen.findAllByText('PicTransfer')).length).toBeGreaterThan(0);
    await waitFor(() => expect(screen.queryByText('Photo editor')).not.toBeInTheDocument());
    expect(screen.queryByText('Website builder')).not.toBeInTheDocument();
  });

  it('shows both cards on a build that offers them', async () => {
    renderTab([]);
    expect(await screen.findByText('Photo editor')).toBeInTheDocument();
    expect(screen.getByText('Website builder')).toBeInTheDocument();
  });

  it('shows neither card while the build\'s features are not known (no list anywhere)', async () => {
    renderTab(undefined);
    expect((await screen.findAllByText('PicTransfer')).length).toBeGreaterThan(0);
    expect(screen.queryByText('Photo editor')).not.toBeInTheDocument();
    expect(screen.queryByText('Website builder')).not.toBeInTheDocument();
  });

  it('never sends the availability list or the unavailable flags back on save', async () => {
    renderTab(['photoEditor', 'websiteBuilder']);
    await waitFor(() => expect(screen.queryByText('Photo editor')).not.toBeInTheDocument());
    fireEvent.click(screen.getByRole('switch', { name: 'PicTransfer' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Save changes' }));
    await waitFor(() => expect(update).toHaveBeenCalled());
    const sent = update.mock.calls[0][0];
    expect(sent).not.toHaveProperty('unavailable');
    expect(sent).not.toHaveProperty('photoEditor');
    expect(sent).not.toHaveProperty('websiteBuilder');
    expect(sent.transfers).toBe(true);
  });
});
