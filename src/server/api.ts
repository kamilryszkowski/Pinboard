import crypto from "node:crypto";
import fs from "node:fs";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type {
  ActorType,
  CommentOutcomeKind,
  CommentStatus,
  CommentVerificationVerdict,
  EvidenceBox,
} from "../shared/types.js";
import { validatePublicUrl } from "../shared/utils.js";
import { BATCH_CAPABILITY, PINBOARD_VERSION } from "../shared/version.js";
import { executeServerBatch, type ServerBatchRequest } from "./batch.js";
import { getBaseUrl, isLoopbackHost, type PinboardConfig } from "./config.js";
import { computeDisplaySize, DbError, PinboardDB } from "./db.js";
import { EventHub } from "./events.js";
import {
  assertFiniteOptional,
  HttpError,
  isWithinDir,
  parseAndSaveAttachments,
  readJsonBody,
  resolveRequestActor,
  safeDecode,
  sendJson,
  STATIC_MIME,
  streamFile,
  streamMediaFile,
} from "./http.js";
import { resolveCommentCrop, resolveEffectiveImageDimensions } from "./image-crop.js";
import { generateOverviewSheets } from "./image-draw.js";
import { inferMimeAndExt, parseImageMetadata } from "./image-meta.js";
import {
  autoLayoutPage,
  checkSectionOverflow,
  computeNextPlacement,
  findCollisionFreePlacement,
  fitSectionBounds,
  type LayoutMode,
  pushOverlappingSections,
  shiftOverlappingRowsDown,
} from "./layout.js";
import { getPreview } from "./previews.js";
import { buildPageSnapshotHtml } from "./snapshot.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

function resolveWebDistDir(): string {
  // When running from dist/server.js, web dist is dist/web
  const candidate1 = path.resolve(__dirname, "web");
  if (fs.existsSync(path.join(candidate1, "index.html"))) return candidate1;
  // When running from src/server/api.ts directly
  const candidate2 = path.resolve(__dirname, "../../dist/web");
  if (fs.existsSync(path.join(candidate2, "index.html"))) return candidate2;
  return candidate1;
}

interface PinboardServerHandle {
  server: http.Server;
  db: PinboardDB;
  events: EventHub;
  config: PinboardConfig;
  cliToken: string;
  close: () => Promise<void>;
}

export function createPinboardServer(config: PinboardConfig): PinboardServerHandle {
  const db = new PinboardDB(config);
  const events = new EventHub();
  const webDistDir = resolveWebDistDir();
  const cliToken = crypto.randomBytes(24).toString("hex");

  const server = http.createServer(async (req, res) => {
    try {
      await handleRequest(req, res, db, events, config, webDistDir, cliToken);
    } catch (err) {
      if (err instanceof HttpError) {
        sendJson(res, err.status, { error: err.message, ...(err.details || {}) });
      } else if (err instanceof DbError) {
        const extra = err.details && typeof err.details === "object" ? (err.details as Record<string, unknown>) : {};
        sendJson(res, err.status, { error: err.message, ...extra });
      } else {
        const message = err instanceof Error ? err.message : "Internal server error";
        sendJson(res, 500, { error: message });
      }
    }
  });

  // Keep idle HTTP/1.1 sockets open longer than Node's 5s default to avoid
  // undici keep-alive reuse races (UND_ERR_SOCKET) on Node 24.
  server.keepAliveTimeout = 65_000;
  server.headersTimeout = 66_000;

  return {
    server,
    db,
    events,
    config,
    cliToken,
    close: async () => {
      events.closeAll();
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeIdleConnections?.();
      });
      db.close();
    },
  };
}

function isAllowedOrigin(origin: string, config: PinboardConfig): boolean {
  let parsed: URL;
  try {
    parsed = new URL(origin);
  } catch {
    return false;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;

  const isLoopback =
    parsed.hostname === "localhost" ||
    parsed.hostname === "127.0.0.1" ||
    parsed.hostname === "[::1]";

  const originPort = parsed.port || (parsed.protocol === "https:" ? "443" : "80");
  // Same-port loopback origin (Pinboard's own served UI)
  if (isLoopback && originPort === String(config.port)) {
    return true;
  }

  // Optional explicit allowlist for local dev workflows (comma-separated origins)
  const extraRaw = process.env.PINBOARD_CORS_ORIGINS || "";
  if (extraRaw.trim()) {
    const allowedExtras = extraRaw
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    if (allowedExtras.includes(parsed.origin)) {
      if (isLoopback || process.env.PINBOARD_ALLOW_REMOTE === "1") {
        return true;
      }
    }
  }

  return false;
}

function isAllowedHostHeader(hostHeader: string | undefined, config: PinboardConfig): boolean {
  if (!isLoopbackHost(config.host)) return true;
  if (!hostHeader) return true;
  const trimmed = hostHeader.trim().toLowerCase();
  // Match localhost[:port], 127.0.0.1[:port], [::1][:port]
  if (/^(localhost|127\.0\.0\.1)(:\d+)?$/.test(trimmed)) return true;
  if (/^\[::1\](:\d+)?$/.test(trimmed)) return true;
  return false;
}

async function handleRequest(
  req: IncomingMessage,
  res: ServerResponse,
  db: PinboardDB,
  events: EventHub,
  config: PinboardConfig,
  webDistDir: string,
  cliToken: string
): Promise<void> {
  if (!isAllowedHostHeader(req.headers.host, config)) {
    throw new HttpError(403, "Forbidden Host header (loopback access only)");
  }

  const method = (req.method || "GET").toUpperCase();
  const rawReqUrl = req.url || "/";
  // Prevent protocol-relative request URLs (e.g. //evil.example/foo) from overriding the origin in `new URL`
  const safeReqUrl = rawReqUrl.startsWith("/") ? `/${rawReqUrl.replace(/^\/+/, "")}` : "/";
  let url: URL;
  try {
    url = new URL(safeReqUrl, `http://${req.headers.host || "localhost"}`);
  } catch {
    throw new HttpError(400, "Malformed request URL");
  }
  const pathname = url.pathname;

  // Restrict CORS strictly to Pinboard's own loopback origin (+ optional PINBOARD_CORS_ORIGINS).
  // Blocks both external sites and unrelated localhost web apps on other ports.
  const origin = typeof req.headers.origin === "string" ? req.headers.origin : null;
  if (origin) {
    if (isAllowedOrigin(origin, config)) {
      res.setHeader("Access-Control-Allow-Origin", origin);
      res.setHeader("Vary", "Origin");
      res.setHeader("Access-Control-Allow-Methods", "GET, HEAD, POST, PATCH, PUT, DELETE, OPTIONS");
      res.setHeader("Access-Control-Allow-Headers", "Content-Type, Range, X-Pinboard-Actor, X-Pinboard-Actor-Type");
      res.setHeader("Access-Control-Expose-Headers", "Accept-Ranges, Content-Range, Content-Length");
    } else if (pathname.startsWith("/api/") || pathname.startsWith("/media/") || method === "OPTIONS") {
      throw new HttpError(403, "Cross-origin requests from this origin are forbidden");
    }
  }
  if (method === "OPTIONS") {
    res.writeHead(204);
    res.end();
    return;
  }

function getEffectiveServerPublicUrl(db: PinboardDB): string | null {
  const envRaw = process.env.PINBOARD_PUBLIC_URL?.trim();
  if (envRaw) {
    try {
      return validatePublicUrl(envRaw);
    } catch {
      // fall back to DB setting if env is malformed
    }
  }
  return db.getPublicUrl();
}

  // ---------- Health & SSE ----------
  if (method === "GET" && pathname === "/api/health") {
    const publicUrl = getEffectiveServerPublicUrl(db);
    sendJson(res, 200, {
      ok: true,
      name: "pinboard",
      version: PINBOARD_VERSION,
      capabilities: [BATCH_CAPABILITY],
      pid: process.pid,
      port: config.port,
      homeDir: config.homeDir,
      publicUrl,
    });
    return;
  }

  if (pathname === "/api/config") {
    if (method === "GET") {
      const persistedPublicUrl = db.getPublicUrl();
      const effectivePublicUrl = getEffectiveServerPublicUrl(db);
      const localUrl = getBaseUrl(config);
      sendJson(res, 200, {
        publicUrl: effectivePublicUrl,
        persistedPublicUrl,
        envPublicUrl: process.env.PINBOARD_PUBLIC_URL?.trim() || null,
        effectiveBaseUrl: effectivePublicUrl || localUrl,
        localUrl,
      });
      return;
    }
    if (method === "PATCH" || method === "PUT") {
      const body = await readJsonBody<{ publicUrl?: string | null }>(req);
      if (body.publicUrl !== undefined) {
        let saved: string | null;
        try {
          saved = db.setPublicUrl(body.publicUrl);
        } catch (err) {
          throw new HttpError(400, err instanceof Error ? err.message : "Invalid publicUrl");
        }
        const localUrl = getBaseUrl(config);
        const effectivePublicUrl = getEffectiveServerPublicUrl(db);
        sendJson(res, 200, {
          publicUrl: effectivePublicUrl,
          persistedPublicUrl: saved,
          effectiveBaseUrl: effectivePublicUrl || localUrl,
          localUrl,
        });
        return;
      }
      throw new HttpError(400, "Nothing to update in config");
    }
  }

  if (method === "GET" && pathname === "/api/events") {
    const watchPage = url.searchParams.get("watchPage")?.trim() || null;
    const watcherActor = url.searchParams.get("watcher")?.trim() || null;
    if (watchPage) {
      const page = db.getPageById(watchPage);
      if (!page) throw new HttpError(404, `Page not found: ${watchPage}`);
      events.subscribe(res, { watchPageId: page.id, watcherActor });
      return;
    }
    events.subscribe(res);
    return;
  }

  // ---------- Workspace Tree ----------
  if (method === "GET" && pathname === "/api/workspace") {
    const includeArchived = url.searchParams.get("includeArchived") === "1";
    sendJson(res, 200, db.getWorkspaceTree({ includeArchived }));
    return;
  }

  // ---------- Resolve deep link ----------
  if (method === "GET" && pathname === "/api/resolve") {
    const projectParam = url.searchParams.get("project");
    const pageParam = url.searchParams.get("page");
    if (!projectParam) throw new HttpError(400, "Missing ?project= parameter");

    if (!pageParam) {
      const project = db.getProject(projectParam);
      if (!project) throw new HttpError(404, `Project not found: ${projectParam}`);
      const pages = db.listPages(project.id);
      if (pages.length === 0) {
        sendJson(res, 200, { project, page: null });
        return;
      }
      const detail = db.getPageDetail(pages[0].id);
      sendJson(res, 200, detail ? { ...detail, watchers: events.getPageWatchers(detail.page.id) } : detail);
      return;
    }

    const resolved = db.resolvePage(projectParam, pageParam);
    if (!resolved) throw new HttpError(404, `Page not found: ${projectParam}/${pageParam}`);
    const detail = db.getPageDetail(resolved.page.id);
    sendJson(res, 200, detail ? { ...detail, watchers: events.getPageWatchers(detail.page.id) } : detail);
    return;
  }

  // ---------- Transactional Batch Preview / Publish ----------
  if (method === "POST" && pathname === "/api/batch") {
    const body = await readJsonBody<ServerBatchRequest>(req);
    if (!body || typeof body !== "object" || !body.target || !body.manifest) {
      throw new HttpError(400, "Invalid batch request payload");
    }
    const headerToken = typeof req.headers["x-pinboard-token"] === "string" ? req.headers["x-pinboard-token"] : "";
    const allowLocalFilePaths = Boolean(cliToken && headerToken === cliToken && !req.headers.origin);
    const result = executeServerBatch(db, config, body, { allowLocalFilePaths });
    if (!body.dryRun && result.changed) {
      events.broadcast({
        type: "page:changed",
        projectId: result.projectId,
        pageId: result.pageId,
        actorType: body.actorType || "ai",
        reason: "item",
      });
    }
    sendJson(res, 200, result.payload);
    return;
  }

  // ---------- Projects ----------
  if (method === "GET" && pathname === "/api/projects") {
    sendJson(res, 200, { projects: db.listProjects() });
    return;
  }

  if (method === "POST" && pathname === "/api/projects") {
    const body = await readJsonBody<{
      name?: string;
      slug?: string;
      repoPath?: string | null;
      description?: string | null;
      actor?: string;
      actorType?: ActorType;
    }>(req);
    if (!body.name && !body.slug) throw new HttpError(400, "Project name or slug is required");
    const resolvedActor = resolveRequestActor(req, body);
    const project = db.ensureProject({
      name: body.name || body.slug!,
      slug: body.slug,
      repoPath: body.repoPath,
      description: body.description,
      actor: resolvedActor.actor,
      actorType: resolvedActor.actorType,
    });
    events.broadcast({
      type: "workspace:changed",
      projectId: project.id,
      actorType: resolvedActor.actorType,
    });
    sendJson(res, 200, { project });
    return;
  }

  const projectMatch = pathname.match(/^\/api\/projects\/([^/]+)$/);
  if (projectMatch) {
    const idOrSlug = safeDecode(projectMatch[1]);
    if (method === "GET") {
      const project = db.getProject(idOrSlug);
      if (!project) throw new HttpError(404, "Project not found");
      const includeArchived = url.searchParams.get("includeArchived") === "1";
      sendJson(res, 200, { project, pages: db.listPages(project.id, { includeArchived }) });
      return;
    }
    if (method === "PATCH") {
      const body = await readJsonBody<{
        name?: string;
        repoPath?: string | null;
        description?: string | null;
        actor?: string;
        actorType?: ActorType;
      }>(req);
      const resolvedActor = resolveRequestActor(req, body);
      const project = db.updateProject(idOrSlug, {
        ...body,
        actor: resolvedActor.actor,
        actorType: resolvedActor.actorType,
      });
      if (!project) throw new HttpError(404, "Project not found");
      events.broadcast({
        type: "workspace:changed",
        projectId: project.id,
        actorType: resolvedActor.actorType,
      });
      sendJson(res, 200, { project });
      return;
    }
    if (method === "DELETE") {
      const resolvedActor = resolveRequestActor(req);
      const ok = db.deleteProject(idOrSlug, resolvedActor.actor, resolvedActor.actorType);
      if (!ok) throw new HttpError(404, "Project not found");
      events.broadcast({ type: "workspace:changed" });
      sendJson(res, 200, { ok: true });
      return;
    }
  }

  // ---------- Project Comment Search ("Raised before") ----------
  const projectCommentsSearchMatch = pathname.match(/^\/api\/projects\/([^/]+)\/comments\/search$/);
  if (projectCommentsSearchMatch && method === "GET") {
    const idOrSlug = safeDecode(projectCommentsSearchMatch[1]);
    const project = db.getProject(idOrSlug);
    if (!project) throw new HttpError(404, `Project not found: ${idOrSlug}`);
    const q = url.searchParams.get("q") || "";
    const exclude = url.searchParams.get("exclude") || undefined;
    const rawLimit = Number(url.searchParams.get("limit") || 20);
    const limit = Number.isFinite(rawLimit) ? rawLimit : 20;
    const comments = db.searchProjectComments(project.id, q, { excludeCommentId: exclude, limit });
    sendJson(res, 200, { comments });
    return;
  }

  // ---------- Pages under Project ----------
  const projectPagesMatch = pathname.match(/^\/api\/projects\/([^/]+)\/pages$/);
  if (projectPagesMatch) {
    const idOrSlug = safeDecode(projectPagesMatch[1]);
    const project = db.getProject(idOrSlug);
    if (!project) throw new HttpError(404, `Project not found: ${idOrSlug}`);

    if (method === "GET") {
      const includeArchived = url.searchParams.get("includeArchived") === "1";
      const onlyArchived = url.searchParams.get("archived") === "1";
      sendJson(res, 200, {
        project,
        pages: db.listPages(project.id, { includeArchived, onlyArchived }),
      });
      return;
    }

    if (method === "POST") {
      const body = await readJsonBody<{
        title?: string;
        slug?: string;
        parentId?: string | null;
        parentPath?: string | null;
        description?: string | null;
        actor?: string;
        actorType?: ActorType;
      }>(req);
      if (!body.title && !body.slug) throw new HttpError(400, "Page title or slug is required");
      const resolvedActor = resolveRequestActor(req, body);

      let parentId = body.parentId ?? null;
      if (!parentId && body.parentPath) {
        const cleanedParent = body.parentPath.trim().replace(/^\/+|\/+$/g, "");
        const projectPages = db.listPages(project.id);
        const exactParentById = projectPages.find((p) => p.id === cleanedParent);
        if (exactParentById) {
          parentId = exactParentById.id;
        } else {
          const segments = cleanedParent
            .split("/")
            .map((s) => s.trim())
            .filter(Boolean);
          let curParentId: string | null = null;
          for (const seg of segments) {
            const segPage = db.ensurePage({
              projectId: project.id,
              title: seg.replace(/[-_]+/g, " ").replace(/\b\w/g, (c) => c.toUpperCase()),
              slug: seg,
              parentId: curParentId,
              actor: resolvedActor.actor,
              actorType: resolvedActor.actorType,
            });
            curParentId = segPage.id;
          }
          parentId = curParentId;
        }
      }

      if (parentId) {
        const parentPage = db.getPageById(parentId);
        if (!parentPage || parentPage.projectId !== project.id) {
          throw new HttpError(400, "Parent page does not belong to this project");
        }
      }

      const page = db.ensurePage({
        projectId: project.id,
        title: body.title || body.slug!.split("/").pop()!,
        slug: body.slug,
        parentId,
        description: body.description,
        actor: resolvedActor.actor,
        actorType: resolvedActor.actorType,
      });
      events.broadcast({
        type: "workspace:changed",
        projectId: project.id,
        pageId: page.id,
        actorType: resolvedActor.actorType,
        reason: "page",
        pageTitle: page.title,
        projectName: project.name,
      });
      sendJson(res, 200, { page, project });
      return;
    }
  }

  // ---------- Page Detail / Update / Delete / Archive / Restore / Check ----------
  const pageArchiveMatch = pathname.match(/^\/api\/pages\/([^/]+)\/archive$/);
  if (pageArchiveMatch && method === "POST") {
    const pageId = safeDecode(pageArchiveMatch[1]);
    const body = await readJsonBody<{ actor?: string; actorType?: ActorType }>(req);
    const resolvedActor = resolveRequestActor(req, body);
    const page = db.archivePage(pageId, resolvedActor.actor, resolvedActor.actorType);
    if (!page) throw new HttpError(404, "Page not found");
    events.broadcast({ type: "workspace:changed", projectId: page.projectId, pageId: page.id });
    sendJson(res, 200, { ok: true, archived: true, page });
    return;
  }

  const pageRestoreMatch = pathname.match(/^\/api\/pages\/([^/]+)\/restore$/);
  if (pageRestoreMatch && method === "POST") {
    const pageId = safeDecode(pageRestoreMatch[1]);
    const body = await readJsonBody<{ slug?: string; actor?: string; actorType?: ActorType }>(req);
    const resolvedActor = resolveRequestActor(req, body);
    const result = db.restorePage(pageId, {
      slug: body.slug,
      actor: resolvedActor.actor,
      actorType: resolvedActor.actorType,
    });
    if (!result) throw new HttpError(404, "Page not found");
    events.broadcast({ type: "workspace:changed", projectId: result.page.projectId, pageId: result.page.id });
    sendJson(res, 200, { ok: true, ...result });
    return;
  }

  const pageCheckMatch = pathname.match(/^\/api\/pages\/([^/]+)\/check$/);
  if (pageCheckMatch && method === "GET") {
    const pageId = safeDecode(pageCheckMatch[1]);
    const report = db.getRoundCheckReport({ pageId });
    sendJson(res, 200, report);
    return;
  }

  const pageSheetsMatch = pathname.match(/^\/api\/pages\/([^/]+)\/sheets$/);
  if (pageSheetsMatch && method === "POST") {
    const pageId = safeDecode(pageSheetsMatch[1]);
    const page = db.getPageById(pageId);
    if (!page) throw new HttpError(404, "Page not found");
    const body = await readJsonBody<{ status?: CommentStatus | "all"; maxPerSheet?: number }>(req);
    const comments = db.listComments(pageId, {
      status: body.status || "all",
      includeCrops: true,
    });
    const outDir = path.join(config.cropsDir, "sheets");
    const result = generateOverviewSheets({
      entries: comments.map((c) => ({
        commentId: c.id,
        number: c.number,
        title: c.itemTitle || "Canvas",
        beforeCropFilePath: c.beforeCropFilePath ?? c.cropFilePath ?? null,
        afterCropFilePath: c.afterCropFilePath ?? null,
      })),
      outDir,
      prefix: `page-${page.slug}`,
      maxTilesPerSheet: body.maxPerSheet,
    });
    sendJson(res, 200, { page, ...result });
    return;
  }

  const pageMatch = pathname.match(/^\/api\/pages\/([^/]+)$/);
  if (pageMatch) {
    const pageId = safeDecode(pageMatch[1]);
    if (method === "GET") {
      const detail = db.getPageDetail(pageId);
      if (!detail) throw new HttpError(404, "Page not found");
      sendJson(res, 200, { ...detail, watchers: events.getPageWatchers(detail.page.id) });
      return;
    }
    if (method === "PATCH") {
      const body = await readJsonBody<{
        title?: string;
        description?: string | null;
        parentId?: string | null;
        actor?: string;
        actorType?: ActorType;
      }>(req);
      const resolvedActor = resolveRequestActor(req, body);
      let page: ReturnType<PinboardDB["updatePage"]>;
      try {
        page = db.updatePage(pageId, {
          ...body,
          actor: resolvedActor.actor,
          actorType: resolvedActor.actorType,
        });
      } catch (err) {
        if (err instanceof DbError) throw err;
        throw new HttpError(400, err instanceof Error ? err.message : "Invalid page update");
      }
      if (!page) throw new HttpError(404, "Page not found");
      events.broadcast({ type: "workspace:changed", projectId: page.projectId, pageId: page.id });
      sendJson(res, 200, { page });
      return;
    }
    if (method === "DELETE") {
      const existing = db.getPageById(pageId);
      const resolvedActor = resolveRequestActor(req);
      const permanent = url.searchParams.get("permanent") === "1" || url.searchParams.get("permanent") === "true";
      if (permanent) {
        const ok = db.permanentlyDeletePage(pageId, resolvedActor.actor, resolvedActor.actorType);
        if (!ok) throw new HttpError(404, "Page not found");
        events.broadcast({ type: "workspace:changed", projectId: existing?.projectId });
        sendJson(res, 200, { ok: true, permanent: true });
        return;
      }
      const archived = db.archivePage(pageId, resolvedActor.actor, resolvedActor.actorType);
      if (!archived) throw new HttpError(404, "Page not found");
      events.broadcast({ type: "workspace:changed", projectId: existing?.projectId });
      sendJson(res, 200, { ok: true, archived: true, page: archived });
      return;
    }
  }

  const snapshotMatch = pathname.match(/^\/api\/pages\/([^/]+)\/snapshot$/);
  if (snapshotMatch && method === "GET") {
    const pageId = safeDecode(snapshotMatch[1]);
    const detail = db.getPageDetail(pageId);
    if (!detail) throw new HttpError(404, "Page not found");
    const html = buildPageSnapshotHtml(detail, config.assetsDir);
    const safeName = `${detail.project.slug}-${detail.page.slug}-snapshot.html`.replace(/[^a-zA-Z0-9._-]+/g, "-");
    res.writeHead(200, {
      "Content-Type": "text/html; charset=utf-8",
      "Content-Disposition": `attachment; filename="${safeName}"`,
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
      "Content-Security-Policy": "default-src 'none'; img-src data:; media-src data:; style-src 'unsafe-inline';",
    });
    res.end(html);
    return;
  }

  const autoLayoutMatch = pathname.match(/^\/api\/pages\/([^/]+)\/auto-layout$/);
  if (autoLayoutMatch && method === "POST") {
    const pageId = safeDecode(autoLayoutMatch[1]);
    const page = db.getPageById(pageId);
    if (!page) throw new HttpError(404, "Page not found");
    const body = await readJsonBody<{
      columns?: string[][];
      itemOrder?: string[];
      preserveItemSizes?: boolean;
      actor?: string;
      actorType?: ActorType;
    }>(req);
    if (body.columns !== undefined) {
      if (
        !Array.isArray(body.columns) ||
        !body.columns.every(
          (col) => Array.isArray(col) && col.every((name) => typeof name === "string" && name.trim().length > 0)
        )
      ) {
        throw new HttpError(400, "columns must be an array of arrays of non-empty section titles");
      }
    }
    if (
      body.itemOrder !== undefined &&
      (!Array.isArray(body.itemOrder) || !body.itemOrder.every((id) => typeof id === "string"))
    ) {
      throw new HttpError(400, "itemOrder must be an array of item IDs");
    }
    const resolvedActor = resolveRequestActor(req, body);
    autoLayoutPage(db, pageId, resolvedActor.actor, resolvedActor.actorType, {
      columns: body.columns,
      itemOrder: body.itemOrder,
      preserveItemSizes: body.preserveItemSizes === true,
    });
    events.broadcast({
      type: "page:changed",
      projectId: page.projectId,
      pageId: page.id,
      actorType: resolvedActor.actorType,
    });
    const detail = db.getPageDetail(pageId);
    sendJson(res, 200, detail ? { ...detail, watchers: events.getPageWatchers(detail.page.id) } : detail);
    return;
  }

  // ---------- Revision Rounds ----------
  const pageRoundsMatch = pathname.match(/^\/api\/pages\/([^/]+)\/rounds$/);
  if (pageRoundsMatch) {
    const pageId = safeDecode(pageRoundsMatch[1]);
    const page = db.getPageById(pageId);
    if (!page) throw new HttpError(404, "Page not found");

    if (method === "GET") {
      const includeComments = url.searchParams.get("includeComments") === "1";
      const activeOnly = url.searchParams.get("activeOnly") === "1";
      const rounds = db.listRounds(pageId, {
        includeComments,
        includeCrops: includeComments,
        activeOnly,
      });
      sendJson(res, 200, {
        page,
        rounds,
        watchers: events.getPageWatchers(pageId),
      });
      return;
    }

    if (method === "POST") {
      const body = await readJsonBody<{
        commentIds?: string[];
        actor?: string;
        actorType?: ActorType;
      }>(req);
      const resolvedActor = resolveRequestActor(req, body);
      let round: ReturnType<PinboardDB["createRound"]>;
      try {
        round = db.createRound(pageId, {
          commentIds: Array.isArray(body.commentIds) ? body.commentIds : undefined,
          actor: resolvedActor.actor,
          actorType: resolvedActor.actorType,
        });
      } catch (err) {
        if (err instanceof DbError) throw err;
        throw new HttpError(400, err instanceof Error ? err.message : "Could not submit revision round");
      }
      events.broadcast({
        type: "round:submitted",
        projectId: page.projectId,
        pageId,
        roundId: round.id,
        roundNumber: round.number,
        actorType: resolvedActor.actorType,
        reason: "round",
      });
      sendJson(res, 201, { round });
      return;
    }
  }

  const pageRoundsClaimMatch = pathname.match(/^\/api\/pages\/([^/]+)\/rounds\/claim$/);
  if (pageRoundsClaimMatch && method === "POST") {
    const pageId = safeDecode(pageRoundsClaimMatch[1]);
    const page = db.getPageById(pageId);
    if (!page) throw new HttpError(404, "Page not found");
    const project = db.getProject(page.projectId);
    const body = await readJsonBody<{ actor?: string }>(req);
    const round = db.claimNextPendingRound(pageId, {
      actor: body.actor,
      includeCrops: true,
    });
    const claimedRounds = db
      .listRounds(pageId, { activeOnly: true })
      .filter((r) => r.status === "claimed" && (!round || r.id !== round.id))
      .sort((a, b) => a.number - b.number);
    if (round) {
      events.broadcast({
        type: "round:changed",
        projectId: page.projectId,
        pageId,
        roundId: round.id,
        roundNumber: round.number,
        actorType: "ai",
        reason: "round",
      });
    }
    sendJson(res, 200, { project, page, round, claimedRounds });
    return;
  }

  const roundCheckMatch = pathname.match(/^\/api\/rounds\/([^/]+)\/check$/);
  if (roundCheckMatch && method === "GET") {
    const roundId = safeDecode(roundCheckMatch[1]);
    const report = db.getRoundCheckReport({ roundId });
    sendJson(res, 200, report);
    return;
  }

  const roundSheetsMatch = pathname.match(/^\/api\/rounds\/([^/]+)\/sheets$/);
  if (roundSheetsMatch && method === "POST") {
    const roundId = safeDecode(roundSheetsMatch[1]);
    const round = db.getRound(roundId, { includeComments: true, includeCrops: true });
    if (!round) throw new HttpError(404, "Revision round not found");
    const body = await readJsonBody<{ maxPerSheet?: number }>(req);
    const outDir = path.join(config.cropsDir, "sheets");
    const result = generateOverviewSheets({
      entries: (round.comments || []).map((c) => ({
        commentId: c.id,
        number: c.number,
        title: c.itemTitle || "Canvas",
        beforeCropFilePath: c.beforeCropFilePath ?? c.cropFilePath ?? null,
        afterCropFilePath: c.afterCropFilePath ?? null,
      })),
      outDir,
      prefix: `round-${round.number}`,
      maxTilesPerSheet: body.maxPerSheet,
    });
    sendJson(res, 200, { round, ...result });
    return;
  }

  const roundMatch = pathname.match(/^\/api\/rounds\/([^/]+)$/);
  if (roundMatch && method === "GET") {
    const roundId = safeDecode(roundMatch[1]);
    const round = db.getRound(roundId, { includeComments: true, includeCrops: true });
    if (!round) throw new HttpError(404, "Revision round not found");
    const page = db.getPageById(round.pageId);
    const project = page ? db.getProject(page.projectId) : null;
    sendJson(res, 200, { project, page, round });
    return;
  }

  const roundActionMatch = pathname.match(/^\/api\/rounds\/([^/]+)\/(cancel|complete)$/);
  if (roundActionMatch && method === "POST") {
    const roundId = safeDecode(roundActionMatch[1]);
    const action = roundActionMatch[2];
    const body = await readJsonBody<{ actor?: string; actorType?: ActorType }>(req);
    const resolvedActor = resolveRequestActor(req, body);
    const round =
      action === "cancel"
        ? db.cancelRound(roundId, { actor: resolvedActor.actor, actorType: resolvedActor.actorType })
        : db.completeRound(roundId, { actor: resolvedActor.actor, actorType: resolvedActor.actorType });
    if (!round) throw new HttpError(404, "Revision round not found");
    const page = db.getPageById(round.pageId);
    events.broadcast({
      type: "round:changed",
      projectId: page?.projectId,
      pageId: round.pageId,
      roundId: round.id,
      roundNumber: round.number,
      actorType: resolvedActor.actorType,
      reason: "round",
    });
    sendJson(res, 200, { round });
    return;
  }

  // ---------- Sections ----------
  const pageSectionsMatch = pathname.match(/^\/api\/pages\/([^/]+)\/sections$/);
  if (pageSectionsMatch) {
    const pageId = safeDecode(pageSectionsMatch[1]);
    const page = db.getPageById(pageId);
    if (!page) throw new HttpError(404, "Page not found");

    if (method === "GET") {
      sendJson(res, 200, { sections: db.listSections(pageId) });
      return;
    }
    if (method === "POST") {
      const body = await readJsonBody<{
        title?: string;
        slug?: string;
        description?: string | null;
        color?: string;
        x?: number;
        y?: number;
        width?: number;
        height?: number;
        columnIndex?: number | null;
        columnOrder?: number | null;
        actor?: string;
        actorType?: ActorType;
      }>(req);
      if (!body.title) throw new HttpError(400, "Section title is required");
      assertFiniteOptional(body.x, "x");
      assertFiniteOptional(body.y, "y");
      assertFiniteOptional(body.width, "width");
      assertFiniteOptional(body.height, "height");
      if (body.columnIndex !== undefined && body.columnIndex !== null) {
        assertFiniteOptional(body.columnIndex, "columnIndex");
      }
      if (body.columnOrder !== undefined && body.columnOrder !== null) {
        assertFiniteOptional(body.columnOrder, "columnOrder");
      }
      const section = db.ensureSection({
        pageId,
        title: body.title,
        slug: body.slug,
        description: body.description,
        color: body.color,
        x: body.x,
        y: body.y,
        width: body.width,
        height: body.height,
        columnIndex: body.columnIndex,
        columnOrder: body.columnOrder,
        actor: body.actor,
        actorType: body.actorType,
      });
      const proj = db.getProject(page.projectId);
      events.broadcast({
        type: "page:changed",
        projectId: page.projectId,
        pageId,
        actorType: body.actorType || "ai",
        reason: "section",
        pageTitle: page.title,
        projectName: proj?.name,
      });
      sendJson(res, 200, { section });
      return;
    }
  }

  const pageSectionsOverflowMatch = pathname.match(/^\/api\/pages\/([^/]+)\/sections\/overflow$/);
  if (pageSectionsOverflowMatch && method === "GET") {
    const pageId = safeDecode(pageSectionsOverflowMatch[1]);
    const page = db.getPageById(pageId);
    if (!page) throw new HttpError(404, "Page not found");
    const overflows = db
      .listSections(pageId)
      .map((sec) => checkSectionOverflow(db, sec.id))
      .filter((r): r is NonNullable<typeof r> => Boolean(r?.overflows));
    sendJson(res, 200, { overflows });
    return;
  }

  const sectionFitMatch = pathname.match(/^\/api\/sections\/([^/]+)\/fit$/);
  if (sectionFitMatch && method === "POST") {
    const sectionId = safeDecode(sectionFitMatch[1]);
    const existing = db.getSection(sectionId);
    if (!existing) throw new HttpError(404, "Section not found");
    const body = await readJsonBody<{
      onlyIfOverflow?: boolean;
      expandOnly?: boolean;
      actor?: string;
      actorType?: ActorType;
    }>(req);
    const section = fitSectionBounds(db, sectionId, {
      onlyIfOverflow: body.onlyIfOverflow !== false,
      expandOnly: body.expandOnly !== false,
    });
    if (
      section &&
      (section.x < existing.x ||
        section.y < existing.y ||
        section.x + section.width > existing.x + existing.width ||
        section.y + section.height > existing.y + existing.height)
    ) {
      pushOverlappingSections(db, sectionId, existing, body.actor || "System", body.actorType || "ai");
    }
    const finalSection = db.getSection(sectionId) || section || existing;
    const changed =
      finalSection.x !== existing.x ||
      finalSection.y !== existing.y ||
      finalSection.width !== existing.width ||
      finalSection.height !== existing.height;
    if (changed) {
      events.broadcast({
        type: "page:changed",
        pageId: existing.pageId,
        actorType: body.actorType || "ai",
        reason: "section",
      });
    }
    const overflow = checkSectionOverflow(db, sectionId);
    sendJson(res, 200, { section: finalSection, changed: Boolean(changed), overflow });
    return;
  }

  const sectionMatch = pathname.match(/^\/api\/sections\/([^/]+)$/);
  if (sectionMatch) {
    const sectionId = safeDecode(sectionMatch[1]);
    if (method === "PATCH") {
      const body = await readJsonBody<{
        title?: string;
        description?: string | null;
        color?: string;
        x?: number;
        y?: number;
        width?: number;
        height?: number;
        columnIndex?: number | null;
        columnOrder?: number | null;
        moveChildrenBy?: { dx: number; dy: number };
        actor?: string;
        actorType?: ActorType;
      }>(req);
      assertFiniteOptional(body.x, "x");
      assertFiniteOptional(body.y, "y");
      assertFiniteOptional(body.width, "width");
      assertFiniteOptional(body.height, "height");
      if (body.columnIndex !== undefined && body.columnIndex !== null) {
        assertFiniteOptional(body.columnIndex, "columnIndex");
      }
      if (body.columnOrder !== undefined && body.columnOrder !== null) {
        assertFiniteOptional(body.columnOrder, "columnOrder");
      }
      if (body.moveChildrenBy) {
        assertFiniteOptional(body.moveChildrenBy.dx, "moveChildrenBy.dx");
        assertFiniteOptional(body.moveChildrenBy.dy, "moveChildrenBy.dy");
      }
      const section = db.updateSection(sectionId, body);
      if (!section) throw new HttpError(404, "Section not found");
      events.broadcast({ type: "page:changed", pageId: section.pageId });
      sendJson(res, 200, { section });
      return;
    }
    if (method === "DELETE") {
      const existing = db.getSection(sectionId);
      const { actor, actorType } = resolveRequestActor(req);
      let ok: boolean;
      try {
        ok = db.deleteSection(sectionId, actor, actorType);
      } catch (err) {
        if (err instanceof DbError) throw err;
        throw new HttpError(400, err instanceof Error ? err.message : "Cannot delete section");
      }
      if (!ok) throw new HttpError(404, "Section not found");
      events.broadcast({ type: "page:changed", pageId: existing?.pageId });
      sendJson(res, 200, { ok: true });
      return;
    }
  }

  // ---------- Items: Upload image & Note ----------
  const uploadMatch = pathname.match(/^\/api\/pages\/([^/]+)\/items\/upload$/);
  if (uploadMatch && method === "POST") {
    const pageId = safeDecode(uploadMatch[1]);
    const page = db.getPageById(pageId);
    if (!page) throw new HttpError(404, "Page not found");

    const body = await readJsonBody<{
      dataBase64?: string;
      filename?: string;
      mimeType?: string;
      title?: string;
      caption?: string | null;
      sourcePath?: string | null;
      badge?: string | null;
      group?: string | null;
      pairGroup?: string | null;
      slotKey?: string | null;
      replaceItemId?: string | null;
      sectionId?: string | null;
      sectionTitle?: string | null;
      sectionColor?: string;
      layout?: LayoutMode;
      x?: number;
      y?: number;
      width?: number;
      height?: number;
      revisionLabel?: string | null;
      commitSha?: string | null;
      seedIfEmpty?: boolean;
      fitSection?: boolean;
      actor?: string;
      actorType?: ActorType;
    }>(req);

    if (!body.dataBase64) throw new HttpError(400, "dataBase64 is required");
    assertFiniteOptional(body.x, "x");
    assertFiniteOptional(body.y, "y");
    assertFiniteOptional(body.width, "width");
    assertFiniteOptional(body.height, "height");
    if (body.replaceItemId) {
      const target = db.getItem(body.replaceItemId);
      if (!target) throw new HttpError(404, "Target item for replacement not found");
      if (target.pageId !== pageId) {
        throw new HttpError(400, "Target item does not belong to this page");
      }
    }
    const cleanedB64 = body.dataBase64.replace(/^data:[^;]+;base64,/, "");
    const buffer = Buffer.from(cleanedB64, "base64");
    if (buffer.length === 0) throw new HttpError(400, "Empty file data");

    let meta: ReturnType<typeof parseImageMetadata>;
    try {
      meta = parseImageMetadata(buffer, body.filename);
    } catch (err) {
      throw new HttpError(400, err instanceof Error ? err.message : "Unsupported or invalid image file");
    }

    // Validate explicit dimensions, sectionId ownership, and existing slot kind BEFORE saving assets or creating sections
    const displaySize = computeDisplaySize(meta.width, meta.height);
    if (
      body.width !== undefined &&
      body.height !== undefined &&
      meta.width > 0 &&
      meta.height > 0
    ) {
      const expectedH = Math.max(1, Math.round(body.width * (meta.height / meta.width)));
      const expectedW = Math.max(1, Math.round(body.height * (meta.width / meta.height)));
      if (Math.abs(body.height - expectedH) > 2 && Math.abs(body.width - expectedW) > 2) {
        throw new HttpError(
          400,
          `Explicit image dimensions (${body.width}x${body.height}) do not match natural aspect ratio (${meta.width}x${meta.height}, expected height ~${expectedH}).`
        );
      }
    }

    const hasSectionInput = body.sectionId !== undefined || body.sectionTitle !== undefined;
    let sectionId: string | null | undefined = hasSectionInput ? (body.sectionId ?? null) : undefined;
    if (sectionId) {
      const existingSec = db.getSection(sectionId);
      if (!existingSec || existingSec.pageId !== pageId) {
        throw new HttpError(400, "Section does not belong to this page");
      }
    }

    const existingForSlot =
      body.replaceItemId
        ? db.getItem(body.replaceItemId)
        : body.slotKey
          ? db.getItemBySlot(pageId, body.slotKey)
          : null;
    if (existingForSlot && existingForSlot.kind !== "image") {
      throw new HttpError(
        400,
        `Slot "${existingForSlot.slotKey || existingForSlot.id}" already exists as kind "${existingForSlot.kind}" and cannot be updated as an image`
      );
    }

    const { filename: assetFilename, contentHash } = db.saveAssetFile(buffer, meta.ext);

    if (!sectionId && body.sectionTitle) {
      const sec = db.ensureSection({
        pageId,
        title: body.sectionTitle,
        color: body.sectionColor,
        actor: body.actor,
        actorType: body.actorType,
      });
      sectionId = sec.id;
    }

    const placementWidth =
      body.width ??
      (body.height !== undefined && meta.height > 0
        ? Math.max(1, Math.round(body.height * (meta.width / meta.height)))
        : displaySize.width);
    const placementHeight =
      body.height ??
      (body.width !== undefined && meta.width > 0
        ? Math.max(1, Math.round(body.width * (meta.height / meta.width)))
        : displaySize.height);

    const pairGroup = body.pairGroup !== undefined ? body.pairGroup : body.group;

    let x = body.x;
    let y = body.y;
    if (!existingForSlot && (x === undefined || y === undefined)) {
      const pos = computeNextPlacement(
        db,
        pageId,
        sectionId ?? null,
        placementWidth,
        placementHeight,
        body.layout || "column",
        pairGroup ?? null
      );
      x = x ?? pos.x;
      y = y ?? pos.y;
    }

    const title =
      body.title ||
      existingForSlot?.title ||
      (body.filename ? path.basename(body.filename, path.extname(body.filename)) : "Visual");

    const wasArchivedBeforeUpload = Boolean(existingForSlot?.archivedAt);
    let result: ReturnType<PinboardDB["createOrUpdateImageItem"]>;
    try {
      result = db.createOrUpdateImageItem({
        pageId,
        sectionId,
        slotKey: body.slotKey,
        replaceItemId: body.replaceItemId,
        title,
        caption: body.caption,
        sourcePath: body.sourcePath,
        badge: body.badge,
        pairGroup,
        x,
        y,
        width: body.width,
        height: body.height,
        assetFilename,
        contentHash,
        mimeType: meta.mimeType,
        byteSize: buffer.length,
        naturalWidth: meta.width,
        naturalHeight: meta.height,
        revisionLabel: body.revisionLabel,
        commitSha: body.commitSha,
        seedIfEmpty: body.seedIfEmpty,
        actor: body.actor,
        actorType: body.actorType,
      });
    } catch (err) {
      if (err instanceof DbError) throw err;
      throw new HttpError(400, err instanceof Error ? err.message : "Invalid image upload");
    }

    if (body.x === undefined && body.y === undefined) {
      const rootOverlapsSec =
        !result.item.sectionId &&
        db
          .listSections(pageId)
          .some(
            (sec) =>
              result.item.x < sec.x + sec.width &&
              result.item.x + result.item.width > sec.x &&
              result.item.y < sec.y + sec.height &&
              result.item.y + result.item.height + 76 > sec.y
          );
      if (wasArchivedBeforeUpload || rootOverlapsSec) {
        const placement = findCollisionFreePlacement(db, result.item);
        if (placement.repositioned) {
          result.item = db.updateItem(result.item.id, {
            x: placement.x,
            y: placement.y,
            actor: body.actor,
            actorType: body.actorType,
            silentHistory: true,
          })!;
        }
      }
      if (result.item.sectionId) {
        shiftOverlappingRowsDown(db, result.item, body.actor || "AI", body.actorType || "ai");
      }
    }

    let sectionOverflow: ReturnType<typeof checkSectionOverflow> = null;
    const effectiveSectionId = result.item.sectionId ?? sectionId;
    if (effectiveSectionId) {
      if (body.fitSection === false) {
        const report = checkSectionOverflow(db, effectiveSectionId);
        if (report?.overflows) {
          sectionOverflow = report;
        }
      } else {
        const secBefore = db.getSection(effectiveSectionId);
        const secAfter = fitSectionBounds(db, effectiveSectionId, {
          expandOnly: true,
          onlyIfOverflow: !result.created,
        });
        if (
          secBefore &&
          secAfter &&
          (secAfter.x < secBefore.x ||
            secAfter.y < secBefore.y ||
            secAfter.x + secAfter.width > secBefore.x + secBefore.width ||
            secAfter.y + secAfter.height > secBefore.y + secBefore.height)
        ) {
          pushOverlappingSections(db, effectiveSectionId, secBefore, body.actor || "AI", body.actorType || "ai");
        }
      }
    }

    if (!result.deduped) {
      const proj = db.getProject(page.projectId);
      events.broadcast({
        type: "page:changed",
        projectId: page.projectId,
        pageId,
        actorType: body.actorType || "ai",
        reason: result.revision.version > 1 ? "revision" : "item",
        itemId: result.item.id,
        itemTitle: result.item.title,
        pageTitle: page.title,
        projectName: proj?.name,
        version: result.revision.version,
      });
    }
    const pendingRounds = db
      .listRounds(pageId, { activeOnly: true })
      .filter((r) => r.status === "submitted");
    sendJson(res, result.created ? 201 : 200, {
      ...result,
      pendingRounds,
      ...(sectionOverflow ? { sectionOverflow } : {}),
    });
    return;
  }

  const noteMatch = pathname.match(/^\/api\/pages\/([^/]+)\/items\/note$/);
  if (noteMatch && method === "POST") {
    const pageId = safeDecode(noteMatch[1]);
    const page = db.getPageById(pageId);
    if (!page) throw new HttpError(404, "Page not found");

    const body = await readJsonBody<{
      title?: string;
      body?: string;
      color?: string;
      sectionId?: string | null;
      sectionTitle?: string | null;
      slotKey?: string | null;
      x?: number;
      y?: number;
      width?: number;
      height?: number;
      fitSection?: boolean;
      actor?: string;
      actorType?: ActorType;
    }>(req);

    if (!body.title && !body.body) throw new HttpError(400, "Note title or body is required");
    assertFiniteOptional(body.x, "x");
    assertFiniteOptional(body.y, "y");
    assertFiniteOptional(body.width, "width");
    assertFiniteOptional(body.height, "height");

    const hasSectionInput = body.sectionId !== undefined || body.sectionTitle !== undefined;
    let sectionId: string | null | undefined = hasSectionInput ? (body.sectionId ?? null) : undefined;
    if (sectionId) {
      const existingSec = db.getSection(sectionId);
      if (!existingSec || existingSec.pageId !== pageId) {
        throw new HttpError(400, "Section does not belong to this page");
      }
    }
    if (!sectionId && body.sectionTitle) {
      const sec = db.ensureSection({
        pageId,
        title: body.sectionTitle,
        actor: body.actor,
        actorType: body.actorType,
      });
      sectionId = sec.id;
    }

    const existingNote = body.slotKey ? db.getItemBySlot(pageId, body.slotKey) : null;
    const width = body.width ?? 380;
    const height = body.height ?? 220;
    let x = body.x;
    let y = body.y;
    if (!existingNote && (x === undefined || y === undefined)) {
      const pos = computeNextPlacement(db, pageId, sectionId ?? null, width, height, "row");
      x = x ?? pos.x;
      y = y ?? pos.y;
    }

    const wasArchivedNote = Boolean(existingNote?.archivedAt);
    let item: ReturnType<PinboardDB["createNoteItem"]>;
    try {
      item = db.createNoteItem({
        pageId,
        sectionId,
        slotKey: body.slotKey,
        title: body.title || "Review Note",
        body: body.body || "",
        color: body.color,
        x,
        y,
        width,
        height,
        actor: body.actor,
        actorType: body.actorType,
      });
    } catch (err) {
      if (err instanceof DbError) throw err;
      throw new HttpError(400, err instanceof Error ? err.message : "Invalid note item");
    }

    if (wasArchivedNote && body.x === undefined && body.y === undefined) {
      const placement = findCollisionFreePlacement(db, item);
      if (placement.repositioned) {
        item = db.updateItem(item.id, {
          x: placement.x,
          y: placement.y,
          actor: body.actor,
          actorType: body.actorType,
          silentHistory: true,
        })!;
      }
    }

    let sectionOverflow: ReturnType<typeof checkSectionOverflow> = null;
    const effectiveSectionId = item.sectionId ?? sectionId;
    if (effectiveSectionId) {
      if (body.fitSection === false) {
        const report = checkSectionOverflow(db, effectiveSectionId);
        if (report?.overflows) sectionOverflow = report;
      } else {
        const secBefore = db.getSection(effectiveSectionId);
        const secAfter = fitSectionBounds(db, effectiveSectionId, {
          expandOnly: true,
          onlyIfOverflow: Boolean(existingNote),
        });
        if (
          secBefore &&
          secAfter &&
          (secAfter.x < secBefore.x ||
            secAfter.y < secBefore.y ||
            secAfter.x + secAfter.width > secBefore.x + secBefore.width ||
            secAfter.y + secAfter.height > secBefore.y + secBefore.height)
        ) {
          pushOverlappingSections(db, effectiveSectionId, secBefore, body.actor || "AI", body.actorType || "ai");
        }
      }
    }

    const proj = db.getProject(page.projectId);
    events.broadcast({
      type: "page:changed",
      projectId: page.projectId,
      pageId,
      actorType: body.actorType || "ai",
      reason: "note",
      itemId: item.id,
      itemTitle: item.title,
      pageTitle: page.title,
      projectName: proj?.name,
    });
    sendJson(res, 201, { item, ...(sectionOverflow ? { sectionOverflow } : {}) });
    return;
  }

  const refMatch = pathname.match(/^\/api\/pages\/([^/]+)\/items\/reference$/);
  if (refMatch && method === "POST") {
    const pageId = safeDecode(refMatch[1]);
    const page = db.getPageById(pageId);
    if (!page) throw new HttpError(404, "Page not found");

    const body = await readJsonBody<{
      title?: string;
      caption?: string | null;
      badge?: string | null;
      group?: string | null;
      pairGroup?: string | null;
      slotKey?: string | null;
      sectionId?: string | null;
      sectionTitle?: string | null;
      refItemId?: string | null;
      refSlotKey?: string | null;
      refSectionId?: string | null;
      refSection?: string | null;
      x?: number;
      y?: number;
      width?: number;
      height?: number;
      fitSection?: boolean;
      actor?: string;
      actorType?: ActorType;
    }>(req);

    if (!body.title?.trim()) throw new HttpError(400, "Reference title is required");
    assertFiniteOptional(body.x, "x");
    assertFiniteOptional(body.y, "y");
    assertFiniteOptional(body.width, "width");
    assertFiniteOptional(body.height, "height");

    const hasSectionInput = body.sectionId !== undefined || body.sectionTitle !== undefined;
    let sectionId: string | null | undefined = hasSectionInput ? (body.sectionId ?? null) : undefined;
    if (sectionId) {
      const existingSec = db.getSection(sectionId);
      if (!existingSec || existingSec.pageId !== pageId) {
        throw new HttpError(400, "Section does not belong to this page");
      }
    }
    if (!sectionId && body.sectionTitle) {
      const sec = db.ensureSection({
        pageId,
        title: body.sectionTitle,
        actor: body.actor,
        actorType: body.actorType,
      });
      sectionId = sec.id;
    }

    let refSectionId = body.refSectionId ?? null;
    if (!refSectionId && body.refSection) {
      const targetSec = db.findSectionByNameOrSlug(pageId, body.refSection);
      if (!targetSec) {
        throw new HttpError(400, `Referenced section "${body.refSection}" not found on this page`);
      }
      refSectionId = targetSec.id;
    }

    const pairGroup = body.pairGroup !== undefined ? body.pairGroup : body.group;
    const existingRef = body.slotKey ? db.getItemBySlot(pageId, body.slotKey) : null;
    const width = body.width ?? existingRef?.width ?? 380;
    const height = body.height ?? existingRef?.height ?? 150;
    let x = body.x;
    let y = body.y;
    if (!existingRef && (x === undefined || y === undefined)) {
      const pos = computeNextPlacement(db, pageId, sectionId ?? null, width, height, "column", pairGroup ?? null);
      x = x ?? pos.x;
      y = y ?? pos.y;
    }

    const wasArchivedRef = Boolean(existingRef?.archivedAt);
    let result: ReturnType<PinboardDB["createOrUpdateReferenceItem"]>;
    try {
      result = db.createOrUpdateReferenceItem({
        pageId,
        sectionId,
        slotKey: body.slotKey,
        title: body.title,
        caption: body.caption,
        badge: body.badge,
        pairGroup,
        refItemId: body.refItemId,
        refSlotKey: body.refSlotKey,
        refSectionId,
        x,
        y,
        width: existingRef ? body.width : width,
        height: existingRef ? body.height : height,
        actor: body.actor,
        actorType: body.actorType,
      });
    } catch (err) {
      if (err instanceof DbError) throw err;
      throw new HttpError(400, err instanceof Error ? err.message : "Invalid reference item");
    }

    if (body.x === undefined && body.y === undefined) {
      const rootOverlapsSec =
        !result.item.sectionId &&
        db
          .listSections(pageId)
          .some(
            (sec) =>
              result.item.x < sec.x + sec.width &&
              result.item.x + result.item.width > sec.x &&
              result.item.y < sec.y + sec.height &&
              result.item.y + result.item.height + 24 > sec.y
          );
      if (wasArchivedRef || rootOverlapsSec) {
        const placement = findCollisionFreePlacement(db, result.item);
        if (placement.repositioned) {
          result.item = db.updateItem(result.item.id, {
            x: placement.x,
            y: placement.y,
            actor: body.actor,
            actorType: body.actorType,
            silentHistory: true,
          })!;
        }
      }
      if (result.item.sectionId) {
        shiftOverlappingRowsDown(db, result.item, body.actor || "AI", body.actorType || "ai");
      }
    }

    let sectionOverflow: ReturnType<typeof checkSectionOverflow> = null;
    const effectiveSectionId = result.item.sectionId ?? sectionId;
    if (effectiveSectionId) {
      if (body.fitSection === false) {
        const report = checkSectionOverflow(db, effectiveSectionId);
        if (report?.overflows) sectionOverflow = report;
      } else {
        const secBefore = db.getSection(effectiveSectionId);
        const secAfter = fitSectionBounds(db, effectiveSectionId, {
          expandOnly: true,
          onlyIfOverflow: !result.created,
        });
        if (
          secBefore &&
          secAfter &&
          (secAfter.x < secBefore.x ||
            secAfter.y < secBefore.y ||
            secAfter.x + secAfter.width > secBefore.x + secBefore.width ||
            secAfter.y + secAfter.height > secBefore.y + secBefore.height)
        ) {
          pushOverlappingSections(db, effectiveSectionId, secBefore, body.actor || "AI", body.actorType || "ai");
        }
      }
    }

    const proj = db.getProject(page.projectId);
    events.broadcast({
      type: "page:changed",
      projectId: page.projectId,
      pageId,
      actorType: body.actorType || "ai",
      reason: "item",
      itemId: result.item.id,
      itemTitle: result.item.title,
      pageTitle: page.title,
      projectName: proj?.name,
    });
    sendJson(res, result.created ? 201 : 200, {
      ...result,
      ...(sectionOverflow ? { sectionOverflow } : {}),
    });
    return;
  }

  const itemMatch = pathname.match(/^\/api\/items\/([^/]+)$/);
  if (itemMatch) {
    const itemId = safeDecode(itemMatch[1]);
    if (method === "PATCH") {
      const body = await readJsonBody<{
        title?: string;
        caption?: string | null;
        sourcePath?: string | null;
        badge?: string | null;
        pairGroup?: string | null;
        sectionId?: string | null;
        x?: number;
        y?: number;
        width?: number;
        height?: number;
        currentRevisionId?: string | null;
        noteBody?: string | null;
        noteColor?: string | null;
        refItemId?: string | null;
        refSlotKey?: string | null;
        refSectionId?: string | null;
        archived?: boolean;
        archivedReason?: string | null;
        expectedPageId?: string;
        fitSection?: boolean;
        actor?: string;
        actorType?: ActorType;
      }>(req);
      assertFiniteOptional(body.x, "x");
      assertFiniteOptional(body.y, "y");
      assertFiniteOptional(body.width, "width");
      assertFiniteOptional(body.height, "height");
      const beforeItem = db.getItem(itemId);
      const wasArchived = Boolean(beforeItem?.archivedAt);
      let item: ReturnType<PinboardDB["updateItem"]>;
      try {
        item = db.updateItem(itemId, body);
      } catch (err) {
        if (err instanceof DbError) throw err;
        throw new HttpError(400, err instanceof Error ? err.message : "Invalid item update");
      }
      if (!item) throw new HttpError(404, "Item not found");

      let repositioned = false;
      let sectionOverflow: ReturnType<typeof checkSectionOverflow> = null;
      if (wasArchived && body.archived === false && body.x === undefined && body.y === undefined) {
        const placement = findCollisionFreePlacement(db, item);
        if (placement.repositioned) {
          repositioned = true;
          item = db.updateItem(item.id, {
            x: placement.x,
            y: placement.y,
            actor: body.actor,
            actorType: body.actorType,
            silentHistory: true,
          })!;
        }
        if (item.sectionId) {
          if (body.fitSection === false) {
            const report = checkSectionOverflow(db, item.sectionId);
            if (report?.overflows) sectionOverflow = report;
          } else {
            const secBefore = db.getSection(item.sectionId);
            const secAfter = fitSectionBounds(db, item.sectionId, { expandOnly: true, onlyIfOverflow: true });
            if (
              secBefore &&
              secAfter &&
              (secAfter.x < secBefore.x ||
                secAfter.y < secBefore.y ||
                secAfter.x + secAfter.width > secBefore.x + secBefore.width ||
                secAfter.y + secAfter.height > secBefore.y + secBefore.height)
            ) {
              pushOverlappingSections(db, item.sectionId, secBefore, body.actor || "System", body.actorType || "ai");
            }
          }
        }
      }

      events.broadcast({ type: "page:changed", pageId: item.pageId });
      sendJson(res, 200, {
        item,
        ...(repositioned ? { repositioned: true } : {}),
        ...(sectionOverflow ? { sectionOverflow } : {}),
      });
      return;
    }
    if (method === "DELETE") {
      const existing = db.getItem(itemId);
      const { actor, actorType } = resolveRequestActor(req);
      let ok: boolean;
      try {
        ok = db.deleteItem(itemId, actor, actorType);
      } catch (err) {
        if (err instanceof DbError) throw err;
        throw new HttpError(400, err instanceof Error ? err.message : "Cannot delete item");
      }
      if (!ok) throw new HttpError(404, "Item not found");
      events.broadcast({ type: "page:changed", pageId: existing?.pageId });
      sendJson(res, 200, { ok: true });
      return;
    }
  }

  // ---------- Comments, Outcomes, Verifications & Replies ----------
  if (method === "GET" && pathname === "/api/comments") {
    const statusParam = (url.searchParams.get("status") || "open") as CommentStatus | "all";
    const projectParam = url.searchParams.get("project") || undefined;
    let projectId: string | undefined;
    if (projectParam) {
      const proj = db.getProject(projectParam);
      if (!proj) throw new HttpError(404, `Project not found: ${projectParam}`);
      projectId = proj.id;
    }
    const comments = db.listAllComments({ projectId, status: statusParam, includeCrops: true });
    sendJson(res, 200, { comments });
    return;
  }

  const pageCommentsOutcomesMatch = pathname.match(/^\/api\/pages\/([^/]+)\/comments\/outcomes$/);
  if (pageCommentsOutcomesMatch && method === "POST") {
    const pageId = safeDecode(pageCommentsOutcomesMatch[1]);
    const page = db.getPageById(pageId);
    if (!page) throw new HttpError(404, "Page not found");
    const body = await readJsonBody<{
      dryRun?: boolean;
      author?: string;
      actor?: string;
      actorType?: ActorType;
      authorType?: ActorType;
      commitSha?: string | null;
      outcomes?: Array<{
        comment: string | number;
        outcome: CommentOutcomeKind;
        explanation: string;
        evidenceRevisionId?: string | null;
        evidenceSlot?: string | null;
        evidenceItemId?: string | null;
        evidenceBox?: EvidenceBox | null;
        noVisualReason?: string | null;
        slotsChecked?: Array<string | { slotKey: string; note?: string | null }> | null;
        author?: string;
        commitSha?: string | null;
      }>;
    }>(req);
    const resolvedActor = resolveRequestActor(req, body);
    const result = db.bulkRecordOutcomes(pageId, {
      dryRun: body.dryRun === true,
      author: resolvedActor.actor,
      authorType: resolvedActor.actorType,
      commitSha: body.commitSha,
      outcomes: Array.isArray(body.outcomes) ? body.outcomes : [],
    });
    if (!result.dryRun) {
      events.broadcast({
        type: "comment:changed",
        projectId: page.projectId,
        pageId,
        actorType: resolvedActor.actorType,
        reason: "comment",
      });
    }
    sendJson(res, 200, result);
    return;
  }

  const pageCommentsVerificationsMatch = pathname.match(/^\/api\/pages\/([^/]+)\/comments\/verifications$/);
  if (pageCommentsVerificationsMatch && method === "POST") {
    const pageId = safeDecode(pageCommentsVerificationsMatch[1]);
    const page = db.getPageById(pageId);
    if (!page) throw new HttpError(404, "Page not found");
    const body = await readJsonBody<{
      dryRun?: boolean;
      resolve?: boolean;
      author?: string;
      actor?: string;
      actorType?: ActorType;
      authorType?: ActorType;
      commitSha?: string | null;
      verifications?: Array<{
        comment: string | number;
        outcomeId?: string;
        verdict: CommentVerificationVerdict;
        observation: string;
        evidenceRevisionId?: string | null;
        author?: string;
        resolve?: boolean;
        commitSha?: string | null;
      }>;
    }>(req);
    const resolvedActor = resolveRequestActor(req, body);
    const result = db.bulkRecordVerifications(pageId, {
      dryRun: body.dryRun === true,
      resolve: body.resolve === true,
      author: resolvedActor.actor,
      authorType: resolvedActor.actorType,
      commitSha: body.commitSha,
      verifications: Array.isArray(body.verifications) ? body.verifications : [],
    });
    if (!result.dryRun) {
      events.broadcast({
        type: "comment:changed",
        projectId: page.projectId,
        pageId,
        actorType: resolvedActor.actorType,
        reason: "comment",
      });
    }
    sendJson(res, 200, result);
    return;
  }

  const pageCommentsAcceptAllMatch = pathname.match(/^\/api\/pages\/([^/]+)\/comments\/accept-all$/);
  if (pageCommentsAcceptAllMatch && method === "POST") {
    const pageId = safeDecode(pageCommentsAcceptAllMatch[1]);
    const page = db.getPageById(pageId);
    if (!page) throw new HttpError(404, "Page not found");
    const body = await readJsonBody<{ actor?: string; actorType?: ActorType }>(req);
    const resolvedActor = resolveRequestActor(req, body);
    const result = db.acceptAllComments(pageId, {
      actor: resolvedActor.actor,
      actorType: resolvedActor.actorType,
    });
    events.broadcast({
      type: "comment:changed",
      projectId: page.projectId,
      pageId,
      actorType: resolvedActor.actorType,
      reason: "comment",
    });
    sendJson(res, 200, result);
    return;
  }

  const pageCommentsMatch = pathname.match(/^\/api\/pages\/([^/]+)\/comments$/);
  if (pageCommentsMatch) {
    const pageId = safeDecode(pageCommentsMatch[1]);
    const page = db.getPageById(pageId);
    if (!page) throw new HttpError(404, "Page not found");

    if (method === "GET") {
      const statusParam = (url.searchParams.get("status") || "all") as CommentStatus | "all";
      const itemId = url.searchParams.get("itemId") || undefined;
      const comments = db.listComments(pageId, { status: statusParam, itemId, includeCrops: true });
      const activeRounds = db.listRounds(pageId, { activeOnly: true });
      const pendingRounds = activeRounds.filter((r) => r.status === "submitted");
      const claimedRounds = activeRounds.filter((r) => r.status === "claimed");
      sendJson(res, 200, { page, comments, pendingRounds, claimedRounds });
      return;
    }

    if (method === "POST") {
      const body = await readJsonBody<{
        itemId?: string | null;
        revisionId?: string | null;
        x?: number;
        y?: number;
        width?: number | null;
        height?: number | null;
        body?: string;
        appliesEverywhere?: boolean;
        raisedBeforeCommentId?: string | null;
        attachments?: Array<{ dataBase64: string; filename?: string }>;
        author?: string;
        authorType?: ActorType;
        actor?: string;
        actorType?: ActorType;
      }>(req);
      const trimmedBody = (body.body || "").trim();
      const rawAttachments = Array.isArray(body.attachments) ? body.attachments : [];
      if (!trimmedBody && rawAttachments.length === 0) {
        throw new HttpError(400, "Comment body or at least one image attachment is required");
      }
      if (typeof body.x !== "number" || !Number.isFinite(body.x) || typeof body.y !== "number" || !Number.isFinite(body.y)) {
        throw new HttpError(400, "Finite numeric x and y coordinates are required");
      }
      if (body.width !== null && body.width !== undefined) {
        assertFiniteOptional(body.width, "width");
        if (body.width <= 0 || body.width > 100) {
          throw new HttpError(400, "width must be between 0 and 100");
        }
      }
      if (body.height !== null && body.height !== undefined) {
        assertFiniteOptional(body.height, "height");
        if (body.height <= 0 || body.height > 100) {
          throw new HttpError(400, "height must be between 0 and 100");
        }
      }
      if ((body.width != null) !== (body.height != null)) {
        throw new HttpError(400, "Both width and height must be provided together for an area comment");
      }

      if (body.itemId) {
        const targetItem = db.getItem(body.itemId);
        if (!targetItem || targetItem.pageId !== pageId) {
          throw new HttpError(400, "Target item does not belong to this page");
        }
        if (body.revisionId && !targetItem.revisions.some((r) => r.id === body.revisionId)) {
          throw new HttpError(400, "Target revision does not belong to this item");
        }
      } else if (body.revisionId) {
        throw new HttpError(400, "revisionId requires an itemId");
      }

      const savedAttachments = parseAndSaveAttachments(db, rawAttachments);
      const resolvedActor = resolveRequestActor(req, body);

      const comment = db.createComment({
        pageId,
        itemId: body.itemId ?? null,
        revisionId: body.revisionId ?? null,
        x: body.x,
        y: body.y,
        width: body.width ?? null,
        height: body.height ?? null,
        body: trimmedBody,
        appliesEverywhere: Boolean(body.appliesEverywhere),
        raisedBeforeCommentId: body.raisedBeforeCommentId ?? null,
        attachments: savedAttachments,
        author: resolvedActor.actor,
        authorType: resolvedActor.actorType,
      });
      events.broadcast({
        type: "comment:changed",
        projectId: page.projectId,
        pageId,
        actorType: resolvedActor.actorType,
        reason: "comment",
      });
      sendJson(res, 201, { comment });
      return;
    }
  }

  const commentCropMatch = pathname.match(/^\/api\/comments\/([^/]+)\/crop$/);
  if (commentCropMatch && (method === "GET" || method === "HEAD")) {
    const commentId = safeDecode(commentCropMatch[1]);
    const comment = db.getComment(commentId, { includeCrops: true });
    if (!comment) throw new HttpError(404, "Comment not found");
    const kind = (url.searchParams.get("kind") || "before").toLowerCase();
    let cropPath: string | null = null;
    if (kind === "after") {
      cropPath = comment.afterCropFilePath ?? null;
      if (!cropPath && comment.currentOutcome?.evidenceRevisionId && comment.currentOutcome.evidenceItemId) {
        const evItem = db.getItem(comment.currentOutcome.evidenceItemId);
        const evRev = evItem?.revisions.find((r) => r.id === comment.currentOutcome!.evidenceRevisionId);
        if (evRev) {
          const eff = resolveEffectiveImageDimensions(
            config.assetsDir,
            evRev.assetFilename,
            evRev.mimeType,
            evRev.naturalWidth,
            evRev.naturalHeight
          );
          const evBox = comment.currentOutcome.evidenceBox;
          const resCrop = resolveCommentCrop({
            assetsDir: config.assetsDir,
            cropsDir: config.cropsDir,
            assetFilename: evRev.assetFilename,
            mimeType: evRev.mimeType,
            naturalWidth: eff.width,
            naturalHeight: eff.height,
            x: evBox ? evBox.x : comment.currentOutcome.evidenceItemId === comment.itemId ? comment.x : 50,
            y: evBox ? evBox.y : comment.currentOutcome.evidenceItemId === comment.itemId ? comment.y : 50,
            width: evBox ? evBox.width : comment.currentOutcome.evidenceItemId === comment.itemId ? comment.width : null,
            height: evBox ? evBox.height : comment.currentOutcome.evidenceItemId === comment.itemId ? comment.height : null,
          });
          cropPath = resCrop.cropFilePath;
        }
      }
    } else {
      cropPath = comment.beforeCropFilePath ?? comment.cropFilePath ?? null;
    }
    if (!cropPath || !fs.existsSync(cropPath)) {
      throw new HttpError(404, `Crop (${kind}) not available for comment #${comment.number}`);
    }
    const stat = fs.statSync(cropPath);
    streamMediaFile(req, res, cropPath, stat.size, {
      "Content-Type": "image/png",
      "Cache-Control": "no-cache",
      "X-Content-Type-Options": "nosniff",
    });
    return;
  }

  const commentAcceptMatch = pathname.match(/^\/api\/comments\/([^/]+)\/accept$/);
  if (commentAcceptMatch && method === "POST") {
    const commentId = safeDecode(commentAcceptMatch[1]);
    const body = await readJsonBody<{ actor?: string; actorType?: ActorType }>(req);
    const resolvedActor = resolveRequestActor(req, body);
    const comment = db.acceptComment(commentId, {
      actor: resolvedActor.actor,
      actorType: resolvedActor.actorType,
    });
    if (!comment) throw new HttpError(404, "Comment not found");
    events.broadcast({
      type: "comment:changed",
      pageId: comment.pageId,
      actorType: resolvedActor.actorType,
      reason: "comment",
    });
    sendJson(res, 200, { comment });
    return;
  }

  const commentOutcomeMatch = pathname.match(/^\/api\/comments\/([^/]+)\/outcomes$/);
  if (commentOutcomeMatch && method === "POST") {
    const commentId = safeDecode(commentOutcomeMatch[1]);
    const body = await readJsonBody<{
      outcome?: CommentOutcomeKind;
      explanation?: string;
      evidenceRevisionId?: string | null;
      evidenceSlot?: string | null;
      evidenceItemId?: string | null;
      evidenceBox?: EvidenceBox | null;
      noVisualReason?: string | null;
      slotsChecked?: Array<string | { slotKey: string; note?: string | null }> | null;
      commitSha?: string | null;
      author?: string;
      actor?: string;
      actorType?: ActorType;
      authorType?: ActorType;
    }>(req);
    const resolvedActor = resolveRequestActor(req, body);
    const result = db.recordOutcome(commentId, {
      outcome: body.outcome!,
      explanation: body.explanation || "",
      evidenceRevisionId: body.evidenceRevisionId,
      evidenceSlot: body.evidenceSlot,
      evidenceItemId: body.evidenceItemId,
      evidenceBox: body.evidenceBox,
      noVisualReason: body.noVisualReason,
      slotsChecked: body.slotsChecked,
      commitSha: body.commitSha,
      author: resolvedActor.actor,
      authorType: resolvedActor.actorType,
    });
    events.broadcast({
      type: "comment:changed",
      pageId: result.comment.pageId,
      actorType: resolvedActor.actorType,
      reason: "comment",
    });
    sendJson(res, 201, result);
    return;
  }

  const commentVerifyMatch = pathname.match(/^\/api\/comments\/([^/]+)\/verifications$/);
  if (commentVerifyMatch && method === "POST") {
    const commentId = safeDecode(commentVerifyMatch[1]);
    const body = await readJsonBody<{
      outcomeId?: string;
      verdict?: CommentVerificationVerdict;
      observation?: string;
      evidenceRevisionId?: string | null;
      resolve?: boolean;
      commitSha?: string | null;
      author?: string;
      actor?: string;
      actorType?: ActorType;
      authorType?: ActorType;
    }>(req);
    const resolvedActor = resolveRequestActor(req, body);
    const result = db.recordVerification(commentId, {
      outcomeId: body.outcomeId,
      verdict: body.verdict!,
      observation: body.observation || "",
      evidenceRevisionId: body.evidenceRevisionId,
      resolve: body.resolve === true,
      commitSha: body.commitSha,
      author: resolvedActor.actor,
      authorType: resolvedActor.actorType,
    });
    events.broadcast({
      type: "comment:changed",
      pageId: result.comment.pageId,
      actorType: resolvedActor.actorType,
      reason: "comment",
    });
    sendJson(res, 201, result);
    return;
  }

  const commentMatch = pathname.match(/^\/api\/comments\/([^/]+)$/);
  if (commentMatch) {
    const commentId = safeDecode(commentMatch[1]);
    if (method === "GET") {
      const comment = db.getComment(commentId, { includeCrops: true });
      if (!comment) throw new HttpError(404, "Comment not found");
      const pendingRounds = db
        .listRounds(comment.pageId, { activeOnly: true })
        .filter((r) => r.status === "submitted");
      sendJson(res, 200, { comment, pendingRounds });
      return;
    }
    if (method === "PATCH") {
      const body = await readJsonBody<{
        body?: string;
        x?: number;
        y?: number;
        width?: number | null;
        height?: number | null;
        status?: CommentStatus;
        appliesEverywhere?: boolean;
        raisedBeforeCommentId?: string | null;
        commitSha?: string | null;
        actor?: string;
        actorType?: ActorType;
      }>(req);
      assertFiniteOptional(body.x, "x");
      assertFiniteOptional(body.y, "y");
      if (body.width !== null && body.width !== undefined) {
        assertFiniteOptional(body.width, "width");
      }
      if (body.height !== null && body.height !== undefined) {
        assertFiniteOptional(body.height, "height");
      }
      const resolvedActor = resolveRequestActor(req, body);
      const comment = db.updateComment(commentId, {
        ...body,
        actor: resolvedActor.actor,
        actorType: resolvedActor.actorType,
      });
      if (!comment) throw new HttpError(404, "Comment not found");
      events.broadcast({
        type: "comment:changed",
        pageId: comment.pageId,
        actorType: resolvedActor.actorType,
        reason: "comment",
      });
      const pendingRounds = db
        .listRounds(comment.pageId, { activeOnly: true })
        .filter((r) => r.status === "submitted");
      sendJson(res, 200, { comment, pendingRounds });
      return;
    }
    if (method === "DELETE") {
      const existing = db.getComment(commentId);
      const { actor, actorType } = resolveRequestActor(req);
      const ok = db.deleteComment(commentId, actor, actorType);
      if (!ok) throw new HttpError(404, "Comment not found");
      events.broadcast({ type: "comment:changed", pageId: existing?.pageId });
      sendJson(res, 200, { ok: true });
      return;
    }
  }

  const commentRepliesMatch = pathname.match(/^\/api\/comments\/([^/]+)\/replies$/);
  if (commentRepliesMatch && method === "POST") {
    const commentId = safeDecode(commentRepliesMatch[1]);
    const body = await readJsonBody<{
      body?: string;
      commitSha?: string | null;
      resolve?: boolean;
      attachments?: Array<{ dataBase64: string; filename?: string }>;
      author?: string;
      authorType?: ActorType;
      actor?: string;
      actorType?: ActorType;
    }>(req);
    const trimmedBody = (body.body || "").trim();
    const rawAttachments = Array.isArray(body.attachments) ? body.attachments : [];
    if (!trimmedBody && rawAttachments.length === 0) {
      throw new HttpError(400, "Reply body or at least one image attachment is required");
    }
    const existing = db.getComment(commentId);
    if (!existing) throw new HttpError(404, "Comment not found");
    const savedAttachments = parseAndSaveAttachments(db, rawAttachments);
    const resolvedActor = resolveRequestActor(req, body);

    const result = db.addReply({
      commentId,
      body: trimmedBody,
      commitSha: body.commitSha,
      resolve: body.resolve === true,
      attachments: savedAttachments,
      author: resolvedActor.actor,
      authorType: resolvedActor.actorType,
    });
    if (!result) throw new HttpError(404, "Comment not found");
    events.broadcast({
      type: "comment:changed",
      pageId: result.comment.pageId,
      actorType: resolvedActor.actorType,
      reason: "reply",
    });
    const pendingRounds = db
      .listRounds(result.comment.pageId, { activeOnly: true })
      .filter((r) => r.status === "submitted");
    sendJson(res, 201, { ...result, pendingRounds });
    return;
  }

  const replyMatch = pathname.match(/^\/api\/replies\/([^/]+)$/);
  if (replyMatch) {
    const replyId = safeDecode(replyMatch[1]);
    if (method === "PATCH") {
      const body = await readJsonBody<{ body?: string; actor?: string; actorType?: ActorType }>(req);
      if (!body.body?.trim()) throw new HttpError(400, "Reply body is required");
      const resolvedActor = resolveRequestActor(req, body);
      const comment = db.updateReply(replyId, {
        body: body.body,
        actor: resolvedActor.actor,
        actorType: resolvedActor.actorType,
      });
      if (!comment) throw new HttpError(404, "Reply not found");
      events.broadcast({
        type: "comment:changed",
        pageId: comment.pageId,
        actorType: resolvedActor.actorType,
        reason: "reply",
      });
      const pendingRounds = db
        .listRounds(comment.pageId, { activeOnly: true })
        .filter((r) => r.status === "submitted");
      sendJson(res, 200, { comment, pendingRounds });
      return;
    }
    if (method === "DELETE") {
      const { actor, actorType } = resolveRequestActor(req);
      const comment = db.deleteReply(replyId, actor, actorType);
      if (!comment) throw new HttpError(404, "Reply not found");
      events.broadcast({
        type: "comment:changed",
        pageId: comment.pageId,
        actorType,
        reason: "reply",
      });
      const pendingRounds = db
        .listRounds(comment.pageId, { activeOnly: true })
        .filter((r) => r.status === "submitted");
      sendJson(res, 200, { comment, pendingRounds });
      return;
    }
  }

  // ---------- History ----------
  if (method === "GET" && pathname === "/api/history") {
    const projectId = url.searchParams.get("projectId") || undefined;
    const pageId = url.searchParams.get("pageId") || undefined;
    const rawLimit = Number(url.searchParams.get("limit") || 100);
    const limit = Number.isFinite(rawLimit) ? rawLimit : 100;
    const eventsList = db.listHistory({ projectId, pageId, limit });
    sendJson(res, 200, { events: eventsList });
    return;
  }

  // ---------- Uploaded Media Assets ----------
  if ((method === "GET" || method === "HEAD") && pathname.startsWith("/media/")) {
    const rawName = safeDecode(pathname.slice("/media/".length));
    const filename = path.basename(rawName);
    if (!filename || filename === "." || filename === "..") {
      throw new HttpError(404, "Asset not found");
    }
    const filePath = path.join(config.assetsDir, filename);
    if (!isWithinDir(config.assetsDir, filePath) || !fs.existsSync(filePath)) {
      throw new HttpError(404, "Asset not found");
    }
    const stat = fs.statSync(filePath);
    if (!stat.isFile()) {
      throw new HttpError(404, "Asset not found");
    }
    const { mimeType } = inferMimeAndExt(filename);
    const headers: Record<string, string | number> = {
      "Content-Type": mimeType,
      "Cache-Control": "public, max-age=31536000, immutable",
      "X-Content-Type-Options": "nosniff",
      "Cross-Origin-Resource-Policy": "same-origin",
    };
    if (mimeType === "image/svg+xml") {
      headers["Content-Security-Policy"] = "default-src 'none'; style-src 'unsafe-inline'; sandbox";
    }
    const width = Number(url.searchParams.get("preview"));
    if (width) {
      const preview = await getPreview(config.homeDir, filePath, mimeType, stat.size, width);
      if (res.destroyed) return;
      if (preview) {
        headers["Content-Type"] = "image/webp";
        streamMediaFile(req, res, preview, fs.statSync(preview).size, headers);
        return;
      }
      // Share the original's browser cache when encoding is unavailable or saves no bytes.
      res.writeHead(302, { Location: `/media/${encodeURIComponent(filename)}`, "Cache-Control": "private, max-age=300" });
      res.end();
      return;
    }
    streamMediaFile(req, res, filePath, stat.size, headers);
    return;
  }

  // ---------- Static Frontend SPA ----------
  if (method === "GET" && !pathname.startsWith("/api/")) {
    const relPath = pathname === "/" ? "index.html" : pathname.replace(/^\/+/, "");
    const candidate = path.resolve(webDistDir, relPath);
    if (isWithinDir(webDistDir, candidate) && fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
      const ext = path.extname(candidate).toLowerCase();
      const headers: Record<string, string | number> = {
        "Content-Type": STATIC_MIME[ext] || "application/octet-stream",
        "Cache-Control": ext === ".html" ? "no-cache" : "public, max-age=3600",
        "X-Content-Type-Options": "nosniff",
      };
      if (ext === ".html") {
        headers["X-Frame-Options"] = "SAMEORIGIN";
        headers["Content-Security-Policy"] = "frame-ancestors 'self'";
        headers["Referrer-Policy"] = "no-referrer";
      }
      streamFile(res, candidate, headers);
      return;
    }

    const indexPath = path.join(webDistDir, "index.html");
    if (fs.existsSync(indexPath) && fs.statSync(indexPath).isFile()) {
      streamFile(res, indexPath, {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-cache",
        "X-Content-Type-Options": "nosniff",
        "X-Frame-Options": "SAMEORIGIN",
        "Content-Security-Policy": "frame-ancestors 'self'",
        "Referrer-Policy": "no-referrer",
      });
      return;
    }

    res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8" });
    res.end("Pinboard server running. Build the web UI with `pnpm build` first.");
    return;
  }

  throw new HttpError(404, `Route not found: ${method} ${pathname}`);
}
