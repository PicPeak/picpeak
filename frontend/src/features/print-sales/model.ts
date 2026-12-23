import { api } from '../../config/api';
import type { Choice, Product } from '../album-products/model';
export type Crop = { x: number; y: number; width: number; height: number };
export type Edges = { top: number; right: number; bottom: number; left: number };
export type ColourSpace = 'srgb' | 'adobe-rgb-1998' | 'display-p3' | 'prophoto-rgb';
export type Output = { format: 'jpeg'; colourSpace: ColourSpace; quality?: number; chromaSubsampling?: '4:4:4' | '4:2:0' }
  | { format: 'png'; colourSpace: ColourSpace; compressionLevel?: number }
  | { format: 'tiff'; colourSpace: ColourSpace; compression?: 'lzw' | 'deflate' | 'none' };
export interface DeliveryZone { id: string; name: string; countries: string[]; cataloguePresetId: number | null }
export interface ManualLab { id: string; name: string; instructions: string; active: boolean }
export interface Profile {
  cataloguePresetId: number;
  definition: {
    id: string; revision: number; enabled: boolean; labReference: string; supplierName?: string; instructions?: string;
    manualLabId?: string | null;
    selection: { productId: string; productVersion: string; values: Record<string, string[]> };
    manufacturing: { capability: 'single-photo-rectangle'; trimMm: { width: number; height: number };
      bleedMm: Edges; safeInsetMm: Edges; resolution: { targetDpi: number; minimumDpi: number };
      output: Output; background?: string; fitModes: ('cover' | 'contain')[] };
  };
}
export interface Settings {
  revision: number; profiles: Profile[]; countries: string[]; policy: string; shippingPresetId: number | null;
  shippingZones?: DeliveryZone[];
  manualLabs?: ManualLab[];
  products?: Product[]; presets?: { id: number; name: string; product_id: string | null; currency: string; vat_code?: string | null }[];
}
export interface Variant {
  id: string; version: string; selection: Choice; artwork: { widthMm: number; heightMm: number };
  trimMm?: { width: number; height: number }; bleedMm?: Edges;
  fitModes: ('cover' | 'contain')[]; background?: string; currency: string; unitPriceMinor: number;
}
export interface CartItem { photoId: number; profileId: string; quantity: number; crop: Crop; fit: 'cover' | 'contain' }
export interface Delivery { name: string; line1: string; line2: string; city: string; region: string; postalCode: string; country: string }
export interface Order {
  id: string; status: string; renderStatus: string; invoiceId: number | null; snapshotHash: string; artworkVersion: string | null; expiresAt: string;
  currency: string; totalMinor: number; netMinor: number; vatMinor: number; delivery?: Delivery; policy: string;
  buyerEmail?: string; acceptedAt: string | null; reviewedAt: string | null; submittedAt: string | null; dispatchedAt: string | null;
  supplierReference?: string | null; tracking: string | null; needsAttention: boolean; purgedAt: string | null;
  items?: { profileId: string; photoId: number; filename: string; quantity: number; crop: Crop; fit: 'cover' | 'contain'; selection: Choice;
    artwork?: { widthMm: number; heightMm: number }; background?: string; unitPriceMinor: number }[];
}
export interface Preparation {
  stage: 'queued' | 'capturing' | 'rendering' | 'packaging' | 'ready' | 'failed' | 'expired';
  completed: number; total: number; percent: number;
}
export interface Quote extends Order { preparation: Preparation }
export interface ActionResult extends Order { repair?: 'healthy' | 'queued' }
export interface LabSecretStatus {
  outboundConfigured: boolean;
  webhookConfigured: boolean;
  unreadable: boolean;
  missingEnvVars: string[];
}
export interface LabCapabilities {
  contractVersion: string;
  mode: 'test' | 'live';
  providerLabel: string;
  connectorVersion?: string;
  capabilities: {
    quote?: boolean;
    cancel?: boolean;
    statusPoll?: boolean;
    maxArtworkBytes?: number;
    formats?: string[];
    colourSpaces?: string[];
    addressFields?: string[];
    requireSignedArtworkFetch?: boolean;
  };
  webhookEvents?: string[];
}
export interface LabConnection {
  id: string;
  name: string;
  mode: 'test' | 'live';
  status: 'active' | 'disabled';
  contractVersion: string;
  baseUrl: string;
  secretSource: 'env_ref' | 'encrypted_db';
  secretEnvName: string | null;
  secretStatus: LabSecretStatus;
  capabilities: LabCapabilities | null;
  lastTestedAt: string | null;
  lastTestStatus: string | null;
  lastTestError: string | null;
  lastConformanceVersion: string | null;
  createdByAdminId: number | null;
  createdAt: string;
  updatedAt: string;
  disabledAt: string | null;
}
export interface LabConnectionInput {
  name: string;
  mode?: 'test' | 'live';
  contractVersion?: string;
  baseUrl: string;
  secretSource: 'env_ref' | 'encrypted_db';
  secretEnvName?: string | null;
  outboundSecret?: string;
  webhookSecret?: string;
  expectedUpdatedAt?: string;
}
export interface LabProfileMapping {
  id: string;
  connectionId: string;
  profileId: string;
  profileRevision: number;
  profileVersionHash: string;
  externalProductCode: string;
  externalOptions: Record<string, string | number | boolean>;
  shippingZoneKey: string | null;
  shippingServiceCode: string;
  active: boolean;
  createdAt: string;
  updatedAt: string;
  isStale: boolean;
  staleReason: 'profile_missing' | 'revision_changed' | 'version_changed' | null;
  currentProfileRevision: number | null;
  currentProfileVersionHash: string | null;
  profileEnabled: boolean | null;
  profileLabel: string | null;
}
export interface LabProfileMappingInput {
  profileId: string;
  profileRevision: number;
  profileVersionHash?: string;
  externalProductCode: string;
  externalOptions: Record<string, string | number | boolean>;
  shippingZoneKey: string | null;
  shippingServiceCode: string;
  active: boolean;
}
export interface LabTestResult {
  ok: boolean;
  capabilities: LabCapabilities;
  connection: LabConnection;
}
export const printSales = {
  settings: () => api.get<Settings>('/admin/print-sales/settings').then(r => r.data),
  save: (settings: Settings) => api.put<Settings>('/admin/print-sales/settings', settings).then(r => r.data),
  orders: (offset = 0) => api.get<{ orders: Order[] }>(`/admin/print-sales/orders?offset=${offset}`).then(r => r.data.orders),
  action: (id: string, action: string, details: Record<string, unknown> = {}) =>
    api.post<ActionResult>(`/admin/print-sales/orders/${id}/actions`, { action, ...details }).then(r => r.data),
};
export const printLabConnections = {
  list: () => api.get<{ connections: LabConnection[] }>('/admin/print-sales/connections').then(r => r.data.connections),
  create: (input: LabConnectionInput) => api.post<LabConnection>('/admin/print-sales/connections', input).then(r => r.data),
  update: (id: string, input: LabConnectionInput) => api.put<LabConnection>(`/admin/print-sales/connections/${id}`, input).then(r => r.data),
  disable: (id: string) => api.post<LabConnection>(`/admin/print-sales/connections/${id}/disable`).then(r => r.data),
  reactivate: (id: string) => api.post<LabConnection>(`/admin/print-sales/connections/${id}/reactivate`).then(r => r.data),
  test: (id: string) => api.post<LabTestResult>(`/admin/print-sales/connections/${id}/test`).then(r => r.data),
  mappings: (id: string) => api.get<{ mappings: LabProfileMapping[] }>(`/admin/print-sales/connections/${id}/mappings`).then(r => r.data.mappings),
  saveMapping: (id: string, input: LabProfileMappingInput) => api.put<LabProfileMapping>(`/admin/print-sales/connections/${id}/mappings`, input).then(r => r.data),
  deleteMapping: (id: string, mappingId: string) => api.delete<{ deleted: boolean; id: string }>(`/admin/print-sales/connections/${id}/mappings/${mappingId}`).then(r => r.data),
};
