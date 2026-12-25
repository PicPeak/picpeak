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
export interface LabLineAllocation {
  id?: string;
  orderItemIndex: number;
  quantity: number;
  status: string;
  rawStatus: string | null;
  updatedAt?: string | null;
}
export interface LabExternalOrder {
  id: string;
  submissionId: string;
  connectionId: string;
  externalOrderId: string;
  status: string;
  rawProviderStatus: string | null;
  rawPayloadExcerpt: string | null;
  createdAt: string | null;
  updatedAt: string | null;
  lineAllocations: LabLineAllocation[];
}
export interface LabShipmentItem {
  orderItemIndex: number;
  quantity: number;
}
export interface LabShipment {
  id?: string;
  submissionId?: string;
  externalOrderRef?: string | null;
  externalShipmentId?: string;
  carrier: string;
  trackingNumber: string;
  trackingUrl: string | null;
  status: string;
  shippedAt: string | null;
  deliveredAt: string | null;
  items: LabShipmentItem[];
  updatedAt?: string | null;
}
export interface LabDispatchCoverage {
  expectedTotal: number;
  dispatchedTotal: number;
  failedTotal: number;
  cancelledTotal: number;
  allDispatched: boolean;
  anyDispatched: boolean;
  hasPartialFailure: boolean;
  hasQuantityMismatch: boolean;
  needsAttention: boolean;
  perItem: {
    orderItemIndex: number;
    expectedQuantity: number;
    dispatchedQuantity: number;
    failedQuantity: number;
    cancelledQuantity: number;
  }[];
}
export interface LabQuote {
  id: string;
  orderId: string;
  connectionId: string;
  mode: 'test' | 'live';
  snapshotHash: string;
  artworkVersion: string;
  mappingHash: string;
  recipientHash: string;
  providerQuoteId: string;
  currency: string;
  itemsTotalMinor: number;
  shippingMinor: number;
  taxMinor: number;
  totalMinor: number;
  isEstimate: boolean;
  warnings: string[];
  expiresAt: string | null;
  createdAt: string | null;
}
export interface LabSubmission {
  id: string;
  orderId?: string;
  connectionId: string;
  connectionName?: string | null;
  connectionStatus?: 'active' | 'disabled' | null;
  canCancel?: boolean;
  mode: 'test' | 'live';
  status: string;
  quoteId?: string | null;
  quoteCurrency: string;
  quoteTotalMinor: number;
  providerSubmissionRef: string | null;
  lastError: string | null;
  reconcileAttempts: number;
  nextReconcileAt?: string | null;
  needsAttention: boolean;
  createdAt: string | null;
  submittedAt: string | null;
  acceptedAt: string | null;
  closedAt: string | null;
  externalOrders?: LabExternalOrder[];
  shipments?: LabShipment[];
  dispatchCoverage?: LabDispatchCoverage | null;
}
export interface LabApiFulfilmentSummary {
  latestStatus: string;
  mode: 'test' | 'live';
  connectionStatus: 'active' | 'disabled' | null;
  needsAttention: boolean;
  dispatchCoverage: LabDispatchCoverage;
  submissions: LabSubmission[];
  shipments: LabShipment[];
}
export interface LabOrderDetails {
  quotes: LabQuote[];
  submissions: LabSubmission[];
}
export interface LabCancelResult {
  outcome: 'cancelled' | 'cancel_pending' | 'refused';
  reason: string | null;
  affectedExternalOrders: string[];
  submission: LabSubmission;
}
export interface Order {
  id: string; status: string; renderStatus: string; invoiceId: number | null; snapshotHash: string; artworkVersion: string | null; expiresAt: string;
  currency: string; totalMinor: number; netMinor: number; vatMinor: number; delivery?: Delivery; policy: string;
  buyerEmail?: string; acceptedAt: string | null; reviewedAt: string | null; submittedAt: string | null; dispatchedAt: string | null;
  supplierReference?: string | null; tracking: string | null; needsAttention: boolean; purgedAt: string | null;
  apiFulfilment?: LabApiFulfilmentSummary;
  shipments?: LabShipment[];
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
    artworkPush?: boolean;
  };
  webhookEvents?: string[];
}
export interface LabConnectionOption {
  id: string;
  name: string;
  mode: 'test' | 'live';
  status: 'active' | 'disabled';
}
export interface LabArtworkReissueResult {
  submissionId: string;
  artworkVersion: string;
  expiresAt: string;
  pushedToLab: boolean;
  grants: Array<{
    orderItemIndex: number;
    quantity: number;
    url: string;
    expiresAt: string;
    sha256: string;
    sizeBytes: number;
    mimeType: string;
  }>;
}
export interface LabConnection extends LabConnectionOption {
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
  options: () => api.get<{ connections: LabConnectionOption[] }>('/admin/print-sales/connection-options').then(r => r.data.connections),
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
export const printLabOrders = {
  details: (orderId: string) => api.get<LabOrderDetails>(`/admin/print-sales/orders/${orderId}/lab`).then(r => r.data),
  quote: (orderId: string, connectionId: string) =>
    api.post<LabQuote>(`/admin/print-sales/orders/${orderId}/lab-quote`, { connectionId }).then(r => r.data),
  release: (
    orderId: string,
    payload: {
      connectionId: string;
      mode: 'test' | 'live';
      quoteId: string;
      approvedTotalMinor: number;
      approvedCurrency: string;
      artworkVersion: string;
    },
  ) => api.post<LabSubmission>(`/admin/print-sales/orders/${orderId}/lab-release`, payload).then(r => r.data),
  reconcile: (orderId: string) =>
    api.post<LabSubmission>(`/admin/print-sales/orders/${orderId}/lab-reconcile`).then(r => r.data),
  reissueArtwork: (orderId: string, submissionId?: string) =>
    api.post<LabArtworkReissueResult>(`/admin/print-sales/orders/${orderId}/lab-artwork-reissue`, submissionId ? { submissionId } : {}).then(r => r.data),
  cancel: (orderId: string, payload: { submissionId?: string; reason?: string }) =>
    api.post<LabCancelResult>(`/admin/print-sales/orders/${orderId}/lab-cancel`, payload).then(r => r.data),
  resolve: (orderId: string, payload: { submissionId?: string; note: string }) =>
    api.post<LabSubmission>(`/admin/print-sales/orders/${orderId}/lab-resolve`, payload).then(r => r.data),
};
