import React, { useEffect, useRef, useState } from 'react';
import { useParams, Link } from 'react-router-dom';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import {
  ArrowDown,
  ArrowLeft,
  ArrowLeftRight,
  ArrowUp,
  CheckCircle2,
  History,
  RefreshCw,
  Send,
  Star,
  X,
} from 'lucide-react';
import { toast } from 'react-toastify';
import { Badge, Button, Card, Loading, Notice, useConfirm } from '../../components/common';
import { AdminAuthenticatedImage } from '../../components/admin/AdminAuthenticatedImage';
import { SettingsSaveBar } from '../../components/admin/SettingsSaveBar';
import { useUnsavedChanges } from '../../contexts/UnsavedChangesContext';
import { usePermission } from '../../hooks/usePermission';
import { reorderSpreads, replaceSlotPhoto, swapSlots } from './editing';
import { FORMAT_PRESETS, rectToPercentStyle } from './layoutGeometry';
import {
  albumDraftsApi,
  type AlbumDraftDetailResponse,
  type AlbumDraftFormatShape,
  type AlbumDraftSpread,
} from './model';

function uuidFallback(): string {
  return typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
    ? crypto.randomUUID()
    : `${Date.now()}-${Math.random().toString(16).slice(2)}`;
}

export const AlbumDraftEditorPage: React.FC = () => {
  const { id: eventIdParam, draftId } = useParams<{ id: string; draftId: string }>();
  const eventId = Number(eventIdParam);
  const { t } = useTranslation();
  const qc = useQueryClient();
  const canEdit = usePermission('events.edit');

  const query = useQuery({
    queryKey: ['admin-album-draft', eventId, draftId],
    queryFn: () => albumDraftsApi.get(eventId, draftId!),
    enabled: Number.isInteger(eventId) && eventId > 0 && Boolean(draftId),
  });

  const activeJobId = query.data?.latestJob && (query.data.latestJob.status === 'queued' || query.data.latestJob.status === 'running')
    ? query.data.latestJob.id
    : null;

  const jobPollQuery = useQuery({
    queryKey: ['admin-album-draft-job', eventId, draftId, activeJobId],
    queryFn: () => albumDraftsApi.getJob(eventId, draftId!, activeJobId!),
    enabled: Boolean(activeJobId),
    refetchInterval: (q) => {
      const st = q.state.data?.job?.status;
      return st === 'completed' || st === 'failed' || st === 'cancelled' ? false : 1000;
    },
  });

  useEffect(() => {
    const st = jobPollQuery.data?.job?.status;
    if (st === 'completed' || st === 'failed' || st === 'cancelled') {
      void qc.invalidateQueries({ queryKey: ['admin-album-draft', eventId, draftId] });
      void qc.invalidateQueries({ queryKey: ['admin-album-drafts', eventId] });
    }
  }, [jobPollQuery.data?.job?.status, qc, eventId, draftId]);

  const [spreads, setSpreads] = useState<AlbumDraftSpread[]>([]);
  const [selectedSpreadIdx, setSelectedSpreadIdx] = useState(0);
  const [dirty, setDirty] = useState(false);
  const [showHistory, setShowHistory] = useState(false);
  const [showRegenerate, setShowRegenerate] = useState(false);
  const [regenTarget, setRegenTarget] = useState(80);
  const [regenFormat, setRegenFormat] = useState<AlbumDraftFormatShape>('landscape');
  const [mustUseIds, setMustUseIds] = useState<number[]>([]);
  const [excludedIds, setExcludedIds] = useState<number[]>([]);
  const [rulesDirty, setRulesDirty] = useState(false);
  const [replaceSlotIdx, setReplaceSlotIdx] = useState<number | null>(null);
  const [photoSearch, setPhotoSearch] = useState('');
  const lastDraftVersionRef = useRef<string | null>(null);

  const data = query.data;
  const currentRev = data?.currentRevision || null;

  useEffect(() => {
    if (!data) return;
    if (!dirty && currentRev) {
      setSpreads(currentRev.spreads);
      setRegenFormat(currentRev.formatSpec.shape);
    }
    const versionKey = `${data.draft.id}:${data.draft.updatedAt}`;
    if (!rulesDirty && lastDraftVersionRef.current !== versionKey) {
      lastDraftVersionRef.current = versionKey;
      setMustUseIds(data.draft.mustUsePhotoIds || []);
      setExcludedIds(data.draft.excludedPhotoIds || []);
    }
  }, [data, currentRev, dirty, rulesDirty]);

  const invalidate = () => {
    void qc.invalidateQueries({ queryKey: ['admin-album-drafts', eventId] });
    return qc.invalidateQueries({ queryKey: ['admin-album-draft', eventId, draftId] });
  };

  // Clean again: the effect above puts the saved revision back.
  const discardSpreads = () => { setDirty(false); setReplaceSlotIdx(null); };
  // Must-use / excluded photos save with "Queue new revision", not with the
  // bar, but leaving the page loses them just the same.
  useUnsavedChanges(rulesDirty, () => { lastDraftVersionRef.current = null; setRulesDirty(false); });

  const spreadsRef = useRef(spreads);
  spreadsRef.current = spreads;

  const confirm = useConfirm();
  // Another revision takes the place of the one on screen, edits included.
  const replaceRevision = async (run: () => void) => {
    if (dirty && !(await confirm({
      title: t('settings.saveBar.leaveTitle', 'Discard unsaved changes?'),
      message: t('customers.detail.unsavedDiscarded', 'Your unsaved changes on this page will be discarded.'),
      confirmLabel: t('common.discard', 'Discard'),
      variant: 'warning',
    }))) return;
    run();
  };

  const saveMutation = useMutation({
    mutationFn: (sent: AlbumDraftSpread[]) => albumDraftsApi.saveRevision(eventId, draftId!, {
      expectedRevisionNumber: currentRev?.revisionNumber ?? 0,
      mutationId: uuidFallback(),
      spreads: sent,
      coverPhotoId: currentRev?.coverPhotoId ?? null,
      coverCrop: currentRev?.coverCrop,
      formatSpec: currentRev?.formatSpec,
    }),
    onSuccess: (res, sent) => {
      toast.success(t('albumDrafts.savedRevision', 'Saved as revision #{{num}}', { num: res.revision.revisionNumber }));
      // The saved revision at once, so that the page is clean without waiting
      // for the refetch; not clean if the spreads were edited on meanwhile.
      qc.setQueryData<AlbumDraftDetailResponse>(['admin-album-draft', eventId, draftId], (old) => old && ({
        ...old,
        draft: { ...old.draft, currentRevisionId: res.revision.id },
        currentRevision: res.revision,
      }));
      if (spreadsRef.current === sent) setDirty(false);
      void invalidate();
    },
    onError: (err: any) => {
      toast.error(err?.response?.data?.error || err?.message || t('albumDrafts.saveFailed', 'Could not save revision'));
    },
  });

  const regenMutation = useMutation({
    mutationFn: () => {
      const spec = FORMAT_PRESETS.find((p) => p.shape === regenFormat) || FORMAT_PRESETS[0];
      return albumDraftsApi.generate(eventId, draftId!, {
        targetPhotos: regenTarget,
        photosPerSpread: 3,
        formatSpec: { shape: spec.shape, spreadRatio: spec.spreadRatio, label: spec.label },
        mustUsePhotoIds: mustUseIds,
        excludedPhotoIds: excludedIds,
      });
    },
    onSuccess: () => {
      setShowRegenerate(false);
      setDirty(false);
      setRulesDirty(false);
      toast.success(t('albumDrafts.regenQueued', 'Regeneration queued — prior revisions remain preserved'));
      invalidate();
    },
    onError: (err: any) => {
      toast.error(err?.response?.data?.error || err?.message || t('albumDrafts.regenFailed', 'Could not start regeneration'));
    },
  });

  const reflowMutation = useMutation({
    mutationFn: (shape: AlbumDraftFormatShape) => {
      const spec = FORMAT_PRESETS.find((p) => p.shape === shape) || FORMAT_PRESETS[0];
      return albumDraftsApi.reflow(eventId, draftId!, currentRev!.id, {
        shape: spec.shape,
        spreadRatio: spec.spreadRatio,
        label: spec.label,
      });
    },
    onSuccess: () => {
      setDirty(false);
      toast.success(t('albumDrafts.reflowed', 'Spread layout reflowed into a new revision'));
      invalidate();
    },
    onError: (err: any) => {
      toast.error(err?.response?.data?.error || err?.message || t('albumDrafts.reflowFailed', 'Could not reflow draft'));
    },
  });

  const publishMutation = useMutation({
    mutationFn: () => albumDraftsApi.publish(eventId, draftId!, currentRev!.id),
    onSuccess: () => {
      toast.success(t('albumDrafts.published', 'Draft published for client review'));
      invalidate();
    },
    onError: (err: any) => {
      toast.error(err?.response?.data?.error || err?.message || t('albumDrafts.publishFailed', 'Could not publish draft'));
    },
  });

  const unpublishMutation = useMutation({
    mutationFn: () => albumDraftsApi.unpublish(eventId, draftId!),
    onSuccess: () => {
      toast.success(t('albumDrafts.unpublished', 'Draft withdrawn from client view'));
      invalidate();
    },
    onError: (err: any) => {
      toast.error(err?.response?.data?.error || err?.message || t('albumDrafts.unpublishFailed', 'Could not unpublish draft'));
    },
  });

  const activateMutation = useMutation({
    mutationFn: (revisionId: string) => albumDraftsApi.activateRevision(eventId, draftId!, revisionId),
    onSuccess: () => {
      setDirty(false);
      toast.success(t('albumDrafts.activated', 'Switched active revision'));
      invalidate();
    },
    onError: (err: any) => {
      toast.error(err?.response?.data?.error || err?.message || t('albumDrafts.activateFailed', 'Could not switch revision'));
    },
  });

  const resolveCommentMutation = useMutation({
    mutationFn: ({ commentId, resolved }: { commentId: string; resolved: boolean }) =>
      albumDraftsApi.resolveComment(eventId, draftId!, commentId, resolved),
    onSuccess: () => invalidate(),
  });

  if (query.isLoading) return <Loading />;
  if (!data) {
    return (
      <div className="p-6">
        <Notice tone="warning">{t('albumDrafts.notFound', 'Album draft could not be loaded.')}</Notice>
      </div>
    );
  }

  const activeSpread = spreads[Math.min(selectedSpreadIdx, Math.max(0, spreads.length - 1))] || null;
  const report = currentRev?.generatorReport || null;
  const preflight = data.preflight;
  const isJobRunning = data.latestJob && (data.latestJob.status === 'queued' || data.latestJob.status === 'running');
  const previewUrl = (photoId: number) => `/admin/photos/${eventId}/preview/${photoId}`;
  const isCurrentPublished = Boolean(currentRev && data.draft.publishedRevisionId === currentRev.id);

  const filteredPhotos = (data.availablePhotos || []).filter((p) => {
    const q = photoSearch.trim().toLowerCase();
    if (!q) return true;
    return p.filename.toLowerCase().includes(q) || String(p.id).includes(q);
  }).slice(0, 60);

  return (
    <div className="p-6 space-y-6">
      <div className="flex items-start justify-between gap-4 flex-wrap">
        <div>
          <Link to={`/admin/events/${eventId}`} className="text-sm text-accent hover:underline inline-flex items-center gap-1 mb-2">
            <ArrowLeft className="w-4 h-4" />
            {t('albumDrafts.backToGallery', 'Back to gallery')}
          </Link>
          <h1 className="text-2xl font-bold text-heading flex items-center gap-2 flex-wrap">
            {data.draft.title}
            {currentRev && <Badge tone="neutral">Rev #{currentRev.revisionNumber}</Badge>}
            {data.draft.approvalStatus === 'approved' && <Badge tone="success">{t('albumDrafts.statusApproved', 'Approved')}</Badge>}
            {data.draft.approvalStatus === 'stale' && <Badge tone="danger">{t('albumDrafts.statusStale', 'Approval stale')}</Badge>}
            {isCurrentPublished && data.draft.approvalStatus === 'none' && <Badge tone="info">{t('albumDrafts.statusPublished', 'Published')}</Badge>}
          </h1>
        </div>
        {canEdit && (
          <div className="flex items-center gap-2 flex-wrap">
            <Button size="sm" variant="outline" aria-expanded={showHistory} leftIcon={<History className="w-4 h-4" aria-hidden="true" />} onClick={() => setShowHistory((v) => !v)}>
              {t('albumDrafts.historyButton', 'History ({{count}})', { count: data.revisions.length })}
            </Button>
            <Button size="sm" variant="outline" aria-expanded={showRegenerate} leftIcon={<RefreshCw className="w-4 h-4" aria-hidden="true" />} onClick={() => setShowRegenerate((v) => !v)}>
              {t('albumDrafts.regenerateButton', 'Regenerate')}
            </Button>
            {currentRev && !dirty && !isCurrentPublished && (
              <Button
                size="sm"
                leftIcon={<Send className="w-4 h-4" />}
                isLoading={publishMutation.isPending}
                disabled={preflight ? !preflight.fresh : false}
                onClick={() => publishMutation.mutate()}
              >
                {t('albumDrafts.publishButton', 'Publish for client')}
              </Button>
            )}
            {data.draft.publishedRevisionId && (
              <Button size="sm" variant="outline" isLoading={unpublishMutation.isPending} onClick={() => unpublishMutation.mutate()}>
                {t('albumDrafts.unpublishButton', 'Unpublish')}
              </Button>
            )}
          </div>
        )}
      </div>

      {isJobRunning && (
        <Notice tone="info">
          {t('albumDrafts.jobRunningBanner', 'Generating timestamp-first album draft from gallery metadata…')}
        </Notice>
      )}

      {report && (
        <Notice tone={report.sampling === 'capture_time' && !preflight?.warningCount ? 'info' : 'warning'}>
          <div className="space-y-1 text-sm">
            <p className="font-medium">
              {report.sampling === 'capture_time'
                ? t('albumDrafts.samplingCaptureTime', 'Sampling: Captured timeline ({{selected}} of {{eligible}} eligible photos selected, {{spreads}} spreads).', {
                  selected: report.selectedCount,
                  eligible: report.eligibleCount,
                  spreads: spreads.length,
                })
                : t('albumDrafts.samplingFallback', 'Sampling: Gallery order fallback ({{reason}}). Selected {{selected}} of {{eligible}} eligible photos.', {
                  reason: report.fallbackReason || 'unavailable',
                  selected: report.selectedCount,
                  eligible: report.eligibleCount,
                })}
            </p>
            {(report.diagnostics?.wallNaiveCount ?? 0) > 0 && (
              <p className="text-xs">
                {t('albumDrafts.naiveClockNotice', 'Camera wall-clock timestamps without timezone offsets were kept naive (never assumed to match server timezone).')}
              </p>
            )}
            {preflight && preflight.warningCount > 0 && (
              <p className="text-xs">
                {t('albumDrafts.preflightWarnings', '{{count}} metadata preflight warnings detected (e.g. missing dimensions, crease crossings, or low resolution).', { count: preflight.warningCount })}
              </p>
            )}
            {preflight && !preflight.fresh && (
              <p className="text-xs font-medium">
                {t('albumDrafts.sourcesChanged', 'Source photos changed or became unavailable since this revision was built. Regenerate or replace them before publishing.')}
              </p>
            )}
          </div>
        </Notice>
      )}

      {showRegenerate && (
        <Card padding="md">
          <h2 className="text-base font-semibold text-heading mb-3">{t('albumDrafts.regenerateTitle', 'Regenerate new draft revision')}</h2>
          <p className="text-xs text-soft mb-3">
            {t('albumDrafts.regenerateHelp', 'Regenerating always appends a new revision. Manual edits and approval history remain preserved.')}
          </p>
          <div className="flex items-end gap-3 flex-wrap">
            <label className="text-sm text-body">
              <span className="block mb-1">{t('albumDrafts.targetPhotos', 'Target photos')}</span>
              <input
                type="number"
                min={10}
                max={100}
                value={regenTarget}
                onChange={(e) => setRegenTarget(Math.max(10, Math.min(100, Number(e.target.value) || 80)))}
                className="w-24 rounded-md border border-line bg-panel px-2 py-1.5 text-sm text-heading"
              />
            </label>
            <label className="text-sm text-body">
              <span className="block mb-1">{t('albumDrafts.formatLabel', 'Spread format')}</span>
              <select
                value={regenFormat}
                onChange={(e) => setRegenFormat(e.target.value as AlbumDraftFormatShape)}
                className="rounded-md border border-line bg-panel px-3 py-1.5 text-sm text-heading"
              >
                {FORMAT_PRESETS.map((p) => (
                  <option key={p.shape} value={p.shape}>{p.label}</option>
                ))}
              </select>
            </label>
            <Button size="sm" isLoading={regenMutation.isPending} onClick={() => { void replaceRevision(() => regenMutation.mutate()); }}>
              {t('albumDrafts.queueRegen', 'Queue new revision')}
            </Button>
            <Button size="sm" variant="outline" onClick={() => setShowRegenerate(false)}>
              {t('common.cancel', 'Cancel')}
            </Button>
            <span className="text-xs text-soft">
              {t('albumDrafts.rulesSummary', 'Must-use: {{mustUse}} · Excluded: {{excluded}}', {
                mustUse: mustUseIds.length,
                excluded: excludedIds.length,
              })}
            </span>
          </div>
        </Card>
      )}

      {showHistory && (
        <Card padding="md">
          <h2 className="text-base font-semibold text-heading mb-2">{t('albumDrafts.historyTitle', 'Revision history')}</h2>
          <ul className="divide-y divide-line">
            {data.revisions.map((rev) => (
              <li key={rev.id} className="py-2 flex items-center justify-between gap-2 text-sm flex-wrap">
                <div className="flex items-center gap-2 flex-wrap">
                  <span className="font-medium text-heading">#{rev.revisionNumber}</span>
                  <Badge tone="neutral">{rev.sourceKind}</Badge>
                  <span className="text-soft">{rev.spreadCount} spreads · {rev.photoCount} photos</span>
                  {rev.isCurrent && <Badge tone="info">{t('albumDrafts.revCurrent', 'Active')}</Badge>}
                  {rev.isPublished && <Badge tone="success">{t('albumDrafts.revPublished', 'Published')}</Badge>}
                  {rev.hasApproval && <Badge tone="success">{t('albumDrafts.revApproved', 'Has approval')}</Badge>}
                </div>
                {canEdit && !rev.isCurrent && (
                  <Button size="sm" variant="outline" onClick={() => { void replaceRevision(() => activateMutation.mutate(rev.id)); }}>
                    {t('albumDrafts.restoreRevision', 'Switch to this revision')}
                  </Button>
                )}
              </li>
            ))}
          </ul>
        </Card>
      )}

      {activeSpread && currentRev && (
        <div className="grid grid-cols-1 lg:grid-cols-[240px_minmax(0,1fr)] gap-6">
          <Card padding="sm">
            <div className="flex items-center justify-between mb-2 px-1">
              <span className="text-xs font-semibold uppercase tracking-wide text-soft">{t('albumDrafts.spreadsUnit', 'Spreads')}</span>
              {canEdit && (
                <div className="flex gap-1" role="group" aria-label={t('albumDrafts.formatLabel', 'Spread format')}>
                  {FORMAT_PRESETS.map((p) => {
                    const active = currentRev.formatSpec.shape === p.shape;
                    return (
                      <button
                        key={p.shape}
                        type="button"
                        title={t('albumDrafts.reflowTo', 'Reflow to {{label}}', { label: p.label })}
                        aria-label={t('albumDrafts.reflowTo', 'Reflow to {{label}}', { label: p.label })}
                        aria-pressed={active}
                        disabled={reflowMutation.isPending}
                        onClick={() => { void replaceRevision(() => reflowMutation.mutate(p.shape)); }}
                        className={`min-h-[28px] min-w-[28px] text-xs px-2 py-0.5 rounded border focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent disabled:opacity-50 ${
                          active
                            ? 'border-accent text-accent font-medium'
                            : 'border-line text-soft hover:text-heading'
                        }`}
                      >
                        {p.shape[0].toUpperCase()}
                      </button>
                    );
                  })}
                </div>
              )}
            </div>
            <ul className="space-y-1 max-h-56 lg:max-h-[540px] overflow-y-auto">
              {spreads.map((sp, idx) => (
                <li
                  key={sp.id}
                  className={`flex items-center justify-between gap-1 px-2 py-1 rounded text-sm ${
                    idx === selectedSpreadIdx
                      ? 'bg-subtle text-heading font-medium'
                      : 'text-body hover:bg-subtle'
                  }`}
                >
                  <button
                    type="button"
                    aria-current={idx === selectedSpreadIdx ? 'true' : undefined}
                    onClick={() => {
                      setSelectedSpreadIdx(idx);
                      setReplaceSlotIdx(null);
                    }}
                    className="flex-1 text-left py-1 rounded focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
                  >
                    {t('albumDrafts.spreadLabel', 'Spread {{num}}', { num: idx + 1 })}
                    <span className="text-xs text-soft ml-1 tabular-nums">({sp.slots.length})</span>
                  </button>
                  {canEdit && (
                    <span className="inline-flex gap-0.5 shrink-0">
                      <button
                        type="button"
                        aria-label={t('albumDrafts.moveSpreadUp', 'Move spread {{num}} up', { num: idx + 1 })}
                        disabled={idx === 0}
                        onClick={() => {
                          if (idx === 0) return;
                          setSpreads(reorderSpreads(spreads, idx, idx - 1));
                          setSelectedSpreadIdx(idx - 1);
                          setDirty(true);
                        }}
                        className="p-1.5 rounded text-soft hover:text-heading disabled:opacity-30 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
                      >
                        <ArrowUp className="w-3.5 h-3.5" aria-hidden="true" />
                      </button>
                      <button
                        type="button"
                        aria-label={t('albumDrafts.moveSpreadDown', 'Move spread {{num}} down', { num: idx + 1 })}
                        disabled={idx >= spreads.length - 1}
                        onClick={() => {
                          if (idx >= spreads.length - 1) return;
                          setSpreads(reorderSpreads(spreads, idx, idx + 1));
                          setSelectedSpreadIdx(idx + 1);
                          setDirty(true);
                        }}
                        className="p-1.5 rounded text-soft hover:text-heading disabled:opacity-30 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
                      >
                        <ArrowDown className="w-3.5 h-3.5" aria-hidden="true" />
                      </button>
                    </span>
                  )}
                </li>
              ))}
            </ul>
          </Card>

          <div className="space-y-4">
            <Card padding="md">
              <div className="flex items-center justify-between gap-2 mb-3 flex-wrap">
                <div className="text-sm font-medium text-heading">
                  {t('albumDrafts.spreadLabel', 'Spread {{num}}', { num: selectedSpreadIdx + 1 })} · {currentRev.formatSpec.label}
                </div>
                {canEdit && activeSpread.slots.length >= 2 && (
                  <Button
                    size="sm"
                    variant="outline"
                    leftIcon={<ArrowLeftRight className="w-3.5 h-3.5" />}
                    onClick={() => {
                      const next = spreads.map((sp, i) => (
                        i === selectedSpreadIdx
                          ? { ...sp, slots: swapSlots(sp.slots, 0, 1) }
                          : sp
                      ));
                      setSpreads(next);
                      setDirty(true);
                    }}
                  >
                    {t('albumDrafts.swapFirstTwo', 'Swap first two photos')}
                  </Button>
                )}
              </div>

              <div
                className="relative w-full bg-subtle border border-line overflow-hidden rounded"
                style={{ aspectRatio: String(currentRev.formatSpec.spreadRatio || 2.67) }}
              >
                <div className="pointer-events-none absolute top-0 bottom-0 left-1/2 w-px bg-line opacity-70 z-10" />
                {activeSpread.slots.map((slot, slotIdx) => {
                  const rect = activeSpread.rects[slotIdx];
                  if (!rect) return null;
                  return (
                    <div
                      key={`${activeSpread.id}-${slotIdx}-${slot.photoId}`}
                      className="absolute overflow-hidden bg-panel group"
                      style={rectToPercentStyle(rect)}
                    >
                      <AdminAuthenticatedImage
                        src={previewUrl(slot.photoId)}
                        alt={`Photo ${slot.photoId}`}
                        className="w-full h-full object-cover"
                        style={{ objectPosition: `${slot.focusX * 100}% ${slot.focusY * 100}%` }}
                      />
                      {canEdit && (
                        <button
                          type="button"
                          onClick={() => setReplaceSlotIdx(slotIdx)}
                          aria-label={t('albumDrafts.pickReplacement', 'Replace photo in slot {{num}}', { num: slotIdx + 1 })}
                          className="absolute bottom-1.5 right-1.5 text-xs px-2 py-1 rounded bg-panel/90 text-heading border border-line opacity-90 hover:opacity-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
                        >
                          {t('albumDrafts.replacePhoto', 'Replace')}
                        </button>
                      )}
                    </div>
                  );
                })}
              </div>

              {replaceSlotIdx !== null && canEdit && (
                <div className="mt-4 pt-4 border-t border-line space-y-3">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-sm font-medium text-heading">
                      {t('albumDrafts.pickReplacement', 'Replace photo in slot {{num}}', { num: replaceSlotIdx + 1 })}
                    </span>
                    <button
                      type="button"
                      aria-label={t('common.close', 'Close')}
                      onClick={() => setReplaceSlotIdx(null)}
                      className="p-1 rounded text-soft hover:text-heading focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
                    >
                      <X className="w-4 h-4" aria-hidden="true" />
                    </button>
                  </div>
                  <input
                    type="text"
                    aria-label={t('albumDrafts.searchPhotos', 'Search gallery photos…')}
                    value={photoSearch}
                    onChange={(e) => setPhotoSearch(e.target.value)}
                    placeholder={t('albumDrafts.searchPhotos', 'Search gallery photos…')}
                    className="w-full rounded-md border border-line bg-panel px-3 py-1.5 text-sm text-heading focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
                  />
                  <div className="grid grid-cols-3 sm:grid-cols-6 gap-2 max-h-60 overflow-y-auto">
                    {filteredPhotos.map((p) => {
                      const pinned = mustUseIds.includes(p.id);
                      const excluded = excludedIds.includes(p.id);
                      return (
                        <div key={p.id} className="border border-line rounded p-1 text-center space-y-1">
                          <button
                            type="button"
                            onClick={() => {
                              const next = spreads.map((sp, i) => (
                                i === selectedSpreadIdx
                                  ? { ...sp, slots: replaceSlotPhoto(sp.slots, replaceSlotIdx, p.id) }
                                  : sp
                              ));
                              setSpreads(next);
                              setReplaceSlotIdx(null);
                              setDirty(true);
                            }}
                            className="block w-full aspect-square overflow-hidden rounded bg-subtle focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
                          >
                            <AdminAuthenticatedImage src={previewUrl(p.id)} alt={p.filename} className="w-full h-full object-cover" />
                          </button>
                          <div className="flex items-center justify-center gap-2 text-xs">
                            <button
                              type="button"
                              title={t('albumDrafts.mustUseToggle', 'Must-use')}
                              aria-label={t('albumDrafts.mustUsePhoto', 'Mark {{name}} as must-use', { name: p.filename })}
                              aria-pressed={pinned}
                              onClick={() => {
                                setRulesDirty(true);
                                setMustUseIds((ids) => (ids.includes(p.id) ? ids.filter((x) => x !== p.id) : [...ids, p.id]));
                              }}
                              className={`p-1 rounded focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent ${pinned ? 'text-accent' : 'text-soft'}`}
                            >
                              <Star className="w-3.5 h-3.5" aria-hidden="true" />
                            </button>
                            <button
                              type="button"
                              title={t('albumDrafts.excludeToggle', 'Exclude')}
                              aria-label={t('albumDrafts.excludePhoto', 'Exclude {{name}}', { name: p.filename })}
                              aria-pressed={excluded}
                              onClick={() => {
                                setRulesDirty(true);
                                setExcludedIds((ids) => (ids.includes(p.id) ? ids.filter((x) => x !== p.id) : [...ids, p.id]));
                              }}
                              className={`p-1 rounded focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent ${excluded ? 'text-danger-text' : 'text-soft'}`}
                            >
                              <X className="w-3.5 h-3.5" aria-hidden="true" />
                            </button>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </div>
              )}
            </Card>

            <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
              <Card padding="md">
                <h3 className="text-sm font-semibold text-heading mb-2 flex items-center gap-1.5">
                  <CheckCircle2 className="w-4 h-4 text-soft" />
                  {t('albumDrafts.approvalsTitle', 'Approval history')}
                </h3>
                {data.approvals.length === 0 ? (
                  <p className="text-xs text-soft">{t('albumDrafts.noApprovals', 'No client approvals recorded yet.')}</p>
                ) : (
                  <ul className="space-y-2 text-xs">
                    {data.approvals.map((app) => (
                      <li key={app.id} className="border-t border-line pt-2 first:border-t-0 first:pt-0 space-y-0.5">
                        <div className="flex items-center justify-between gap-2">
                          <span className="font-medium text-heading">{app.actorName || app.actorType}</span>
                          <Badge tone={app.status === 'fresh' ? 'success' : 'danger'}>
                            {app.status === 'fresh' ? t('albumDrafts.approvalFresh', 'Exact match') : t('albumDrafts.approvalStale', 'Stale')}
                          </Badge>
                        </div>
                        <div className="text-soft font-mono">{app.designSha256.slice(0, 12)}…</div>
                        {app.notes && <div className="text-body">{app.notes}</div>}
                      </li>
                    ))}
                  </ul>
                )}
              </Card>

              <Card padding="md">
                <h3 className="text-sm font-semibold text-heading mb-2">{t('albumDrafts.commentsTitle', 'Client spread notes')}</h3>
                {data.comments.length === 0 ? (
                  <p className="text-xs text-soft">{t('albumDrafts.noComments', 'No client notes yet.')}</p>
                ) : (
                  <ul className="space-y-2 text-xs">
                    {data.comments.map((c) => {
                      const spreadPos = c.spreadId ? spreads.findIndex((sp) => sp.id === c.spreadId) : -1;
                      return (
                        <li key={c.id} className="border-t border-line pt-2 first:border-t-0 first:pt-0 flex items-start justify-between gap-2">
                          <div className="min-w-0">
                            <span className="font-medium text-heading">{c.authorName || c.authorType}</span>
                            {c.spreadId && (
                              <span className="text-soft ml-1">
                                ({spreadPos >= 0
                                  ? t('albumDrafts.spreadLabel', 'Spread {{num}}', { num: spreadPos + 1 })
                                  : c.spreadId})
                              </span>
                            )}
                            <p className={`text-body mt-0.5 break-words ${c.resolvedAt ? 'line-through text-soft' : ''}`}>{c.body}</p>
                          </div>
                          {canEdit && (
                            <button
                              type="button"
                              onClick={() => resolveCommentMutation.mutate({ commentId: c.id, resolved: !c.resolvedAt })}
                              className="text-accent hover:underline whitespace-nowrap rounded px-1 py-0.5 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
                            >
                              {c.resolvedAt ? t('albumDrafts.reopenNote', 'Reopen') : t('albumDrafts.resolveNote', 'Resolve')}
                            </button>
                          )}
                        </li>
                      );
                    })}
                  </ul>
                )}
              </Card>
            </div>
          </div>
        </div>
      )}

      {canEdit && (
        <SettingsSaveBar
          isDirty={dirty}
          isSaving={saveMutation.isPending}
          onSave={() => saveMutation.mutate(spreads)}
          onDiscard={discardSpreads}
          saveLabel={t('albumDrafts.saveEdit', 'Save revision')}
        />
      )}
    </div>
  );
};
