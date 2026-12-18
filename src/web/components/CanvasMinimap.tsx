import type React from "react";
import { useMemo, useRef, useState } from "react";
import type { CanvasItem, CommentThread, Section } from "../../shared/types.js";
import { clamp, type DisplayLayout } from "../canvas/layout.js";

interface Bounds {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
  width: number;
  height: number;
}

interface CanvasMinimapProps {
  bounds: Bounds | null;
  sections: Section[];
  items: CanvasItem[];
  comments: CommentThread[];
  displayLayout: DisplayLayout;
  cam: { x: number; y: number; zoom: number };
  stageSize: { w: number; h: number };
  getCommentWorldPos: (c: CommentThread) => { wx: number; wy: number };
  onPanToWorldPoint: (wx: number, wy: number) => void;
}

export const CanvasMinimap: React.FC<CanvasMinimapProps> = ({
  bounds,
  sections,
  items,
  comments,
  displayLayout,
  cam,
  stageSize,
  getCommentWorldPos,
  onPanToWorldPoint,
}) => {
  const dragRef = useRef<{
    pointerId: number;
    rect: DOMRect;
    vbMinX: number;
    vbMinY: number;
    vbW: number;
    vbH: number;
  } | null>(null);
  const [dragging, setDragging] = useState(false);

  const data = useMemo(() => {
    const vpMinX = -cam.x / cam.zoom;
    const vpMinY = -cam.y / cam.zoom;
    const vpW = stageSize.w / cam.zoom;
    const vpH = stageSize.h / cam.zoom;

    // Adapt minimap container aspect ratio to content bounds so box stays steady while panning/zooming
    const contentW = Math.max(1, bounds ? bounds.maxX - bounds.minX + 240 : 1800);
    const contentH = Math.max(1, bounds ? bounds.maxY - bounds.minY + 240 : 1300);
    const contentRatio = contentW / contentH;
    const maxBoxW = Math.min(212, Math.max(96, Math.round(stageSize.w * 0.28)));
    const maxBoxH = Math.min(216, Math.max(96, Math.round(stageSize.h * 0.34)));
    const targetArea = 19200;
    const boxW = clamp(Math.round(Math.sqrt(targetArea * contentRatio)), 72, maxBoxW);
    const boxH = clamp(Math.round(Math.sqrt(targetArea / contentRatio)), 76, maxBoxH);

    const minX = Math.min(bounds ? bounds.minX - 200 : -400, vpMinX);
    const minY = Math.min(bounds ? bounds.minY - 200 : -300, vpMinY);
    const maxX = Math.max(bounds ? bounds.maxX + 200 : 1400, vpMinX + vpW);
    const maxY = Math.max(bounds ? bounds.maxY + 200 : 1000, vpMinY + vpH);
    const w = Math.max(1, maxX - minX);
    const h = Math.max(1, maxY - minY);

    const inset = 8;
    const innerW = Math.max(1, boxW - inset * 2);
    const innerH = Math.max(1, boxH - inset * 2);
    const svgScale = Math.min(innerW / w, innerH / h);
    const pxToWorld = 1 / svgScale;

    const renderW = w * svgScale;
    const renderH = h * svgScale;
    const offsetX = (boxW - renderW) / 2;
    const offsetY = (boxH - renderH) / 2;
    const vbMinX = minX - offsetX * pxToWorld;
    const vbMinY = minY - offsetY * pxToWorld;
    const vbW = boxW * pxToWorld;
    const vbH = boxH * pxToWorld;

    const vpPxW = vpW * svgScale;
    const vpPxH = vpH * svgScale;
    const isTinyVp = vpPxW < 14 || vpPxH < 14;
    const vpCx = vpMinX + vpW / 2;
    const vpCy = vpMinY + vpH / 2;

    return {
      boxW,
      boxH,
      vbMinX,
      vbMinY,
      vbW,
      vbH,
      pxToWorld,
      vpMinX,
      vpMinY,
      vpW,
      vpH,
      vpCx,
      vpCy,
      isTinyVp,
    };
  }, [bounds, cam, stageSize]);

  const panToClientPoint = (
    clientX: number,
    clientY: number,
    snap: NonNullable<typeof dragRef.current>
  ) => {
    const nx = clamp((clientX - snap.rect.left) / Math.max(1, snap.rect.width), 0, 1);
    const ny = clamp((clientY - snap.rect.top) / Math.max(1, snap.rect.height), 0, 1);
    onPanToWorldPoint(snap.vbMinX + nx * snap.vbW, snap.vbMinY + ny * snap.vbH);
  };

  const handlePointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    e.stopPropagation();
    const rect = e.currentTarget.getBoundingClientRect();
    const snap = {
      pointerId: e.pointerId,
      rect,
      vbMinX: data.vbMinX,
      vbMinY: data.vbMinY,
      vbW: data.vbW,
      vbH: data.vbH,
    };
    dragRef.current = snap;
    setDragging(true);
    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {}
    panToClientPoint(e.clientX, e.clientY, snap);
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const snap = dragRef.current;
    if (!snap || snap.pointerId !== e.pointerId) return;
    e.stopPropagation();
    panToClientPoint(e.clientX, e.clientY, snap);
  };

  const handlePointerUp = (e: React.PointerEvent<HTMLDivElement>) => {
    const snap = dragRef.current;
    if (!snap || snap.pointerId !== e.pointerId) return;
    e.stopPropagation();
    dragRef.current = null;
    setDragging(false);
    try {
      e.currentTarget.releasePointerCapture(e.pointerId);
    } catch {}
  };

  return (
    <div
      className={`minimap ${dragging ? "dragging" : ""}`}
      style={{ width: data.boxW, height: data.boxH }}
      title="Click or drag to pan viewport"
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={handlePointerUp}
      onPointerCancel={handlePointerUp}
      onClick={(e) => e.stopPropagation()}
    >
      <svg viewBox={`${data.vbMinX} ${data.vbMinY} ${data.vbW} ${data.vbH}`}>
        {sections.map((s) => {
          const sg = displayLayout.sections.get(s.id);
          const sw = sg?.width ?? s.width;
          const sh = sg?.height ?? s.height;
          return (
            <rect
              key={s.id}
              x={sg?.x ?? s.x}
              y={sg?.y ?? s.y}
              width={sw}
              height={sh}
              rx={Math.min(4 * data.pxToWorld, sw * 0.2, sh * 0.2)}
              fill={`${s.color}22`}
              stroke={`${s.color}88`}
              strokeWidth={1}
              vectorEffect="non-scaling-stroke"
            />
          );
        })}
        {items.map((it) => {
          const g = displayLayout.items.get(it.id);
          const iw = g?.width ?? it.width;
          const ih = g?.height ?? it.height;
          return (
            <rect
              key={it.id}
              x={g?.x ?? it.x}
              y={g?.y ?? it.y}
              width={iw}
              height={ih}
              rx={Math.min(2 * data.pxToWorld, iw * 0.25, ih * 0.25)}
              fill={it.kind === "note" ? "var(--minimap-note)" : "var(--minimap-item)"}
              opacity={0.85}
            />
          );
        })}
        {comments
          .filter((c) => c.status === "open")
          .map((c) => {
            const { wx, wy } = getCommentWorldPos(c);
            return (
              <circle
                key={c.id}
                cx={wx}
                cy={wy}
                r={2.5 * data.pxToWorld}
                fill="var(--pin-open)"
              />
            );
          })}
        {data.isTinyVp && (() => {
          const tick = 5.5 * data.pxToWorld;
          const pad = 1.5 * data.pxToWorld;
          const left = data.vbMinX;
          const right = data.vbMinX + data.vbW;
          const top = data.vbMinY;
          const bottom = data.vbMinY + data.vbH;
          return (
            <g pointerEvents="none">
              <line
                x1={left}
                y1={data.vpCy}
                x2={right}
                y2={data.vpCy}
                stroke="var(--minimap-guide)"
                strokeWidth={1}
                vectorEffect="non-scaling-stroke"
              />
              <line
                x1={data.vpCx}
                y1={top}
                x2={data.vpCx}
                y2={bottom}
                stroke="var(--minimap-guide)"
                strokeWidth={1}
                vectorEffect="non-scaling-stroke"
              />
              <line
                x1={left + pad}
                y1={data.vpCy}
                x2={left + pad + tick}
                y2={data.vpCy}
                stroke="var(--minimap-vp-stroke)"
                strokeWidth={2}
                strokeLinecap="round"
                vectorEffect="non-scaling-stroke"
              />
              <line
                x1={right - pad - tick}
                y1={data.vpCy}
                x2={right - pad}
                y2={data.vpCy}
                stroke="var(--minimap-vp-stroke)"
                strokeWidth={2}
                strokeLinecap="round"
                vectorEffect="non-scaling-stroke"
              />
              <line
                x1={data.vpCx}
                y1={top + pad}
                x2={data.vpCx}
                y2={top + pad + tick}
                stroke="var(--minimap-vp-stroke)"
                strokeWidth={2}
                strokeLinecap="round"
                vectorEffect="non-scaling-stroke"
              />
              <line
                x1={data.vpCx}
                y1={bottom - pad - tick}
                x2={data.vpCx}
                y2={bottom - pad}
                stroke="var(--minimap-vp-stroke)"
                strokeWidth={2}
                strokeLinecap="round"
                vectorEffect="non-scaling-stroke"
              />
            </g>
          );
        })()}
        <rect
          x={data.vpMinX}
          y={data.vpMinY}
          width={data.vpW}
          height={data.vpH}
          fill="none"
          stroke="var(--minimap-vp-halo)"
          strokeWidth={3}
          vectorEffect="non-scaling-stroke"
        />
        <rect
          x={data.vpMinX}
          y={data.vpMinY}
          width={data.vpW}
          height={data.vpH}
          fill="var(--minimap-vp-fill)"
          stroke="var(--minimap-vp-stroke)"
          strokeWidth={1.5}
          vectorEffect="non-scaling-stroke"
        />
      </svg>
    </div>
  );
};
