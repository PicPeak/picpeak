/**
 * How the preview is fitted into the editor's stage (issue 2619).
 */
export interface Box { width: number; height: number }

/**
 * The largest size of `view`'s shape inside `box`, in whole pixels; not
 * enlarged beyond `maxScale` (pixels of the box per pixel of the view).
 */
export function fitView(box: Box, view: Box, maxScale = Infinity): Box {
  if (!(view.width > 0) || !(view.height > 0)) return { width: 0, height: 0 };
  const scale = Math.max(0, Math.min(box.width / view.width, box.height / view.height, maxScale));
  return { width: Math.round(view.width * scale), height: Math.round(view.height * scale) };
}
