import React, { useState } from 'react';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { BookOpen, CheckCircle2, ChevronLeft, ChevronRight, MessageSquare } from 'lucide-react';
import { toast } from 'react-toastify';
import { AuthenticatedImage } from '../../components/common/AuthenticatedImage';
import { rectToPercentStyle } from './layoutGeometry';
import { albumDraftsApi, type ClientAlbumDraft } from './model';

interface GalleryAlbumDraftPanelProps {
  slug: string;
  className?: string;
}

/**
 * Authenticated client proof viewer for published album drafts (#2251).
 *
 * Uses existing watermarked gallery media routes (`/api/gallery/:slug/preview/:photoId`
 * with `/thumbnail/:photoId` fallback) so priced-gallery watermarks and purchase
 * entitlements remain strictly enforced.
 */
export const GalleryAlbumDraftPanel: React.FC<GalleryAlbumDraftPanelProps> = ({ slug, className }) => {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const [activeDraftId, setActiveDraftId] = useState<string | null>(null);
  const [spreadIdx, setSpreadIdx] = useState(0);
  const [commentBody, setCommentBody] = useState('');
  const [approverName, setApproverName] = useState('');
  const [approverNotes, setApproverNotes] = useState('');

  const query = useQuery({
    queryKey: ['gallery-album-drafts', slug],
    queryFn: () => albumDraftsApi.clientList(slug),
    retry: false,
  });

  const commentMutation = useMutation({
    mutationFn: (draft: ClientAlbumDraft) =>
      albumDraftsApi.clientComment(slug, draft.id, {
        revisionId: draft.revisionId,
        spreadId: draft.spreads[spreadIdx]?.id || null,
        body: commentBody.trim(),
        authorName: approverName.trim() || undefined,
      }),
    onSuccess: () => {
      setCommentBody('');
      toast.success(t('albumDrafts.client.commentSaved', 'Note saved for the photographer'));
      void qc.invalidateQueries({ queryKey: ['gallery-album-drafts', slug] });
    },
    onError: (err: any) => {
      toast.error(err?.response?.data?.error || err?.message || t('albumDrafts.client.commentFailed', 'Could not save note'));
    },
  });

  const approveMutation = useMutation({
    mutationFn: (draft: ClientAlbumDraft) =>
      albumDraftsApi.clientApprove(slug, draft.id, {
        revisionId: draft.revisionId,
        designSha256: draft.designSha256,
        sourceManifestSha256: draft.sourceManifestSha256,
        name: approverName.trim() || undefined,
        notes: approverNotes.trim() || undefined,
      }),
    onSuccess: () => {
      setApproverNotes('');
      toast.success(t('albumDrafts.client.approvedToast', 'Album draft approved'));
      void qc.invalidateQueries({ queryKey: ['gallery-album-drafts', slug] });
    },
    onError: (err: any) => {
      toast.error(err?.response?.data?.error || err?.message || t('albumDrafts.client.approveFailed', 'Could not approve draft'));
    },
  });

  const errStatus = (query.error as { response?: { status?: number } } | null)?.response?.status;
  if (query.isError && errStatus !== 403 && errStatus !== 404) {
    return (
      <div className={className}>
        <section className="my-6 rounded-xl border border-border-token bg-surface p-4 text-sm text-muted-theme">
          <span>{t('albumDrafts.client.loadFailed', 'Album drafts are temporarily unavailable.')}</span>{' '}
          <button type="button" className="underline text-theme" onClick={() => void query.refetch()}>
            {t('common.retry', 'Try again')}
          </button>
        </section>
      </div>
    );
  }

  const drafts = query.data || [];
  if (drafts.length === 0) return null;

  const activeDraft = drafts.find((d) => d.id === activeDraftId) || drafts[0];
  const currentSpread = activeDraft.spreads[Math.min(spreadIdx, Math.max(0, activeDraft.spreads.length - 1))];
  const previewUrl = (photoId: number) => `/api/gallery/${encodeURIComponent(slug)}/preview/${photoId}`;
  const thumbUrl = (photoId: number) => `/api/gallery/${encodeURIComponent(slug)}/thumbnail/${photoId}`;
  const spreadComments = (activeDraft.comments || []).filter(
    (c) => !c.spreadId || c.spreadId === currentSpread?.id,
  );

  return (
    <div className={className}>
    <section className="my-6 rounded-xl border border-border-token bg-surface p-4 sm:p-6 space-y-4">
      <div className="flex items-start justify-between gap-3 flex-wrap">
        <div>
          <h2 className="text-lg font-semibold text-theme flex items-center gap-2">
            <BookOpen className="w-5 h-5" />
            {activeDraft.title}
          </h2>
          <p className="text-sm text-muted-theme mt-0.5">
            {t('albumDrafts.client.subtitle', 'Revision #{{num}} · {{count}} spreads', {
              num: activeDraft.revisionNumber,
              count: activeDraft.spreads.length,
            })}
          </p>
        </div>
        {drafts.length > 1 && (
          <select
            value={activeDraft.id}
            onChange={(e) => {
              setActiveDraftId(e.target.value);
              setSpreadIdx(0);
            }}
            className="rounded-md border border-border-token bg-surface px-3 py-1.5 text-sm text-theme"
          >
            {drafts.map((d) => (
              <option key={d.id} value={d.id}>{d.title}</option>
            ))}
          </select>
        )}
      </div>

      {activeDraft.approvalStatus === 'approved' && activeDraft.fresh && (
        <div className="rounded-lg border border-border-token bg-surface px-3 py-2 text-sm text-theme flex items-center gap-2 flex-wrap">
          <CheckCircle2 className="w-4 h-4 shrink-0" />
          <span>{t('albumDrafts.client.approvedBanner', 'You approved this exact draft revision.')}</span>
          {activeDraft.latestApproval?.approvedAt && (
            <span className="text-xs text-muted-theme">
              {activeDraft.latestApproval.actorName ? `${activeDraft.latestApproval.actorName} · ` : ''}
              {new Date(activeDraft.latestApproval.approvedAt).toLocaleDateString()}
            </span>
          )}
        </div>
      )}

      {(activeDraft.approvalStatus === 'stale' || !activeDraft.fresh) && (
        <div className="rounded-lg border border-border-token bg-surface px-3 py-2 text-sm text-muted-theme">
          {t('albumDrafts.client.staleBanner', 'One or more photos or the layout changed since the previous approval. Please review this draft again before approving.')}
        </div>
      )}

      {currentSpread && (
        <div className="space-y-3">
          <div
            className="relative w-full overflow-hidden rounded-lg border border-border-token"
            style={{ aspectRatio: String(activeDraft.formatSpec.spreadRatio || 2.67) }}
          >
            <div className="pointer-events-none absolute top-0 bottom-0 left-1/2 w-px bg-border-token opacity-70 z-10" />
            {currentSpread.slots.map((slot, idx) => {
              const rect = currentSpread.rects[idx];
              if (!rect) return null;
              return (
                <div
                  key={`${currentSpread.id}-${idx}-${slot.photoId}`}
                  className="absolute overflow-hidden"
                  style={rectToPercentStyle(rect)}
                >
                  {slot.available !== false ? (
                    <AuthenticatedImage
                      isGallery
                      slug={slug}
                      src={previewUrl(slot.photoId)}
                      fallbackSrc={thumbUrl(slot.photoId)}
                      alt={`Spread ${spreadIdx + 1}, photo ${idx + 1}`}
                      className="w-full h-full object-cover"
                      style={{ objectPosition: `${slot.focusX * 100}% ${slot.focusY * 100}%` }}
                    />
                  ) : (
                    <div className="w-full h-full flex items-center justify-center text-xs text-muted-theme">
                      {t('albumDrafts.client.photoUnavailable', 'Photo unavailable')}
                    </div>
                  )}
                </div>
              );
            })}
          </div>

          <div className="flex items-center justify-between gap-2">
            <button
              type="button"
              disabled={spreadIdx === 0}
              onClick={() => setSpreadIdx((i) => Math.max(0, i - 1))}
              className="inline-flex items-center gap-1 rounded-md border border-border-token px-3 py-1.5 text-sm text-theme disabled:opacity-40"
            >
              <ChevronLeft className="w-4 h-4" />
              {t('common.previous', 'Previous')}
            </button>
            <span className="text-sm text-muted-theme">
              {t('albumDrafts.client.spreadCounter', 'Spread {{current}} of {{total}}', {
                current: spreadIdx + 1,
                total: activeDraft.spreads.length,
              })}
            </span>
            <button
              type="button"
              disabled={spreadIdx >= activeDraft.spreads.length - 1}
              onClick={() => setSpreadIdx((i) => Math.min(activeDraft.spreads.length - 1, i + 1))}
              className="inline-flex items-center gap-1 rounded-md border border-border-token px-3 py-1.5 text-sm text-theme disabled:opacity-40"
            >
              {t('common.next', 'Next')}
              <ChevronRight className="w-4 h-4" />
            </button>
          </div>
        </div>
      )}

      {spreadComments.length > 0 && (
        <div className="pt-3 border-t border-border-token space-y-1.5">
          <h3 className="text-xs font-semibold uppercase tracking-wide text-muted-theme">
            {t('albumDrafts.client.notesHeading', 'Notes on this spread')}
          </h3>
          <ul className="space-y-1 text-sm">
            {spreadComments.map((c) => (
              <li key={c.id} className="text-theme">
                <span className="font-medium">{c.authorName || c.authorType}:</span>{' '}
                <span className={c.resolvedAt ? 'line-through text-muted-theme' : ''}>{c.body}</span>
              </li>
            ))}
          </ul>
        </div>
      )}

      {!activeDraft.readOnly && (
        <div className="grid grid-cols-1 md:grid-cols-2 gap-4 pt-4 border-t border-border-token">
          <div className="space-y-2">
            <h3 className="text-sm font-medium text-theme flex items-center gap-1.5">
              <MessageSquare className="w-4 h-4" />
              {t('albumDrafts.client.noteTitle', 'Add a note for this spread')}
            </h3>
            <textarea
              rows={2}
              value={commentBody}
              onChange={(e) => setCommentBody(e.target.value)}
              placeholder={t('albumDrafts.client.notePlaceholder', 'Share any swap or caption feedback…')}
              className="w-full rounded-md border border-border-token bg-surface px-3 py-2 text-sm text-theme"
            />
            <button
              type="button"
              disabled={!commentBody.trim() || commentMutation.isPending}
              onClick={() => commentMutation.mutate(activeDraft)}
              className="rounded-md border border-border-token px-3 py-1.5 text-sm font-medium text-theme disabled:opacity-50"
            >
              {t('albumDrafts.client.sendNote', 'Send note')}
            </button>
          </div>

          <div className="space-y-2">
            <h3 className="text-sm font-medium text-theme">
              {t('albumDrafts.client.approveTitle', 'Approve this exact draft')}
            </h3>
            <input
              type="text"
              value={approverName}
              onChange={(e) => setApproverName(e.target.value)}
              placeholder={t('albumDrafts.client.yourName', 'Your name')}
              className="w-full rounded-md border border-border-token bg-surface px-3 py-1.5 text-sm text-theme"
            />
            <input
              type="text"
              value={approverNotes}
              onChange={(e) => setApproverNotes(e.target.value)}
              placeholder={t('albumDrafts.client.optionalNote', 'Optional approval note')}
              className="w-full rounded-md border border-border-token bg-surface px-3 py-1.5 text-sm text-theme"
            />
            <button
              type="button"
              disabled={!activeDraft.fresh || activeDraft.approvalStatus === 'approved' || approveMutation.isPending}
              onClick={() => approveMutation.mutate(activeDraft)}
              className="rounded-md bg-accent px-3 py-1.5 text-sm font-medium text-white disabled:opacity-50"
            >
              {t('albumDrafts.client.approveButton', 'Approve this exact draft')}
            </button>
          </div>
        </div>
      )}
    </section>
    </div>
  );
};
