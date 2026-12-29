import type React from "react";
import {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  ArrowUpRight,
  ChevronDown,
  Loader2,
  Maximize2,
  Minus,
  Plus,
  RefreshCw,
  Scan,
  Send,
  Trash2,
  Upload,
  X,
} from "lucide-react";
import type {
  CanvasItem,
  CommentThread,
  ItemRevision,
  PageWatcherInfo,
  RevisionRound,
  Section,
} from "../../shared/types.js";
import { formatVideoTimestampPrefix, isVideoMimeType } from "../../shared/utils.js";
import {
  CARD_HEADER_OFFSET,
  COMPARE_GAP,
  COMPARE_SUBHEADER_OFFSET,
  clamp,
  computeDisplayLayout,
  formatKb,
  formatRevisionOption,
  MAX_ZOOM,
  MIN_ZOOM,
  resolveItemRevisions,
} from "../canvas/layout.js";
import { MOD_KEY } from "../utils.js";
import { CanvasContextMenu, type CanvasContextMenuState } from "./CanvasContextMenu.js";
import { CanvasImage } from "./CanvasImage.js";
import { CanvasMinimap } from "./CanvasMinimap.js";
import { type DraftPin, hasDraftContent } from "./CommentPopover.js";
import { VideoCardMedia } from "./VideoCardMedia.js";

export type CanvasTool = "comment" | "select" | "hand";

interface Camera {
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
  onOpenLightbox: (src: string, caption: string, mimeType?: string) => void;
  onAnchorChange: (anchor: { x: number; y: number } | null) => void;
  watchers?: PageWatcherInfo[];
  rounds?: RevisionRound[];
  unsubmittedOpenCount?: number;
  hasPendingAiUpdate?: boolean;
  refreshingUpdate?: boolean;
  submittingRound?: boolean;
  onSubmitRound?: () => void;
  onCancelActiveRounds?: () => void;
  onApplyPendingAiUpdate?: () => void;
  onDismissPendingAiUpdate?: () => void;
}

function stripAiActorWrapper(raw?: string | null): string {
  const cleaned = raw?.trim() || "Agent";
  const match = /^AI\s*\(([^)]+)\)$/i.exec(cleaned);
  return match ? match[1].trim() : cleaned;
}

function formatWatcherShort(watchers: PageWatcherInfo[]): string {
  if (watchers.length > 1) return `${watchers.length} agents`;
  return stripAiActorWrapper(watchers[0]?.actor);
}

function getVideoTimestampPrefix(containerEl: HTMLElement | null): string | undefined {
  if (!containerEl) return undefined;
  const videoEl = containerEl.querySelector("video");
  if (!videoEl) return undefined;
  return formatVideoTimestampPrefix(videoEl.currentTime);
}

/**
 * Returns the exact screen-space bounding box of the rendered media pixels inside an `<img>` or
 * `<video>` using `object-fit: contain`, so pin percentages map 1:1 to natural media pixels even
 * on ultra-wide banners or extreme aspect ratios.
 */
function getContainedImageRect(containerEl: HTMLElement): { left: number; top: number; width: number; height: number } {
  const mediaEl = containerEl.querySelector<HTMLImageElement | HTMLVideoElement>("img, video");
  const rect = (mediaEl || containerEl).getBoundingClientRect();
  let natW = 0;
  let natH = 0;
  if (mediaEl instanceof HTMLVideoElement) {
    natW = mediaEl.videoWidth || Number(mediaEl.dataset.naturalWidth) || 0;
    natH = mediaEl.videoHeight || Number(mediaEl.dataset.naturalHeight) || 0;
  } else if (mediaEl instanceof HTMLImageElement) {
    natW = mediaEl.naturalWidth;
    natH = mediaEl.naturalHeight;
  }
  if (!natW || !natH || rect.width <= 0 || rect.height <= 0) {
    return { left: rect.left, top: rect.top, width: Math.max(1, rect.width), height: Math.max(1, rect.height) };
  }
  const natRatio = natW / natH;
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

function isAiUnacceptedPin(c: CommentThread): boolean {
  return c.status === "resolved" && c.resolvedByType === "ai" && !c.acceptedAt;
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
      watchers = [],
      rounds = [],
      unsubmittedOpenCount = 0,
      hasPendingAiUpdate = false,
      refreshingUpdate = false,
      submittingRound = false,
      onSubmitRound,
      onCancelActiveRounds,
      onApplyPendingAiUpdate,
      onDismissPendingAiUpdate,
    },
    ref
  ) => {
    const stageRef = useRef<HTMLDivElement | null>(null);
    const contextMenuRef = useRef<HTMLDivElement | null>(null);
    const [contextMenu, setContextMenu] = useState<CanvasContextMenuState | null>(null);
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
    const [boxDraw, setBoxDraw] = useState<{
      itemId: string;
      revisionId: string;
      x: number;
      y: number;
      width: number;
      height: number;
    } | null>(null);
    const suppressNextImageClickRef = useRef(false);

    const itemMap = useMemo(() => new Map(items.map((i) => [i.id, i])), [items]);

    const resolveRevisions = useCallback(
      (item: CanvasItem) =>
        resolveItemRevisions(item, compareMode, beforeRevisionOverrides, viewRevisionOverrides),
      [compareMode, beforeRevisionOverrides, viewRevisionOverrides]
    );

    const displayLayout = useMemo(
      () => computeDisplayLayout(items, sections, resolveRevisions),
      [items, sections, resolveRevisions]
    );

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
    const prevContextPageRef = useRef(pageId);
    useEffect(() => {
      if (prevContextPageRef.current !== pageId) {
        prevContextPageRef.current = pageId;
        setContextMenu(null);
      }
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
      (
        anchor: {
          itemId: string | null;
          revisionId: string | null;
          x: number;
          y: number;
          width?: number | null;
          height?: number | null;
        },
        commentId?: string
      ): { wx: number; wy: number } => {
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
            const anchorPctX =
              anchor.width && anchor.width > 0 ? Math.min(100, px + anchor.width) : px;
            if (g?.isCompare) {
              const { afterRev } = resolveRevisions(it);
              const onAfterPane = Boolean(afterRev && anchor.revisionId === afterRev.id);
              const paneX = onAfterPane ? baseX + it.width + COMPARE_GAP : baseX;
              const paneH = onAfterPane ? g.afterH : g.beforeH;
              return {
                wx: paneX + dx + (anchorPctX / 100) * it.width,
                wy: baseY + dy + CARD_HEADER_OFFSET + COMPARE_SUBHEADER_OFFSET + (py / 100) * paneH,
              };
            }
            const renderedH = g?.height ?? it.height;
            return {
              wx: baseX + dx + (anchorPctX / 100) * it.width,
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

    const startImageCommentInteraction = (
      e: React.PointerEvent<HTMLDivElement>,
      item: CanvasItem,
      targetRevisionId: string
    ) => {
      if (e.button !== 0 || spacePressed || tool !== "comment") return;
      e.preventDefault();
      e.stopPropagation();

      if (suppressNextImageClickRef.current) {
        suppressNextImageClickRef.current = false;
        return;
      }

      if (activeCommentId || activeDraftId) {
        onSelectComment(null);
        onDismissDraft();
        return;
      }

      const frameEl = e.currentTarget;
      const initialBody = getVideoTimestampPrefix(frameEl);
      const rect = getContainedImageRect(frameEl);
      const startClientX = e.clientX;
      const startClientY = e.clientY;
      const startPctX = clamp(((startClientX - rect.left) / Math.max(1, rect.width)) * 100, 0, 100);
      const startPctY = clamp(((startClientY - rect.top) / Math.max(1, rect.height)) * 100, 0, 100);

      let draggingBox = false;
      let latestBox = { x: startPctX, y: startPctY, width: 0, height: 0 };

      const onMove = (ev: PointerEvent) => {
        if (!draggingBox && Math.hypot(ev.clientX - startClientX, ev.clientY - startClientY) < 8) {
          return;
        }
        draggingBox = true;
        const curPctX = clamp(((ev.clientX - rect.left) / Math.max(1, rect.width)) * 100, 0, 100);
        const curPctY = clamp(((ev.clientY - rect.top) / Math.max(1, rect.height)) * 100, 0, 100);
        latestBox = {
          x: Math.min(startPctX, curPctX),
          y: Math.min(startPctY, curPctY),
          width: Math.abs(curPctX - startPctX),
          height: Math.abs(curPctY - startPctY),
        };
        setBoxDraw({
          itemId: item.id,
          revisionId: targetRevisionId,
          ...latestBox,
        });
      };

      const onUp = (ev: PointerEvent) => {
        window.removeEventListener("pointermove", onMove);
        window.removeEventListener("pointerup", onUp);
        setBoxDraw(null);
        onSelectComment(null);

        if (draggingBox && latestBox.width >= 1 && latestBox.height >= 1) {
          const anchorScreenX = rect.left + ((latestBox.x + latestBox.width) / 100) * rect.width;
          const anchorScreenY = rect.top + (latestBox.y / 100) * rect.height;
          onStartDraft({
            itemId: item.id,
            revisionId: targetRevisionId,
            x: Number(latestBox.x.toFixed(2)),
            y: Number(latestBox.y.toFixed(2)),
            width: Number(latestBox.width.toFixed(2)),
            height: Number(latestBox.height.toFixed(2)),
            screenX: anchorScreenX,
            screenY: anchorScreenY,
            initialBody,
          });
        } else {
          const px = clamp(startPctX, 0.5, 99.5);
          const py = clamp(startPctY, 0.5, 99.5);
          onStartDraft({
            itemId: item.id,
            revisionId: targetRevisionId,
            x: Number(px.toFixed(2)),
            y: Number(py.toFixed(2)),
            screenX: ev.clientX,
            screenY: ev.clientY,
            initialBody,
          });
        }
      };

      window.addEventListener("pointermove", onMove);
      window.addEventListener("pointerup", onUp);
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
      const maxPctX = c.width && c.width > 0 ? Math.max(0, 100 - c.width) : 99.5;
      const maxPctY = c.height && c.height > 0 ? Math.max(0, 100 - c.height) : 99.5;
      const minPct = c.width && c.width > 0 ? 0 : 0.5;

      const onMove = (ev: PointerEvent) => {
        if (!moved && Math.hypot(ev.clientX - startX, ev.clientY - startY) < 5) return;
        moved = true;
        if (c.itemId && frameEl) {
          const rect = getContainedImageRect(frameEl);
          const nx = clamp(((ev.clientX - rect.left) / Math.max(1, rect.width)) * 100, minPct, maxPctX);
          const ny = clamp(((ev.clientY - rect.top) / Math.max(1, rect.height)) * 100, minPct, maxPctY);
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
                !c.itemId &&
                (showResolvedPins || c.status !== "resolved" || isAiUnacceptedPin(c) || c.id === activeCommentId)
            ),
      [comments, hidePins, showResolvedPins, activeCommentId]
    );

    const getPaneComments = (item: CanvasItem, rev: ItemRevision, includeResolved: boolean) => {
      const list = allCommentsByItem.get(item.id) || [];
      const firstRevId = item.revisions[0]?.id;
      const isLatestRev = rev.id === item.revisions[item.revisions.length - 1]?.id;
      return list.filter((c) => {
        const matchesRev =
          item.revisions.length <= 1
            ? true
            : c.revisionId
              ? c.revisionId === rev.id || (isLatestRev && isAiUnacceptedPin(c))
              : rev.id === firstRevId;
        if (!matchesRev) return false;
        return includeResolved || c.status !== "resolved" || isAiUnacceptedPin(c) || c.id === activeCommentId;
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

    const boardBounds = useMemo(() => computeBounds(), [computeBounds]);

    const panCameraToWorldPoint = useCallback(
      (targetWx: number, targetWy: number) => {
        setCam((prev) => ({
          ...prev,
          x: stageSize.w / 2 - targetWx * prev.zoom,
          y: stageSize.h / 2 - targetWy * prev.zoom,
        }));
      },
      [stageSize.w, stageSize.h]
    );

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

            if (item.kind === "reference") {
              const targetItem =
                (item.refItemId ? itemMap.get(item.refItemId) : undefined) ||
                (item.refSlotKey ? items.find((candidate) => candidate.slotKey === item.refSlotKey) : undefined);
              const targetSection = item.refSectionId
                ? sections.find((sec) => sec.id === item.refSectionId)
                : undefined;
              const targetLabel = targetItem
                ? targetItem.title
                : item.refSectionTitle || targetSection?.title || item.refSlotKey || "Shared destination";
              const canJump = Boolean(targetItem || targetSection);
              const jumpToTarget = () => {
                if (targetItem) {
                  focusItem(targetItem);
                } else if (targetSection) {
                  const secItemIds = items
                    .filter((it) => it.sectionId === targetSection.id)
                    .map((it) => it.id);
                  if (secItemIds.length > 0) {
                    focusItems(secItemIds);
                  } else {
                    const el = stageRef.current;
                    const w = el?.clientWidth || stageSize.w;
                    const h = el?.clientHeight || stageSize.h;
                    const sg = displayLayout.sections.get(targetSection.id);
                    const sx = sg?.x ?? targetSection.x;
                    const sy = sg?.y ?? targetSection.y;
                    const sw = sg?.width ?? targetSection.width;
                    const sh = sg?.height ?? targetSection.height;
                    const zoom = clamp(Math.min((w - 160) / Math.max(1, sw), (h - 160) / Math.max(1, sh), 1.1), 0.25, 1.5);
                    setCam({
                      zoom,
                      x: (w - sw * zoom) / 2 - sx * zoom,
                      y: (h - sh * zoom) / 2 - sy * zoom,
                    });
                  }
                }
              };
              return (
                <div
                  key={item.id}
                  className={`ref-card ${selectedItemId === item.id ? "selected" : ""}`}
                  style={{
                    left: baseX + dx,
                    top: baseY + dy,
                    width: item.width,
                    minHeight: item.height,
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
                  <div className="ref-header">
                    <span className="ref-eyebrow">
                      <ArrowUpRight size={13} />
                      {item.badge || "Shared destination"}
                    </span>
                    <button
                      className="mini-icon-btn"
                      title="Delete reference"
                      aria-label={`Delete reference ${item.title}`}
                      onPointerDown={(e) => e.stopPropagation()}
                      onClick={(e) => {
                        e.stopPropagation();
                        onDeleteItem(item.id);
                      }}
                    >
                      <Trash2 size={13} />
                    </button>
                  </div>
                  <div className="ref-title">{item.title}</div>
                  {item.caption && <div className="ref-caption">{item.caption}</div>}
                  <button
                    type="button"
                    className="ref-jump-btn"
                    disabled={!canJump}
                    onPointerDown={(e) => e.stopPropagation()}
                    onClick={(e) => {
                      e.stopPropagation();
                      jumpToTarget();
                    }}
                  >
                    <span>Jump to {targetLabel}</span>
                    <ArrowUpRight size={13} />
                  </button>
                </div>
              );
            }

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
              const activeBoxDraw =
                boxDraw && boxDraw.itemId === item.id && boxDraw.revisionId === rev.id ? boxDraw : null;
              return (
                <div
                  className="card-frame"
                  style={{ width: item.width, height: frameHeight }}
                  onPointerDown={(e) => {
                    if (tool === "select") {
                      startItemDrag(e, item);
                    } else if (tool === "comment") {
                      startImageCommentInteraction(e, item, rev.id);
                    }
                  }}
                  onClick={(e) => {
                    if (tool === "select") {
                      e.stopPropagation();
                      setSelectedItemId(item.id);
                    }
                  }}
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
                      initialBody: getVideoTimestampPrefix(e.currentTarget),
                    });
                  }}
                >
                  <div className="card-image-clip">
                    {isVideoMimeType(rev.mimeType) ? (
                      <VideoCardMedia
                        key={rev.id}
                        src={rev.assetUrl}
                        naturalWidth={rev.naturalWidth}
                        naturalHeight={rev.naturalHeight}
                        title={item.title}
                        stageEl={stageRef.current}
                      />
                    ) : (
                      <CanvasImage
                        key={rev.id}
                        revision={rev}
                        title={item.title}
                        width={item.width}
                        height={frameHeight}
                        zoom={cam.zoom}
                      />
                    )}
                  </div>

                  {/* Live drag-to-highlight area box */}
                  {activeBoxDraw && (
                    <div
                      className="pin-region-box drawing"
                      style={{
                        left: `${activeBoxDraw.x}%`,
                        top: `${activeBoxDraw.y}%`,
                        width: `${activeBoxDraw.width}%`,
                        height: `${activeBoxDraw.height}%`,
                      }}
                    />
                  )}

                  {/* Area highlight boxes for posted comments */}
                  {paneComments.map((c) => {
                    if (!c.width || !c.height || c.width <= 0 || c.height <= 0) return null;
                    const px = pinDrag?.id === c.id ? pinDrag.x : c.x;
                    const py = pinDrag?.id === c.id ? pinDrag.y : c.y;
                    return (
                      <div
                        key={`box_${c.id}`}
                        className={`pin-region-box ${c.status === "resolved" ? "resolved" : ""} ${
                          c.authorType === "ai" ? "ai" : ""
                        } ${c.id === activeCommentId ? "active" : ""}`}
                        style={{
                          left: `${px}%`,
                          top: `${py}%`,
                          width: `${c.width}%`,
                          height: `${c.height}%`,
                        }}
                      />
                    );
                  })}

                  {/* Area highlight boxes for pending draft pins */}
                  {paneDrafts.map((d) => {
                    if (!d.width || !d.height || d.width <= 0 || d.height <= 0) return null;
                    const hasContent = hasDraftContent(d);
                    const isActive = d.id === activeDraftId;
                    return (
                      <div
                        key={`dbox_${d.id}`}
                        className={`pin-region-box draft ${hasContent ? "pending" : ""} ${isActive ? "active" : ""}`}
                        style={{
                          left: `${d.x}%`,
                          top: `${d.y}%`,
                          width: `${d.width}%`,
                          height: `${d.height}%`,
                        }}
                      />
                    );
                  })}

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
                          isAiUnacceptedPin(c) ? "ai-resolved" : ""
                        } ${
                          c.status === "open" &&
                          c.currentOutcome &&
                          !c.currentOutcome.isStale &&
                          c.currentOutcome.outcome !== "done"
                            ? "needs-human"
                            : ""
                        } ${c.authorType === "ai" ? "ai" : ""} ${c.id === activeCommentId ? "active" : ""}`}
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
                    const hasContent = hasDraftContent(d);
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
                  <span
                    className="rev-pill latest"
                    title={activeRev.commitSha ? `Commit ${activeRev.commitSha}` : undefined}
                  >
                    Latest · v{activeRev.version}
                    {activeRev.commitSha ? ` · ${activeRev.commitSha.slice(0, 7)}` : ""}
                  </span>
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
                  const videos = isVideoMimeType(activeRev.mimeType)
                    ? e.currentTarget.querySelectorAll("video")
                    : null;
                  const activeVideo = videos && videos.length > 0 ? videos[videos.length - 1] : null;
                  setContextMenu({
                    kind: "asset",
                    screenX: e.clientX,
                    screenY: e.clientY,
                    item,
                    revision: activeRev,
                    pinX: 50,
                    pinY: 18,
                    initialBody: activeVideo
                      ? formatVideoTimestampPrefix(activeVideo.currentTime)
                      : undefined,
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
                          onClick={() =>
                            onOpenLightbox(activeRev.assetUrl, item.title, activeRev.mimeType)
                          }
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
              const hasContent = hasDraftContent(d);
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
            <span>Drop PNG, JPEG, GIF, WebP, AVIF, SVG, MP4, or WebM to place here</span>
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

        {/* Bottom-right HUD: floating agent loop pill (left of navigator) + Minimap */}
        {(() => {
          const claimedRounds = rounds.filter((r) => r.status === "claimed");
          const submittedRounds = rounds.filter((r) => r.status === "submitted");
          const queuedCount = submittedRounds.reduce((sum, r) => sum + r.commentIds.length, 0);
          const hasMinimap = items.length > 0 || sections.length > 0;

          let hudPill: React.ReactNode = null;
          if (hasPendingAiUpdate && onApplyPendingAiUpdate) {
            hudPill = (
              <div
                className="round-dispatch-pill update-ready"
                role="status"
                aria-live="polite"
                onPointerDown={(e) => e.stopPropagation()}
              >
                <span className="round-ready-dot" aria-hidden="true" />
                <span className="round-dispatch-label">Revision ready</span>
                <button
                  type="button"
                  className="btn round-dispatch-btn"
                  disabled={refreshingUpdate}
                  onClick={onApplyPendingAiUpdate}
                >
                  <RefreshCw size={13} />
                  <span>Refresh</span>
                </button>
                {onDismissPendingAiUpdate && (
                  <button
                    type="button"
                    className="round-pill-dismiss"
                    title="Dismiss"
                    aria-label="Dismiss update notification"
                    onClick={onDismissPendingAiUpdate}
                  >
                    <X size={13} />
                  </button>
                )}
              </div>
            );
          } else if (claimedRounds.length > 0) {
            const agentName = stripAiActorWrapper(claimedRounds[0]?.claimedBy);
            hudPill = (
              <div
                className="round-dispatch-pill working"
                role="status"
                aria-live="polite"
                onPointerDown={(e) => e.stopPropagation()}
              >
                <Loader2 size={14} className="round-working-spinner" aria-hidden="true" />
                <span className="round-dispatch-label">
                  {unsubmittedOpenCount > 0
                    ? "Working…"
                    : `${agentName} working…${queuedCount > 0 ? ` · +${queuedCount}` : ""}`}
                </span>
                {unsubmittedOpenCount > 0 && onSubmitRound && (
                  <button
                    type="button"
                    className="btn round-dispatch-btn"
                    disabled={submittingRound}
                    title={`Queue ${unsubmittedOpenCount} additional ${
                      unsubmittedOpenCount === 1 ? "comment" : "comments"
                    } for the agent's next revision`}
                    onClick={onSubmitRound}
                  >
                    <Send size={12} />
                    <span>{submittingRound ? "Sending…" : `Send ${unsubmittedOpenCount} more`}</span>
                  </button>
                )}
                {onCancelActiveRounds && (
                  <button
                    type="button"
                    className="round-pill-dismiss"
                    title="Cancel active round (if agent stopped)"
                    aria-label="Cancel active revision round"
                    onClick={onCancelActiveRounds}
                  >
                    <X size={13} />
                  </button>
                )}
              </div>
            );
          } else if (submittedRounds.length > 0) {
            hudPill = (
              <div
                className="round-dispatch-pill queued"
                role="status"
                aria-live="polite"
                onPointerDown={(e) => e.stopPropagation()}
              >
                <span className="round-queued-dot" aria-hidden="true" />
                <span className="round-dispatch-label">
                  {queuedCount} {queuedCount === 1 ? "comment" : "comments"} queued
                </span>
                {unsubmittedOpenCount > 0 && onSubmitRound && (
                  <button
                    type="button"
                    className="btn round-dispatch-btn"
                    disabled={submittingRound}
                    title={`Queue ${unsubmittedOpenCount} additional ${
                      unsubmittedOpenCount === 1 ? "comment" : "comments"
                    }`}
                    onClick={onSubmitRound}
                  >
                    <Send size={12} />
                    <span>{submittingRound ? "Sending…" : `Send ${unsubmittedOpenCount} more`}</span>
                  </button>
                )}
                {onCancelActiveRounds && (
                  <button
                    type="button"
                    className="round-pill-dismiss"
                    title="Cancel queued round"
                    aria-label="Cancel queued revision round"
                    onClick={onCancelActiveRounds}
                  >
                    <X size={13} />
                  </button>
                )}
              </div>
            );
          } else if (unsubmittedOpenCount > 0 && onSubmitRound) {
            const hasWatchers = watchers.length > 0;
            const sendButton = (
              <button
                type="button"
                className={
                  hasWatchers
                    ? "btn round-dispatch-btn"
                    : "btn round-dispatch-btn round-dispatch-standalone"
                }
                disabled={submittingRound}
                title={
                  hasWatchers
                    ? `Freeze ${unsubmittedOpenCount} open ${
                        unsubmittedOpenCount === 1 ? "comment" : "comments"
                      } and wake the listening agent`
                    : `Queue ${unsubmittedOpenCount} open ${
                        unsubmittedOpenCount === 1 ? "comment" : "comments"
                      } for an agent to claim`
                }
                onPointerDown={hasWatchers ? undefined : (e) => e.stopPropagation()}
                onClick={onSubmitRound}
              >
                <Send size={13} />
                <span>
                  {submittingRound
                    ? "Sending…"
                    : `Send ${unsubmittedOpenCount} ${
                        unsubmittedOpenCount === 1 ? "comment" : "comments"
                      }`}
                </span>
              </button>
            );
            hudPill = hasWatchers ? (
              <div
                className="round-dispatch-pill"
                role="status"
                aria-live="polite"
                onPointerDown={(e) => e.stopPropagation()}
              >
                <span className="watcher-dot" aria-hidden="true" />
                <span className="round-dispatch-label">{formatWatcherShort(watchers)}</span>
                {sendButton}
              </div>
            ) : (
              sendButton
            );
          }

          if (!hudPill && !hasMinimap) return null;
          return (
            <div className="canvas-bottom-right">
              {hudPill}
              {hasMinimap && (
                <CanvasMinimap
                  bounds={boardBounds}
                  sections={sections}
                  items={items}
                  comments={comments}
                  displayLayout={displayLayout}
                  cam={cam}
                  stageSize={stageSize}
                  getCommentWorldPos={getCommentWorldPos}
                  onPanToWorldPoint={panCameraToWorldPoint}
                />
              )}
            </div>
          );
        })()}

        {/* Custom Right-Click Context Menu */}
        {contextMenu && (
          <CanvasContextMenu
            menu={contextMenu}
            menuRef={contextMenuRef}
            hasItems={items.length > 0}
            onClose={() => setContextMenu(null)}
            onStartComment={(draft) => {
              onSelectComment(null);
              onStartDraft(draft);
            }}
            onUploadRevision={onUploadRevision}
            onDeleteItem={onDeleteItem}
            onUploadAt={onUploadAt}
            onAddNoteAt={onAddNoteAt}
            onAutoLayout={onAutoLayout}
          />
        )}
      </div>
    );
  }
);
