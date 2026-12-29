import { api } from '../config/api';
import { getApiBaseUrl } from '../utils/url';

export interface LicenceOptionChoice {
  key: string;
  label: string;
  description?: string;
  durationDays?: number | null;
}

export interface LicenceOptionGroup {
  id: number;
  slug: string;
  label: string;
  description: string | null;
  selectionMode: 'single' | 'multiple';
  isRequired: boolean;
  sortOrder: number;
  isActive: boolean;
  options: LicenceOptionChoice[];
  createdAt?: string | null;
  updatedAt?: string | null;
}

export interface SelectedLicenceOptionSnapshot {
  groupId?: number;
  groupSlug: string;
  groupLabel: string;
  selectionMode?: 'single' | 'multiple';
  options?: LicenceOptionChoice[];
  labels: string[];
}

export interface LicencePhotoSnapshot {
  id: number | null;
  filename: string;
  originalFilename?: string | null;
}

export type LicenceRequestStatus = 'pending' | 'quoted' | 'accepted' | 'declined' | 'cancelled';

export interface LicenceRequest {
  id: number;
  galleryId: number | null;
  galleryName: string | null;
  gallerySlug: string | null;
  customerAccountId: number | null;
  requesterName: string | null;
  requesterCompany: string | null;
  requesterEmail: string | null;
  photoIds: number[];
  selectedOptions: SelectedLicenceOptionSnapshot[];
  summaryText: string;
  customerNote: string | null;
  status: LicenceRequestStatus;
  quoteId: number | null;
  adminNotes: string | null;
  declinedReason: string | null;
  createdAt: string | null;
  updatedAt: string | null;
}

export type ImageLicenceStatus = 'active' | 'expired' | 'revoked';

export interface ImageLicence {
  id: number;
  licenceNumber: string;
  licenceRequestId: number | null;
  quoteId: number | null;
  galleryId: number | null;
  galleryName: string | null;
  gallerySlug: string | null;
  customerAccountId: number | null;
  renewedFromId: number | null;
  licenseeName: string | null;
  licenseeCompany: string | null;
  licenseeEmail: string | null;
  photos: LicencePhotoSnapshot[];
  scope: SelectedLicenceOptionSnapshot[];
  licenceText: string;
  priceCents: number;
  currency: string;
  startsAt: string | null;
  expiresAt: string | null;
  status: ImageLicenceStatus;
  storedStatus?: ImageLicenceStatus;
  issuedAt: string | null;
  createdAt: string | null;
  updatedAt: string | null;
}

export interface OptionGroupInput {
  label: string;
  slug?: string;
  description?: string | null;
  selectionMode: 'single' | 'multiple';
  isRequired: boolean;
  sortOrder?: number;
  isActive?: boolean;
  options: LicenceOptionChoice[];
}

export interface CreateQuoteForRequestInput {
  priceCents: number;
  currency: string;
  startsAt?: string | null;
  expiresAt?: string | null;
  licenceText?: string | null;
  adminNotes?: string | null;
}

export interface IssueLicenceInput {
  priceCents?: number;
  currency?: string;
  startsAt?: string | null;
  expiresAt?: string | null;
  licenceText?: string | null;
}

export interface RenewLicenceInput {
  priceCents?: number;
  currency?: string;
  startsAt?: string | null;
  expiresAt?: string | null;
  durationDays?: number | null;
  licenceText?: string | null;
}

export interface GalleryLicenceRequestInput {
  photoIds: number[];
  selectedOptions: Array<{ groupSlug: string; optionKeys: string[] }>;
  note?: string;
  requesterName?: string;
  requesterCompany?: string;
  requesterEmail?: string;
}

export const licencesService = {
  // ---- Admin Option Groups ----
  async listOptionGroups(activeOnly = false): Promise<{ groups: LicenceOptionGroup[]; legalDisclaimer: string }> {
    const res = await api.get('/admin/licences/options', {
      params: activeOnly ? { active: 'true' } : undefined,
    });
    return res.data;
  },

  async createOptionGroup(payload: OptionGroupInput): Promise<LicenceOptionGroup> {
    const res = await api.post('/admin/licences/options', payload);
    return res.data.group;
  },

  async updateOptionGroup(id: number, payload: Partial<OptionGroupInput>): Promise<LicenceOptionGroup> {
    const res = await api.put(`/admin/licences/options/${id}`, payload);
    return res.data.group;
  },

  async deleteOptionGroup(id: number): Promise<void> {
    await api.delete(`/admin/licences/options/${id}`);
  },

  // ---- Admin Requests ----
  async listRequests(params?: { status?: string; galleryId?: number }): Promise<LicenceRequest[]> {
    const res = await api.get('/admin/licences/requests', { params });
    return res.data.requests || [];
  },

  async createQuoteForRequest(
    requestId: number,
    payload: CreateQuoteForRequestInput,
  ): Promise<{ request: LicenceRequest; quoteId: number | null; quoteCreated: boolean; quoteWarning?: string }> {
    const res = await api.post(`/admin/licences/requests/${requestId}/quote`, payload);
    return res.data;
  },

  async declineRequest(requestId: number, reason?: string): Promise<LicenceRequest> {
    const res = await api.post(`/admin/licences/requests/${requestId}/decline`, { reason });
    return res.data.request;
  },

  async issueLicenceForRequest(requestId: number, payload: IssueLicenceInput): Promise<ImageLicence> {
    const res = await api.post(`/admin/licences/requests/${requestId}/issue`, payload);
    return res.data.licence;
  },

  // ---- Admin Issued Licences & Renewals ----
  async listLicences(params?: { status?: string; expiringWithinDays?: number; galleryId?: number }): Promise<ImageLicence[]> {
    const res = await api.get('/admin/licences', { params });
    return res.data.licences || [];
  },

  getAdminPdfUrl(licenceId: number): string {
    return `${getApiBaseUrl()}/admin/licences/${licenceId}/pdf`;
  },

  async renewLicence(licenceId: number, payload: RenewLicenceInput): Promise<ImageLicence> {
    const res = await api.post(`/admin/licences/${licenceId}/renew`, payload);
    return res.data.licence;
  },

  // ---- Gallery Visitor / Customer Creator ----
  async getGalleryLicenceOptions(slug: string): Promise<{ groups: LicenceOptionGroup[]; legalDisclaimer: string }> {
    const res = await api.get(`/gallery/${encodeURIComponent(slug)}/licence-options`);
    return res.data;
  },

  async submitGalleryLicenceRequest(slug: string, payload: GalleryLicenceRequestInput): Promise<LicenceRequest> {
    const res = await api.post(`/gallery/${encodeURIComponent(slug)}/licence-requests`, payload);
    return res.data.request;
  },

  // ---- Customer Portal ----
  async listCustomerLicences(): Promise<{ licences: ImageLicence[]; requests: LicenceRequest[] }> {
    const res = await api.get('/customer/licences');
    return {
      licences: res.data.licences || [],
      requests: res.data.requests || [],
    };
  },

  getCustomerPdfUrl(licenceId: number): string {
    return `${getApiBaseUrl()}/customer/licences/${licenceId}/pdf`;
  },
};
