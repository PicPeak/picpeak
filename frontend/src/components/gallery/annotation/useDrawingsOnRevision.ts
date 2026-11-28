import { useEffect, useMemo, useRef } from 'react';

interface PlacedComment {
  annotation?: unknown;
  annotation_clipped?: boolean;
  /** The edit revision of the picture the listed drawing was placed for; none on a comment without one. */
  annotation_rev?: number;
}

/**
 * Listed comments as they may be shown on a picture of edit revision
 * `shown` (issue 2619).
 *
 * The server places a stored drawing on the photo's applied edit as it is
 * when the comments are read, and says which revision that was. The picture
 * on screen comes from a list read earlier: when the photographer cropped
 * or turned the photo in between, the drawing's coordinates are the new
 * picture's and would lie elsewhere on the old one. Such a drawing (and the
 * note that the crop cut into it) is left out, and `refreshPicture` is
 * asked for once, so the list is read again and the picture catches up; the
 * comments are then read for the revision it shows.
 *
 * `key` names what is shown (the photo): the refresh is asked for once per
 * photo, revision on screen and revision listed.
 */
/** The listed drawing was placed for another revision of the picture than `shown`. */
const forAnother = (comment: PlacedComment, shown: number) => comment.annotation_rev !== undefined && comment.annotation_rev !== shown;

export function useDrawingsOnRevision<T extends PlacedComment>(comments: T[], shown: number, key: string, refreshPicture: () => void): T[] {
  const listed = comments.find((comment) => forAnother(comment, shown))?.annotation_rev;
  const asked = useRef<string | null>(null);
  const refresh = useRef(refreshPicture);
  refresh.current = refreshPicture;
  useEffect(() => {
    if (listed === undefined) return;
    const what = `${key}:${shown}:${listed}`;
    if (asked.current === what) return;
    asked.current = what;
    refresh.current();
  }, [key, shown, listed]);
  return useMemo(
    () => (listed === undefined
      ? comments
      : comments.map((comment) => (forAnother(comment, shown) ? { ...comment, annotation: null, annotation_clipped: false } : comment))),
    [comments, listed, shown],
  );
}
