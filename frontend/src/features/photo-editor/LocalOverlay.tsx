/**
 * The local tools on the stage (issue 2619, round 5), over the "after"
 * picture: paint a brush mask (Shift for a straight line, Alt or the eraser
 * to take away), drag a linear or a radial gradient out and move, turn and
 * size it by its handles, click or paint a spot (its source is picked and can
 * be dragged elsewhere), click or drag a red eye. Everything is placed in the
 * source frame (editLocal.ts), so the drawing maps through the turn, flips,
 * straighten and crop as the render does.
 */
import React, { useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { type EditParams, mapPointFromEdited, mapPointToEdited, outputSize } from './editMath';
import { type Mask, type RedEye, type Spot, CAPS, RANGES, pointCount } from './editLocal';
import { EditorIsTop } from './editorLayer';
import type { EditAction } from './editorState';
import type { LocalTool } from './localTools';
import { type LocalTools, newMask } from './useLocalTools';
import type { Rect } from './viewLayout';

interface LocalOverlayProps {
  params: EditParams;
  base: { width: number; height: number };
  /** The picture's place on the stage; the overlay covers it. */
  image: Rect;
  tools: LocalTools;
  edit: (action: EditAction | { type: 'commit' }) => void;
  /** The source of a new spot, picked on the base (localTools.pickSource). */
  pickSource: (spot: Pick<Spot, 'points' | 'radius'>) => { dx: number; dy: number };
  /** A mask was made on the stage: the overlay shows it. */
  onMaskMade: () => void;
}

type Point = { x: number; y: number };
// The ellipse is drawn with this many points.
const ELLIPSE_POINTS = 72;
// A drag shorter than this (stage pixels) is a click.
const CLICK = 4;

const clampPos = (v: number) => Math.min(RANGES.position[1], Math.max(RANGES.position[0], Math.round(v * 10000) / 10000 + 0));

export const LocalOverlay: React.FC<LocalOverlayProps> = ({ params, base, image, tools, edit, pickSource, onMaskMade }) => {
  const { t } = useTranslation();
  const { tool, maskId, setMaskId, picked, setPicked, brush, spot: spotSettings, eye: eyeSettings } = tools;
  const W = base.width;
  const H = base.height;
  const long = Math.max(W, H);
  const out = useMemo(() => outputSize(params, W, H), [params, W, H]);
  // Stage pixels per base pixel: the turn and the straighten keep lengths.
  const scale = image.width / out.width;
  const toScreen = useCallback((p: Point) => {
    const e = mapPointToEdited(params, W, H, p);
    return { x: e.x * image.width, y: e.y * image.height };
  }, [params, W, H, image.width, image.height]);
  const fromScreen = useCallback((p: Point) => mapPointFromEdited(params, W, H, { x: p.x / image.width, y: p.y / image.height }), [params, W, H, image.width, image.height]);
  const lengthOnScreen = (fraction: number) => fraction * long * scale;
  const svgRef = useRef<SVGSVGElement>(null);
  const local = (event: { clientX: number; clientY: number }) => {
    const box = svgRef.current?.getBoundingClientRect();
    return { x: event.clientX - (box?.left ?? 0), y: event.clientY - (box?.top ?? 0) };
  };
  const [hover, setHover] = useState<Point | null>(null);
  // A spot or an eye being made: shown here until the pointer is up, then one step of the history.
  const [draft, setDraft] = useState<{ points: number[]; radius: number } | null>(null);

  const masks = params.masks;
  const mask = masks.find((m) => m.id === maskId) ?? null;
  const setMasks = (next: Mask[], gesture?: string) => edit({ type: 'masks', masks: next, gesture });
  const replaceMask = (next: Mask, gesture?: string) => setMasks(masks.map((m) => (m.id === next.id ? next : m)), gesture);
  const maskName = (kind: Mask['kind']) => t(`photoEditor.masks.newName.${kind}`, {
    count: masks.filter((m) => m.kind === kind).length + 1,
    defaultValue: { brush: 'Brush {{count}}', linear: 'Linear gradient {{count}}', radial: 'Radial gradient {{count}}' }[kind],
  });

  // ---- one drag at a time, followed on the window (it may leave the picture).
  // A drag still held when the overlay goes (another photo opened, the tool
  // put away) is dropped, not committed: what it made belonged to the photo it started on.
  const gesture = useRef<(() => void) | null>(null);
  useEffect(() => () => { gesture.current?.(); gesture.current = null; }, []);
  const follow = (onMove: (p: Point, event: PointerEvent) => void, onEnd?: (p: Point, moved: boolean) => void, start?: Point) => {
    gesture.current?.();
    let moved = false;
    const move = (event: PointerEvent) => {
      const p = local(event);
      if (start && !moved && Math.hypot(p.x - start.x, p.y - start.y) < CLICK) return;
      moved = true;
      onMove(p, event);
    };
    const detach = () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', end);
      window.removeEventListener('pointercancel', end);
      if (gesture.current === detach) gesture.current = null;
    };
    const end = (event: PointerEvent) => {
      detach();
      onEnd?.(local(event), moved);
      edit({ type: 'commit' });
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', end);
    window.addEventListener('pointercancel', end);
    gesture.current = detach;
  };

  const onPointerDown = (event: React.PointerEvent) => {
    if (event.button !== 0 || !tool) return;
    event.preventDefault();
    event.stopPropagation();
    const start = local(event);
    const at = fromScreen(start);
    if (tool === 'brush') {
      const erase = brush.erase || event.altKey;
      let target = mask && mask.kind === 'brush' ? mask : null;
      if (!target) {
        if (masks.length >= CAPS.masks || erase) return;
        target = newMask('brush', masks, maskName('brush'));
        setMaskId(target.id);
        onMaskMade();
      }
      if ((target.strokes || []).length >= CAPS.strokes || pointCount(params) >= CAPS.points) return;
      const stroke = { erase, radius: brush.size, feather: brush.feather, flow: brush.flow, points: [clampPos(at.x), clampPos(at.y)] };
      const strokes = [...(target.strokes || []), stroke];
      let current: Mask = { ...target, strokes };
      const list = masks.some((m) => m.id === current.id) ? masks.map((m) => (m.id === current.id ? current : m)) : [...masks, current];
      setMasks(list, 'stroke');
      // A point at most every quarter of the radius (in base pixels), and a straight line with Shift.
      const spacing = (brush.size * long) / 4;
      let last = at;
      let all = list;
      follow((p, e) => {
        const q = fromScreen(p);
        const points = current.strokes![current.strokes!.length - 1].points;
        let nextPoints: number[];
        if (e.shiftKey) nextPoints = [points[0], points[1], clampPos(q.x), clampPos(q.y)];
        else {
          if (Math.hypot((q.x - last.x) * W, (q.y - last.y) * H) < spacing || points.length >= CAPS.strokePoints * 2) return;
          if (pointCount({ masks: all, spots: params.spots }) >= CAPS.points) return;
          nextPoints = [...points, clampPos(q.x), clampPos(q.y)];
        }
        last = q;
        current = { ...current, strokes: [...current.strokes!.slice(0, -1), { ...stroke, points: nextPoints }] };
        all = all.map((m) => (m.id === current.id ? current : m));
        setMasks(all, 'stroke');
      });
      return;
    }
    if (tool === 'linear' || tool === 'radial') {
      if (masks.length >= CAPS.masks) return;
      const made = newMask(tool, masks, maskName(tool));
      let shaped = false;
      follow((p) => {
        const q = fromScreen(p);
        const shape: Mask = tool === 'linear'
          ? { ...made, linear: { x1: clampPos(at.x), y1: clampPos(at.y), x2: clampPos(q.x), y2: clampPos(q.y) } }
          : { ...made, radial: radialFrom(at, q, W, H) };
        if (tool === 'linear' && Math.hypot(shape.linear!.x2 - shape.linear!.x1, shape.linear!.y2 - shape.linear!.y1) < 0.002) return;
        if (!shaped) { setMaskId(made.id); onMaskMade(); }
        shaped = true;
        setMasks([...masks, shape], `draw:${made.id}`);
      }, undefined, start);
      return;
    }
    if (tool === 'spot') {
      const points = [clampPos(at.x), clampPos(at.y)];
      setDraft({ points, radius: spotSettings.size });
      setPicked(null);
      let last = at;
      const spacing = (spotSettings.size * long) / 2;
      follow((p) => {
        const q = fromScreen(p);
        if (Math.hypot((q.x - last.x) * W, (q.y - last.y) * H) < spacing || points.length >= CAPS.spotPoints * 2) return;
        last = q;
        points.push(clampPos(q.x), clampPos(q.y));
        setDraft({ points: [...points], radius: spotSettings.size });
      }, () => {
        setDraft(null);
        if (params.spots.length >= CAPS.spots || pointCount(params) + points.length / 2 > CAPS.points) return;
        const shape = { points: [...points], radius: spotSettings.size };
        const made: Spot = { kind: spotSettings.kind, feather: spotSettings.feather, opacity: spotSettings.opacity, ...shape, ...pickSource(shape) };
        edit({ type: 'spots', spots: [...params.spots, made] });
        setPicked({ kind: 'spot', index: params.spots.length });
      });
      return;
    }
    if (tool === 'redeye') {
      setPicked(null);
      let radius = eyeSettings.size;
      setDraft({ points: [clampPos(at.x), clampPos(at.y)], radius });
      follow((p) => {
        const q = fromScreen(p);
        radius = Math.min(RANGES.eyeRadius[1], Math.max(RANGES.eyeRadius[0], Math.hypot((q.x - at.x) * W, (q.y - at.y) * H) / long));
        setDraft({ points: [clampPos(at.x), clampPos(at.y)], radius });
      }, () => {
        setDraft(null);
        if (params.redEye.length >= CAPS.redEye) return;
        const made: RedEye = { x: clampPos(at.x), y: clampPos(at.y), radius: Math.round(radius * 10000) / 10000, pupil: eyeSettings.pupil, darken: eyeSettings.darken };
        edit({ type: 'redEye', redEye: [...params.redEye, made] });
        setPicked({ kind: 'eye', index: params.redEye.length });
      }, start);
    }
  };

  // ---- handles: a drag of one changes one thing, as one step.
  const handle = (onMove: (q: Point) => void) => (event: React.PointerEvent) => {
    if (event.button !== 0) return;
    event.preventDefault();
    event.stopPropagation();
    follow((p) => onMove(fromScreen(p)));
  };

  // Delete or Backspace takes away the spot or eye picked (outside text
  // fields, and not while a dialog is over the editor: the key is its).
  const editorIsTop = useContext(EditorIsTop);
  useEffect(() => {
    if (!picked) return undefined;
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Delete' && event.key !== 'Backspace') return;
      if (!editorIsTop()) return;
      const target = event.target as HTMLElement | null;
      if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable)) return;
      event.preventDefault();
      if (picked.kind === 'spot') edit({ type: 'spots', spots: params.spots.filter((_, i) => i !== picked.index) });
      else edit({ type: 'redEye', redEye: params.redEye.filter((_, i) => i !== picked.index) });
      setPicked(null);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [picked, params.spots, params.redEye, edit, setPicked, editorIsTop]);

  const path = (points: number[], dx = 0, dy = 0) => {
    const screen = [];
    for (let i = 0; i < points.length; i += 2) screen.push(toScreen({ x: points[i] + dx, y: points[i + 1] + dy }));
    return screen;
  };
  const line = (pts: Point[]) => pts.map((p, i) => `${i ? 'L' : 'M'}${p.x.toFixed(1)} ${p.y.toFixed(1)}`).join(' ');
  const outline = (points: number[], radius: number, dx = 0, dy = 0) => {
    const pts = path(points, dx, dy);
    const r = lengthOnScreen(radius);
    if (pts.length === 1) return <circle cx={pts[0].x} cy={pts[0].y} r={r} />;
    // A painted spot: its width faint, its line drawn, so the picture under it stays in view.
    const d = line(pts);
    return (
      <>
        <path d={d} strokeWidth={2 * r} strokeOpacity={0.18} strokeLinecap="round" strokeLinejoin="round" />
        <path d={d} strokeWidth={1.5} strokeLinecap="round" strokeLinejoin="round" />
      </>
    );
  };

  const shapeHandles = mask && (tool === 'linear' || tool === 'radial' || tool === null) ? gradientHandles(mask) : null;
  function gradientHandles(m: Mask) {
    if (m.kind === 'linear' && m.linear) {
      const { x1, y1, x2, y2 } = m.linear;
      const a = toScreen({ x: x1, y: y1 });
      const b = toScreen({ x: x2, y: y2 });
      const mid = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
      const length = Math.hypot(b.x - a.x, b.y - a.y) || 1;
      const n = { x: -(b.y - a.y) / length, y: (b.x - a.x) / length };
      const reach = Math.hypot(image.width, image.height);
      const across = (p: Point) => `M${p.x - n.x * reach} ${p.y - n.y * reach} L${p.x + n.x * reach} ${p.y + n.y * reach}`;
      const moveEnd = (which: 1 | 2) => handle((q) => replaceMask({ ...m, linear: { ...m.linear!, [`x${which}`]: clampPos(q.x), [`y${which}`]: clampPos(q.y) } }, `${m.id}:end${which}`));
      const moveAll = (event: React.PointerEvent) => {
        const from = fromScreen(local(event));
        const start = m.linear!;
        handle((q) => replaceMask({ ...m, linear: {
          x1: clampPos(start.x1 + q.x - from.x), y1: clampPos(start.y1 + q.y - from.y), x2: clampPos(start.x2 + q.x - from.x), y2: clampPos(start.y2 + q.y - from.y),
        } }, `${m.id}:move`))(event);
      };
      return (
        <g data-testid="linear-handles">
          {/* The lines end at the picture's edges; the handles may lie beyond them. */}
          <g clipPath="url(#local-overlay-picture)">
            <path d={across(a)} className="stroke-white" strokeWidth={1.5} />
            <path d={across(mid)} className="stroke-white" strokeWidth={1} strokeDasharray="6 4" />
            <path d={across(b)} className="stroke-white" strokeWidth={1.5} />
          </g>
          <circle cx={a.x} cy={a.y} r={7} className="fill-white stroke-black cursor-move" role="slider" aria-label={t('photoEditor.masks.handleStart', 'Start of the gradient')} onPointerDown={moveEnd(1)} />
          <circle cx={mid.x} cy={mid.y} r={6} className="fill-[var(--ui-accent-strong)] stroke-white cursor-move" role="slider" aria-label={t('photoEditor.masks.handleMove', 'Move the gradient')} onPointerDown={moveAll} />
          <circle cx={b.x} cy={b.y} r={7} className="fill-white stroke-black cursor-move" role="slider" aria-label={t('photoEditor.masks.handleEnd', 'End of the gradient')} onPointerDown={moveEnd(2)} />
        </g>
      );
    }
    if (m.kind === 'radial' && m.radial) {
      const r = m.radial;
      const centre = { x: r.cx * W, y: r.cy * H };
      const angle = (r.angle * Math.PI) / 180;
      const along = { x: Math.cos(angle), y: Math.sin(angle) };
      const across = { x: -Math.sin(angle), y: Math.cos(angle) };
      const atAxes = (u: number, v: number) => toScreen({
        x: (centre.x + (along.x * u + across.x * v) * long) / W,
        y: (centre.y + (along.y * u + across.y * v) * long) / H,
      });
      const ring = (k: number) => line(Array.from({ length: ELLIPSE_POINTS + 1 }, (_, i) => {
        const a = (2 * Math.PI * i) / ELLIPSE_POINTS;
        return atAxes(Math.cos(a) * r.rx * k, Math.sin(a) * r.ry * k);
      }));
      const c = toScreen({ x: r.cx, y: r.cy });
      const ex = atAxes(r.rx, 0);
      const ey = atAxes(0, r.ry);
      const turn = atAxes(0, -r.ry * 1.25);
      // A pointer in source pixels from the centre, on the ellipse's own axes.
      const axes = (q: Point) => {
        const dx = q.x * W - centre.x;
        const dy = q.y * H - centre.y;
        return { u: (dx * along.x + dy * along.y) / long, v: (dx * across.x + dy * across.y) / long };
      };
      const size = (key: 'rx' | 'ry') => handle((q) => {
        const { u, v } = axes(q);
        const value = Math.min(RANGES.radialRadius[1], Math.max(RANGES.radialRadius[0], Math.abs(key === 'rx' ? u : v)));
        replaceMask({ ...m, radial: { ...r, [key]: Math.round(value * 10000) / 10000 } }, `${m.id}:${key}`);
      });
      const rotate = handle((q) => {
        const deg = (Math.atan2(q.y * H - centre.y, q.x * W - centre.x) * 180) / Math.PI + 90;
        const wrapped = ((deg + 540) % 360) - 180;
        replaceMask({ ...m, radial: { ...r, angle: Math.round(wrapped * 100) / 100 } }, `${m.id}:angle`);
      });
      const moveCentre = handle((q) => replaceMask({ ...m, radial: { ...r, cx: clampPos(q.x), cy: clampPos(q.y) } }, `${m.id}:move`));
      return (
        <g data-testid="radial-handles">
          <path d={ring(1)} className="fill-none stroke-white" strokeWidth={1.5} />
          {r.feather > 0 && <path d={ring(1 - r.feather / 100)} className="fill-none stroke-white" strokeWidth={1} strokeDasharray="5 4" />}
          <line x1={c.x} y1={c.y} x2={turn.x} y2={turn.y} className="stroke-white" strokeWidth={1} />
          <circle cx={c.x} cy={c.y} r={6} className="fill-[var(--ui-accent-strong)] stroke-white cursor-move" role="slider" aria-label={t('photoEditor.masks.handleMove', 'Move the gradient')} onPointerDown={moveCentre} />
          <circle cx={ex.x} cy={ex.y} r={6} className="fill-white stroke-black cursor-ew-resize" role="slider" aria-label={t('photoEditor.masks.handleWidth', 'Width of the gradient')} onPointerDown={size('rx')} />
          <circle cx={ey.x} cy={ey.y} r={6} className="fill-white stroke-black cursor-ns-resize" role="slider" aria-label={t('photoEditor.masks.handleHeight', 'Height of the gradient')} onPointerDown={size('ry')} />
          <circle cx={turn.x} cy={turn.y} r={6} className="fill-white stroke-black cursor-grab" role="slider" aria-label={t('photoEditor.masks.handleRotate', 'Turn the gradient')} onPointerDown={rotate} />
        </g>
      );
    }
    return null;
  }

  const spotLayer = tool === 'spot' && (
    <g data-testid="spots">
      {params.spots.map((s, i) => {
        const chosen = picked?.kind === 'spot' && picked.index === i;
        const target = path(s.points)[0];
        const source = path(s.points, s.dx, s.dy)[0];
        const pick = (event: React.PointerEvent) => { setPicked({ kind: 'spot', index: i }); event.stopPropagation(); };
        const moveSource = (event: React.PointerEvent) => {
          pick(event);
          const from = fromScreen(local(event));
          handle((q) => edit({
            type: 'spots',
            spots: params.spots.map((o, j) => (j === i ? { ...o, ...sourceOffset(s.dx + q.x - from.x, s.dy + q.y - from.y) } : o)),
            gesture: `${i}:source`,
          }))(event);
        };
        return (
          <g key={i} className={chosen ? 'text-[var(--ui-accent-strong)]' : 'text-white'}>
            <line x1={target.x} y1={target.y} x2={source.x} y2={source.y} stroke="currentColor" strokeWidth={1} strokeDasharray="3 3" />
            <g fill="none" stroke="currentColor" strokeOpacity={0.9} onPointerDown={pick} className="cursor-pointer" data-testid={`spot-${i}`}>{outline(s.points, s.radius)}</g>
            <g fill="none" stroke="currentColor" strokeOpacity={0.9} strokeDasharray="4 3" onPointerDown={moveSource} className="cursor-move" data-testid={`spot-source-${i}`}
              role="slider" aria-label={t('photoEditor.retouch.source', 'Source of the spot')}>{outline(s.points, s.radius, s.dx, s.dy)}</g>
          </g>
        );
      })}
    </g>
  );
  const eyeLayer = tool === 'redeye' && (
    <g data-testid="red-eyes">
      {params.redEye.map((e, i) => {
        const chosen = picked?.kind === 'eye' && picked.index === i;
        const c = toScreen({ x: e.x, y: e.y });
        const move = (event: React.PointerEvent) => {
          setPicked({ kind: 'eye', index: i });
          handle((q) => edit({ type: 'redEye', redEye: params.redEye.map((o, j) => (j === i ? { ...o, x: clampPos(q.x), y: clampPos(q.y) } : o)), gesture: `${i}:move` }))(event);
        };
        return (
          <g key={i} className={chosen ? 'text-[var(--ui-accent-strong)]' : 'text-white'}>
            <circle cx={c.x} cy={c.y} r={lengthOnScreen(e.radius)} fill="none" stroke="currentColor" strokeWidth={1.5} className="cursor-move" onPointerDown={move} data-testid={`eye-${i}`} />
            <circle cx={c.x} cy={c.y} r={lengthOnScreen(e.radius) * (e.pupil / 100)} fill="none" stroke="currentColor" strokeDasharray="3 3" pointerEvents="none" />
          </g>
        );
      })}
    </g>
  );
  const draftLayer = draft && (
    <g fill="none" className="stroke-[var(--ui-accent-strong)]" strokeOpacity={0.9} data-testid="local-draft">{outline(draft.points, draft.radius)}</g>
  );
  // The cursor of the brush, a new spot or a new red eye: its size, and where its feather starts, at any zoom.
  const cursorSize = tool === 'brush' ? { size: brush.size, inner: 1 - brush.feather / 100 }
    : tool === 'spot' ? { size: spotSettings.size, inner: 1 - spotSettings.feather / 100 }
      : tool === 'redeye' ? { size: eyeSettings.size, inner: eyeSettings.pupil / 100 } : null;
  const cursor = cursorSize && hover && !draft && (
    <g pointerEvents="none" data-testid={`${tool}-cursor`}>
      <circle cx={hover.x} cy={hover.y} r={lengthOnScreen(cursorSize.size)} fill="none" className="stroke-white" strokeWidth={1.5} />
      <circle cx={hover.x} cy={hover.y} r={lengthOnScreen(cursorSize.size) * cursorSize.inner} fill="none" className="stroke-white" strokeWidth={1} strokeDasharray="3 3" />
    </g>
  );
  const label: Record<NonNullable<LocalTool>, string> = {
    brush: t('photoEditor.masks.brushArea', 'Paint the mask'),
    linear: t('photoEditor.masks.linearArea', 'Drag to draw a linear gradient'),
    radial: t('photoEditor.masks.radialArea', 'Drag to draw a radial gradient'),
    spot: t('photoEditor.retouch.spotArea', 'Click or paint over a spot to remove it'),
    redeye: t('photoEditor.retouch.eyeArea', 'Click or drag over a red eye'),
  };

  return (
    <svg
      ref={svgRef}
      data-testid="local-overlay"
      className={`absolute inset-0 h-full w-full overflow-visible ${tool ? (tool === 'linear' || tool === 'radial' ? 'cursor-crosshair' : 'cursor-none') : 'pointer-events-none'}`}
      width={image.width}
      height={image.height}
      role={tool ? 'application' : undefined}
      aria-label={tool ? label[tool] : undefined}
      onPointerDown={onPointerDown}
      onPointerMove={(event) => setHover(local(event))}
      onPointerLeave={() => setHover(null)}
      onDoubleClick={(event) => { if (tool) event.stopPropagation(); }}
    >
      <defs><clipPath id="local-overlay-picture"><rect x={0} y={0} width={image.width} height={image.height} /></clipPath></defs>
      <g className="pointer-events-auto">
        {shapeHandles}
        {spotLayer}
        {eyeLayer}
      </g>
      {draftLayer}
      {cursor}
    </svg>
  );
};

/** A radial gradient dragged from its centre `a` to `b`: a circle through b, in the source frame. */
function radialFrom(a: Point, b: Point, W: number, H: number) {
  const long = Math.max(W, H);
  const radius = Math.min(RANGES.radialRadius[1], Math.max(RANGES.radialRadius[0], Math.hypot((b.x - a.x) * W, (b.y - a.y) * H) / long));
  const r = Math.round(radius * 10000) / 10000;
  return { cx: clampPos(a.x), cy: clampPos(a.y), rx: r, ry: r, angle: 0, feather: 50 };
}

/** A spot's source offset as stored: within the photo's sides, rounded, never on the spot itself. */
function sourceOffset(dx: number, dy: number) {
  const round = (v: number) => Math.max(-RANGES.offset, Math.min(RANGES.offset, Math.round(v * 10000) / 10000)) + 0;
  const x = round(dx);
  const y = round(dy);
  return x === 0 && y === 0 ? { dx: 0, dy: 0.0001 } : { dx: x, dy: y };
}
