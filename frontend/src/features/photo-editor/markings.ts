/**
 * Guests' markings in the photo editor (issue 2619): the drawings customers
 * put on a photo in their comments, shown over the preview so the edit can
 * answer them. Read-only; never part of what is rendered.
 */
import { parseAnnotation, type AnnotationStroke } from '../../utils/photoAnnotation';
import { type EditParams, type Size, effectiveCrop, frameSize, mapPointToFrame } from './editMath';
import type { ViewMode } from './renderer';

/** As the admin viewer labels a comment: shown to guests, waiting for approval, or hidden. */
export type MarkingState = 'approved' | 'pending' | 'hidden';

export interface Marking {
  id: number;
  author: string | null;
  createdAt: string;
  text: string;
  state: MarkingState;
  /** In fractions of the upright original photo. */
  strokes: AnnotationStroke[];
}

export interface CommentRow {
  id: number;
  feedback_type: string;
  comment_text?: string | null;
  guest_name?: string | null;
  created_at: string;
  is_hidden?: boolean | number;
  is_approved?: boolean | number;
  annotation?: unknown;
}

/** The comments that carry a drawing, oldest first. Every one the admin viewer lists, hidden and unapproved included. */
export function toMarkings(rows: CommentRow[]): Marking[] {
  return rows.flatMap((row) => {
    const annotation = row.feedback_type === 'comment' ? parseAnnotation(row.annotation) : null;
    if (!annotation) return [];
    const state: MarkingState = row.is_hidden ? 'hidden' : row.is_approved ? 'approved' : 'pending';
    return [{ id: row.id, author: row.guest_name || null, createdAt: row.created_at, text: row.comment_text || '', state, strokes: annotation.strokes }];
  }).sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id - b.id);
}

/**
 * Strokes of the original's frame placed on a view of the edit being worked
 * on, as fractions of what that view shows: the cropped result ('edit', a
 * point the crop removed lies outside 0..1) or the whole turned frame
 * ('frame', crop mode). The same map as focal points and face boxes take.
 */
export function placeStrokes(strokes: AnnotationStroke[], params: EditParams, base: Size, mode: ViewMode): AnnotationStroke[] {
  const frame = frameSize(params, base.width, base.height);
  const shown = mode === 'frame' ? { left: 0, top: 0, width: frame.width, height: frame.height } : effectiveCrop(params, base.width, base.height);
  return strokes.map((stroke) => ({
    ...stroke,
    p: stroke.p.map(([x, y]) => {
      const at = mapPointToFrame(params, base.width, base.height, { x, y });
      return [(at.x - shown.left) / shown.width, (at.y - shown.top) / shown.height] as [number, number];
    }),
  }));
}
