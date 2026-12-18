import React, { useCallback, useEffect, useRef, useState } from "react";
import {
  ArrowRight,
  Check,
  ChevronRight,
  Columns2,
  Copy,
  Eye,
  EyeOff,
  FileDown,
  Hand,
  MessageSquare,
  MessageSquarePlus,
  MousePointer2,
  PanelLeft,
  Plus,
  RefreshCw,
  StickyNote,
  Upload,
  X,
} from "lucide-react";
import type {
  CanvasItem,
  CommentThread,
  HistoryEvent,
  Page,
  PageDetail,
  Project,
  ServerEvent,
  WorkspaceTree,
} from "../shared/types.js";
import { buildPagePath, computeDisplaySize } from "../shared/utils.js";
import { api } from "./api.js";
import { isSupportedImageFile, readFileAsDataUrl, SUPPORTED_IMAGE_ACCEPT } from "./utils.js";
import {
  CommentPopover,
  type DraftPin,
  type PendingAttachment,
} from "./components/CommentPopover.js";
import {
  InfiniteCanvas,
  type CanvasTool,
  type InfiniteCanvasHandle,
} from "./components/InfiniteCanvas.js";
import { RightPanel, type CommentFilter } from "./components/RightPanel.js";
import { Sidebar } from "./components/Sidebar.js";

function getNaturalImageSize(dataUrl: string): Promise<{ width: number; height: number } | null> {
  return new Promise((resolve) => {
    const img = new Image();
    img.onload = () => {
      if (img.naturalWidth > 0 && img.naturalHeight > 0) {
        resolve({ width: img.naturalWidth, height: img.naturalHeight });
      } else {
        resolve(null);
      }
    };
    img.onerror = () => resolve(null);
    img.src = dataUrl;
  });
}

function parseBrowserRoute(): {
  projectSlug?: string;
  pagePath?: string;
  pageId?: string;
  commentId?: string;
  itemId?: string;
} {
  const url = new URL(window.location.href);
  const commentId = url.searchParams.get("comment") || undefined;
  const itemId = url.searchParams.get("item") || undefined;
  const pathname = url.pathname.replace(/\/+$/, "");

  if (pathname.startsWith("/p/")) {
    const rest = pathname.slice(3);
    const parts = rest.split("/").map(decodeURIComponent).filter(Boolean);
    const projectSlug = parts[0];
    const pagePath = parts.slice(1).join("/") || undefined;
    return { projectSlug, pagePath, commentId, itemId };
  }
  if (pathname.startsWith("/pages/")) {
    const pageId = decodeURIComponent(pathname.slice(7).split("/")[0]);
    return { pageId, commentId, itemId };
  }
  return { commentId, itemId };
}

type ThemePreference = "system" | "light" | "dark";

function readStoredTheme(): ThemePreference {
  try {
    const raw = localStorage.getItem("pinboard.theme");
    if (raw === "light" || raw === "dark" || raw === "system") return raw;
  } catch {
    // ignore
  }
  return "system";
}

function getSystemTheme(): "light" | "dark" {
  if (typeof window === "undefined" || !window.matchMedia) return "light";
  return window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
}

interface PendingAiUpdate {
  pageId: string;
  projectId?: string;
  pageTitle?: string;
  projectName?: string;
  revisions: number;
  items: number;
  notes: number;
  lastItemTitle?: string;
  isCurrentPage: boolean;
}

function formatPendingAiUpdate(u: PendingAiUpdate): string {
  const total = u.revisions + u.items + u.notes;
  const target = u.pageTitle ? `"${u.pageTitle}"` : "another page";
  if (u.revisions > 0 && u.items === 0 && u.notes === 0) {
    if (u.revisions === 1) {
      if (u.isCurrentPage) {
        return u.lastItemTitle
          ? `New revision for "${u.lastItemTitle}"`
          : "New revision available";
      }
      return `New revision on ${target}`;
    }
    return u.isCurrentPage
      ? `${u.revisions} new revisions available`
      : `${u.revisions} new revisions on ${target}`;
  }
  if (u.items > 0 && u.revisions === 0 && u.notes === 0) {
    if (u.items === 1) {
      if (u.isCurrentPage) {
        return u.lastItemTitle
          ? `New visual "${u.lastItemTitle}" uploaded`
          : "New visual uploaded";
      }
      return `New visual on ${target}`;
    }
    return u.isCurrentPage
      ? `${u.items} new visuals uploaded`
      : `${u.items} new visuals on ${target}`;
  }
  if (u.notes > 0 && u.items === 0 && u.revisions === 0) {
    if (u.notes === 1) {
      return u.isCurrentPage ? "New note added" : `New note on ${target}`;
    }
    return u.isCurrentPage ? `${u.notes} new notes added` : `${u.notes} new notes on ${target}`;
  }
  if (u.isCurrentPage && u.revisions > 0 && u.items > 0) {
    const revLabel = `${u.revisions} ${u.revisions === 1 ? "revision" : "revisions"}`;
    const visLabel = `${u.items} ${u.items === 1 ? "visual" : "visuals"}`;
    return `New updates: ${revLabel}, ${visLabel}`;
  }
  return u.isCurrentPage
    ? `${total} new updates available`
    : `${total} new updates on ${target}`;
}

export const App: React.FC = () => {
  const canvasRef = useRef<InfiniteCanvasHandle | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const revisionTargetRef = useRef<CanvasItem | null>(null);
  const uploadWorldPosRef = useRef<{ x: number; y: number } | null>(null);
  const noteWorldPosRef = useRef<{ x: number; y: number } | null>(null);

  const [themePref, setThemePref] = useState<ThemePreference>(readStoredTheme);
  const [systemTheme, setSystemTheme] = useState<"light" | "dark">(getSystemTheme);
  const resolvedTheme = themePref === "system" ? systemTheme : themePref;

  useEffect(() => {
    document.documentElement.dataset.theme = resolvedTheme;
  }, [resolvedTheme]);

  useEffect(() => {
    if (typeof window === "undefined" || !window.matchMedia) return;
    const mq = window.matchMedia("(prefers-color-scheme: dark)");
    const onChange = (e: MediaQueryListEvent) => setSystemTheme(e.matches ? "dark" : "light");
    mq.addEventListener("change", onChange);
    return () => mq.removeEventListener("change", onChange);
  }, []);

  const cycleTheme = useCallback(() => {
    setThemePref((prev) => {
      // Ergonomic cycle: first click from System immediately flips the visible theme,
      // second click switches to the opposite explicit theme, third click returns to System.
      let next: ThemePreference;
      if (prev === "system") {
        next = systemTheme === "dark" ? "light" : "dark";
      } else if (prev === (systemTheme === "dark" ? "light" : "dark")) {
        next = systemTheme;
      } else {
        next = "system";
      }
      try {
        localStorage.setItem("pinboard.theme", next);
      } catch {
        // ignore
      }
      return next;
    });
  }, [systemTheme]);

  const [workspace, setWorkspace] = useState<WorkspaceTree | null>(null);
  const [initialLoaded, setInitialLoaded] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [pageDetail, setPageDetail] = useState<PageDetail | null>(null);
  const [history, setHistory] = useState<HistoryEvent[]>([]);
  const [liveConnected, setLiveConnected] = useState(false);

  const [leftOpen, setLeftOpen] = useState(() =>
    typeof window !== "undefined" ? window.innerWidth >= 900 : true
  );
  const [rightOpen, setRightOpen] = useState(() =>
    typeof window !== "undefined" ? window.innerWidth >= 1100 : true
  );
  const [leftWidth, setLeftWidth] = useState<number>(() => {
    try {
      const saved = Number(localStorage.getItem("pinboard.leftSidebarW"));
      if (Number.isFinite(saved) && saved >= 200 && saved <= 420) return saved;
    } catch {}
    return 268;
  });
  const [rightWidth, setRightWidth] = useState<number>(() => {
    try {
      const saved = Number(localStorage.getItem("pinboard.rightSidebarW"));
      if (Number.isFinite(saved) && saved >= 260 && saved <= 520) return saved;
    } catch {}
    return 344;
  });
  const [resizingSide, setResizingSide] = useState<"left" | "right" | null>(null);

  const startSidebarResize = useCallback(
    (side: "left" | "right", e: React.PointerEvent) => {
      if (e.button !== 0) return;
      e.preventDefault();
      e.stopPropagation();
      const startX = e.clientX;
      const startW = side === "left" ? leftWidth : rightWidth;
      setResizingSide(side);
      document.body.style.cursor = "col-resize";
      document.body.style.userSelect = "none";

      let latest = startW;
      const onMove = (ev: PointerEvent) => {
        const otherW = side === "left" ? (rightOpen ? rightWidth : 0) : leftOpen ? leftWidth : 0;
        const viewportMax = Math.max(200, window.innerWidth - otherW - 320);
        if (side === "left") {
          const maxW = Math.min(420, viewportMax);
          latest = Math.round(Math.max(200, Math.min(maxW, startW + (ev.clientX - startX))));
          setLeftWidth(latest);
        } else {
          const maxW = Math.min(520, viewportMax);
          latest = Math.round(Math.max(260, Math.min(maxW, startW - (ev.clientX - startX))));
          setRightWidth(latest);
        }
      };
      const onUp = () => {
        window.removeEventListener("pointermove", onMove);
        window.removeEventListener("pointerup", onUp);
        setResizingSide(null);
        document.body.style.cursor = "";
        document.body.style.userSelect = "";
        try {
          localStorage.setItem(
            side === "left" ? "pinboard.leftSidebarW" : "pinboard.rightSidebarW",
            String(latest)
          );
        } catch {}
      };
      window.addEventListener("pointermove", onMove);
      window.addEventListener("pointerup", onUp);
    },
    [leftWidth, rightWidth, leftOpen, rightOpen]
  );
  const [tool, setTool] = useState<CanvasTool>("comment");
  const [hidePins, setHidePins] = useState(false);
  const [compareMode, setCompareMode] = useState(false);
  const [beforeRevisionOverrides, setBeforeRevisionOverrides] = useState<Record<string, string>>({});
  const [viewRevisionOverrides, setViewRevisionOverrides] = useState<Record<string, string>>({});
  const [commentFilter, setCommentFilter] = useState<CommentFilter>("open");
  const showResolvedPins = commentFilter !== "open";
  const prevPageIdRef = useRef<string | null>(null);
  const prevRevisionCountsRef = useRef<Map<string, number>>(new Map());
  const pendingFocusRef = useRef<{ commentId?: string; itemId?: string } | null>(null);
  const [pendingLiveFocusIds, setPendingLiveFocusIds] = useState<string[] | null>(null);
  const [pendingAiUpdate, setPendingAiUpdate] = useState<PendingAiUpdate | null>(null);
  const pendingAiUpdateRef = useRef<PendingAiUpdate | null>(null);
  const [refreshingUpdate, setRefreshingUpdate] = useState(false);
  const [addMenuOpen, setAddMenuOpen] = useState(false);
  const addMenuRef = useRef<HTMLDivElement | null>(null);
  const [copiedEmptyPrompt, setCopiedEmptyPrompt] = useState(false);

  const [activeCommentId, setActiveCommentId] = useState<string | null>(null);
  const [popoverAnchor, setPopoverAnchor] = useState<{ x: number; y: number } | null>(null);
  const handleAnchorChange = useCallback((next: { x: number; y: number } | null) => {
    setPopoverAnchor((prev) => {
      if (prev === next) return prev;
      if (prev && next && prev.x === next.x && prev.y === next.y) return prev;
      return next;
    });
  }, []);
  const [draftPins, setDraftPins] = useState<DraftPin[]>([]);
  const [activeDraftId, setActiveDraftId] = useState<string | null>(null);
  const [lightbox, setLightbox] = useState<{ src: string; caption: string } | null>(null);
  const [toastMsg, setToastMsg] = useState<string | null>(null);

  const hasDraftContent = (d: DraftPin) => d.body.trim().length > 0 || d.attachments.length > 0;

  const dismissActiveDraft = useCallback(() => {
    setDraftPins((prev) => prev.filter(hasDraftContent));
    setActiveDraftId(null);
  }, []);

  const clearAllDrafts = useCallback(() => {
    setDraftPins([]);
    setActiveDraftId(null);
  }, []);

  const startNewDraft = useCallback((pos: Omit<DraftPin, "id" | "body" | "attachments">) => {
    const id = `draft_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
    const created: DraftPin = { ...pos, id, body: "", attachments: [] };
    setDraftPins((prev) => [...prev.filter(hasDraftContent), created]);
    setActiveCommentId(null);
    setPopoverAnchor({ x: pos.screenX, y: pos.screenY });
    setActiveDraftId(id);
  }, []);

  const selectDraft = useCallback((draft: DraftPin, anchor: { x: number; y: number }) => {
    setDraftPins((prev) =>
      prev
        .filter((d) => d.id === draft.id || hasDraftContent(d))
        .map((d) => (d.id === draft.id ? { ...d, screenX: anchor.x, screenY: anchor.y } : d))
    );
    setActiveCommentId(null);
    setPopoverAnchor(anchor);
    setActiveDraftId(draft.id);
  }, []);

  const updateDraftBody = useCallback((draftId: string, body: string) => {
    setDraftPins((prev) => prev.map((d) => (d.id === draftId ? { ...d, body } : d)));
  }, []);

  const updateDraftAttachments = useCallback((draftId: string, attachments: PendingAttachment[]) => {
    setDraftPins((prev) => prev.map((d) => (d.id === draftId ? { ...d, attachments } : d)));
  }, []);

  const discardDraft = useCallback((draftId: string) => {
    setDraftPins((prev) => prev.filter((d) => d.id !== draftId));
    setActiveDraftId((cur) => (cur === draftId ? null : cur));
  }, []);

  // Modals
  const [projectModal, setProjectModal] = useState(false);
  const [pageModal, setPageModal] = useState<{ project: Project } | null>(null);
  const [noteModal, setNoteModal] = useState(false);
  const [confirmModal, setConfirmModal] = useState<{
    title: string;
    message: string;
    confirmLabel?: string;
    onConfirm: () => Promise<void> | void;
  } | null>(null);
  const [confirmBusy, setConfirmBusy] = useState(false);
  const [modalBusy, setModalBusy] = useState(false);
  const [isNavigating, setIsNavigating] = useState(false);

  // Form states
  const [formName, setFormName] = useState("");
  const [formExtra, setFormExtra] = useState("");

  const toast = useCallback((msg: string) => {
    setToastMsg(msg);
  }, []);

  const copyToClipboard = useCallback(
    async (text: string, successToast: string) => {
      try {
        await navigator.clipboard.writeText(text);
        toast(successToast);
      } catch {
        // Fallback for restricted clipboard contexts
        const ta = document.createElement("textarea");
        ta.value = text;
        ta.style.position = "fixed";
        ta.style.opacity = "0";
        document.body.appendChild(ta);
        ta.select();
        document.execCommand("copy");
        document.body.removeChild(ta);
        toast(successToast);
      }
    },
    [toast]
  );

  // Close the topbar "+" menu on outside click
  useEffect(() => {
    if (!addMenuOpen) return;
    const onPointerDown = (e: PointerEvent) => {
      if (addMenuRef.current && !addMenuRef.current.contains(e.target as Node)) {
        setAddMenuOpen(false);
      }
    };
    window.addEventListener("pointerdown", onPointerDown);
    return () => window.removeEventListener("pointerdown", onPointerDown);
  }, [addMenuOpen]);

  useEffect(() => {
    if (!toastMsg) return;
    const t = setTimeout(() => setToastMsg(null), 2600);
    return () => clearTimeout(t);
  }, [toastMsg]);

  const activePageId = pageDetail?.page.id || null;
  const activePageIdRef = useRef<string | null>(null);
  activePageIdRef.current = activePageId;
  const selectedPageIdRef = useRef<string | null>(null);
  // navSeqRef ONLY increments on explicit navigation (route change / sidebar click / delete);
  // background refreshes use refreshSeqRef so they can NEVER cancel a pending Back/Forward navigation!
  const navSeqRef = useRef(0);
  const refreshSeqRef = useRef(0);
  // While an explicit navigation is in flight, defer background SSE refreshes so a live upload
  // can NEVER cancel `navigateToPage`'s `loadPage` and leave displayed board & URL out of sync!
  const navigatingRef = useRef(false);
  const pendingSseRefreshRef = useRef(false);

  const loadWorkspace = useCallback(async () => {
    const ws = await api.getWorkspace();
    setWorkspace(ws);
    return ws;
  }, []);

  const loadPage = useCallback(
    async (pageId: string, opts?: { refreshOnly?: boolean; commentsOnly?: boolean }) => {
      if (opts?.refreshOnly) {
        if (navigatingRef.current || selectedPageIdRef.current !== pageId) {
          if (navigatingRef.current) pendingSseRefreshRef.current = true;
          return null;
        }
      }
      const navSeq = opts?.refreshOnly ? navSeqRef.current : ++navSeqRef.current;
      const refreshSeq = ++refreshSeqRef.current;
      if (!opts?.refreshOnly) {
        selectedPageIdRef.current = pageId;
      }
      const [detail, hist] = await Promise.all([
        api.getPageDetail(pageId),
        api.getHistory({ pageId, limit: 80 }),
      ]);
      // Ignore stale responses if a newer navigation or newer refresh has superseded this request
      if (
        navSeq !== navSeqRef.current ||
        refreshSeq !== refreshSeqRef.current ||
        selectedPageIdRef.current !== pageId
      ) {
        return null;
      }
      if (opts?.commentsOnly) {
        setPageDetail((prev) =>
          prev && prev.page.id === detail.page.id ? { ...prev, comments: detail.comments } : detail
        );
      } else {
        setPageDetail(detail);
      }
      setHistory(hist.events);
      document.title = `${detail.page.title} · ${detail.project.name} — Pinboard`;
      return detail;
    },
    []
  );

  const refreshPageIfActive = useCallback(
    (pageId: string, opts?: { commentsOnly?: boolean }) =>
      loadPage(pageId, { refreshOnly: true, commentsOnly: opts?.commentsOnly }),
    [loadPage]
  );

  const refreshCommentsIfPending = useCallback(
    (pageId: string) =>
      refreshPageIfActive(pageId, {
        commentsOnly: Boolean(
          pendingAiUpdateRef.current?.isCurrentPage &&
            pendingAiUpdateRef.current.pageId === pageId
        ),
      }),
    [refreshPageIfActive]
  );

  const clearPendingAiUpdate = useCallback(() => {
    pendingAiUpdateRef.current = null;
    setPendingAiUpdate(null);
  }, []);

  const navigateToPage = useCallback(
    async (project: Project, page: Page, pushHistory = true) => {
      const navSeq = navSeqRef.current + 1;
      const previousPageId = activePageIdRef.current;
      selectedPageIdRef.current = page.id;
      navigatingRef.current = true;
      pendingSseRefreshRef.current = false;
      clearPendingAiUpdate();
      setIsNavigating(true);
      setNoteModal(false);
      setActiveCommentId(null);
      clearAllDrafts();
      try {
        const loaded = await loadPage(page.id);
        if (loaded && pushHistory && navSeqRef.current === navSeq) {
          window.history.pushState(null, "", buildPagePath(project.slug, page.path));
        }
      } catch (err) {
        if (navSeqRef.current === navSeq) {
          // Restore active selection so failed navigation never leaves URL/selection/board out of sync
          selectedPageIdRef.current = previousPageId;
          toast(err instanceof Error ? err.message : "Failed to load page");
        }
      } finally {
        if (navSeqRef.current === navSeq) {
          navigatingRef.current = false;
          setIsNavigating(false);
          if (pendingSseRefreshRef.current && selectedPageIdRef.current) {
            pendingSseRefreshRef.current = false;
            void refreshPageIfActive(selectedPageIdRef.current).catch(() => {});
          }
        }
      }
    },
    [loadPage, refreshPageIfActive, clearPendingAiUpdate, clearAllDrafts, toast]
  );

  const handleApplyPendingAiUpdate = useCallback(async () => {
    const pending = pendingAiUpdateRef.current;
    if (!pending || refreshingUpdate) return;
    setRefreshingUpdate(true);
    clearPendingAiUpdate();
    try {
      if (pending.isCurrentPage && selectedPageIdRef.current === pending.pageId) {
        await Promise.all([refreshPageIfActive(pending.pageId), loadWorkspace()]);
        return;
      }
      const ws = await loadWorkspace();
      for (const proj of ws.projects) {
        const targetPage = proj.pages.find((p) => p.id === pending.pageId);
        if (targetPage) {
          await navigateToPage(proj, targetPage);
          return;
        }
      }
      toast("That page is no longer available");
    } catch (err) {
      toast(err instanceof Error ? err.message : "Failed to refresh board");
    } finally {
      setRefreshingUpdate(false);
    }
  }, [clearPendingAiUpdate, loadWorkspace, navigateToPage, refreshPageIfActive, refreshingUpdate, toast]);

  // Initial & browser history (Back/Forward) route resolution
  const resolveInitial = useCallback(async () => {
    const navSeq = ++navSeqRef.current;
    // Clear selectedPageIdRef immediately and disable writes until destination loads
    selectedPageIdRef.current = null;
    navigatingRef.current = true;
    pendingSseRefreshRef.current = false;
    setIsNavigating(true);
    setLoadError(null);
    setNoteModal(false);
    setActiveCommentId(null);
    clearAllDrafts();

    try {
      const route = parseBrowserRoute();
      const ws = await loadWorkspace();
      if (navSeq !== navSeqRef.current) return;

      const hasExplicitRoute = Boolean(route.projectSlug || route.pageId);
      let detail: PageDetail | null = null;
      let routeError: string | null = null;
      if (route.projectSlug) {
        try {
          const res = await api.resolveDeepLink(route.projectSlug, route.pagePath);
          if ("page" in res && res.page) {
            detail = res as PageDetail;
          } else {
            routeError = `No pages found in project "${route.projectSlug}".`;
          }
        } catch (err) {
          routeError = err instanceof Error ? err.message : "Board not found";
        }
      } else if (route.pageId) {
        try {
          detail = await api.getPageDetail(route.pageId);
        } catch (err) {
          routeError = err instanceof Error ? err.message : "Page not found";
        }
      }
      if (navSeq !== navSeqRef.current) return;

      if (!detail && hasExplicitRoute) {
        // Explicit deep-link or Back/Forward route failed: clear stale board so feedback can NEVER land on the wrong board!
        setPageDetail(null);
        setHistory([]);
        setLoadError(routeError || "Board not found");
        return;
      }

      if (!detail) {
        for (const proj of ws.projects) {
          if (proj.pages.length > 0) {
            detail = await api.getPageDetail(proj.pages[0].id);
            if (navSeq !== navSeqRef.current) return;
            window.history.replaceState(null, "", buildPagePath(proj.slug, proj.pages[0].path));
            break;
          }
        }
      }

      if (detail) {
        if (navSeq !== navSeqRef.current) return;
        selectedPageIdRef.current = detail.page.id;
        pendingFocusRef.current =
          route.commentId || route.itemId
            ? { commentId: route.commentId, itemId: route.itemId }
            : null;
        setPageDetail(detail);
        document.title = `${detail.page.title} · ${detail.project.name} — Pinboard`;
        const hist = await api.getHistory({ pageId: detail.page.id, limit: 80 });
        if (navSeq !== navSeqRef.current || selectedPageIdRef.current !== detail.page.id) return;
        setHistory(hist.events);
      } else {
        setPageDetail(null);
        setHistory([]);
      }
    } catch (err) {
      if (navSeq === navSeqRef.current) {
        setPageDetail(null);
        setHistory([]);
        setLoadError(err instanceof Error ? err.message : "Could not reach local Pinboard server");
      }
    } finally {
      if (navSeq === navSeqRef.current) {
        navigatingRef.current = false;
        setInitialLoaded(true);
        setIsNavigating(false);
        if (pendingSseRefreshRef.current && selectedPageIdRef.current) {
          pendingSseRefreshRef.current = false;
          void refreshPageIfActive(selectedPageIdRef.current).catch(() => {});
        }
      }
    }
  }, [loadWorkspace, refreshPageIfActive, clearAllDrafts]);

  useEffect(() => {
    void resolveInitial();
    const onPop = () => void resolveInitial();
    window.addEventListener("popstate", onPop);
    return () => window.removeEventListener("popstate", onPop);
  }, [resolveInitial]);

  // Live SSE sync (browser updates immediately when AI uploads or replies!)
  useEffect(() => {
    let es: EventSource | null = null;
    let closed = false;
    let retryTimer: ReturnType<typeof setTimeout> | null = null;

    const connect = () => {
      if (closed) return;
      es = new EventSource("/api/events");
      es.addEventListener("connected", () => {
        setLiveConnected(true);
        // Catch up on any updates that happened while disconnected (e.g. during server restart)
        void loadWorkspace().catch(() => {
          // ignore transient network errors
        });
        const curPage = selectedPageIdRef.current;
        if (navigatingRef.current) {
          pendingSseRefreshRef.current = true;
        } else if (curPage && !pendingAiUpdateRef.current?.isCurrentPage) {
          void refreshPageIfActive(curPage).catch(() => {
            // page may have been deleted while offline
          });
        }
      });
      es.addEventListener("update", (ev) => {
        try {
          const data = JSON.parse((ev as MessageEvent).data) as ServerEvent;
          void loadWorkspace().catch(() => {
            // ignore transient network errors
          });
          const curPage = selectedPageIdRef.current;
          const isAiBoardUpload =
            data.actorType === "ai" &&
            data.type === "page:changed" &&
            Boolean(data.pageId) &&
            (data.reason === "revision" || data.reason === "item" || data.reason === "note");

          if (isAiBoardUpload && data.pageId) {
            const isCurrent = Boolean(curPage && data.pageId === curPage);
            const prev = pendingAiUpdateRef.current;
            // Don't let background-page uploads overwrite a pending notice for the active page
            if (prev?.isCurrentPage && !isCurrent) {
              return;
            }
            const base: PendingAiUpdate =
              prev && prev.pageId === data.pageId
                ? { ...prev, isCurrentPage: isCurrent }
                : {
                    pageId: data.pageId,
                    projectId: data.projectId,
                    pageTitle: data.pageTitle,
                    projectName: data.projectName,
                    revisions: 0,
                    items: 0,
                    notes: 0,
                    isCurrentPage: isCurrent,
                  };
            if (data.reason === "revision") base.revisions += 1;
            else if (data.reason === "item") base.items += 1;
            else if (data.reason === "note") base.notes += 1;
            if (data.itemTitle) base.lastItemTitle = data.itemTitle;
            if (data.pageTitle) base.pageTitle = data.pageTitle;
            if (data.projectName) base.projectName = data.projectName;
            if (isCurrent) {
              // Cancel any in-flight page refresh (e.g. from ensureProject/ensurePage) so new revisions don't sneak in
              refreshSeqRef.current++;
            }
            pendingAiUpdateRef.current = base;
            setPendingAiUpdate(base);
            return;
          }

          // AI ensureProject / ensurePage calls only update the sidebar tree (already refreshed via loadWorkspace)
          if (data.type === "workspace:changed" && data.actorType === "ai") {
            return;
          }

          // While an AI board update is waiting for manual refresh on this page,
          // don't auto-reload the page items/revisions out from under the user.
          if (
            curPage &&
            pendingAiUpdateRef.current?.isCurrentPage &&
            pendingAiUpdateRef.current.pageId === curPage &&
            (!data.pageId || data.pageId === curPage)
          ) {
            if (data.type === "comment:changed" && data.actorType !== "ai") {
              void refreshPageIfActive(curPage, { commentsOnly: true }).catch(() => {});
            }
            return;
          }

          if (navigatingRef.current) {
            if (!curPage || !data.pageId || data.pageId === curPage) {
              pendingSseRefreshRef.current = true;
            }
          } else if (curPage && (!data.pageId || data.pageId === curPage)) {
            void refreshPageIfActive(curPage).catch(() => {
              // page may have just been deleted
            });
          }
        } catch {
          // ignore
        }
      });
      es.onerror = () => {
        setLiveConnected(false);
        es?.close();
        if (!closed) {
          retryTimer = setTimeout(connect, 2000);
        }
      };
    };

    connect();
    return () => {
      closed = true;
      if (retryTimer) clearTimeout(retryTimer);
      es?.close();
    };
  }, [loadWorkspace, refreshPageIfActive]);

  const multiRevCount = pageDetail
    ? pageDetail.items.filter((i) => i.kind === "image" && i.revisions.length > 1).length
    : 0;

  // Initial open shows only latest versions (compareMode = false).
  // When new revision work arrives live on the active page, automatically open side-by-side
  // with Before = previous revision and After = latest!
  useEffect(() => {
    if (!pageDetail) {
      prevPageIdRef.current = null;
      prevRevisionCountsRef.current = new Map();
      setCompareMode(false);
      setBeforeRevisionOverrides({});
      setViewRevisionOverrides({});
      return;
    }

    const currentPageId = pageDetail.page.id;
    const nextCounts = new Map<string, number>();
    for (const it of pageDetail.items) {
      nextCounts.set(it.id, it.revisions.length);
    }

    if (prevPageIdRef.current !== currentPageId) {
      prevPageIdRef.current = currentPageId;
      prevRevisionCountsRef.current = nextCounts;
      setCompareMode(false);
      setBeforeRevisionOverrides({});

      const pending = pendingFocusRef.current;
      pendingFocusRef.current = null;
      const nextViewOverrides: Record<string, string> = {};

      if (pending?.commentId) {
        const target = pageDetail.comments.find((c) => c.id === pending.commentId);
        if (target) {
          if (target.status === "resolved") {
            setCommentFilter("all");
          }
          if (target.itemId) {
            const targetItem = pageDetail.items.find((i) => i.id === target.itemId);
            if (targetItem && targetItem.revisions.length > 1) {
              const targetRevId = target.revisionId || targetItem.revisions[0]?.id;
              const latestRev = targetItem.revisions[targetItem.revisions.length - 1];
              if (targetRevId && targetRevId !== latestRev?.id) {
                nextViewOverrides[targetItem.id] = targetRevId;
              }
            }
          }
          setTimeout(() => canvasRef.current?.focusComment(target), 60);
        }
      } else if (pending?.itemId) {
        const target = pageDetail.items.find((i) => i.id === pending.itemId);
        if (target) {
          setTimeout(() => canvasRef.current?.focusItem(target), 60);
        }
      }

      setViewRevisionOverrides(nextViewOverrides);
      return;
    }

    const updatedItemIds: string[] = [];
    for (const it of pageDetail.items) {
      if (it.kind !== "image" || it.revisions.length < 2) continue;
      const prev = prevRevisionCountsRef.current.get(it.id);
      if (prev === undefined || it.revisions.length > prev) {
        updatedItemIds.push(it.id);
      }
    }
    prevRevisionCountsRef.current = nextCounts;

    if (updatedItemIds.length > 0) {
      setCompareMode(true);
      setBeforeRevisionOverrides((prev) => {
        const next = { ...prev };
        for (const id of updatedItemIds) delete next[id];
        return next;
      });
      setViewRevisionOverrides((prev) => {
        const next = { ...prev };
        for (const id of updatedItemIds) delete next[id];
        return next;
      });
      setPendingLiveFocusIds(updatedItemIds);
    }
  }, [pageDetail]);

  // After live SSE revision updates turn compareMode ON, zoom/frame both Before & After cleanly
  useEffect(() => {
    if (!pendingLiveFocusIds || pendingLiveFocusIds.length === 0 || !compareMode) return;
    canvasRef.current?.focusItems(pendingLiveFocusIds);
    setPendingLiveFocusIds(null);
  }, [pendingLiveFocusIds, compareMode]);

  // Keyboard shortcuts
  const anyModalOpen = Boolean(projectModal || pageModal || noteModal || confirmModal || lightbox);
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setAddMenuOpen(false);
        if (!confirmBusy) setConfirmModal(null);
        setLightbox(null);
        setActiveCommentId(null);
        dismissActiveDraft();
        if (!modalBusy) {
          setProjectModal(false);
          setPageModal(null);
          setNoteModal(false);
        }
        return;
      }

      if (anyModalOpen) return;
      const target = e.target as HTMLElement | null;
      if (target?.closest("input, textarea, select, [contenteditable='true']")) return;

      if ((e.metaKey || e.ctrlKey) && (e.key === "=" || e.key === "+")) {
        e.preventDefault();
        canvasRef.current?.zoomIn();
      } else if ((e.metaKey || e.ctrlKey) && e.key === "-") {
        e.preventDefault();
        canvasRef.current?.zoomOut();
      } else if (e.shiftKey && !e.metaKey && !e.ctrlKey && !e.altKey && (e.code === "Digit1" || e.key === "!")) {
        e.preventDefault();
        canvasRef.current?.fitAll();
      } else if (e.shiftKey && !e.metaKey && !e.ctrlKey && !e.altKey && (e.code === "Digit0" || e.key === ")")) {
        e.preventDefault();
        canvasRef.current?.resetZoom();
      } else if (e.shiftKey && !e.metaKey && !e.ctrlKey && !e.altKey && (e.code === "KeyP" || e.key === "P" || e.key === "p")) {
        e.preventDefault();
        setHidePins((v) => !v);
      } else if (e.shiftKey && !e.metaKey && !e.ctrlKey && !e.altKey && (e.code === "KeyC" || e.key === "C" || e.key === "c")) {
        if (multiRevCount > 0) {
          e.preventDefault();
          setCompareMode((v) => !v);
        }
      } else if (!e.metaKey && !e.ctrlKey && !e.altKey) {
        if (e.key === "c" || e.key === "C") setTool("comment");
        else if (e.key === "v" || e.key === "V") setTool("select");
        else if (e.key === "h" || e.key === "H") setTool("hand");
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [dismissActiveDraft, multiRevCount, anyModalOpen, modalBusy, confirmBusy]);

  const activeDraft = activeDraftId ? draftPins.find((d) => d.id === activeDraftId) || null : null;

  const activeComment =
    pageDetail && activeCommentId
      ? pageDetail.comments.find((c) => c.id === activeCommentId) || null
      : null;

  const handleUploadFiles = async (
    files: File[],
    opts?: { worldPos?: { x: number; y: number }; replaceItem?: CanvasItem | null }
  ) => {
    const targetPageId = activePageId;
    if (isNavigating || !targetPageId || selectedPageIdRef.current !== targetPageId || files.length === 0) return;

    const supported = files.filter(isSupportedImageFile);
    const skippedCount = files.length - supported.length;
    if (supported.length === 0) {
      toast("Unsupported file type. Drop PNG, JPEG, GIF, WebP, AVIF, or SVG images.");
      return;
    }

    const targets = opts?.replaceItem ? [supported[0]] : supported;
    let cursorX = opts?.worldPos?.x;
    const baseY = opts?.worldPos?.y;
    let uploadedCount = 0;
    let failedCount = 0;
    let firstError: string | null = null;

    for (let i = 0; i < targets.length; i++) {
      const file = targets[i];
      try {
        const dataBase64 = await readFileAsDataUrl(file);
        let x: number | undefined;
        let y: number | undefined;

        if (cursorX !== undefined && baseY !== undefined && !opts?.replaceItem) {
          const nat = await getNaturalImageSize(dataBase64);
          const display = nat
            ? computeDisplaySize(nat.width, nat.height)
            : { width: 420, height: 320 };
          if (i === 0) {
            // Center the dropped image right under the user's cursor!
            x = Math.round(cursorX - display.width / 2);
            y = Math.round(baseY - display.height / 2);
            cursorX = x + display.width + 44;
          } else {
            x = Math.round(cursorX);
            y = Math.round(baseY - display.height / 2);
            cursorX = x + display.width + 44;
          }
        }

        await api.uploadImage(targetPageId, {
          dataBase64,
          filename: file.name,
          mimeType: file.type || undefined,
          replaceItemId: opts?.replaceItem?.id,
          revisionLabel: opts?.replaceItem ? "Manual upload" : undefined,
          x,
          y,
        });
        uploadedCount++;
      } catch (err) {
        failedCount++;
        if (!firstError) {
          firstError = err instanceof Error ? err.message : "Upload failed";
        }
      }
    }

    const totalRejected = skippedCount + failedCount;
    if (uploadedCount > 0) {
      // Refresh workspace always, but only refresh targetPageId if the user is still viewing it!
      await Promise.all([refreshPageIfActive(targetPageId), loadWorkspace()]);
      if (opts?.replaceItem) {
        toast(`Uploaded new revision for "${opts.replaceItem.title}"`);
      } else if (totalRejected > 0) {
        toast(
          `Uploaded ${uploadedCount} image(s); ${totalRejected} rejected${
            firstError ? ` (${firstError})` : ""
          }`
        );
      } else {
        toast(`Uploaded ${uploadedCount} image${uploadedCount === 1 ? "" : "s"}`);
      }
    } else if (firstError) {
      toast(firstError);
    }
  };

  const openCommentCount = pageDetail?.comments.filter((c) => c.status === "open").length ?? 0;

  return (
    <div className="app-shell">
      {/* Hidden file picker for manual upload & revision upload */}
      <input
        ref={fileInputRef}
        type="file"
        accept={SUPPORTED_IMAGE_ACCEPT}
        multiple
        style={{ display: "none" }}
        onChange={(e) => {
          const files = Array.from(e.target.files || []);
          const target = revisionTargetRef.current;
          const worldPos = uploadWorldPosRef.current;
          revisionTargetRef.current = null;
          uploadWorldPosRef.current = null;
          e.target.value = "";
          if (files.length > 0) {
            void handleUploadFiles(target ? [files[0]] : files, {
              replaceItem: target,
              worldPos: target ? undefined : worldPos || undefined,
            });
          }
        }}
      />

      {/* Top Bar */}
      <header className="topbar">
        <div className="topbar-left">
          <button
            className={`icon-btn ${leftOpen ? "active" : ""}`}
            title="Toggle sidebar"
            aria-label="Toggle sidebar"
            onClick={() => setLeftOpen((v) => !v)}
          >
            <PanelLeft size={16} />
          </button>

          {pageDetail ? (
            <nav className="breadcrumbs" aria-label="Breadcrumb">
              <span className="crumb-btn" style={{ cursor: "default", color: "var(--ink-secondary)" }}>
                {pageDetail.project.name}
              </span>
              <ChevronRight size={13} className="crumb-sep" />
              <span className="crumb-btn current" title={pageDetail.page.title}>
                {pageDetail.page.title}
              </span>
            </nav>
          ) : (
            <span style={{ fontSize: 13, color: "var(--muted)", fontWeight: 500 }}>
              Select or create a project page
            </span>
          )}
        </div>

        {/* Center Figma-style Tool Switcher */}
        <div className="topbar-center">
          <div className="tool-group">
            <button
              className={`tool-btn ${tool === "comment" ? "active comment-active" : ""}`}
              title="Comment pin mode (C)"
              aria-label="Comment pin mode"
              onClick={() => setTool("comment")}
            >
              <MessageSquarePlus size={14} />
              <span className="btn-label">Comment</span>
              <span className="kbd">C</span>
            </button>
            <button
              className={`tool-btn ${tool === "select" ? "active" : ""}`}
              title="Select & arrange items (V)"
              aria-label="Move tool"
              onClick={() => setTool("select")}
            >
              <MousePointer2 size={14} />
              <span className="btn-label">Move</span>
              <span className="kbd">V</span>
            </button>
            <button
              className={`tool-btn ${tool === "hand" ? "active" : ""}`}
              title="Pan canvas (H or hold Space)"
              aria-label="Pan tool"
              onClick={() => setTool("hand")}
            >
              <Hand size={14} />
              <span className="btn-label">Pan</span>
              <span className="kbd">H</span>
            </button>
          </div>
        </div>

        {/* Right Actions */}
        <div className="topbar-right">
          {pageDetail && (
            <>
              <button
                className={`btn topbar-compare-btn ${compareMode ? "active" : ""}`}
                title={
                  multiRevCount > 0
                    ? `${compareMode ? "Hide" : "Show"} side-by-side revisions (Shift+C)`
                    : "No cards with multiple revisions yet"
                }
                aria-label="Side by side"
                disabled={isNavigating || multiRevCount === 0}
                onClick={() => setCompareMode((v) => !v)}
              >
                <Columns2 size={14} />
                <span className="btn-label">Side by side</span>
              </button>
              <div className="topbar-menu-wrap" ref={addMenuRef}>
                <button
                  className={`icon-btn ${addMenuOpen ? "active" : ""}`}
                  title="Add image or sticky note"
                  aria-label="Add image or sticky note"
                  aria-expanded={addMenuOpen}
                  aria-haspopup="menu"
                  disabled={isNavigating}
                  onClick={() => setAddMenuOpen((v) => !v)}
                >
                  <Plus size={15} />
                </button>
                {addMenuOpen && (
                  <div className="topbar-dropdown" role="menu">
                    <button
                      type="button"
                      role="menuitem"
                      className="topbar-dropdown-item"
                      onClick={() => {
                        setAddMenuOpen(false);
                        revisionTargetRef.current = null;
                        uploadWorldPosRef.current = null;
                        fileInputRef.current?.click();
                      }}
                    >
                      <Upload size={14} />
                      <span>Upload screenshots</span>
                    </button>
                    <button
                      type="button"
                      role="menuitem"
                      className="topbar-dropdown-item"
                      onClick={() => {
                        setAddMenuOpen(false);
                        noteWorldPosRef.current = null;
                        setFormName("Review Notes");
                        setFormExtra("");
                        setNoteModal(true);
                      }}
                    >
                      <StickyNote size={14} />
                      <span>Add sticky note</span>
                    </button>
                  </div>
                )}
              </div>
              <a
                className={`icon-btn ${isNavigating || (pageDetail.items.length === 0 && pageDetail.comments.length === 0) ? "disabled-link" : ""}`}
                href={`/api/pages/${encodeURIComponent(pageDetail.page.id)}/snapshot`}
                download
                title="Export self-contained HTML snapshot"
                aria-label="Export snapshot"
                onClick={(e) => {
                  if (isNavigating || (pageDetail.items.length === 0 && pageDetail.comments.length === 0)) {
                    e.preventDefault();
                    return;
                  }
                  toast("Exporting HTML snapshot…");
                }}
              >
                <FileDown size={15} />
              </a>
              <button
                className={`icon-btn ${hidePins ? "active" : ""}`}
                title={hidePins ? "Show pins (Shift+P)" : "Hide pins (Shift+P)"}
                aria-label={hidePins ? "Show pins" : "Hide pins"}
                onClick={() => setHidePins((v) => !v)}
              >
                {hidePins ? <EyeOff size={15} /> : <Eye size={15} />}
              </button>
            </>
          )}

          <button
            className={`btn ${rightOpen ? "active" : ""}`}
            title="Toggle comments & history panel"
            aria-label="Toggle comments & history panel"
            onClick={() => setRightOpen((v) => !v)}
          >
            <span className={`count-pill ${openCommentCount === 0 ? "zero" : ""}`}>
              {openCommentCount}
            </span>
            <MessageSquare size={14} />
          </button>
        </div>
      </header>

      {/* Main Body */}
      <div
        className="workspace-body"
        style={
          {
            "--sidebar-w": `${leftWidth}px`,
            "--rightbar-w": `${rightWidth}px`,
          } as React.CSSProperties
        }
      >
        {leftOpen && (
          <>
            <Sidebar
              workspace={workspace}
              activePageId={activePageId}
              liveConnected={liveConnected}
              themePref={themePref}
              resolvedTheme={resolvedTheme}
              onCycleTheme={cycleTheme}
              onSelectPage={(proj, pg) => void navigateToPage(proj, pg)}
            onCreateProject={() => {
              setFormName("");
              setFormExtra("");
              setProjectModal(true);
            }}
            onCreatePage={(project) => {
              setFormName("");
              setFormExtra("");
              setPageModal({ project });
            }}
            onDeleteProject={(proj) => {
              setConfirmModal({
                title: `Delete project "${proj.name}"?`,
                message: "This removes the project and all of its pages and comments from active boards.",
                confirmLabel: "Delete project",
                onConfirm: async () => {
                  if (pageDetail?.project.id === proj.id) {
                    navSeqRef.current++;
                    selectedPageIdRef.current = null;
                    activePageIdRef.current = null;
                  }
                  await api.deleteProject(proj.id);
                  const ws = await loadWorkspace();
                  if (pageDetail?.project.id === proj.id) {
                    const nextProj = ws.projects.find((p) => p.pages.length > 0);
                    if (nextProj) {
                      await navigateToPage(nextProj, nextProj.pages[0]);
                    } else {
                      setPageDetail(null);
                      setActiveCommentId(null);
                      clearAllDrafts();
                      window.history.replaceState(null, "", "/");
                    }
                  }
                  toast(`Deleted project "${proj.name}"`);
                },
              });
            }}
            onDeletePage={(pg) => {
              setConfirmModal({
                title: `Delete page "${pg.title}"?`,
                message: "This removes the page, its visuals, and its comments from active boards.",
                confirmLabel: "Delete page",
                onConfirm: async () => {
                  if (activePageId === pg.id) {
                    navSeqRef.current++;
                    selectedPageIdRef.current = null;
                    activePageIdRef.current = null;
                  }
                  await api.deletePage(pg.id);
                  const ws = await loadWorkspace();
                  if (activePageId === pg.id) {
                    const sameProject = ws.projects.find(
                      (p) => p.id === pg.projectId && p.pages.length > 0
                    );
                    const fallbackProject =
                      sameProject || ws.projects.find((p) => p.pages.length > 0);
                    if (fallbackProject && fallbackProject.pages[0]) {
                      await navigateToPage(fallbackProject, fallbackProject.pages[0]);
                    } else {
                      setPageDetail(null);
                      setActiveCommentId(null);
                      clearAllDrafts();
                      window.history.replaceState(null, "", "/");
                    }
                  }
                  toast(`Deleted page "${pg.title}"`);
                },
              });
            }}
            />
            <div
              className={`sidebar-resizer left ${resizingSide === "left" ? "dragging" : ""}`}
              title="Drag to resize sidebar (double-click to reset)"
              onPointerDown={(e) => startSidebarResize("left", e)}
              onDoubleClick={() => {
                setLeftWidth(268);
                try {
                  localStorage.setItem("pinboard.leftSidebarW", "268");
                } catch {}
              }}
            />
          </>
        )}

        {/* Canvas Area */}
        <main
          style={{
            flex: 1,
            minWidth: 0,
            position: "relative",
            display: "flex",
            pointerEvents: isNavigating ? "none" : undefined,
            opacity: isNavigating ? 0.65 : 1,
            transition: "opacity 0.12s",
          }}
        >
          {pageDetail ? (
            <>
              <InfiniteCanvas
                ref={canvasRef}
                pageId={pageDetail.page.id}
                sections={pageDetail.sections}
                items={pageDetail.items}
                comments={pageDetail.comments}
                tool={tool}
                hidePins={hidePins}
                showResolvedPins={showResolvedPins}
                compareMode={compareMode}
                beforeRevisionOverrides={beforeRevisionOverrides}
                viewRevisionOverrides={viewRevisionOverrides}
                activeCommentId={activeCommentId}
                draftPins={draftPins}
                activeDraftId={activeDraftId}
                onSelectComment={(c, anchor) => {
                  setActiveCommentId(c ? c.id : null);
                  if (anchor) setPopoverAnchor(anchor);
                }}
                onStartDraft={startNewDraft}
                onSelectDraft={selectDraft}
                onDismissDraft={dismissActiveDraft}
                onSelectBeforeRevision={(itemId, revisionId) => {
                  setBeforeRevisionOverrides((prev) => ({ ...prev, [itemId]: revisionId }));
                }}
                onSelectViewRevision={(itemId, revisionId) => {
                  setViewRevisionOverrides((prev) => ({ ...prev, [itemId]: revisionId }));
                }}
                onMoveComment={async (commentId, x, y) => {
                  const targetPageId = pageDetail.page.id;
                  refreshSeqRef.current++;
                  setPageDetail((prev) =>
                    prev && prev.page.id === targetPageId
                      ? {
                          ...prev,
                          comments: prev.comments.map((c) =>
                            c.id === commentId ? { ...c, x, y } : c
                          ),
                        }
                      : prev
                  );
                  try {
                    await api.updateComment(commentId, { x, y });
                  } catch (err) {
                    toast(err instanceof Error ? err.message : "Failed to move pin");
                    await refreshCommentsIfPending(targetPageId).catch(() => {});
                  }
                }}
                onMoveItem={async (itemId, x, y) => {
                  const targetPageId = pageDetail.page.id;
                  refreshSeqRef.current++;
                  setPageDetail((prev) =>
                    prev && prev.page.id === targetPageId
                      ? {
                          ...prev,
                          items: prev.items.map((it) =>
                            it.id === itemId ? { ...it, x, y } : it
                          ),
                        }
                      : prev
                  );
                  try {
                    await api.updateItem(itemId, { x, y });
                  } catch (err) {
                    toast(err instanceof Error ? err.message : "Failed to move item");
                    await refreshPageIfActive(targetPageId).catch(() => {});
                  }
                }}
                onMoveSection={async (sectionId, x, y, dx, dy) => {
                  const targetPageId = pageDetail.page.id;
                  refreshSeqRef.current++;
                  setPageDetail((prev) =>
                    prev && prev.page.id === targetPageId
                      ? {
                          ...prev,
                          sections: prev.sections.map((s) =>
                            s.id === sectionId ? { ...s, x, y } : s
                          ),
                          items: prev.items.map((it) =>
                            it.sectionId === sectionId
                              ? { ...it, x: Math.round(it.x + dx), y: Math.round(it.y + dy) }
                              : it
                          ),
                        }
                      : prev
                  );
                  try {
                    await api.updateSection(sectionId, { x, y, moveChildrenBy: { dx, dy } });
                  } catch (err) {
                    toast(err instanceof Error ? err.message : "Failed to move section");
                    await refreshPageIfActive(targetPageId).catch(() => {});
                  }
                }}
                onDeleteItem={(itemId) => {
                  const targetPageId = pageDetail.page.id;
                  const target = pageDetail.items.find((i) => i.id === itemId);
                  const isNote = target?.kind === "note";
                  setConfirmModal({
                    title: isNote
                      ? `Delete note "${target?.title || "Note"}"?`
                      : `Delete "${target?.title || "item"}"?`,
                    message: isNote
                      ? "This removes the sticky note from the board."
                      : "This removes the visual and any comments pinned to it from the board.",
                    confirmLabel: isNote ? "Delete note" : "Delete item",
                    onConfirm: async () => {
                      await api.deleteItem(itemId);
                      await refreshPageIfActive(targetPageId);
                      toast(isNote ? "Deleted note" : "Deleted item");
                    },
                  });
                }}
                onUploadRevision={(item) => {
                  revisionTargetRef.current = item;
                  uploadWorldPosRef.current = null;
                  fileInputRef.current?.click();
                }}
                onUploadAt={(worldPos) => {
                  revisionTargetRef.current = null;
                  uploadWorldPosRef.current = worldPos;
                  fileInputRef.current?.click();
                }}
                onAddNoteAt={(worldPos) => {
                  noteWorldPosRef.current = worldPos;
                  setFormName("Review Notes");
                  setFormExtra("");
                  setNoteModal(true);
                }}
                onAutoLayout={async () => {
                  const targetPageId = pageDetail.page.id;
                  if (isNavigating || selectedPageIdRef.current !== targetPageId) return;
                  try {
                    await api.autoLayoutPage(targetPageId);
                    await refreshPageIfActive(targetPageId);
                    window.requestAnimationFrame(() => canvasRef.current?.fitAll());
                  } catch (err) {
                    toast(err instanceof Error ? err.message : "Failed to tidy layout");
                  }
                }}
                onDropFiles={(files, worldPos) => void handleUploadFiles(files, { worldPos })}
                onOpenLightbox={(src, caption) => setLightbox({ src, caption })}
                onAnchorChange={handleAnchorChange}
              />

              {pageDetail.items.length === 0 && pageDetail.sections.length === 0 && (() => {
                const pagePrompt = `Capture screenshots of the UI I'm working on and upload them to Pinboard (--project ${pageDetail.project.slug} --page ${pageDetail.page.path}).`;
                return (
                  <div className="canvas-empty">
                    <div className="empty-card">
                      <h2>{pageDetail.page.title}</h2>
                      <p>
                        Ask your coding agent to publish screenshots to this board — you review,
                        compare, and pin comments here.
                      </p>
                      <div className="empty-prompt-box">{pagePrompt}</div>
                      <div className="empty-actions">
                        <button
                          className="btn primary"
                          onClick={() => {
                            void copyToClipboard(pagePrompt, "Copied prompt for your agent");
                            setCopiedEmptyPrompt(true);
                            window.setTimeout(() => setCopiedEmptyPrompt(false), 1600);
                          }}
                        >
                          {copiedEmptyPrompt ? <Check size={14} /> : <Copy size={14} />}
                          {copiedEmptyPrompt ? "Copied prompt" : "Copy prompt for agent"}
                        </button>
                        <button
                          className="btn"
                          onClick={() => {
                            revisionTargetRef.current = null;
                            uploadWorldPosRef.current = null;
                            fileInputRef.current?.click();
                          }}
                        >
                          <Upload size={14} /> Upload manually
                        </button>
                      </div>
                    </div>
                  </div>
                );
              })()}

              <CommentPopover
                draftPin={activeDraft}
                activeComment={activeComment}
                anchorScreen={popoverAnchor}
                items={pageDetail.items}
                onClose={() => {
                  dismissActiveDraft();
                  setActiveCommentId(null);
                }}
                onDraftChange={updateDraftBody}
                onDraftAttachmentsChange={updateDraftAttachments}
                onDiscardDraft={discardDraft}
                onCreateComment={async (draft, body, attachments) => {
                  const targetPageId = pageDetail.page.id;
                  const { comment } = await api.createComment(targetPageId, {
                    itemId: draft.itemId,
                    revisionId: draft.revisionId,
                    x: draft.x,
                    y: draft.y,
                    body,
                    attachments: attachments.map((a) => ({
                      filename: a.filename,
                      dataBase64: a.dataUrl,
                    })),
                  });
                  if (selectedPageIdRef.current === targetPageId) {
                    setDraftPins((prev) => prev.filter((d) => d.id !== draft.id));
                    setActiveDraftId((cur) => (cur === draft.id ? null : cur));
                    setActiveCommentId(comment.id);
                  }
                  await Promise.all([refreshCommentsIfPending(targetPageId), loadWorkspace()]);
                }}
                onReply={async (commentId, body, attachments) => {
                  const targetPageId = pageDetail.page.id;
                  await api.addReply(
                    commentId,
                    body,
                    attachments.map((a) => ({
                      filename: a.filename,
                      dataBase64: a.dataUrl,
                    }))
                  );
                  await refreshCommentsIfPending(targetPageId);
                }}
                onOpenLightbox={(src, caption) => setLightbox({ src, caption })}
                onError={(msg) => toast(msg)}
                onUpdateComment={async (commentId, patch) => {
                  const targetPageId = pageDetail.page.id;
                  await api.updateComment(commentId, patch);
                  if (patch.status === "resolved" && selectedPageIdRef.current === targetPageId) {
                    setActiveCommentId(null);
                  }
                  await Promise.all([refreshCommentsIfPending(targetPageId), loadWorkspace()]);
                }}
                onDeleteComment={async (commentId) => {
                  const targetPageId = pageDetail.page.id;
                  const target = pageDetail.comments.find((c) => c.id === commentId);
                  setConfirmModal({
                    title: `Delete comment #${target?.number ?? ""}?`.replace(" #?", "?"),
                    message: "This removes the comment thread and its replies from the board.",
                    confirmLabel: "Delete comment",
                    onConfirm: async () => {
                      await api.deleteComment(commentId);
                      if (selectedPageIdRef.current === targetPageId) setActiveCommentId(null);
                      await Promise.all([refreshCommentsIfPending(targetPageId), loadWorkspace()]);
                    },
                  });
                }}
                onDeleteReply={async (replyId) => {
                  const targetPageId = pageDetail.page.id;
                  try {
                    await api.deleteReply(replyId);
                    await refreshCommentsIfPending(targetPageId);
                  } catch (err) {
                    toast(err instanceof Error ? err.message : "Failed to delete reply");
                  }
                }}
              />
            </>
          ) : (
            <div className="canvas-stage">
              <div className="canvas-empty">
                {!initialLoaded ? (
                  <div className="empty-card">
                    <h2>Loading Pinboard…</h2>
                    <p>Connecting to your local workspace.</p>
                  </div>
                ) : loadError ? (
                  <div className="empty-card">
                    <h2>Unable to connect</h2>
                    <p>{loadError}</p>
                    <button className="btn primary" onClick={() => void resolveInitial()}>
                      Retry
                    </button>
                  </div>
                ) : (() => {
                  const welcomePrompt =
                    "Capture screenshots of a few UI screens I recently worked on, upload them to Pinboard, and open the board locally so I can pin comments.";
                  return (
                    <div className="empty-card">
                      <h2>Your coding agent runs the board</h2>
                      <p>
                        Paste this into Antigravity, Codex, Claude Code, or any CLI-capable agent
                        inside your UI project — it will create the board and upload screenshots
                        automatically.
                      </p>
                      <div className="empty-prompt-box">{welcomePrompt}</div>
                      <div className="empty-actions">
                        <button
                          className="btn primary"
                          onClick={() => {
                            void copyToClipboard(welcomePrompt, "Copied prompt for your agent");
                            setCopiedEmptyPrompt(true);
                            window.setTimeout(() => setCopiedEmptyPrompt(false), 1600);
                          }}
                        >
                          {copiedEmptyPrompt ? <Check size={14} /> : <Copy size={14} />}
                          {copiedEmptyPrompt ? "Copied prompt" : "Copy prompt for agent"}
                        </button>
                        <button
                          className="btn"
                          onClick={() => {
                            setFormName("");
                            setFormExtra("");
                            setProjectModal(true);
                          }}
                        >
                          Create blank board
                        </button>
                      </div>
                    </div>
                  );
                })()}
              </div>
            </div>
          )}

          {pendingAiUpdate && (
            <div className="ai-update-banner" role="status" aria-live="polite">
              <span className="ai-update-dot" aria-hidden="true" />
              <span className="ai-update-text">{formatPendingAiUpdate(pendingAiUpdate)}</span>
              <button
                type="button"
                className="btn primary ai-update-action"
                disabled={refreshingUpdate}
                onClick={() => void handleApplyPendingAiUpdate()}
              >
                {pendingAiUpdate.isCurrentPage ? (
                  <>
                    <RefreshCw size={13} /> Refresh
                  </>
                ) : (
                  <>
                    Open <ArrowRight size={13} />
                  </>
                )}
              </button>
              <button
                type="button"
                className="ai-update-dismiss"
                title="Dismiss"
                aria-label="Dismiss update notification"
                onClick={clearPendingAiUpdate}
              >
                <X size={14} />
              </button>
            </div>
          )}
        </main>

        {/* Right Comments & History Panel */}
        {rightOpen && pageDetail && (
          <>
            <div
              className={`sidebar-resizer right ${resizingSide === "right" ? "dragging" : ""}`}
              title="Drag to resize comments panel (double-click to reset)"
              onPointerDown={(e) => startSidebarResize("right", e)}
              onDoubleClick={() => {
                setRightWidth(344);
                try {
                  localStorage.setItem("pinboard.rightSidebarW", "344");
                } catch {}
              }}
            />
            <RightPanel
              comments={pageDetail.comments}
            items={pageDetail.items}
            history={history}
            activeCommentId={activeCommentId}
            filter={commentFilter}
            onFilterChange={setCommentFilter}
            onSelectComment={(c) => {
              dismissActiveDraft();
              if (c.itemId) {
                const targetItem = pageDetail.items.find((i) => i.id === c.itemId);
                if (targetItem && targetItem.revisions.length > 1) {
                  const targetRevId = c.revisionId || targetItem.revisions[0]?.id;
                  const latestRev = targetItem.revisions[targetItem.revisions.length - 1];
                  const shownAfterId = viewRevisionOverrides[targetItem.id] || latestRev?.id;
                  if (targetRevId) {
                    if (compareMode) {
                      if (targetRevId !== shownAfterId) {
                        setBeforeRevisionOverrides((prev) => ({ ...prev, [targetItem.id]: targetRevId }));
                      }
                    } else if (targetRevId !== shownAfterId) {
                      setViewRevisionOverrides((prev) => ({ ...prev, [targetItem.id]: targetRevId }));
                    }
                  }
                }
              }
              setTimeout(() => canvasRef.current?.focusComment(c), 40);
            }}
            onToggleResolve={async (c) => {
              const targetPageId = pageDetail.page.id;
              if (isNavigating || selectedPageIdRef.current !== targetPageId) return;
              try {
                await api.updateComment(c.id, {
                  status: c.status === "resolved" ? "open" : "resolved",
                });
                await Promise.all([refreshCommentsIfPending(targetPageId), loadWorkspace()]);
              } catch (err) {
                toast(err instanceof Error ? err.message : "Failed to update comment");
              }
            }}
            onCopyFixPrompt={(singleComment) => {
              const pageUrl = `${window.location.origin}${buildPagePath(
                pageDetail.project.slug,
                pageDetail.page.path
              )}`;
              if (singleComment) {
                const commentUrl = `${pageUrl}?comment=${encodeURIComponent(singleComment.id)}`;
                const prompt = `Check Pinboard comment #${singleComment.number} on ${commentUrl}, fix it, and upload the updated screenshot as a new revision (using the same --slot) when ready.`;
                void copyToClipboard(prompt, `Copied fix prompt for #${singleComment.number}`);
              } else {
                const count = pageDetail.comments.filter((c) => c.status === "open").length;
                const plural = count === 1 ? "comment" : "comments";
                const pronoun = count === 1 ? "it" : "them";
                const shotPlural = count === 1 ? "screenshot" : "screenshots";
                const prompt = `Check my ${count} open Pinboard ${plural} on ${pageUrl}, fix ${pronoun}, and upload the updated ${shotPlural} as a new revision (using the same --slot) when ready.`;
                void copyToClipboard(prompt, "Copied fix prompt for your agent");
              }
            }}
            />
          </>
        )}
      </div>

      {/* Create Project Modal */}
      {projectModal && (
        <div
          className="modal-backdrop"
          onClick={() => {
            if (!modalBusy) setProjectModal(false);
          }}
        >
          <form
            className="modal-card"
            role="dialog"
            aria-modal="true"
            aria-label="New Project"
            onClick={(e) => e.stopPropagation()}
            onSubmit={async (e) => {
              e.preventDefault();
              if (!formName.trim() || modalBusy) return;
              setModalBusy(true);
              try {
                const { project } = await api.createProject({
                  name: formName.trim(),
                });
                const { page } = await api.createPage(project.id, { title: "Overview" });
                setProjectModal(false);
                await loadWorkspace();
                await navigateToPage(project, page);
              } catch (err) {
                toast(err instanceof Error ? err.message : "Failed to create project");
              } finally {
                setModalBusy(false);
              }
            }}
          >
            <div className="modal-head">New Project</div>
            <div className="modal-body">
              <div className="field">
                <label htmlFor="pb-proj-name">Project Name</label>
                <input
                  id="pb-proj-name"
                  autoFocus
                  placeholder="e.g. my-web-app"
                  value={formName}
                  onChange={(e) => setFormName(e.target.value)}
                />
              </div>
              <p className="modal-hint">
                Tip: your coding agent creates and links projects automatically via git when it runs{" "}
                <code>pinboard upload</code>.
              </p>
            </div>
            <div className="modal-foot">
              <button
                type="button"
                className="btn"
                disabled={modalBusy}
                onClick={() => setProjectModal(false)}
              >
                Cancel
              </button>
              <button type="submit" className="btn primary" disabled={modalBusy || !formName.trim()}>
                Create Project
              </button>
            </div>
          </form>
        </div>
      )}

      {/* Create Page Modal */}
      {pageModal && (
        <div
          className="modal-backdrop"
          onClick={() => {
            if (!modalBusy) setPageModal(null);
          }}
        >
          <form
            className="modal-card"
            role="dialog"
            aria-modal="true"
            aria-label={`New Page in ${pageModal.project.name}`}
            onClick={(e) => e.stopPropagation()}
            onSubmit={async (e) => {
              e.preventDefault();
              if (!formName.trim() || modalBusy) return;
              setModalBusy(true);
              try {
                const { page } = await api.createPage(pageModal.project.id, {
                  title: formName.trim(),
                  description: formExtra.trim() || undefined,
                });
                const proj = pageModal.project;
                setPageModal(null);
                await loadWorkspace();
                await navigateToPage(proj, page);
              } catch (err) {
                toast(err instanceof Error ? err.message : "Failed to create page");
              } finally {
                setModalBusy(false);
              }
            }}
          >
            <div className="modal-head">New Page in {pageModal.project.name}</div>
            <div className="modal-body">
              <div className="field">
                <label htmlFor="pb-page-title">Title</label>
                <input
                  id="pb-page-title"
                  autoFocus
                  placeholder="e.g. PR #206 Redesign or Admin Panel"
                  value={formName}
                  onChange={(e) => setFormName(e.target.value)}
                />
              </div>
              <div className="field">
                <label htmlFor="pb-page-desc">Description (optional)</label>
                <input
                  id="pb-page-desc"
                  placeholder="Short context for this review board"
                  value={formExtra}
                  onChange={(e) => setFormExtra(e.target.value)}
                />
              </div>
            </div>
            <div className="modal-foot">
              <button
                type="button"
                className="btn"
                disabled={modalBusy}
                onClick={() => setPageModal(null)}
              >
                Cancel
              </button>
              <button type="submit" className="btn primary" disabled={modalBusy || !formName.trim()}>
                Create Page
              </button>
            </div>
          </form>
        </div>
      )}

      {/* Add Note Modal */}
      {noteModal && pageDetail && (
        <div
          className="modal-backdrop"
          onClick={() => {
            if (!modalBusy) setNoteModal(false);
          }}
        >
          <form
            className="modal-card"
            role="dialog"
            aria-modal="true"
            aria-label="Add Sticky Note"
            onClick={(e) => e.stopPropagation()}
            onSubmit={async (e) => {
              e.preventDefault();
              const targetPageId = pageDetail.page.id;
              if (modalBusy || isNavigating || selectedPageIdRef.current !== targetPageId) return;
              if (!formName.trim() && !formExtra.trim()) return;
              setModalBusy(true);
              try {
                const pos = noteWorldPosRef.current;
                noteWorldPosRef.current = null;
                await api.createNote(targetPageId, {
                  title: formName.trim() || "Note",
                  body: formExtra.trim(),
                  x: pos ? Math.round(pos.x - 190) : undefined,
                  y: pos ? Math.round(pos.y - 110) : undefined,
                });
                setNoteModal(false);
                await refreshPageIfActive(targetPageId);
              } catch (err) {
                toast(err instanceof Error ? err.message : "Failed to add note");
              } finally {
                setModalBusy(false);
              }
            }}
          >
            <div className="modal-head">Add Sticky Note</div>
            <div className="modal-body">
              <div className="field">
                <label htmlFor="pb-note-title">Title</label>
                <input
                  id="pb-note-title"
                  autoFocus
                  value={formName}
                  onChange={(e) => setFormName(e.target.value)}
                />
              </div>
              <div className="field">
                <label htmlFor="pb-note-body">Content</label>
                <textarea
                  id="pb-note-body"
                  rows={5}
                  placeholder="Context, questions, or review instructions..."
                  value={formExtra}
                  onChange={(e) => setFormExtra(e.target.value)}
                />
              </div>
            </div>
            <div className="modal-foot">
              <button
                type="button"
                className="btn"
                disabled={modalBusy}
                onClick={() => setNoteModal(false)}
              >
                Cancel
              </button>
              <button
                type="submit"
                className="btn primary"
                disabled={modalBusy || isNavigating || (!formName.trim() && !formExtra.trim())}
              >
                Add Note
              </button>
            </div>
          </form>
        </div>
      )}

      {/* Confirm Modal */}
      {confirmModal && (
        <div
          className="modal-backdrop"
          onClick={() => {
            if (!confirmBusy) setConfirmModal(null);
          }}
        >
          <div
            className="modal-card confirm-modal"
            role="alertdialog"
            aria-modal="true"
            aria-label={confirmModal.title}
            onClick={(e) => e.stopPropagation()}
          >
            <div className="modal-head">{confirmModal.title}</div>
            <div className="modal-body">
              <p className="confirm-message">{confirmModal.message}</p>
            </div>
            <div className="modal-foot">
              <button
                className="btn"
                autoFocus
                disabled={confirmBusy}
                onClick={() => setConfirmModal(null)}
              >
                Cancel
              </button>
              <button
                className="btn danger"
                disabled={confirmBusy}
                onClick={async () => {
                  setConfirmBusy(true);
                  try {
                    await confirmModal.onConfirm();
                    setConfirmModal(null);
                  } catch (err) {
                    toast(err instanceof Error ? err.message : "Action failed");
                  } finally {
                    setConfirmBusy(false);
                  }
                }}
              >
                {confirmModal.confirmLabel || "Delete"}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Lightbox */}
      {lightbox && (
        <div
          className="lightbox"
          role="dialog"
          aria-modal="true"
          aria-label={lightbox.caption || "Image preview"}
          onClick={() => setLightbox(null)}
        >
          <img src={lightbox.src} alt={lightbox.caption} />
          <div className="lightbox-caption">{lightbox.caption} (click anywhere or press Esc to close)</div>
        </div>
      )}

      {/* Toast */}
      {toastMsg && <div className="toast">{toastMsg}</div>}
    </div>
  );
};
