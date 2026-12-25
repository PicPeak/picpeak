import React, { useState } from 'react';
import { useNavigate, Link } from 'react-router-dom';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { BookOpen, Plus } from 'lucide-react';
import { toast } from 'react-toastify';
import { Badge, Button, Card } from '../../components/common';
import { useFeatureEnabled } from '../../contexts/FeatureFlagsContext';
import { usePermission } from '../../hooks/usePermission';
import { FORMAT_PRESETS } from './layoutGeometry';
import { albumDraftsApi, type AlbumDraftFormatShape } from './model';

interface EventAlbumDraftsCardProps {
  eventId: number;
  ownsEvent: boolean;
}

const TARGET_PRESETS = [50, 65, 80, 100];

export const EventAlbumDraftsCard: React.FC<EventAlbumDraftsCardProps> = ({ eventId, ownsEvent }) => {
  const enabled = useFeatureEnabled('albumDrafts');
  const canView = usePermission('events.view');
  const canEdit = usePermission('events.edit') && ownsEvent;
  const { t } = useTranslation();
  const navigate = useNavigate();
  const qc = useQueryClient();

  const [showCreate, setShowCreate] = useState(false);
  const [title, setTitle] = useState('');
  const [targetPhotos, setTargetPhotos] = useState(80);
  const [formatPreset, setFormatPreset] = useState<AlbumDraftFormatShape>('landscape');
  const [linkedOfferId, setLinkedOfferId] = useState('');
  const [seedFromFavorites, setSeedFromFavorites] = useState(false);

  const query = useQuery({
    queryKey: ['admin-album-drafts', eventId],
    queryFn: () => albumDraftsApi.listForEvent(eventId),
    enabled: enabled && canView,
  });

  const createAndGenerate = useMutation({
    mutationFn: async () => {
      const created = await albumDraftsApi.create(eventId, {
        title: title.trim() || t('albumDrafts.defaultTitle', 'Album draft'),
        linkedOfferId: linkedOfferId || null,
        formatPreset,
      });
      const spec = FORMAT_PRESETS.find((p) => p.shape === formatPreset) || FORMAT_PRESETS[0];
      await albumDraftsApi.generate(eventId, created.draft.id, {
        targetPhotos,
        photosPerSpread: 3,
        linkedOfferId: linkedOfferId || null,
        formatSpec: linkedOfferId ? undefined : { shape: spec.shape, spreadRatio: spec.spreadRatio, label: spec.label },
        seedFromFavorites,
      });
      return created.draft.id;
    },
    onSuccess: (draftId) => {
      void qc.invalidateQueries({ queryKey: ['admin-album-drafts', eventId] });
      setShowCreate(false);
      setTitle('');
      toast.success(t('albumDrafts.generationQueued', 'Album draft generation queued'));
      navigate(`/admin/events/${eventId}/album-drafts/${draftId}`);
    },
    onError: (err: any) => {
      toast.error(err?.response?.data?.error || err?.message || t('albumDrafts.createFailed', 'Could not create album draft'));
    },
  });

  if (!enabled || !canView) return null;

  const drafts = query.data?.drafts || [];
  const offers = query.data?.linkedOffers || [];
  const eligibleCount = query.data?.eligiblePhotoCount ?? 0;

  return (
    <Card padding="md">
      <div className="flex items-start justify-between gap-3 flex-wrap">
        <div>
          <h2 className="text-lg font-semibold text-heading flex items-center gap-2">
            <BookOpen className="w-5 h-5 text-soft shrink-0" aria-hidden="true" />
            {t('albumDrafts.cardTitle', 'Album drafts')}
          </h2>
          <p className="text-sm text-soft mt-1">
            {t('albumDrafts.cardDescription', 'Generate an optional timestamp-first draft from gallery metadata (no AI, no original file reads). {{count}} eligible photos.', { count: eligibleCount })}
          </p>
        </div>
        {canEdit && (
          <Button
            size="sm"
            variant="outline"
            leftIcon={<Plus className="w-4 h-4" aria-hidden="true" />}
            disabled={eligibleCount === 0}
            aria-expanded={showCreate}
            onClick={() => setShowCreate((v) => !v)}
          >
            {t('albumDrafts.generateButton', 'Generate album draft')}
          </Button>
        )}
      </div>

      {showCreate && (
        <div className="mt-4 pt-4 border-t border-line space-y-3">
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <label className="block text-sm text-body">
              <span className="block mb-1 font-medium">{t('albumDrafts.titleLabel', 'Draft title')}</span>
              <input
                type="text"
                value={title}
                onChange={(e) => setTitle(e.target.value)}
                placeholder={t('albumDrafts.defaultTitle', 'Album draft')}
                className="w-full rounded-md border border-line bg-panel px-3 py-1.5 text-sm text-heading focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
              />
            </label>
            <fieldset className="block text-sm text-body">
              <legend className="block mb-1 font-medium">{t('albumDrafts.targetPhotos', 'Target photos')}</legend>
              <div className="flex items-center gap-2">
                <select
                  aria-label={t('albumDrafts.targetPhotosPreset', 'Target photo count preset')}
                  value={TARGET_PRESETS.includes(targetPhotos) ? targetPhotos : 'custom'}
                  onChange={(e) => {
                    if (e.target.value !== 'custom') setTargetPhotos(Number(e.target.value));
                  }}
                  className="rounded-md border border-line bg-panel px-3 py-1.5 text-sm text-heading focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
                >
                  {TARGET_PRESETS.map((n) => (
                    <option key={n} value={n}>{n}</option>
                  ))}
                  <option value="custom">{t('albumDrafts.custom', 'Custom')}</option>
                </select>
                <input
                  type="number"
                  aria-label={t('albumDrafts.targetPhotosCustom', 'Custom target photo count')}
                  min={10}
                  max={100}
                  value={targetPhotos}
                  onChange={(e) => setTargetPhotos(Math.max(10, Math.min(100, Number(e.target.value) || 80)))}
                  className="w-20 rounded-md border border-line bg-panel px-2 py-1.5 text-sm text-heading tabular-nums focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
                />
              </div>
            </fieldset>
          </div>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <label className="block text-sm text-body">
              <span className="block mb-1 font-medium">{t('albumDrafts.formatLabel', 'Spread format')}</span>
              <select
                value={formatPreset}
                disabled={Boolean(linkedOfferId)}
                onChange={(e) => setFormatPreset(e.target.value as AlbumDraftFormatShape)}
                className="w-full rounded-md border border-line bg-panel px-3 py-1.5 text-sm text-heading disabled:opacity-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
              >
                {FORMAT_PRESETS.map((p) => (
                  <option key={p.shape} value={p.shape}>{p.label}</option>
                ))}
              </select>
            </label>
            {offers.length > 0 && (
              <label className="block text-sm text-body">
                <span className="block mb-1 font-medium">{t('albumDrafts.linkedOfferLabel', 'Linked product offer (optional)')}</span>
                <select
                  value={linkedOfferId}
                  onChange={(e) => setLinkedOfferId(e.target.value)}
                  className="w-full rounded-md border border-line bg-panel px-3 py-1.5 text-sm text-heading focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
                >
                  <option value="">{t('albumDrafts.noLinkedOffer', 'Standalone preset')}</option>
                  {offers.map((offer) => (
                    <option key={offer.id} value={offer.id}>{offer.name}</option>
                  ))}
                </select>
              </label>
            )}
          </div>
          <label className="flex items-center gap-2 text-sm text-body">
            <input
              type="checkbox"
              checked={seedFromFavorites}
              onChange={(e) => setSeedFromFavorites(e.target.checked)}
            />
            {t('albumDrafts.seedFromFavorites', 'Pin gallery favourites as must-use photos')}
          </label>
          <div className="flex items-center gap-2">
            <Button size="sm" isLoading={createAndGenerate.isPending} onClick={() => createAndGenerate.mutate()}>
              {t('albumDrafts.startGenerate', 'Create & generate')}
            </Button>
            <Button size="sm" variant="outline" onClick={() => setShowCreate(false)}>
              {t('common.cancel', 'Cancel')}
            </Button>
          </div>
        </div>
      )}

      {drafts.length > 0 && (
        <ul className="mt-4 divide-y divide-line border-t border-line">
          {drafts.map((draft) => (
            <li key={draft.id} className="py-3 flex items-center justify-between gap-3 flex-wrap">
              <div className="min-w-0">
                <Link
                  to={`/admin/events/${eventId}/album-drafts/${draft.id}`}
                  className="font-medium text-accent hover:underline"
                >
                  {draft.title}
                </Link>
                <div className="text-xs text-soft mt-0.5 flex items-center gap-2 flex-wrap">
                  <span>
                    {draft.spreadCount} {t('albumDrafts.spreadsUnit', 'spreads')} · {draft.photoCount} {t('albumDrafts.photosUnit', 'photos')}
                  </span>
                  {draft.currentRevisionNumber !== null && (
                    <span>Rev #{draft.currentRevisionNumber}</span>
                  )}
                </div>
              </div>
              <div className="flex items-center gap-2">
                {draft.activeJob && (
                  <Badge tone="info">{t('albumDrafts.generating', 'Generating…')}</Badge>
                )}
                {draft.approvalStatus === 'approved' && (
                  <Badge tone="success">{t('albumDrafts.statusApproved', 'Approved')}</Badge>
                )}
                {draft.approvalStatus === 'stale' && (
                  <Badge tone="danger">{t('albumDrafts.statusStale', 'Approval stale')}</Badge>
                )}
                {draft.publishedRevisionId && draft.approvalStatus === 'none' && (
                  <Badge tone="info">{t('albumDrafts.statusPublished', 'Published')}</Badge>
                )}
                {!draft.publishedRevisionId && !draft.activeJob && (
                  <Badge tone="neutral">{t('albumDrafts.statusDraft', 'Draft')}</Badge>
                )}
              </div>
            </li>
          ))}
        </ul>
      )}
    </Card>
  );
};
