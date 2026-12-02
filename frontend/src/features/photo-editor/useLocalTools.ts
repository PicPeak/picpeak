/**
 * The local tools' state (issue 2619, round 5): which tool works on the
 * stage, the mask chosen, the spot or red eye picked, and the settings a new
 * stroke, spot or eye takes. Kept per editor, not per photo; another photo
 * starts with no tool, no mask and nothing picked.
 */
import { useCallback, useEffect, useState } from 'react';
import { type Mask, type MaskKind, LOCAL_KEYS } from './editLocal';
import type { LocalTool } from './localTools';

export interface BrushSettings { size: number; feather: number; flow: number; erase: boolean }
export interface SpotSettings { kind: 'heal' | 'clone'; size: number; feather: number; opacity: number }
export interface EyeSettings { size: number; pupil: number; darken: number }
export type Picked = { kind: 'spot' | 'eye'; index: number } | null;

// Sizes are fractions of the photo's long side, as the edit stores them.
export const DEFAULT_BRUSH: BrushSettings = { size: 0.03, feather: 50, flow: 80, erase: false };
export const DEFAULT_SPOT: SpotSettings = { kind: 'heal', size: 0.012, feather: 50, opacity: 100 };
export const DEFAULT_EYE: EyeSettings = { size: 0.015, pupil: 70, darken: 50 };

/** A new mask of `kind`: no slider moved yet, at full amount, with an id no other mask has. */
export function newMask(kind: MaskKind, existing: Mask[], name: string): Mask {
  const taken = new Set(existing.map((mask) => mask.id));
  let id = '';
  do id = Math.random().toString(36).slice(2, 10).replace(/[^a-z0-9]/g, 'a'); while (!id || taken.has(id));
  return {
    id, name: name.slice(0, 40), kind, hidden: false, invert: false, amount: 100,
    adjust: Object.fromEntries(LOCAL_KEYS.map((key) => [key, 0])) as Mask['adjust'],
    ...(kind === 'brush' ? { strokes: [] } : {}),
  };
}

export function useLocalTools(photoId: number | undefined) {
  const [tool, setTool] = useState<LocalTool>(null);
  const [maskId, setMaskId] = useState<string | null>(null);
  const [picked, setPicked] = useState<Picked>(null);
  const [overlay, setOverlay] = useState(false);
  const [brush, setBrush] = useState<BrushSettings>(DEFAULT_BRUSH);
  const [spot, setSpot] = useState<SpotSettings>(DEFAULT_SPOT);
  const [eye, setEye] = useState<EyeSettings>(DEFAULT_EYE);
  useEffect(() => {
    setTool(null);
    setMaskId(null);
    setPicked(null);
  }, [photoId]);
  // The same tool again puts it away.
  const choose = useCallback((next: LocalTool) => {
    setTool((now) => (now === next ? null : next));
    setPicked(null);
  }, []);
  return { tool, setTool, choose, maskId, setMaskId, picked, setPicked, overlay, setOverlay, brush, setBrush, spot, setSpot, eye, setEye };
}

export type LocalTools = ReturnType<typeof useLocalTools>;
