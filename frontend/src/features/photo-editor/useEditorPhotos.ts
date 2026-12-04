/**
 * The photos an editor works over, for every place that opens it (the
 * viewer, the Photos tab's Edit photos): the set it was opened with, so a
 * filter that no longer matches a photo (Not edited, once it is saved) does
 * not take it away; with rows from the gallery's whole listing, refetched
 * with the page's and polled while an edit is applied, so the footer and the
 * tiles see every photo's revision, its failure and its Retry; and with each
 * "Save as duplicate" copy made from a photo of the set right after its
 * original (a copy of that copy after it). Issue 2619.
 */
import { useMemo } from 'react';
import { useQuery } from '@tanstack/react-query';
import { type AdminPhoto, photosService } from '../../services/photos.service';
import { photoListPollInterval } from '../../pages/admin/event-details/utils';

export function useEditorPhotos(eventId: number, opened: AdminPhoto[] | null, live: AdminPhoto[] = []): AdminPhoto[] {
  const { data: gallery } = useQuery({
    queryKey: ['admin-event-photos', String(eventId), 'editor'],
    queryFn: () => photosService.getEventPhotos(eventId, {}),
    enabled: opened !== null,
    refetchInterval: (query) => photoListPollInterval(query.state.data as AdminPhoto[] | undefined),
  });
  return useMemo(() => {
    if (!opened) return [];
    const fresh = new Map([...live, ...(gallery || [])].map((photo) => [photo.id, photo]));
    const inSet = new Set(opened.map((photo) => photo.id));
    const copiesOf = new Map<number, AdminPhoto[]>();
    for (const photo of fresh.values()) {
      if (!photo.duplicate_of_photo_id || inSet.has(photo.id)) continue;
      copiesOf.set(photo.duplicate_of_photo_id, [...(copiesOf.get(photo.duplicate_of_photo_id) || []), photo]);
    }
    const out: AdminPhoto[] = [];
    const added = new Set<number>();
    const withCopies = (photo: AdminPhoto) => {
      out.push(photo);
      for (const copy of copiesOf.get(photo.id) || []) {
        if (added.has(copy.id)) continue;
        added.add(copy.id);
        withCopies(copy);
      }
    };
    for (const photo of opened) withCopies(fresh.get(photo.id) ?? photo);
    return out;
  }, [opened, live, gallery]);
}
