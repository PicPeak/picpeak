/**
 * Admin → System health. Surfaces background failures (v1: stuck/failed
 * outbound emails) so they don't sit unnoticed, with retry/dismiss.
 *
 * #1262 added `waitingEmails` and `processor`: a queue nobody is working
 * produces no failures at all, so "no failures" was not the same claim as
 * "everything went out".
 */
import { api } from '../config/api';
import { getApiBaseUrl } from '../utils/url';
import type { BackupVerificationSummary } from './backupVerification.service';

export interface StuckEmail {
  id: number;
  /** null when the caller lacks customers.view. */
  recipientEmail: string | null;
  emailType: string;
  status: 'pending' | 'failed';
  retryCount: number;
  errorMessage: string | null;
  createdAt: string;
}

/** What the queue processor last did — the difference between "idle" and "dead". */
export interface EmailProcessorStatus {
  started: boolean;
  lastRunAt: string | null;
  lastResult: { processed: number; sent: number; failed: number } | null;
  lastError: string | null;
  /** Set for a mail network-policy refusal (MAIL_HOST_FORBIDDEN, …). */
  lastErrorCode?: string | null;
}

export interface SystemHealthFailures {
  /** Backup-store authenticity, not merely a completed run or unkeyed digest. */
  backupAuthentication?: {
    /** `reason`, on `invalid` only: names the key file and the fix, never the key. */
    signingKey: { ready: boolean; source: 'env' | 'file' | 'missing' | 'invalid'; keyId: string | null; reason?: string };
    /** `legacy`: intact, but written before manifests were authenticated. */
    latestManifest: { authenticated: boolean; keyId?: string; state?: string };
  };
  /** Backup restore test summary; null while `backupRestoreTest` is off. */
  backupVerification?: BackupVerificationSummary | null;
  stuckEmails: StuckEmail[];
  /** Due, under the retry cap, and still unsent — nobody picked them up. */
  waitingEmails: StuckEmail[];
  processor: EmailProcessorStatus;
  /** The pending queue was larger than the endpoint reads — an empty
   *  `waitingEmails` then means "nothing found yet", not "nothing". */
  scanTruncated?: boolean;
  counts: { stuckEmails: number; waitingEmails: number; pendingScanned?: number };
  /** Customer documents (#1444): uploads waiting for a review, and rejected ones. */
  customerDocuments?: {
    pending: number;
    rejected: number;
    /** Last 24 hours (#1444). */
    abuse?: { forbiddenAccess: number; quotaExceeded: number; rateLimited: number; customersOverThreshold: number };
    /** clamd (#1444). lastError is a category (timeout, refused, …), never the host. */
    scanner?: {
      configured: boolean; reachable: boolean; lastSuccessAt: string | null;
      lastError: string | null; lastErrorAt?: string | null;
    };
  };
  /** Where the key for signing evidence comes from (#1446) — never the key itself. */
  evidenceKey?: {
    source: 'env' | 'file' | 'none' | 'unreadable';
    keyId: string | null;
    /** A key OTHER than the current one that stored evidence was written under. */
    storedKeyId?: string | null;
    /** null when nothing is stored yet; false when any value is under another key. */
    matchesStored?: boolean | null;
    /** Encrypted values counted, across every evidence column. */
    storedValues?: number;
    /** How many of them the current key can still read. */
    storedValuesUnderCurrentKey?: number;
    /** Key ids the server can still open (#1446 key ring), the current one first. */
    readableKeyIds?: string[];
    /** Values under a key the server no longer has. */
    unreadableValues?: number;
    /** Values under an older key that can still be read — rotation pending. */
    valuesUnderOlderKeys?: number;
    /** Values per key id, including `unreadable` for anything unparseable. */
    storedKeyIds?: Record<string, number>;
    /** True when there was more evidence than this endpoint reads. */
    scanTruncated?: boolean;
  };
  /** Enumeration / replay signals on the signing links, last 24 h (#1446). */
  signingSignals?: {
    since: string;
    /** per_client: addresses may be kept (hashed); global: only overall counts. */
    mode?: 'per_client' | 'global';
    byKind: Record<string, number>;
    alerts: Array<{ hour: string; kind: string; count: number }>;
  } | null;
}

export type DependencyState = 'healthy' | 'degraded' | 'down';

export interface DependencyStatus {
  state: DependencyState;
  since: string;
  lastCheckedAt?: string;
  detail: string | null;
  metrics: Record<string, number | null> | null;
}

export interface CapabilityStatus {
  name: string;
  available: boolean;
  paused: boolean;
  forced: boolean;
  blockedBy: string[];
}

export interface DegradationStatus {
  enforcement: 'observe' | 'enforce';
  forcedOff: string[];
  dependencies: Record<string, DependencyStatus>;
  capabilities: CapabilityStatus[];
  load: { level: number; applied: boolean; throttlePercent: number; resumePercent: number };
}

export type DoctorCheckStatus = 'pass' | 'warn' | 'fail' | 'skip';

export interface DoctorCheck {
  id: string;
  label: string;
  status: DoctorCheckStatus;
  summary: string;
  remediation?: string;
  details?: Record<string, unknown>;
}

export interface DoctorReport {
  status: 'pass' | 'warn' | 'fail';
  timestamp: string;
  mode: 'aio' | 'compose';
  runtime: {
    arch: string;
    platform: string;
    nodeVersion: string;
  };
  summary: {
    pass: number;
    warn: number;
    fail: number;
    skip: number;
  };
  checks: DoctorCheck[];
}

export type SupportBundleComponent = 'runtime' | 'config' | 'health' | 'migrations' | 'logs';

export interface SupportBundle {
  id: string;
  status: 'pending' | 'ready' | 'failed' | 'deleted';
  options: {
    timeWindowHours?: number;
    components?: SupportBundleComponent[];
  };
  sizeBytes: number | null;
  redactionCount: number;
  errorMessage: string | null;
  createdAt: string;
  expiresAt: string;
  downloadedAt: string | null;
  deletedAt: string | null;
  manifestSummary?: {
    schemaVersion: string;
    fileCount: number;
    redactionsByRule: Record<string, number>;
  } | null;
}

export interface SupportBundleListResponse {
  bundles: SupportBundle[];
  metadata: {
    allowedTimeWindowsHours: number[];
    allComponents: SupportBundleComponent[];
    defaultTtlHours: number;
  };
}

export interface SupportBundleEstimate {
  timeWindowHours: number;
  components: SupportBundleComponent[];
  estimatedRawBytes: number;
  estimatedZipBytes: number;
  breakdown: Record<string, number>;
}

export interface SupportBundlePreviewFile {
  name: string;
  sizeBytes: number;
  truncated: boolean;
  content: string;
}

export interface SupportBundleManifest {
  schemaVersion: string;
  correlationId: string;
  generatedAt: string;
  options: {
    timeWindowHours: number;
    components: SupportBundleComponent[];
  };
  files: Array<{ name: string; sizeBytes: number; sha256: string }>;
  redaction: {
    totalRedactions: number;
    byRule: Record<string, number>;
    rulesApplied: Array<{ id: string; description: string }>;
  };
  privacyNotice: string;
}

export interface SupportBundlePreview {
  bundle: SupportBundle;
  manifest: SupportBundleManifest | null;
  files: SupportBundlePreviewFile[];
}

export const systemHealthService = {
  async getStatus(): Promise<DegradationStatus> {
    const { data } = await api.get('/admin/system-health/status');
    return data;
  },

  async getDoctorReport(options?: { testSmtp?: boolean }): Promise<DoctorReport> {
    if (options?.testSmtp) {
      const { data } = await api.post('/admin/system-health/doctor', { testSmtp: true });
      return data.data || data;
    }
    const { data } = await api.get('/admin/system-health/doctor');
    return data.data || data;
  },

  async getFailures(): Promise<SystemHealthFailures> {
    const { data } = await api.get('/admin/system-health/failures');
    return data.data || data;
  },

  async recheckStatus(): Promise<DegradationStatus> {
    const { data } = await api.post('/admin/system-health/status/recheck');
    return data;
  },

  async updateDegradationSettings(
    settings: Partial<Pick<DegradationStatus, 'enforcement' | 'forcedOff'>>
      & { cpuThresholds?: { throttlePercent: number; resumePercent: number } },
  ): Promise<DegradationStatus> {
    const { data } = await api.put('/admin/system-health/status/settings', settings);
    return data;
  },

  async retryEmail(id: number): Promise<void> {
    await api.post(`/admin/system-health/failures/email/${id}/retry`);
  },

  async dismissEmail(id: number): Promise<void> {
    await api.delete(`/admin/system-health/failures/email/${id}`);
  },

  async listSupportBundles(): Promise<SupportBundleListResponse> {
    const { data } = await api.get('/admin/system-health/support-bundles');
    return data;
  },

  async estimateSupportBundle(payload: {
    timeWindowHours: number;
    components: SupportBundleComponent[];
  }): Promise<SupportBundleEstimate> {
    const { data } = await api.post('/admin/system-health/support-bundles/estimate', payload);
    return data.estimate;
  },

  async createSupportBundle(payload: {
    timeWindowHours: number;
    components: SupportBundleComponent[];
  }): Promise<SupportBundle> {
    const { data } = await api.post('/admin/system-health/support-bundles', payload);
    return data.bundle;
  },

  async previewSupportBundle(id: string): Promise<SupportBundlePreview> {
    const { data } = await api.get(`/admin/system-health/support-bundles/${id}/preview`);
    return data;
  },

  getSupportBundleDownloadUrl(id: string): string {
    return `${getApiBaseUrl()}/admin/system-health/support-bundles/${id}/download`;
  },

  async downloadSupportBundle(id: string): Promise<Blob> {
    const { data } = await api.get(`/admin/system-health/support-bundles/${id}/download`, {
      responseType: 'blob',
    });
    return data as Blob;
  },

  async deleteSupportBundle(id: string): Promise<{ deleted: boolean; id: string }> {
    const { data } = await api.delete(`/admin/system-health/support-bundles/${id}`);
    return data;
  },
};
