import { api } from '../../config/api';
import type { NormalizedRect } from './layoutGeometry';

export type AlbumDraftFormatShape = 'landscape' | 'square' | 'portrait';

export interface AlbumDraftFormatSpec {
  shape: AlbumDraftFormatShape;
  spreadRatio: number;
  label: string;
  widthCm?: number;
  heightCm?: number;
  linkedOfferId?: string;
}

export interface AlbumDraftSlot {
  photoId: number;
  focusX: number;
  focusY: number;
  sourceVersion?: string | null;
  warnings?: string[];
  available?: boolean;
}

export interface AlbumDraftSpread {
  id: string;
  chapter: string | null;
  layout: string;
  rects: NormalizedRect[];
  slots: AlbumDraftSlot[];
}

export interface AlbumDraftGeneratorReport {
  strategy: string;
  inputCount: number;
  eligibleCount: number;
  selectedCount: number;
  requestedCount: number;
  mustUseCount: number;
  excludedCount: number;
  missingCaptureTimes: number;
  mixedOffsets: boolean;
  identicalCaptureTimes: boolean;
  sampling: 'capture_time' | 'photo_order';
  fallbackReason: string | null;
  diagnostics?: {
    missingCaptureTimes: number;
    mixedOffsets: boolean;
    wallNaiveCount: number;
    wallOffsetCount: number;
    legacyCapturedAtCount: number;
  };
  layout?: {
    spreadCount: number;
    placedPhotoCount: number;
    dynamicPackedCount: number;
    maxCropObserved: number;
    warningCount: number;
    warnings: Array<{ spreadId: string; photoId: number; code: string }>;
  };
}

export interface AlbumDraftRevision {
  id: string;
  draftId: string;
  revisionNumber: number;
  parentRevisionId: string | null;
  sourceKind: 'generated' | 'manual_edit' | 'reflow';
  strategy: string;
  formatSpec: AlbumDraftFormatSpec;
  spreads: AlbumDraftSpread[];
  coverPhotoId: number | null;
  coverCrop: { focusX: number; focusY: number };
  sourceManifestSha256: string;
  designSha256: string;
  generatorReport: AlbumDraftGeneratorReport | null;
  isFrozen: boolean;
  createdAt: string;
}

export interface AlbumDraftRevisionSummary {
  id: string;
  revisionNumber: number;
  parentRevisionId: string | null;
  sourceKind: 'generated' | 'manual_edit' | 'reflow';
  strategy: string;
  spreadCount: number;
  photoCount: number;
  isFrozen: boolean;
  isCurrent: boolean;
  isPublished: boolean;
  hasApproval: boolean;
  designSha256: string;
  createdAt: string;
}

export interface AlbumDraftJob {
  id: string;
  draftId: string;
  eventId: number;
  status: 'queued' | 'running' | 'completed' | 'failed' | 'cancelled';
  strategy: string;
  attempts: number;
  resultRevisionId: string | null;
  durationMs: number | null;
  error: string | null;
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
}

export interface AlbumDraftApproval {
  id: string;
  draftId: string;
  revisionId: string;
  designSha256: string;
  sourceManifestSha256: string;
  approvalSha256: string;
  actorType: 'client' | 'customer';
  actorName: string | null;
  notes: string | null;
  approvedAt: string;
  status: 'fresh' | 'stale';
  staleReason: string | null;
}

export interface AlbumDraftComment {
  id: string;
  draftId: string;
  revisionId: string;
  spreadId: string | null;
  authorType: 'client' | 'customer' | 'admin';
  authorName: string | null;
  body: string;
  resolvedAt: string | null;
  createdAt: string;
}

export interface AlbumDraftListItem {
  id: string;
  eventId: number;
  title: string;
  linkedOfferId: string | null;
  currentRevisionId: string | null;
  currentRevisionNumber: number | null;
  spreadCount: number;
  photoCount: number;
  publishedRevisionId: string | null;
  publishedAt: string | null;
  approvalStatus: 'none' | 'approved' | 'stale';
  activeJob: AlbumDraftJob | null;
  updatedAt: string;
  createdAt: string;
}

export interface AlbumDraftDetailResponse {
  draft: {
    id: string;
    eventId: number;
    title: string;
    linkedOfferId: string | null;
    currentRevisionId: string | null;
    publishedRevisionId: string | null;
    publishedAt: string | null;
    mustUsePhotoIds: number[];
    excludedPhotoIds: number[];
    approvalStatus: 'none' | 'approved' | 'stale';
    createdAt: string;
    updatedAt: string;
  };
  currentRevision: AlbumDraftRevision | null;
  preflight: {
    fresh: boolean;
    missingPhotoIds: number[];
    changedPhotoIds: number[];
    warningCount: number;
    warnings: Array<{ spreadId: string; photoId: number; code: string }>;
  } | null;
  publishedFreshness: {
    fresh: boolean;
    missingPhotoIds: number[];
    changedPhotoIds: number[];
  } | null;
  revisions: AlbumDraftRevisionSummary[];
  latestJob: AlbumDraftJob | null;
  jobs: AlbumDraftJob[];
  approvals: AlbumDraftApproval[];
  comments: AlbumDraftComment[];
  eligiblePhotoCount: number;
  availablePhotos: Array<{
    id: number;
    filename: string;
    width: number | null;
    height: number | null;
    capturedAtWall: string | null;
    capturedAt: string | null;
    favoriteCount: number;
    categoryName: string | null;
  }>;
  linkedOffers: Array<{ id: string; name: string; status: string }>;
}

export interface ClientAlbumDraft {
  id: string;
  title: string;
  revisionId: string;
  revisionNumber: number;
  designSha256: string;
  sourceManifestSha256: string;
  formatSpec: AlbumDraftFormatSpec;
  coverPhotoId: number | null;
  coverCrop: { focusX: number; focusY: number };
  spreads: AlbumDraftSpread[];
  fresh: boolean;
  missingPhotoCount: number;
  changedPhotoCount: number;
  approvalStatus: 'none' | 'approved' | 'stale';
  latestApproval: {
    id: string;
    approvedAt: string;
    status: 'fresh' | 'stale';
    staleReason: string | null;
    actorName: string | null;
  } | null;
  publishedAt: string | null;
  comments: AlbumDraftComment[];
  readOnly: boolean;
}

export const albumDraftsApi = {
  listForEvent: (eventId: number) =>
    api.get<{
      eligiblePhotoCount: number;
      linkedOffers: Array<{ id: string; name: string; status: string }>;
      drafts: AlbumDraftListItem[];
    }>(`/admin/album-drafts/events/${eventId}`).then((r) => r.data),

  create: (eventId: number, payload: { title: string; linkedOfferId?: string | null; formatPreset?: AlbumDraftFormatShape }) =>
    api.post<AlbumDraftDetailResponse>(`/admin/album-drafts/events/${eventId}`, payload).then((r) => r.data),

  get: (eventId: number, draftId: string) =>
    api.get<AlbumDraftDetailResponse>(`/admin/album-drafts/events/${eventId}/${draftId}`).then((r) => r.data),

  remove: (eventId: number, draftId: string) =>
    api.delete<{ deleted: true }>(`/admin/album-drafts/events/${eventId}/${draftId}`).then((r) => r.data),

  generate: (
    eventId: number,
    draftId: string,
    payload: {
      targetPhotos: number;
      photosPerSpread?: number;
      linkedOfferId?: string | null;
      formatSpec?: AlbumDraftFormatSpec;
      mustUsePhotoIds?: number[];
      excludedPhotoIds?: number[];
      seedFromFavorites?: boolean;
      groupByCategory?: boolean;
    },
  ) => api.post<{ job: AlbumDraftJob; deduplicated: boolean }>(`/admin/album-drafts/events/${eventId}/${draftId}/generate`, payload).then((r) => r.data),

  getJob: (eventId: number, draftId: string, jobId: string) =>
    api.get<{ job: AlbumDraftJob }>(`/admin/album-drafts/events/${eventId}/${draftId}/jobs/${jobId}`).then((r) => r.data),

  cancelJob: (eventId: number, draftId: string, jobId: string) =>
    api.post<{ job: AlbumDraftJob }>(`/admin/album-drafts/events/${eventId}/${draftId}/jobs/${jobId}/cancel`).then((r) => r.data),

  saveRevision: (
    eventId: number,
    draftId: string,
    payload: {
      expectedRevisionNumber: number;
      mutationId: string;
      title?: string;
      spreads: AlbumDraftSpread[];
      coverPhotoId?: number | null;
      coverCrop?: { focusX: number; focusY: number };
      formatSpec?: AlbumDraftFormatSpec;
    },
  ) => api.post<{ revision: AlbumDraftRevision; idempotentReplay: boolean }>(`/admin/album-drafts/events/${eventId}/${draftId}/revisions`, payload).then((r) => r.data),

  reflow: (eventId: number, draftId: string, revisionId: string, targetFormatSpec: AlbumDraftFormatSpec) =>
    api.post<{ revision: AlbumDraftRevision }>(`/admin/album-drafts/events/${eventId}/${draftId}/revisions/${revisionId}/reflow`, { targetFormatSpec }).then((r) => r.data),

  activateRevision: (eventId: number, draftId: string, revisionId: string) =>
    api.post<AlbumDraftDetailResponse>(`/admin/album-drafts/events/${eventId}/${draftId}/revisions/${revisionId}/activate`).then((r) => r.data),

  publish: (eventId: number, draftId: string, revisionId: string) =>
    api.post<AlbumDraftDetailResponse>(`/admin/album-drafts/events/${eventId}/${draftId}/revisions/${revisionId}/publish`).then((r) => r.data),

  unpublish: (eventId: number, draftId: string) =>
    api.post<AlbumDraftDetailResponse>(`/admin/album-drafts/events/${eventId}/${draftId}/unpublish`).then((r) => r.data),

  resolveComment: (eventId: number, draftId: string, commentId: string, resolved: boolean) =>
    api.patch<{ comment: AlbumDraftComment }>(`/admin/album-drafts/events/${eventId}/${draftId}/comments/${commentId}`, { resolved }).then((r) => r.data),

  // Authenticated gallery client routes (uses existing watermarked gallery media routes for images).
  clientList: (slug: string) =>
    api.get<{ drafts: ClientAlbumDraft[] }>(`/gallery/${encodeURIComponent(slug)}/album-drafts`).then((r) => r.data.drafts),

  clientComment: (slug: string, draftId: string, payload: { revisionId: string; spreadId?: string | null; body: string; authorName?: string }) =>
    api.post<{ comment: AlbumDraftComment }>(`/gallery/${encodeURIComponent(slug)}/album-drafts/${draftId}/comments`, payload).then((r) => r.data.comment),

  clientApprove: (
    slug: string,
    draftId: string,
    payload: { revisionId: string; designSha256: string; sourceManifestSha256: string; name?: string; notes?: string },
  ) => api.post<{ approval: AlbumDraftApproval }>(`/gallery/${encodeURIComponent(slug)}/album-drafts/${draftId}/approve`, payload).then((r) => r.data.approval),
};
