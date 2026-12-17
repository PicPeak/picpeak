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
    },
  };
});

import { BookingCalendarsTab } from '../BookingCalendarsTab';

function renderTab() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <BookingCalendarsTab timezone="Europe/Dublin" />
    </QueryClientProvider>,
  );
}

describe('BookingCalendarsTab', () => {
  beforeEach(() => {
    listCalendars.mockReset();
    createCalendarConnection.mockReset();
    updateCalendarConnection.mockReset();
    refreshCalendarConnection.mockReset();
    deleteCalendarConnection.mockReset();
  });

  it('renders connected CalDAV accounts with discovered calendars and lets admins toggle conflict checks', async () => {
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

  it('prefills preset URLs and submits a new CalDAV connection', async () => {
    listCalendars.mockResolvedValue([]);
    createCalendarConnection.mockResolvedValue({ id: 2 });

    renderTab();
    await screen.findByText('Connect a CalDAV calendar');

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
