import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { ServerBatchRequest, ServerBatchTarget } from "../server/batch.js";
import { getBaseUrl, getConfig, type PinboardConfig } from "../server/config.js";
import { parseImageMetadata } from "../server/image-meta.js";
import type {
  ActorType,
  BulkOperationError,
  CanvasItem,
  CommentOutcome,
  CommentThread,
  CommentVerification,
  HistoryEvent,
  Page,
  PageDetail,
  Project,
  RevisionRound,
  RoundCheckReport,
  Section,
  SectionOverflowReport,
  ServerEvent,
  WorkspaceTree,
} from "../shared/types.js";
import { buildPagePath, computeDisplaySize, slugify } from "../shared/utils.js";
import { PINBOARD_VERSION } from "../shared/version.js";
import { getActor, getBool, getStr, getStrList, type ParsedArgs, parseArgs } from "./args.js";
import {
  apiRequest,
  checkHealth,
  ensureServerRunning,
  isMatchingInstance,
  resolvePublicBaseUrl,
  setCachedServerPublicUrl,
  stopServer,
} from "./client.js";
import {
  branchToPageSlug,
  detectRepoContext,
  findMatchingProjectInTree,
  isFeatureBranch,
  parsePinboardUrl,
  readWorktreeBinding,
  writeWorktreeBinding,
} from "./git-context.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MAX_UPLOAD_BODY_BYTES = 80 * 1024 * 1024; // Must match MAX_BODY_BYTES in src/server/http.ts

function estimateEncodedUploadBytes(rawByteSize: number, envelopeBytes = 2048): number {
  return Math.ceil(rawByteSize / 3) * 4 + envelopeBytes;
}

function buildUploadPayload(
  abs: string,
  dataBase64: string,
  opts: {
    title?: string;
    caption?: string | null;
    sourcePath?: string | null;
    badge?: string | null;
    pairGroup?: string | null;
    slotKey?: string;
    replaceItemId?: string;
    sectionTitle?: string | null;
    layout?: string;
    revisionLabel?: string;
    commitSha?: string | null;
    seedIfEmpty?: boolean;
    fitSection?: boolean;
    x?: number;
    y?: number;
    width?: number;
    height?: number;
    actor: string;
    actorType: ActorType;
  }
) {
  return {
    dataBase64,
    filename: path.basename(abs),
    title: opts.title ?? (opts.slotKey || opts.replaceItemId ? undefined : path.basename(abs, path.extname(abs))),
    ...(opts.caption !== undefined ? { caption: opts.caption } : {}),
    ...(opts.sourcePath !== undefined ? { sourcePath: opts.sourcePath } : {}),
    ...(opts.badge !== undefined ? { badge: opts.badge } : {}),
    ...(opts.pairGroup !== undefined ? { pairGroup: opts.pairGroup } : {}),
    slotKey: opts.slotKey ?? null,
    replaceItemId: opts.replaceItemId ?? null,
    ...(opts.sectionTitle !== undefined ? { sectionTitle: opts.sectionTitle } : {}),
    layout: opts.layout || "column",
    revisionLabel: opts.revisionLabel ?? null,
    commitSha: opts.commitSha ?? null,
    seedIfEmpty: opts.seedIfEmpty ?? false,
    fitSection: opts.fitSection,
    x: opts.x,
    y: opts.y,
    width: opts.width,
    height: opts.height,
    actor: opts.actor,
    actorType: opts.actorType,
  };
}

function validateImageFilesUpFront(
  filePaths: string[],
  flags?: ParsedArgs["flags"],
  opts?: { beforeFile?: string }
): void {
  const errors: string[] = [];
  const { actor, actorType } = flags ? getActor(flags) : { actor: "AI", actorType: "ai" as ActorType };
  const beforeFile = opts?.beforeFile;
  const multi = !beforeFile && filePaths.length > 1;
  const layout = flags ? getStr(flags, "layout") || (beforeFile ? "compare" : "column") : "column";
  const resolvedCommit = flags
    ? getStr(flags, "commit") || detectRepoContext().commitSha || "0".repeat(40)
    : null;

  if (beforeFile && flags) {
    const afterFile = filePaths[0];
    const beforeAbs = path.resolve(beforeFile);
    const afterAbs = path.resolve(afterFile);
    const baseTitle = getStr(flags, "title") || path.basename(afterAbs, path.extname(afterAbs));
    const slotKey = getStr(flags, "slot")?.trim();
    const shared = {
      title: baseTitle,
      caption: getStr(flags, "caption"),
      sourcePath: getStr(flags, "source-path"),
      badge: getStr(flags, "badge"),
      pairGroup: getStr(flags, "group"),
      slotKey,
      sectionTitle: getStr(flags, "section"),
      layout,
      actor,
      actorType,
    };

    const validateOne = (
      abs: string,
      makePayload: (meta: { width: number; height: number } | null) => Record<string, unknown>
    ) => {
      if (!fs.existsSync(abs)) {
        errors.push(`File not found: ${abs}`);
        return;
      }
      try {
        const stat = fs.statSync(abs);
        if (Math.ceil(stat.size / 3) * 4 >= MAX_UPLOAD_BODY_BYTES) {
          errors.push(
            `File "${path.basename(abs)}" encoded upload payload (~${((Math.ceil(stat.size / 3) * 4) / (1024 * 1024)).toFixed(1)} MiB) exceeds the server's 80 MiB JSON upload limit.`
          );
          return;
        }
        const buf = fs.readFileSync(abs);
        const meta = parseImageMetadata(buf, path.basename(abs));
        const envelopeBytes = Buffer.byteLength(JSON.stringify(makePayload(meta)));
        const encodedBytes = estimateEncodedUploadBytes(stat.size, envelopeBytes);
        if (encodedBytes > MAX_UPLOAD_BODY_BYTES) {
          errors.push(
            `File "${path.basename(abs)}" encoded upload payload (~${(encodedBytes / (1024 * 1024)).toFixed(1)} MiB) exceeds the server's 80 MiB JSON upload limit.`
          );
        }
      } catch (err) {
        errors.push(err instanceof Error ? err.message : `Invalid media file: ${abs}`);
      }
    };

    validateOne(beforeAbs, () =>
      buildUploadPayload(beforeAbs, "", {
        ...shared,
        revisionLabel: getStr(flags, "before-label") || "Before",
        commitSha: getStr(flags, "before-commit") || null,
        seedIfEmpty: Boolean(slotKey),
      })
    );
    validateOne(afterAbs, (meta) => {
      const display = meta ? computeDisplaySize(meta.width, meta.height) : undefined;
      return buildUploadPayload(afterAbs, "", {
        ...shared,
        replaceItemId: "item_000000000000",
        revisionLabel: getStr(flags, "revision-label") || "After",
        commitSha: resolvedCommit,
        ...(display ? { width: display.width, height: display.height } : {}),
      });
    });

    if (errors.length > 0) {
      throw new Error(`Upload aborted before modifying Pinboard:\n- ${errors.join("\n- ")}`);
    }
    return;
  }

  for (const fp of filePaths) {
    const abs = path.resolve(fp);
    if (!fs.existsSync(abs)) {
      errors.push(`File not found: ${abs}`);
      continue;
    }
    try {
      const stat = fs.statSync(abs);
      const envelopeBytes = flags
        ? Buffer.byteLength(
            JSON.stringify(
              buildUploadPayload(abs, "", {
                title: !multi ? getStr(flags, "title") : undefined,
                caption: getStr(flags, "caption"),
                sourcePath: getStr(flags, "source-path"),
                badge: getStr(flags, "badge"),
                pairGroup: getStr(flags, "group"),
                slotKey: !multi ? getStr(flags, "slot") : undefined,
                replaceItemId: !multi ? getStr(flags, "replace") : undefined,
                sectionTitle: getStr(flags, "section"),
                layout,
                revisionLabel: getStr(flags, "revision-label"),
                commitSha: resolvedCommit,
                actor,
                actorType,
              })
            )
          )
        : 2048;
      const encodedBytes = estimateEncodedUploadBytes(stat.size, envelopeBytes);
      if (encodedBytes > MAX_UPLOAD_BODY_BYTES) {
        errors.push(
          `File "${path.basename(abs)}" encoded upload payload (~${(encodedBytes / (1024 * 1024)).toFixed(1)} MiB) exceeds the server's 80 MiB JSON upload limit.`
        );
        continue;
      }
      const buf = fs.readFileSync(abs);
      parseImageMetadata(buf, path.basename(abs));
    } catch (err) {
      errors.push(err instanceof Error ? err.message : `Invalid media file: ${abs}`);
    }
  }
  if (errors.length > 0) {
    throw new Error(`Upload aborted before modifying Pinboard:\n- ${errors.join("\n- ")}`);
  }
}

function buildPageUrl(
  config: PinboardConfig,
  project: Project,
  page: Page,
  query?: Record<string, string>,
  opts?: { local?: boolean }
): string {
  const base = opts?.local ? getBaseUrl(config) : resolvePublicBaseUrl(config);
  const url = new URL(`${base}${buildPagePath(project.slug, page.path)}`);
  if (query) {
    for (const [k, v] of Object.entries(query)) {
      if (v) url.searchParams.set(k, v);
    }
  }
  return url.toString();
}

interface CanonicalPageTarget {
  cleaned: string;
  parentPath: string | null;
  leafSlug: string;
  canonicalPath: string;
}

function normalizeParentPathSegments(rawParent: string): string {
  const parts = rawParent
    .trim()
    .replace(/^\/+|\/+$/g, "")
    .split("/")
    .map((s) => s.trim())
    .filter(Boolean);
  if (parts.length === 1 && parts[0].startsWith("page_")) {
    return parts[0];
  }
  return parts.map((s) => slugify(s)).join("/");
}

function parseCanonicalPageTarget(pageInput: string, parentInput?: string | null): CanonicalPageTarget {
  const cleaned = pageInput.trim().replace(/^\/+|\/+$/g, "");
  const cleanedParent = parentInput ? normalizeParentPathSegments(parentInput) : "";
  if (cleanedParent) {
    const leafSlug = slugify(cleaned.replace(/\//g, "-"));
    return {
      cleaned,
      parentPath: cleanedParent,
      leafSlug,
      canonicalPath: `${cleanedParent}/${leafSlug}`,
    };
  }
  if (cleaned.includes("/")) {
    const parts = cleaned.split("/").map((s) => s.trim()).filter(Boolean);
    const parentPath = normalizeParentPathSegments(parts.slice(0, -1).join("/"));
    const leafSlug = slugify(parts[parts.length - 1]);
    return {
      cleaned,
      parentPath,
      leafSlug,
      canonicalPath: `${parentPath}/${leafSlug}`,
    };
  }
  const leafSlug = slugify(cleaned);
  return {
    cleaned,
    parentPath: null,
    leafSlug,
    canonicalPath: leafSlug,
  };
}

function findMatchingPageInProject(
  pages: Page[],
  target: CanonicalPageTarget,
  opts?: { strictPath?: boolean }
): Page | undefined {
  if (target.parentPath) {
    const parentCleaned = target.parentPath;
    const parentSlugPath = parentCleaned
      .split("/")
      .map((s) => slugify(s))
      .join("/");
    const parentPage =
      pages.find((p) => p.id === parentCleaned) ||
      pages.find((p) => p.path === parentSlugPath);
    if (!parentPage) return undefined;
    return pages.find((p) => p.parentId === parentPage.id && p.slug === target.leafSlug);
  }
  const exact =
    pages.find((p) => p.id === target.cleaned) ||
    pages.find((p) => p.path === target.canonicalPath) ||
    pages.find((p) => p.parentId === null && p.slug === target.leafSlug);
  if (exact || opts?.strictPath) return exact;
  const fallbackMatches = pages.filter((p) => p.slug === target.cleaned || p.slug === target.leafSlug);
  if (fallbackMatches.length > 1) {
    throw new Error(
      `Ambiguous --page "${target.cleaned}": matches multiple nested pages (${fallbackMatches.map((p) => p.path).join(", ")}). Pass the full path or --parent.`
    );
  }
  return fallbackMatches[0];
}

async function validateUrlPageIdConflicts(
  config: PinboardConfig,
  detail: PageDetail,
  flags: ParsedArgs["flags"]
): Promise<void> {
  const flagProject = getStr(flags, "project")?.trim() || undefined;
  const flagPage = getStr(flags, "page")?.trim() || undefined;
  const flagParent = getStr(flags, "parent")?.trim() || undefined;
  const flagRepoPath = getStr(flags, "repo-path")?.trim() || undefined;

  if (!flagProject && !flagPage && !flagParent && !flagRepoPath) return;

  const ws = await apiRequest<WorkspaceTree>(config, "/api/workspace");

  if (flagProject || flagRepoPath) {
    if (flagProject) {
      const explicitSlug = slugify(flagProject);
      const matched =
        ws.projects.find((p) => p.id === flagProject) ||
        ws.projects.find((p) => p.slug === flagProject) ||
        ws.projects.find((p) => p.slug === explicitSlug);
      if (
        (matched && matched.id !== detail.project.id) ||
        (!matched && flagProject !== detail.project.id && flagProject !== detail.project.slug && explicitSlug !== detail.project.slug)
      ) {
        throw new Error(
          `Conflicting targets: --project "${flagProject}" does not match --url project "${detail.project.slug}" (${detail.project.id})`
        );
      }
    }
    if (flagRepoPath) {
      const resolvedRepo = path.resolve(flagRepoPath);
      if (detail.project.repoPath && path.resolve(detail.project.repoPath) !== resolvedRepo) {
        throw new Error(
          `Conflicting targets: --repo-path "${resolvedRepo}" does not match --url project repo "${detail.project.repoPath}"`
        );
      }
      const byRepo = ws.projects.find((p) => p.repoPath && path.resolve(p.repoPath) === resolvedRepo);
      if (byRepo && byRepo.id !== detail.project.id) {
        throw new Error(
          `Conflicting targets: --repo-path "${resolvedRepo}" belongs to project "${byRepo.slug}" (${byRepo.id}), not --url project "${detail.project.slug}" (${detail.project.id})`
        );
      }
    }
  }

  if (flagPage || flagParent) {
    const target = parseCanonicalPageTarget(flagPage || "", flagParent);
    const projInTree = ws.projects.find((p) => p.id === detail.project.id);
    if (projInTree) {
      const resolvedByFlag = findMatchingPageInProject(projInTree.pages, target, { strictPath: true });
      if (resolvedByFlag && resolvedByFlag.id !== detail.page.id) {
        throw new Error(
          `Conflicting targets: --page "${flagParent ? `${flagParent}/${flagPage || ""}` : flagPage}" (${resolvedByFlag.id}) does not match --url page "${detail.page.path}" (${detail.page.id})`
        );
      }
    }
    const canonicalSlugPath = target.parentPath
      ? `${target.parentPath.split("/").map((s) => slugify(s)).join("/")}/${target.leafSlug}`
      : target.canonicalPath;
    const pageMatches =
      (target.parentPath === null && target.cleaned === detail.page.id) ||
      target.canonicalPath === detail.page.path ||
      canonicalSlugPath === detail.page.path ||
      (target.parentPath === null && detail.page.parentId === null && target.leafSlug === detail.page.slug);
    if (!pageMatches) {
      throw new Error(
        `Conflicting targets: --page "${flagParent ? `${flagParent}/${flagPage || ""}` : flagPage}" does not match --url page "${detail.page.path}" (${detail.page.id})`
      );
    }
  }
}

function validateUrlPageConflict(
  projectPages: Page[],
  flagPage: string | undefined,
  flagParent: string | undefined,
  urlPage: string | undefined
): void {
  if (!urlPage || (!flagPage && !flagParent)) return;
  const urlTarget = parseCanonicalPageTarget(urlPage);
  const flagTarget = parseCanonicalPageTarget(flagPage || urlPage, flagParent);
  if (flagTarget.canonicalPath !== urlTarget.canonicalPath) {
    throw new Error(
      `Conflicting targets: --page/--parent "${flagTarget.canonicalPath}" does not match --url page "${urlTarget.canonicalPath}"`
    );
  }
  const byUrl = findMatchingPageInProject(projectPages, urlTarget, { strictPath: true });
  const byFlag = findMatchingPageInProject(projectPages, flagTarget, { strictPath: true });
  if (byUrl && byFlag && byUrl.id !== byFlag.id) {
    throw new Error(
      `Conflicting targets: --page "${flagPage}" (${byFlag.id}) does not match --url page "${urlPage}" (${byUrl.id})`
    );
  }
  if (Boolean(byUrl) !== Boolean(byFlag)) {
    throw new Error(
      `Conflicting targets: --page "${flagPage || ""}" does not resolve to the same page as --url page "${urlPage}"`
    );
  }
}

function validateUrlProjectConflict(
  ws: WorkspaceTree,
  flagProject: string | undefined,
  urlProject: string | undefined
): void {
  if (!flagProject || !urlProject) return;
  const fTrim = flagProject.trim();
  const uTrim = urlProject.trim();
  const fSlug = slugify(fTrim);
  const uSlug = slugify(uTrim);
  const byFlag =
    ws.projects.find((p) => p.id === fTrim) ||
    ws.projects.find((p) => p.slug === fTrim) ||
    ws.projects.find((p) => p.slug === fSlug);
  const byUrl =
    ws.projects.find((p) => p.id === uTrim) ||
    ws.projects.find((p) => p.slug === uTrim) ||
    ws.projects.find((p) => p.slug === uSlug);
  if (byFlag && byUrl) {
    if (byFlag.id !== byUrl.id) {
      throw new Error(
        `Conflicting targets: --project "${fTrim}" (${byFlag.id}) does not match --url project "${uTrim}" (${byUrl.id})`
      );
    }
    return;
  }
  if (byFlag && !byUrl) {
    if (byFlag.id !== uTrim && byFlag.slug !== uSlug) {
      throw new Error(`Conflicting targets: --project "${fTrim}" does not match --url project "${uTrim}"`);
    }
    return;
  }
  if (!byFlag && byUrl) {
    if (byUrl.id !== fTrim && byUrl.slug !== fSlug) {
      throw new Error(`Conflicting targets: --project "${fTrim}" does not match --url project "${uTrim}"`);
    }
    return;
  }
  if (fSlug !== uSlug) {
    throw new Error(`Conflicting targets: --project "${fTrim}" does not match --url project "${uTrim}"`);
  }
}

function validateProjectRepoConflict(
  ws: WorkspaceTree,
  explicitProject: string | undefined,
  flagRepoPath: string | undefined
): void {
  if (!explicitProject || !flagRepoPath) return;
  const explicitTrimmed = explicitProject.trim();
  const resolvedRepo = path.resolve(flagRepoPath.trim());
  const explicitSlug = slugify(explicitTrimmed);
  const byRepo = ws.projects.find((p) => p.repoPath && path.resolve(p.repoPath) === resolvedRepo);
  const byProject =
    ws.projects.find((p) => p.id === explicitTrimmed) ||
    ws.projects.find((p) => p.slug === explicitTrimmed) ||
    ws.projects.find((p) => p.slug === explicitSlug);

  if (byProject && byRepo && byProject.id !== byRepo.id) {
    throw new Error(
      `Conflicting targets: --project "${explicitTrimmed}" (${byProject.id}) does not match --repo-path "${resolvedRepo}" (project "${byRepo.slug}", ${byRepo.id})`
    );
  }
  if (byProject?.repoPath && path.resolve(byProject.repoPath) !== resolvedRepo) {
    throw new Error(
      `Conflicting targets: --project "${explicitTrimmed}" belongs to repo "${byProject.repoPath}", not --repo-path "${resolvedRepo}"`
    );
  }
  if (byRepo && byRepo.id !== explicitTrimmed && byRepo.slug !== explicitSlug) {
    throw new Error(
      `Conflicting targets: --repo-path "${resolvedRepo}" belongs to project "${byRepo.slug}", not --project "${explicitTrimmed}"`
    );
  }
}

async function ensureProjectAndPage(
  config: PinboardConfig,
  flags: ParsedArgs["flags"],
  opts?: { requirePage?: boolean; bindWorktree?: boolean }
): Promise<{ project: Project; page?: Page; autoCommitSha: string | null; commitBinding: () => void }> {
  const ctx = detectRepoContext();
  const binding = readWorktreeBinding(ctx);
  const rawUrl = getStr(flags, "url");
  const urlParsed = rawUrl ? parsePinboardUrl(rawUrl) : {};

  if (urlParsed.pageId) {
    const detail = await apiRequest<PageDetail>(config, `/api/pages/${encodeURIComponent(urlParsed.pageId)}`);
    await validateUrlPageIdConflicts(config, detail, flags);
    const matchesCurrent =
      Boolean(detail.project.repoPath) &&
      path.resolve(detail.project.repoPath!) === path.resolve(ctx.repoPath);
    return {
      project: detail.project,
      page: detail.page,
      autoCommitSha: matchesCurrent ? ctx.commitSha : null,
      commitBinding: () => {},
    };
  }

  const flagProject = getStr(flags, "project")?.trim() || undefined;
  const flagPage = getStr(flags, "page")?.trim() || undefined;
  const flagParent = getStr(flags, "parent")?.trim() || undefined;
  const flagRepoPath = getStr(flags, "repo-path")?.trim() || undefined;
  if (urlParsed.page && (flagPage || flagParent)) {
    const urlTarget = parseCanonicalPageTarget(urlParsed.page);
    const flagTarget = parseCanonicalPageTarget(flagPage || urlParsed.page, flagParent);
    if (flagTarget.canonicalPath !== urlTarget.canonicalPath) {
      throw new Error(
        `Conflicting targets: --page/--parent "${flagTarget.canonicalPath}" does not match --url page "${urlTarget.canonicalPath}"`
      );
    }
  }

  const explicitProject = flagProject || urlParsed.project;
  if ((flagProject && urlParsed.project) || (explicitProject && flagRepoPath) || (urlParsed.page && (flagPage || flagParent))) {
    const ws = await apiRequest<WorkspaceTree>(config, "/api/workspace");
    validateUrlProjectConflict(ws, flagProject, urlParsed.project);
    validateProjectRepoConflict(ws, explicitProject, flagRepoPath);
    if (urlParsed.page && (flagPage || flagParent)) {
      const proj = findMatchingProjectInTree(ws, ctx, explicitProject);
      if (proj) {
        validateUrlPageConflict(proj.pages, flagPage, flagParent, urlParsed.page);
      }
    }
  }

  const projectInput = explicitProject || (!flagPage && binding?.project) || undefined;
  // IMPORTANT: When the caller passes an explicit --url or --project (without --repo-path),
  // NEVER attach the current working directory's repoPath — otherwise a same-basename local repo
  // (e.g. client-b/dashboard) would hijack writes targeting client-a/dashboard's explicit URL!
  const rawRepoPath = flagRepoPath || (!explicitProject ? ctx.repoPath : undefined);
  const repoPath = rawRepoPath ? path.resolve(rawRepoPath) : undefined;
  const { actor, actorType } = getActor(flags);

  const { project } = await apiRequest<{ project: Project }>(config, "/api/projects", {
    method: "POST",
    body: JSON.stringify({
      name: projectInput || ctx.name,
      slug: projectInput || undefined,
      repoPath,
      actor,
      actorType,
    }),
  });

  let pageInput = flagPage || urlParsed.page;
  let pageTitleFallback: string | undefined;
  if (!pageInput && opts?.requirePage) {
    if (rawUrl) {
      throw new Error(`Pinboard URL "${rawUrl}" is missing a page segment (expected /p/<project>/<page>)`);
    }
    if (binding && binding.project === project.slug) {
      pageInput = binding.page;
    } else if (isFeatureBranch(ctx.branch)) {
      pageInput = branchToPageSlug(ctx.branch);
      pageTitleFallback = ctx.branch;
    }
  }

  if (!pageInput) {
    if (opts?.requirePage) {
      throw new Error(
        "Missing --page <slug> (pass --page <name>, --url <pinboard-url>, or run from a feature branch/bound worktree)"
      );
    }
    return { project, autoCommitSha: null, commitBinding: () => {} };
  }

  const target = parseCanonicalPageTarget(pageInput, getStr(flags, "parent"));
  const pageTitle =
    getStr(flags, "page-title") ||
    pageTitleFallback ||
    target.leafSlug
      .replace(/[-_]+/g, " ")
      .replace(/\b\w/g, (c) => c.toUpperCase());

  const { page } = await apiRequest<{ page: Page; project: Project }>(
    config,
    `/api/projects/${encodeURIComponent(project.id)}/pages`,
    {
      method: "POST",
      body: JSON.stringify({
        title: pageTitle,
        slug: target.parentPath ? target.leafSlug : target.cleaned,
        parentPath: target.parentPath,
        description: getStr(flags, "page-description") || null,
        actor,
        actorType,
      }),
    }
  );

  // Bind this worktree to the page ONLY when targeting this repo (not foreign --url) AND ONLY
  // after the caller's operation succeeds so failed CLI commands never redirect subsequent feedback.
  const matchesCurrentRepo =
    !urlParsed.project &&
    ((project.repoPath && path.resolve(project.repoPath) === path.resolve(ctx.repoPath)) ||
      (!project.repoPath && !explicitProject && project.slug === ctx.slug));
  const commitBinding = () => {
    if (opts?.bindWorktree !== false && matchesCurrentRepo) {
      writeWorktreeBinding(ctx, project.slug, page.path);
    }
  };

  return { project, page, autoCommitSha: matchesCurrentRepo ? ctx.commitSha : null, commitBinding };
}

class TargetNotFoundError extends Error {}

/**
 * Read-only lookup for projects/pages — NEVER creates phantom empty projects or pages on typos!
 */
async function resolveExistingProjectAndPage(
  config: PinboardConfig,
  flags: ParsedArgs["flags"],
  opts?: { requirePage?: boolean; strictPath?: boolean }
): Promise<{ project: Project; page?: Page }> {
  const ctx = detectRepoContext();
  const binding = readWorktreeBinding(ctx);
  const rawUrl = getStr(flags, "url");
  const urlParsed = rawUrl ? parsePinboardUrl(rawUrl) : {};

  if (urlParsed.pageId) {
    const detail = await apiRequest<PageDetail>(config, `/api/pages/${encodeURIComponent(urlParsed.pageId)}`);
    await validateUrlPageIdConflicts(config, detail, flags);
    return { project: detail.project, page: detail.page };
  }

  const flagProject = getStr(flags, "project")?.trim() || undefined;
  const flagPage = getStr(flags, "page")?.trim() || undefined;
  const flagParent = getStr(flags, "parent")?.trim() || undefined;
  const flagRepoPath = getStr(flags, "repo-path")?.trim() || undefined;
  if (urlParsed.page && (flagPage || flagParent)) {
    const urlTarget = parseCanonicalPageTarget(urlParsed.page);
    const flagTarget = parseCanonicalPageTarget(flagPage || urlParsed.page, flagParent);
    if (flagTarget.canonicalPath !== urlTarget.canonicalPath) {
      throw new Error(
        `Conflicting targets: --page/--parent "${flagTarget.canonicalPath}" does not match --url page "${urlTarget.canonicalPath}"`
      );
    }
  }

  const explicitProject = flagProject || urlParsed.project;
  const ws = await apiRequest<WorkspaceTree>(config, "/api/workspace");
  validateUrlProjectConflict(ws, flagProject, urlParsed.project);
  validateProjectRepoConflict(ws, explicitProject, flagRepoPath);

  const projectInput = explicitProject || (!flagPage && binding?.project) || undefined;
  const effectiveRepoPath = flagRepoPath || (!explicitProject ? ctx.repoPath : undefined);
  let project: (Project & { pages: Page[] }) | null = null;
  if (effectiveRepoPath) {
    const resolvedRepo = path.resolve(effectiveRepoPath);
    project =
      ws.projects.find((p) => p.repoPath && path.resolve(p.repoPath) === resolvedRepo) || null;
    if (!project) {
      const baseSlug = slugify(projectInput || ctx.name);
      const bySlug =
        (projectInput ? ws.projects.find((p) => p.id === projectInput) : undefined) ||
        (projectInput ? ws.projects.find((p) => p.slug === projectInput) : undefined) ||
        ws.projects.find((p) => p.slug === baseSlug) ||
        null;
      if (bySlug && (!bySlug.repoPath || path.resolve(bySlug.repoPath) === resolvedRepo)) {
        project = bySlug;
      } else if (bySlug?.repoPath && path.resolve(bySlug.repoPath) !== resolvedRepo) {
        const suffix = crypto.createHash("sha256").update(resolvedRepo).digest("hex").slice(0, 6);
        project = ws.projects.find((p) => p.slug === `${baseSlug}-${suffix}`) || null;
      }
    }
  } else {
    project = findMatchingProjectInTree(ws, ctx, projectInput);
  }
  if (!project) {
    throw new TargetNotFoundError(
      explicitProject
        ? `Project not found: ${explicitProject}`
        : `No Pinboard project found for repository "${ctx.name}" (${flagRepoPath || ctx.repoPath}). Pass --project <slug>, --url <url>, or --all.`
    );
  }

  let pageInput = flagPage || urlParsed.page;
  if (!pageInput && opts?.requirePage) {
    if (rawUrl) {
      throw new Error(`Pinboard URL "${rawUrl}" is missing a page segment (expected /p/<project>/<page>)`);
    }
    if (binding && binding.project === project.slug) {
      pageInput = binding.page;
    } else if (isFeatureBranch(ctx.branch)) {
      pageInput = branchToPageSlug(ctx.branch);
    }
  }

  if (!pageInput) {
    if (opts?.requirePage) {
      throw new Error(`Missing --page <slug> for project "${project.slug}".`);
    }
    return { project };
  }

  const target = parseCanonicalPageTarget(pageInput, flagParent);
  validateUrlPageConflict(project.pages, flagPage, flagParent, urlParsed.page);
  const page = findMatchingPageInProject(project.pages, target, {
    strictPath: Boolean(opts?.strictPath || rawUrl),
  });
  if (!page) {
    throw new TargetNotFoundError(`Page not found: ${project.slug}/${target.canonicalPath}`);
  }

  return { project, page };
}

function output(asJson: boolean, data: unknown, humanText: string): void {
  if (asJson) {
    console.log(JSON.stringify(data, null, 2));
  } else {
    console.log(humanText);
  }
}

function installAgentSkills(force: boolean): { linked: string[]; skipped: string[]; sourceDir: string } {
  const candidates = [
    path.resolve(__dirname, "../skills/pinboard"),
    path.resolve(__dirname, "../../skills/pinboard"),
  ];
  const sourceDir = candidates.find((c) => fs.existsSync(path.join(c, "SKILL.md")));
  if (!sourceDir) {
    throw new Error(`Could not locate skills/pinboard/SKILL.md (checked ${candidates.join(", ")})`);
  }

  const home = os.homedir();
  const targets = [
    path.join(home, ".agents", "skills", "pinboard"),
    path.join(home, ".codex", "skills", "pinboard"),
  ];
  if (fs.existsSync(path.join(home, ".claude"))) {
    targets.push(path.join(home, ".claude", "skills", "pinboard"));
  }

  const linked: string[] = [];
  const skipped: string[] = [];
  const resolvedTarget = path.resolve(sourceDir);

  for (const linkPath of targets) {
    fs.mkdirSync(path.dirname(linkPath), { recursive: true });
    let existingStat: fs.Stats | null = null;
    try {
      existingStat = fs.lstatSync(linkPath);
    } catch {
      // does not exist yet
    }

    if (existingStat) {
      if (existingStat.isSymbolicLink()) {
        const curTarget = path.resolve(path.dirname(linkPath), fs.readlinkSync(linkPath));
        if (curTarget === resolvedTarget) {
          linked.push(linkPath);
          continue;
        }
        if (!force) {
          skipped.push(`${linkPath} (already points to ${curTarget})`);
          continue;
        }
        fs.unlinkSync(linkPath);
      } else {
        if (!force) {
          skipped.push(`${linkPath} (already exists as ${existingStat.isDirectory() ? "directory" : "file"})`);
          continue;
        }
        if (existingStat.isDirectory()) {
          fs.rmSync(linkPath, { recursive: true, force: true });
        } else {
          fs.unlinkSync(linkPath);
        }
      }
    }

    fs.symlinkSync(resolvedTarget, linkPath, process.platform === "win32" ? "junction" : undefined);
    linked.push(linkPath);
  }

  return { linked, skipped, sourceDir: resolvedTarget };
}

function formatCommentLines(
  comments: Array<CommentThread & { projectName?: string; pageTitle?: string; url?: string }>,
  opts?: { includePrefix?: boolean }
): string[] {
  const lines: string[] = [];
  for (const c of comments) {
    const hasBox = c.width != null && c.height != null && c.width > 0 && c.height > 0;
    const pixelDesc =
      c.pixelX != null
        ? hasBox && c.pixelWidth != null && c.pixelHeight != null
          ? ` (${c.pixelX},${c.pixelY} ${c.pixelWidth}x${c.pixelHeight}px)`
          : ` (${c.pixelX}x${c.pixelY}px)`
        : "";
    const metaParts: string[] = [];
    if (c.itemSectionTitle) metaParts.push(`section: ${c.itemSectionTitle}`);
    if (c.itemSlotKey) metaParts.push(`slot: ${c.itemSlotKey}`);
    if (c.itemPairGroup) metaParts.push(`group: ${c.itemPairGroup}`);
    if (c.pinnedRevisionVersion && c.currentRevisionVersion && c.isOnCurrentRevision === false) {
      metaParts.push(`pinned v${c.pinnedRevisionVersion}, current v${c.currentRevisionVersion}`);
    }
    const metaDesc = metaParts.length > 0 ? ` [${metaParts.join(" · ")}]` : "";
    const archivedTag = c.itemArchived ? " [ARCHIVED]" : "";
    const loc = c.itemTitle
      ? `${c.itemTitle}${c.itemBadge ? ` [${c.itemBadge}]` : ""}${archivedTag}${metaDesc} @ ${c.x}%, ${c.y}%${
          hasBox ? ` [area ${c.width}%x${c.height}%]` : ""
        }${pixelDesc}`
      : `Canvas @ (${c.x}, ${c.y})`;
    const src = c.itemSourcePath ? ` (${c.itemSourcePath})` : "";
    const commitTag = c.resolvedCommitSha ? ` [${c.resolvedCommitSha.slice(0, 7)}]` : "";
    const everywhereTag = c.appliesEverywhere ? " [APPLIES EVERYWHERE]" : "";
    const aiResolvedTag =
      c.status === "resolved" && c.resolvedByType === "ai" && !c.acceptedAt
        ? " [RESOLVED BY AI]"
        : "";
    const prefix = opts?.includePrefix && c.projectName && c.pageTitle ? `[${c.projectName} / ${c.pageTitle}] ` : "";
    lines.push(`${prefix}#${c.number} [${c.status.toUpperCase()}${commitTag}]${aiResolvedTag}${everywhereTag} (${c.id}) — ${loc}${src}`);
    if (c.body) lines.push(`  ${c.author}: ${c.body}`);
    if (c.currentOutcome) {
      const staleTag = c.currentOutcome.isStale
        ? ` [STALE: ${c.currentOutcome.staleReason || "superseded"}]`
        : "";
      lines.push(
        `  [outcome: ${c.currentOutcome.outcome}${staleTag}] ${c.currentOutcome.author}: ${c.currentOutcome.explanation}`
      );
    }
    if (c.currentVerification) {
      const staleTag = c.currentVerification.isStale
        ? ` [STALE: ${c.currentVerification.staleReason || "superseded"}]`
        : "";
      const checkLabel = c.currentVerification.isIndependent
        ? "independently checked"
        : "self-checked";
      lines.push(
        `  [verification: ${c.currentVerification.verdict} · ${checkLabel}${staleTag}] ${c.currentVerification.author}: ${c.currentVerification.observation}`
      );
    }
    if (c.raisedBefore) {
      lines.push(
        `  [raised before] #${c.raisedBefore.number} on "${c.raisedBefore.pageTitle}" (${c.raisedBefore.id}, ${c.raisedBefore.status}): ${c.raisedBefore.body.slice(0, 80)}`
      );
    }
    if (c.cropFilePath) {
      const b = c.cropBounds;
      const bDesc = b ? ` (${b.x},${b.y} ${b.width}x${b.height}px)` : "";
      lines.push(`  [crop] ${c.cropFilePath}${bDesc}`);
    } else if (c.cropUnavailableReason) {
      const b = c.cropBounds;
      const bDesc = b ? ` (bounds ${b.x},${b.y} ${b.width}x${b.height}px)` : "";
      lines.push(`  [crop unavailable] ${c.cropUnavailableReason}${bDesc}`);
    }
    if (c.afterCropFilePath) {
      lines.push(`  [after crop] ${c.afterCropFilePath}`);
    }
    for (const att of c.attachments || []) {
      lines.push(`  [attachment] ${att.originalName} (${att.naturalWidth}x${att.naturalHeight}) — ${att.filePath}`);
    }
    for (const r of c.replies) {
      const rCommit = r.commitSha ? ` [${r.commitSha.slice(0, 7)}]` : "";
      if (r.body) lines.push(`  ↳ ${r.author}${rCommit}: ${r.body}`);
      for (const att of r.attachments || []) {
        lines.push(`    [attachment] ${att.originalName} (${att.naturalWidth}x${att.naturalHeight}) — ${att.filePath}`);
      }
    }
    if (c.url) lines.push(`  ${c.url}`);
    lines.push("");
  }
  return lines;
}

function printHelp(): void {
  console.log(`Pinboard v${PINBOARD_VERSION} — Local Figma-like visual review canvas for humans & AI agents

Usage:
  pinboard <command> [options] [--home <dir>] [--port <n>] [--json]
  Short flags: -h --help, -v/-V --version, -j --json, -p --project, -g --page, -s --section, -t --title, -m --body
  Aliases: help and version for --help and --version, singular or plural command groups, sheets for sheet
  Use create for project/page/section ensure or note/comments add.
  Attribution: --author <name> (or --actor), --actor-type ai|human
  IDs: --id <id> can replace a positional item, comment, or complete/cancel round ID

Server & Browser:
  pinboard status                         Show local server status & URL
  pinboard context [--json]               Show detected repo, worktree, branch & bound page
  pinboard start                          Start background Pinboard server (alias: ensure)
  pinboard stop                           Stop background Pinboard server
  pinboard open [--project p --page pg | --url <url>]
  pinboard --version                      Print Pinboard CLI version
  pinboard config get [public-url]        Show configured and effective URLs (alias: list)
  pinboard config set public-url <url>
  pinboard config unset public-url        Clear the shared URL (aliases: delete, clear)

Projects, Pages & Sections:
  pinboard project list [--json]
  pinboard project ensure [--project <name>] [--repo-path <path>] [--json]
  pinboard page list [--project <p>] [--archived | --include-archived] [--json]
  pinboard page ensure --page <path> [--project <p>] [--parent <parent>] [--page-title <t>] [--page-description <text>] [--json]
  pinboard page archive (<pageId|slug> | --page <path>) [--project <p>]
  pinboard page restore (<pageId|slug> | --page <path>) [--slug <new-slug>] [--project <p>]
  pinboard page delete (<pageId|slug> | --page <path>) [--project <p>] [--permanent]
    Delete archives by default. Only archived pages can be permanently deleted.
  pinboard page auto-layout --page <path> [--project <p>] [--json]
  pinboard section ensure --page <path> --title <name> [--description <text>] [--color <#hex>] [--project <p>] [--json]

Uploading Visuals & Notes (auto-starts server):
  pinboard upload <file...> --page <path> [options]
    --project <name>          Project/repo name (auto-detected from git repo if omitted)
    --page <slug-or-path>     Page or nested subpage path (e.g. "redesign/admin-panel")
    --parent <parent-path>    Optional parent page path
    --section <name>          Group inside a titled Figma-style section
    --title <label>           Display title for the visual
    --caption <text>          Caption shown below the image
    --source-path <rel>       Repo-relative file path for reference
    --badge <tag>             Badge pill (e.g. DESKTOP, MOBILE, EMPTY, ERROR, VIDEO, GIF)
    --before <file>           Upload a consolidated Before (v1) + After (v2) card (pass After as positional file)
    --before-commit <sha>     Git commit SHA for the --before image
    --before-label <text>     Custom revision label for the --before image (default: "Before")
    --group <key>             Place related visuals side-by-side horizontally on the same row
    --slot <key>              Stable slot key — re-uploading adds v2/v3 onto the same card!
    --replace <itemId>        Add a new revision onto an existing item ID
    --revision-label <text>   Label for this revision (e.g. "Fixed spacing")
    --commit <sha>            Git commit SHA for this revision (auto-detected from HEAD)
    --layout <mode>           column | row | grid | compare (default: column)
    --author <name>           Actor name (default: "AI" or $PINBOARD_ACTOR)
    --json                    Structured JSON output

  pinboard batch [preview] [--manifest] <file.json | -> [--dry-run | --preview] [--fit-sections] [--project <p>] [--page <pg>] [--json]
    [--commit <sha>] [--archive-slot <slot>] [--archive-omitted] [--archive-reason <text>]
    Upload or preview a full organized review board (notes, columns, sections, pairs, shared references, archives) in one command.

  pinboard note add --page <path> [--title <t>] --body <text> [--project <p>] [--section <s>] [--slot <k>] [--color <#hex>]
  pinboard item archive (<itemId> | --slot <k> --page <path>) [--reason <text>] [--json]
  pinboard item unarchive (<itemId> | --slot <k> --page <path>) [--json]

Comments & Feedback Loop:
  pinboard comments list [--page <slug> | --url <url>] [--round <roundId>] [--project <p>] [--item <id>] [--all] [--status open|resolved|all] [--json]
  pinboard comments watch [--page <slug> | --url <url>] [--project <p>] [--timeout 30m] [--author <name>] [--json]
  pinboard comments add --page <slug> [--item <id>] [--x <n> --y <n>] [--width <n> --height <n>] [--body <text>] [--attach <img> ...] [--author <name>]
    [--applies-everywhere] [--raised-before <earlierCommentId>]
  pinboard comments link <commentId> (--raised-before <earlierCommentId> | --unlink)
  pinboard comments outcomes --manifest <file.json | -> [--page <slug>] [--commit <sha>] [--dry-run] [--json]
  pinboard comments verify --manifest <file.json | -> [--page <slug>] [--commit <sha>] [--resolve] [--dry-run] [--json]
  pinboard comments sheet [<roundId> | --round <roundId> | --page <slug> | --url <url>] [--status open|resolved|all] [--out-dir <dir>] [--max-per-sheet <n>]
  pinboard comments reply <commentId> [--body <text>] [--attach <img> ...] [--commit <sha>] [--author <name>] [--resolve]
  pinboard comments resolve <commentId> [--commit <sha>] [--author <name>]
  pinboard comments reopen <commentId> [--author <name>]
  pinboard comments edit <commentId> --body <text> [--author <name>]
  pinboard comments delete <commentId> [--author <name>]

Revision Rounds:
  pinboard rounds list [--page <slug> | --url <url>] [--active] [--json]
  pinboard rounds submit [--page <slug> | --url <url>] [--author <name>] [--json]
  pinboard rounds claim [--page <slug> | --url <url>] [--author <name>] [--json]
  pinboard rounds check [<roundId> | --round <roundId> | --page <slug> | --url <url>] [--json]
  pinboard rounds sheet [<roundId> | --round <roundId> | --page <slug> | --url <url>] [--status open|resolved|all] [--out-dir <dir>] [--max-per-sheet <n>]
  pinboard rounds complete <roundId> [--author <name>] [--json]
  pinboard rounds cancel <roundId> [--author <name>] [--json]

History, Export & Skills:
  pinboard history [--project <p>] [--page <pg> | --url <url>] [--limit 50] [--json]
  pinboard export --page <path> [--project <p>] [--format markdown|json]
  pinboard install-skills [--force]       Link SKILL.md into Antigravity, Codex, and Claude Code
`);
}

interface BatchSectionInput {
  title: string;
  description?: string;
  color?: string;
  column?: number;
  columnOrder?: number;
}

interface BatchItemInput {
  file?: string;
  beforeFile?: string;
  afterFile?: string;
  refSlotKey?: string;
  refSection?: string;
  title: string;
  caption?: string;
  sourcePath?: string;
  section?: string;
  badge?: string;
  group?: string;
  slotKey?: string;
  revisionLabel?: string;
  commitSha?: string;
  beforeCommitSha?: string;
  x?: number;
  y?: number;
  width?: number;
  height?: number;
}

interface BatchArchiveEntry {
  slotKey: string;
  reason?: string;
}

interface BatchManifest {
  project?: string;
  repoPath?: string;
  page?: string;
  pageTitle?: string;
  parent?: string;
  pageDescription?: string;
  author?: string;
  commitSha?: string;
  autoLayout?: boolean;
  fitSections?: boolean;
  archiveOmitted?: boolean;
  columns?: Array<string[] | { sections: string[] }>;
  notes?: Array<{
    title: string;
    body: string;
    section?: string;
    slotKey?: string;
    color?: string;
  }>;
  sections?: BatchSectionInput[];
  items?: BatchItemInput[];
  archiveSlots?: Array<string | BatchArchiveEntry>;
}

interface LocalFileInfo {
  absPath: string;
  contentHash: string;
  width: number;
  height: number;
  mimeType: string;
  byteSize: number;
}

interface ValidatedBatch {
  manifest: BatchManifest;
  files: string[];
  fileInfoByPath: Map<string, LocalFileInfo>;
  normalizedColumns: string[][] | undefined;
  normalizedArchiveSlots: BatchArchiveEntry[];
}

function validateBatchManifest(
  raw: unknown,
  baseDir: string,
  cliFlags: ParsedArgs["flags"] = {}
): ValidatedBatch {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("Invalid batch manifest: root must be a JSON object.");
  }
  const manifest = raw as BatchManifest;
  const errors: string[] = [];
  const files: string[] = [];
  const seenSlots = new Set<string>();
  const normalizedArchiveSlots: BatchArchiveEntry[] = [];
  let normalizedColumns: string[][] | undefined;

  const manifestRecord = raw as Record<string, unknown>;
  for (const field of ["project", "repoPath", "page", "pageTitle", "parent", "author", "commitSha"] as const) {
    const val = manifestRecord[field];
    if (val !== undefined && (typeof val !== "string" || !val.trim())) {
      errors.push(`Manifest "${field}" must be a non-empty string.`);
    }
  }
  if (
    manifestRecord.pageDescription !== undefined &&
    manifestRecord.pageDescription !== null &&
    typeof manifestRecord.pageDescription !== "string"
  ) {
    errors.push('Manifest "pageDescription" must be a string.');
  }

  if (manifest.autoLayout !== undefined && typeof manifest.autoLayout !== "boolean") {
    errors.push('Manifest "autoLayout" must be a boolean (true or false).');
  }
  if (manifest.fitSections !== undefined && typeof manifest.fitSections !== "boolean") {
    errors.push('Manifest "fitSections" must be a boolean (true or false).');
  }
  if (manifest.archiveOmitted !== undefined && typeof manifest.archiveOmitted !== "boolean") {
    errors.push('Manifest "archiveOmitted" must be a boolean (true or false).');
  }

  if (manifest.columns !== undefined) {
    if (!Array.isArray(manifest.columns)) {
      errors.push('Manifest "columns" must be an array of section lists.');
    } else {
      const cols: string[][] = [];
      manifest.columns.forEach((col, colIdx) => {
        const list = Array.isArray(col)
          ? col
          : col && typeof col === "object" && Array.isArray((col as { sections?: unknown }).sections)
            ? (col as { sections: unknown[] }).sections
            : null;
        if (!list || list.length === 0) {
          errors.push(`columns[${colIdx}] must be a non-empty array of section titles (or { sections: [...] }).`);
          return;
        }
        const colNames: string[] = [];
        list.forEach((name, ordIdx) => {
          if (typeof name !== "string" || !name.trim()) {
            errors.push(`columns[${colIdx}][${ordIdx}] must be a non-empty section title string.`);
            return;
          }
          colNames.push(name.trim());
        });
        if (colNames.length > 0) cols.push(colNames);
      });
      if (cols.length > 0) normalizedColumns = cols;
    }
  }

  if (manifest.sections !== undefined) {
    if (!Array.isArray(manifest.sections)) {
      errors.push('Manifest "sections" must be an array.');
    } else {
      manifest.sections.forEach((sec, idx) => {
        if (!sec || typeof sec !== "object" || Array.isArray(sec)) {
          errors.push(`sections[${idx}] must be an object.`);
          return;
        }
        if (typeof sec.title !== "string" || !sec.title.trim()) {
          errors.push(`sections[${idx}] is missing a non-empty "title".`);
        }
        if ("items" in sec && Array.isArray((sec as Record<string, unknown>).items)) {
          errors.push(
            `sections[${idx}] ("${sec.title || idx}") has nested "items" — move items to top-level "items" with "section": "${sec.title || ""}".`
          );
        }
        if (sec.column !== undefined && (!Number.isInteger(sec.column) || sec.column < 0)) {
          errors.push(`sections[${idx}] ("${sec.title || idx}") has an invalid "column" (must be a non-negative integer).`);
        }
        if (sec.columnOrder !== undefined && !Number.isInteger(sec.columnOrder)) {
          errors.push(`sections[${idx}] ("${sec.title || idx}") has an invalid "columnOrder" (must be an integer).`);
        }
        if (sec.description !== undefined && sec.description !== null && typeof sec.description !== "string") {
          errors.push(`sections[${idx}] ("${sec.title || idx}") has a non-string "description".`);
        }
        if (sec.color !== undefined && sec.color !== null && typeof sec.color !== "string") {
          errors.push(`sections[${idx}] ("${sec.title || idx}") has a non-string "color".`);
        }
      });
    }
  }

  if (manifest.notes !== undefined) {
    if (!Array.isArray(manifest.notes)) {
      errors.push('Manifest "notes" must be an array.');
    } else {
      manifest.notes.forEach((note, idx) => {
        if (!note || typeof note !== "object" || Array.isArray(note)) {
          errors.push(`notes[${idx}] must be an object.`);
          return;
        }
        if (typeof note.title !== "string" || !note.title.trim()) {
          errors.push(`notes[${idx}] is missing a non-empty "title".`);
        }
        if (typeof note.body !== "string" || !note.body.trim()) {
          errors.push(`notes[${idx}] is missing a non-empty "body".`);
        }
        if (note.section !== undefined && note.section !== null && (typeof note.section !== "string" || !note.section.trim())) {
          errors.push(`notes[${idx}] has an invalid "section" (must be a non-empty string).`);
        }
        if (note.color !== undefined && note.color !== null && typeof note.color !== "string") {
          errors.push(`notes[${idx}] has a non-string "color".`);
        }
        if (note.slotKey !== undefined) {
          if (typeof note.slotKey !== "string" || !note.slotKey.trim()) {
            errors.push(`notes[${idx}] has an invalid "slotKey".`);
          } else {
            const trimmedSlot = note.slotKey.trim();
            note.slotKey = trimmedSlot;
            if (seenSlots.has(trimmedSlot)) {
              errors.push(`Duplicate slotKey "${trimmedSlot}" in batch manifest.`);
            } else {
              seenSlots.add(trimmedSlot);
            }
          }
        }
      });
    }
  }

  if (manifest.items !== undefined) {
    if (!Array.isArray(manifest.items)) {
      errors.push('Manifest "items" must be an array.');
    } else {
      manifest.items.forEach((entry, idx) => {
        if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
          errors.push(`items[${idx}] must be an object.`);
          return;
        }
        const label = typeof entry.title === "string" && entry.title.trim() ? `"${entry.title}"` : `items[${idx}]`;
        const hasFile = typeof entry.file === "string" && entry.file.trim().length > 0;
        const hasBefore = typeof entry.beforeFile === "string" && entry.beforeFile.trim().length > 0;
        const hasAfter = typeof entry.afterFile === "string" && entry.afterFile.trim().length > 0;
        const hasRefSlot = typeof entry.refSlotKey === "string" && entry.refSlotKey.trim().length > 0;
        const hasRefSection = typeof entry.refSection === "string" && entry.refSection.trim().length > 0;
        const isReference = hasRefSlot || hasRefSection;

        if (entry.file !== undefined && !hasFile) {
          errors.push(`Batch item ${label} has an empty or non-string "file".`);
        }
        if (entry.beforeFile !== undefined && !hasBefore) {
          errors.push(`Batch item ${label} has an empty or non-string "beforeFile".`);
        }
        if (entry.afterFile !== undefined && !hasAfter) {
          errors.push(`Batch item ${label} has an empty or non-string "afterFile".`);
        }
        if (entry.refSlotKey !== undefined) {
          if (!hasRefSlot) {
            errors.push(`Batch item ${label} has an empty or non-string "refSlotKey".`);
          } else {
            entry.refSlotKey = entry.refSlotKey.trim();
          }
        }
        if (entry.refSection !== undefined && !hasRefSection) {
          errors.push(`Batch item ${label} has an empty or non-string "refSection".`);
        }
        if (hasRefSlot && hasRefSection) {
          errors.push(`Batch item ${label} cannot combine both "refSlotKey" and "refSection".`);
        }

        if (isReference && (hasFile || hasBefore || hasAfter)) {
          errors.push(`Batch item ${label} cannot combine a shared reference ("refSlotKey"/"refSection") with image files.`);
        } else if (hasFile && (hasBefore || hasAfter)) {
          errors.push(`Batch item ${label} cannot combine "file" with "beforeFile"/"afterFile".`);
        } else if (hasBefore !== hasAfter) {
          errors.push(
            `Batch item ${label} specifies only one side of a before/after pair — provide both beforeFile and afterFile.`
          );
        } else if (!hasFile && !hasBefore && !hasAfter && !isReference) {
          errors.push(
            `Batch item ${label} must specify either "file", both "beforeFile" and "afterFile", or a shared reference ("refSlotKey"/"refSection").`
          );
        } else if (hasBefore && hasAfter) {
          files.push(path.resolve(baseDir, entry.beforeFile!), path.resolve(baseDir, entry.afterFile!));
        } else if (hasFile) {
          files.push(path.resolve(baseDir, entry.file!));
        }

        if (isReference && (typeof entry.title !== "string" || !entry.title.trim())) {
          errors.push(`Reference item items[${idx}] must include a non-empty "title".`);
        } else if (entry.title !== undefined && (typeof entry.title !== "string" || !entry.title.trim())) {
          errors.push(`Batch item items[${idx}] has an invalid "title".`);
        }
        if (entry.slotKey !== undefined) {
          if (typeof entry.slotKey !== "string" || !entry.slotKey.trim()) {
            errors.push(`Batch item ${label} has an invalid "slotKey".`);
          } else {
            const trimmedSlot = entry.slotKey.trim();
            entry.slotKey = trimmedSlot;
            if (seenSlots.has(trimmedSlot)) {
              errors.push(`Duplicate slotKey "${trimmedSlot}" in batch manifest.`);
            } else {
              seenSlots.add(trimmedSlot);
            }
          }
        }
        if (hasRefSlot && entry.slotKey && entry.refSlotKey === entry.slotKey) {
          errors.push(`Batch item ${label} cannot reference its own slotKey "${entry.slotKey}".`);
        }
        if (entry.x !== undefined && (typeof entry.x !== "number" || !Number.isFinite(entry.x))) {
          errors.push(`Batch item ${label} has a non-finite "x" coordinate.`);
        }
        if (entry.y !== undefined && (typeof entry.y !== "number" || !Number.isFinite(entry.y))) {
          errors.push(`Batch item ${label} has a non-finite "y" coordinate.`);
        }
        if (entry.width !== undefined && (typeof entry.width !== "number" || !Number.isFinite(entry.width) || entry.width <= 0)) {
          errors.push(`Batch item ${label} has an invalid "width".`);
        }
        if (entry.height !== undefined && (typeof entry.height !== "number" || !Number.isFinite(entry.height) || entry.height <= 0)) {
          errors.push(`Batch item ${label} has an invalid "height".`);
        }
        if (
          entry.section !== undefined &&
          entry.section !== null &&
          (typeof entry.section !== "string" || !entry.section.trim())
        ) {
          errors.push(`Batch item ${label} has an invalid "section" (must be a non-empty string).`);
        }
        const entryRecord = entry as unknown as Record<string, unknown>;
        for (const strField of [
          "caption",
          "sourcePath",
          "badge",
          "group",
          "revisionLabel",
          "commitSha",
          "beforeCommitSha",
        ] as const) {
          const val = entryRecord[strField];
          if (val !== undefined && val !== null && typeof val !== "string") {
            errors.push(`Batch item ${label} has a non-string "${strField}".`);
          }
        }
      });
    }
  }

  if (manifest.archiveSlots !== undefined) {
    if (!Array.isArray(manifest.archiveSlots)) {
      errors.push('Manifest "archiveSlots" must be an array of slot keys or { slotKey, reason } objects.');
    } else {
      const seenArchives = new Set<string>();
      manifest.archiveSlots.forEach((rawEntry, idx) => {
        const slotKey =
          typeof rawEntry === "string"
            ? rawEntry.trim()
            : rawEntry && typeof rawEntry === "object" && typeof rawEntry.slotKey === "string"
              ? rawEntry.slotKey.trim()
              : "";
        const reason =
          rawEntry && typeof rawEntry === "object" && typeof rawEntry.reason === "string"
            ? rawEntry.reason.trim() || undefined
            : undefined;
        if (!slotKey) {
          errors.push(`archiveSlots[${idx}] must be a non-empty slotKey string or { slotKey, reason }.`);
          return;
        }
        if (seenSlots.has(slotKey)) {
          errors.push(`Slot "${slotKey}" cannot be both published and archived in the same batch.`);
          return;
        }
        if (seenArchives.has(slotKey)) return;
        seenArchives.add(slotKey);
        normalizedArchiveSlots.push({ slotKey, reason });
      });
    }
  }

  const itemCount = Array.isArray(manifest.items) ? manifest.items.length : 0;
  const noteCount = Array.isArray(manifest.notes) ? manifest.notes.length : 0;
  if (errors.length === 0 && itemCount === 0 && noteCount === 0 && normalizedArchiveSlots.length === 0) {
    errors.push(
      'Batch manifest has nothing to publish (provide at least one entry in "items", "notes", or "archiveSlots").'
    );
  }

  if (errors.length > 0) {
    throw new Error(`Batch aborted before modifying Pinboard:\n${errors.map((e) => `- ${e}`).join("\n")}`);
  }

  const fileInfoByPath = new Map<string, LocalFileInfo>();
  if (files.length > 0) {
    const fileErrors: string[] = [];
    for (const fp of files) {
      const abs = path.resolve(fp);
      if (fileInfoByPath.has(abs)) continue;
      if (!fs.existsSync(abs)) {
        fileErrors.push(`File not found: ${abs}`);
        continue;
      }
      try {
        const stat = fs.statSync(abs);
        if (Math.ceil(stat.size / 3) * 4 >= MAX_UPLOAD_BODY_BYTES) {
          fileErrors.push(
            `File "${path.basename(abs)}" encoded upload payload (~${((Math.ceil(stat.size / 3) * 4) / (1024 * 1024)).toFixed(1)} MiB) exceeds the server's 80 MiB JSON upload limit.`
          );
          continue;
        }
        const buf = fs.readFileSync(abs);
        const meta = parseImageMetadata(buf, path.basename(abs));
        const contentHash = crypto.createHash("sha256").update(buf).digest("hex");
        fileInfoByPath.set(abs, {
          absPath: abs,
          contentHash,
          width: meta.width,
          height: meta.height,
          mimeType: meta.mimeType,
          byteSize: buf.length,
        });
      } catch (err) {
        fileErrors.push(err instanceof Error ? err.message : `Invalid media file: ${abs}`);
      }
    }
    // Check exact serialized JSON request size using the shared buildUploadPayload serializer
    // (including derived titles for unslotted items and separate before/after request envelopes).
    const resolvedActorFlags: ParsedArgs["flags"] = { ...cliFlags };
    if (!resolvedActorFlags.author && typeof manifest.author === "string" && manifest.author) {
      resolvedActorFlags.author = manifest.author;
    }
    const { actor: resolvedActor, actorType: resolvedActorType } = getActor(resolvedActorFlags);
    const resolvedDefaultCommit =
      getStr(cliFlags, "commit") ||
      (typeof manifest.commitSha === "string" ? manifest.commitSha : null) ||
      detectRepoContext().commitSha ||
      "0".repeat(40);
    const preserveOnWrite = manifest.autoLayout === false;
    const checkUploadPayloadSize = (
      abs: string,
      info: LocalFileInfo,
      entry: NonNullable<BatchManifest["items"]>[number],
      payloadOpts: Parameters<typeof buildUploadPayload>[2]
    ) => {
      const envelopeBytes = Buffer.byteLength(JSON.stringify(buildUploadPayload(abs, "", payloadOpts)));
      const encodedBytes = estimateEncodedUploadBytes(info.byteSize, envelopeBytes);
      if (encodedBytes > MAX_UPLOAD_BODY_BYTES) {
        fileErrors.push(
          `Upload "${path.basename(abs)}" for item "${entry.title || entry.slotKey || path.basename(abs)}" exceeds the server's 80 MiB JSON upload limit (~${(encodedBytes / (1024 * 1024)).toFixed(1)} MiB encoded).`
        );
      }
    };
    for (const entry of manifest.items || []) {
      if (entry.refSlotKey || entry.refSection) continue;
      if (entry.beforeFile && entry.afterFile) {
        const beforeAbs = path.resolve(baseDir, entry.beforeFile);
        const beforeInfo = fileInfoByPath.get(beforeAbs);
        if (beforeInfo) {
          checkUploadPayloadSize(beforeAbs, beforeInfo, entry, {
            title: entry.title,
            caption: entry.caption,
            sourcePath: entry.sourcePath,
            badge: entry.badge,
            pairGroup: entry.group,
            slotKey: entry.slotKey,
            sectionTitle: entry.section,
            revisionLabel: "Before",
            commitSha: entry.beforeCommitSha ?? null,
            seedIfEmpty: Boolean(entry.slotKey),
            fitSection: !preserveOnWrite,
            x: entry.x,
            y: entry.y,
            actor: resolvedActor,
            actorType: resolvedActorType,
          });
        }
        const afterAbs = path.resolve(baseDir, entry.afterFile);
        const afterInfo = fileInfoByPath.get(afterAbs);
        if (afterInfo) {
          const afterDefaultDisplay = computeDisplaySize(afterInfo.width, afterInfo.height);
          checkUploadPayloadSize(afterAbs, afterInfo, entry, {
            title: entry.title,
            caption: entry.caption,
            sourcePath: entry.sourcePath,
            badge: entry.badge,
            pairGroup: entry.group,
            slotKey: entry.slotKey,
            replaceItemId: "item_000000000000",
            sectionTitle: entry.section,
            revisionLabel: entry.revisionLabel || "After",
            commitSha: entry.commitSha ?? resolvedDefaultCommit,
            fitSection: !preserveOnWrite,
            x: entry.x,
            y: entry.y,
            width: entry.width ?? afterDefaultDisplay.width,
            height: entry.height ?? afterDefaultDisplay.height,
            actor: resolvedActor,
            actorType: resolvedActorType,
          });
        }
      } else if (entry.file) {
        const abs = path.resolve(baseDir, entry.file);
        const info = fileInfoByPath.get(abs);
        if (info) {
          checkUploadPayloadSize(abs, info, entry, {
            title: entry.title,
            caption: entry.caption,
            sourcePath: entry.sourcePath,
            badge: entry.badge,
            pairGroup: entry.group,
            slotKey: entry.slotKey,
            sectionTitle: entry.section,
            revisionLabel: entry.revisionLabel,
            commitSha: entry.commitSha ?? resolvedDefaultCommit,
            fitSection: !preserveOnWrite,
            x: entry.x,
            y: entry.y,
            width: entry.width,
            height: entry.height,
            actor: resolvedActor,
            actorType: resolvedActorType,
          });
        }
      }
    }
    if (fileErrors.length > 0) {
      throw new Error(`Upload aborted before modifying Pinboard:\n- ${fileErrors.join("\n- ")}`);
    }
  }

  // Validate explicit image dimensions match natural aspect ratio so pins/highlights/crops stay 1:1 aligned
  const aspectErrors: string[] = [];
  for (const entry of manifest.items || []) {
    if (entry.refSlotKey || entry.refSection) continue;
    if (entry.width !== undefined && entry.height !== undefined) {
      const primary = path.resolve(baseDir, entry.afterFile || entry.file!);
      const info = fileInfoByPath.get(primary);
      if (info && info.width > 0 && info.height > 0) {
        const expectedH = Math.max(1, Math.round(entry.width * (info.height / info.width)));
        const expectedW = Math.max(1, Math.round(entry.height * (info.width / info.height)));
        if (Math.abs(entry.height - expectedH) > 2 && Math.abs(entry.width - expectedW) > 2) {
          aspectErrors.push(
            `Batch item "${entry.title || entry.slotKey || path.basename(primary)}" explicit dimensions (${entry.width}x${entry.height}) do not match natural aspect ratio (${info.width}x${info.height}, expected height ~${expectedH}). Specify only "width" or "height", or aspect-matched dimensions.`
          );
        }
      }
    }
  }
  if (aspectErrors.length > 0) {
    throw new Error(`Batch aborted before modifying Pinboard:\n${aspectErrors.map((e) => `- ${e}`).join("\n")}`);
  }

  return { manifest, files, fileInfoByPath, normalizedColumns, normalizedArchiveSlots };
}

async function resolveBatchTargetForServer(
  config: PinboardConfig,
  flags: ParsedArgs["flags"]
): Promise<{
  target: ServerBatchTarget;
  autoCommitSha: string | null;
  commitBinding: (project: Project, page: Page) => void;
}> {
  const ctx = detectRepoContext();
  const binding = readWorktreeBinding(ctx);
  const rawUrl = getStr(flags, "url");
  const urlParsed = rawUrl ? parsePinboardUrl(rawUrl) : {};

  if (urlParsed.pageId) {
    const detail = await apiRequest<PageDetail>(config, `/api/pages/${encodeURIComponent(urlParsed.pageId)}`);
    await validateUrlPageIdConflicts(config, detail, flags);
    const matchesCurrent =
      Boolean(detail.project.repoPath) &&
      path.resolve(detail.project.repoPath!) === path.resolve(ctx.repoPath);
    return {
      target: {
        projectId: detail.project.id,
        projectSlug: detail.project.slug,
        projectName: detail.project.name,
        repoPath: detail.project.repoPath ?? null,
        pageId: detail.page.id,
        pageSlug: detail.page.slug,
        pageTitle: detail.page.title,
        pageDisplaySlug: detail.page.path,
      },
      autoCommitSha: matchesCurrent ? ctx.commitSha : null,
      commitBinding: () => {},
    };
  }

  const flagProject = getStr(flags, "project")?.trim() || undefined;
  const flagPage = getStr(flags, "page")?.trim() || undefined;
  const flagParent = getStr(flags, "parent")?.trim() || undefined;
  const flagRepoPath = getStr(flags, "repo-path")?.trim() || undefined;
  if (urlParsed.page && (flagPage || flagParent)) {
    const urlTarget = parseCanonicalPageTarget(urlParsed.page);
    const flagTarget = parseCanonicalPageTarget(flagPage || urlParsed.page, flagParent);
    if (flagTarget.canonicalPath !== urlTarget.canonicalPath) {
      throw new Error(
        `Conflicting targets: --page/--parent "${flagTarget.canonicalPath}" does not match --url page "${urlTarget.canonicalPath}"`
      );
    }
  }

  const explicitProject = flagProject || urlParsed.project;
  const ws = await apiRequest<WorkspaceTree>(config, "/api/workspace");
  validateUrlProjectConflict(ws, flagProject, urlParsed.project);
  validateProjectRepoConflict(ws, explicitProject, flagRepoPath);
  if (urlParsed.page && (flagPage || flagParent)) {
    const proj = findMatchingProjectInTree(ws, ctx, explicitProject);
    if (proj) {
      validateUrlPageConflict(proj.pages, flagPage, flagParent, urlParsed.page);
    }
  }

  const projectInput = explicitProject || (!flagPage && binding?.project) || undefined;
  const rawRepoPath = flagRepoPath || (!explicitProject ? ctx.repoPath : undefined);
  const repoPath = rawRepoPath ? path.resolve(rawRepoPath) : null;

  const existingProj = (() => {
    if (repoPath) {
      const byRepo = ws.projects.find((p) => p.repoPath && path.resolve(p.repoPath) === repoPath);
      if (byRepo) return byRepo;
    }
    if (projectInput) {
      const byId = ws.projects.find((p) => p.id === projectInput);
      if (byId) return byId;
      const bySlug =
        ws.projects.find((p) => p.slug === projectInput) ||
        ws.projects.find((p) => p.slug === slugify(projectInput));
      if (bySlug && (!repoPath || !bySlug.repoPath || path.resolve(bySlug.repoPath) === repoPath)) {
        return bySlug;
      }
    }
    return findMatchingProjectInTree(ws, ctx, projectInput);
  })();

  let pageInput = flagPage || urlParsed.page;
  let pageTitleFallback: string | undefined;
  if (!pageInput) {
    if (rawUrl) {
      throw new Error(`Pinboard URL "${rawUrl}" is missing a page segment (expected /p/<project>/<page>)`);
    }
    const effectiveProjSlug = existingProj?.slug || slugify(projectInput || ctx.name);
    if (binding && binding.project === effectiveProjSlug) {
      pageInput = binding.page;
    } else if (isFeatureBranch(ctx.branch)) {
      pageInput = branchToPageSlug(ctx.branch);
      pageTitleFallback = ctx.branch;
    }
  }
  if (!pageInput) {
    throw new Error(
      "Missing --page <slug> (pass --page <name>, --url <pinboard-url>, or run from a feature branch/bound worktree)"
    );
  }

  const canonical = parseCanonicalPageTarget(pageInput, flagParent);
  const pageTitle =
    getStr(flags, "page-title") ||
    pageTitleFallback ||
    canonical.leafSlug
      .replace(/[-_]+/g, " ")
      .replace(/\b\w/g, (c) => c.toUpperCase());
  const pageDisplaySlug = canonical.parentPath
    ? `${canonical.parentPath}/${canonical.leafSlug}`
    : canonical.cleaned;

  return {
    target: {
      projectId: existingProj?.id,
      projectSlug: projectInput || existingProj?.slug || ctx.slug,
      projectName: projectInput || existingProj?.name || ctx.name,
      repoPath,
      pageSlug: canonical.parentPath ? canonical.leafSlug : canonical.cleaned,
      pageTitle,
      pageDescription: getStr(flags, "page-description") || null,
      parentPath: canonical.parentPath,
      pageDisplaySlug,
    },
    autoCommitSha: !urlParsed.project ? ctx.commitSha : null,
    commitBinding: (project: Project, page: Page) => {
      const matchesCurrentRepo =
        !urlParsed.project &&
        ((project.repoPath && path.resolve(project.repoPath) === path.resolve(ctx.repoPath)) ||
          (!project.repoPath && !explicitProject && project.slug === ctx.slug));
      if (matchesCurrentRepo) {
        writeWorktreeBinding(ctx, project.slug, page.path);
      }
    },
  };
}

async function uploadSingleFile(
  config: PinboardConfig,
  pageId: string,
  filePath: string,
  opts: {
    title?: string;
    caption?: string | null;
    sourcePath?: string | null;
    badge?: string | null;
    pairGroup?: string | null;
    slotKey?: string;
    replaceItemId?: string;
    sectionTitle?: string | null;
    layout?: string;
    revisionLabel?: string;
    commitSha?: string | null;
    seedIfEmpty?: boolean;
    fitSection?: boolean;
    x?: number;
    y?: number;
    width?: number;
    height?: number;
    actor: string;
    actorType: ActorType;
  }
): Promise<{
  item: CanvasItem;
  created: boolean;
  deduped?: boolean;
  pendingRounds?: RevisionRound[];
  sectionOverflow?: SectionOverflowReport;
}> {
  const abs = path.resolve(filePath);
  if (!fs.existsSync(abs)) {
    throw new Error(`File not found: ${abs}`);
  }
  const buf = fs.readFileSync(abs);
  const dataBase64 = buf.toString("base64");

  return apiRequest<{
    item: CanvasItem;
    created: boolean;
    deduped?: boolean;
    pendingRounds?: RevisionRound[];
    sectionOverflow?: SectionOverflowReport;
  }>(
    config,
    `/api/pages/${encodeURIComponent(pageId)}/items/upload`,
    {
      method: "POST",
      body: JSON.stringify(buildUploadPayload(abs, dataBase64, opts)),
    }
  );
}

function formatPendingRoundsNotice(pendingRounds?: RevisionRound[], pagePath?: string): string {
  if (!pendingRounds || pendingRounds.length === 0) return "";
  const total = pendingRounds.reduce((sum, r) => sum + r.commentIds.length, 0);
  const labels = pendingRounds.map((r) => `R${r.number}`).join(", ");
  const pageHint = pagePath ? ` --page ${pagePath}` : "";
  return `\nQueued follow-up feedback (${labels}, ${total} ${
    total === 1 ? "comment" : "comments"
  }) arrived while you were working — run \`pinboard comments watch${pageHint} --json\` to claim it for the next revision.`;
}

function formatClaimedRoundsNotice(
  claimedRounds?: RevisionRound[],
  opts?: { earlier?: boolean }
): string {
  if (!claimedRounds || claimedRounds.length === 0) return "";
  const count = claimedRounds.length;
  const qualifier = opts?.earlier ? "earlier claimed" : "claimed";
  const header =
    count === 1
      ? `Note: 1 ${qualifier} revision round on this page has not finished:`
      : `Note: ${count} ${qualifier} revision rounds on this page have not finished:`;
  const items = claimedRounds.map((r) => {
    const who = r.claimedBy ? `claimed by ${r.claimedBy}` : "claimed";
    const when = r.claimedAt ? ` at ${r.claimedAt}` : "";
    const cCount = r.commentIds.length;
    return `  - #${r.number} (${r.id}) — ${cCount} ${cCount === 1 ? "comment" : "comments"} · ${who}${when}`;
  });
  const target = count === 1 ? claimedRounds[0].id : "<roundId>";
  const hint = `Inspect with \`pinboard comments list --round ${target}\`, or if abandoned, release with \`pinboard rounds cancel ${target}\`.`;
  return `${header}\n${items.join("\n")}\n${hint}`;
}

async function fetchClaimedRoundsBestEffort(
  config: PinboardConfig,
  pageId: string,
  fallback: RevisionRound[],
  timeoutMs = 500
): Promise<RevisionRound[]> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(
      `${getBaseUrl(config)}/api/pages/${encodeURIComponent(pageId)}/rounds?activeOnly=1`,
      { signal: controller.signal }
    );
    if (!res.ok) {
      controller.abort();
      await res.body?.cancel().catch(() => {});
      return fallback;
    }
    const data = (await res.json()) as { rounds?: RevisionRound[] };
    if (!Array.isArray(data.rounds)) return fallback;
    return data.rounds
      .filter((r) => r.status === "claimed")
      .sort((a, b) => a.number - b.number);
  } catch {
    return fallback;
  } finally {
    clearTimeout(timer);
  }
}

export function parseDurationMs(raw?: string, defaultMs = 30 * 60 * 1000): number {
  if (raw === undefined || raw === "") return defaultMs;
  const trimmed = raw.trim();
  const match = /^(\d+(?:\.\d+)?)(ms|s|m|h)?$/i.exec(trimmed);
  if (!match) {
    throw new Error(`Invalid duration "${raw}". Use values like 30s, 15m, 1h, 500ms, or 0.`);
  }
  const value = Number(match[1]);
  if (!Number.isFinite(value) || value < 0) {
    throw new Error(`Invalid duration "${raw}".`);
  }
  const unit = (match[2] || "s").toLowerCase();
  if (unit === "ms") return Math.round(value);
  if (unit === "s") return Math.round(value * 1000);
  if (unit === "m") return Math.round(value * 60 * 1000);
  return Math.round(value * 60 * 60 * 1000);
}

type WatchRoundOutcome =
  | { status: "round"; round: RevisionRound; claimedRounds: RevisionRound[] }
  | { status: "timeout"; claimedRounds: RevisionRound[] }
  | { status: "interrupted"; signal: NodeJS.Signals };

async function watchPageForRound(
  config: PinboardConfig,
  page: Page,
  actor: string,
  timeoutMs: number,
  opts?: { onClaimedRounds?: (claimedRounds: RevisionRound[]) => void }
): Promise<WatchRoundOutcome> {
  await ensureServerRunning(config);
  const sseUrl = new URL(`${getBaseUrl(config)}/api/events`);
  sseUrl.searchParams.set("watchPage", page.id);
  sseUrl.searchParams.set("watcher", actor);

  return new Promise<WatchRoundOutcome>((resolve, reject) => {
    let settled = false;
    let claiming = false;
    let claimAgain = false;
    let timedOut = false;
    let interruptedSignal: NodeJS.Signals | null = null;
    let pendingStreamError: Error | null = null;
    let noticedClaimedKey = "";
    let latestClaimedRounds: RevisionRound[] = [];
    let timer: ReturnType<typeof setTimeout> | null = null;
    let interruptTimer: ReturnType<typeof setTimeout> | null = null;
    let claimController: AbortController | null = null;
    let req: http.ClientRequest | null = null;

    const cleanup = () => {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      if (interruptTimer) {
        clearTimeout(interruptTimer);
        interruptTimer = null;
      }
      if (claimController) {
        claimController.abort();
        claimController = null;
      }
      process.off("SIGINT", onSigInt);
      process.off("SIGTERM", onSigTerm);
      if (req && !req.destroyed) {
        req.destroy();
      }
    };

    const finish = (outcome: WatchRoundOutcome) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(outcome);
    };

    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };

    const failOrDeferStreamError = (err: Error) => {
      if (settled) return;
      if (claiming) {
        pendingStreamError = pendingStreamError || err;
        return;
      }
      fail(err);
    };

    const onSignal = (signal: NodeJS.Signals) => {
      if (settled) return;
      if (!claiming || interruptedSignal) {
        finish({ status: "interrupted", signal });
        return;
      }
      interruptedSignal = signal;
      interruptTimer = setTimeout(() => {
        interruptTimer = null;
        finish({ status: "interrupted", signal });
      }, 2000);
    };
    const onSigInt = () => onSignal("SIGINT");
    const onSigTerm = () => onSignal("SIGTERM");
    process.on("SIGINT", onSigInt);
    process.on("SIGTERM", onSigTerm);

    if (timeoutMs > 0) {
      timer = setTimeout(() => {
        timer = null;
        timedOut = true;
        if (!claiming) {
          finish({ status: "timeout", claimedRounds: latestClaimedRounds });
        }
      }, timeoutMs);
    }

    const tryClaim = async () => {
      if (settled || timedOut || interruptedSignal) return;
      if (claiming) {
        claimAgain = true;
        return;
      }
      claiming = true;
      try {
        do {
          claimAgain = false;
          const controller = new AbortController();
          claimController = controller;
          const res = await apiRequest<{
            round: RevisionRound | null;
            claimedRounds?: RevisionRound[];
          }>(
            config,
            `/api/pages/${encodeURIComponent(page.id)}/rounds/claim`,
            {
              method: "POST",
              body: JSON.stringify({ actor }),
              signal: controller.signal,
            }
          );
          if (claimController === controller) {
            claimController = null;
          }
          if (settled) return;
          latestClaimedRounds = Array.isArray(res.claimedRounds) ? res.claimedRounds : [];
          if (res.round) {
            finish({ status: "round", round: res.round, claimedRounds: latestClaimedRounds });
            return;
          }
          if (!timedOut && !interruptedSignal && latestClaimedRounds.length > 0 && opts?.onClaimedRounds) {
            const key = latestClaimedRounds.map((r) => r.id).join(",");
            if (key !== noticedClaimedKey) {
              noticedClaimedKey = key;
              opts.onClaimedRounds(latestClaimedRounds);
            }
          }
        } while (claimAgain && !settled && !timedOut && !interruptedSignal);
      } catch (err) {
        fail(err instanceof Error ? err : new Error(String(err)));
      } finally {
        claimController = null;
        claiming = false;
      }
      if (!settled) {
        if (interruptedSignal) {
          finish({ status: "interrupted", signal: interruptedSignal });
        } else if (timedOut) {
          finish({ status: "timeout", claimedRounds: latestClaimedRounds });
        } else if (pendingStreamError) {
          fail(pendingStreamError);
        }
      }
    };

    req = http.request(
      sseUrl,
      {
        method: "GET",
        headers: { Accept: "text/event-stream" },
      },
      (res) => {
        if (res.statusCode !== 200) {
          let errBody = "";
          res.setEncoding("utf8");
          res.on("data", (chunk) => {
            errBody += chunk;
          });
          res.on("end", () => {
            let msg = `Failed to connect watcher (HTTP ${res.statusCode})`;
            try {
              const parsed = JSON.parse(errBody) as { error?: string };
              if (parsed.error) msg = parsed.error;
            } catch {
              // ignore
            }
            fail(new Error(msg));
          });
          return;
        }

        res.setEncoding("utf8");
        let buf = "";
        res.on("data", (chunk: string) => {
          buf += chunk;
          const frames = buf.split(/\r?\n\r?\n/);
          buf = frames.pop() || "";
          for (const frame of frames) {
            const lines = frame.split(/\r?\n/);
            const eventLine = lines.find((l) => l.startsWith("event:"));
            const dataLines = lines
              .filter((l) => l.startsWith("data:"))
              .map((l) => l.slice(5).trim());
            if (!eventLine || dataLines.length === 0) continue;
            const eventName = eventLine.slice(6).trim();
            if (eventName === "connected") {
              void tryClaim();
              continue;
            }
            if (eventName === "update") {
              try {
                const payload = JSON.parse(dataLines.join("\n")) as ServerEvent;
                if (payload.type === "round:submitted" && payload.pageId === page.id) {
                  void tryClaim();
                }
              } catch {
                // ignore malformed frame
              }
            }
          }
        });

        res.on("end", () => {
          failOrDeferStreamError(
            new Error("Lost connection to Pinboard server while watching for revision rounds.")
          );
        });

        res.on("error", (err) => {
          failOrDeferStreamError(err);
        });
      }
    );

    req.setTimeout(0);
    req.on("error", (err) => {
      failOrDeferStreamError(err);
    });
    req.end();
  });
}

export async function main(argv: string[]): Promise<void> {
  const rawAsJson = argv.includes("--json") || argv.includes("-j");
  let asJson = rawAsJson;

  try {
    const { positionals, flags } = parseArgs(argv);
    asJson = getBool(flags, "json");
    const config = getConfig({
      port: getStr(flags, "port") ? Number(getStr(flags, "port")) : undefined,
      homeDir: getStr(flags, "home"),
    });

    const cmd = positionals[0];
    const sub = positionals[1];

    if (getBool(flags, "version") || cmd === "version") {
      output(asJson, { version: PINBOARD_VERSION }, `pinboard v${PINBOARD_VERSION}`);
      return;
    }

    if (!cmd || cmd === "help" || getBool(flags, "help")) {
      printHelp();
      return;
    }
    // ---------- Config ----------
    if (cmd === "config") {
      if (sub === "get" || sub === "list" || !sub) {
        const key = positionals[2];
        if (key && key !== "public-url" && key !== "publicUrl") {
          throw new Error(`Unknown config key: ${key} (supported: public-url)`);
        }
        const res = await apiRequest<{
          publicUrl: string | null;
          persistedPublicUrl: string | null;
          envPublicUrl: string | null;
          effectiveBaseUrl: string;
          localUrl: string;
        }>(config, "/api/config");
        const cliPublicUrl = resolvePublicBaseUrl(config, { publicUrl: res.publicUrl });
        const payload = { ...res, effectiveBaseUrl: cliPublicUrl };
        if (key) {
          output(asJson, payload, res.publicUrl || "(not set)");
        } else {
          output(
            asJson,
            payload,
            [
              `public-url: ${res.persistedPublicUrl || "(not set)"}`,
              ...(process.env.PINBOARD_PUBLIC_URL
                ? [`PINBOARD_PUBLIC_URL (env): ${process.env.PINBOARD_PUBLIC_URL}`]
                : []),
              `effective URL: ${cliPublicUrl}`,
              `local URL: ${res.localUrl}`,
            ].join("\n")
          );
        }
        return;
      }
      if (sub === "set") {
        const key = positionals[2];
        const value = positionals[3];
        if (key !== "public-url" && key !== "publicUrl") {
          throw new Error(`Unknown config key: ${key || "(missing)"} (supported: public-url)`);
        }
        if (!value) {
          throw new Error("Usage: `pinboard config set public-url https://host:port`");
        }
        const res = await apiRequest<{
          publicUrl: string | null;
          persistedPublicUrl: string | null;
          effectiveBaseUrl: string;
          localUrl: string;
        }>(config, "/api/config", {
          method: "PATCH",
          body: JSON.stringify({ publicUrl: value }),
        });
        setCachedServerPublicUrl(config, res.publicUrl);
        output(asJson, res, `Set public-url to ${res.persistedPublicUrl}`);
        return;
      }
      if (sub === "unset" || sub === "delete" || sub === "clear") {
        const key = positionals[2];
        if (key !== "public-url" && key !== "publicUrl") {
          throw new Error(`Unknown config key: ${key || "(missing)"} (supported: public-url)`);
        }
        const res = await apiRequest<{
          publicUrl: string | null;
          persistedPublicUrl: string | null;
          effectiveBaseUrl: string;
          localUrl: string;
        }>(config, "/api/config", {
          method: "PATCH",
          body: JSON.stringify({ publicUrl: null }),
        });
        setCachedServerPublicUrl(config, res.publicUrl);
        output(asJson, res, `Cleared public-url (effective URL: ${res.effectiveBaseUrl})`);
        return;
      }
      throw new Error(`Unknown config subcommand: ${sub} (use get, set, unset, list)`);
    }

    // ---------- Server & Browser ----------
    if (cmd === "status") {
      const health = await checkHealth(config);
      if (health) setCachedServerPublicUrl(config, health.publicUrl ?? null);
      const localUrl = getBaseUrl(config);
      const url = resolvePublicBaseUrl(config, health);
      const matches = health ? isMatchingInstance(health, config) : false;
      output(
        asJson,
        {
          running: !!health && matches,
          portOccupiedByOtherInstance: !!health && !matches,
          url,
          localUrl,
          publicUrl: health?.publicUrl ?? null,
          health,
          homeDir: config.homeDir,
        },
        health
          ? matches
            ? `Pinboard running at ${url}${url !== localUrl ? ` (local: ${localUrl})` : ""} (pid ${health.pid}, data: ${health.homeDir})`
            : `Port ${config.port} is occupied by a DIFFERENT Pinboard instance (data: ${health.homeDir}, expected: ${config.homeDir})`
          : `Pinboard is not running (expected ${localUrl}). Run \`pinboard start\` or any upload command to auto-start.`
      );
      return;
    }

    if (cmd === "context") {
      const ctx = detectRepoContext();
      const binding = readWorktreeBinding(ctx);
      const health = await checkHealth(config);
      if (health) setCachedServerPublicUrl(config, health.publicUrl ?? null);
      const base = resolvePublicBaseUrl(config, health);
      const boundUrl = binding ? `${base}${buildPagePath(binding.project, binding.page)}` : null;
      const suggestedPage = binding?.page || (isFeatureBranch(ctx.branch) ? branchToPageSlug(ctx.branch) : null);
      output(
        asJson,
        {
          repo: ctx.name,
          projectSlug: ctx.slug,
          repoPath: ctx.repoPath,
          worktreePath: ctx.worktreePath,
          branch: ctx.branch,
          commitSha: ctx.commitSha,
          binding,
          suggestedPage,
          boundUrl,
        },
        [
          `Repo:      ${ctx.name} (${ctx.slug})`,
          `Worktree:  ${ctx.worktreePath}`,
          `Branch:    ${ctx.branch || "(none)"}`,
          `Commit:    ${ctx.commitSha || "(none)"}`,
          `Bound:     ${binding ? `${binding.project} / ${binding.page} (${boundUrl})` : "(not bound yet)"}`,
        ].join("\n")
      );
      return;
    }

    if (cmd === "start" || cmd === "ensure") {
      const res = await ensureServerRunning(config);
      output(
        asJson,
        res,
        res.started
          ? `Started Pinboard server at ${res.url} (pid ${res.health.pid})`
          : `Pinboard already running at ${res.url} (pid ${res.health.pid})`
      );
      return;
    }

    if (cmd === "stop") {
      const res = await stopServer(config);
      output(
        asJson,
        res,
        res.stopped ? `Stopped Pinboard server (pid ${res.pid})` : "Pinboard server was not running"
      );
      return;
    }

    if (cmd === "open") {
      await ensureServerRunning(config);
      let url = getBaseUrl(config);
      if (getStr(flags, "url")) {
        url = getStr(flags, "url")!;
      } else if (getStr(flags, "project") || getStr(flags, "page")) {
        const { project, page } = await resolveExistingProjectAndPage(config, flags, {
          requirePage: !!getStr(flags, "page"),
        });
        if (page) url = buildPageUrl(config, project, page, undefined, { local: true });
        else url = `${getBaseUrl(config)}${buildPagePath(project.slug)}`;
      }
      let parsedOpenUrl: URL;
      try {
        parsedOpenUrl = new URL(url);
      } catch {
        throw new Error(`Invalid URL: ${url}`);
      }
      if (parsedOpenUrl.protocol !== "http:" && parsedOpenUrl.protocol !== "https:") {
        throw new Error(`Refusing to open non-HTTP(S) URL: ${url}`);
      }
      const safeUrl = parsedOpenUrl.toString();
      if (process.platform === "darwin") {
        spawn("open", [safeUrl], { detached: true, stdio: "ignore" }).unref();
      } else if (process.platform === "win32") {
        spawn("powershell", ["-NoProfile", "-Command", "Start-Process", "-FilePath", safeUrl], {
          detached: true,
          stdio: "ignore",
        }).unref();
      } else {
        spawn("xdg-open", [safeUrl], { detached: true, stdio: "ignore" }).unref();
      }
      output(asJson, { url: safeUrl }, `Opened ${safeUrl}`);
      return;
    }

    if (cmd === "install-skills") {
      const force = getBool(flags, "force");
      const res = installAgentSkills(force);
      const lines = [
        ...res.linked.map((p) => `✓ Linked skill: ${p} -> ${res.sourceDir}`),
        ...res.skipped.map((p) => `! Skipped skill: ${p} (re-run with --force to replace)`),
      ];
      output(asJson, res, lines.join("\n"));
      if (res.skipped.length > 0) {
        process.exitCode = 1;
      }
      return;
    }

    // ---------- Projects ----------
    if (cmd === "project" || cmd === "projects") {
      if (sub === "list" || !sub) {
        const ws = await apiRequest<WorkspaceTree>(config, "/api/workspace");
        const lines = ws.projects.length
          ? ws.projects.map(
              (p) =>
                `- ${p.name} (${p.slug}) — ${p.pages.length} page(s), ${p.openCommentCount ?? 0} open comment(s)`
            )
          : ["No projects yet."];
        output(asJson, ws, lines.join("\n"));
        return;
      }
      if (sub === "ensure" || sub === "create") {
        const { project } = await ensureProjectAndPage(config, flags);
        output(asJson, { project }, `Project ready: ${project.name} (${project.slug})`);
        return;
      }
      throw new Error(`Unknown project subcommand: ${sub}`);
    }

    // ---------- Pages ----------
    if (cmd === "page" || cmd === "pages") {
      if (sub === "list" || !sub) {
        const { project } = await resolveExistingProjectAndPage(config, flags);
        const q = new URLSearchParams();
        if (getBool(flags, "archived")) q.set("archived", "1");
        else if (getBool(flags, "include-archived")) q.set("includeArchived", "1");
        const qs = q.toString();
        const res = await apiRequest<{ project: Project; pages: Page[] }>(
          config,
          `/api/projects/${encodeURIComponent(project.id)}/pages${qs ? `?${qs}` : ""}`
        );
        const lines = res.pages.length
          ? res.pages.map(
              (pg) =>
                `- ${pg.path} ("${pg.title}")${pg.archivedAt ? " [ARCHIVED]" : ""} (${pg.id}) · ${pg.itemCount ?? 0} item(s) · ${
                  pg.openCommentCount ?? 0
                } open comment(s) · ${buildPageUrl(config, project, pg)}`
            )
          : [`No pages in ${project.name}.`];
        output(asJson, res, lines.join("\n"));
        return;
      }
      if (sub === "ensure" || sub === "create") {
        const { project, page, commitBinding } = await ensureProjectAndPage(config, flags, { requirePage: true });
        commitBinding();
        const url = buildPageUrl(config, project, page!);
        output(asJson, { project, page, url }, `Page ready: ${url}`);
        return;
      }
      if (sub === "archive" || sub === "delete") {
        const targetArg = positionals[2] || getStr(flags, "page");
        const permanent = sub === "delete" && getBool(flags, "permanent");
        const { actor, actorType } = getActor(flags);
        let pageId: string | undefined;
        let pageTitle = targetArg || "";
        if (targetArg?.startsWith("page_")) {
          pageId = targetArg;
        } else {
          const { project } = await resolveExistingProjectAndPage(config, flags);
          const allPagesRes = await apiRequest<{ pages: Page[] }>(
            config,
            `/api/projects/${encodeURIComponent(project.id)}/pages?includeArchived=1`
          );
          const wanted = targetArg || getStr(flags, "page");
          if (!wanted) throw new Error(`Specify a page ID or --page <slug> to ${sub}`);
          const candidates = allPagesRes.pages.filter(
            (p) => p.id === wanted || p.path === wanted || p.slug === wanted || p.slug === slugify(wanted)
          );
          const matched = permanent
            ? candidates.find((p) => Boolean(p.archivedAt)) || candidates[0]
            : candidates.find((p) => !p.archivedAt) || candidates[0];
          if (!matched) throw new Error(`Page not found: ${wanted}`);
          pageId = matched.id;
          pageTitle = matched.title;
        }
        if (permanent) {
          const res = await apiRequest<{ ok: boolean; permanent: boolean }>(
            config,
            `/api/pages/${encodeURIComponent(pageId)}?permanent=1`,
            {
              method: "DELETE",
              headers: {
                "X-Pinboard-Actor": actor,
                "X-Pinboard-Actor-Type": actorType,
              },
            }
          );
          output(asJson, res, `Permanently deleted page "${pageTitle}" (${pageId})`);
          return;
        }
        const res = await apiRequest<{ ok: boolean; archived: boolean; page: Page }>(
          config,
          `/api/pages/${encodeURIComponent(pageId)}/archive`,
          {
            method: "POST",
            body: JSON.stringify({ actor, actorType }),
          }
        );
        output(asJson, res, `Archived page "${res.page.title}" (${res.page.id})`);
        return;
      }
      if (sub === "restore") {
        const targetArg = positionals[2] || getStr(flags, "page");
        if (!targetArg) throw new Error("Specify a page ID or slug to restore: `pinboard page restore <pageId|slug>`");
        const { actor, actorType } = getActor(flags);
        let pageId = targetArg;
        if (!targetArg.startsWith("page_")) {
          const { project } = await resolveExistingProjectAndPage(config, flags);
          const archivedRes = await apiRequest<{ pages: Page[] }>(
            config,
            `/api/projects/${encodeURIComponent(project.id)}/pages?archived=1`
          );
          const matched = archivedRes.pages.find(
            (p) => p.id === targetArg || p.path === targetArg || p.slug === targetArg || p.slug === slugify(targetArg)
          );
          if (!matched) throw new Error(`Archived page not found: ${targetArg}`);
          pageId = matched.id;
        }
        const slugOverride = getStr(flags, "slug");
        const res = await apiRequest<{ ok: boolean; page: Page; renamedSlug?: string }>(
          config,
          `/api/pages/${encodeURIComponent(pageId)}/restore`,
          {
            method: "POST",
            body: JSON.stringify({ ...(slugOverride ? { slug: slugOverride } : {}), actor, actorType }),
          }
        );
        output(
          asJson,
          res,
          `Restored page "${res.page.title}" (${res.page.id})${res.renamedSlug ? ` as slug "${res.renamedSlug}"` : ""}`
        );
        return;
      }
      if (sub === "auto-layout") {
        const { project, page } = await resolveExistingProjectAndPage(config, flags, { requirePage: true });
        const { actor, actorType } = getActor(flags);
        const detail = await apiRequest<PageDetail>(
          config,
          `/api/pages/${encodeURIComponent(page!.id)}/auto-layout`,
          {
            method: "POST",
            body: JSON.stringify({ actor, actorType }),
          }
        );
        const url = buildPageUrl(config, project, page!);
        output(asJson, { url, detail }, `Auto-laid out ${url}`);
        return;
      }
      throw new Error(`Unknown page subcommand: ${sub}`);
    }

    // ---------- Sections ----------
    if (cmd === "section" || cmd === "sections") {
      if (sub === "ensure" || sub === "create") {
        const title = getStr(flags, "title") || positionals[2];
        if (!title) throw new Error("Missing --title <section name>");
        const { project, page, commitBinding } = await ensureProjectAndPage(config, flags, { requirePage: true });
        const { actor, actorType } = getActor(flags);
        const { section } = await apiRequest<{ section: Section }>(
          config,
          `/api/pages/${encodeURIComponent(page!.id)}/sections`,
          {
            method: "POST",
            body: JSON.stringify({
              title,
              description: getStr(flags, "description") || null,
              color: getStr(flags, "color"),
              actor,
              actorType,
            }),
          }
        );
        commitBinding();
        const url = buildPageUrl(config, project, page!);
        output(asJson, { section, url }, `Section ready: "${section.title}" on ${url}`);
        return;
      }
      throw new Error(`Unknown section subcommand: ${sub}`);
    }

    // ---------- Upload ----------
    if (cmd === "upload") {
      const files = positionals.slice(1);
      const beforeFile = getStr(flags, "before");
      if (files.length === 0) {
        throw new Error("Provide one or more image file paths to upload (e.g. `pinboard upload ./shot.png --page review`)");
      }
      if (beforeFile && files.length > 1) {
        throw new Error("`--before` accepts exactly one positional After image file.");
      }

      // Validate ALL image files up front before creating/mutating any board state
      validateImageFilesUpFront(files, flags, { beforeFile });

      const { project, page, autoCommitSha, commitBinding } = await ensureProjectAndPage(config, flags, { requirePage: true });
      const { actor, actorType } = getActor(flags);
      const commitSha = getStr(flags, "commit") || autoCommitSha;
      const beforeCommitSha = getStr(flags, "before-commit") || null;
      const sectionTitle = getStr(flags, "section");
      const groupKey = getStr(flags, "group");
      const layout = getStr(flags, "layout") || (beforeFile ? "compare" : "column");
      const uploaded: CanvasItem[] = [];

      let latestPendingRounds: RevisionRound[] = [];
      if (beforeFile) {
        // Consolidated single card: v1 = Before, v2 = After (latest) — compare side-by-side via toggle or revision!
        const afterFile = files[0];
        const baseTitle =
          getStr(flags, "title") || path.basename(afterFile, path.extname(afterFile));
        const slotKey = getStr(flags, "slot")?.trim();

        const resBefore = await uploadSingleFile(config, page!.id, beforeFile, {
          title: baseTitle,
          caption: getStr(flags, "caption"),
          sourcePath: getStr(flags, "source-path"),
          badge: getStr(flags, "badge"),
          pairGroup: groupKey,
          slotKey,
          sectionTitle,
          layout,
          revisionLabel: getStr(flags, "before-label") || "Before",
          commitSha: beforeCommitSha,
          seedIfEmpty: Boolean(slotKey),
          actor,
          actorType,
        });
        const afterMeta = parseImageMetadata(fs.readFileSync(path.resolve(afterFile)), path.basename(afterFile));
        const afterDisplay = computeDisplaySize(afterMeta.width, afterMeta.height);
        const resAfter = await uploadSingleFile(config, page!.id, afterFile, {
          title: baseTitle,
          caption: getStr(flags, "caption"),
          sourcePath: getStr(flags, "source-path"),
          badge: getStr(flags, "badge"),
          pairGroup: groupKey,
          slotKey,
          replaceItemId: resBefore.item.id,
          sectionTitle,
          layout,
          revisionLabel: getStr(flags, "revision-label") || "After",
          commitSha,
          ...(resBefore.created ? { width: afterDisplay.width, height: afterDisplay.height } : {}),
          actor,
          actorType,
        });
        uploaded.push(resAfter.item);
        latestPendingRounds = resAfter.pendingRounds || [];
      } else {
        for (let i = 0; i < files.length; i++) {
          const f = files[i];
          const res = await uploadSingleFile(config, page!.id, f, {
            title: files.length === 1 ? getStr(flags, "title") : undefined,
            caption: getStr(flags, "caption"),
            sourcePath: getStr(flags, "source-path"),
            badge: getStr(flags, "badge"),
            pairGroup: groupKey,
            slotKey: files.length === 1 ? getStr(flags, "slot") : undefined,
            replaceItemId: files.length === 1 ? getStr(flags, "replace") : undefined,
            sectionTitle,
            layout,
            revisionLabel: getStr(flags, "revision-label"),
            commitSha,
            actor,
            actorType,
          });
          uploaded.push(res.item);
          latestPendingRounds = res.pendingRounds || [];
        }
      }

      commitBinding();
      const url = buildPageUrl(
        config,
        project,
        page!,
        uploaded.length === 1 ? { item: uploaded[0].id } : undefined
      );
      const pendingNotice = formatPendingRoundsNotice(latestPendingRounds, page!.path);
      output(
        asJson,
        {
          project,
          page,
          url,
          items: uploaded,
          ...(latestPendingRounds.length > 0 ? { pendingRounds: latestPendingRounds } : {}),
        },
        `Uploaded ${uploaded.length} visual(s) to "${page!.title}".\nOpen in browser: ${url}${pendingNotice}`
      );
      return;
    }

    // ---------- Batch Manifest Upload / Preview ----------
    if (cmd === "batch") {
      const hasManifestFlag = Boolean(getStr(flags, "manifest"));
      const isPreviewSubcmd = sub === "preview" && (hasManifestFlag || Boolean(positionals[2]));
      const expectedMaxPositionals = isPreviewSubcmd ? (hasManifestFlag ? 2 : 3) : hasManifestFlag ? 1 : 2;
      if (positionals.length > expectedMaxPositionals) {
        const unexpected = positionals.slice(expectedMaxPositionals);
        throw new Error(`Unexpected positional argument(s) for batch: ${unexpected.join(", ")}`);
      }
      const isDryRun = isPreviewSubcmd || getBool(flags, "dry-run", "preview");
      const manifestArg = getStr(flags, "manifest") || (isPreviewSubcmd ? positionals[2] : positionals[1]);
      if (!manifestArg) {
        throw new Error("Provide --manifest <file.json> (or --manifest - for stdin)");
      }
      const rawText =
        manifestArg === "-"
          ? fs.readFileSync(0, "utf8")
          : fs.readFileSync(path.resolve(manifestArg), "utf8");
      let parsedManifest: unknown;
      try {
        parsedManifest = JSON.parse(rawText);
      } catch (err) {
        throw new Error(`Invalid batch manifest JSON: ${err instanceof Error ? err.message : String(err)}`);
      }
      const baseDir = manifestArg === "-" ? process.cwd() : path.dirname(path.resolve(manifestArg));

      // Validate manifest schema and ALL referenced image files BEFORE mutating Pinboard (atomic pre-flight check)
      const { manifest, normalizedColumns, normalizedArchiveSlots } = validateBatchManifest(
        parsedManifest,
        baseDir,
        flags
      );

      const mergedFlags: ParsedArgs["flags"] = { ...flags };
      if (!mergedFlags.project && manifest.project) mergedFlags.project = manifest.project;
      if (!mergedFlags["repo-path"] && manifest.repoPath) mergedFlags["repo-path"] = manifest.repoPath;
      if (!mergedFlags.page && manifest.page) mergedFlags.page = manifest.page;
      if (!mergedFlags["page-title"] && manifest.pageTitle) mergedFlags["page-title"] = manifest.pageTitle;
      if (!mergedFlags.parent && manifest.parent) mergedFlags.parent = manifest.parent;
      if (!mergedFlags["page-description"] && manifest.pageDescription) {
        mergedFlags["page-description"] = manifest.pageDescription;
      }
      if (!mergedFlags.author && manifest.author) mergedFlags.author = manifest.author;

      const cliArchiveSlots = getStrList(flags, "archive-slot").map((sk) => ({
        slotKey: sk.trim(),
        reason: getStr(flags, "archive-reason") || undefined,
      }));
      const archiveSlotsDedup: Array<{ slotKey: string; reason?: string }> = [];
      const seenArchiveKeys = new Set<string>();
      for (const a of [...normalizedArchiveSlots, ...cliArchiveSlots]) {
        if (a.slotKey && !seenArchiveKeys.has(a.slotKey)) {
          seenArchiveKeys.add(a.slotKey);
          archiveSlotsDedup.push({ slotKey: a.slotKey, reason: a.reason });
        }
      }
      const archiveOmitted =
        "archive-omitted" in flags ? getBool(flags, "archive-omitted") : manifest.archiveOmitted === true;
      const fitSections =
        "fit-sections" in flags ? getBool(flags, "fit-sections") : manifest.fitSections === true;

      // Resolve canonical target (including URL/flag/repo conflict checks) identically for dry-run and publish
      const { target, autoCommitSha, commitBinding } = await resolveBatchTargetForServer(config, mergedFlags);
      const { actor, actorType } = getActor(mergedFlags);
      const batchCommitSha = getStr(mergedFlags, "commit") || manifest.commitSha || autoCommitSha;

      const toMediaSource = (rel?: string) => {
        if (!rel) return undefined;
        const abs = path.resolve(baseDir, rel);
        return { localFilePath: abs, filename: path.basename(abs) };
      };

      const batchRequest: ServerBatchRequest = {
        dryRun: isDryRun,
        target,
        manifest: {
          ...(normalizedColumns ? { columns: normalizedColumns } : {}),
          ...(manifest.sections ? { sections: manifest.sections } : {}),
          ...(manifest.notes ? { notes: manifest.notes } : {}),
          items: (manifest.items || []).map((entry) => ({
            slotKey: entry.slotKey,
            title: entry.title,
            caption: entry.caption,
            sourcePath: entry.sourcePath,
            badge: entry.badge,
            group: entry.group,
            section: entry.section,
            file: toMediaSource(entry.file),
            beforeFile: toMediaSource(entry.beforeFile),
            afterFile: toMediaSource(entry.afterFile),
            refSlotKey: entry.refSlotKey ?? null,
            refSection: entry.refSection ?? null,
            revisionLabel: entry.revisionLabel,
            commitSha: entry.commitSha ?? null,
            beforeCommitSha: entry.beforeCommitSha ?? null,
            x: entry.x,
            y: entry.y,
            width: entry.width,
            height: entry.height,
          })),
          ...(archiveSlotsDedup.length > 0 ? { archiveSlots: archiveSlotsDedup } : {}),
          archiveOmitted,
          autoLayout: manifest.autoLayout,
          fitSections,
          commitSha: batchCommitSha,
        },
        actor,
        actorType,
      };

      // Execute BOTH preview (--dry-run) and publish through the single transactional POST /api/batch endpoint
      const batchRes = await apiRequest<Record<string, unknown>>(config, "/api/batch", {
        method: "POST",
        body: JSON.stringify(batchRequest),
      });

      if (isDryRun) {
        const summary = (batchRes.summary || {}) as Record<string, number>;
        const previewWarnings = Array.isArray(batchRes.warnings) ? (batchRes.warnings as string[]) : [];
        const humanLines = [
          `Batch preview (dry-run — no changes written):`,
          `  New: ${summary.new ?? 0} · Revised: ${summary.revised ?? 0} · Unchanged: ${summary.unchanged ?? 0} · Omitted: ${summary.omitted ?? 0} · To archive: ${summary.toArchive ?? 0}`,
        ];
        if (previewWarnings.length > 0) {
          humanLines.push("", "Warnings:");
          for (const w of previewWarnings) humanLines.push(`  - ${w}`);
        }
        output(asJson, batchRes, humanLines.join("\n"));
        return;
      }

      const publishedProject = batchRes.project as Project;
      const publishedPage = batchRes.page as Page;
      const publishedItems = (batchRes.items as CanvasItem[]) || [];
      const archivedOut = (batchRes.archived as Array<unknown>) || [];
      const publishWarnings = Array.isArray(batchRes.warnings) ? (batchRes.warnings as string[]) : [];

      commitBinding(publishedProject, publishedPage);
      const url = buildPageUrl(config, publishedProject, publishedPage);
      const humanOut = [
        `Published ${publishedItems.length} item(s)${archivedOut.length > 0 ? ` and archived ${archivedOut.length} slot(s)` : ""} on "${publishedPage.title}".`,
        `Open in browser: ${url}`,
        ...(publishWarnings.length > 0 ? ["", "Warnings:", ...publishWarnings.map((w) => `  - ${w}`)] : []),
      ].join("\n");

      output(
        asJson,
        {
          ...batchRes,
          url,
        },
        humanOut
      );
      return;
    }

    // ---------- Item Archive / Unarchive ----------
    if (cmd === "item" || cmd === "items") {
      if (sub === "archive" || sub === "unarchive") {
        const isArchive = sub === "archive";
        let targetId = (positionals[2] || getStr(flags, "id"))?.trim();
        let expectedPageId: string | undefined;
        const slotKey = getStr(flags, "slot")?.trim();
        const hasTargetFlags = Boolean(
          getStr(flags, "page") ||
            getStr(flags, "project") ||
            getStr(flags, "url") ||
            getStr(flags, "parent") ||
            getStr(flags, "repo-path")
        );
        if (targetId && (slotKey || hasTargetFlags)) {
          const { page } = await resolveExistingProjectAndPage(config, flags, {
            requirePage: true,
            strictPath: true,
          });
          expectedPageId = page!.id;
          const detail = await apiRequest<PageDetail>(config, `/api/pages/${encodeURIComponent(page!.id)}`);
          const all = [...detail.items, ...(detail.archivedItems || [])];
          const match = all.find((it) => it.id === targetId);
          if (!match) {
            throw new Error(
              `Conflicting targets: item "${targetId}" does not belong to page "${page!.path}"`
            );
          }
          if (slotKey && match.slotKey !== slotKey) {
            throw new Error(
              `Conflicting targets: item "${targetId}" has slot "${match.slotKey ?? "(none)"}", not --slot "${slotKey}"`
            );
          }
        } else if (!targetId && slotKey) {
          const { page } = await resolveExistingProjectAndPage(config, flags, {
            requirePage: true,
            strictPath: true,
          });
          expectedPageId = page!.id;
          const detail = await apiRequest<PageDetail>(config, `/api/pages/${encodeURIComponent(page!.id)}`);
          const all = [...detail.items, ...(detail.archivedItems || [])];
          const match = all.find((it) => it.slotKey === slotKey);
          if (!match) {
            throw new Error(`Slot "${slotKey}" not found on page "${page!.path}"`);
          }
          targetId = match.id;
        }
        if (!targetId) {
          throw new Error(`Provide an item ID or --slot <slotKey> --page <slug> to ${sub}`);
        }
        const { actor, actorType } = getActor(flags);
        const res = await apiRequest<{
          item: CanvasItem;
          repositioned?: boolean;
          sectionOverflow?: SectionOverflowReport;
        }>(
          config,
          `/api/items/${encodeURIComponent(targetId)}`,
          {
            method: "PATCH",
            body: JSON.stringify({
              archived: isArchive,
              archivedReason: isArchive ? (getStr(flags, "reason") ?? null) : null,
              ...(expectedPageId ? { expectedPageId } : {}),
              actor,
              actorType,
            }),
          }
        );
        const movedNote = res.repositioned
          ? ` (repositioned to ${res.item.x},${res.item.y} to avoid overlap)`
          : "";
        output(
          asJson,
          res,
          `${isArchive ? "Archived" : "Unarchived"} "${res.item.title}" (${res.item.id}${res.item.slotKey ? `, slot: ${res.item.slotKey}` : ""})${movedNote}`
        );
        return;
      }
      throw new Error(`Unknown item subcommand: ${sub}`);
    }

    // ---------- Note ----------
    if (cmd === "note" || cmd === "notes") {
      if (sub === "add" || sub === "create" || !sub) {
        const title = getStr(flags, "title") || "Review Brief";
        const body = getStr(flags, "body");
        if (!body) throw new Error("Missing --body <markdown/text>");
        const { project, page, commitBinding } = await ensureProjectAndPage(config, flags, { requirePage: true });
        const { actor, actorType } = getActor(flags);
        const res = await apiRequest<{ item: CanvasItem }>(
          config,
          `/api/pages/${encodeURIComponent(page!.id)}/items/note`,
          {
            method: "POST",
            body: JSON.stringify({
              title,
              body,
              sectionTitle: getStr(flags, "section") ?? null,
              slotKey: getStr(flags, "slot") ?? null,
              color: getStr(flags, "color"),
              actor,
              actorType,
            }),
          }
        );
        commitBinding();
        const url = buildPageUrl(config, project, page!);
        output(asJson, { item: res.item, url }, `Added note "${title}" on ${url}`);
        return;
      }
      throw new Error(`Unknown note subcommand: ${sub}`);
    }

    // ---------- Comments CRUD ----------
    if (cmd === "comments" || cmd === "comment") {
      if (sub === "watch") {
        const { project, page } = await resolveExistingProjectAndPage(config, flags, { requirePage: true });
        const { actor } = getActor(flags);
        const timeoutMs = parseDurationMs(getStr(flags, "timeout"), 30 * 60 * 1000);
        const url = buildPageUrl(config, project, page!);
        const outcome = await watchPageForRound(config, page!, actor, timeoutMs, {
          onClaimedRounds: !asJson
            ? (claimed) => {
                const notice = formatClaimedRoundsNotice(claimed);
                if (notice) process.stderr.write(`${notice}\n`);
              }
            : undefined,
        });

        if (outcome.status === "interrupted") {
          process.exitCode = outcome.signal === "SIGINT" ? 130 : 143;
          return;
        }

        if (outcome.status === "timeout") {
          const claimedRounds = await fetchClaimedRoundsBestEffort(
            config,
            page!.id,
            outcome.claimedRounds
          );
          const claimedNotice = formatClaimedRoundsNotice(claimedRounds);
          const timeoutLines = [
            `Timed out waiting for a revision round on ${project.name} / ${page!.title} (${url}).`,
            ...(claimedNotice ? ["", claimedNotice] : []),
          ];
          output(
            asJson,
            {
              status: "timeout",
              project,
              page: page!,
              url,
              ...(claimedRounds.length > 0 ? { claimedRounds } : {}),
            },
            timeoutLines.join("\n")
          );
          process.exitCode = 124;
          return;
        }

        const round = outcome.round;
        const comments = round.comments || [];
        const claimedRounds = outcome.claimedRounds;
        const claimedNotice = formatClaimedRoundsNotice(claimedRounds, { earlier: true });
        const lines = [
          `Revision round #${round.number} (${round.id}) on ${project.name} / ${page!.title} — ${comments.length} ${
            comments.length === 1 ? "comment" : "comments"
          }`,
          `URL: ${url}`,
          "",
          ...formatCommentLines(comments),
          ...(claimedNotice ? [claimedNotice] : []),
        ];
        output(
          asJson,
          {
            status: "round",
            round,
            project,
            page: page!,
            url,
            comments,
            ...(claimedRounds.length > 0 ? { claimedRounds } : {}),
          },
          lines.join("\n").trimEnd()
        );
        return;
      }

      if (sub === "list" || !sub) {
        const roundId = getStr(flags, "round");
        if (roundId) {
          const res = await apiRequest<{
            project: Project | null;
            page: Page | null;
            round: RevisionRound;
          }>(config, `/api/rounds/${encodeURIComponent(roundId)}`);
          const comments = res.round.comments || [];
          const url = res.project && res.page ? buildPageUrl(config, res.project, res.page) : undefined;
          const lines = [
            `Revision round #${res.round.number} (${res.round.id}, ${res.round.status}) — ${comments.length} ${
              comments.length === 1 ? "comment" : "comments"
            }`,
            ...(url ? [`URL: ${url}`] : []),
            "",
            ...formatCommentLines(comments),
          ];
          output(
            asJson,
            { round: res.round, project: res.project, page: res.page, url, comments },
            lines.join("\n").trimEnd()
          );
          return;
        }

        const status = getStr(flags, "status") || "open";
        const urlFlag = getStr(flags, "url");
        const urlParsed = urlFlag ? parsePinboardUrl(urlFlag) : {};
        const explicitPage = getStr(flags, "page") || urlParsed.page;
        const explicitProject = getStr(flags, "project") || urlParsed.project;
        const allFlag = getBool(flags, "all");

        const ctx = detectRepoContext();
        const ws = await apiRequest<WorkspaceTree>(config, "/api/workspace");

        // Determine scoped page via read-only lookup: explicit --page/--url, OR valid branch-matched worktree binding, OR matching feature branch
        let scopedProject: (Project & { pages: Page[] }) | null = null;
        let scopedPage: Page | null = null;

        if (explicitPage || urlParsed.pageId) {
          const resolved = await resolveExistingProjectAndPage(
            config,
            {
              ...flags,
              ...(explicitPage ? { page: explicitPage } : {}),
              ...(explicitProject ? { project: explicitProject } : {}),
            },
            { requirePage: true }
          );
          scopedProject = ws.projects.find((p) => p.id === resolved.project.id) || {
            ...resolved.project,
            pages: [],
          };
          scopedPage = resolved.page!;
        } else if (!allFlag) {
          const binding = readWorktreeBinding(ctx);
          const matchedProject = findMatchingProjectInTree(ws, ctx, explicitProject);

          if (!matchedProject) {
            if (explicitProject) {
              throw new Error(`Project not found: ${explicitProject}`);
            }
            const msg = `No Pinboard project found for repository "${ctx.name}" (${ctx.repoPath}). Pass --project <slug>, --url <url>, or --all to inspect other repositories.`;
            output(asJson, { unmatchedProject: true, message: msg, comments: [] }, msg);
            return;
          }

          if (binding && binding.project === matchedProject.slug) {
            const boundPage =
              matchedProject.pages.find((pg) => pg.path === binding.page) ||
              matchedProject.pages.find((pg) => pg.slug === binding.page);
            if (boundPage) {
              scopedProject = matchedProject;
              scopedPage = boundPage;
            }
          }

          if (!scopedPage && isFeatureBranch(ctx.branch)) {
            const branchSlug = branchToPageSlug(ctx.branch);
            const branchPage = matchedProject.pages.find((pg) => pg.slug === branchSlug);
            if (branchPage) {
              scopedProject = matchedProject;
              scopedPage = branchPage;
            }
          }

          // If still no single bound/branch page, scope strictly to `matchedProject` (NEVER another repo!)
          if (!scopedPage) {
            const q = new URLSearchParams({ status, project: matchedProject.id });
            const res = await apiRequest<{
              comments: Array<
                CommentThread & {
                  projectSlug: string;
                  projectName: string;
                  pageSlug: string;
                  pagePath: string;
                  pageTitle: string;
                }
              >;
            }>(config, `/api/comments?${q.toString()}`);

            const enriched = res.comments.map((c) => ({
              ...c,
              url: `${resolvePublicBaseUrl(config)}${buildPagePath(c.projectSlug, c.pagePath)}?comment=${encodeURIComponent(c.id)}`,
            }));

            const distinctPages = new Map<
              string,
              { projectSlug: string; projectName: string; pageSlug: string; pagePath: string; pageTitle: string; count: number; url: string }
            >();
            for (const c of enriched) {
              const key = `${c.projectSlug}/${c.pagePath}`;
              const existing = distinctPages.get(key);
              if (existing) existing.count++;
              else {
                distinctPages.set(key, {
                  projectSlug: c.projectSlug,
                  projectName: c.projectName,
                  pageSlug: c.pageSlug,
                  pagePath: c.pagePath,
                  pageTitle: c.pageTitle,
                  count: 1,
                  url: `${resolvePublicBaseUrl(config)}${buildPagePath(c.projectSlug, c.pagePath)}`,
                });
              }
            }

            if (distinctPages.size > 1) {
              const pagesSummary = Array.from(distinctPages.values());
              const msg =
                "Multiple pages in this repository have matching comments and this branch/worktree is not bound to a specific page. Pass --page <slug> (or --url <url>, or --all).";
              const lines = [
                msg,
                "",
                ...pagesSummary.map(
                  (p) => `- ${p.projectName} / ${p.pageTitle} (--project ${p.projectSlug} --page ${p.pagePath}): ${p.count} comment(s) — ${p.url}`
                ),
              ];
              output(asJson, { ambiguous: true, message: msg, pages: pagesSummary, comments: [] }, lines.join("\n"));
              return;
            }

            // If we are on a feature branch that has NO page yet, do not return comments from a DIFFERENT branch's page!
            if (isFeatureBranch(ctx.branch) && distinctPages.size === 1) {
              const onlyPage = Array.from(distinctPages.values())[0];
              if (onlyPage.pageSlug !== branchToPageSlug(ctx.branch)) {
                const msg = `Branch "${ctx.branch}" has no Pinboard page yet (another page "${onlyPage.pagePath}" has ${onlyPage.count} comment(s)). Pass --page ${onlyPage.pagePath} explicitly if you want that board.`;
                output(
                  asJson,
                  { ambiguous: true, message: msg, pages: [onlyPage], comments: [] },
                  msg
                );
                return;
              }
            }

            const lines: string[] = [
              `Comments (${status}: ${enriched.length})`,
              "",
              ...formatCommentLines(enriched, { includePrefix: true }),
            ];
            output(asJson, { comments: enriched }, lines.join("\n").trimEnd());
            return;
          }
        }

        if (scopedProject && scopedPage) {
          const itemId = getStr(flags, "item");
          const q = new URLSearchParams({ status });
          if (itemId) q.set("itemId", itemId);
          const res = await apiRequest<{
            page: Page;
            comments: CommentThread[];
            pendingRounds?: RevisionRound[];
            claimedRounds?: RevisionRound[];
          }>(
            config,
            `/api/pages/${encodeURIComponent(scopedPage.id)}/comments?${q.toString()}`
          );
          const url = buildPageUrl(config, scopedProject, scopedPage);
          const pendingRounds = res.pendingRounds || [];
          const claimedRounds = res.claimedRounds || [];

          const lines: string[] = [
            `Comments on ${scopedProject.name} / ${scopedPage.title} (${status}: ${res.comments.length})`,
            `URL: ${url}`,
          ];
          if (pendingRounds.length > 0) {
            lines.push(
              `Pending queued round(s): ${pendingRounds.map((r) => `#${r.number} (${r.id}, ${r.commentIds.length} comment(s))`).join(", ")} — claim with \`pinboard rounds claim --page ${scopedPage.path}\``
            );
          }
          if (claimedRounds.length > 0) {
            lines.push(
              `Claimed round(s): ${claimedRounds.map((r) => `#${r.number} (${r.id}, claimed by ${r.claimedBy || "agent"})`).join(", ")}`
            );
          }
          lines.push("", ...formatCommentLines(res.comments));
          output(
            asJson,
            {
              project: scopedProject,
              page: scopedPage,
              url,
              comments: res.comments,
              pendingRounds,
              claimedRounds,
            },
            lines.join("\n").trimEnd()
          );
          return;
        }

        // Explicit --all query across every repository & page
        const q = new URLSearchParams({ status });
        const res = await apiRequest<{
          comments: Array<
            CommentThread & {
              projectSlug: string;
              projectName: string;
              pageSlug: string;
              pagePath: string;
              pageTitle: string;
            }
          >;
        }>(config, `/api/comments?${q.toString()}`);

        const enriched = res.comments.map((c) => ({
          ...c,
          url: `${resolvePublicBaseUrl(config)}${buildPagePath(c.projectSlug, c.pagePath)}?comment=${encodeURIComponent(c.id)}`,
        }));

        const lines: string[] = [
          `Comments (${status}: ${enriched.length})`,
          "",
          ...formatCommentLines(enriched, { includePrefix: true }),
        ];
        output(asJson, { comments: enriched }, lines.join("\n").trimEnd());
        return;
      }

      if (sub === "add" || sub === "create") {
        const body = getStr(flags, "body") || "";
        const attachFiles = getStrList(flags, "attach");
        if (!body.trim() && attachFiles.length === 0) {
          throw new Error("Provide --body <text> and/or --attach <image-path>");
        }
        if (attachFiles.length > 0) {
          validateImageFilesUpFront(attachFiles);
        }
        const attachments = attachFiles.map((f) => {
          const abs = path.resolve(f);
          return {
            filename: path.basename(abs),
            dataBase64: fs.readFileSync(abs).toString("base64"),
          };
        });
        const { project, page } = await resolveExistingProjectAndPage(config, flags, { requirePage: true });
        const x = Number(getStr(flags, "x") ?? 50);
        const y = Number(getStr(flags, "y") ?? 50);
        if (!Number.isFinite(x) || !Number.isFinite(y)) {
          throw new Error("Coordinates --x and --y must be finite numbers");
        }
        const rawW = getStr(flags, "width");
        const rawH = getStr(flags, "height");
        let width: number | null = null;
        let height: number | null = null;
        if (rawW !== undefined || rawH !== undefined) {
          if (rawW === undefined || rawH === undefined) {
            throw new Error("Pass both --width and --height together for an area comment");
          }
          width = Number(rawW);
          height = Number(rawH);
          if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
            throw new Error("Area dimensions --width and --height must be positive finite numbers");
          }
        }
        const appliesEverywhere = getBool(flags, "applies-everywhere");
        const raisedBeforeCommentId = getStr(flags, "raised-before") || null;
        const { actor, actorType } = getActor(flags);
        const res = await apiRequest<{ comment: CommentThread }>(
          config,
          `/api/pages/${encodeURIComponent(page!.id)}/comments`,
          {
            method: "POST",
            body: JSON.stringify({
              itemId: getStr(flags, "item") ?? null,
              x,
              y,
              width,
              height,
              body,
              appliesEverywhere,
              raisedBeforeCommentId,
              attachments,
              author: actor,
              authorType: actorType,
            }),
          }
        );
        const url = buildPageUrl(config, project, page!, { comment: res.comment.id });
        output(asJson, { comment: res.comment, url }, `Created comment #${res.comment.number} (${res.comment.id})\n${url}`);
        return;
      }

      if (sub === "link") {
        const commentId = positionals[2] || getStr(flags, "id");
        if (!commentId) {
          throw new Error("Usage: `pinboard comments link <commentId> --raised-before <earlierCommentId>` or `--unlink`");
        }
        const unlink = getBool(flags, "unlink");
        const raisedBefore = getStr(flags, "raised-before");
        if (!unlink && !raisedBefore) {
          throw new Error("Pass --raised-before <earlierCommentId> or --unlink");
        }
        const { actor, actorType } = getActor(flags);
        const res = await apiRequest<{ comment: CommentThread }>(
          config,
          `/api/comments/${encodeURIComponent(commentId)}`,
          {
            method: "PATCH",
            body: JSON.stringify({
              raisedBeforeCommentId: unlink ? null : raisedBefore,
              actor,
              actorType,
            }),
          }
        );
        output(
          asJson,
          res,
          unlink
            ? `Unlinked repeat feedback on comment #${res.comment.number}`
            : `Linked comment #${res.comment.number} as raised before (${raisedBefore})`
        );
        return;
      }

      if (sub === "outcomes") {
        const manifestFlag = getStr(flags, "manifest");
        if (!manifestFlag) {
          throw new Error("Usage: `pinboard comments outcomes --manifest <file.json | -> [--page <slug>] [--dry-run] [--json]`");
        }
        const rawText =
          manifestFlag === "-"
            ? fs.readFileSync(0, "utf8")
            : fs.readFileSync(path.resolve(manifestFlag), "utf8");
        let parsed: Record<string, unknown> | unknown[];
        try {
          parsed = JSON.parse(rawText) as Record<string, unknown> | unknown[];
        } catch {
          throw new Error("Invalid JSON in outcomes manifest");
        }
        const outcomes = Array.isArray(parsed)
          ? parsed
          : Array.isArray((parsed as { outcomes?: unknown }).outcomes)
            ? ((parsed as { outcomes: unknown[] }).outcomes)
            : [];
        if (outcomes.length === 0) {
          throw new Error("Outcomes manifest must contain a non-empty array (or { \"outcomes\": [...] })");
        }
        const manifestFlags = { ...flags };
        if (!Array.isArray(parsed)) {
          if (typeof parsed.page === "string" && !getStr(flags, "page")) manifestFlags.page = parsed.page;
          if (typeof parsed.project === "string" && !getStr(flags, "project")) manifestFlags.project = parsed.project;
          if (typeof parsed.author === "string" && !getStr(flags, "author")) manifestFlags.author = parsed.author;
        }
        const { project, page } = await resolveExistingProjectAndPage(config, manifestFlags, { requirePage: true });
        const { actor, actorType } = getActor(manifestFlags);
        const dryRun = getBool(flags, "dry-run");
        const commitSha = getStr(flags, "commit") || detectRepoContext().commitSha;
        const res = await apiRequest<{
          ok: boolean;
          dryRun: boolean;
          errors: BulkOperationError[];
          results: Array<{ comment: CommentThread; outcome: CommentOutcome }>;
        }>(config, `/api/pages/${encodeURIComponent(page!.id)}/comments/outcomes`, {
          method: "POST",
          body: JSON.stringify({
            dryRun,
            author: actor,
            actorType,
            commitSha,
            outcomes,
          }),
        });
        const lines = res.results.map(
          (r) =>
            `${dryRun ? "[DRY RUN] " : ""}#${r.comment.number} (${r.comment.id}) -> ${r.outcome.outcome}: ${r.outcome.explanation}`
        );
        output(asJson, { project, page: page!, ...res }, lines.join("\n"));
        return;
      }

      if (sub === "verify") {
        const manifestFlag = getStr(flags, "manifest");
        if (!manifestFlag) {
          throw new Error("Usage: `pinboard comments verify --manifest <file.json | -> [--page <slug>] [--resolve] [--dry-run] [--json]`");
        }
        const rawText =
          manifestFlag === "-"
            ? fs.readFileSync(0, "utf8")
            : fs.readFileSync(path.resolve(manifestFlag), "utf8");
        let parsed: Record<string, unknown> | unknown[];
        try {
          parsed = JSON.parse(rawText) as Record<string, unknown> | unknown[];
        } catch {
          throw new Error("Invalid JSON in verification manifest");
        }
        const verifications = Array.isArray(parsed)
          ? parsed
          : Array.isArray((parsed as { verifications?: unknown }).verifications)
            ? ((parsed as { verifications: unknown[] }).verifications)
            : [];
        if (verifications.length === 0) {
          throw new Error("Verification manifest must contain a non-empty array (or { \"verifications\": [...] })");
        }
        const manifestFlags = { ...flags };
        if (!Array.isArray(parsed)) {
          if (typeof parsed.page === "string" && !getStr(flags, "page")) manifestFlags.page = parsed.page;
          if (typeof parsed.project === "string" && !getStr(flags, "project")) manifestFlags.project = parsed.project;
          if (typeof parsed.author === "string" && !getStr(flags, "author")) manifestFlags.author = parsed.author;
        }
        const { project, page } = await resolveExistingProjectAndPage(config, manifestFlags, { requirePage: true });
        const { actor, actorType } = getActor(manifestFlags);
        const dryRun = getBool(flags, "dry-run");
        const resolveFlag = flags.resolve === undefined ? undefined : getBool(flags, "resolve");
        const commitSha = getStr(flags, "commit") || detectRepoContext().commitSha;
        const res = await apiRequest<{
          ok: boolean;
          dryRun: boolean;
          errors: BulkOperationError[];
          results: Array<{ comment: CommentThread; verification: CommentVerification; resolved: boolean }>;
        }>(config, `/api/pages/${encodeURIComponent(page!.id)}/comments/verifications`, {
          method: "POST",
          body: JSON.stringify({
            dryRun,
            resolve: resolveFlag,
            author: actor,
            actorType,
            commitSha,
            verifications,
          }),
        });
        const lines = res.results.map(
          (r) =>
            `${dryRun ? "[DRY RUN] " : ""}#${r.comment.number} (${r.comment.id}) -> ${r.verification.verdict} (${
              r.verification.isIndependent ? "independently checked" : "self-checked"
            })${r.resolved ? " [RESOLVED]" : ""}: ${r.verification.observation}`
        );
        output(asJson, { project, page: page!, ...res }, lines.join("\n"));
        return;
      }

      if (sub === "sheet" || sub === "sheets") {
        const roundIdArg = positionals[2]?.startsWith("rnd_") ? positionals[2] : getStr(flags, "round");
        const maxPerSheet = getStr(flags, "max-per-sheet") ? Number(getStr(flags, "max-per-sheet")) : undefined;
        let res: {
          sheetPaths: string[];
          tiles: Array<{
            commentId: string;
            number: number;
            sheetPath: string;
            beforeCropFilePath: string | null;
            afterCropFilePath: string | null;
          }>;
        };
        if (roundIdArg) {
          res = await apiRequest(config, `/api/rounds/${encodeURIComponent(roundIdArg)}/sheets`, {
            method: "POST",
            body: JSON.stringify({ maxPerSheet }),
          });
        } else {
          const { page } = await resolveExistingProjectAndPage(config, flags, { requirePage: true });
          const status = getStr(flags, "status") || "all";
          res = await apiRequest(config, `/api/pages/${encodeURIComponent(page!.id)}/sheets`, {
            method: "POST",
            body: JSON.stringify({ status, maxPerSheet }),
          });
        }
        const outDir = getStr(flags, "out-dir");
        if (outDir && res.sheetPaths.length > 0) {
          const destDir = path.resolve(outDir);
          fs.mkdirSync(destDir, { recursive: true });
          res.sheetPaths = res.sheetPaths.map((src) => {
            const dest = path.join(destDir, path.basename(src));
            fs.copyFileSync(src, dest);
            return dest;
          });
        }
        const lines = res.sheetPaths.length
          ? res.sheetPaths.map((p) => p)
          : ["No comments to render on overview sheet."];
        output(asJson, res, lines.join("\n"));
        return;
      }

      if (sub === "reply") {
        const commentId = positionals[2] || getStr(flags, "id");
        const body = getStr(flags, "body") || "";
        const attachFiles = getStrList(flags, "attach");
        if (!commentId) throw new Error("Provide comment ID: `pinboard comments reply <commentId> --body \"...\"`");
        if (!body.trim() && attachFiles.length === 0) {
          throw new Error("Provide --body <text> and/or --attach <image-path>");
        }
        if (attachFiles.length > 0) {
          validateImageFilesUpFront(attachFiles);
        }
        const attachments = attachFiles.map((f) => {
          const abs = path.resolve(f);
          return {
            filename: path.basename(abs),
            dataBase64: fs.readFileSync(abs).toString("base64"),
          };
        });
        const { actor, actorType } = getActor(flags);
        const ctx = detectRepoContext();
        const commitSha = getStr(flags, "commit") || ctx.commitSha;
        const resolveFlag = getBool(flags, "resolve");
        // Atomic reply + resolve in a single server transaction
        const res = await apiRequest<{ comment: CommentThread; pendingRounds?: RevisionRound[] }>(
          config,
          `/api/comments/${encodeURIComponent(commentId)}/replies`,
          {
            method: "POST",
            body: JSON.stringify({
              body,
              commitSha,
              resolve: resolveFlag,
              attachments,
              author: actor,
              authorType: actorType,
            }),
          }
        );
        const finalComment = res.comment;
        const pendingRounds = res.pendingRounds || [];
        const pendingNotice = formatPendingRoundsNotice(pendingRounds);
        output(
          asJson,
          {
            comment: finalComment,
            ...(pendingRounds.length > 0 ? { pendingRounds } : {}),
          },
          `Replied to comment #${finalComment.number} (${finalComment.id})${
            finalComment.status === "resolved" ? " and marked resolved" : ""
          }${pendingNotice}`
        );
        return;
      }

      if (sub === "resolve" || sub === "reopen") {
        const commentId = positionals[2] || getStr(flags, "id");
        if (!commentId) throw new Error(`Provide comment ID: \`pinboard comments ${sub} <commentId>\``);
        const { actor, actorType } = getActor(flags);
        const status = sub === "resolve" ? "resolved" : "open";
        const commitSha = status === "resolved" ? getStr(flags, "commit") || detectRepoContext().commitSha : null;
        const res = await apiRequest<{ comment: CommentThread; pendingRounds?: RevisionRound[] }>(
          config,
          `/api/comments/${encodeURIComponent(commentId)}`,
          {
            method: "PATCH",
            body: JSON.stringify({ status, commitSha, actor, actorType }),
          }
        );
        const pendingRounds = res.pendingRounds || [];
        const pendingNotice = sub === "resolve" ? formatPendingRoundsNotice(pendingRounds) : "";
        output(
          asJson,
          {
            comment: res.comment,
            ...(pendingRounds.length > 0 ? { pendingRounds } : {}),
          },
          `${sub === "resolve" ? "Resolved" : "Reopened"} comment #${res.comment.number} (${res.comment.id})${pendingNotice}`
        );
        return;
      }

      if (sub === "edit") {
        const commentId = positionals[2] || getStr(flags, "id");
        const body = getStr(flags, "body");
        if (!commentId || !body) {
          throw new Error("Usage: `pinboard comments edit <commentId> --body \"...\"`");
        }
        const { actor, actorType } = getActor(flags);
        const res = await apiRequest<{ comment: CommentThread }>(
          config,
          `/api/comments/${encodeURIComponent(commentId)}`,
          {
            method: "PATCH",
            body: JSON.stringify({ body, actor, actorType }),
          }
        );
        output(asJson, res, `Updated comment #${res.comment.number} (${res.comment.id})`);
        return;
      }

      if (sub === "delete") {
        const commentId = positionals[2] || getStr(flags, "id");
        if (!commentId) throw new Error("Provide comment ID: `pinboard comments delete <commentId>`");
        const { actor, actorType } = getActor(flags);
        const res = await apiRequest<{ ok: boolean }>(
          config,
          `/api/comments/${encodeURIComponent(commentId)}`,
          {
            method: "DELETE",
            headers: {
              "X-Pinboard-Actor": actor,
              "X-Pinboard-Actor-Type": actorType,
            },
          }
        );
        output(asJson, res, `Deleted comment ${commentId}`);
        return;
      }

      throw new Error(`Unknown comments subcommand: ${sub}`);
    }

    // ---------- Revision Rounds ----------
    if (cmd === "rounds" || cmd === "round") {
      if (sub === "list" || !sub) {
        const { project, page } = await resolveExistingProjectAndPage(config, flags, { requirePage: true });
        const activeOnly = getBool(flags, "active");
        const q = new URLSearchParams();
        if (activeOnly) q.set("activeOnly", "1");
        const res = await apiRequest<{
          page: Page;
          rounds: RevisionRound[];
          watchers: Array<{ id: string; actor: string; connectedAt: string }>;
        }>(config, `/api/pages/${encodeURIComponent(page!.id)}/rounds?${q.toString()}`);
        const lines = res.rounds.length
          ? res.rounds.map(
              (r) =>
                `#${r.number} [${r.status.toUpperCase()}] (${r.id}) — ${r.commentIds.length} comment(s) · submitted by ${r.submittedBy} at ${r.submittedAt}`
            )
          : ["No revision rounds yet."];
        output(asJson, { project, ...res }, lines.join("\n"));
        return;
      }

      if (sub === "submit") {
        const { project, page } = await resolveExistingProjectAndPage(config, flags, { requirePage: true });
        const { actor, actorType } = getActor(flags);
        const res = await apiRequest<{ round: RevisionRound }>(
          config,
          `/api/pages/${encodeURIComponent(page!.id)}/rounds`,
          {
            method: "POST",
            body: JSON.stringify({ actor, actorType }),
          }
        );
        output(
          asJson,
          { project, page: page!, round: res.round },
          `Submitted revision round #${res.round.number} (${res.round.id}) with ${res.round.commentIds.length} comment(s)`
        );
        return;
      }

      if (sub === "claim") {
        const { project, page } = await resolveExistingProjectAndPage(config, flags, { requirePage: true });
        const { actor } = getActor(flags);
        const res = await apiRequest<{
          project: Project;
          page: Page;
          round: RevisionRound | null;
          claimedRounds: RevisionRound[];
        }>(config, `/api/pages/${encodeURIComponent(page!.id)}/rounds/claim`, {
          method: "POST",
          body: JSON.stringify({ actor }),
        });
        if (!res.round) {
          output(asJson, { project, page: page!, round: null, claimedRounds: res.claimedRounds }, "No pending revision rounds to claim.");
          return;
        }
        const url = buildPageUrl(config, project, page!);
        const comments = res.round.comments || [];
        const lines = [
          `Claimed revision round #${res.round.number} (${res.round.id}) — ${comments.length} comment(s)`,
          `URL: ${url}`,
          "",
          ...formatCommentLines(comments),
        ];
        output(asJson, { ...res, url }, lines.join("\n").trimEnd());
        return;
      }

      if (sub === "check") {
        const roundIdArg = positionals[2] && !positionals[2].startsWith("-") ? positionals[2] : getStr(flags, "round");
        let report: RoundCheckReport;
        if (roundIdArg) {
          report = await apiRequest<RoundCheckReport>(
            config,
            `/api/rounds/${encodeURIComponent(roundIdArg)}/check`
          );
        } else {
          const { page } = await resolveExistingProjectAndPage(config, flags, { requirePage: true });
          report = await apiRequest<RoundCheckReport>(
            config,
            `/api/pages/${encodeURIComponent(page!.id)}/check`
          );
        }
        output(asJson, report, report.markdown);
        if (!report.allResolved) {
          process.exitCode = 1;
        }
        return;
      }

      if (sub === "sheet" || sub === "sheets") {
        const roundIdArg = positionals[2] && !positionals[2].startsWith("-") ? positionals[2] : getStr(flags, "round");
        const maxPerSheet = getStr(flags, "max-per-sheet") ? Number(getStr(flags, "max-per-sheet")) : undefined;
        let res: {
          sheetPaths: string[];
          tiles: Array<{
            commentId: string;
            number: number;
            sheetPath: string;
            beforeCropFilePath: string | null;
            afterCropFilePath: string | null;
          }>;
        };
        if (roundIdArg) {
          res = await apiRequest(config, `/api/rounds/${encodeURIComponent(roundIdArg)}/sheets`, {
            method: "POST",
            body: JSON.stringify({ maxPerSheet }),
          });
        } else {
          const { page } = await resolveExistingProjectAndPage(config, flags, { requirePage: true });
          const status = getStr(flags, "status") || "all";
          res = await apiRequest(config, `/api/pages/${encodeURIComponent(page!.id)}/sheets`, {
            method: "POST",
            body: JSON.stringify({ status, maxPerSheet }),
          });
        }
        const outDir = getStr(flags, "out-dir");
        if (outDir && res.sheetPaths.length > 0) {
          const destDir = path.resolve(outDir);
          fs.mkdirSync(destDir, { recursive: true });
          res.sheetPaths = res.sheetPaths.map((src) => {
            const dest = path.join(destDir, path.basename(src));
            fs.copyFileSync(src, dest);
            return dest;
          });
        }
        const lines = res.sheetPaths.length
          ? res.sheetPaths.map((p) => p)
          : ["No comments to render on overview sheet."];
        output(asJson, res, lines.join("\n"));
        return;
      }

      if (sub === "complete" || sub === "cancel") {
        const roundId = positionals[2] || getStr(flags, "id");
        if (!roundId) throw new Error(`Provide round ID: \`pinboard rounds ${sub} <roundId>\``);
        const { actor, actorType } = getActor(flags);
        const res = await apiRequest<{ round: RevisionRound }>(
          config,
          `/api/rounds/${encodeURIComponent(roundId)}/${sub}`,
          {
            method: "POST",
            body: JSON.stringify({ actor, actorType }),
          }
        );
        output(
          asJson,
          res,
          `${sub === "complete" ? "Completed" : "Cancelled"} revision round #${res.round.number} (${res.round.id})`
        );
        return;
      }

      throw new Error(`Unknown rounds subcommand: ${sub}`);
    }

    // ---------- History ----------
    if (cmd === "history") {
      const limit = getStr(flags, "limit") || "50";
      const q = new URLSearchParams({ limit });
      if (getStr(flags, "page") || getStr(flags, "url")) {
        const { page } = await resolveExistingProjectAndPage(config, flags, { requirePage: true });
        q.set("pageId", page!.id);
      } else if (getStr(flags, "project")) {
        const { project } = await resolveExistingProjectAndPage(config, flags);
        q.set("projectId", project.id);
      }
      const res = await apiRequest<{ events: HistoryEvent[] }>(config, `/api/history?${q.toString()}`);
      const lines = res.events.map(
        (ev) => `[${ev.createdAt}] (${ev.actor}/${ev.actorType}) ${ev.summary}`
      );
      output(asJson, res, lines.length ? lines.join("\n") : "No history events.");
      return;
    }

    // ---------- Export ----------
    if (cmd === "export") {
      const { project, page } = await resolveExistingProjectAndPage(config, flags, { requirePage: true });
      const detail = await apiRequest<PageDetail>(config, `/api/pages/${encodeURIComponent(page!.id)}`);
      const url = buildPageUrl(config, project, page!);
      const fmt = getStr(flags, "format") || (asJson ? "json" : "markdown");
      if (fmt === "json") {
        console.log(JSON.stringify({ url, ...detail }, null, 2));
        return;
      }
      const lines = [
        `# ${project.name} — ${page!.title}`,
        `URL: ${url}`,
        "",
        `## Visuals (${detail.items.length})`,
        ...detail.items.map((i) => {
          const latest = i.revisions[i.revisions.length - 1];
          const commitSuffix = latest?.commitSha ? ` · \`${latest.commitSha.slice(0, 7)}\`` : "";
          return `- **${i.title}**${i.badge ? ` [${i.badge}]` : ""}${i.sourcePath ? ` (\`${i.sourcePath}\`)` : ""}${commitSuffix}`;
        }),
        "",
        `## Comments (${detail.comments.length})`,
        ...detail.comments.flatMap((c) => {
          const hasBox = c.width != null && c.height != null && c.width > 0 && c.height > 0;
          const areaSuffix = hasBox ? ` [area ${c.width}%×${c.height}%]` : "";
          const commitSuffix = c.resolvedCommitSha ? ` (${c.resolvedCommitSha.slice(0, 7)})` : "";
          return [
            `- **#${c.number} [${c.status}${commitSuffix}]** ${c.itemTitle || "Canvas"} @ ${c.x}%, ${c.y}%${areaSuffix} — ${c.author}: ${c.body || "(image attachment)"}`,
            ...(c.attachments || []).map((a) => `  - Attachment: \`${a.originalName}\` (${a.filePath})`),
            ...c.replies.flatMap((r) => [
              `  - ${r.author}${r.commitSha ? ` (\`${r.commitSha.slice(0, 7)}\`)` : ""}: ${r.body || "(image attachment)"}`,
              ...(r.attachments || []).map((a) => `    - Attachment: \`${a.originalName}\` (${a.filePath})`),
            ]),
          ];
        }),
      ];
      console.log(lines.join("\n"));
      return;
    }

    throw new Error(`Unknown command: ${cmd}. Run \`pinboard --help\` for usage.`);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (asJson) {
      console.error(JSON.stringify({ error: msg }));
    } else {
      console.error(`Error: ${msg}`);
    }
    process.exitCode = 1;
  }
}
