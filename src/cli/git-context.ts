import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { Page, Project, WorkspaceTree } from "../shared/types.js";
import { slugify } from "../shared/utils.js";

function runGit(args: string[], cwd = process.cwd()): string | null {
  try {
    const out = execFileSync("git", args, {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    return out || null;
  } catch {
    return null;
  }
}

export interface RepoContext {
  name: string;
  slug: string;
  repoPath: string; // canonical main repo root (shared across worktrees)
  worktreePath: string; // current worktree checkout root
  gitDir: string | null; // per-worktree git dir (e.g. .git/worktrees/<name>)
  branch: string | null; // current branch (null if detached or not git)
  commitSha: string | null; // short HEAD commit SHA (null if not git or unborn)
}

export interface WorktreeBinding {
  project: string;
  page: string;
  repoPath?: string;
  branch?: string | null;
  updatedAt: string;
}

export function detectRepoContext(): RepoContext {
  const worktreeTop = runGit(["rev-parse", "--show-toplevel"]);
  if (!worktreeTop) {
    const cwd = process.cwd();
    const name = path.basename(cwd) || "workspace";
    return {
      name,
      slug: slugify(name),
      repoPath: cwd,
      worktreePath: cwd,
      gitDir: null,
      branch: null,
      commitSha: null,
    };
  }

  const gitDirRaw = runGit(["rev-parse", "--git-dir"], worktreeTop);
  const gitCommonRaw = runGit(["rev-parse", "--git-common-dir"], worktreeTop);
  const gitDir = gitDirRaw ? path.resolve(worktreeTop, gitDirRaw) : null;
  const gitCommonDir = gitCommonRaw ? path.resolve(worktreeTop, gitCommonRaw) : gitDir;

  // Canonical repo root is the parent of the shared .git directory across all worktrees
  let canonicalRepoPath = worktreeTop;
  if (gitCommonDir && path.basename(gitCommonDir) === ".git") {
    canonicalRepoPath = path.dirname(gitCommonDir);
  }

  let name = path.basename(canonicalRepoPath);
  if (!name || name === ".git") {
    const remoteUrl = runGit(["remote", "get-url", "origin"], worktreeTop);
    if (remoteUrl) {
      const m = remoteUrl.match(/([^/:]+?)(?:\.git)?$/);
      if (m) name = m[1];
    }
  }

  const rawBranch = runGit(["rev-parse", "--abbrev-ref", "HEAD"], worktreeTop);
  const branch = rawBranch && rawBranch !== "HEAD" ? rawBranch : null;
  const commitSha = runGit(["rev-parse", "--short=7", "HEAD"], worktreeTop);

  return {
    name: name || "workspace",
    slug: slugify(name || "workspace"),
    repoPath: canonicalRepoPath,
    worktreePath: worktreeTop,
    gitDir,
    branch,
    commitSha,
  };
}

function getBindingFile(ctx: RepoContext): string | null {
  return ctx.gitDir ? path.join(ctx.gitDir, "pinboard.json") : null;
}

export function readWorktreeBinding(ctx: RepoContext): WorktreeBinding | null {
  const file = getBindingFile(ctx);
  if (!file || !fs.existsSync(file)) return null;
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as WorktreeBinding;
    if (!parsed?.project || !parsed.page) return null;
    // Switching branches in the same checkout must NOT reuse the old branch's board
    if ((parsed.branch ?? null) !== (ctx.branch ?? null)) {
      return null;
    }
    if (parsed.repoPath && path.resolve(parsed.repoPath) !== path.resolve(ctx.repoPath)) {
      return null;
    }
    return parsed;
  } catch {
    // ignore corrupt binding
  }
  return null;
}

export function writeWorktreeBinding(
  ctx: RepoContext,
  projectSlug: string,
  pageSlug: string
): void {
  const file = getBindingFile(ctx);
  if (!file) return;
  try {
    const payload: WorktreeBinding = {
      project: projectSlug,
      page: pageSlug,
      repoPath: ctx.repoPath,
      branch: ctx.branch,
      updatedAt: new Date().toISOString(),
    };
    fs.writeFileSync(file, JSON.stringify(payload, null, 2), { mode: 0o600 });
  } catch {
    // non-fatal if git dir is read-only
  }
}

export function findMatchingProjectInTree(
  ws: WorkspaceTree,
  ctx: RepoContext,
  explicitProject?: string
): (Project & { pages: Page[] }) | null {
  if (explicitProject) {
    const key = explicitProject.trim();
    const targetSlug = slugify(key);
    return (
      ws.projects.find((p) => p.id === key) ||
      ws.projects.find((p) => p.slug === key) ||
      ws.projects.find((p) => p.slug === targetSlug) ||
      null
    );
  }
  const resolvedRepo = path.resolve(ctx.repoPath);
  const byRepo = ws.projects.find((p) => p.repoPath && path.resolve(p.repoPath) === resolvedRepo);
  if (byRepo) return byRepo;
  const bySlug = ws.projects.find((p) => p.slug === ctx.slug && !p.repoPath);
  return bySlug || null;
}

export function parsePinboardUrl(rawUrl: string): {
  project?: string;
  page?: string;
  pageId?: string;
  commentId?: string;
} {
  let u: URL;
  try {
    u = new URL(rawUrl);
  } catch {
    throw new Error(`Invalid Pinboard URL: "${rawUrl}"`);
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") {
    throw new Error(`Invalid Pinboard URL protocol "${u.protocol}": expected http:// or https://`);
  }
  const commentId = u.searchParams.get("comment") || undefined;
  const pathname = u.pathname.replace(/\/+$/, "");
  if (pathname.startsWith("/p/")) {
    let parts: string[];
    try {
      parts = pathname.slice(3).split("/").map(decodeURIComponent).filter(Boolean);
    } catch {
      throw new Error(`Malformed encoding in Pinboard URL: "${rawUrl}"`);
    }
    if (!parts[0]) {
      throw new Error(`Pinboard URL is missing a project slug: "${rawUrl}"`);
    }
    return {
      project: parts[0],
      page: parts.slice(1).join("/") || undefined,
      commentId,
    };
  }
  if (pathname.startsWith("/pages/")) {
    let pageId: string;
    try {
      pageId = decodeURIComponent(pathname.slice(7).split("/")[0] || "");
    } catch {
      throw new Error(`Malformed encoding in Pinboard URL: "${rawUrl}"`);
    }
    if (!pageId) {
      throw new Error(`Pinboard URL is missing a page ID: "${rawUrl}"`);
    }
    return { pageId, commentId };
  }
  throw new Error(
    `Unrecognized Pinboard URL path "${u.pathname}" (expected /p/<project>/<page> or /pages/<pageId>)`
  );
}

export function isFeatureBranch(branch: string | null): branch is string {
  if (!branch) return false;
  return !["main", "master", "develop", "dev", "HEAD"].includes(branch);
}

/**
 * Collision-safe page slug derived from a Git branch name.
 * Pure lowercase kebab-case branches keep their readable slug (`feature-settings`),
 * while any branch whose slugification is lossy (`feature/settings`, `feature_settings`,
 * `Feature-Settings`) gets a deterministic short hash suffix so distinct branches never collide.
 */
export function branchToPageSlug(branch: string): string {
  const base = slugify(branch);
  if (base === branch) return base;
  const hash = crypto.createHash("sha256").update(branch).digest("hex").slice(0, 6);
  return `${base}-${hash}`;
}
