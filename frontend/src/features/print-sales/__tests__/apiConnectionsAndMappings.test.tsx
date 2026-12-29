import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactElement } from 'react';
import { ApiConnectionsSection } from '../ApiConnectionsSection';
import { ProfileMappingsEditor } from '../ProfileMappingsEditor';
import { api } from '../../../config/api';
import type { LabConnection, LabProfileMapping, Profile } from '../model';

vi.mock('react-i18next', async (original) => ({
  ...await original<typeof import('react-i18next')>(),
  useTranslation: () => ({
    t: (_key: string, fallback: string | { defaultValue: string; [k: string]: unknown }) => {
      if (typeof fallback === 'string') return fallback;
      let out = fallback.defaultValue;
      for (const [k, v] of Object.entries(fallback)) {
        if (k !== 'defaultValue') out = out.replace(`{{${k}}}`, String(v));
      }
      return out;
    },
  }),
}));

vi.mock('../../../hooks/useLocalizedDate', () => ({
  useLocalizedDate: () => ({ formatDateTime: (date: string) => `dt:${date}` }),
}));

vi.mock('../../../config/api', () => ({
  api: {
    get: vi.fn(),
    post: vi.fn(),
    put: vi.fn(),
    delete: vi.fn(),
  },
}));

function renderWithQuery(ui: ReactElement) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
  return render(<QueryClientProvider client={client}>{ui}</QueryClientProvider>);
}

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

const sampleProfile: Profile = {
  cataloguePresetId: 10,
  definition: {
    id: 'prof-1',
    revision: 2,
    enabled: true,
    labReference: '10x15 Lustre',
    selection: { productId: 'prod-1', productVersion: 'v1', values: {} },
    manufacturing: {
      capability: 'single-photo-rectangle',
      trimMm: { width: 100, height: 150 },
      bleedMm: { top: 0, right: 0, bottom: 0, left: 0 },
      safeInsetMm: { top: 0, right: 0, bottom: 0, left: 0 },
      resolution: { targetDpi: 300, minimumDpi: 150 },
      output: { format: 'jpeg', colourSpace: 'srgb' },
      fitModes: ['cover'],
    },
  },
};

const testConn: LabConnection = {
  id: '11111111-1111-4111-8111-111111111111',
  name: 'Studio Sandbox',
  mode: 'test',
  status: 'active',
  contractVersion: '1.0',
  baseUrl: 'http://picpeak-lab-connector:8080',
  secretSource: 'env_ref',
  secretEnvName: 'PICPEAK_PRINT_LAB_STUDIO_TEST',
  secretStatus: { outboundConfigured: true, webhookConfigured: true, unreadable: false, missingEnvVars: [] },
  capabilities: null,
  lastTestedAt: null,
  lastTestStatus: null,
  lastTestError: null,
  lastConformanceVersion: null,
  createdByAdminId: 1,
  createdAt: '2026-12-23T09:00:00.000Z',
  updatedAt: '2026-12-23T09:00:00.000Z',
  disabledAt: null,
};

describe('ApiConnectionsSection', () => {
  it('guides test http:// private origins and blocks http:// in live mode', async () => {
    vi.mocked(api.get).mockResolvedValue({ data: { connections: [] } } as any);

    renderWithQuery(
      <ApiConnectionsSection
        enabled
        canView
        canManageConnections
        canManageMappings
        profiles={[sampleProfile]}
      />,
    );

    fireEvent.click(await screen.findByRole('button', { name: 'Add API connection' }));

    // Test mode + http:// LAN/Docker host displays exact INTEGRATION_PRIVATE_ORIGINS snippet
    fireEvent.change(screen.getByLabelText('Connection name'), { target: { value: 'Sandbox Sidecar' } });
    fireEvent.change(screen.getByLabelText('Connector base URL'), { target: { value: 'http://picpeak-lab-connector:8080' } });
    fireEvent.change(screen.getByLabelText('Secret prefix (environment variable prefix)'), { target: { value: 'PICPEAK_PRINT_LAB_STUDIO_TEST' } });

    expect(screen.getByText('INTEGRATION_PRIVATE_ORIGINS=http://picpeak-lab-connector:8080')).toBeInTheDocument();
    expect(screen.getByText('PICPEAK_PRINT_LAB_STUDIO_TEST_OUTBOUND')).toBeInTheDocument();
    expect(screen.getByText('PICPEAK_PRINT_LAB_STUDIO_TEST_WEBHOOK')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Create connection' })).toBeEnabled();

    // Switching to LIVE mode shows guardrail and blocks http:// URL
    fireEvent.click(screen.getByRole('radio', { name: /LIVE \(Billable\)/i }));
    expect(screen.getByText('Live connection guardrail')).toBeInTheDocument();
    expect(screen.getByText(/LIVE mode strictly requires https:\/\//i)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Create LIVE connection' })).toBeDisabled();

    // Updating to https:// enables submit
    fireEvent.change(screen.getByLabelText('Connector base URL'), { target: { value: 'https://connector.studio.example' } });
    expect(screen.getByRole('button', { name: 'Create LIVE connection' })).toBeEnabled();
  });

  it('shows copyable callback values, capabilities summary on test pass, and actionable hint on test failure', async () => {
    vi.mocked(api.get).mockResolvedValue({ data: { connections: [testConn] } } as any);
    vi.mocked(api.post).mockResolvedValueOnce({
      data: {
        ok: true,
        capabilities: {
          contractVersion: '1.0',
          mode: 'test',
          providerLabel: 'Studio Connector',
          capabilities: { quote: true, cancel: true, statusPoll: true, formats: ['jpeg'], colourSpaces: ['srgb'] },
        },
        connection: { ...testConn, lastTestedAt: '2026-12-23T11:00:00.000Z', lastTestStatus: 'ok', lastConformanceVersion: '1.0' },
      },
    } as any);

    renderWithQuery(
      <ApiConnectionsSection
        enabled
        canView
        canManageConnections
        canManageMappings
        profiles={[sampleProfile]}
      />,
    );

    expect(await screen.findByText('11111111-1111-4111-8111-111111111111')).toBeInTheDocument();
    expect(screen.getByText(/\/api\/print-sales\/connectors\/11111111-1111-4111-8111-111111111111\/events/)).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Test (read-only)' }));
    expect(await screen.findByText(/Capability check passed · Studio Connector/)).toBeInTheDocument();
    expect(screen.getByText('Quotes: yes')).toBeInTheDocument();
    expect(screen.getByText('Cancel: yes')).toBeInTheDocument();

    // Failed test surfaces actionable private-origin hint
    vi.mocked(api.post).mockRejectedValueOnce({
      response: { data: { error: 'Private integration origin requires explicit approval in INTEGRATION_PRIVATE_ORIGINS' } },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Test (read-only)' }));
    expect(await screen.findByText(/Add this connector’s exact origin/i)).toBeInTheDocument();
  });
});

describe('ProfileMappingsEditor', () => {
  const existingMapping: LabProfileMapping = {
    id: 'map-1',
    connectionId: testConn.id,
    profileId: 'prof-1',
    profileRevision: 1,
    profileVersionHash: 'abcdef1234567890abcdef1234567890abcdef1234567890abcdef1234567890',
    externalProductCode: 'PRINT-10X15-LUSTRE',
    externalOptions: { paperFinish: 'lustre', borderMm: 0 },
    shippingZoneKey: 'eu-standard',
    shippingServiceCode: 'SHIP-EU-TRACKED',
    active: true,
    createdAt: '2026-12-23T09:00:00.000Z',
    updatedAt: '2026-12-23T09:00:00.000Z',
    isStale: true,
    staleReason: 'revision_changed',
    currentProfileRevision: 2,
    currentProfileVersionHash: '1111111111111111111111111111111111111111111111111111111111111111',
    profileEnabled: true,
    profileLabel: '10x15 Lustre',
  };

  it('renders scannable table options, validates JSON inline, supports preset JSON paste, and confirms delete', async () => {
    vi.mocked(api.get).mockResolvedValue({ data: { mappings: [existingMapping] } } as any);
    vi.mocked(api.delete).mockResolvedValue({ data: { deleted: true, id: 'map-1' } } as any);

    renderWithQuery(
      <ProfileMappingsEditor
        connectionId={testConn.id}
        profiles={[sampleProfile]}
        canManage
      />,
    );

    expect(await screen.findByText('PRINT-10X15-LUSTRE')).toBeInTheDocument();
    expect(screen.getByText('paperFinish=lustre')).toBeInTheDocument();
    expect(screen.getByText('borderMm=0')).toBeInTheDocument();
    expect(screen.getByText('SHIP-EU-TRACKED')).toBeInTheDocument();

    // Inline JSON validation catches invalid options without saving
    fireEvent.change(screen.getByLabelText('External options (JSON object)'), { target: { value: '[1, 2]' } });
    expect(screen.getByText(/must be a JSON object/i)).toBeInTheDocument();

    // Preset JSON paste drawer stays hidden until requested, then loads preset values cleanly
    expect(screen.queryByLabelText('Paste mapping JSON or preset bundle')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Paste JSON preset' }));
    fireEvent.change(screen.getByLabelText('Paste mapping JSON or preset bundle'), {
      target: {
        value: JSON.stringify({
          externalProductCode: 'PRINT-20X30-MATTE',
          externalOptions: { paperFinish: 'matte' },
          shippingZoneKey: 'eu-express',
          shippingServiceCode: 'SHIP-EU-COURIER',
        }),
      },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Parse & load' }));

    expect(screen.getByLabelText('External product code')).toHaveValue('PRINT-20X30-MATTE');
    expect(screen.getByLabelText('Shipping service code')).toHaveValue('SHIP-EU-COURIER');
    expect(screen.getByLabelText('Shipping zone key (blank = default)')).toHaveValue('eu-express');

    // Delete uses two-step confirmation
    fireEvent.click(screen.getByRole('button', { name: 'Delete mapping PRINT-10X15-LUSTRE' }));
    expect(api.delete).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Confirm delete' }));
    await waitFor(() => expect(api.delete).toHaveBeenCalledWith(
      `/admin/print-sales/connections/${testConn.id}/mappings/map-1`,
    ));
  });
});
