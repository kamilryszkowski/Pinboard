import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { getBaseUrl, getConfig, type PinboardConfig } from "../server/config.js";
import { parseImageMetadata } from "../server/image-meta.js";
import type {
  ActorType,
  CanvasItem,
  CommentThread,
  HistoryEvent,
  Page,
  PageDetail,
  Project,
  RevisionRound,
  Section,
  SectionOverflowReport,
  ServerEvent,
  WorkspaceTree,
} from "../shared/types.js";
import { buildPagePath, computeDisplaySize, slugify } from "../shared/utils.js";
import { PINBOARD_VERSION } from "../shared/version.js";
import { getActor, getBool, getStr, getStrList, type ParsedArgs, parseArgs } from "./args.js";
import { apiRequest, checkHealth, ensureServerRunning, isMatchingInstance, stopServer } from "./client.js";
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

function validateImageFilesUpFront(filePaths: string[], flags?: ParsedArgs["flags"]): void {
  const errors: string[] = [];
  const { actor, actorType } = flags ? getActor(flags) : { actor: "AI", actorType: "ai" as ActorType };
  const multi = filePaths.length > 1;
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
                replaceItemId: !multi ? getStr(flags, "replace") : "item_000000000000",
                sectionTitle: getStr(flags, "section"),
                layout: getStr(flags, "layout") || "column",
                revisionLabel: getStr(flags, "revision-label") || "After",
                commitSha: getStr(flags, "commit") || detectRepoContext().commitSha || "0".repeat(40),
                seedIfEmpty: true,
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

function buildPageUrl(config: PinboardConfig, project: Project, page: Page, query?: Record<string, string>): string {
  const base = getBaseUrl(config);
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
    const parentPage =
      pages.find((p) => p.id === parentCleaned) ||
      pages.find((p) => p.path === parentCleaned);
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
    const pageMatches =
      (target.parentPath === null && target.cleaned === detail.page.id) ||
      target.canonicalPath === detail.page.path ||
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
    const prefix = opts?.includePrefix && c.projectName && c.pageTitle ? `[${c.projectName} / ${c.pageTitle}] ` : "";
    lines.push(`${prefix}#${c.number} [${c.status.toUpperCase()}${commitTag}] (${c.id}) — ${loc}${src}`);
    if (c.body) lines.push(`  ${c.author}: ${c.body}`);
    if (c.cropFilePath) {
      const b = c.cropBounds;
      const bDesc = b ? ` (${b.x},${b.y} ${b.width}x${b.height}px)` : "";
      lines.push(`  [crop] ${c.cropFilePath}${bDesc}`);
    } else if (c.cropUnavailableReason) {
      const b = c.cropBounds;
      const bDesc = b ? ` (bounds ${b.x},${b.y} ${b.width}x${b.height}px)` : "";
      lines.push(`  [crop unavailable] ${c.cropUnavailableReason}${bDesc}`);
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
  pinboard <command> [options]

Server & Browser:
  pinboard status                         Show local server status & URL
  pinboard context [--json]               Show detected repo, worktree, branch & bound page
  pinboard start                          Start background Pinboard server
  pinboard stop                           Stop background Pinboard server
  pinboard open [--project p --page pg]   Open Pinboard (or a specific page) in browser
  pinboard --version                      Print Pinboard CLI version

Projects, Pages & Sections:
  pinboard project list [--json]
  pinboard project ensure [--project <name>] [--repo-path <path>] [--json]
  pinboard page list [--project <p>] [--json]
  pinboard page ensure --page <path> [--project <p>] [--parent <parent>] [--page-title <t>] [--json]
  pinboard page auto-layout --page <path> [--project <p>] [--json]
  pinboard section ensure --page <path> --title <name> [--color <#hex>] [--project <p>] [--json]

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
    --before-label <text>     Custom revision label for the --before image (default: "Before")
    --group <key>             Place related visuals side-by-side horizontally on the same row
    --slot <key>              Stable slot key — re-uploading adds v2/v3 onto the same card!
    --replace <itemId>        Add a new revision onto an existing item ID
    --revision-label <text>   Label for this revision (e.g. "Fixed spacing")
    --commit <sha>            Git commit SHA for this revision (auto-detected from HEAD)
    --layout <mode>           column | row | grid | compare (default: column)
    --author <name>           Actor name (default: "AI" or $PINBOARD_ACTOR)
    --json                    Structured JSON output

  pinboard batch [preview] --manifest <file.json | -> [--dry-run] [--fit-sections] [--archive-slot <slot>] [--archive-omitted] [--project <p>] [--page <pg>] [--json]
    Upload or preview a full organized review board (notes, columns, sections, pairs, shared references, archives) in one command.

  pinboard note add --page <path> --title <t> --body <text> [--project <p>] [--section <s>] [--slot <k>] [--color <#hex>]
  pinboard item archive (<itemId> | --slot <k> --page <path>) [--reason <text>] [--json]
  pinboard item unarchive (<itemId> | --slot <k> --page <path>) [--json]

Comments & Feedback Loop:
  pinboard comments list [--page <slug> | --url <url>] [--round <roundId>] [--project <p>] [--all] [--status open|resolved|all] [--json]
  pinboard comments watch [--page <slug> | --url <url>] [--project <p>] [--timeout 30m] [--author <name>] [--json]
  pinboard comments add --page <slug> [--item <id>] --x <n> --y <n> [--width <n> --height <n>] [--body <text>] [--attach <img...>] [--author <name>]
  pinboard comments reply <commentId> [--body <text>] [--attach <img...>] [--commit <sha>] [--author <name>] [--resolve]
  pinboard comments resolve <commentId> [--commit <sha>] [--author <name>]
  pinboard comments reopen <commentId> [--author <name>]
  pinboard comments edit <commentId> --body <text> [--author <name>]
  pinboard comments delete <commentId> [--author <name>]

Revision Rounds:
  pinboard rounds list [--page <slug> | --url <url>] [--active] [--json]
  pinboard rounds submit [--page <slug> | --url <url>] [--author <name>] [--json]
  pinboard rounds complete <roundId> [--author <name>] [--json]
  pinboard rounds cancel <roundId> [--author <name>] [--json]

History, Export & Skills:
  pinboard history [--project <p>] [--page <pg>] [--limit 50] [--json]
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

function itemMatchesContentHash(item: CanvasItem, contentHash: string): boolean {
  const activeRev =
    item.revisions.find((r) => r.id === item.currentRevisionId) ||
    item.revisions[item.revisions.length - 1];
  if (!activeRev) return false;
  if (activeRev.contentHash) return activeRev.contentHash === contentHash;
  return activeRev.assetFilename.startsWith(`${contentHash.slice(0, 12)}-`);
}

async function tryLoadExistingPageDetail(
  config: PinboardConfig,
  flags: ParsedArgs["flags"]
): Promise<PageDetail | null> {
  try {
    const resolved = await resolveExistingProjectAndPage(config, flags, {
      requirePage: true,
      strictPath: true,
    });
    if (!resolved.page) return null;
    return await apiRequest<PageDetail>(config, `/api/pages/${encodeURIComponent(resolved.page.id)}`);
  } catch (err) {
    if (err instanceof TargetNotFoundError) {
      return null;
    }
    throw err;
  }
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
    // ---------- Server & Browser ----------
    if (cmd === "status") {
      const health = await checkHealth(config);
      const url = getBaseUrl(config);
      const matches = health ? isMatchingInstance(health, config) : false;
      output(
        asJson,
        { running: !!health && matches, portOccupiedByOtherInstance: !!health && !matches, url, health, homeDir: config.homeDir },
        health
          ? matches
            ? `Pinboard running at ${url} (pid ${health.pid}, data: ${health.homeDir})`
            : `Port ${config.port} is occupied by a DIFFERENT Pinboard instance (data: ${health.homeDir}, expected: ${config.homeDir})`
          : `Pinboard is not running (expected ${url}). Run \`pinboard start\` or any upload command to auto-start.`
      );
      return;
    }

    if (cmd === "context") {
      const ctx = detectRepoContext();
      const binding = readWorktreeBinding(ctx);
      const base = getBaseUrl(config);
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
        if (page) url = buildPageUrl(config, project, page);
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
        const res = await apiRequest<{ project: Project; pages: Page[] }>(
          config,
          `/api/projects/${encodeURIComponent(project.id)}/pages`
        );
        const lines = res.pages.length
          ? res.pages.map(
              (pg) =>
                `- ${pg.path} ("${pg.title}") · ${pg.itemCount ?? 0} item(s) · ${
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
      validateImageFilesUpFront(beforeFile ? [beforeFile, files[0]] : files, flags);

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
      const { manifest, fileInfoByPath, normalizedColumns, normalizedArchiveSlots } = validateBatchManifest(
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

      const cliArchiveSlots = getStrList(flags, "archive-slot").map((s) => ({
        slotKey: s.trim(),
        reason: getStr(flags, "archive-reason") || undefined,
      }));
      const explicitArchives = new Map<string, BatchArchiveEntry>();
      for (const a of [...normalizedArchiveSlots, ...cliArchiveSlots]) {
        if (a.slotKey && !explicitArchives.has(a.slotKey)) {
          explicitArchives.set(a.slotKey, a);
        }
      }
      const archiveOmitted =
        "archive-omitted" in flags ? getBool(flags, "archive-omitted") : manifest.archiveOmitted === true;
      const fitSections =
        "fit-sections" in flags ? getBool(flags, "fit-sections") : manifest.fitSections === true;

      // Load existing page detail read-only for pre-flight validation, preview, and omitted-slot checks
      const existingDetail = await tryLoadExistingPageDetail(config, mergedFlags);
      const existingActiveItems = existingDetail?.items || [];
      const existingArchivedItems = existingDetail?.archivedItems || [];
      const existingAllItems = [...existingActiveItems, ...existingArchivedItems];
      const existingBySlot = new Map<string, CanvasItem>();
      for (const it of existingAllItems) {
        if (it.slotKey) existingBySlot.set(it.slotKey, it);
      }
      const existingSectionById = new Map<string, Section>(
        (existingDetail?.sections || []).map((s) => [s.id, s])
      );
      // Project existing + newly ensured sections using the exact geometry & alias lookup of db.ensureSection
      // BEFORE running preflight so `refSection` and `columns` validate against the exact resolved section set!
      const projectedSections: Array<Pick<Section, "id" | "slug" | "title" | "x" | "y" | "width" | "height">> = (
        existingDetail?.sections || []
      ).map((s) => ({
        id: s.id,
        slug: s.slug,
        title: s.title,
        x: s.x,
        y: s.y,
        width: s.width,
        height: s.height,
      }));
      const persistedSectionIds = new Set((existingDetail?.sections || []).map((s) => s.id));
      const projectedSectionById = new Map(projectedSections.map((s) => [s.id, s]));
      const findProjectedSectionByName = (title: string) => {
        const trimmed = title.trim();
        const lower = trimmed.toLowerCase();
        const sSlug = slugify(trimmed);
        return (
          projectedSections.find((s) => persistedSectionIds.has(s.id) && s.id === trimmed) ||
          projectedSections.find((s) => s.slug === sSlug) ||
          projectedSections.find((s) => s.title.trim().toLowerCase() === lower) ||
          projectedSections.find((s) => slugify(s.title) === sSlug)
        );
      };
      const ensureProjectedSection = (title: string) => {
        if (findProjectedSectionByName(title)) return;
        const sSlug = slugify(title);
        const bottoms: number[] = projectedSections.map((s) => s.y + s.height);
        for (const it of existingActiveItems) {
          if (!it.sectionId) bottoms.push(it.y + it.height + 76);
        }
        const defaultY = bottoms.length > 0 ? Math.max(...bottoms) + 120 : 80;
        const synthSec = {
          id: `new_sec_${projectedSections.length}`,
          slug: sSlug,
          title: title.trim(),
          x: 80,
          y: defaultY,
          width: 960,
          height: 560,
        };
        projectedSections.push(synthSec);
        projectedSectionById.set(synthSec.id, synthSec);
      };
      for (const sec of manifest.sections || []) ensureProjectedSection(sec.title);
      for (const colNames of normalizedColumns || []) {
        for (const name of colNames) ensureProjectedSection(name);
      }
      for (const n of manifest.notes || []) {
        if (n.section) ensureProjectedSection(n.section);
      }
      for (const it of manifest.items || []) {
        if (it.section) ensureProjectedSection(it.section);
      }

      // Collect all slotKeys that will exist once this batch runs
      const manifestSlotKeys = new Set<string>();
      for (const n of manifest.notes || []) {
        if (n.slotKey) manifestSlotKeys.add(n.slotKey);
      }
      for (const it of manifest.items || []) {
        if (it.slotKey) manifestSlotKeys.add(it.slotKey);
      }

      // Compute the exact final active slot set (after explicit archives & archiveOmitted)
      const finalArchivedSlotKeys = new Set<string>(explicitArchives.keys());
      if (archiveOmitted) {
        for (const it of existingActiveItems) {
          if (it.slotKey && !manifestSlotKeys.has(it.slotKey)) {
            finalArchivedSlotKeys.add(it.slotKey);
          }
        }
      }
      const finalActiveSlotKeys = new Set<string>();
      for (const it of existingActiveItems) {
        if (it.slotKey && !finalArchivedSlotKeys.has(it.slotKey)) {
          finalActiveSlotKeys.add(it.slotKey);
        }
      }
      for (const sk of manifestSlotKeys) {
        if (!finalArchivedSlotKeys.has(sk)) {
          finalActiveSlotKeys.add(sk);
        }
      }

      // Validate slot kind compatibility, active reference destinations, reference acyclicity,
      // and resolved section uniqueness in `columns` up front
      const preflightErrors: string[] = [];

      if (normalizedColumns) {
        const seenResolvedColSections = new Map<string, string>();
        for (const colNames of normalizedColumns) {
          for (const name of colNames) {
            const resolvedSec = findProjectedSectionByName(name);
            const canonicalKey = resolvedSec ? `id:${resolvedSec.id}` : `slug:${slugify(name)}`;
            const prevName = seenResolvedColSections.get(canonicalKey);
            if (prevName) {
              preflightErrors.push(
                `Section "${name}" resolves to the same section as "${prevName}" and cannot appear more than once in "columns".`
              );
            } else {
              seenResolvedColSections.set(canonicalKey, name);
            }
          }
        }
      }

      for (const note of manifest.notes || []) {
        if (note.slotKey) {
          const existing = existingBySlot.get(note.slotKey);
          if (existing && existing.kind !== "note") {
            preflightErrors.push(
              `Note slot "${note.slotKey}" already exists as kind "${existing.kind}" and cannot be replaced with a note.`
            );
          }
        }
      }

      const existingActiveByIdForGraph = new Map(existingActiveItems.map((it) => [it.id, it]));
      const nodeKeyForItem = (it: CanvasItem) => (it.slotKey ? `slot:${it.slotKey}` : `id:${it.id}`);
      const refEdgeByNode = new Map<string, string>();
      const nodeDisplayLabel = new Map<string, string>();
      for (const it of existingActiveItems) {
        if (it.slotKey && finalArchivedSlotKeys.has(it.slotKey)) continue;
        const fromNode = nodeKeyForItem(it);
        nodeDisplayLabel.set(fromNode, it.slotKey || it.title || it.id);
        if (it.kind !== "reference") continue;
        let toNode: string | null = null;
        if (it.refSlotKey) {
          toNode = `slot:${it.refSlotKey}`;
        } else if (it.refItemId) {
          const tgt = existingActiveByIdForGraph.get(it.refItemId);
          if (tgt) toNode = nodeKeyForItem(tgt);
        }
        if (toNode) refEdgeByNode.set(fromNode, toNode);
      }

      for (const entry of manifest.items || []) {
        const isRef = Boolean(entry.refSlotKey || entry.refSection);
        const expectedKind = isRef ? "reference" : "image";
        if (entry.slotKey) {
          const existing = existingBySlot.get(entry.slotKey);
          if (existing && existing.kind !== expectedKind) {
            preflightErrors.push(
              `Slot "${entry.slotKey}" already exists as kind "${existing.kind}" and cannot be replaced with kind "${expectedKind}".`
            );
          }
        }
        if (entry.refSlotKey) {
          if (finalArchivedSlotKeys.has(entry.refSlotKey)) {
            preflightErrors.push(
              `Reference item "${entry.title}" points to refSlotKey "${entry.refSlotKey}" which will be archived by this batch.`
            );
          } else if (!finalActiveSlotKeys.has(entry.refSlotKey)) {
            const existingTarget = existingBySlot.get(entry.refSlotKey);
            if (existingTarget?.archivedAt) {
              preflightErrors.push(
                `Reference item "${entry.title}" points to archived refSlotKey "${entry.refSlotKey}" (restore it first or include it in this batch).`
              );
            } else {
              preflightErrors.push(
                `Reference item "${entry.title}" points to unknown refSlotKey "${entry.refSlotKey}" (not in batch or active page).`
              );
            }
          }
          if (entry.slotKey) {
            const fromNode = `slot:${entry.slotKey}`;
            nodeDisplayLabel.set(fromNode, entry.slotKey);
            refEdgeByNode.set(fromNode, `slot:${entry.refSlotKey}`);
          }
        } else if (entry.slotKey) {
          refEdgeByNode.delete(`slot:${entry.slotKey}`);
        }
        if (entry.refSection && !findProjectedSectionByName(entry.refSection)) {
          preflightErrors.push(
            `Reference item "${entry.title}" points to unknown refSection "${entry.refSection}" (not in batch or existing page).`
          );
        }
      }

      // Detect circular reference chains across BOTH slotted and unslotted references (e.g. A -> unslotted -> B -> A)
      const cycleVisited = new Set<string>();
      for (const startNode of refEdgeByNode.keys()) {
        if (cycleVisited.has(startNode)) continue;
        const pathSet = new Set<string>();
        let cur: string | undefined = startNode;
        while (cur && refEdgeByNode.has(cur)) {
          if (pathSet.has(cur)) {
            const label =
              nodeDisplayLabel.get(cur) || (cur.startsWith("slot:") ? cur.slice(5) : cur.slice(3));
            preflightErrors.push(`Circular reference detected involving slot "${label}".`);
            break;
          }
          pathSet.add(cur);
          cycleVisited.add(cur);
          cur = refEdgeByNode.get(cur);
        }
      }

      // Ensure no remaining active existing reference would be left dangling by an archive
      for (const it of existingActiveItems) {
        if (it.kind !== "reference") continue;
        if (it.slotKey && finalArchivedSlotKeys.has(it.slotKey)) continue;
        // Skip if this reference slot is being retargeted by the current batch
        if (it.slotKey && manifestSlotKeys.has(it.slotKey)) continue;
        const targetItem = it.refItemId
          ? existingAllItems.find((cand) => cand.id === it.refItemId)
          : it.refSlotKey
            ? existingBySlot.get(it.refSlotKey)
            : undefined;
        const targetSlot = it.refSlotKey ?? targetItem?.slotKey ?? null;
        if (targetSlot && finalArchivedSlotKeys.has(targetSlot)) {
          preflightErrors.push(
            `Cannot archive slot "${targetSlot}" because active reference "${it.title}"${it.slotKey ? ` (slot: ${it.slotKey})` : ""} still targets it. Archive or retarget the reference first.`
          );
        }
      }

      for (const slotKey of explicitArchives.keys()) {
        if (manifestSlotKeys.has(slotKey)) {
          preflightErrors.push(`Slot "${slotKey}" cannot be both published and archived in the same batch.`);
        }
      }
      if (preflightErrors.length > 0) {
        throw new Error(`Batch aborted before modifying Pinboard:\n${preflightErrors.map((e) => `- ${e}`).join("\n")}`);
      }

      // Map open comments per item for omitted-slot & archive flagging
      const openCommentsByItem = new Map<string, string[]>();
      for (const c of existingDetail?.comments || []) {
        if (c.status === "open" && c.itemId) {
          const list = openCommentsByItem.get(c.itemId) || [];
          list.push(c.id);
          openCommentsByItem.set(c.itemId, list);
        }
      }

      // Build preview / diff analysis (shared model of final state for both --dry-run and post-publish warnings)
      const newSlots: Array<Record<string, unknown>> = [];
      const revisedSlots: Array<Record<string, unknown>> = [];
      const unchangedSlots: Array<Record<string, unknown>> = [];
      const omittedSlots: Array<Record<string, unknown>> = [];
      const toArchiveSlots: Array<Record<string, unknown>> = [];
      const previewWarnings: string[] = [];
      const predictedOverflows: SectionOverflowReport[] = [];

      interface ProjectedItem {
        id: string;
        slotKey: string | null;
        title: string;
        kind: "image" | "note" | "reference";
        sectionId: string | null;
        pairGroup: string | null;
        x: number;
        y: number;
        width: number;
        height: number;
      }

      const resolveSectionIdByTitle = (title?: string | null): string | null => {
        if (!title) return null;
        return findProjectedSectionByName(title)?.id ?? null;
      };

      // Mirror Stage A vs Stage C archive deferral so placement during Stage B sees the exact
      // same active items as the server (retiring items referenced by retargeted refs stay active
      // during placement and are archived afterward before overflow calculation).
      const previewRetiringItems = existingActiveItems.filter(
        (it) => Boolean(it.slotKey && finalArchivedSlotKeys.has(it.slotKey))
      );
      const previewRetiringIds = new Set(previewRetiringItems.map((it) => it.id));
      const previewDeferredArchiveIds = new Set<string>();
      const previewActiveNonRetiringRefs = existingActiveItems.filter(
        (it) => it.kind === "reference" && !previewRetiringIds.has(it.id)
      );
      const previewRefPointsTo = (ref: CanvasItem, target: CanvasItem): boolean =>
        ref.refItemId === target.id || Boolean(target.slotKey && ref.refSlotKey === target.slotKey);
      for (const item of previewRetiringItems) {
        if (previewActiveNonRetiringRefs.some((r) => previewRefPointsTo(r, item))) {
          previewDeferredArchiveIds.add(item.id);
        }
      }
      let previewProp = true;
      while (previewProp) {
        previewProp = false;
        for (const src of previewRetiringItems) {
          if (!previewDeferredArchiveIds.has(src.id) || src.kind !== "reference") continue;
          for (const dst of previewRetiringItems) {
            if (!previewDeferredArchiveIds.has(dst.id) && previewRefPointsTo(src, dst)) {
              previewDeferredArchiveIds.add(dst.id);
              previewProp = true;
            }
          }
        }
      }

      const projectedById = new Map<string, ProjectedItem>();
      for (const it of existingActiveItems) {
        if (previewRetiringIds.has(it.id) && !previewDeferredArchiveIds.has(it.id)) {
          continue;
        }
        projectedById.set(it.id, {
          id: it.id,
          slotKey: it.slotKey,
          title: it.title,
          kind: it.kind,
          sectionId: it.sectionId,
          pairGroup: it.pairGroup,
          x: it.x,
          y: it.y,
          width: it.width,
          height: it.height,
        });
      }

      const projectNextPos = (
        sectionId: string | null,
        pairGroup: string | null,
        layoutMode: "column" | "row",
        itemWidth = 380,
        itemHeight = 220
      ): { x: number; y: number } => {
        const sec = sectionId ? projectedSectionById.get(sectionId) : null;
        const originX = sec ? sec.x + 48 : 80;
        const originY = sec ? sec.y + 88 : 80;
        const siblings = Array.from(projectedById.values()).filter(
          (p) => (p.sectionId ?? null) === (sectionId ?? null)
        );
        const avoidRootSectionOverlap = (candidate: { x: number; y: number }): { x: number; y: number } => {
          if (sectionId || projectedSections.length === 0) return candidate;
          const h = Math.max(1, itemHeight) + 76;
          const overlaps = projectedSections.some((s) =>
            rectsOverlap(candidate.x, candidate.y, itemWidth, h, s.x, s.y, s.width, s.height)
          );
          if (!overlaps) return candidate;
          let maxBottom = 80;
          for (const s of projectedSections) {
            maxBottom = Math.max(maxBottom, s.y + s.height);
          }
          for (const sib of siblings) {
            maxBottom = Math.max(maxBottom, sib.y + sib.height + (sib.kind === "image" ? 76 : 24));
          }
          return { x: originX, y: maxBottom + 72 };
        };
        if (siblings.length === 0) return avoidRootSectionOverlap({ x: originX, y: originY });
        if (pairGroup) {
          const groupSiblings = siblings.filter((p) => p.pairGroup === pairGroup);
          if (groupSiblings.length > 0) {
            return avoidRootSectionOverlap({
              x: Math.max(...groupSiblings.map((p) => p.x + p.width)) + 56,
              y: Math.min(...groupSiblings.map((p) => p.y)),
            });
          }
        }
        if (layoutMode === "row") {
          return avoidRootSectionOverlap({
            x: Math.max(...siblings.map((p) => p.x + p.width)) + 56,
            y: originY,
          });
        }
        const maxBottom = Math.max(
          ...siblings.map((p) => p.y + p.height + (p.kind === "image" ? 76 : 24))
        );
        return avoidRootSectionOverlap({ x: originX, y: maxBottom + 72 });
      };

      const rectsOverlap = (
        ax: number,
        ay: number,
        aw: number,
        ah: number,
        bx: number,
        by: number,
        bw: number,
        bh: number
      ) => ax < bx + bw && ax + aw > bx && ay < by + bh && ay + ah > by;

      // Mirror server findCollisionFreePlacement 1:1 so restored items predict exact coordinates & overflow
      const projectRestoredPos = (
        existing: CanvasItem,
        targetSecId: string | null,
        width: number,
        height: number,
        pairGroup: string | null,
        layoutMode: "column" | "row"
      ): { x: number; y: number } => {
        const chrome = existing.kind === "image" ? 76 : 24;
        const others = Array.from(projectedById.values()).filter((p) => p.id !== existing.id);
        if (targetSecId) {
          const ownSec = projectedSectionById.get(targetSecId);
          const outOfOwnSection = Boolean(
            ownSec &&
              (existing.x < ownSec.x ||
                existing.y < ownSec.y ||
                existing.x >= ownSec.x + ownSec.width ||
                existing.y >= ownSec.y + ownSec.height)
          );
          const overlapsAnyItem = others.some((other) =>
            rectsOverlap(
              existing.x,
              existing.y,
              width,
              height + chrome,
              other.x,
              other.y,
              other.width,
              other.height + (other.kind === "image" ? 76 : 24)
            )
          );
          const overlapsOtherSection = projectedSections.some(
            (otherSec) =>
              otherSec.id !== targetSecId &&
              rectsOverlap(
                existing.x,
                existing.y,
                width,
                height + chrome,
                otherSec.x,
                otherSec.y,
                otherSec.width,
                otherSec.height
              )
          );
          if (!outOfOwnSection && !overlapsAnyItem && !overlapsOtherSection) {
            return { x: existing.x, y: existing.y };
          }
          const next = projectNextPos(targetSecId, pairGroup, "column", width, height);
          const siblings = others.filter((p) => p.sectionId === targetSecId);
          const overlappingSiblings = siblings.filter((other) =>
            rectsOverlap(
              next.x,
              next.y,
              width,
              height + chrome,
              other.x,
              other.y,
              other.width,
              other.height + (other.kind === "image" ? 76 : 24)
            )
          );
          if (overlappingSiblings.length > 0) {
            const overlapsSameOrAbove = overlappingSiblings.some((other) => other.y <= next.y);
            if (!overlapsSameOrAbove) {
              const minOverlapY = Math.min(...overlappingSiblings.map((o) => o.y));
              const requiredTop = next.y + height + chrome + 72;
              const dy = requiredTop - minOverlapY;
              if (dy > 0) {
                for (const sib of siblings) {
                  if (sib.y >= minOverlapY) {
                    sib.y += dy;
                  }
                }
              }
              return next;
            }
            const originX = ownSec ? ownSec.x + 48 : 80;
            const maxBottom = Math.max(
              ...siblings.map((o) => o.y + o.height + (o.kind === "image" ? 76 : 24))
            );
            return { x: originX, y: maxBottom + 72 };
          }
          return next;
        }
        const collides = (cx: number, cy: number): boolean => {
          for (const other of others) {
            if (
              rectsOverlap(
                cx,
                cy,
                width,
                height + chrome,
                other.x,
                other.y,
                other.width,
                other.height + (other.kind === "image" ? 76 : 24)
              )
            ) {
              return true;
            }
          }
          for (const sec of projectedSections) {
            if (rectsOverlap(cx, cy, width, height + chrome, sec.x, sec.y, sec.width, sec.height)) {
              return true;
            }
          }
          return false;
        };
        if (!collides(existing.x, existing.y)) {
          return { x: existing.x, y: existing.y };
        }
        const candidate = projectNextPos(null, pairGroup, layoutMode, width, height);
        if (!collides(candidate.x, candidate.y)) {
          return candidate;
        }
        let maxBottom = 80;
        for (const other of others) {
          maxBottom = Math.max(maxBottom, other.y + other.height + (other.kind === "image" ? 76 : 24));
        }
        for (const sec of projectedSections) {
          maxBottom = Math.max(maxBottom, sec.y + sec.height);
        }
        return { x: 80, y: maxBottom + 72 };
      };

      let syntheticIdx = 0;
      for (const note of manifest.notes || []) {
        const existing = note.slotKey ? existingBySlot.get(note.slotKey) : undefined;
        const targetSecId = note.section !== undefined ? resolveSectionIdByTitle(note.section) : (existing?.sectionId ?? null);
        if (!existing) {
          newSlots.push({
            kind: "note",
            slotKey: note.slotKey ?? null,
            title: note.title,
            section: note.section ?? null,
          });
          const pos = projectNextPos(targetSecId, null, "row", 380, 220);
          const synthId = `new_note_${syntheticIdx++}`;
          projectedById.set(synthId, {
            id: synthId,
            slotKey: note.slotKey ?? null,
            title: note.title,
            kind: "note",
            sectionId: targetSecId,
            pairGroup: null,
            x: pos.x,
            y: pos.y,
            width: 380,
            height: 220,
          });
        } else {
          const wasArchived = Boolean(existing.archivedAt);
          const existingSecTitle = existing.sectionId ? existingSectionById.get(existing.sectionId)?.title ?? null : null;
          const sectionChanged =
            note.section !== undefined && targetSecId !== (existing.sectionId ?? null);
          const nextNoteColor = note.color || "#FEF9C3";
          const changed =
            wasArchived ||
            sectionChanged ||
            existing.title !== note.title.trim() ||
            (existing.noteBody ?? "") !== note.body ||
            (note.color !== undefined && (existing.noteColor ?? "#FEF9C3") !== nextNoteColor);
          const entry = {
            kind: "note",
            itemId: existing.id,
            slotKey: note.slotKey ?? null,
            title: note.title,
            section: note.section !== undefined ? note.section : existingSecTitle,
            ...(wasArchived ? { wasArchived: true } : {}),
          };
          if (changed) revisedSlots.push(entry);
          else unchangedSlots.push(entry);

          const curPos = wasArchived
            ? projectRestoredPos(existing, targetSecId, existing.width, existing.height, null, "row")
            : { x: existing.x, y: existing.y };
          projectedById.set(existing.id, {
            id: existing.id,
            slotKey: existing.slotKey,
            title: note.title,
            kind: "note",
            sectionId: targetSecId,
            pairGroup: null,
            x: curPos.x,
            y: curPos.y,
            width: existing.width,
            height: existing.height,
          });
        }
      }

      // Shared dynamic reference scheduler used by BOTH preview and publish Pass 2 so reference
      // creation & retargeting follow the exact same dependency-safe order in both modes.
      type ManifestItemEntry = NonNullable<BatchManifest["items"]>[number];
      const scheduleReferenceIndices = (
        itemsList: ManifestItemEntry[],
        initialAvailableSlots: Set<string>,
        initialEdgeMap: Map<string, string>
      ): number[] => {
        const refIdxs: number[] = [];
        for (let i = 0; i < itemsList.length; i++) {
          const entry = itemsList[i];
          if (entry.refSlotKey || entry.refSection) refIdxs.push(i);
        }
        if (refIdxs.length === 0) return [];
        const availableSlots = new Set(initialAvailableSlots);
        const currentEdge = new Map(initialEdgeMap);
        const reachesInGraph = (startNode: string, targetNode: string): boolean => {
          const seen = new Set<string>();
          let cur: string | undefined = startNode;
          while (cur && !seen.has(cur)) {
            if (cur === targetNode) return true;
            seen.add(cur);
            cur = currentEdge.get(cur);
          }
          return false;
        };
        const ordered: number[] = [];
        const pending = [...refIdxs];
        while (pending.length > 0) {
          let pickedPos = -1;
          for (let p = 0; p < pending.length; p++) {
            const idx = pending[p];
            const entry = itemsList[idx];
            const tgt = entry.refSlotKey;
            if (tgt && !availableSlots.has(tgt)) continue;
            if (tgt && entry.slotKey && reachesInGraph(`slot:${tgt}`, `slot:${entry.slotKey}`)) continue;
            pickedPos = p;
            break;
          }
          if (pickedPos === -1) pickedPos = 0;
          const [idx] = pending.splice(pickedPos, 1);
          ordered.push(idx);
          const entry = itemsList[idx];
          if (entry.slotKey) {
            availableSlots.add(entry.slotKey);
            if (entry.refSlotKey) {
              currentEdge.set(`slot:${entry.slotKey}`, `slot:${entry.refSlotKey}`);
            } else {
              currentEdge.delete(`slot:${entry.slotKey}`);
            }
          }
        }
        return ordered;
      };

      // Precompute final section ID per slotKey across all notes & items so reference preview comparison
      // is completely independent of manifest order (even when a referenced reference moves sections).
      const finalSectionIdBySlot = new Map<string, string | null>();
      for (const it of existingActiveItems) {
        if (it.slotKey) finalSectionIdBySlot.set(it.slotKey, it.sectionId ?? null);
      }
      for (const n of manifest.notes || []) {
        if (!n.slotKey) continue;
        const ex = existingBySlot.get(n.slotKey);
        finalSectionIdBySlot.set(
          n.slotKey,
          n.section !== undefined ? resolveSectionIdByTitle(n.section) : (ex?.sectionId ?? null)
        );
      }
      for (const it of manifest.items || []) {
        if (!it.slotKey) continue;
        const ex = existingBySlot.get(it.slotKey);
        finalSectionIdBySlot.set(
          it.slotKey,
          it.section !== undefined ? resolveSectionIdByTitle(it.section) : (ex?.sectionId ?? null)
        );
      }
      const normOptStr = (v?: string | null): string | null => (v ? v : null);

      const projectEntry = (entry: ManifestItemEntry) => {
        const existing = entry.slotKey ? existingBySlot.get(entry.slotKey) : undefined;
        const isRef = Boolean(entry.refSlotKey || entry.refSection);
        const targetSecId =
          entry.section !== undefined ? resolveSectionIdByTitle(entry.section) : (existing?.sectionId ?? null);

        if (isRef) {
          const refW = entry.width ?? existing?.width ?? 380;
          const refH = entry.height ?? existing?.height ?? 150;
          if (!existing) {
            newSlots.push({
              kind: "reference",
              slotKey: entry.slotKey ?? null,
              title: entry.title,
              section: entry.section ?? null,
              refSlotKey: entry.refSlotKey ?? null,
              refSection: entry.refSection ?? null,
            });
            const autoPos =
              entry.x !== undefined && entry.y !== undefined
                ? null
                : projectNextPos(targetSecId, entry.group ?? null, "column", refW, refH);
            const pos = {
              x: entry.x ?? autoPos!.x,
              y: entry.y ?? autoPos!.y,
            };
            const synthId = `new_ref_${syntheticIdx++}`;
            projectedById.set(synthId, {
              id: synthId,
              slotKey: entry.slotKey ?? null,
              title: entry.title,
              kind: "reference",
              sectionId: targetSecId,
              pairGroup: entry.group ?? null,
              x: pos.x,
              y: pos.y,
              width: refW,
              height: refH,
            });
          } else {
            const wasArchived = Boolean(existing.archivedAt);
            const existingSecTitle = existing.sectionId
              ? existingSectionById.get(existing.sectionId)?.title ?? null
              : null;
            const sectionChanged =
              entry.section !== undefined && targetSecId !== (existing.sectionId ?? null);
            const nextRefSlotKey = entry.refSlotKey ?? null;
            const targetSlotChanged = nextRefSlotKey !== (existing.refSlotKey ?? null);
            let expectedRefSectionId: string | null = null;
            if (entry.refSection) {
              expectedRefSectionId = resolveSectionIdByTitle(entry.refSection);
            } else if (nextRefSlotKey) {
              expectedRefSectionId = finalSectionIdBySlot.has(nextRefSlotKey)
                ? finalSectionIdBySlot.get(nextRefSlotKey)!
                : (existingBySlot.get(nextRefSlotKey)?.sectionId ?? null);
            }
            const targetSecChanged = expectedRefSectionId !== (existing.refSectionId ?? null);
            const geomChanged =
              (entry.x !== undefined && entry.x !== existing.x) ||
              (entry.y !== undefined && entry.y !== existing.y) ||
              (entry.width !== undefined && entry.width !== existing.width) ||
              (entry.height !== undefined && entry.height !== existing.height);
            const changed =
              wasArchived ||
              sectionChanged ||
              geomChanged ||
              existing.title !== entry.title.trim() ||
              targetSlotChanged ||
              targetSecChanged ||
              (entry.caption !== undefined && (existing.caption ?? null) !== normOptStr(entry.caption)) ||
              (entry.badge !== undefined && (existing.badge ?? null) !== normOptStr(entry.badge)) ||
              (entry.group !== undefined && (existing.pairGroup ?? null) !== normOptStr(entry.group));
            const info = {
              kind: "reference",
              itemId: existing.id,
              slotKey: entry.slotKey ?? null,
              title: entry.title,
              section: entry.section !== undefined ? entry.section : existingSecTitle,
              refSlotKey: entry.refSlotKey ?? null,
              refSection: entry.refSection ?? null,
              ...(wasArchived ? { wasArchived: true } : {}),
            };
            if (changed) revisedSlots.push(info);
            else unchangedSlots.push(info);

            const nextRefPairGroup = entry.group !== undefined ? entry.group : (existing.pairGroup ?? null);
            const curPos =
              entry.x !== undefined || entry.y !== undefined
                ? { x: entry.x ?? existing.x, y: entry.y ?? existing.y }
                : wasArchived
                  ? projectRestoredPos(
                      existing,
                      targetSecId,
                      refW,
                      refH,
                      nextRefPairGroup,
                      "column"
                    )
                  : { x: existing.x, y: existing.y };
            projectedById.set(existing.id, {
              id: existing.id,
              slotKey: existing.slotKey,
              title: entry.title,
              kind: "reference",
              sectionId: targetSecId,
              pairGroup: nextRefPairGroup,
              x: curPos.x,
              y: curPos.y,
              width: refW,
              height: refH,
            });
          }
          return;
        }

        const primaryFile = path.resolve(baseDir, entry.afterFile || entry.file!);
        const fileInfo = fileInfoByPath.get(primaryFile)!;
        const nextDisplay = computeDisplaySize(fileInfo.width, fileInfo.height);
        const explicitW =
          entry.width ??
          (entry.height !== undefined && fileInfo.height > 0
            ? Math.max(1, Math.round(entry.height * (fileInfo.width / fileInfo.height)))
            : undefined);
        const explicitH =
          entry.height ??
          (entry.width !== undefined && fileInfo.width > 0
            ? Math.max(1, Math.round(entry.width * (fileInfo.height / fileInfo.width)))
            : undefined);
        const nextW = explicitW ?? nextDisplay.width;
        const nextH = explicitH ?? nextDisplay.height;

        if (!existing) {
          newSlots.push({
            kind: "image",
            slotKey: entry.slotKey ?? null,
            title: entry.title,
            section: entry.section ?? null,
            pairGroup: entry.group ?? null,
            dimensions: { width: fileInfo.width, height: fileInfo.height },
          });
          const autoPos =
            entry.x !== undefined && entry.y !== undefined
              ? null
              : projectNextPos(targetSecId, entry.group ?? null, "column", nextW, nextH);
          const pos = {
            x: entry.x ?? autoPos!.x,
            y: entry.y ?? autoPos!.y,
          };
          const synthId = `new_img_${syntheticIdx++}`;
          projectedById.set(synthId, {
            id: synthId,
            slotKey: entry.slotKey ?? null,
            title: entry.title,
            kind: "image",
            sectionId: targetSecId,
            pairGroup: entry.group ?? null,
            x: pos.x,
            y: pos.y,
            width: nextW,
            height: nextH,
          });
        } else {
          const wasArchived = Boolean(existing.archivedAt);
          const sameContent = itemMatchesContentHash(existing, fileInfo.contentHash);
          const activeRev =
            existing.revisions.find((r) => r.id === existing.currentRevisionId) ||
            existing.revisions[existing.revisions.length - 1];
          const existingSecTitle = existing.sectionId
            ? existingSectionById.get(existing.sectionId)?.title ?? null
            : null;
          const projectedW = sameContent
            ? (explicitW ?? existing.width)
            : (explicitW ?? (existing.width > 0 ? existing.width : nextW));
          const projectedH = sameContent
            ? (explicitH ?? existing.height)
            : (explicitH ??
                (fileInfo.width > 0
                  ? Math.max(1, Math.round(projectedW * (fileInfo.height / fileInfo.width)))
                  : nextH));
          const geomChanged =
            (entry.x !== undefined && entry.x !== existing.x) ||
            (entry.y !== undefined && entry.y !== existing.y) ||
            projectedW !== existing.width ||
            projectedH !== existing.height;
          const metadataChanged =
            geomChanged ||
            (entry.title && entry.title.trim() !== existing.title) ||
            (entry.caption !== undefined && (existing.caption ?? null) !== normOptStr(entry.caption)) ||
            (entry.sourcePath !== undefined && (existing.sourcePath ?? null) !== normOptStr(entry.sourcePath)) ||
            (entry.badge !== undefined && (existing.badge ?? null) !== normOptStr(entry.badge)) ||
            (entry.group !== undefined && (existing.pairGroup ?? null) !== normOptStr(entry.group)) ||
            (entry.section !== undefined && targetSecId !== (existing.sectionId ?? null));

          const nextImgPairGroup = entry.group !== undefined ? entry.group : (existing.pairGroup ?? null);
          const info = {
            kind: "image",
            itemId: existing.id,
            slotKey: entry.slotKey ?? null,
            title: entry.title,
            section: entry.section !== undefined ? entry.section : existingSecTitle,
            pairGroup: nextImgPairGroup,
            currentVersion: activeRev?.version ?? existing.revisions.length,
            nextVersion: sameContent ? (activeRev?.version ?? existing.revisions.length) : existing.revisions.length + 1,
            previousDimensions: activeRev
              ? { width: activeRev.naturalWidth, height: activeRev.naturalHeight }
              : null,
            nextDimensions: { width: fileInfo.width, height: fileInfo.height },
            contentChanged: !sameContent,
            ...(wasArchived ? { wasArchived: true } : {}),
            ...(metadataChanged ? { metadataChanged: true } : {}),
          };

          if (wasArchived || !sameContent || metadataChanged) {
            revisedSlots.push(info);
          } else {
            unchangedSlots.push(info);
          }

          const curPos =
            entry.x !== undefined || entry.y !== undefined
              ? { x: entry.x ?? existing.x, y: entry.y ?? existing.y }
              : wasArchived
                ? projectRestoredPos(
                    existing,
                    targetSecId,
                    projectedW,
                    projectedH,
                    nextImgPairGroup,
                    "column"
                  )
                : { x: existing.x, y: existing.y };
          projectedById.set(existing.id, {
            id: existing.id,
            slotKey: existing.slotKey,
            title: entry.title || existing.title,
            kind: "image",
            sectionId: targetSecId,
            pairGroup: nextImgPairGroup,
            x: curPos.x,
            y: curPos.y,
            width: projectedW,
            height: projectedH,
          });
        }
      };

      // Pass 1 in preview: non-reference images
      const previewManifestItems = manifest.items || [];
      for (const entry of previewManifestItems) {
        if (entry.refSlotKey || entry.refSection) continue;
        projectEntry(entry);
      }

      // Pass 2 in preview: references in the exact same dependency-scheduled order as publish Pass 2
      const previewAvailSlots = new Set<string>();
      for (const p of projectedById.values()) {
        if (p.slotKey) previewAvailSlots.add(p.slotKey);
      }
      const previewEdgeMap = new Map<string, string>();
      const existingActiveById = new Map(existingActiveItems.map((it) => [it.id, it]));
      for (const it of existingActiveItems) {
        if (previewRetiringIds.has(it.id) && !previewDeferredArchiveIds.has(it.id)) continue;
        if (it.kind !== "reference") continue;
        const fromNode = nodeKeyForItem(it);
        let toNode: string | null = null;
        if (it.refSlotKey) {
          toNode = `slot:${it.refSlotKey}`;
        } else if (it.refItemId) {
          const tgt = existingActiveById.get(it.refItemId);
          if (tgt) toNode = nodeKeyForItem(tgt);
        }
        if (toNode) previewEdgeMap.set(fromNode, toNode);
      }
      for (const refIdx of scheduleReferenceIndices(previewManifestItems, previewAvailSlots, previewEdgeMap)) {
        projectEntry(previewManifestItems[refIdx]);
      }

      // Compute omitted active items (items currently active on page not present in manifest)
      const omittedActiveItems = existingActiveItems.filter(
        (it) => !it.slotKey || !manifestSlotKeys.has(it.slotKey)
      );

      for (const it of omittedActiveItems) {
        const openIds = openCommentsByItem.get(it.id) || [];
        const explicitArchive = it.slotKey ? explicitArchives.get(it.slotKey) : undefined;
        const willArchive = Boolean(explicitArchive || (archiveOmitted && it.slotKey));
        const secTitle = it.sectionId ? existingSectionById.get(it.sectionId)?.title ?? null : null;

        omittedSlots.push({
          itemId: it.id,
          slotKey: it.slotKey,
          kind: it.kind,
          title: it.title,
          section: secTitle,
          pairGroup: it.pairGroup,
          openCommentCount: openIds.length,
          openCommentIds: openIds,
          action: willArchive ? "archive" : "keep",
        });

        if (willArchive) {
          toArchiveSlots.push({
            itemId: it.id,
            slotKey: it.slotKey,
            title: it.title,
            section: secTitle,
            reason: explicitArchive?.reason ?? (archiveOmitted ? "Omitted from batch" : undefined),
            openCommentCount: openIds.length,
            openCommentIds: openIds,
          });
        }

        if (openIds.length > 0) {
          const slotLabel = it.slotKey ? `${it.title} (slot: ${it.slotKey})` : it.title;
          previewWarnings.push(
            `Omitted item "${slotLabel}" has ${openIds.length} open ${openIds.length === 1 ? "comment" : "comments"} (${openIds.join(", ")}) — action: ${willArchive ? "archive (history preserved)" : "keep untouched"}.`
          );
        }
      }

      // Warn if explicit archiveSlots references a missing or already-archived slot
      for (const [slotKey, archiveSpec] of explicitArchives.entries()) {
        const existing = existingBySlot.get(slotKey);
        if (!existing) {
          previewWarnings.push(`archiveSlots entry "${slotKey}" does not exist on this page (will be skipped).`);
        } else if (existing.archivedAt) {
          previewWarnings.push(`archiveSlots entry "${slotKey}" is already archived.`);
        } else if (!toArchiveSlots.some((s) => s.slotKey === slotKey)) {
          const openIds = openCommentsByItem.get(existing.id) || [];
          toArchiveSlots.push({
            itemId: existing.id,
            slotKey,
            title: existing.title,
            section: existing.sectionId ? existingSectionById.get(existing.sectionId)?.title ?? null : null,
            reason: archiveSpec.reason,
            openCommentCount: openIds.length,
            openCommentIds: openIds,
          });
        }
      }

      // Remove Stage C deferred archives before computing final overflow state
      for (const deferredId of previewDeferredArchiveIds) {
        projectedById.delete(deferredId);
      }

      // Predict section overflows when autoLayout is disabled using the complete projected final state
      // (including newly created sections with default 960x560 bounds)
      if (manifest.autoLayout === false && projectedSections.length > 0) {
        const projectedList = Array.from(projectedById.values());
        for (const sec of projectedSections) {
          const secItems = projectedList.filter((it) => it.sectionId === sec.id);
          if (secItems.length === 0) continue;
          const secRight = sec.x + sec.width;
          const secBottom = sec.y + sec.height;
          const overflowingItems: SectionOverflowReport["items"] = [];
          let minX = Infinity;
          let minY = Infinity;
          let maxX = -Infinity;
          let maxY = -Infinity;
          for (const it of secItems) {
            const chrome = it.kind === "image" ? 76 : 24;
            const r = it.x + it.width;
            const b = it.y + it.height + chrome;
            minX = Math.min(minX, it.x);
            minY = Math.min(minY, it.y);
            maxX = Math.max(maxX, r);
            maxY = Math.max(maxY, b);
            const rawL = sec.x - it.x;
            const rawT = sec.y - it.y;
            const rawR = r - secRight;
            const rawB = b - secBottom;
            if (rawL > 0 || rawT > 0 || rawR > 0 || rawB > 0) {
              overflowingItems.push({
                itemId: it.id,
                slotKey: it.slotKey,
                title: it.title,
                overflowLeft: rawL > 0 ? Math.ceil(rawL) : 0,
                overflowTop: rawT > 0 ? Math.ceil(rawT) : 0,
                overflowRight: rawR > 0 ? Math.ceil(rawR) : 0,
                overflowBottom: rawB > 0 ? Math.ceil(rawB) : 0,
              });
            }
          }
          if (overflowingItems.length > 0) {
            const reqX = minX < sec.x ? Math.min(sec.x, minX - 48) : sec.x;
            const reqY = minY < sec.y ? Math.min(sec.y, minY - 88) : sec.y;
            const reqRight = maxX > secRight ? Math.max(secRight, maxX + 48) : secRight;
            const reqBottom = maxY > secBottom ? Math.max(secBottom, maxY + 48) : secBottom;
            predictedOverflows.push({
              sectionId: sec.id,
              sectionTitle: sec.title,
              overflows: true,
              items: overflowingItems,
              currentBounds: { x: sec.x, y: sec.y, width: sec.width, height: sec.height },
              requiredBounds: {
                x: reqX,
                y: reqY,
                width: Math.max(480, reqRight - reqX),
                height: Math.max(320, reqBottom - reqY),
              },
            });
            previewWarnings.push(
              `Section "${sec.title}" will overflow (${overflowingItems.map((i) => i.slotKey || i.title).join(", ")}) with autoLayout: false. Pass --fit-sections (or "fitSections": true) to expand only overflowing sections.`
            );
          }
        }
      }

      if (isDryRun) {
        const omittedWithOpenComments = omittedSlots.filter(
          (s) => Number(s.openCommentCount || 0) > 0
        ).length;
        const urlTargetStr = getStr(mergedFlags, "url");
        const parsedPreviewUrl = urlTargetStr ? parsePinboardUrl(urlTargetStr) : null;
        const flagProject = getStr(mergedFlags, "project");
        const flagPage = getStr(mergedFlags, "page");
        const flagParent = getStr(mergedFlags, "parent");
        const resolvedPreviewProjectSlug = flagProject || parsedPreviewUrl?.project || detectRepoContext().slug;
        const resolvedPreviewPageSlug = flagPage
          ? flagParent && !flagPage.includes("/")
            ? `${flagParent}/${flagPage}`
            : flagPage
          : parsedPreviewUrl?.page || parsedPreviewUrl?.pageId || null;
        const previewPayload = {
          dryRun: true,
          project: existingDetail
            ? existingDetail.project
            : { slug: resolvedPreviewProjectSlug, exists: false },
          page: existingDetail
            ? existingDetail.page
            : { slug: resolvedPreviewPageSlug, exists: false },
          summary: {
            new: newSlots.length,
            revised: revisedSlots.length,
            unchanged: unchangedSlots.length,
            omitted: omittedSlots.length,
            toArchive: toArchiveSlots.length,
            omittedWithOpenComments,
          },
          slots: {
            new: newSlots,
            revised: revisedSlots,
            unchanged: unchangedSlots,
            omitted: omittedSlots,
            toArchive: toArchiveSlots,
          },
          ...(predictedOverflows.length > 0 ? { sectionOverflows: predictedOverflows } : {}),
          warnings: previewWarnings,
        };

        const humanLines = [
          `Batch preview (dry-run — no changes written):`,
          `  New: ${newSlots.length} · Revised: ${revisedSlots.length} · Unchanged: ${unchangedSlots.length} · Omitted: ${omittedSlots.length} · To archive: ${toArchiveSlots.length}`,
        ];
        if (previewWarnings.length > 0) {
          humanLines.push("", "Warnings:");
          for (const w of previewWarnings) humanLines.push(`  - ${w}`);
        }
        output(asJson, previewPayload, humanLines.join("\n"));
        return;
      }

      // ---------- Execute Batch Publish ----------
      const { project, page, autoCommitSha, commitBinding } = await ensureProjectAndPage(config, mergedFlags, { requirePage: true });
      const { actor, actorType } = getActor(mergedFlags);
      const batchCommitSha = getStr(mergedFlags, "commit") || manifest.commitSha || autoCommitSha;
      const preserveSectionsOnWrite = manifest.autoLayout === false;

      // Build columnIndex/columnOrder lookup keyed by resolved canonical section identity
      // (matching findProjectedSectionByName so existing section IDs and hyphenated new names never collide)
      const canonicalSectionKey = (name: string): string =>
        findProjectedSectionByName(name)?.id ?? `slug:${slugify(name)}`;
      const sectionColMeta = new Map<string, { columnIndex: number; columnOrder: number }>();
      if (normalizedColumns) {
        normalizedColumns.forEach((colNames, colIdx) => {
          colNames.forEach((name, ordIdx) => {
            sectionColMeta.set(canonicalSectionKey(name), { columnIndex: colIdx, columnOrder: ordIdx });
          });
        });
      }

      // 1. Sections (manifest.sections + manifest.columns + any section named on items/notes)
      // Ensuring all sections up front guarantees refSection targets exist before Pass 1 & Pass 2!
      const ensuredSectionKeys = new Set<string>();
      for (let secIdx = 0; secIdx < (manifest.sections || []).length; secIdx++) {
        const sec = manifest.sections![secIdx];
        const secKey = canonicalSectionKey(sec.title);
        ensuredSectionKeys.add(secKey);
        const colMeta = sectionColMeta.get(secKey);
        const explicitColumnIndex = sec.column !== undefined ? sec.column : colMeta?.columnIndex;
        const explicitColumnOrder =
          sec.columnOrder !== undefined ? sec.columnOrder : colMeta?.columnOrder;
        await apiRequest(config, `/api/pages/${encodeURIComponent(page!.id)}/sections`, {
          method: "POST",
          body: JSON.stringify({
            title: sec.title,
            description: sec.description ?? null,
            color: sec.color,
            ...(explicitColumnIndex !== undefined ? { columnIndex: explicitColumnIndex } : {}),
            ...(explicitColumnOrder !== undefined ? { columnOrder: explicitColumnOrder } : {}),
            actor,
            actorType,
          }),
        });
      }
      const extraSectionTitles: string[] = [];
      for (const colNames of normalizedColumns || []) {
        for (const name of colNames) extraSectionTitles.push(name);
      }
      for (const n of manifest.notes || []) {
        if (n.section) extraSectionTitles.push(n.section);
      }
      for (const it of manifest.items || []) {
        if (it.section) extraSectionTitles.push(it.section);
      }
      for (const name of extraSectionTitles) {
        const secKey = canonicalSectionKey(name);
        if (ensuredSectionKeys.has(secKey)) continue;
        ensuredSectionKeys.add(secKey);
        const colMeta = sectionColMeta.get(secKey);
        await apiRequest(config, `/api/pages/${encodeURIComponent(page!.id)}/sections`, {
          method: "POST",
          body: JSON.stringify({
            title: name,
            ...(colMeta ? { columnIndex: colMeta.columnIndex, columnOrder: colMeta.columnOrder } : {}),
            actor,
            actorType,
          }),
        });
      }

      // 2. Plan archives in dependency order (referrers BEFORE targets) and split into:
      //    - Stage A (pre-placement): retiring items NOT currently referenced by an active
      //      reference being retargeted in this batch (matches preview placement 1:1).
      //    - Stage C (post-retarget): retiring items whose active referrers are retargeted in Pass 2.
      const archivedItemsResult: Array<{
        itemId: string;
        slotKey: string | null;
        title: string;
        reason: string | null;
        openCommentCount: number;
        openCommentIds: string[];
      }> = [];
      const publishWarnings: string[] = [];

      interface PlannedArchive {
        item: CanvasItem;
        reason: string | null;
      }
      const topoSortArchiveTargets = (targets: PlannedArchive[]): PlannedArchive[] => {
        const ordered: PlannedArchive[] = [];
        const visited = new Set<string>();
        const visiting = new Set<string>();
        const refMatches = (referrer: CanvasItem, target: CanvasItem): boolean =>
          referrer.kind === "reference" &&
          (referrer.refItemId === target.id ||
            Boolean(target.slotKey && referrer.refSlotKey === target.slotKey));

        const visit = (entry: PlannedArchive) => {
          if (visited.has(entry.item.id) || visiting.has(entry.item.id)) return;
          visiting.add(entry.item.id);
          for (const other of targets) {
            if (other.item.id !== entry.item.id && refMatches(other.item, entry.item)) {
              visit(other);
            }
          }
          visiting.delete(entry.item.id);
          visited.add(entry.item.id);
          ordered.push(entry);
        };
        for (const entry of targets) visit(entry);
        return ordered;
      };

      let destOpenByItem = new Map<string, string[]>();
      let stageAArchives: PlannedArchive[] = [];
      let stageCArchives: PlannedArchive[] = [];

      if (explicitArchives.size > 0 || archiveOmitted) {
        const destDetail = await apiRequest<PageDetail>(config, `/api/pages/${encodeURIComponent(page!.id)}`);
        destOpenByItem = new Map<string, string[]>();
        for (const c of destDetail.comments) {
          if (c.status === "open" && c.itemId) {
            const list = destOpenByItem.get(c.itemId) || [];
            list.push(c.id);
            destOpenByItem.set(c.itemId, list);
          }
        }
        const destActiveBySlot = new Map<string, CanvasItem>();
        for (const it of destDetail.items) {
          if (it.slotKey) destActiveBySlot.set(it.slotKey, it);
        }

        const archiveTargets: PlannedArchive[] = [];
        const queuedArchiveIds = new Set<string>();
        for (const [slotKey, spec] of explicitArchives.entries()) {
          const item = destActiveBySlot.get(slotKey);
          if (item && item.pageId === page!.id && !queuedArchiveIds.has(item.id)) {
            queuedArchiveIds.add(item.id);
            archiveTargets.push({ item, reason: spec.reason ?? null });
          }
        }
        if (archiveOmitted) {
          for (const item of destDetail.items) {
            if (
              item.pageId === page!.id &&
              item.slotKey &&
              !manifestSlotKeys.has(item.slotKey) &&
              !queuedArchiveIds.has(item.id)
            ) {
              queuedArchiveIds.add(item.id);
              archiveTargets.push({ item, reason: "Omitted from batch" });
            }
          }
        }

        // Identify items targeted (directly or transitively) by active non-archived references
        // being retargeted in this batch; defer those to Stage C after Pass 2 completes.
        const deferredIds = new Set<string>();
        const nonArchivedActiveRefs = destDetail.items.filter(
          (it) => it.kind === "reference" && !queuedArchiveIds.has(it.id)
        );
        const refPointsTo = (ref: CanvasItem, target: CanvasItem): boolean =>
          ref.refItemId === target.id || Boolean(target.slotKey && ref.refSlotKey === target.slotKey);

        for (const entry of archiveTargets) {
          if (nonArchivedActiveRefs.some((r) => refPointsTo(r, entry.item))) {
            deferredIds.add(entry.item.id);
          }
        }
        let propagated = true;
        while (propagated) {
          propagated = false;
          for (const src of archiveTargets) {
            if (!deferredIds.has(src.item.id) || src.item.kind !== "reference") continue;
            for (const dst of archiveTargets) {
              if (!deferredIds.has(dst.item.id) && refPointsTo(src.item, dst.item)) {
                deferredIds.add(dst.item.id);
                propagated = true;
              }
            }
          }
        }

        stageAArchives = topoSortArchiveTargets(
          archiveTargets.filter((entry) => !deferredIds.has(entry.item.id))
        );
        stageCArchives = topoSortArchiveTargets(
          archiveTargets.filter((entry) => deferredIds.has(entry.item.id))
        );
      }

      const executeArchiveBatch = async (entries: PlannedArchive[]) => {
        for (const { item, reason } of entries) {
          await apiRequest<{ item: CanvasItem }>(config, `/api/items/${encodeURIComponent(item.id)}`, {
            method: "PATCH",
            body: JSON.stringify({
              archived: true,
              archivedReason: reason,
              expectedPageId: page!.id,
              actor,
              actorType,
            }),
          });
          const openIds = destOpenByItem.get(item.id) || [];
          archivedItemsResult.push({
            itemId: item.id,
            slotKey: item.slotKey,
            title: item.title,
            reason,
            openCommentCount: openIds.length,
            openCommentIds: openIds,
          });
          if (openIds.length > 0) {
            publishWarnings.push(
              `Archived "${item.title}" (slot: ${item.slotKey}) with ${openIds.length} open ${openIds.length === 1 ? "comment" : "comments"} preserved (${openIds.join(", ")}).`
            );
          }
        }
      };

      await executeArchiveBatch(stageAArchives);

      // 3. Notes
      const createdItems: CanvasItem[] = [];
      for (const note of manifest.notes || []) {
        const res = await apiRequest<{ item: CanvasItem }>(
          config,
          `/api/pages/${encodeURIComponent(page!.id)}/items/note`,
          {
            method: "POST",
            body: JSON.stringify({
              title: note.title,
              body: note.body,
              ...(note.section !== undefined ? { sectionTitle: note.section } : {}),
              slotKey: note.slotKey ?? null,
              color: note.color,
              fitSection: !preserveSectionsOnWrite,
              actor,
              actorType,
            }),
          }
        );
        createdItems.push(res.item);
      }

      // 4. Visual items (Pass 1: images / before-after; Pass 2: shared references in topological order)
      let hasManualCoords = false;
      const manifestItems = manifest.items || [];
      const itemSlotsInOrder: Array<CanvasItem | null> = new Array(manifestItems.length).fill(null);

      for (let i = 0; i < manifestItems.length; i++) {
        const entry = manifestItems[i];
        if (entry.x !== undefined || entry.y !== undefined) hasManualCoords = true;
        if (entry.refSlotKey || entry.refSection) continue;

        if (entry.beforeFile && entry.afterFile) {
          const bRes = await uploadSingleFile(
            config,
            page!.id,
            path.resolve(baseDir, entry.beforeFile),
            {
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
              fitSection: !preserveSectionsOnWrite,
              x: entry.x,
              y: entry.y,
              actor,
              actorType,
            }
          );
          const afterAbs = path.resolve(baseDir, entry.afterFile);
          const afterInfo = fileInfoByPath.get(afterAbs)!;
          const afterDefaultDisplay = computeDisplaySize(afterInfo.width, afterInfo.height);
          const useAfterDefaultSize =
            bRes.created && entry.width === undefined && entry.height === undefined;
          const aRes = await uploadSingleFile(
            config,
            page!.id,
            afterAbs,
            {
              title: entry.title,
              caption: entry.caption,
              sourcePath: entry.sourcePath,
              badge: entry.badge,
              pairGroup: entry.group,
              slotKey: entry.slotKey,
              replaceItemId: bRes.item.id,
              sectionTitle: entry.section,
              revisionLabel: entry.revisionLabel || "After",
              commitSha: entry.commitSha ?? batchCommitSha,
              fitSection: !preserveSectionsOnWrite,
              x: entry.x,
              y: entry.y,
              width: useAfterDefaultSize ? afterDefaultDisplay.width : entry.width,
              height: useAfterDefaultSize ? afterDefaultDisplay.height : entry.height,
              actor,
              actorType,
            }
          );
          itemSlotsInOrder[i] = aRes.item;
        } else if (entry.file) {
          const res = await uploadSingleFile(config, page!.id, path.resolve(baseDir, entry.file), {
            title: entry.title,
            caption: entry.caption,
            sourcePath: entry.sourcePath,
            badge: entry.badge,
            pairGroup: entry.group,
            slotKey: entry.slotKey,
            sectionTitle: entry.section,
            revisionLabel: entry.revisionLabel,
            commitSha: entry.commitSha ?? batchCommitSha,
            fitSection: !preserveSectionsOnWrite,
            x: entry.x,
            y: entry.y,
            width: entry.width,
            height: entry.height,
            actor,
            actorType,
          });
          itemSlotsInOrder[i] = res.item;
        }
      }

      // Pass 2: shared destination references scheduled using the exact same shared scheduler as preview
      const hasAnyRefs = manifestItems.some((entry) => Boolean(entry.refSlotKey || entry.refSection));
      let orderedRefIndices: number[] = [];
      if (hasAnyRefs) {
        const preRefDetail = await apiRequest<PageDetail>(config, `/api/pages/${encodeURIComponent(page!.id)}`);
        const preItemById = new Map(preRefDetail.items.map((it) => [it.id, it]));
        const availableSlots = new Set<string>();
        const currentEdge = new Map<string, string>();
        for (const it of preRefDetail.items) {
          if (it.slotKey) availableSlots.add(it.slotKey);
          if (it.kind !== "reference") continue;
          const fromNode = nodeKeyForItem(it);
          let toNode: string | null = null;
          if (it.refSlotKey) {
            toNode = `slot:${it.refSlotKey}`;
          } else if (it.refItemId) {
            const tgt = preItemById.get(it.refItemId);
            if (tgt) toNode = nodeKeyForItem(tgt);
          }
          if (toNode) currentEdge.set(fromNode, toNode);
        }
        orderedRefIndices = scheduleReferenceIndices(manifestItems, availableSlots, currentEdge);
      }

      for (const i of orderedRefIndices) {
        const entry = manifestItems[i];
        const res = await apiRequest<{
          item: CanvasItem;
          created: boolean;
        }>(config, `/api/pages/${encodeURIComponent(page!.id)}/items/reference`, {
          method: "POST",
          body: JSON.stringify({
            title: entry.title,
            ...(entry.caption !== undefined ? { caption: entry.caption } : {}),
            ...(entry.badge !== undefined ? { badge: entry.badge } : {}),
            ...(entry.group !== undefined ? { pairGroup: entry.group } : {}),
            slotKey: entry.slotKey ?? null,
            ...(entry.section !== undefined ? { sectionTitle: entry.section } : {}),
            refSlotKey: entry.refSlotKey ?? null,
            refSection: entry.refSection ?? null,
            fitSection: !preserveSectionsOnWrite,
            x: entry.x,
            y: entry.y,
            width: entry.width,
            height: entry.height,
            actor,
            actorType,
          }),
        });
        itemSlotsInOrder[i] = res.item;
      }

      for (const it of itemSlotsInOrder) {
        if (it) createdItems.push(it);
      }

      // Stage C: archive retiring items whose active referrers were just retargeted in Pass 2
      await executeArchiveBatch(stageCArchives);

      // 5. Layout or preserve section bounds (query exact post-mutation overflow state!)
      const remainingOverflows: SectionOverflowReport[] = [];
      if (manifest.autoLayout !== false && !hasManualCoords) {
        await apiRequest(config, `/api/pages/${encodeURIComponent(page!.id)}/auto-layout`, {
          method: "POST",
          body: JSON.stringify({
            ...(normalizedColumns ? { columns: normalizedColumns } : {}),
            itemOrder: createdItems.map((it) => it.id),
            preserveItemSizes: true,
            actor,
            actorType,
          }),
        });
      } else {
        const overflowRes = await apiRequest<{ overflows: SectionOverflowReport[] }>(
          config,
          `/api/pages/${encodeURIComponent(page!.id)}/sections/overflow`
        );
        if (overflowRes.overflows.length > 0) {
          if (fitSections) {
            for (const report of overflowRes.overflows) {
              const fitRes = await apiRequest<{ section: Section; overflow?: SectionOverflowReport }>(
                config,
                `/api/sections/${encodeURIComponent(report.sectionId)}/fit`,
                {
                  method: "POST",
                  body: JSON.stringify({ onlyIfOverflow: true, expandOnly: true, actor, actorType }),
                }
              );
              if (fitRes.overflow?.overflows) {
                remainingOverflows.push(fitRes.overflow);
              }
            }
          } else {
            for (const report of overflowRes.overflows) {
              remainingOverflows.push(report);
              publishWarnings.push(
                `Section "${report.sectionTitle}" kept custom bounds (${report.currentBounds.width}x${report.currentBounds.height}) but overflows due to: ${report.items.map((i) => i.slotKey || i.title).join(", ")} (needs ${report.requiredBounds.width}x${report.requiredBounds.height}). Re-run with --fit-sections or "fitSections": true to expand.`
              );
            }
          }
        }
      }

      // Refresh published items after auto-layout, section fitting, and referrer section sync
      // so the batch output reflects final persisted coordinates and reference destinations.
      const finalDetail = await apiRequest<PageDetail>(config, `/api/pages/${encodeURIComponent(page!.id)}`);
      const finalById = new Map(finalDetail.items.map((it) => [it.id, it]));
      const finalItems = createdItems.map((it) => finalById.get(it.id) ?? it);

      commitBinding();
      const url = buildPageUrl(config, project, page!);
      const humanOut = [
        `Published ${finalItems.length} item(s)${archivedItemsResult.length > 0 ? ` and archived ${archivedItemsResult.length} slot(s)` : ""} on "${page!.title}".`,
        `Open in browser: ${url}`,
        ...(publishWarnings.length > 0 ? ["", "Warnings:", ...publishWarnings.map((w) => `  - ${w}`)] : []),
      ].join("\n");

      output(
        asJson,
        {
          project,
          page,
          url,
          count: finalItems.length,
          items: finalItems,
          ...(archivedItemsResult.length > 0 ? { archived: archivedItemsResult } : {}),
          ...(remainingOverflows.length > 0 ? { sectionOverflows: remainingOverflows } : {}),
          ...(publishWarnings.length > 0 ? { warnings: publishWarnings } : {}),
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
              url: `${getBaseUrl(config)}${buildPagePath(c.projectSlug, c.pagePath)}?comment=${encodeURIComponent(c.id)}`,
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
                  url: `${getBaseUrl(config)}${buildPagePath(c.projectSlug, c.pagePath)}`,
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
          const res = await apiRequest<{ page: Page; comments: CommentThread[] }>(
            config,
            `/api/pages/${encodeURIComponent(scopedPage.id)}/comments?${q.toString()}`
          );
          const url = buildPageUrl(config, scopedProject, scopedPage);

          const lines: string[] = [
            `Comments on ${scopedProject.name} / ${scopedPage.title} (${status}: ${res.comments.length})`,
            `URL: ${url}`,
            "",
            ...formatCommentLines(res.comments),
          ];
          output(asJson, { project: scopedProject, page: scopedPage, url, comments: res.comments }, lines.join("\n").trimEnd());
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
          url: `${getBaseUrl(config)}${buildPagePath(c.projectSlug, c.pagePath)}?comment=${encodeURIComponent(c.id)}`,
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
        const res = await apiRequest<{ comment: CommentThread; pendingRounds?: RevisionRound[] }>(
          config,
          `/api/comments/${encodeURIComponent(commentId)}/replies`,
          {
            method: "POST",
            body: JSON.stringify({ body, commitSha, attachments, author: actor, authorType: actorType }),
          }
        );
        let finalComment = res.comment;
        let pendingRounds = res.pendingRounds || [];
        if (getBool(flags, "resolve")) {
          const resolved = await apiRequest<{ comment: CommentThread; pendingRounds?: RevisionRound[] }>(
            config,
            `/api/comments/${encodeURIComponent(commentId)}`,
            {
              method: "PATCH",
              body: JSON.stringify({ status: "resolved", commitSha, actor, actorType }),
            }
          );
          finalComment = resolved.comment;
          pendingRounds = resolved.pendingRounds || [];
        }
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
