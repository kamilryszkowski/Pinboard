import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..");
const cliBin = path.join(repoRoot, "bin", "pinboard.mjs");

// Minimal valid 2x2 PNG buffer (width=2, height=2)
const TINY_PNG = Buffer.from(
  "89504e470d0a1a0a0000000d494844520000000200000002080600000072b60d240000001349444154789c63f8cfc0f01f04181818fe01001d190401763d86780000000049454e44ae426082",
  "hex"
);

// Larger SVG for dimension parsing check (800x500)
const SAMPLE_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 800 500" width="800" height="500">
  <rect width="800" height="500" fill="#2563EB"/>
  <text x="40" y="90" fill="#fff" font-size="36">Sample Screen</text>
</svg>`;

const testPort = 14800 + Math.floor(Math.random() * 1000);
let tmpDir;
let homeDir;
let imgA;
let imgB;
let imgSvg;

function runCli(args, opts = {}) {
  const env = {
    ...process.env,
    PINBOARD_HOME: homeDir,
    PINBOARD_PORT: String(testPort),
    PINBOARD_HOST: "127.0.0.1",
  };
  const out = execFileSync(process.execPath, [cliBin, ...args], {
    cwd: opts.cwd,
    env,
    encoding: "utf8",
    input: opts.input,
  });
  return opts.json ? JSON.parse(out) : out;
}

describe("Pinboard end-to-end (CLI + Auto-start Server + SQLite Persistence)", () => {
  before(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pinboard-e2e-"));
    homeDir = path.join(tmpDir, "home");
    imgA = path.join(tmpDir, "before.png");
    imgB = path.join(tmpDir, "after.png");
    imgSvg = path.join(tmpDir, "mockup.svg");
    fs.writeFileSync(imgA, TINY_PNG);
    fs.writeFileSync(imgB, TINY_PNG);
    fs.writeFileSync(imgSvg, SAMPLE_SVG, "utf8");
  });

  after(() => {
    try {
      runCli(["stop"]);
    } catch {
      // ignore
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("auto-starts the server on first upload and creates project + flat 2-level page", () => {
    const res = runCli(
      [
        "upload",
        imgSvg,
        "--project",
        "AcmeApp",
        "--page",
        "pr-206-admin-panel",
        "--page-title",
        "PR #206 Admin Panel",
        "--section",
        "Admin Settings",
        "--title",
        "Team Access",
        "--badge",
        "DESKTOP",
        "--source-path",
        "app/src/TeamAccess.tsx",
        "--slot",
        "team-access",
        "--author",
        "AI (Antigravity)",
        "--json",
      ],
      { json: true }
    );

    assert.equal(res.project.slug, "acmeapp");
    assert.equal(res.page.path, "pr-206-admin-panel");
    assert.equal(res.page.parentId, null);
    assert.equal(res.items.length, 1);
    assert.equal(res.items[0].revisions.length, 1);
    assert.equal(res.items[0].revisions[0].naturalWidth, 800);
    assert.equal(res.items[0].revisions[0].naturalHeight, 500);
    assert.ok(res.url.includes(`/p/acmeapp/pr-206-admin-panel`));
  });

  it("stacks v2 revision onto the same slot without duplicating items", () => {
    const res = runCli(
      [
        "upload",
        imgB,
        "--project",
        "AcmeApp",
        "--page",
        "pr-206-admin-panel",
        "--slot",
        "team-access",
        "--revision-label",
        "Tightened padding",
        "--author",
        "AI (Antigravity)",
        "--json",
      ],
      { json: true }
    );

    assert.equal(res.items.length, 1);
    assert.equal(res.items[0].revisions.length, 2);
    assert.equal(res.items[0].revisions[1].version, 2);
    assert.equal(res.items[0].revisions[1].label, "Tightened padding");
  });

  it("uploads Before/After comparison pairs and sorts pages by last updated", () => {
    const manifest = {
      project: "AcmeApp",
      page: "pr-206-marketing",
      pageTitle: "Marketing Visuals",
      author: "AI (Codex)",
      notes: [
        {
          slotKey: "brief",
          title: "Review Brief",
          body: "Check hero framing and typography contrast.",
        },
      ],
      sections: [{ title: "Landing Hero", color: "#7C3AED" }],
      items: [
        {
          beforeFile: imgA,
          afterFile: imgSvg,
          section: "Landing Hero",
          title: "Hero Banner",
          sourcePath: "website/static/images/hero.png",
          slotKey: "hero-banner",
        },
      ],
    };

    const res = runCli(["batch", "--manifest", "-", "--json"], {
      json: true,
      input: JSON.stringify(manifest),
    });

    assert.equal(res.page.path, "pr-206-marketing");
    assert.equal(res.count, 3); // 1 note + BEFORE + AFTER
    const badges = res.items.map((i) => i.badge).filter(Boolean);
    assert.deepEqual(badges.sort(), ["AFTER", "BEFORE"]);

    // Pages should be sorted by most recently updated first
    const pageList = runCli(["page", "list", "--project", "AcmeApp", "--json"], { json: true });
    assert.equal(pageList.pages[0].slug, "pr-206-marketing");
    assert.equal(pageList.pages[1].slug, "pr-206-admin-panel");
  });

  it("performs full comment CRUD, supports global open-comment lookup, and persists history", () => {
    // Get item ID on marketing page
    const pageExport = runCli(
      ["export", "--project", "AcmeApp", "--page", "pr-206-marketing", "--format", "json"],
      { json: true }
    );
    const afterItem = pageExport.items.find((i) => i.badge === "AFTER");
    assert.ok(afterItem);

    // 1. Human drops a pin at 50%, 40% on 800x500 SVG -> expects 400x200px!
    const created = runCli(
      [
        "comments",
        "add",
        "--project",
        "AcmeApp",
        "--page",
        "pr-206-marketing",
        "--item",
        afterItem.id,
        "--x",
        "50",
        "--y",
        "40",
        "--body",
        "Make this headline slightly bolder",
        "--author",
        "Alex",
        "--actor-type",
        "human",
        "--json",
      ],
      { json: true }
    );

    assert.equal(created.comment.number, 1);
    assert.equal(created.comment.pixelX, 400);
    assert.equal(created.comment.pixelY, 200);
    assert.equal(created.comment.status, "open");

    // 2. AI reads open comments globally without even knowing the page slug!
    const globalOpen = runCli(["comments", "list", "--all", "--status", "open", "--json"], { json: true });
    assert.equal(globalOpen.comments.length, 1);
    assert.equal(globalOpen.comments[0].id, created.comment.id);
    assert.equal(globalOpen.comments[0].pageSlug, "pr-206-marketing");

    // 3. AI replies and resolves
    const replied = runCli(
      [
        "comments",
        "reply",
        created.comment.id,
        "--body",
        "Updated font-weight from 600 to 700 in v2.",
        "--author",
        "AI (Antigravity)",
        "--resolve",
        "--json",
      ],
      { json: true }
    );
    assert.equal(replied.comment.status, "resolved");
    assert.equal(replied.comment.replies.length, 1);

    // 4. Reopen and edit
    const reopened = runCli(["comments", "reopen", created.comment.id, "--json"], { json: true });
    assert.equal(reopened.comment.status, "open");

    const edited = runCli(
      ["comments", "edit", created.comment.id, "--body", "Make headline 700 + tighter tracking", "--json"],
      { json: true }
    );
    assert.equal(edited.comment.body, "Make headline 700 + tighter tracking");

    // 5. History records all CRUD events
    const history = runCli(
      ["history", "--project", "AcmeApp", "--page", "pr-206-marketing", "--json"],
      { json: true }
    );
    const actions = history.events.map((e) => e.action);
    assert.ok(actions.includes("created"));
    assert.ok(actions.includes("replied"));
    assert.ok(actions.includes("resolved"));
    assert.ok(actions.includes("reopened"));
    assert.ok(actions.includes("updated"));

    // 6. Delete comment and confirm history retains deleted record
    runCli(["comments", "delete", created.comment.id, "--json"], { json: true });
    const afterDelete = runCli(
      ["comments", "list", "--project", "AcmeApp", "--page", "pr-206-marketing", "--status", "all", "--json"],
      { json: true }
    );
    assert.equal(afterDelete.comments.length, 0);

    const historyAfter = runCli(
      ["history", "--project", "AcmeApp", "--page", "pr-206-marketing", "--json"],
      { json: true }
    );
    assert.ok(historyAfter.events.some((e) => e.action === "deleted"));
  });

  it("serves deep link resolution and uploaded assets over HTTP", async () => {
    const baseUrl = `http://127.0.0.1:${testPort}`;
    const resolveRes = await fetch(
      `${baseUrl}/api/resolve?project=acmeapp&page=pr-206-admin-panel`
    );
    assert.equal(resolveRes.status, 200);
    const detail = await resolveRes.json();
    assert.equal(detail.page.path, "pr-206-admin-panel");
    assert.equal(detail.ancestors.length, 0);

    const assetUrl = detail.items[0].revisions[0].assetUrl;
    const assetRes = await fetch(`${baseUrl}${assetUrl}`);
    assert.equal(assetRes.status, 200);
    assert.equal(assetRes.headers.get("x-content-type-options"), "nosniff");
    assert.ok(assetRes.headers.get("content-security-policy")?.includes("sandbox"));
    const assetBytes = Buffer.from(await assetRes.arrayBuffer());
    assert.ok(assetBytes.length > 0);

    // Block cross-origin browser requests from non-localhost origins
    const evilRes = await fetch(`${baseUrl}/api/workspace`, {
      headers: { Origin: "https://evil.example" },
    });
    assert.equal(evilRes.status, 403);

    // Allow localhost Vite dev origin
    const localRes = await fetch(`${baseUrl}/api/workspace`, {
      headers: { Origin: "http://localhost:5179" },
    });
    assert.equal(localRes.status, 200);
    assert.equal(localRes.headers.get("access-control-allow-origin"), "http://localhost:5179");
  });

  it("isolates parallel git worktrees under one canonical project and prevents cross-canvas comment leaks", () => {
    const repoDir = path.join(tmpDir, "MyApp");
    const wtA = path.join(tmpDir, "MyApp-feature-a");
    const wtB = path.join(tmpDir, "MyApp-feature-b");
    fs.mkdirSync(repoDir, { recursive: true });

    const git = (args, cwd) =>
      execFileSync("git", args, {
        cwd,
        encoding: "utf8",
        env: {
          ...process.env,
          GIT_AUTHOR_NAME: "Test",
          GIT_AUTHOR_EMAIL: "test@example.com",
          GIT_COMMITTER_NAME: "Test",
          GIT_COMMITTER_EMAIL: "test@example.com",
        },
      }).trim();

    git(["init", "-b", "main"], repoDir);
    fs.writeFileSync(path.join(repoDir, "README.md"), "# MyApp\n");
    git(["add", "README.md"], repoDir);
    git(["commit", "-m", "init"], repoDir);
    git(["worktree", "add", "-b", "feature-a", wtA], repoDir);
    git(["worktree", "add", "-b", "feature-b", wtB], repoDir);

    // Upload from wtA and wtB WITHOUT passing --project or --page!
    const upA = runCli(["upload", imgSvg, "--title", "Screen A", "--json"], { cwd: wtA, json: true });
    const upB = runCli(["upload", imgSvg, "--title", "Screen B", "--json"], { cwd: wtB, json: true });

    // Both map to the SAME canonical project "myapp", with separate branch pages
    assert.equal(upA.project.slug, "myapp");
    assert.equal(upB.project.slug, "myapp");
    assert.equal(upA.page.slug, "feature-a");
    assert.equal(upB.page.slug, "feature-b");

    // Worktree binding must NOT dirty git status
    assert.equal(git(["status", "--porcelain"], wtA), "");
    assert.equal(git(["status", "--porcelain"], wtB), "");

    // Add 1 comment to each worktree's canvas
    runCli(
      ["comments", "add", "--item", upA.items[0].id, "--x", "20", "--y", "30", "--body", "Fix A", "--json"],
      { cwd: wtA, json: true }
    );
    runCli(
      ["comments", "add", "--item", upB.items[0].id, "--x", "60", "--y", "70", "--body", "Fix B", "--json"],
      { cwd: wtB, json: true }
    );

    // Listing comments from wtA returns ONLY Fix A; from wtB returns ONLY Fix B
    const listA = runCli(["comments", "list", "--status", "open", "--json"], { cwd: wtA, json: true });
    const listB = runCli(["comments", "list", "--status", "open", "--json"], { cwd: wtB, json: true });
    assert.equal(listA.comments.length, 1);
    assert.equal(listA.comments[0].body, "Fix A");
    assert.equal(listB.comments.length, 1);
    assert.equal(listB.comments[0].body, "Fix B");

    // Listing from unbound main checkout flags ambiguity instead of mixing Thread A & B's comments!
    const listMain = runCli(["comments", "list", "--status", "open", "--json"], { cwd: repoDir, json: true });
    assert.equal(listMain.ambiguous, true);
    assert.equal(listMain.pages.length, 2);

    // Passing --url scopes precisely to that canvas
    const byUrl = runCli(
      ["comments", "list", "--url", `http://127.0.0.1:${testPort}/p/myapp/feature-b`, "--status", "open", "--json"],
      { cwd: repoDir, json: true }
    );
    assert.equal(byUrl.comments.length, 1);
    assert.equal(byUrl.comments[0].body, "Fix B");
  });

  it("stops the background server cleanly", () => {
    const stopped = runCli(["stop", "--json"], { json: true });
    assert.equal(stopped.stopped, true);
    const status = runCli(["status", "--json"], { json: true });
    assert.equal(status.running, false);
  });
});
