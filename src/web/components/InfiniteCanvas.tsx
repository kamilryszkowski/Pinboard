import React, {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  ChevronDown,
  Download,
  LayoutGrid,
  Maximize2,
  MessageSquarePlus,
  Minus,
  Plus,
  Scan,
  StickyNote,
  Trash2,
  Upload,
} from "lucide-react";
import type { CanvasItem, CommentThread, ItemRevision, Section } from "../../shared/types.js";
import { MOD_KEY } from "../utils.js";
import type { DraftPin } from "./CommentPopover.js";

export type CanvasTool = "comment" | "select" | "hand";

export interface Camera {
  x: number;
  y: number;
  zoom: number;
}

export interface InfiniteCanvasHandle {
  fitAll: () => void;
  focusComment: (comment: CommentThread) => void;
  focusItem: (item: CanvasItem) => void;
  focusItems: (itemIds: string[]) => void;
  zoomIn: () => void;
  zoomOut: () => void;
  resetZoom: () => void;
}

interface InfiniteCanvasProps {
  pageId: string;
  sections: Section[];
  items: CanvasItem[];
  comments: CommentThread[];
  tool: CanvasTool;
  hidePins: boolean;
  showResolvedPins: boolean;
  compareMode: boolean;
  beforeRevisionOverrides: Record<string, string>;
  viewRevisionOverrides: Record<string, string>;
  activeCommentId: string | null;
  draftPins: DraftPin[];
  activeDraftId: string | null;
  onSelectComment: (comment: CommentThread | null, screenAnchor?: { x: number; y: number }) => void;
  onStartDraft: (draft: Omit<DraftPin, "id" | "body" | "attachments">) => void;
  onSelectDraft: (draft: DraftPin, anchor: { x: number; y: number }) => void;
  onDismissDraft: () => void;
  onSelectBeforeRevision: (itemId: string, revisionId: string) => void;
  onSelectViewRevision: (itemId: string, revisionId: string) => void;
  onMoveComment: (commentId: string, x: number, y: number) => void;
  onMoveItem: (itemId: string, x: number, y: number) => void;
  onMoveSection: (sectionId: string, x: number, y: number, dx: number, dy: number) => void;
  onDeleteItem: (itemId: string) => void;
  onUploadRevision: (item: CanvasItem) => void;
  onUploadAt: (worldPos: { x: number; y: number }) => void;
  onAddNoteAt: (worldPos: { x: number; y: number }) => void;
  onAutoLayout: () => void;
  onDropFiles: (files: File[], worldPos: { x: number; y: number }) => void;
  onOpenLightbox: (src: string, caption: string) => void;
  onAnchorChange: (anchor: { x: number; y: number } | null) => void;
}

type CanvasContextMenu =
  | {
      kind: "asset";
      screenX: number;
      screenY: number;
      item: CanvasItem;
      revision: ItemRevision;
      pinX: number;
      pinY: number;
    }
  | {
      kind: "note";
      screenX: number;
      screenY: number;
      item: CanvasItem;
    }
  | {
      kind: "canvas";
      screenX: number;
      screenY: number;
      worldX: number;
      worldY: number;
    };

function triggerAssetDownload(item: CanvasItem, rev: ItemRevision) {
  const rawExt = rev.assetUrl.split(".").pop()?.split("?")[0]?.toLowerCase() || "png";
  const ext = /^[a-z0-9]{2,5}$/.test(rawExt) ? rawExt : "png";
  const baseSlug =
    item.title
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "") || "asset";
  const a = document.createElement("a");
  a.href = rev.assetUrl;
  a.download = `${baseSlug}-v${rev.version}.${ext}`;
  document.body.appendChild(a);
  a.click();
  a.remove();
}

const MIN_ZOOM = 0.08;
const MAX_ZOOM = 6;
const CARD_HEADER_OFFSET = 32; // visual offset from card top to image frame top
const COMPARE_GAP = 20;
const COMPARE_SUBHEADER_OFFSET = 30;

function clamp(v: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, v));
}

function formatKb(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function getLatestRevision(item: CanvasItem): ItemRevision | undefined {
  return item.revisions[item.revisions.length - 1];
}

function getRevisionHeight(itemWidth: number, rev: ItemRevision | undefined, fallbackHeight: number): number {
  if (rev && rev.naturalWidth > 0 && rev.naturalHeight > 0) {
    return Math.max(1, Math.round(itemWidth * (rev.naturalHeight / rev.naturalWidth)));
  }
  return fallbackHeight;
}

/**
 * Returns the exact screen-space bounding box of the rendered image pixels inside an `<img>`
 * using `object-fit: contain`, so pin percentages map 1:1 to natural image pixels even on
 * ultra-wide banners or extreme aspect ratios.
 */
function getContainedImageRect(containerEl: HTMLElement): { left: number; top: number; width: number; height: number } {
  const imgEl = containerEl.querySelector("img");
  const rect = (imgEl || containerEl).getBoundingClientRect();
  if (!imgEl || !imgEl.naturalWidth || !imgEl.naturalHeight || rect.width <= 0 || rect.height <= 0) {
    return { left: rect.left, top: rect.top, width: Math.max(1, rect.width), height: Math.max(1, rect.height) };
  }
  const natRatio = imgEl.naturalWidth / imgEl.naturalHeight;
  const boxRatio = rect.width / rect.height;
  if (Math.abs(natRatio - boxRatio) < 0.005) {
    return { left: rect.left, top: rect.top, width: rect.width, height: rect.height };
  }
  if (natRatio > boxRatio) {
    const renderedH = rect.width / natRatio;
    return {
      left: rect.left,
      top: rect.top + (rect.height - renderedH) / 2,
      width: rect.width,
      height: Math.max(1, renderedH),
    };
  }
  const renderedW = rect.height * natRatio;
  return {
    left: rect.left + (rect.width - renderedW) / 2,
    top: rect.top,
    width: Math.max(1, renderedW),
    height: rect.height,
  };
}

function formatRevisionOption(r: ItemRevision, item: CanvasItem): string {
  const len = item.revisions.length;
  const isLatest = r.id === item.revisions[len - 1]?.id;
  const isPrev = len > 1 && r.id === item.revisions[len - 2]?.id;
  const suffix = r.label ? ` · ${r.label}` : "";
  if (isLatest) return `Latest · v${r.version}${suffix}`;
  if (isPrev) return `Prev · v${r.version}${suffix}`;
  return `v${r.version}${suffix}`;
}

export const InfiniteCanvas = forwardRef<InfiniteCanvasHandle, InfiniteCanvasProps>(
  (
    {
      pageId,
      sections,
      items,
      comments,
      tool,
      hidePins,
      showResolvedPins,
      compareMode,
      beforeRevisionOverrides,
      viewRevisionOverrides,
      activeCommentId,
      draftPins,
      activeDraftId,
      onSelectComment,
      onStartDraft,
      onSelectDraft,
      onDismissDraft,
      onSelectBeforeRevision,
      onSelectViewRevision,
      onMoveComment,
      onMoveItem,
      onMoveSection,
      onDeleteItem,
      onUploadRevision,
      onUploadAt,
      onAddNoteAt,
      onAutoLayout,
      onDropFiles,
      onOpenLightbox,
      onAnchorChange,
    },
    ref
  ) => {
    const stageRef = useRef<HTMLDivElement | null>(null);
    const contextMenuRef = useRef<HTMLDivElement | null>(null);
    const [contextMenu, setContextMenu] = useState<CanvasContextMenu | null>(null);
    const [cam, setCam] = useState<Camera>({ x: 60, y: 60, zoom: 0.85 });
    const camRef = useRef(cam);
    camRef.current = cam;

    const [stageSize, setStageSize] = useState({ w: 1200, h: 800 });
    const [spacePressed, setSpacePressed] = useState(false);
    const [isPanning, setIsPanning] = useState(false);
    const [selectedItemId, setSelectedItemId] = useState<string | null>(null);
    const [dragOver, setDragOver] = useState(false);
    const [dropCursor, setDropCursor] = useState<{ x: number; y: number } | null>(null);

    // Local transient offsets during drag for zero-lag 60fps interaction
    const [itemDrag, setItemDrag] = useState<{ id: string; dx: number; dy: number } | null>(null);
    const [sectionDrag, setSectionDrag] = useState<{ id: string; dx: number; dy: number } | null>(null);
    const [pinDrag, setPinDrag] = useState<{ id: string; x: number; y: number } | null>(null);
    const suppressNextImageClickRef = useRef(false);

    const itemMap = useMemo(() => new Map(items.map((i) => [i.id, i])), [items]);

    // Resolve displayed revision(s) per card:
    // - Default view (and Right/After pane in compare mode): Latest revision unless manually overridden.
    // - Left/Before pane in compare mode: Previous revision (v[n-1]) unless manually overridden.
    const resolveRevisions = useCallback(
      (item: CanvasItem) => {
        const latest = getLatestRevision(item);
        const viewId = viewRevisionOverrides[item.id];
        const afterRev = (viewId && item.revisions.find((r) => r.id === viewId)) || latest;
        const afterIdx = afterRev ? item.revisions.findIndex((r) => r.id === afterRev.id) : -1;
        const defaultBefore =
          item.revisions.length > 1
            ? item.revisions[afterIdx > 0 ? afterIdx - 1 : 0]
            : undefined;
        const beforeId = beforeRevisionOverrides[item.id];
        const beforeRev =
          (beforeId && item.revisions.find((r) => r.id === beforeId)) || defaultBefore;
        const isCompare = compareMode && item.kind === "image" && item.revisions.length > 1 && !!beforeRev && !!afterRev;
        return { latest, beforeRev, afterRev, isCompare };
      },
      [compareMode, beforeRevisionOverrides, viewRevisionOverrides]
    );

    // Render-time display geometry:
    // 1. Horizontal: when side-by-side compare is ON, expanded multi-revision cards shift sibling
    //    cards to their right on the same row and widen enclosing sections cleanly.
    // 2. Vertical: when a card's displayed revision is shorter or taller than its initial (v1)
    //    revision (e.g. v2 shrank a tall page, or side-by-side opened a taller v1), pull up or
    //    push down subsequent rows and stacked sections so there are never huge dead gaps or
    //    overlaps — all at render time with zero DB mutation.
    const displayLayout = useMemo(() => {
      const CARD_CHROME_H = 76;
      const MIN_ROW_GAP = 44;
      const MIN_COL_GAP = 36;
      const SECTION_PAD_X = 48;
      const SECTION_PAD_BOTTOM = 48;
      const MIN_SECTION_GAP = 48;

      const itemGeom = new Map<
        string,
        {
          x: number;
          y: number;
          width: number;
          height: number;
          isCompare: boolean;
          beforeH: number;
          afterH: number;
        }
      >();
      const sectionGeom = new Map<string, { x: number; y: number; width: number; height: number }>();

      // Helper to lay out rows inside a container (a section or root canvas)
      const layoutBucket = (bucket: CanvasItem[], containerShiftX: number, containerShiftY: number) => {
        const sorted = [...bucket].sort((a, b) => a.y - b.y || a.x - b.x);
        const rows: CanvasItem[][] = [];
        for (const it of sorted) {
          const lastRow = rows[rows.length - 1];
          if (lastRow && Math.abs(it.y - lastRow[0].y) <= 80) {
            lastRow.push(it);
          } else {
            rows.push([it]);
          }
        }

        let rowShiftY = 0;
        let prevRowDisplayBottom: number | null = null;
        let maxRight = -Infinity;
        let maxBottom = -Infinity;

        for (const row of rows) {
          row.sort((a, b) => a.x - b.x);

          // Enforce non-overlap floor against the previous row's actual rendered bottom
          if (prevRowDisplayBottom !== null) {
            const candidateRowTop = row[0].y + containerShiftY + rowShiftY;
            const minAllowedTop = prevRowDisplayBottom + MIN_ROW_GAP;
            if (candidateRowTop < minAllowedTop) {
              rowShiftY += minAllowedTop - candidateRowTop;
            }
          }

          let shiftX = 0;
          let prevRight: number | null = null;
          let rowBaselineH = 0;
          let rowDisplayedH = 0;
          let thisRowDisplayBottom = -Infinity;

          for (const it of row) {
            const displayY = it.y + containerShiftY + rowShiftY;
            let displayX = it.x + containerShiftX + shiftX;
            if (prevRight !== null && displayX < prevRight + MIN_COL_GAP) {
              const bumpX = prevRight + MIN_COL_GAP - displayX;
              shiftX += bumpX;
              displayX += bumpX;
            }

            if (it.kind !== "image") {
              itemGeom.set(it.id, {
                x: displayX,
                y: displayY,
                width: it.width,
                height: it.height,
                isCompare: false,
                beforeH: it.height,
                afterH: it.height,
              });
              rowBaselineH = Math.max(rowBaselineH, it.height);
              rowDisplayedH = Math.max(rowDisplayedH, it.height);
              prevRight = displayX + it.width;
              maxRight = Math.max(maxRight, prevRight);
              const cardBottom = displayY + it.height + 24;
              thisRowDisplayBottom = Math.max(thisRowDisplayBottom, cardBottom);
              maxBottom = Math.max(maxBottom, cardBottom);
              continue;
            }

            const { beforeRev, afterRev, isCompare } = resolveRevisions(it);
            // Baseline against the item's stored DB height (which tracks latest uploaded revision)
            // so shorter revisions never cause negative shifts that collide with earlier cards.
            const baselineH = it.height;
            const beforeH = getRevisionHeight(it.width, beforeRev, it.height);
            const afterH = getRevisionHeight(it.width, afterRev, it.height);
            const displayW = isCompare ? it.width * 2 + COMPARE_GAP : it.width;
            const displayH = isCompare
              ? Math.max(beforeH, afterH) + COMPARE_SUBHEADER_OFFSET
              : afterH;

            itemGeom.set(it.id, {
              x: displayX,
              y: displayY,
              width: displayW,
              height: displayH,
              isCompare,
              beforeH,
              afterH,
            });

            rowBaselineH = Math.max(rowBaselineH, baselineH);
            rowDisplayedH = Math.max(rowDisplayedH, displayH);
            prevRight = displayX + displayW;
            maxRight = Math.max(maxRight, prevRight);
            const cardBottom = displayY + displayH + CARD_CHROME_H;
            thisRowDisplayBottom = Math.max(thisRowDisplayBottom, cardBottom);
            maxBottom = Math.max(maxBottom, cardBottom);

            if (isCompare) {
              shiftX += it.width + COMPARE_GAP;
            }
          }

          prevRowDisplayBottom = thisRowDisplayBottom;
          rowShiftY += rowDisplayedH - rowBaselineH;
        }

        return { maxRight, maxBottom };
      };

      // 1. Root (unsectioned) items
      const rootItems = items.filter((it) => !it.sectionId);
      if (rootItems.length > 0) {
        layoutBucket(rootItems, 0, 0);
      }

      // 2. Sections in top-to-bottom, left-to-right order — tighten each section around its displayed
      //    items and prevent vertical or horizontal overlap across sections and root items.
      const sortedSections = [...sections].sort((a, b) => a.y - b.y || a.x - b.x);
      const placedSections: Array<{
        storedX: number;
        storedY: number;
        storedRight: number;
        storedBottom: number;
        displayX: number;
        displayY: number;
        displayRight: number;
        displayBottom: number;
      }> = [];

      for (const sec of sortedSections) {
        let secDisplayX = sec.x;
        let secDisplayY = sec.y;

        // Avoid overlapping root items placed above this section
        for (const rootIt of rootItems) {
          const rg = itemGeom.get(rootIt.id);
          if (!rg) continue;
          const horizOverlap =
            rg.x < sec.x + sec.width - 10 && rg.x + rg.width > sec.x + 10;
          if (horizOverlap && rootIt.y < sec.y) {
            const rootBottom = rg.y + rg.height + (rootIt.kind === "image" ? CARD_CHROME_H : 24);
            secDisplayY = Math.max(secDisplayY, rootBottom + MIN_SECTION_GAP);
          }
        }

        // Pull up or push down relative to earlier placed sections without ever overlapping
        let pulledY: number | null = null;
        let minFloorY = -Infinity;
        for (const p of placedSections) {
          const horizOverlap =
            sec.x < p.storedRight - 10 && sec.x + sec.width > p.storedX + 10;
          if (horizOverlap && sec.y >= p.storedY) {
            const origGap = sec.y - p.storedBottom;
            if (origGap >= -20) {
              const candidate = p.displayBottom + Math.max(MIN_SECTION_GAP, origGap);
              pulledY = pulledY === null ? candidate : Math.max(pulledY, candidate);
            }
            minFloorY = Math.max(minFloorY, p.displayBottom + MIN_SECTION_GAP);
          }
        }
        if (pulledY !== null) {
          secDisplayY = Math.max(pulledY, minFloorY);
        } else if (minFloorY > secDisplayY) {
          secDisplayY = minFloorY;
        }

        // Prevent horizontal overlap with earlier placed sections on the same vertical band
        for (const p of placedSections) {
          const vertOverlap =
            secDisplayY < p.displayBottom - 10 && secDisplayY + sec.height > p.displayY + 10;
          if (vertOverlap && sec.x >= p.storedRight - 20) {
            const origGapX = Math.max(MIN_SECTION_GAP, sec.x - p.storedRight);
            secDisplayX = Math.max(secDisplayX, p.displayRight + origGapX);
          }
        }

        const secShiftX = secDisplayX - sec.x;
        const secShiftY = secDisplayY - sec.y;
        const secItems = items.filter((it) => it.sectionId === sec.id);

        let displayW = sec.width;
        let displayH = sec.height;
        if (secItems.length > 0) {
          const { maxRight, maxBottom } = layoutBucket(secItems, secShiftX, secShiftY);
          displayW = Math.max(sec.width, maxRight - secDisplayX + SECTION_PAD_X);
          displayH = Math.max(240, maxBottom - secDisplayY + SECTION_PAD_BOTTOM);
        }

        sectionGeom.set(sec.id, { x: secDisplayX, y: secDisplayY, width: displayW, height: displayH });
        placedSections.push({
          storedX: sec.x,
          storedY: sec.y,
          storedRight: sec.x + sec.width,
          storedBottom: sec.y + sec.height,
          displayX: secDisplayX,
          displayY: secDisplayY,
          displayRight: secDisplayX + displayW,
          displayBottom: secDisplayY + displayH,
        });
      }

      return { items: itemGeom, sections: sectionGeom };
    }, [items, sections, resolveRevisions]);

    // Track stage size
    useEffect(() => {
      const el = stageRef.current;
      if (!el) return;
      const update = () => setStageSize({ w: el.clientWidth, h: el.clientHeight });
      update();
      const ro = new ResizeObserver(update);
      ro.observe(el);
      return () => ro.disconnect();
    }, []);

    // Track Spacebar for Figma-style temporary hand pan (never hijack interactive controls!)
    useEffect(() => {
      const onKeyDown = (e: KeyboardEvent) => {
        const target = e.target as HTMLElement | null;
        if (
          e.code === "Space" &&
          !target?.closest("input,textarea,select,button,a,[role='button'],[contenteditable='true']")
        ) {
          e.preventDefault();
          setSpacePressed(true);
        }
      };
      const onKeyUp = (e: KeyboardEvent) => {
        if (e.code === "Space") setSpacePressed(false);
      };
      window.addEventListener("keydown", onKeyDown);
      window.addEventListener("keyup", onKeyUp);
      return () => {
        window.removeEventListener("keydown", onKeyDown);
        window.removeEventListener("keyup", onKeyUp);
      };
    }, []);

    const computeBounds = useCallback(() => {
      const boxes: Array<{ x: number; y: number; w: number; h: number }> = [];
      for (const s of sections) {
        const sg = displayLayout.sections.get(s.id);
        boxes.push({
          x: sg?.x ?? s.x,
          y: sg?.y ?? s.y,
          w: sg?.width ?? s.width,
          h: sg?.height ?? s.height,
        });
      }
      for (const it of items) {
        const g = displayLayout.items.get(it.id);
        boxes.push({
          x: g?.x ?? it.x,
          y: g?.y ?? it.y,
          w: g?.width ?? it.width,
          h: (g?.height ?? it.height) + 64,
        });
      }
      if (boxes.length === 0) return null;
      const minX = Math.min(...boxes.map((b) => b.x));
      const minY = Math.min(...boxes.map((b) => b.y));
      const maxX = Math.max(...boxes.map((b) => b.x + b.w));
      const maxY = Math.max(...boxes.map((b) => b.y + b.h));
      return { minX, minY, maxX, maxY, width: maxX - minX, height: maxY - minY };
    }, [sections, items, displayLayout]);

    const fitAll = useCallback(() => {
      const el = stageRef.current;
      const w = el?.clientWidth || stageSize.w;
      const h = el?.clientHeight || stageSize.h;
      const bounds = computeBounds();
      if (!bounds) {
        setCam({ x: 80, y: 80, zoom: 1 });
        return;
      }
      const pad = 72;
      const zoom = clamp(
        Math.min((w - pad * 2) / Math.max(1, bounds.width), (h - pad * 2) / Math.max(1, bounds.height), 1.1),
        MIN_ZOOM,
        MAX_ZOOM
      );
      const x = (w - bounds.width * zoom) / 2 - bounds.minX * zoom;
      const fitsHeight = bounds.height * zoom <= h - pad * 2;
      const y = fitsHeight ? (h - bounds.height * zoom) / 2 - bounds.minY * zoom : 48 - bounds.minY * zoom;
      setCam({ x, y, zoom });
    }, [computeBounds, stageSize.w, stageSize.h]);

    // Initial page framing: compact boards fit centered; tall vertical boards fit to width
    // at a readable zoom and start at the TOP rather than the dead center.
    const fitInitial = useCallback(() => {
      const el = stageRef.current;
      const w = el?.clientWidth || stageSize.w;
      const h = el?.clientHeight || stageSize.h;
      const bounds = computeBounds();
      if (!bounds) {
        setCam({ x: 80, y: 80, zoom: 1 });
        return;
      }
      const pad = 72;
      const widthZoom = clamp(Math.min((w - pad * 2) / Math.max(1, bounds.width), 0.95), MIN_ZOOM, 1.1);
      const fullZoom = clamp(
        Math.min((w - pad * 2) / Math.max(1, bounds.width), (h - pad * 2) / Math.max(1, bounds.height), 1.1),
        MIN_ZOOM,
        MAX_ZOOM
      );

      if (bounds.height * widthZoom > h - pad * 2 && fullZoom < 0.45) {
        const x = (w - bounds.width * widthZoom) / 2 - bounds.minX * widthZoom;
        const y = 48 - bounds.minY * widthZoom;
        setCam({ x, y, zoom: widthZoom });
        return;
      }

      const x = (w - bounds.width * fullZoom) / 2 - bounds.minX * fullZoom;
      const fitsHeight = bounds.height * fullZoom <= h - pad * 2;
      const y = fitsHeight
        ? (h - bounds.height * fullZoom) / 2 - bounds.minY * fullZoom
        : 48 - bounds.minY * fullZoom;
      setCam({ x, y, zoom: fullZoom });
    }, [computeBounds, stageSize.w, stageSize.h]);

    // Auto-fit when switching to a new page with content
    const lastFittedPageRef = useRef<string | null>(null);
    useEffect(() => {
      if (pageId && pageId !== lastFittedPageRef.current && (items.length > 0 || sections.length > 0)) {
        lastFittedPageRef.current = pageId;
        fitInitial();
      }
    }, [pageId, items.length, sections.length, fitInitial]);

    // Close custom context menu when switching pages or interacting outside
    useEffect(() => {
      setContextMenu(null);
    }, [pageId]);

    useEffect(() => {
      if (!contextMenu) return;
      const close = () => setContextMenu(null);
      const onPointerDown = (e: PointerEvent) => {
        if (contextMenuRef.current?.contains(e.target as Node)) return;
        setContextMenu(null);
      };
      const onKeyDown = (e: KeyboardEvent) => {
        if (e.key === "Escape") {
          e.stopPropagation();
          setContextMenu(null);
        }
      };
      window.addEventListener("pointerdown", onPointerDown, true);
      window.addEventListener("keydown", onKeyDown, true);
      window.addEventListener("wheel", close, { passive: true });
      window.addEventListener("resize", close);
      window.addEventListener("blur", close);
      return () => {
        window.removeEventListener("pointerdown", onPointerDown, true);
        window.removeEventListener("keydown", onKeyDown, true);
        window.removeEventListener("wheel", close);
        window.removeEventListener("resize", close);
        window.removeEventListener("blur", close);
      };
    }, [contextMenu]);

    const getAnchorWorldPos = useCallback(
      (anchor: { itemId: string | null; revisionId: string | null; x: number; y: number }, commentId?: string): { wx: number; wy: number } => {
        if (anchor.itemId) {
          const it = itemMap.get(anchor.itemId);
          if (it) {
            const g = displayLayout.items.get(it.id);
            const baseX = g?.x ?? it.x;
            const baseY = g?.y ?? it.y;
            const dx =
              (itemDrag?.id === it.id ? itemDrag.dx : 0) +
              (sectionDrag && it.sectionId === sectionDrag.id ? sectionDrag.dx : 0);
            const dy =
              (itemDrag?.id === it.id ? itemDrag.dy : 0) +
              (sectionDrag && it.sectionId === sectionDrag.id ? sectionDrag.dy : 0);
            const px = commentId && pinDrag?.id === commentId ? pinDrag.x : anchor.x;
            const py = commentId && pinDrag?.id === commentId ? pinDrag.y : anchor.y;
            if (g?.isCompare) {
              const { afterRev } = resolveRevisions(it);
              const onAfterPane = Boolean(afterRev && anchor.revisionId === afterRev.id);
              const paneX = onAfterPane ? baseX + it.width + COMPARE_GAP : baseX;
              const paneH = onAfterPane ? g.afterH : g.beforeH;
              return {
                wx: paneX + dx + (px / 100) * it.width,
                wy: baseY + dy + CARD_HEADER_OFFSET + COMPARE_SUBHEADER_OFFSET + (py / 100) * paneH,
              };
            }
            const renderedH = g?.height ?? it.height;
            return {
              wx: baseX + dx + (px / 100) * it.width,
              wy: baseY + dy + CARD_HEADER_OFFSET + (py / 100) * renderedH,
            };
          }
        }
        return { wx: anchor.x, wy: anchor.y };
      },
      [itemMap, displayLayout, resolveRevisions, itemDrag, sectionDrag, pinDrag]
    );

    const getCommentWorldPos = useCallback(
      (c: CommentThread): { wx: number; wy: number } => getAnchorWorldPos(c, c.id),
      [getAnchorWorldPos]
    );

    const worldToScreen = useCallback((wx: number, wy: number, camera = camRef.current) => {
      const rect = stageRef.current?.getBoundingClientRect();
      return {
        x: (rect?.left || 0) + wx * camera.zoom + camera.x,
        y: (rect?.top || 0) + wy * camera.zoom + camera.y,
      };
    }, []);

    // Keep popover anchor synced as user pans/zooms (for both posted comments and pending drafts)
    useEffect(() => {
      if (activeDraftId) {
        const d = draftPins.find((x) => x.id === activeDraftId);
        if (!d) return;
        const { wx, wy } = getAnchorWorldPos(d);
        onAnchorChange(worldToScreen(wx, wy, cam));
        return;
      }
      if (!activeCommentId) return;
      const c = comments.find((x) => x.id === activeCommentId);
      if (!c) return;
      const { wx, wy } = getCommentWorldPos(c);
      onAnchorChange(worldToScreen(wx, wy, cam));
    }, [activeCommentId, activeDraftId, comments, draftPins, cam, getAnchorWorldPos, getCommentWorldPos, worldToScreen, onAnchorChange]);

    const focusComment = useCallback(
      (c: CommentThread) => {
        const el = stageRef.current;
        const w = el?.clientWidth || stageSize.w;
        const h = el?.clientHeight || stageSize.h;
        const { wx, wy } = getCommentWorldPos(c);
        const targetZoom = clamp(Math.max(camRef.current.zoom, 0.95), 0.75, 1.5);
        const nextCam: Camera = {
          zoom: targetZoom,
          x: w * 0.44 - wx * targetZoom,
          y: h * 0.48 - wy * targetZoom,
        };
        setCam(nextCam);
        const rect = el?.getBoundingClientRect();
        onSelectComment(c, {
          x: (rect?.left || 0) + wx * nextCam.zoom + nextCam.x,
          y: (rect?.top || 0) + wy * nextCam.zoom + nextCam.y,
        });
      },
      [getCommentWorldPos, stageSize.w, stageSize.h, onSelectComment]
    );

    const focusItem = useCallback(
      (it: CanvasItem) => {
        const el = stageRef.current;
        const w = el?.clientWidth || stageSize.w;
        const h = el?.clientHeight || stageSize.h;
        const g = displayLayout.items.get(it.id);
        const ix = g?.x ?? it.x;
        const iy = g?.y ?? it.y;
        const iw = g?.width ?? it.width;
        const ih = g?.height ?? it.height;
        const pad = 100;
        const zoom = clamp(
          Math.min((w - pad * 2) / Math.max(1, iw), (h - pad * 2) / Math.max(1, ih + 64), 1.4),
          0.25,
          2.0
        );
        setCam({
          zoom,
          x: (w - iw * zoom) / 2 - ix * zoom,
          y: (h - (ih + 64) * zoom) / 2 - iy * zoom,
        });
        setSelectedItemId(it.id);
      },
      [stageSize.w, stageSize.h, displayLayout]
    );

    const focusItems = useCallback(
      (itemIds: string[]) => {
        if (itemIds.length === 0) return;
        const el = stageRef.current;
        const w = el?.clientWidth || stageSize.w;
        const h = el?.clientHeight || stageSize.h;
        const boxes: Array<{ x: number; y: number; w: number; h: number }> = [];
        for (const id of itemIds) {
          const it = itemMap.get(id);
          if (!it) continue;
          const g = displayLayout.items.get(id);
          boxes.push({
            x: g?.x ?? it.x,
            y: g?.y ?? it.y,
            w: g?.width ?? it.width,
            h: (g?.height ?? it.height) + 64,
          });
        }
        if (boxes.length === 0) return;
        const minX = Math.min(...boxes.map((b) => b.x));
        const minY = Math.min(...boxes.map((b) => b.y));
        const maxX = Math.max(...boxes.map((b) => b.x + b.w));
        const maxY = Math.max(...boxes.map((b) => b.y + b.h));
        const bw = Math.max(1, maxX - minX);
        const bh = Math.max(1, maxY - minY);
        const pad = 72;
        const fullZoom = clamp(
          Math.min((w - pad * 2) / bw, (h - pad * 2) / bh, 1.15),
          MIN_ZOOM,
          MAX_ZOOM
        );
        const widthZoom = clamp(Math.min((w - pad * 2) / bw, 0.95), MIN_ZOOM, 1.15);
        // For very tall cards/stacks, fit the full Before + After width and frame from the top
        if (bh * widthZoom > h - pad * 2 && fullZoom < 0.45) {
          setCam({
            zoom: widthZoom,
            x: (w - bw * widthZoom) / 2 - minX * widthZoom,
            y: 48 - minY * widthZoom,
          });
        } else {
          const fitsHeight = bh * fullZoom <= h - pad * 2;
          setCam({
            zoom: fullZoom,
            x: (w - bw * fullZoom) / 2 - minX * fullZoom,
            y: fitsHeight ? (h - bh * fullZoom) / 2 - minY * fullZoom : 48 - minY * fullZoom,
          });
        }
        if (itemIds.length === 1) {
          setSelectedItemId(itemIds[0]);
        }
      },
      [itemMap, displayLayout, stageSize.w, stageSize.h]
    );

    const zoomAroundCenter = useCallback((factor: number) => {
      const el = stageRef.current;
      const cx = (el?.clientWidth || 1000) / 2;
      const cy = (el?.clientHeight || 700) / 2;
      setCam((prev) => {
        const nextZoom = clamp(prev.zoom * factor, MIN_ZOOM, MAX_ZOOM);
        const wx = (cx - prev.x) / prev.zoom;
        const wy = (cy - prev.y) / prev.zoom;
        return {
          zoom: nextZoom,
          x: cx - wx * nextZoom,
          y: cy - wy * nextZoom,
        };
      });
    }, []);

    useImperativeHandle(
      ref,
      () => ({
        fitAll,
        focusComment,
        focusItem,
        focusItems,
        zoomIn: () => zoomAroundCenter(1.25),
        zoomOut: () => zoomAroundCenter(0.8),
        resetZoom: () => {
          const el = stageRef.current;
          const cx = (el?.clientWidth || 1000) / 2;
          const cy = (el?.clientHeight || 700) / 2;
          setCam((prev) => {
            const wx = (cx - prev.x) / prev.zoom;
            const wy = (cy - prev.y) / prev.zoom;
            return { zoom: 1, x: cx - wx, y: cy - wy };
          });
        },
      }),
      [fitAll, focusComment, focusItem, focusItems, zoomAroundCenter]
    );

    // Non-passive wheel handler for smooth Figma trackpad pan + pinch zoom
    useEffect(() => {
      const el = stageRef.current;
      if (!el) return;
      const onWheel = (e: WheelEvent) => {
        e.preventDefault();
        const rect = el.getBoundingClientRect();
        const lx = e.clientX - rect.left;
        const ly = e.clientY - rect.top;

        if (e.ctrlKey || e.metaKey) {
          // Trackpad pinch or Cmd/Ctrl + wheel zoom around cursor
          const factor = Math.exp(-e.deltaY * 0.008);
          setCam((prev) => {
            const nextZoom = clamp(prev.zoom * factor, MIN_ZOOM, MAX_ZOOM);
            const wx = (lx - prev.x) / prev.zoom;
            const wy = (ly - prev.y) / prev.zoom;
            return {
              zoom: nextZoom,
              x: lx - wx * nextZoom,
              y: ly - wy * nextZoom,
            };
          });
        } else {
          // Smooth two-finger pan
          setCam((prev) => ({
            ...prev,
            x: prev.x - e.deltaX,
            y: prev.y - e.deltaY,
          }));
        }
      };

      el.addEventListener("wheel", onWheel, { passive: false });
      return () => el.removeEventListener("wheel", onWheel);
    }, []);

    // Pan gesture on canvas background / middle mouse / Space+drag / Hand tool
    const startPan = (e: React.PointerEvent) => {
      e.preventDefault();
      setIsPanning(true);
      const startX = e.clientX;
      const startY = e.clientY;
      const origX = camRef.current.x;
      const origY = camRef.current.y;

      const onMove = (ev: PointerEvent) => {
        setCam((prev) => ({
          ...prev,
          x: origX + (ev.clientX - startX),
          y: origY + (ev.clientY - startY),
        }));
      };
      const onUp = () => {
        setIsPanning(false);
        window.removeEventListener("pointermove", onMove);
        window.removeEventListener("pointerup", onUp);
      };
      window.addEventListener("pointermove", onMove);
      window.addEventListener("pointerup", onUp);
    };

    const handleStagePointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
      // Middle click or Space or Hand tool -> pan
      if (e.button === 1 || spacePressed || tool === "hand") {
        startPan(e);
        return;
      }
      if (e.button !== 0) return;

      // Left click on empty background: drag to pan, or click to clear selection
      const startX = e.clientX;
      const startY = e.clientY;
      const origX = camRef.current.x;
      const origY = camRef.current.y;
      let moved = false;

      const onMove = (ev: PointerEvent) => {
        if (!moved && Math.hypot(ev.clientX - startX, ev.clientY - startY) < 4) return;
        moved = true;
        setIsPanning(true);
        setCam((prev) => ({
          ...prev,
          x: origX + (ev.clientX - startX),
          y: origY + (ev.clientY - startY),
        }));
      };
      const onUp = (ev: PointerEvent) => {
        setIsPanning(false);
        window.removeEventListener("pointermove", onMove);
        window.removeEventListener("pointerup", onUp);
        if (moved) {
          suppressNextImageClickRef.current = true;
          setTimeout(() => {
            suppressNextImageClickRef.current = false;
          }, 80);
          return;
        }
        setSelectedItemId(null);
        if (activeCommentId || activeDraftId) {
          // Dismissing an open thread or draft must not also trigger a new comment on the clicked card
          suppressNextImageClickRef.current = true;
          setTimeout(() => {
            suppressNextImageClickRef.current = false;
          }, 80);
          onSelectComment(null);
          onDismissDraft();
        } else if (tool === "comment" && ev.altKey) {
          // Alt+click on blank canvas drops a free canvas pin
          const rect = stageRef.current!.getBoundingClientRect();
          const wx = (ev.clientX - rect.left - camRef.current.x) / camRef.current.zoom;
          const wy = (ev.clientY - rect.top - camRef.current.y) / camRef.current.zoom;
          onStartDraft({
            itemId: null,
            revisionId: null,
            x: wx,
            y: wy,
            screenX: ev.clientX,
            screenY: ev.clientY,
          });
        }
      };
      window.addEventListener("pointermove", onMove);
      window.addEventListener("pointerup", onUp);
    };

    const startItemDrag = (e: React.PointerEvent, item: CanvasItem) => {
      if (e.button !== 0 || spacePressed || tool === "hand") return;
      e.stopPropagation();
      setSelectedItemId(item.id);
      const startX = e.clientX;
      const startY = e.clientY;
      let moved = false;

      const onMove = (ev: PointerEvent) => {
        const dx = (ev.clientX - startX) / camRef.current.zoom;
        const dy = (ev.clientY - startY) / camRef.current.zoom;
        if (!moved && Math.hypot(ev.clientX - startX, ev.clientY - startY) < 4) return;
        moved = true;
        setItemDrag({ id: item.id, dx, dy });
      };
      const onUp = (ev: PointerEvent) => {
        window.removeEventListener("pointermove", onMove);
        window.removeEventListener("pointerup", onUp);
        if (moved) {
          const dx = (ev.clientX - startX) / camRef.current.zoom;
          const dy = (ev.clientY - startY) / camRef.current.zoom;
          setItemDrag(null);
          onMoveItem(item.id, Math.round(item.x + dx), Math.round(item.y + dy));
        }
      };
      window.addEventListener("pointermove", onMove);
      window.addEventListener("pointerup", onUp);
    };

    const startSectionDrag = (e: React.PointerEvent, sec: Section) => {
      if (e.button !== 0 || spacePressed || tool === "hand") return;
      e.stopPropagation();
      const startX = e.clientX;
      const startY = e.clientY;
      let moved = false;

      const onMove = (ev: PointerEvent) => {
        const dx = (ev.clientX - startX) / camRef.current.zoom;
        const dy = (ev.clientY - startY) / camRef.current.zoom;
        if (!moved && Math.hypot(ev.clientX - startX, ev.clientY - startY) < 4) return;
        moved = true;
        setSectionDrag({ id: sec.id, dx, dy });
      };
      const onUp = (ev: PointerEvent) => {
        window.removeEventListener("pointermove", onMove);
        window.removeEventListener("pointerup", onUp);
        if (moved) {
          const dx = Math.round((ev.clientX - startX) / camRef.current.zoom);
          const dy = Math.round((ev.clientY - startY) / camRef.current.zoom);
          setSectionDrag(null);
          onMoveSection(sec.id, Math.round(sec.x + dx), Math.round(sec.y + dy), dx, dy);
        }
      };
      window.addEventListener("pointermove", onMove);
      window.addEventListener("pointerup", onUp);
    };

    const handleImageClick = (
      e: React.MouseEvent<HTMLDivElement>,
      item: CanvasItem,
      targetRevisionId: string | null
    ) => {
      if (suppressNextImageClickRef.current) {
        suppressNextImageClickRef.current = false;
        e.stopPropagation();
        return;
      }
      if (spacePressed || tool === "hand") return;
      e.stopPropagation();
      if (tool === "select") {
        setSelectedItemId(item.id);
        return;
      }
      if (activeCommentId || activeDraftId) {
        onSelectComment(null);
        onDismissDraft();
        return;
      }
      // Measure against the exact rendered image content box so pin coordinates always map 1:1 to image pixels
      const rect = getContainedImageRect(e.currentTarget);
      const x = clamp(((e.clientX - rect.left) / Math.max(1, rect.width)) * 100, 0.5, 99.5);
      const y = clamp(((e.clientY - rect.top) / Math.max(1, rect.height)) * 100, 0.5, 99.5);
      onSelectComment(null);
      onStartDraft({
        itemId: item.id,
        revisionId: targetRevisionId,
        x: Number(x.toFixed(2)),
        y: Number(y.toFixed(2)),
        screenX: e.clientX,
        screenY: e.clientY,
      });
    };

    const startPinInteraction = (
      e: React.PointerEvent,
      c: CommentThread,
      frameEl: HTMLElement | null
    ) => {
      if (e.button !== 0 || spacePressed || tool === "hand") return;
      e.stopPropagation();
      const startX = e.clientX;
      const startY = e.clientY;
      let moved = false;
      let latestPos: { x: number; y: number } | null = null;

      const onMove = (ev: PointerEvent) => {
        if (!moved && Math.hypot(ev.clientX - startX, ev.clientY - startY) < 5) return;
        moved = true;
        if (c.itemId && frameEl) {
          const rect = getContainedImageRect(frameEl);
          const nx = clamp(((ev.clientX - rect.left) / Math.max(1, rect.width)) * 100, 0.5, 99.5);
          const ny = clamp(((ev.clientY - rect.top) / Math.max(1, rect.height)) * 100, 0.5, 99.5);
          latestPos = { x: Number(nx.toFixed(2)), y: Number(ny.toFixed(2)) };
          setPinDrag({ id: c.id, ...latestPos });
        } else if (stageRef.current) {
          const rect = stageRef.current.getBoundingClientRect();
          const wx = (ev.clientX - rect.left - camRef.current.x) / camRef.current.zoom;
          const wy = (ev.clientY - rect.top - camRef.current.y) / camRef.current.zoom;
          latestPos = { x: Math.round(wx), y: Math.round(wy) };
          setPinDrag({ id: c.id, ...latestPos });
        }
      };

      const onUp = (ev: PointerEvent) => {
        window.removeEventListener("pointermove", onMove);
        window.removeEventListener("pointerup", onUp);
        if (moved) {
          // Suppress the trailing click event on .card-frame so dragging a pin never opens a new draft pin!
          suppressNextImageClickRef.current = true;
          setTimeout(() => {
            suppressNextImageClickRef.current = false;
          }, 80);
          setPinDrag(null);
          if (latestPos) {
            onMoveComment(c.id, latestPos.x, latestPos.y);
          }
        } else {
          onDismissDraft();
          if (activeCommentId === c.id) {
            onSelectComment(null);
          } else {
            onSelectComment(c, { x: ev.clientX, y: ev.clientY });
          }
        }
      };

      window.addEventListener("pointermove", onMove);
      window.addEventListener("pointerup", onUp);
    };

    // All comments indexed by item (revision filtering happens per pane so Before panes can show resolved pins!)
    const allCommentsByItem = useMemo(() => {
      const m = new Map<string, CommentThread[]>();
      if (hidePins) return m;
      for (const c of comments) {
        if (!c.itemId) continue;
        const list = m.get(c.itemId) || [];
        list.push(c);
        m.set(c.itemId, list);
      }
      return m;
    }, [comments, hidePins]);

    const freeComments = useMemo(
      () =>
        hidePins
          ? []
          : comments.filter(
              (c) =>
                !c.itemId && (showResolvedPins || c.status !== "resolved" || c.id === activeCommentId)
            ),
      [comments, hidePins, showResolvedPins, activeCommentId]
    );

    const getPaneComments = (item: CanvasItem, rev: ItemRevision, includeResolved: boolean) => {
      const list = allCommentsByItem.get(item.id) || [];
      const firstRevId = item.revisions[0]?.id;
      return list.filter((c) => {
        const matchesRev =
          item.revisions.length <= 1
            ? true
            : c.revisionId
              ? c.revisionId === rev.id
              : rev.id === firstRevId;
        if (!matchesRev) return false;
        return includeResolved || c.status !== "resolved" || c.id === activeCommentId;
      });
    };

    // Grid dot pattern scales cleanly with zoom
    const gridStep = Math.max(12, 24 * cam.zoom);
    const pinScale = 1 / cam.zoom;

    // Viewport culling (with generous 450px screen-space buffer) so large 50+ screenshot boards
    // never exhaust GPU compositor tile budgets when zoomed in
    const visibleItems = useMemo(() => {
      const pad = 450 / Math.max(0.08, cam.zoom);
      const vpLeft = -cam.x / cam.zoom - pad;
      const vpTop = -cam.y / cam.zoom - pad;
      const vpRight = (stageSize.w - cam.x) / cam.zoom + pad;
      const vpBottom = (stageSize.h - cam.y) / cam.zoom + pad;
      const activeCommentItemId = activeCommentId
        ? comments.find((c) => c.id === activeCommentId)?.itemId || null
        : null;

      return items.filter((it) => {
        if (
          it.id === selectedItemId ||
          it.id === itemDrag?.id ||
          it.id === activeCommentItemId ||
          draftPins.some((d) => d.itemId === it.id) ||
          (sectionDrag && it.sectionId === sectionDrag.id)
        ) {
          return true;
        }
        const g = displayLayout.items.get(it.id);
        const x = g?.x ?? it.x;
        const y = g?.y ?? it.y;
        const w = g?.width ?? it.width;
        const h = (g?.height ?? it.height) + 96;
        return x + w >= vpLeft && x <= vpRight && y + h >= vpTop && y <= vpBottom;
      });
    }, [items, displayLayout, cam, stageSize, selectedItemId, itemDrag, sectionDrag, activeCommentId, draftPins, comments]);

    // Minimap geometry (box aspect adapts to board content so tall/wide strips maximize resolution)
    const minimapDragRef = useRef<{
      pointerId: number;
      rect: DOMRect;
      vbMinX: number;
      vbMinY: number;
      vbW: number;
      vbH: number;
    } | null>(null);
    const [minimapDragging, setMinimapDragging] = useState(false);

    const minimapData = useMemo(() => {
      const bounds = computeBounds();
      const vpMinX = -cam.x / cam.zoom;
      const vpMinY = -cam.y / cam.zoom;
      const vpW = stageSize.w / cam.zoom;
      const vpH = stageSize.h / cam.zoom;

      // Adapt minimap container aspect ratio to the board's content bounds (not the live viewport),
      // so the box stays rock-steady while panning & zooming.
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

      // Expand viewBox to match boxW / boxH exactly so pointer coords map 1:1 with zero letterboxing drift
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
    }, [computeBounds, cam, stageSize]);

    const panCameraToMinimapPoint = useCallback(
      (
        clientX: number,
        clientY: number,
        snap: { rect: DOMRect; vbMinX: number; vbMinY: number; vbW: number; vbH: number }
      ) => {
        const rx = clamp((clientX - snap.rect.left) / Math.max(1, snap.rect.width), 0, 1);
        const ry = clamp((clientY - snap.rect.top) / Math.max(1, snap.rect.height), 0, 1);
        const targetWx = snap.vbMinX + rx * snap.vbW;
        const targetWy = snap.vbMinY + ry * snap.vbH;
        setCam((prev) => ({
          ...prev,
          x: stageSize.w / 2 - targetWx * prev.zoom,
          y: stageSize.h / 2 - targetWy * prev.zoom,
        }));
      },
      [stageSize.w, stageSize.h]
    );

    const handleMinimapPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
      if (e.button !== 0) return;
      e.stopPropagation();
      e.preventDefault();
      const rect = e.currentTarget.getBoundingClientRect();
      const snap = {
        pointerId: e.pointerId,
        rect,
        vbMinX: minimapData.vbMinX,
        vbMinY: minimapData.vbMinY,
        vbW: minimapData.vbW,
        vbH: minimapData.vbH,
      };
      minimapDragRef.current = snap;
      setMinimapDragging(true);
      try {
        e.currentTarget.setPointerCapture(e.pointerId);
      } catch {}
      panCameraToMinimapPoint(e.clientX, e.clientY, snap);
    };

    const handleMinimapPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
      const snap = minimapDragRef.current;
      if (!snap || snap.pointerId !== e.pointerId) return;
      e.stopPropagation();
      panCameraToMinimapPoint(e.clientX, e.clientY, snap);
    };

    const handleMinimapPointerUp = (e: React.PointerEvent<HTMLDivElement>) => {
      const snap = minimapDragRef.current;
      if (!snap || snap.pointerId !== e.pointerId) return;
      e.stopPropagation();
      minimapDragRef.current = null;
      setMinimapDragging(false);
      try {
        e.currentTarget.releasePointerCapture(e.pointerId);
      } catch {}
    };

    const stageClass = [
      "canvas-stage",
      tool === "comment" && !spacePressed ? "tool-comment" : "",
      tool === "hand" || spacePressed ? "tool-hand" : "",
      isPanning ? "panning-active" : "",
    ]
      .filter(Boolean)
      .join(" ");

    return (
      <div
        ref={stageRef}
        className={stageClass}
        style={{
          backgroundImage: `radial-gradient(circle, var(--canvas-dot) 1.15px, transparent 1.15px)`,
          backgroundSize: `${gridStep}px ${gridStep}px`,
          backgroundPosition: `${cam.x % gridStep}px ${cam.y % gridStep}px`,
        }}
        onPointerDown={handleStagePointerDown}
        onContextMenu={(e) => {
          if (e.shiftKey) return;
          const target = e.target as HTMLElement | null;
          if (
            target?.closest(
              ".context-menu, .zoom-pill, .minimap, .canvas-empty, .comment-popover, input, textarea, select, [contenteditable='true']"
            )
          ) {
            return;
          }
          e.preventDefault();
          const rect = stageRef.current?.getBoundingClientRect();
          if (!rect) return;
          const worldX = Math.round((e.clientX - rect.left - camRef.current.x) / camRef.current.zoom);
          const worldY = Math.round((e.clientY - rect.top - camRef.current.y) / camRef.current.zoom);
          setContextMenu({
            kind: "canvas",
            screenX: e.clientX,
            screenY: e.clientY,
            worldX,
            worldY,
          });
        }}
        onDragEnter={(e) => {
          if (e.dataTransfer.types.includes("Files")) {
            e.preventDefault();
            setDragOver(true);
          }
        }}
        onDragOver={(e) => {
          if (!e.dataTransfer.types.includes("Files")) return;
          e.preventDefault();
          e.dataTransfer.dropEffect = "copy";
          setDragOver(true);
          const rect = stageRef.current?.getBoundingClientRect();
          if (rect) {
            setDropCursor({ x: e.clientX - rect.left, y: e.clientY - rect.top });
          }
        }}
        onDragLeave={(e) => {
          // Only hide overlay when pointer actually leaves the canvas stage (prevents flicker over children)
          if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
            setDragOver(false);
            setDropCursor(null);
          }
        }}
        onDrop={(e) => {
          e.preventDefault();
          setDragOver(false);
          setDropCursor(null);
          const files = Array.from(e.dataTransfer.files);
          if (files.length === 0) return;
          const rect = stageRef.current!.getBoundingClientRect();
          const wx = (e.clientX - rect.left - camRef.current.x) / camRef.current.zoom;
          const wy = (e.clientY - rect.top - camRef.current.y) / camRef.current.zoom;
          onDropFiles(files, { x: Math.round(wx), y: Math.round(wy) });
        }}
      >
        {/* World Layer */}
        <div
          className="canvas-world"
          style={{
            transform: `translate(${cam.x}px, ${cam.y}px) scale(${cam.zoom})`,
          }}
        >
          {/* Sections */}
          {sections.map((sec) => {
            const sdx = sectionDrag?.id === sec.id ? sectionDrag.dx : 0;
            const sdy = sectionDrag?.id === sec.id ? sectionDrag.dy : 0;
            const sg = displayLayout.sections.get(sec.id);
            return (
              <div
                key={sec.id}
                className="canvas-section"
                style={{
                  left: (sg?.x ?? sec.x) + sdx,
                  top: (sg?.y ?? sec.y) + sdy,
                  width: sg?.width ?? sec.width,
                  height: sg?.height ?? sec.height,
                  borderColor: `${sec.color}44`,
                  background: `${sec.color}0a`,
                }}
              >
                <div
                  className="section-header"
                  onPointerDown={(e) => startSectionDrag(e, sec)}
                  title="Drag section header to move section and its items"
                >
                  <span className="section-pill" style={{ background: sec.color }}>
                    {sec.title}
                  </span>
                  {sec.description && <span className="section-desc">{sec.description}</span>}
                </div>
              </div>
            );
          })}

          {/* Items (Images & Notes) — viewport-culled for large boards */}
          {visibleItems.map((item) => {
            const dx =
              (itemDrag?.id === item.id ? itemDrag.dx : 0) +
              (sectionDrag && item.sectionId === sectionDrag.id ? sectionDrag.dx : 0);
            const dy =
              (itemDrag?.id === item.id ? itemDrag.dy : 0) +
              (sectionDrag && item.sectionId === sectionDrag.id ? sectionDrag.dy : 0);

            const g = displayLayout.items.get(item.id);
            const baseX = g?.x ?? item.x;
            const baseY = g?.y ?? item.y;

            if (item.kind === "note") {
              const isDefaultYellow = !item.noteColor || item.noteColor.toUpperCase() === "#FEF9C3";
              return (
                <div
                  key={item.id}
                  className={`note-card ${isDefaultYellow ? "" : "custom-color"}`}
                  style={{
                    left: baseX + dx,
                    top: baseY + dy,
                    width: item.width,
                    minHeight: item.height,
                    background: isDefaultYellow ? undefined : item.noteColor || undefined,
                  }}
                  onPointerDown={(e) => startItemDrag(e, item)}
                  onContextMenu={(e) => {
                    if (e.shiftKey) return;
                    e.preventDefault();
                    e.stopPropagation();
                    setSelectedItemId(item.id);
                    setContextMenu({
                      kind: "note",
                      screenX: e.clientX,
                      screenY: e.clientY,
                      item,
                    });
                  }}
                >
                  <div className="note-header">
                    <span className="note-title">{item.title}</span>
                    <button
                      className="mini-icon-btn"
                      title="Delete note"
                      aria-label={`Delete note ${item.title}`}
                      onPointerDown={(e) => e.stopPropagation()}
                      onClick={(e) => {
                        e.stopPropagation();
                        onDeleteItem(item.id);
                      }}
                    >
                      <Trash2 size={13} />
                    </button>
                  </div>
                  <div className="note-body" onPointerDown={(e) => e.stopPropagation()}>
                    {item.noteBody}
                  </div>
                </div>
              );
            }

            const { latest, beforeRev, afterRev, isCompare } = resolveRevisions(item);
            const activeRev = afterRev;
            const badgeClass =
              item.badge?.toLowerCase() === "before"
                ? "before"
                : item.badge?.toLowerCase() === "after"
                  ? "after"
                  : "";

            const renderImageFrame = (
              rev: ItemRevision,
              frameHeight: number,
              includeResolved: boolean
            ) => {
              const paneComments = getPaneComments(item, rev, includeResolved);
              const paneDrafts = draftPins.filter(
                (d) =>
                  d.itemId === item.id &&
                  (d.revisionId ? d.revisionId === rev.id : rev.id === activeRev?.id)
              );
              return (
                <div
                  className="card-frame"
                  style={{ width: item.width, height: frameHeight }}
                  onPointerDown={(e) => {
                    if (tool === "select") startItemDrag(e, item);
                  }}
                  onClick={(e) => handleImageClick(e, item, rev.id)}
                  onContextMenu={(e) => {
                    if (e.shiftKey) return;
                    e.preventDefault();
                    e.stopPropagation();
                    const rect = getContainedImageRect(e.currentTarget);
                    const pinX = Number(
                      clamp(((e.clientX - rect.left) / Math.max(1, rect.width)) * 100, 0.5, 99.5).toFixed(2)
                    );
                    const pinY = Number(
                      clamp(((e.clientY - rect.top) / Math.max(1, rect.height)) * 100, 0.5, 99.5).toFixed(2)
                    );
                    setSelectedItemId(item.id);
                    setContextMenu({
                      kind: "asset",
                      screenX: e.clientX,
                      screenY: e.clientY,
                      item,
                      revision: rev,
                      pinX,
                      pinY,
                    });
                  }}
                >
                  <div className="card-image-clip">
                    <img src={rev.assetUrl} alt={item.title} draggable={false} decoding="async" />
                  </div>

                  {/* Pins anchored to this revision */}
                  {paneComments.map((c) => {
                    const px = pinDrag?.id === c.id ? pinDrag.x : c.x;
                    const py = pinDrag?.id === c.id ? pinDrag.y : c.y;
                    return (
                      <div
                        key={c.id}
                        role="button"
                        tabIndex={0}
                        aria-label={`Comment #${c.number} by ${c.author}: ${c.body || "Attachment"}`}
                        className={`pin-marker ${c.status === "resolved" ? "resolved" : ""} ${
                          c.authorType === "ai" ? "ai" : ""
                        } ${c.id === activeCommentId ? "active" : ""}`}
                        style={{
                          left: `${px}%`,
                          top: `${py}%`,
                          transform: `translate(0, -100%) scale(${pinScale})`,
                        }}
                        title={`#${c.number} (${c.author}): ${c.body}`}
                        onPointerDown={(e) =>
                          startPinInteraction(e, c, e.currentTarget.parentElement)
                        }
                        onKeyDown={(e) => {
                          if (e.key === "Enter" || e.key === " ") {
                            e.preventDefault();
                            e.stopPropagation();
                            const r = e.currentTarget.getBoundingClientRect();
                            onSelectComment(c, { x: r.left + r.width / 2, y: r.top + r.height / 2 });
                          }
                        }}
                        onClick={(e) => e.stopPropagation()}
                      >
                        {c.number}
                        {c.replies.length > 0 && (
                          <span className="pin-reply-dot">{c.replies.length}</span>
                        )}
                      </div>
                    );
                  })}

                  {/* Draft / pending pin previews */}
                  {paneDrafts.map((d) => {
                    const hasContent = d.body.trim().length > 0 || d.attachments.length > 0;
                    const isActive = d.id === activeDraftId;
                    const previewText =
                      d.body.trim() ||
                      (d.attachments.length === 1
                        ? `[${d.attachments[0].filename}]`
                        : `[${d.attachments.length} images]`);
                    return (
                      <div
                        key={d.id}
                        role="button"
                        tabIndex={0}
                        aria-label={hasContent ? `Pending draft: ${previewText}` : "New draft comment"}
                        className={`pin-marker draft ${hasContent ? "pending" : ""} ${isActive ? "active" : ""}`}
                        style={{
                          left: `${d.x}%`,
                          top: `${d.y}%`,
                          transform: `translate(0, -100%) scale(${pinScale})`,
                        }}
                        title={
                          hasContent ? `Pending draft (not posted): ${previewText}` : "New draft comment"
                        }
                        onPointerDown={(e) => e.stopPropagation()}
                        onKeyDown={(e) => {
                          if (e.key === "Enter" || e.key === " ") {
                            e.preventDefault();
                            e.stopPropagation();
                            if (isActive) {
                              onDismissDraft();
                            } else {
                              const r = e.currentTarget.getBoundingClientRect();
                              onSelectDraft(d, { x: r.left + r.width / 2, y: r.top + r.height / 2 });
                            }
                          }
                        }}
                        onClick={(e) => {
                          e.stopPropagation();
                          if (isActive) {
                            onDismissDraft();
                          } else {
                            const r = e.currentTarget.getBoundingClientRect();
                            onSelectDraft(d, { x: r.left + r.width / 2, y: r.top + r.height / 2 });
                          }
                        }}
                      >
                        {hasContent ? "…" : "+"}
                      </div>
                    );
                  })}
                </div>
              );
            };

            const isShowingLatest = Boolean(activeRev && latest && activeRev.id === latest.id);
            const cardDisplayWidth = g?.width ?? item.width;
            const isNarrowCard = !isCompare && cardDisplayWidth < 340;
            const renderRevControl = () =>
              !isCompare && activeRev ? (
                item.revisions.length > 1 ? (
                  <span
                    className={`rev-select-wrap ${isShowingLatest ? "latest" : "previous"}`}
                    onPointerDown={(e) => e.stopPropagation()}
                  >
                    <select
                      className="rev-pill-select"
                      value={activeRev.id}
                      title="Switch displayed revision"
                      onChange={(e) => onSelectViewRevision(item.id, e.target.value)}
                    >
                      {[...item.revisions].reverse().map((r) => (
                        <option key={r.id} value={r.id}>
                          {formatRevisionOption(r, item)}
                        </option>
                      ))}
                    </select>
                    <ChevronDown size={11} className="rev-select-chevron" aria-hidden="true" />
                  </span>
                ) : (
                  <span className="rev-pill latest">Latest · v{activeRev.version}</span>
                )
              ) : null;

            return (
              <div
                key={item.id}
                className={`canvas-card ${isCompare ? "compare-card" : ""} ${isNarrowCard ? "narrow-card" : ""} ${selectedItemId === item.id ? "selected" : ""}`}
                style={{
                  left: baseX + dx,
                  top: baseY + dy,
                  width: cardDisplayWidth,
                }}
                onContextMenu={(e) => {
                  if (e.shiftKey || !activeRev) return;
                  if ((e.target as HTMLElement | null)?.closest("select, input, textarea")) return;
                  e.preventDefault();
                  e.stopPropagation();
                  setSelectedItemId(item.id);
                  setContextMenu({
                    kind: "asset",
                    screenX: e.clientX,
                    screenY: e.clientY,
                    item,
                    revision: activeRev,
                    pinX: 50,
                    pinY: 18,
                  });
                }}
              >
                <div
                  className="card-header"
                  onPointerDown={(e) => startItemDrag(e, item)}
                  title="Drag to move on canvas"
                >
                  <div className="card-title-row">
                    {item.badge && <span className={`card-badge ${badgeClass}`}>{item.badge}</span>}
                    <span className="card-title" title={item.title}>
                      {item.title}
                    </span>
                    {!isNarrowCard && renderRevControl()}
                  </div>
                  {isNarrowCard && activeRev && (
                    <div className="card-rev-row">{renderRevControl()}</div>
                  )}
                  <div className="card-meta" onPointerDown={(e) => e.stopPropagation()}>
                    {!isCompare && !isNarrowCard && activeRev && (
                      <span>
                        {activeRev.naturalWidth}×{activeRev.naturalHeight} · {formatKb(activeRev.byteSize)}
                      </span>
                    )}
                    <div className="card-actions">
                      {activeRev && (
                        <button
                          className="card-action-btn"
                          title="Inspect full size"
                          aria-label={`Inspect ${item.title} full size`}
                          onClick={() => onOpenLightbox(activeRev.assetUrl, item.title)}
                        >
                          <Maximize2 size={12} />
                        </button>
                      )}
                      <button
                        className="card-action-btn"
                        title="Upload new revision (v2+)"
                        aria-label={`Upload new revision for ${item.title}`}
                        onClick={() => onUploadRevision(item)}
                      >
                        <Upload size={12} />
                      </button>
                      <button
                        className="card-action-btn"
                        title="Delete item"
                        aria-label={`Delete ${item.title}`}
                        onClick={() => onDeleteItem(item.id)}
                      >
                        <Trash2 size={12} />
                      </button>
                    </div>
                  </div>
                </div>

                {isCompare && beforeRev && afterRev ? (
                  <div className="compare-panes" style={{ gap: COMPARE_GAP }}>
                    <div className="compare-pane before" style={{ width: item.width }}>
                      <div
                        className="compare-pane-head"
                        title={`${beforeRev.naturalWidth}×${beforeRev.naturalHeight}`}
                        onPointerDown={(e) => e.stopPropagation()}
                      >
                        <span className="card-badge before">BEFORE</span>
                        <span className="rev-select-wrap previous">
                          <select
                            className="rev-pill-select"
                            value={beforeRev.id}
                            title="Select which earlier revision to compare against"
                            onChange={(e) => onSelectBeforeRevision(item.id, e.target.value)}
                          >
                            {[...item.revisions].reverse().map((r) => (
                              <option key={r.id} value={r.id}>
                                {formatRevisionOption(r, item)}
                              </option>
                            ))}
                          </select>
                          <ChevronDown size={11} className="rev-select-chevron" aria-hidden="true" />
                        </span>
                        {item.width >= 300 && (
                          <span className="compare-pane-dims">
                            {beforeRev.naturalWidth}×{beforeRev.naturalHeight}
                          </span>
                        )}
                      </div>
                      {renderImageFrame(beforeRev, g?.beforeH ?? item.height, true)}
                    </div>

                    <div className="compare-pane after" style={{ width: item.width }}>
                      <div
                        className="compare-pane-head"
                        title={`${afterRev.naturalWidth}×${afterRev.naturalHeight}`}
                        onPointerDown={(e) => e.stopPropagation()}
                      >
                        <span className="card-badge after">
                          {afterRev.id === latest?.id ? "LATEST" : "AFTER"}
                        </span>
                        <span className={`rev-select-wrap ${afterRev.id === latest?.id ? "latest" : "previous"}`}>
                          <select
                            className="rev-pill-select"
                            value={afterRev.id}
                            title="Select right-side revision"
                            onChange={(e) => onSelectViewRevision(item.id, e.target.value)}
                          >
                            {[...item.revisions].reverse().map((r) => (
                              <option key={r.id} value={r.id}>
                                {formatRevisionOption(r, item)}
                              </option>
                            ))}
                          </select>
                          <ChevronDown size={11} className="rev-select-chevron" aria-hidden="true" />
                        </span>
                        {item.width >= 300 && (
                          <span className="compare-pane-dims">
                            {afterRev.naturalWidth}×{afterRev.naturalHeight}
                          </span>
                        )}
                      </div>
                      {renderImageFrame(afterRev, g?.afterH ?? item.height, showResolvedPins)}
                    </div>
                  </div>
                ) : (
                  activeRev && renderImageFrame(activeRev, g?.afterH ?? item.height, showResolvedPins)
                )}

                {(item.sourcePath || item.caption) && (
                  <div className="card-footer">
                    {item.sourcePath && (
                      <div className="card-path" title={item.sourcePath}>
                        {item.sourcePath}
                      </div>
                    )}
                    {item.caption && <div className="card-caption">{item.caption}</div>}
                  </div>
                )}
              </div>
            );
          })}

          {/* Free canvas pins (not attached to an item) */}
          {freeComments.map((c) => {
            const px = pinDrag?.id === c.id ? pinDrag.x : c.x;
            const py = pinDrag?.id === c.id ? pinDrag.y : c.y;
            return (
              <div
                key={c.id}
                role="button"
                tabIndex={0}
                aria-label={`Comment #${c.number} by ${c.author}: ${c.body || "Attachment"}`}
                className={`pin-marker ${c.status === "resolved" ? "resolved" : ""} ${
                  c.authorType === "ai" ? "ai" : ""
                } ${c.id === activeCommentId ? "active" : ""}`}
                style={{
                  left: px,
                  top: py,
                  transform: `translate(0, -100%) scale(${pinScale})`,
                }}
                title={`#${c.number}: ${c.body}`}
                onPointerDown={(e) => startPinInteraction(e, c, null)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" || e.key === " ") {
                    e.preventDefault();
                    e.stopPropagation();
                    const r = e.currentTarget.getBoundingClientRect();
                    onSelectComment(c, { x: r.left + r.width / 2, y: r.top + r.height / 2 });
                  }
                }}
                onClick={(e) => e.stopPropagation()}
              >
                {c.number}
              </div>
            );
          })}

          {draftPins
            .filter((d) => !d.itemId)
            .map((d) => {
              const hasContent = d.body.trim().length > 0 || d.attachments.length > 0;
              const isActive = d.id === activeDraftId;
              const previewText =
                d.body.trim() ||
                (d.attachments.length === 1
                  ? `[${d.attachments[0].filename}]`
                  : `[${d.attachments.length} images]`);
              return (
                <div
                  key={d.id}
                  className={`pin-marker draft ${hasContent ? "pending" : ""} ${isActive ? "active" : ""}`}
                  style={{
                    left: d.x,
                    top: d.y,
                    transform: `translate(0, -100%) scale(${pinScale})`,
                  }}
                  title={hasContent ? `Pending draft (not posted): ${previewText}` : "New draft comment"}
                  onPointerDown={(e) => e.stopPropagation()}
                  onClick={(e) => {
                    e.stopPropagation();
                    if (isActive) {
                      onDismissDraft();
                    } else {
                      const r = e.currentTarget.getBoundingClientRect();
                      onSelectDraft(d, { x: r.left + r.width / 2, y: r.top + r.height / 2 });
                    }
                  }}
                >
                  {hasContent ? "…" : "+"}
                </div>
              );
            })}
        </div>

        {/* Drag & Drop Overlay */}
        {dragOver && (
          <div className="drop-overlay">
            <span>Drop PNG, JPEG, GIF, WebP, AVIF, or SVG to place here</span>
            {dropCursor && (
              <div
                className="drop-crosshair"
                style={{ left: dropCursor.x - 14, top: dropCursor.y - 14 }}
              />
            )}
          </div>
        )}

        {/* Zoom Controls HUD */}
        <div
          className="zoom-hud"
          onPointerDown={(e) => e.stopPropagation()}
          onClick={(e) => e.stopPropagation()}
        >
          <button
            className="icon-btn"
            title={`Zoom out (${MOD_KEY}-)`}
            aria-label="Zoom out"
            onClick={() => zoomAroundCenter(0.8)}
          >
            <Minus size={14} />
          </button>
          <button
            className="zoom-label"
            title="Reset to 100% (Shift+0)"
            aria-label="Reset zoom to 100%"
            onClick={() => {
              const cx = stageSize.w / 2;
              const cy = stageSize.h / 2;
              setCam((prev) => {
                const wx = (cx - prev.x) / prev.zoom;
                const wy = (cy - prev.y) / prev.zoom;
                return { zoom: 1, x: cx - wx, y: cy - wy };
              });
            }}
          >
            {Math.round(cam.zoom * 100)}%
          </button>
          <button
            className="icon-btn"
            title={`Zoom in (${MOD_KEY}+)`}
            aria-label="Zoom in"
            onClick={() => zoomAroundCenter(1.25)}
          >
            <Plus size={14} />
          </button>
          <button
            className="icon-btn"
            title="Fit all to view (Shift+1)"
            aria-label="Fit all to view"
            onClick={fitAll}
          >
            <Scan size={14} />
          </button>
        </div>

        {/* Interactive Minimap */}
        {(items.length > 0 || sections.length > 0) && (
          <div
            className={`minimap ${minimapDragging ? "dragging" : ""}`}
            style={{ width: minimapData.boxW, height: minimapData.boxH }}
            title="Click or drag to pan viewport"
            onPointerDown={handleMinimapPointerDown}
            onPointerMove={handleMinimapPointerMove}
            onPointerUp={handleMinimapPointerUp}
            onPointerCancel={handleMinimapPointerUp}
            onClick={(e) => e.stopPropagation()}
          >
            <svg viewBox={`${minimapData.vbMinX} ${minimapData.vbMinY} ${minimapData.vbW} ${minimapData.vbH}`}>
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
                    rx={Math.min(4 * minimapData.pxToWorld, sw * 0.2, sh * 0.2)}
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
                    rx={Math.min(2 * minimapData.pxToWorld, iw * 0.25, ih * 0.25)}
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
                      r={2.5 * minimapData.pxToWorld}
                      fill="var(--pin-open)"
                    />
                  );
                })}
              {/* Subtle edge-to-edge hairlines + border ticks when zoomed deep into a long workspace */}
              {minimapData.isTinyVp && (() => {
                const tick = 5.5 * minimapData.pxToWorld;
                const pad = 1.5 * minimapData.pxToWorld;
                const left = minimapData.vbMinX;
                const right = minimapData.vbMinX + minimapData.vbW;
                const top = minimapData.vbMinY;
                const bottom = minimapData.vbMinY + minimapData.vbH;
                return (
                  <g pointerEvents="none">
                    <line
                      x1={left}
                      y1={minimapData.vpCy}
                      x2={right}
                      y2={minimapData.vpCy}
                      stroke="var(--minimap-guide)"
                      strokeWidth={1}
                      vectorEffect="non-scaling-stroke"
                    />
                    <line
                      x1={minimapData.vpCx}
                      y1={top}
                      x2={minimapData.vpCx}
                      y2={bottom}
                      stroke="var(--minimap-guide)"
                      strokeWidth={1}
                      vectorEffect="non-scaling-stroke"
                    />
                    {/* Edge locator ticks */}
                    <line
                      x1={left + pad}
                      y1={minimapData.vpCy}
                      x2={left + pad + tick}
                      y2={minimapData.vpCy}
                      stroke="var(--minimap-vp-stroke)"
                      strokeWidth={2}
                      strokeLinecap="round"
                      vectorEffect="non-scaling-stroke"
                    />
                    <line
                      x1={right - pad - tick}
                      y1={minimapData.vpCy}
                      x2={right - pad}
                      y2={minimapData.vpCy}
                      stroke="var(--minimap-vp-stroke)"
                      strokeWidth={2}
                      strokeLinecap="round"
                      vectorEffect="non-scaling-stroke"
                    />
                    <line
                      x1={minimapData.vpCx}
                      y1={top + pad}
                      x2={minimapData.vpCx}
                      y2={top + pad + tick}
                      stroke="var(--minimap-vp-stroke)"
                      strokeWidth={2}
                      strokeLinecap="round"
                      vectorEffect="non-scaling-stroke"
                    />
                    <line
                      x1={minimapData.vpCx}
                      y1={bottom - pad - tick}
                      x2={minimapData.vpCx}
                      y2={bottom - pad}
                      stroke="var(--minimap-vp-stroke)"
                      strokeWidth={2}
                      strokeLinecap="round"
                      vectorEffect="non-scaling-stroke"
                    />
                  </g>
                );
              })()}
              {/* True-scale viewport rectangle with high-contrast non-scaling halo + border */}
              <rect
                x={minimapData.vpMinX}
                y={minimapData.vpMinY}
                width={minimapData.vpW}
                height={minimapData.vpH}
                fill="none"
                stroke="var(--minimap-vp-halo)"
                strokeWidth={3}
                vectorEffect="non-scaling-stroke"
              />
              <rect
                x={minimapData.vpMinX}
                y={minimapData.vpMinY}
                width={minimapData.vpW}
                height={minimapData.vpH}
                fill="var(--minimap-vp-fill)"
                stroke="var(--minimap-vp-stroke)"
                strokeWidth={1.5}
                vectorEffect="non-scaling-stroke"
              />
            </svg>
          </div>
        )}

        {/* Custom Right-Click Context Menu */}
        {contextMenu && (() => {
          const estW = 216;
          const estH =
            contextMenu.kind === "asset"
              ? 210
              : contextMenu.kind === "canvas"
                ? items.length > 0
                  ? 136
                  : 96
                : 64;
          const menuX = Math.max(
            8,
            Math.min(contextMenu.screenX, (typeof window !== "undefined" ? window.innerWidth : 1280) - estW - 8)
          );
          const menuY = Math.max(
            8,
            Math.min(contextMenu.screenY, (typeof window !== "undefined" ? window.innerHeight : 800) - estH - 8)
          );

          return (
            <div
              ref={contextMenuRef}
              className="context-menu"
              role="menu"
              style={{ left: menuX, top: menuY }}
              onPointerDown={(e) => e.stopPropagation()}
              onClick={(e) => e.stopPropagation()}
              onContextMenu={(e) => e.preventDefault()}
            >
              {contextMenu.kind === "asset" && (
                <>
                  <div className="context-menu-header" title={contextMenu.item.title}>
                    <span className="context-menu-title">{contextMenu.item.title}</span>
                    <span className="context-menu-version">v{contextMenu.revision.version}</span>
                  </div>
                  <button
                    type="button"
                    role="menuitem"
                    className="context-menu-item"
                    onClick={() => {
                      const target = contextMenu;
                      setContextMenu(null);
                      onSelectComment(null);
                      onStartDraft({
                        itemId: target.item.id,
                        revisionId: target.revision.id,
                        x: target.pinX,
                        y: target.pinY,
                        screenX: target.screenX,
                        screenY: target.screenY,
                      });
                    }}
                  >
                    <MessageSquarePlus size={14} />
                    <span>Add comment</span>
                  </button>
                  <button
                    type="button"
                    role="menuitem"
                    className="context-menu-item"
                    onClick={() => {
                      const target = contextMenu;
                      setContextMenu(null);
                      onUploadRevision(target.item);
                    }}
                  >
                    <Upload size={14} />
                    <span>Upload revision</span>
                  </button>
                  <button
                    type="button"
                    role="menuitem"
                    className="context-menu-item"
                    onClick={() => {
                      const target = contextMenu;
                      setContextMenu(null);
                      triggerAssetDownload(target.item, target.revision);
                    }}
                  >
                    <Download size={14} />
                    <span>Download</span>
                  </button>
                  <div className="context-menu-sep" role="separator" />
                  <button
                    type="button"
                    role="menuitem"
                    className="context-menu-item danger"
                    onClick={() => {
                      const target = contextMenu;
                      setContextMenu(null);
                      onDeleteItem(target.item.id);
                    }}
                  >
                    <Trash2 size={14} />
                    <span>Delete</span>
                  </button>
                </>
              )}

              {contextMenu.kind === "note" && (
                <>
                  <div className="context-menu-header" title={contextMenu.item.title}>
                    <span className="context-menu-title">{contextMenu.item.title}</span>
                  </div>
                  <button
                    type="button"
                    role="menuitem"
                    className="context-menu-item danger"
                    onClick={() => {
                      const target = contextMenu;
                      setContextMenu(null);
                      onDeleteItem(target.item.id);
                    }}
                  >
                    <Trash2 size={14} />
                    <span>Delete note</span>
                  </button>
                </>
              )}

              {contextMenu.kind === "canvas" && (
                <>
                  <button
                    type="button"
                    role="menuitem"
                    className="context-menu-item"
                    onClick={() => {
                      const pos = { x: contextMenu.worldX, y: contextMenu.worldY };
                      setContextMenu(null);
                      onUploadAt(pos);
                    }}
                  >
                    <Upload size={14} />
                    <span>Upload asset</span>
                  </button>
                  <button
                    type="button"
                    role="menuitem"
                    className="context-menu-item"
                    onClick={() => {
                      const pos = { x: contextMenu.worldX, y: contextMenu.worldY };
                      setContextMenu(null);
                      onAddNoteAt(pos);
                    }}
                  >
                    <StickyNote size={14} />
                    <span>Add sticky note</span>
                  </button>
                  {items.length > 0 && (
                    <>
                      <div className="context-menu-sep" role="separator" />
                      <button
                        type="button"
                        role="menuitem"
                        className="context-menu-item"
                        onClick={() => {
                          setContextMenu(null);
                          onAutoLayout();
                        }}
                      >
                        <LayoutGrid size={14} />
                        <span>Tidy layout</span>
                      </button>
                    </>
                  )}
                </>
              )}
            </div>
          );
        })()}
      </div>
    );
  }
);
