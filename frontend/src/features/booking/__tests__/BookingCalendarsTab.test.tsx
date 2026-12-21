/**
 * CRM → Bookings → Calendars tab UI tests (#2405).
 */
import React from 'react';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { vi } from 'vitest';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

vi.mock('react-i18next', async () => {
  const actual = await vi.importActual<typeof import('react-i18next')>('react-i18next');
  return {
    ...actual,
    useTranslation: () => ({
      t: (k: string, fb?: unknown, opts?: Record<string, unknown>) => {
        const base = typeof fb === 'string' ? fb : k;
        const vars = (typeof fb === 'object' && fb ? fb : opts) as Record<string, unknown> | undefined;
        return vars ? base.replace(/\{\{(\w+)\}\}/g, (_m, key) => String(vars[key] ?? '')) : base;
      },
      i18n: { language: 'en' },
    }),
  };
});
vi.mock('react-toastify', () => ({ toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() } }));
vi.mock('../../../components/admin/PermissionGate', () => ({
  PermissionGate: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));
vi.mock('../useStudioTime', () => ({
  useStudioTime: () => ({ at: (iso: string) => iso }),
}));

const listCalendars = vi.fn();
const createCalendarConnection = vi.fn();
const updateCalendarConnection = vi.fn();
const refreshCalendarConnection = vi.fn();
const deleteCalendarConnection = vi.fn();
const getOAuthConfig = vi.fn();
const saveOAuthConfig = vi.fn();
const startOAuthConnect = vi.fn();

vi.mock('../../../services/booking.service', async () => {
  const actual = await vi.importActual<typeof import('../../../services/booking.service')>('../../../services/booking.service');
  return {
    ...actual,
    bookingService: {
      ...actual.bookingService,
      listCalendars: (...args: unknown[]) => listCalendars(...args),
      createCalendarConnection: (...args: unknown[]) => createCalendarConnection(...args),
      updateCalendarConnection: (...args: unknown[]) => updateCalendarConnection(...args),
      refreshCalendarConnection: (...args: unknown[]) => refreshCalendarConnection(...args),
      deleteCalendarConnection: (...args: unknown[]) => deleteCalendarConnection(...args),
      getOAuthConfig: (...args: unknown[]) => getOAuthConfig(...args),
      saveOAuthConfig: (...args: unknown[]) => saveOAuthConfig(...args),
      startOAuthConnect: (...args: unknown[]) => startOAuthConnect(...args),
    },
  };
});

import { BookingCalendarsTab } from '../BookingCalendarsTab';

function renderTab(onRedirect = vi.fn()) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return {
    onRedirect,
    ...render(
      <QueryClientProvider client={qc}>
        <BookingCalendarsTab timezone="Europe/Dublin" onRedirect={onRedirect} />
      </QueryClientProvider>,
    ),
  };
}

describe('BookingCalendarsTab', () => {
  beforeEach(() => {
    listCalendars.mockReset();
    createCalendarConnection.mockReset();
    updateCalendarConnection.mockReset();
    refreshCalendarConnection.mockReset();
    deleteCalendarConnection.mockReset();
    getOAuthConfig.mockReset();
    saveOAuthConfig.mockReset();
    startOAuthConnect.mockReset();
    getOAuthConfig.mockResolvedValue({
      google: {
        configured: false,
        viaEnv: false,
        clientId: null,
        redirectUri: 'https://studio.example.com/api/admin/booking/calendars/oauth/google/callback',
      },
      microsoft: {
        configured: false,
        viaEnv: false,
        clientId: null,
        tenantId: 'common',
        redirectUri: 'https://studio.example.com/api/admin/booking/calendars/oauth/microsoft/callback',
      },
    });
  });

  it('renders connected accounts with discovered calendars and lets admins toggle conflict checks', async () => {
    listCalendars.mockResolvedValue([
      {
        id: 1,
        provider: 'caldav',
        name: 'Studio iCloud',
        serverUrl: 'https://caldav.icloud.com/',
        username: 'studio@icloud.com',
        hasCredentials: true,
        allowPrivateNetwork: false,
        enabled: true,
        failClosed: true,
        writeBackMode: 'accepted',
        lastCheckAt: '2026-12-16T21:00:00.000Z',
        lastError: null,
        calendars: [
          {
            id: 10,
            connectionId: 1,
            externalId: 'https://caldav.icloud.com/1/studio/',
            displayName: 'Studio Shoots',
            color: '#2563EB',
            checkConflicts: true,
            writeTarget: true,
            readOnly: false,
          },
          {
            id: 11,
            connectionId: 1,
            externalId: 'https://caldav.icloud.com/1/holidays/',
            displayName: 'Irish Bank Holidays',
            color: null,
            checkConflicts: true,
            writeTarget: false,
            readOnly: true,
          },
        ],
      },
    ]);
    updateCalendarConnection.mockResolvedValue({});

    renderTab();

    expect(await screen.findByText('Studio iCloud')).toBeInTheDocument();
    expect(screen.getByText('Studio Shoots')).toBeInTheDocument();
    expect(screen.getByText('Irish Bank Holidays')).toBeInTheDocument();
    expect(screen.getByText('(read-only)')).toBeInTheDocument();

    const conflictCheckboxes = screen.getAllByLabelText('Check for conflicts');
    await userEvent.click(conflictCheckboxes[1]);

    await waitFor(() => {
      expect(updateCalendarConnection).toHaveBeenCalledWith(1, {
        calendars: [{ id: 11, checkConflicts: false }],
      });
    });
  });

  it('saves Google OAuth credentials and redirects when Connect with Google is clicked', async () => {
    listCalendars.mockResolvedValue([]);
    saveOAuthConfig.mockImplementation(async () => {
      getOAuthConfig.mockResolvedValue({
        google: {
          configured: true,
          viaEnv: false,
          clientId: 'my-google-client',
          redirectUri: 'https://studio.example.com/api/admin/booking/calendars/oauth/google/callback',
        },
      });
      return {
        config: { configured: true, viaEnv: false, clientId: 'my-google-client' },
        providers: {},
      };
    });
    startOAuthConnect.mockResolvedValue({ authUrl: 'https://accounts.google.com/o/oauth2/v2/auth?state=abc' });

    const { onRedirect } = renderTab();
    expect(await screen.findByText('https://studio.example.com/api/admin/booking/calendars/oauth/google/callback')).toBeInTheDocument();

    await userEvent.type(screen.getByLabelText('Client ID'), 'my-google-client');
    await userEvent.type(screen.getByLabelText('Client secret'), 'google-fixture-val');
    await userEvent.click(screen.getByRole('button', { name: 'Save OAuth credentials' }));

    await waitFor(() => {
      expect(saveOAuthConfig).toHaveBeenCalledWith('google', {
        clientId: 'my-google-client',
        clientSecret: 'google-fixture-val',
      });
    });

    const connectBtn = await screen.findByRole('button', { name: /Connect with Google/i });
    await waitFor(() => expect(connectBtn).toBeEnabled());
    await userEvent.click(connectBtn);

    await waitFor(() => {
      expect(startOAuthConnect).toHaveBeenCalledWith('google', {
        name: undefined,
        failClosed: true,
        writeBackMode: 'accepted',
      });
      expect(onRedirect).toHaveBeenCalledWith('https://accounts.google.com/o/oauth2/v2/auth?state=abc');
    });
  });

  it('switches to Microsoft 365 tab, saves tenant credentials, and starts OAuth connect', async () => {
    listCalendars.mockResolvedValue([]);
    saveOAuthConfig.mockImplementation(async () => {
      getOAuthConfig.mockResolvedValue({
        microsoft: {
          configured: true,
          viaEnv: false,
          clientId: 'ms-client-id',
          tenantId: 'contoso.onmicrosoft.com',
          redirectUri: 'https://studio.example.com/api/admin/booking/calendars/oauth/microsoft/callback',
        },
      });
      return {
        config: { configured: true, viaEnv: false, clientId: 'ms-client-id', tenantId: 'contoso.onmicrosoft.com' },
        providers: {},
      };
    });
    startOAuthConnect.mockResolvedValue({ authUrl: 'https://login.microsoftonline.com/contoso/oauth2/v2.0/authorize?state=xyz' });

    const { onRedirect } = renderTab();
    await screen.findByText('Connect a calendar');
    await userEvent.click(screen.getByRole('tab', { name: 'Microsoft 365' }));

    expect(await screen.findByText('https://studio.example.com/api/admin/booking/calendars/oauth/microsoft/callback')).toBeInTheDocument();
    await userEvent.type(screen.getByLabelText('Client ID'), 'ms-client-id');
    await userEvent.type(screen.getByLabelText('Client secret'), 'ms-fixture-val');
    const tenantInput = screen.getByLabelText('Tenant ID (optional)');
    await userEvent.clear(tenantInput);
    await userEvent.type(tenantInput, 'contoso.onmicrosoft.com');
    await userEvent.click(screen.getByRole('button', { name: 'Save OAuth credentials' }));

    await waitFor(() => {
      expect(saveOAuthConfig).toHaveBeenCalledWith('microsoft', {
        clientId: 'ms-client-id',
        clientSecret: 'ms-fixture-val',
        tenantId: 'contoso.onmicrosoft.com',
      });
    });

    const connectBtn = await screen.findByRole('button', { name: /Connect with Microsoft/i });
    await waitFor(() => expect(connectBtn).toBeEnabled());
    await userEvent.click(connectBtn);

    await waitFor(() => {
      expect(onRedirect).toHaveBeenCalledWith('https://login.microsoftonline.com/contoso/oauth2/v2.0/authorize?state=xyz');
    });
  });

  it('switches to iCal URL tab and connects a read-only .ics feed', async () => {
    listCalendars.mockResolvedValue([]);
    createCalendarConnection.mockResolvedValue({ id: 3 });

    renderTab();
    await screen.findByText('Connect a calendar');
    await userEvent.click(screen.getByRole('tab', { name: 'iCal URL' }));

    await userEvent.type(screen.getByLabelText('Label'), 'Proton Personal');
    await userEvent.type(screen.getByLabelText('iCal / webcal feed URL'), 'https://calendar.proton.me/api/calendar/v1/url/token/calendar.ics');
    await userEvent.click(screen.getByRole('button', { name: 'Connect iCal feed' }));

    await waitFor(() => {
      expect(createCalendarConnection).toHaveBeenCalledWith({
        provider: 'ics',
        name: 'Proton Personal',
        serverUrl: 'https://calendar.proton.me/api/calendar/v1/url/token/calendar.ics',
        allowPrivateNetwork: false,
        failClosed: true,
        writeBackMode: 'off',
      });
    });
  });

  it('switches to CalDAV tab, prefills preset URLs, and submits a new CalDAV connection', async () => {
    listCalendars.mockResolvedValue([]);
    createCalendarConnection.mockResolvedValue({ id: 2 });

    renderTab();
    await screen.findByText('Connect a calendar');
    await userEvent.click(screen.getByRole('tab', { name: 'CalDAV' }));

    await userEvent.click(screen.getByRole('button', { name: 'Fastmail' }));
    expect(screen.getByLabelText('CalDAV server or calendar URL')).toHaveValue('https://caldav.fastmail.com/');

    await userEvent.type(screen.getByLabelText('Username'), 'studio@fastmail.com');
    await userEvent.type(screen.getByLabelText('Password / app-specific password'), 'caldav-fixture-input');
    await userEvent.click(screen.getByRole('button', { name: 'Connect & discover calendars' }));

    await waitFor(() => {
      expect(createCalendarConnection).toHaveBeenCalledWith({
        provider: 'caldav',
        name: 'Fastmail',
        serverUrl: 'https://caldav.fastmail.com/',
        username: 'studio@fastmail.com',
        password: 'caldav-fixture-input',
        allowPrivateNetwork: false,
        failClosed: true,
        writeBackMode: 'accepted',
      });
    });
  });
});
