/**
 * The first-run "How will you use PicPeak?" step does not offer features the
 * build does not have (beta-only features on a stable build), and does not
 * send them with the selection.
 */
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { SetupPage } from '../SetupPage';
import { featureFlagsService } from '../../services/featureFlags.service';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
  initReactI18next: { type: '3rdParty', init: () => {} },
}));
vi.mock('../../contexts', () => ({ useAdminAuth: () => ({ login: vi.fn() }) }));
vi.mock('../../services/setup.service', () => ({ setupService: {
  getSetupStatus: vi.fn().mockResolvedValue({ needsAdmin: true }),
  verifyToken: vi.fn().mockResolvedValue({}),
  createInitialAdmin: vi.fn().mockResolvedValue({ user: {
    id: 1, username: 'owner', email: 'owner@example.test', role: { name: 'super_admin' },
  } }),
  completeSetup: vi.fn().mockResolvedValue({}),
} }));
vi.mock('../../services/settings.service', () => ({ settingsService: {
  getSettingsByType: vi.fn().mockResolvedValue({}),
} }));
vi.mock('../../services/featureFlags.service', () => ({ featureFlagsService: {
  get: vi.fn(),
  update: vi.fn().mockResolvedValue({}),
} }));
vi.mock('../../services/productUsage.service', () => ({ productUsageService: {
  status: vi.fn().mockResolvedValue({ status: 'disabled' }), enable: vi.fn(), promptSeen: vi.fn().mockResolvedValue({}),
} }));
vi.mock('../../components/admin/PicpeakBackupCard', () => ({ PicpeakRestoreCard: () => null }));
vi.mock('../../components/admin/SetupEventTypesStep', () => ({ SetupEventTypesStep: () => <p>event types step</p> }));
vi.mock('../../components/admin/SetupConfigStep', () => ({ SetupConfigStep: () => null }));

beforeEach(() => vi.clearAllMocks());
afterEach(cleanup);

async function reachUsageStep(unavailable: string[]) {
  vi.mocked(featureFlagsService.get).mockResolvedValue({ unavailable } as never);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(<QueryClientProvider client={client}><MemoryRouter><SetupPage /></MemoryRouter></QueryClientProvider>);
  fireEvent.change(await screen.findByLabelText('setup.tokenLabel'), { target: { value: 'test-token' } });
  fireEvent.click(screen.getByRole('button', { name: 'setup.continue' }));
  fireEvent.change(await screen.findByLabelText('setup.emailLabel'), { target: { value: 'owner@example.test' } });
  fireEvent.change(screen.getByLabelText('setup.passwordLabel'), { target: { value: 'Review-test-password1' } });
  fireEvent.change(screen.getByLabelText('setup.confirmLabel'), { target: { value: 'Review-test-password1' } });
  fireEvent.click(screen.getByRole('button', { name: 'setup.submit' }));
  await screen.findByText('settings.features.quotes.title');
}

it('does not offer or send the website builder when the build does not have it', async () => {
  await reachUsageStep(['photoEditor', 'websiteBuilder']);
  await waitFor(() => expect(featureFlagsService.get).toHaveBeenCalled());
  await waitFor(() => expect(screen.queryByText('settings.features.websiteBuilder.title')).not.toBeInTheDocument());
  expect(screen.queryByText('setup.usageGroupWebsite')).not.toBeInTheDocument();
  fireEvent.click(screen.getByText('settings.features.quotes.title'));
  fireEvent.click(screen.getByRole('button', { name: 'setup.finish' }));
  await waitFor(() => expect(featureFlagsService.update).toHaveBeenCalled());
  const sent = vi.mocked(featureFlagsService.update).mock.calls[0][0];
  expect(sent).not.toHaveProperty('websiteBuilder');
  expect(sent.quotes).toBe(true);
});

it('offers it on a build that has it', async () => {
  await reachUsageStep([]);
  expect(await screen.findByText('settings.features.websiteBuilder.title')).toBeInTheDocument();
});
