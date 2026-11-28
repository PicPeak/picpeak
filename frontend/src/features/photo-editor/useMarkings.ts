import { useEffect, useState } from 'react';
import { photoEditorService } from '../../services/photoEditor.service';
import { type Marking, toMarkings } from './markings';

const NONE: Marking[] = [];

/**
 * Guests' drawings on a photo (issue 2619), read when it is shown. None
 * until they are here, and none for a photo whose comments cannot be read.
 */
export function useMarkings(eventId: number, photoId: number | undefined): Marking[] {
  const [found, setFound] = useState<{ photoId: number; markings: Marking[] } | null>(null);
  useEffect(() => {
    if (photoId === undefined) return undefined;
    let live = true;
    photoEditorService.drawnComments(eventId, photoId)
      .then((rows) => { if (live) setFound({ photoId, markings: toMarkings(rows) }); })
      .catch(() => {});
    return () => { live = false; };
  }, [eventId, photoId]);
  return found && found.photoId === photoId ? found.markings : NONE;
}
