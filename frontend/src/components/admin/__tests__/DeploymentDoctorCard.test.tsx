import React from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

let mockCanTestSmtp = true;
vi.mock('../../../contexts/PermissionsContext', () => ({
  usePermissions: () => ({
    hasAnyPermission: () => mockCanTestSmtp,
  }),
}));

vi.mock('../../../hooks/useLocalizedDate', () => ({
  useLocalizedDate: () => ({
    formatDateTime: (iso: string) => iso,
  }),
}));

vi.mock('react-i18next', async () => {
  const actual = await vi.importActual<typeof import('react-i18next')>('react-i18next');
  return {
    ...actual,
    useTranslation: () => ({
      t: (key: string, fallback?: unknown, opts?: Record<string, unknown>) => {
        if (typeof fallback === 'string') {
          return Object.entries(opts || {}).reduce(
            (acc, [k, v]) => acc.replace(new RegExp(`\\{\\{${k}\\}\\}`, 'g'), String(v)),
            fallback,
          );
        }
        return key;
      },
      i18n: { language: 'en' },
    }),
  };
});

const getDoctorReport = vi.fn();
vi.mock('../../../services/systemHealth.service', () => ({
  systemHealthService: {
    getDoctorReport: (...args: unknown[]) => getDoctorReport(...args),
  },
}));

import { DeploymentDoctorCard } from '../DeploymentDoctorCard';

function renderCard() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <DeploymentDoctorCard />
    </QueryClientProvider>,
  );
}

const SAMPLE_REPORT = {
  status: 'warn' as const,
  mode: 'compose' as const,
  timestamp: '2026-12-28T10:00:00.000Z',
  runtime: { platform: 'linux', arch: 'x64', nodeVersion: 'v22.0.0' },
  summary: { pass: 1, warn: 1, fail: 0, skip: 1 },
  checks: [
    {
      id: 'database',
      label: 'Database',
      status: 'pass' as const,
      summary: 'Connected to PostgreSQL in 2ms.',
      remediation: 'Should not render on pass',
    },
    {
      id: 'proxy_and_cookies',
      label: 'Reverse Proxy & Cookies',
      status: 'warn' as const,
      summary: 'TRUST_PROXY is unset behind HTTPS.',
      remediation: 'Set TRUST_PROXY=1 in your environment.',
    },
    {
      id: 'redis',
      label: 'Redis',
      status: 'skip' as const,
      summary: 'Redis is not configured.',
      remediation: 'Optional: configure REDIS_HOST for multi-replica caching.',
    },
  ],
};

beforeEach(() => {
  mockCanTestSmtp = true;
  getDoctorReport.mockReset();
  getDoctorReport.mockResolvedValue(SAMPLE_REPORT);
});

describe('DeploymentDoctorCard', () => {
  it('does not auto-run on mount and executes read-only diagnostics on click', async () => {
    renderCard();

    expect(getDoctorReport).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: /Run diagnostics/i }));
    await waitFor(() => expect(getDoctorReport).toHaveBeenCalledWith({ testSmtp: false }));

    expect(await screen.findByText('Database')).toBeTruthy();
    expect(screen.getByText('Connected to PostgreSQL in 2ms.')).toBeTruthy();
    expect(screen.queryByText('Should not render on pass')).toBeNull();
    expect(screen.getByText('Set TRUST_PROXY=1 in your environment.')).toBeTruthy();
    expect(screen.getByText('Optional: configure REDIS_HOST for multi-replica caching.')).toBeTruthy();
  });

  it('triggers active SMTP test when permitted and hides the SMTP button when unpermitted', async () => {
    const { unmount } = renderCard();

    const smtpBtn = screen.getByRole('button', { name: /Include SMTP test/i });
    fireEvent.click(smtpBtn);
    await waitFor(() => expect(getDoctorReport).toHaveBeenCalledWith({ testSmtp: true }));

    unmount();
    mockCanTestSmtp = false;
    renderCard();
    expect(screen.queryByRole('button', { name: /Include SMTP test/i })).toBeNull();
  });

  it('displays an alert when diagnostics fail to load', async () => {
    getDoctorReport.mockRejectedValueOnce(new Error('Network error'));
    renderCard();

    fireEvent.click(screen.getByRole('button', { name: /Run diagnostics/i }));
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain('Could not load deployment diagnostics');
  });
});
