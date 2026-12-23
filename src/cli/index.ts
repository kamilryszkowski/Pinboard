import { spawn } from "node:child_process";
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
  ServerEvent,
  WorkspaceTree,
} from "../shared/types.js";
import { buildPagePath, slugify } from "../shared/utils.js";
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

function validateImageFilesUpFront(filePaths: string[]): void {
  const errors: string[] = [];
  for (const fp of filePaths) {
    const abs = path.resolve(fp);
    if (!fs.existsSync(abs)) {
      errors.push(`File not found: ${abs}`);
      continue;
    }
    try {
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

  const flagProject = getStr(flags, "project");
  const flagPage = getStr(flags, "page");
  if (flagProject && urlParsed.project && slugify(flagProject) !== slugify(urlParsed.project)) {
    throw new Error(`Conflicting targets: --project "${flagProject}" does not match --url project "${urlParsed.project}"`);
  }
  if (flagPage && urlParsed.page && flagPage.replace(/^\/+|\/+$/g, "") !== urlParsed.page.replace(/^\/+|\/+$/g, "")) {
    throw new Error(`Conflicting targets: --page "${flagPage}" does not match --url page "${urlParsed.page}"`);
  }

  const explicitProject = flagProject || urlParsed.project;
  const projectInput = explicitProject || (!flagPage && binding?.project) || undefined;
  // IMPORTANT: When the caller passes an explicit --url or --project (without --repo-path),
  // NEVER attach the current working directory's repoPath — otherwise a same-basename local repo
  // (e.g. client-b/dashboard) would hijack writes targeting client-a/dashboard's explicit URL!
  const repoPath = getStr(flags, "repo-path") || (!explicitProject ? ctx.repoPath : undefined);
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

  const parentPath = getStr(flags, "parent");
  const pageTitle =
    getStr(flags, "page-title") ||
    pageTitleFallback ||
    pageInput
      .split("/")
      .pop()!
      .replace(/[-_]+/g, " ")
      .replace(/\b\w/g, (c) => c.toUpperCase());

  const { page } = await apiRequest<{ page: Page; project: Project }>(
    config,
    `/api/projects/${encodeURIComponent(project.id)}/pages`,
    {
      method: "POST",
      body: JSON.stringify({
        title: pageTitle,
        slug: pageInput,
        parentPath: parentPath || null,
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

/**
 * Read-only lookup for projects/pages — NEVER creates phantom empty projects or pages on typos!
 */
async function resolveExistingProjectAndPage(
  config: PinboardConfig,
  flags: ParsedArgs["flags"],
  opts?: { requirePage?: boolean }
): Promise<{ project: Project; page?: Page }> {
  const ctx = detectRepoContext();
  const binding = readWorktreeBinding(ctx);
  const rawUrl = getStr(flags, "url");
  const urlParsed = rawUrl ? parsePinboardUrl(rawUrl) : {};

  if (urlParsed.pageId) {
    const detail = await apiRequest<PageDetail>(config, `/api/pages/${encodeURIComponent(urlParsed.pageId)}`);
    return { project: detail.project, page: detail.page };
  }

  const flagProject = getStr(flags, "project");
  const flagPage = getStr(flags, "page");
  if (flagProject && urlParsed.project && slugify(flagProject) !== slugify(urlParsed.project)) {
    throw new Error(`Conflicting targets: --project "${flagProject}" does not match --url project "${urlParsed.project}"`);
  }
  if (flagPage && urlParsed.page && flagPage.replace(/^\/+|\/+$/g, "") !== urlParsed.page.replace(/^\/+|\/+$/g, "")) {
    throw new Error(`Conflicting targets: --page "${flagPage}" does not match --url page "${urlParsed.page}"`);
  }

  const explicitProject = flagProject || urlParsed.project;
  const ws = await apiRequest<WorkspaceTree>(config, "/api/workspace");

  const project = findMatchingProjectInTree(ws, ctx, explicitProject);
  if (!project) {
    throw new Error(
      explicitProject
        ? `Project not found: ${explicitProject}`
        : `No Pinboard project found for repository "${ctx.name}" (${ctx.repoPath}). Pass --project <slug>, --url <url>, or --all.`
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

  const cleaned = pageInput.replace(/^\/+|\/+$/g, "");
  const normalizedSlug = slugify(cleaned.replace(/\//g, "-"));
  const page =
    project.pages.find((p) => p.id === cleaned) ||
    project.pages.find((p) => p.path === cleaned) ||
    project.pages.find((p) => p.slug === cleaned) ||
    project.pages.find((p) => p.slug === normalizedSlug);

  if (!page) {
    throw new Error(`Page not found: ${project.slug}/${pageInput}`);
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
    const loc = c.itemTitle
      ? `${c.itemTitle}${c.itemBadge ? ` [${c.itemBadge}]` : ""} @ ${c.x}%, ${c.y}%${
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

  pinboard batch --manifest <file.json | -> [--project <p>] [--page <pg>] [--json]
    Upload a full organized review board (notes, sections, pairs, visuals) in one command.

  pinboard note add --page <path> --title <t> --body <text> [--project <p>] [--section <s>] [--slot <k>] [--color <#hex>]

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
  notes?: Array<{
    title: string;
    body: string;
    section?: string;
    slotKey?: string;
    color?: string;
  }>;
  sections?: Array<{
    title: string;
    description?: string;
    color?: string;
  }>;
  items?: Array<{
    file?: string;
    beforeFile?: string;
    afterFile?: string;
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
  }>;
}

function validateBatchManifest(raw: unknown, baseDir: string): { manifest: BatchManifest; files: string[] } {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("Invalid batch manifest: root must be a JSON object.");
  }
  const manifest = raw as BatchManifest;
  const errors: string[] = [];
  const files: string[] = [];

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

        if (entry.file !== undefined && !hasFile) {
          errors.push(`Batch item ${label} has an empty or non-string "file".`);
        }
        if (entry.beforeFile !== undefined && !hasBefore) {
          errors.push(`Batch item ${label} has an empty or non-string "beforeFile".`);
        }
        if (entry.afterFile !== undefined && !hasAfter) {
          errors.push(`Batch item ${label} has an empty or non-string "afterFile".`);
        }

        if (hasFile && (hasBefore || hasAfter)) {
          errors.push(`Batch item ${label} cannot combine "file" with "beforeFile"/"afterFile".`);
        } else if (hasBefore !== hasAfter) {
          errors.push(
            `Batch item ${label} specifies only one side of a before/after pair — provide both beforeFile and afterFile.`
          );
        } else if (!hasFile && !hasBefore && !hasAfter) {
          errors.push(`Batch item ${label} must specify either "file" or both "beforeFile" and "afterFile".`);
        } else if (hasBefore && hasAfter) {
          files.push(path.resolve(baseDir, entry.beforeFile!), path.resolve(baseDir, entry.afterFile!));
        } else if (hasFile) {
          files.push(path.resolve(baseDir, entry.file!));
        }

        if (entry.title !== undefined && (typeof entry.title !== "string" || !entry.title.trim())) {
          errors.push(`Batch item items[${idx}] has an invalid "title".`);
        }
        if (entry.x !== undefined && (typeof entry.x !== "number" || !Number.isFinite(entry.x))) {
          errors.push(`Batch item ${label} has a non-finite "x" coordinate.`);
        }
        if (entry.y !== undefined && (typeof entry.y !== "number" || !Number.isFinite(entry.y))) {
          errors.push(`Batch item ${label} has a non-finite "y" coordinate.`);
        }
      });
    }
  }

  const itemCount = Array.isArray(manifest.items) ? manifest.items.length : 0;
  const noteCount = Array.isArray(manifest.notes) ? manifest.notes.length : 0;
  if (errors.length === 0 && itemCount === 0 && noteCount === 0) {
    errors.push('Batch manifest has nothing to publish (provide at least one entry in "items" or "notes").');
  }

  if (errors.length > 0) {
    throw new Error(`Batch aborted before modifying Pinboard:\n${errors.map((e) => `- ${e}`).join("\n")}`);
  }

  if (files.length > 0) {
    validateImageFilesUpFront(files);
  }
  return { manifest, files };
}

async function uploadSingleFile(
  config: PinboardConfig,
  pageId: string,
  filePath: string,
  opts: {
    title?: string;
    caption?: string;
    sourcePath?: string;
    badge?: string;
    pairGroup?: string;
    slotKey?: string;
    replaceItemId?: string;
    sectionTitle?: string;
    layout?: string;
    revisionLabel?: string;
    commitSha?: string | null;
    seedIfEmpty?: boolean;
    x?: number;
    y?: number;
    actor: string;
    actorType: ActorType;
  }
): Promise<{ item: CanvasItem; created: boolean; pendingRounds?: RevisionRound[] }> {
  const abs = path.resolve(filePath);
  if (!fs.existsSync(abs)) {
    throw new Error(`File not found: ${abs}`);
  }
  const buf = fs.readFileSync(abs);
  const dataBase64 = buf.toString("base64");

  return apiRequest<{ item: CanvasItem; created: boolean; pendingRounds?: RevisionRound[] }>(
    config,
    `/api/pages/${encodeURIComponent(pageId)}/items/upload`,
    {
      method: "POST",
      body: JSON.stringify({
        dataBase64,
        filename: path.basename(abs),
        title: opts.title ?? (opts.slotKey || opts.replaceItemId ? undefined : path.basename(abs, path.extname(abs))),
        caption: opts.caption ?? null,
        sourcePath: opts.sourcePath ?? null,
        badge: opts.badge ?? null,
        pairGroup: opts.pairGroup ?? null,
        slotKey: opts.slotKey ?? null,
        replaceItemId: opts.replaceItemId ?? null,
        sectionTitle: opts.sectionTitle ?? null,
        layout: opts.layout || "column",
        revisionLabel: opts.revisionLabel ?? null,
        commitSha: opts.commitSha ?? null,
        seedIfEmpty: opts.seedIfEmpty ?? false,
        x: opts.x,
        y: opts.y,
        actor: opts.actor,
        actorType: opts.actorType,
      }),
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
      validateImageFilesUpFront(beforeFile ? [beforeFile, files[0]] : files);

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
        const slotKey = getStr(flags, "slot");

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

    // ---------- Batch Manifest Upload ----------
    if (cmd === "batch") {
      const manifestArg = getStr(flags, "manifest") || positionals[1];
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
      const { manifest } = validateBatchManifest(parsedManifest, baseDir);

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

      const { project, page, autoCommitSha, commitBinding } = await ensureProjectAndPage(config, mergedFlags, { requirePage: true });
      const { actor, actorType } = getActor(mergedFlags);
      const batchCommitSha = getStr(mergedFlags, "commit") || manifest.commitSha || autoCommitSha;

      // 1. Sections
      for (const sec of manifest.sections || []) {
        await apiRequest(config, `/api/pages/${encodeURIComponent(page!.id)}/sections`, {
          method: "POST",
          body: JSON.stringify({
            title: sec.title,
            description: sec.description ?? null,
            color: sec.color,
            actor,
            actorType,
          }),
        });
      }

      // 2. Notes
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
              sectionTitle: note.section ?? null,
              slotKey: note.slotKey ?? null,
              color: note.color,
              actor,
              actorType,
            }),
          }
        );
        createdItems.push(res.item);
      }

      // 3. Visual items (single, grouped horizontal rows, or before/after pairs)
      let hasManualCoords = false;
      for (const entry of manifest.items || []) {
        if (entry.x !== undefined || entry.y !== undefined) hasManualCoords = true;
        if (entry.beforeFile && entry.afterFile) {
          // Consolidated single card: v1 = Before, v2 = After (latest)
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
              x: entry.x,
              y: entry.y,
              actor,
              actorType,
            }
          );
          const aRes = await uploadSingleFile(
            config,
            page!.id,
            path.resolve(baseDir, entry.afterFile),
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
              actor,
              actorType,
            }
          );
          createdItems.push(aRes.item);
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
            x: entry.x,
            y: entry.y,
            actor,
            actorType,
          });
          createdItems.push(res.item);
        }
      }

      if (manifest.autoLayout !== false && !hasManualCoords) {
        await apiRequest(config, `/api/pages/${encodeURIComponent(page!.id)}/auto-layout`, {
          method: "POST",
          body: JSON.stringify({ actor, actorType }),
        });
      }

      commitBinding();
      const url = buildPageUrl(config, project, page!);
      output(
        asJson,
        { project, page, url, count: createdItems.length, items: createdItems },
        `Published ${createdItems.length} item(s) to "${page!.title}".\nOpen in browser: ${url}`
      );
      return;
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
