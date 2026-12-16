/**
 * Client booking requests (#2440, part 2).
 * Admin: /api/admin/booking/*. Public booking page: /api/public/booking/*.
 */
import { api } from '../config/api';
import type { FactorValue, PricingFactorsSnapshot } from './quoteCatalog.service';

export type BookingStatus = 'awaiting_payment' | 'pending' | 'accepted' | 'declined' | 'expired';
export type DepositStatus = 'none' | 'open' | 'paid' | 'refunded' | 'refund_failed' | 'expired' | 'review' | 'disputed';

export interface BookingRequest {
  id: number;
  reference: string;
  status: BookingStatus;
  presetId: number | null;
  serviceName: string;
  startsAt: string;
  endsAt: string;
  holdExpiresAt: string;
  name: string;
  email: string;
  phone: string | null;
  company: string | null;
  message: string | null;
  language: string | null;
  pricingFactors: PricingFactorsSnapshot | null;
  estimateLines: Array<{ description: string; totalMinor: number }>;
  estimateMinor: number;
  currency: string;
  decidedAt: string | null;
  declineReason: string | null;
  customerAccountId: number | null;
  projectId: number | null;
  quoteId: number | null;
  createdAt: string | null;
  // Part 3 — deposit and gallery unlock.
  depositMinor: number;
  depositStatus: DepositStatus;
  depositPaidAt: string | null;
  depositInvoiceId: number | null;
  /** How much of the deposit is booked on invoices so far. */
  depositAppliedMinor: number;
  /** What actually came in; null on rows from before it was recorded. */
  depositReceivedMinor: number | null;
  paymentIntentId: string | null;
  galleryUnlock: 'full_payment' | 'deposit' | 'off' | null;
  externalEventSynced?: boolean;
  externalSyncError?: string | null;
  galleries: Array<{ id: number; slug: string; name: string; locked: boolean; canUnlock: boolean }>;
  invoices: Array<{ id: number; number: string | null; status: string; currency: string; totalMinor: number; paidMinor: number }>;
}

export type CalendarProviderId = 'caldav' | 'google' | 'microsoft' | 'ics';
export type OAuthCalendarProviderId = 'google' | 'microsoft';
export type WriteBackMode = 'off' | 'accepted' | 'pending';

export interface OAuthProviderConfig {
  configured: boolean;
  viaEnv: boolean;
  clientId: string | null;
  tenantId?: string;
  redirectUri: string;
}

export interface ExternalCalendar {
  id: number;
  connectionId: number;
  externalId: string;
  displayName: string;
  color: string | null;
  checkConflicts: boolean;
  writeTarget: boolean;
  readOnly: boolean;
}

export interface CalendarConnection {
  id: number;
  provider: CalendarProviderId;
  name: string;
  serverUrl: string | null;
  username: string | null;
  hasCredentials: boolean;
  allowPrivateNetwork: boolean;
  enabled: boolean;
  failClosed: boolean;
  writeBackMode: WriteBackMode;
  lastCheckAt: string | null;
  lastError: string | null;
  calendars: ExternalCalendar[];
}

export interface BookingSettings {
  leadTimeHours: number;
  horizonDays: number;
  slotStepMinutes: number;
  bufferMinutes: number;
  holdHours: number;
  maxOpenRequests: number;
  introText: string | null;
}

export interface BookingBlock {
  id: number;
  startsAt: string;
  endsAt: string;
  note: string | null;
}

/** A pricing factor as the public page sees it (no prices, no zone lists). */
export interface PublicFactor {
  id: number;
  name: string;
  description: string | null;
  inputType: 'number' | 'toggle' | 'choice' | 'zone';
  unitLabel: string | null;
  minValue: number | null;
  maxValue: number | null;
  defaultValue: string | null;
  options: Array<{ id: number; label: string }>;
}

export interface PublicService {
  id: number;
  name: string;
  description: string | null;
  currency: string;
  durationMinutes: number;
  durationFactorId: number | null;
  factors: PublicFactor[];
  /** Asked when sending the request (part 3); null = no deposit. */
  deposit: { type: 'percent' | 'fixed'; percent: number | null; amountMinor: number | null } | null;
}

export interface PublicBookingInfo {
  businessName: string | null;
  defaultLanguage: string | null;
  intro: string | null;
  timezone: string;
  /** Signed by the server; sent back with the request (spam guard). */
  formToken: string;
  leadTimeHours: number;
  horizonDays: number;
  services: PublicService[];
}

export interface PublicEstimate {
  currency: string;
  totalMinor: number;
  lines: Array<{ description: string; totalMinor: number }>;
  unmatched: number[];
  durationMinutes: number;
  depositMinor: number;
}

export interface PublicRequestStatus {
  reference: string;
  status: BookingStatus;
  serviceName: string;
  startsAt: string;
  endsAt: string;
  holdExpiresAt: string;
  estimateMinor: number;
  depositMinor: number;
  depositStatus: DepositStatus;
  currency: string;
  timezone: string;
}

export interface Slot { start: string; end: string }

export interface PublicRequestResult {
  reference: string | null;
  status?: BookingStatus;
  holdExpiresAt?: string;
  estimateMinor?: number;
  depositMinor?: number;
  currency?: string;
  /** Pay the deposit there (part 3). */
  checkoutUrl?: string | null;
  statusToken?: string | null;
}

export const bookingService = {
  // ---- admin ----------------------------------------------------------
  async listRequests(status?: BookingStatus): Promise<BookingRequest[]> {
    const { data } = await api.get<{ requests: BookingRequest[] }>('/admin/booking/requests', { params: status ? { status } : undefined });
    return data.requests;
  },
  async accept(id: number): Promise<BookingRequest> {
    const { data } = await api.post<{ request: BookingRequest }>(`/admin/booking/requests/${id}/accept`);
    return data.request;
  },
  async decline(id: number, reason: string): Promise<BookingRequest> {
    const { data } = await api.post<{ request: BookingRequest }>(`/admin/booking/requests/${id}/decline`, { reason: reason || undefined });
    return data.request;
  },
  /** Write, update or remove the request's external calendar event again (issue 2830). */
  async retryCalendarSync(id: number): Promise<BookingRequest> {
    const { data } = await api.post<{ request: BookingRequest }>(`/admin/booking/requests/${id}/calendar-sync`);
    return data.request;
  },
  async applyDeposit(id: number, invoiceId: number): Promise<BookingRequest> {
    const { data } = await api.post<{ request: BookingRequest }>(`/admin/booking/requests/${id}/apply-deposit`, { invoiceId });
    return data.request;
  },
  /** Whether deposits still wait for a decision (keeps Bookings open with the flag off). */
  async decisionsOpen(): Promise<boolean> {
    const { data } = await api.get('/admin/booking/decisions-open');
    return Boolean(data?.open);
  },
  async unlockGallery(eventId: number): Promise<void> {
    await api.post(`/admin/booking/galleries/${eventId}/unlock`);
  },
  async listBlocks(): Promise<BookingBlock[]> {
    const { data } = await api.get<{ blocks: BookingBlock[] }>('/admin/booking/blocks');
    return data.blocks;
  },
  async createBlock(payload: { startsAt: string; endsAt: string; note?: string }): Promise<BookingBlock> {
    const { data } = await api.post<{ block: BookingBlock }>('/admin/booking/blocks', payload);
    return data.block;
  },
  async deleteBlock(id: number): Promise<void> {
    await api.delete(`/admin/booking/blocks/${id}`);
  },
  async listCalendars(): Promise<CalendarConnection[]> {
    const { data } = await api.get<{ connections: CalendarConnection[] }>('/admin/booking/calendars');
    return data.connections;
  },
  async createCalendarConnection(payload: {
    provider?: CalendarProviderId;
    name: string;
    serverUrl: string;
    username?: string;
    password?: string;
    allowPrivateNetwork?: boolean;
    failClosed?: boolean;
    writeBackMode?: WriteBackMode;
  }): Promise<CalendarConnection> {
    const { data } = await api.post<{ connection: CalendarConnection }>('/admin/booking/calendars', payload);
    return data.connection;
  },
  async updateCalendarConnection(id: number, payload: {
    name?: string;
    enabled?: boolean;
    failClosed?: boolean;
    allowPrivateNetwork?: boolean;
    writeBackMode?: WriteBackMode;
    serverUrl?: string;
    username?: string;
    password?: string;
    calendars?: Array<{ id: number; checkConflicts?: boolean; writeTarget?: boolean }>;
  }): Promise<CalendarConnection> {
    const { data } = await api.put<{ connection: CalendarConnection }>(`/admin/booking/calendars/${id}`, payload);
    return data.connection;
  },
  async refreshCalendarConnection(id: number): Promise<CalendarConnection> {
    const { data } = await api.post<{ connection: CalendarConnection }>(`/admin/booking/calendars/${id}/refresh`);
    return data.connection;
  },
  async deleteCalendarConnection(id: number): Promise<{ removedEvents: number; keptEvents: number }> {
    const { data } = await api.delete<{ removedEvents?: number; keptEvents?: number }>(`/admin/booking/calendars/${id}`);
    return { removedEvents: data?.removedEvents ?? 0, keptEvents: data?.keptEvents ?? 0 };
  },
  async getOAuthConfig(): Promise<Record<string, OAuthProviderConfig>> {
    const { data } = await api.get<{ providers: Record<string, OAuthProviderConfig> }>('/admin/booking/calendars/oauth/config');
    return data.providers || {};
  },
  async saveOAuthConfig(
    provider: OAuthCalendarProviderId,
    payload: { clientId: string; clientSecret?: string; tenantId?: string },
  ): Promise<{ config: OAuthProviderConfig; providers: Record<string, OAuthProviderConfig> }> {
    const { data } = await api.put<{ config: OAuthProviderConfig; providers: Record<string, OAuthProviderConfig> }>(
      `/admin/booking/calendars/oauth/${provider}/config`,
      payload,
    );
    return data;
  },
  async startOAuthConnect(
    provider: OAuthCalendarProviderId,
    payload: { name?: string; failClosed?: boolean; writeBackMode?: WriteBackMode },
  ): Promise<{ authUrl: string }> {
    const { data } = await api.post<{ authUrl: string }>(`/admin/booking/calendars/oauth/${provider}/start`, payload);
    return data;
  },
  async getSettings(): Promise<{ settings: BookingSettings; timezone: string; hasBusinessHours: boolean; depositMinimumsMinor: Record<string, number> }> {
    const { data } = await api.get<{ settings: BookingSettings; timezone: string; hasBusinessHours: boolean; depositMinimumsMinor: Record<string, number> }>('/admin/booking/settings');
    return data;
  },
  async saveSettings(payload: Partial<BookingSettings>): Promise<BookingSettings> {
    const { data } = await api.put<{ settings: BookingSettings }>('/admin/booking/settings', payload);
    return data.settings;
  },

  // ---- public ---------------------------------------------------------
  async publicInfo(): Promise<PublicBookingInfo> {
    const { data } = await api.get<PublicBookingInfo>('/public/booking');
    return data;
  },
  async estimate(serviceId: number, values: Record<string, FactorValue>, language?: string): Promise<PublicEstimate> {
    const { data } = await api.post<PublicEstimate>('/public/booking/estimate', { serviceId, values, language });
    return data;
  },
  async slots(serviceId: number, from: string, to: string, duration?: number | null): Promise<{ timezone: string; durationMinutes: number; slots: Slot[] }> {
    const { data } = await api.get<{ timezone: string; durationMinutes: number; slots: Slot[] }>('/public/booking/slots', {
      params: { serviceId, from, to, ...(duration ? { duration } : {}) },
    });
    return data;
  },
  async sendRequest(payload: {
    serviceId: number; values: Record<string, FactorValue>; start: string; name: string; email: string;
    phone?: string; company?: string; message?: string; language?: string; website?: string; formToken?: string;
  }): Promise<PublicRequestResult> {
    const { data } = await api.post<PublicRequestResult>('/public/booking/requests', payload);
    return data;
  },
  /** `cancelled`: back from a cancelled checkout; the server closes it and frees the slot. */
  async requestStatus(token: string, opts: { cancelled?: boolean } = {}): Promise<PublicRequestStatus> {
    const { data } = await api.get<PublicRequestStatus>(`/public/booking/requests/status/${token}`, {
      params: opts.cancelled ? { cancelled: '1' } : undefined,
    });
    return data;
  },
};
