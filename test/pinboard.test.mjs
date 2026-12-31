import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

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
    PINBOARD_HOME: opts.homeDir || homeDir,
    PINBOARD_PORT: String(opts.port || testPort),
    PINBOARD_HOST: "127.0.0.1",
    ...(opts.env || {}),
  };
  const out = execFileSync(process.execPath, [cliBin, ...args], {
    cwd: opts.cwd,
    env,
    encoding: "utf8",
    input: opts.input,
  });
  return opts.json ? JSON.parse(out) : out;
}

function runCliExpectFail(args, opts = {}) {
  try {
    runCli(args, opts);
    assert.fail(`Expected CLI command to fail: ${args.join(" ")}`);
  } catch (err) {
    return `${err.stdout || ""}${err.stderr || ""}${err.message || ""}`;
  }
}

// Helper to craft a minimal valid AVIF header with ftyp + meta/iprp/ipco/ispe (640x360)
function makeMinimalAvif(width, height) {
  const box = (type, body) => {
    const b = Buffer.alloc(8 + body.length);
    b.writeUInt32BE(b.length, 0);
    b.write(type, 4, 4, "ascii");
    body.copy(b, 8);
    return b;
  };
  const ftyp = box("ftyp", Buffer.from("avif\0\0\0\0avifmif1", "ascii"));
  const ispeBody = Buffer.alloc(12);
  ispeBody.writeUInt32BE(0, 0); // version + flags
  ispeBody.writeUInt32BE(width, 4);
  ispeBody.writeUInt32BE(height, 8);
  const ipco = box("ipco", box("ispe", ispeBody));
  const iprp = box("iprp", ipco);
  const metaBody = Buffer.concat([Buffer.alloc(4), iprp]);
  const meta = box("meta", metaBody);
  return Buffer.concat([ftyp, meta]);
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
    assert.equal(res.count, 2); // 1 note + 1 consolidated Before(v1)/After(v2) card
    const heroCard = res.items.find((i) => i.kind === "image");
    assert.ok(heroCard);
    assert.equal(heroCard.revisions.length, 2);
    assert.equal(heroCard.revisions[0].label, "Before");
    assert.equal(heroCard.revisions[1].label, "After");

    // Re-running identical before/after manifest must stay idempotent (still 2 revisions, no v3!)
    const resAgain = runCli(["batch", "--manifest", "-", "--json"], {
      json: true,
      input: JSON.stringify(manifest),
    });
    const heroAgain = resAgain.items.find((i) => i.kind === "image");
    assert.equal(heroAgain.revisions.length, 2);

    // Pages should be sorted by most recently updated first
    const pageList = runCli(["page", "list", "--project", "AcmeApp", "--json"], { json: true });
    assert.equal(pageList.pages[0].slug, "pr-206-marketing");
    assert.equal(pageList.pages[1].slug, "pr-206-admin-panel");
  });

  it("performs full comment CRUD, supports global open-comment lookup, and persists history", async () => {
    // Get image item ID on marketing page
    const pageExport = runCli(
      ["export", "--project", "AcmeApp", "--page", "pr-206-marketing", "--format", "json"],
      { json: true }
    );
    const afterItem = pageExport.items.find((i) => i.kind === "image");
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

    // 3. AI records outcome + passing verification, then replies and resolves
    const apiBase = `http://localhost:${testPort}`;
    const outRes = await fetch(`${apiBase}/api/comments/${created.comment.id}/outcomes`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        outcome: "done",
        explanation: "Updated font-weight from 600 to 700",
        noVisualReason: "Verified in CSS unit test",
        author: "AI (Antigravity)",
        actorType: "ai",
      }),
    });
    assert.equal(outRes.status, 201);
    const verRes = await fetch(`${apiBase}/api/comments/${created.comment.id}/verifications`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        verdict: "pass",
        resolve: false,
        observation: "Confirmed font-weight: 700 in compiled CSS",
        author: "Reviewer",
        actorType: "ai",
      }),
    });
    assert.equal(verRes.status, 201);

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
      [
        "comments",
        "edit",
        created.comment.id,
        "--body",
        "Make headline 700 + tighter tracking",
        "--author",
        "Alex",
        "--actor-type",
        "human",
        "--json",
      ],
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
    runCli(["comments", "delete", created.comment.id, "--author", "Alex", "--actor-type", "human", "--json"], { json: true });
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

    // Block cross-origin browser requests from external sites AND other localhost ports
    const evilRes = await fetch(`${baseUrl}/api/workspace`, {
      headers: { Origin: "https://evil.example" },
    });
    assert.equal(evilRes.status, 403);

    const otherLocalPortRes = await fetch(`${baseUrl}/api/workspace`, {
      headers: { Origin: "http://localhost:3000" },
    });
    assert.equal(otherLocalPortRes.status, 403);

    const otherLocalMediaRes = await fetch(`${baseUrl}${assetUrl}`, {
      headers: { Origin: "http://localhost:3000" },
    });
    assert.equal(otherLocalMediaRes.status, 403);

    // Allow Pinboard's own same-port loopback origin
    const samePortOrigin = `http://localhost:${testPort}`;
    const localRes = await fetch(`${baseUrl}/api/workspace`, {
      headers: { Origin: samePortOrigin },
    });
    assert.equal(localRes.status, 200);
    assert.equal(localRes.headers.get("access-control-allow-origin"), samePortOrigin);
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

    // Switching branches in wtA from feature-a to feature-c must NOT reuse feature-a's board!
    git(["checkout", "-b", "feature-c"], wtA);
    const listOnC = runCli(["comments", "list", "--status", "open", "--json"], { cwd: wtA, json: true });
    assert.equal(listOnC.ambiguous, true);
    assert.equal(listOnC.comments.length, 0);
  });

  it("disambiguates two unrelated repos with the same basename and isolates fresh checkouts", () => {
    const repo1 = path.join(tmpDir, "client-a", "dashboard");
    const repo2 = path.join(tmpDir, "client-b", "dashboard");
    const freshRepo = path.join(tmpDir, "brand-new-repo");
    fs.mkdirSync(repo1, { recursive: true });
    fs.mkdirSync(repo2, { recursive: true });
    fs.mkdirSync(freshRepo, { recursive: true });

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

    for (const r of [repo1, repo2, freshRepo]) {
      git(["init", "-b", "main"], r);
      fs.writeFileSync(path.join(r, "README.md"), "# repo\n");
      git(["add", "README.md"], r);
      git(["commit", "-m", "init"], r);
    }

    const u1 = runCli(["upload", imgSvg, "--page", "home", "--title", "Client A", "--slot", "hero", "--json"], { cwd: repo1, json: true });
    const u2 = runCli(["upload", imgSvg, "--page", "home", "--title", "Client B", "--slot", "hero", "--json"], { cwd: repo2, json: true });
    assert.notEqual(u1.project.id, u2.project.id);
    assert.notEqual(u1.project.slug, u2.project.slug);

    // Explicit --url pointing to Client A's board from inside Client B's checkout MUST land on Client A!
    const crossUpload = runCli(
      ["upload", imgB, "--url", u1.url, "--slot", "hero", "--revision-label", "Explicit URL v2", "--json"],
      { cwd: repo2, json: true }
    );
    assert.equal(crossUpload.project.id, u1.project.id);
    assert.equal(crossUpload.items[0].revisions.length, 2);
    const clientBExport = runCli(
      ["export", "--project", u2.project.slug, "--page", "home", "--format", "json"],
      { cwd: repo2, json: true }
    );
    assert.equal(clientBExport.items[0].revisions.length, 1, "Client B's card must remain untouched");

    // Distinct Git branches with colliding naive slugs (`feature/settings` vs `feature-settings`) must get distinct boards!
    const wtSlash = path.join(tmpDir, "client-a", "wt-slash");
    const wtDash = path.join(tmpDir, "client-a", "wt-dash");
    git(["worktree", "add", "-b", "feature/settings", wtSlash], repo1);
    git(["worktree", "add", "-b", "feature-settings", wtDash], repo1);

    const upSlash = runCli(["upload", imgSvg, "--title", "Slash Screen", "--slot", "main", "--json"], { cwd: wtSlash, json: true });
    const upDash = runCli(["upload", imgSvg, "--title", "Dash Screen", "--slot", "main", "--json"], { cwd: wtDash, json: true });
    assert.notEqual(upSlash.page.id, upDash.page.id);
    assert.notEqual(upSlash.page.slug, upDash.page.slug);
    assert.equal(upDash.items[0].revisions.length, 1);

    runCli(
      ["comments", "add", "--item", upSlash.items[0].id, "--x", "30", "--y", "30", "--body", "Slash-only comment", "--json"],
      { cwd: wtSlash, json: true }
    );
    const dashComments = runCli(["comments", "list", "--status", "open", "--json"], { cwd: wtDash, json: true });
    assert.equal(dashComments.comments.length, 0, "feature-settings must not see feature/settings comments");
    const slashComments = runCli(["comments", "list", "--status", "open", "--json"], { cwd: wtSlash, json: true });
    assert.equal(slashComments.comments.length, 1);
    assert.equal(slashComments.comments[0].body, "Slash-only comment");

    // Fresh checkout with no Pinboard board must NOT receive comments from other repos
    const freshComments = runCli(["comments", "list", "--status", "open", "--json"], { cwd: freshRepo, json: true });
    assert.equal(freshComments.unmatchedProject, true);
    assert.equal(freshComments.comments.length, 0);

    // Read-only comments list on misspelled page must fail and NOT create an empty page
    const errMsg = runCliExpectFail(
      ["comments", "list", "--project", u1.project.slug, "--page", "typo-nonexistent-page", "--json"],
      { cwd: repo1 }
    );
    assert.ok(errMsg.includes("Page not found"));
    const pagesAfter = runCli(["page", "list", "--project", u1.project.slug, "--json"], { cwd: repo1, json: true });
    assert.equal(pagesAfter.pages.some((p) => p.slug === "typo-nonexistent-page"), false);
  });

  it("enforces batch pre-validation, content-hash idempotency, image validation (plain text / AVIF / SVG), and revision aspect ratio", async () => {
    const plainText = path.join(tmpDir, "fake.png");
    fs.writeFileSync(plainText, "hello this is plain text, not an image");
    const errTxt = runCliExpectFail(["upload", plainText, "--project", "AcmeApp", "--page", "img-validation"]);
    assert.ok(errTxt.includes("Unsupported or invalid image"));

    // Batch with missing afterFile must abort BEFORE committing the note or beforeFile
    const badManifest = {
      project: "AcmeApp",
      page: "atomic-batch-check",
      notes: [{ slotKey: "n1", title: "Should Not Exist", body: "abort me" }],
      items: [{ beforeFile: imgA, afterFile: path.join(tmpDir, "missing-after.png"), title: "Broken Pair" }],
    };
    runCliExpectFail(["batch", "--manifest", "-"], { input: JSON.stringify(badManifest) });
    const checkPages = runCli(["page", "list", "--project", "AcmeApp", "--json"], { json: true });
    assert.equal(checkPages.pages.some((p) => p.slug === "atomic-batch-check"), false);

    // Re-running identical batch manifest must be idempotent (no redundant v2 revision!)
    const goodManifest = {
      project: "AcmeApp",
      page: "idempotent-check",
      items: [{ file: imgSvg, title: "Stable Screen", slotKey: "stable-slot" }],
    };
    const r1 = runCli(["batch", "--manifest", "-", "--json"], { input: JSON.stringify(goodManifest), json: true });
    const r2 = runCli(["batch", "--manifest", "-", "--json"], { input: JSON.stringify(goodManifest), json: true });
    assert.equal(r1.items[0].revisions.length, 1);
    assert.equal(r2.items[0].revisions.length, 1);

    // SVG with explicit width/height != viewBox must use explicit width/height
    const explicitSvg = path.join(tmpDir, "explicit.svg");
    fs.writeFileSync(
      explicitSvg,
      `<svg xmlns="http://www.w3.org/2000/svg" width="400" height="250" viewBox="0 0 800 500"><rect width="800" height="500"/></svg>`
    );
    const svgUp = runCli(
      ["upload", explicitSvg, "--project", "AcmeApp", "--page", "idempotent-check", "--slot", "aspect-test", "--json"],
      { json: true }
    );
    assert.equal(svgUp.items[0].revisions[0].naturalWidth, 400);
    assert.equal(svgUp.items[0].revisions[0].naturalHeight, 250);

    // AVIF dimension parsing via ispe box (640x360) + switching back to v1 recomputes height
    const avifPath = path.join(tmpDir, "sample.avif");
    fs.writeFileSync(avifPath, makeMinimalAvif(640, 360));
    const avifUp = runCli(
      ["upload", avifPath, "--project", "AcmeApp", "--page", "idempotent-check", "--slot", "aspect-test", "--json"],
      { json: true }
    );
    assert.equal(avifUp.items[0].revisions[1].naturalWidth, 640);
    assert.equal(avifUp.items[0].revisions[1].naturalHeight, 360);
    const heightV2 = avifUp.items[0].height;
    const rev1Id = avifUp.items[0].revisions[0].id;
    const patchRes = await fetch(`http://127.0.0.1:${testPort}/api/items/${avifUp.items[0].id}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ currentRevisionId: rev1Id }),
    });
    const patched = await patchRes.json();
    assert.notEqual(patched.item.height, heightV2);
    assert.equal(patched.item.height, Math.round(patched.item.width * (250 / 400)));

    // Tall full-page desktop & mobile screenshots keep readable widths across resolutions
    const tallDesktopSvg = path.join(tmpDir, "tall-desktop.svg");
    fs.writeFileSync(tallDesktopSvg, `<svg xmlns="http://www.w3.org/2000/svg" width="1280" height="4335" viewBox="0 0 1280 4335"><rect width="1280" height="4335" fill="#fff"/></svg>`);
    const tallUp = runCli(
      ["upload", tallDesktopSvg, "--project", "AcmeApp", "--page", "idempotent-check", "--slot", "tall-desktop", "--json"],
      { json: true }
    );
    assert.equal(tallUp.items[0].width, 720);
    assert.equal(tallUp.items[0].height, Math.round(4335 * (720 / 1280)));

    const tallMobileSvg = path.join(tmpDir, "tall-mobile.svg");
    fs.writeFileSync(tallMobileSvg, `<svg xmlns="http://www.w3.org/2000/svg" width="390" height="6500" viewBox="0 0 390 6500"><rect width="390" height="6500" fill="#fff"/></svg>`);
    const mobileUp = runCli(
      ["upload", tallMobileSvg, "--project", "AcmeApp", "--page", "idempotent-check", "--slot", "tall-mobile", "--json"],
      { json: true }
    );
    assert.equal(mobileUp.items[0].width, 320);
    assert.equal(mobileUp.items[0].height, Math.round(6500 * (320 / 390)));
  });

  it("blocks different PINBOARD_HOME on same port, validates private file perms, and preserves existing skills on install", () => {
    // 1. Different PINBOARD_HOME on the same port must fail instead of writing to the first instance
    const otherHome = path.join(tmpDir, "other-home");
    const mismatchErr = runCliExpectFail(["project", "list", "--json"], { homeDir: otherHome });
    assert.ok(mismatchErr.includes("another Pinboard instance"));

    // 2. Private directory & DB file permissions (0700 / 0600 on POSIX)
    if (process.platform !== "win32") {
      const dirMode = fs.statSync(homeDir).mode & 0o777;
      const dbMode = fs.statSync(path.join(homeDir, "pinboard.db")).mode & 0o777;
      assert.equal(dirMode, 0o700);
      assert.equal(dbMode, 0o600);
    }

    // 3. Installer must NEVER overwrite or delete pre-existing skill directories or sibling skills,
    //    AND must install a standalone runtime into ~/.pinboard/install so deleting the clone keeps working.
    const fakeHome = path.join(tmpDir, "fake-home");
    const tempClone = path.join(tmpDir, "temp-clone");
    fs.mkdirSync(path.join(tempClone, "dist", "web"), { recursive: true });
    fs.cpSync(path.join(repoRoot, "bin"), path.join(tempClone, "bin"), { recursive: true });
    fs.cpSync(path.join(repoRoot, "dist", "cli.js"), path.join(tempClone, "dist", "cli.js"));
    fs.cpSync(path.join(repoRoot, "dist", "server.js"), path.join(tempClone, "dist", "server.js"));
    if (fs.existsSync(path.join(repoRoot, "dist", "web", "index.html"))) {
      fs.cpSync(path.join(repoRoot, "dist", "web"), path.join(tempClone, "dist", "web"), { recursive: true });
    } else {
      fs.writeFileSync(path.join(tempClone, "dist", "web", "index.html"), "<!doctype html><title>Pinboard</title>");
    }
    fs.cpSync(path.join(repoRoot, "skills"), path.join(tempClone, "skills"), { recursive: true });
    fs.cpSync(path.join(repoRoot, "scripts", "install-skills.mjs"), path.join(tempClone, "scripts", "install-skills.mjs"));

    const existingSkillDir = path.join(fakeHome, ".codex", "skills", "pinboard");
    const siblingSkillDir = path.join(fakeHome, ".codex", "skills", "other-skill");
    fs.mkdirSync(existingSkillDir, { recursive: true });
    fs.mkdirSync(siblingSkillDir, { recursive: true });
    fs.writeFileSync(path.join(existingSkillDir, "custom.md"), "do not delete me");
    fs.writeFileSync(path.join(siblingSkillDir, "keep.md"), "sibling skill");

    let installFailed = false;
    try {
      execFileSync(process.execPath, [path.join(tempClone, "scripts", "install-skills.mjs")], {
        env: { ...process.env, HOME: fakeHome, PINBOARD_HOME: "" },
        encoding: "utf8",
      });
    } catch {
      installFailed = true;
    }
    assert.equal(installFailed, true, "Installer should exit non-zero when skipping a conflicting path");
    assert.equal(fs.readFileSync(path.join(existingSkillDir, "custom.md"), "utf8"), "do not delete me");
    assert.equal(fs.readFileSync(path.join(siblingSkillDir, "keep.md"), "utf8"), "sibling skill");

    // Delete the cloned repo completely — installed CLI & non-conflicting skill must still work!
    fs.rmSync(tempClone, { recursive: true, force: true });

    const installedSkill = path.join(fakeHome, ".agents", "skills", "pinboard", "SKILL.md");
    const installedCli = path.join(fakeHome, ".local", "bin", "pinboard");
    assert.ok(fs.readFileSync(installedSkill, "utf8").includes("Pinboard Visual Review Skill"));
    assert.ok(fs.lstatSync(installedCli).isSymbolicLink());
    assert.ok(
      fs.readlinkSync(installedCli).includes(path.join(".pinboard", "install")),
      "CLI symlink should point to standalone ~/.pinboard/install copy"
    );
    const helpOut = execFileSync(process.execPath, [installedCli, "--help"], {
      env: { ...process.env, HOME: fakeHome },
      encoding: "utf8",
    });
    assert.ok(helpOut.includes("pinboard upload"));

    // `pinboard install-skills` must also work directly from the standalone ~/.pinboard/install copy!
    const fakeHome2 = path.join(tmpDir, "fake-home-2");
    fs.mkdirSync(path.join(fakeHome2, ".claude"), { recursive: true });
    const skillInstallOut = execFileSync(process.execPath, [installedCli, "install-skills", "--json"], {
      env: { ...process.env, HOME: fakeHome2 },
      encoding: "utf8",
    });
    const skillInstallJson = JSON.parse(skillInstallOut);
    assert.equal(skillInstallJson.skipped.length, 0);
    assert.equal(skillInstallJson.linked.length, 3);
    assert.ok(fs.existsSync(path.join(fakeHome2, ".claude", "skills", "pinboard", "SKILL.md")));
  });

  it("stacks independent items vertically and places grouped items side-by-side horizontally", () => {
    const manifest = {
      project: "AcmeApp",
      page: "vertical-group-layout",
      pageTitle: "Vertical + Group Layout",
      author: "AI (Antigravity)",
      sections: [{ title: "Screens", color: "#2563EB" }],
      items: [
        { file: imgSvg, section: "Screens", title: "Home — Wide", group: "home", slotKey: "home-wide" },
        { file: imgA, section: "Screens", title: "Home — Compact", group: "home", slotKey: "home-compact" },
        { file: imgSvg, section: "Screens", title: "Settings — Standalone", slotKey: "settings" },
        { file: imgA, section: "Screens", title: "Profile — Standalone", slotKey: "profile" },
      ],
    };

    const res = runCli(["batch", "--manifest", "-", "--json"], {
      json: true,
      input: JSON.stringify(manifest),
    });
    assert.equal(res.count, 4);

    const exported = runCli(["export", "--project", "AcmeApp", "--page", "vertical-group-layout", "--format", "json"], {
      json: true,
    });
    const bySlot = Object.fromEntries(exported.items.map((i) => [i.slotKey, i]));

    // Grouped items sit horizontally side-by-side on the same row
    assert.equal(bySlot["home-wide"].y, bySlot["home-compact"].y);
    assert.ok(bySlot["home-compact"].x > bySlot["home-wide"].x + bySlot["home-wide"].width);

    // Ungrouped items stack vertically on their own rows (even small ones!)
    assert.equal(bySlot.settings.x, bySlot["home-wide"].x);
    assert.ok(bySlot.settings.y > bySlot["home-wide"].y + bySlot["home-wide"].height);
    assert.equal(bySlot.profile.x, bySlot.settings.x);
    assert.ok(bySlot.profile.y > bySlot.settings.y + bySlot.settings.height);

    // Sequential `pinboard upload --group` also places items horizontally without reflowing earlier cards
    const seq1 = runCli(
      ["upload", imgA, "--project", "AcmeApp", "--page", "vertical-group-layout", "--section", "Screens", "--title", "Modal A", "--group", "modal-pair", "--slot", "modal-a", "--json"],
      { json: true }
    );
    const seq2 = runCli(
      ["upload", imgA, "--project", "AcmeApp", "--page", "vertical-group-layout", "--section", "Screens", "--title", "Modal B", "--group", "modal-pair", "--slot", "modal-b", "--json"],
      { json: true }
    );
    assert.equal(seq1.items[0].x, bySlot.profile.x);
    assert.ok(seq1.items[0].y > bySlot.profile.y + bySlot.profile.height);
    assert.equal(seq2.items[0].y, seq1.items[0].y);
    assert.ok(seq2.items[0].x > seq1.items[0].x + seq1.items[0].width);
  });

  it("supports image attachments on comments and replies (CLI + HTTP media + local filePath)", async () => {
    // 1. Comment with text + image attachment
    const created = runCli(
      [
        "comments",
        "add",
        "--project",
        "AcmeApp",
        "--page",
        "vertical-group-layout",
        "--x",
        "40",
        "--y",
        "45",
        "--body",
        "Match this reference spacing",
        "--attach",
        imgSvg,
        "--json",
      ],
      { json: true }
    );
    assert.equal(created.comment.attachments.length, 1);
    const att = created.comment.attachments[0];
    assert.equal(att.originalName, "mockup.svg");
    assert.equal(att.naturalWidth, 800);
    assert.equal(att.naturalHeight, 500);
    assert.ok(fs.existsSync(att.filePath), "Attachment filePath must exist on disk for AI agents to read");
    const mediaRes = await fetch(`http://127.0.0.1:${testPort}${att.assetUrl}`);
    assert.equal(mediaRes.status, 200);

    // 2. Image-only reply (no --body required when --attach is supplied)
    const replied = runCli(
      [
        "comments",
        "reply",
        created.comment.id,
        "--attach",
        imgA,
        "--author",
        "AI (Antigravity)",
        "--json",
      ],
      { json: true }
    );
    assert.equal(replied.comment.replies.length, 1);
    assert.equal(replied.comment.replies[0].body, "");
    assert.equal(replied.comment.replies[0].attachments.length, 1);
    assert.equal(replied.comment.replies[0].attachments[0].originalName, "before.png");

    // 3. Human-readable CLI output lists attachment file paths clearly
    const textList = runCli(["comments", "list", "--project", "AcmeApp", "--page", "vertical-group-layout", "--status", "open"]);
    assert.ok(textList.includes("[attachment] mockup.svg"));
    assert.ok(textList.includes(att.filePath));
    assert.ok(textList.includes("[attachment] before.png"));

    // 4. Rejects non-image attachments
    const bogus = path.join(tmpDir, "not-an-image.png");
    fs.writeFileSync(bogus, "plain text");
    const errOut = runCliExpectFail([
      "comments",
      "add",
      "--project",
      "AcmeApp",
      "--page",
      "vertical-group-layout",
      "--attach",
      bogus,
    ]);
    assert.ok(errOut.includes("Unsupported or invalid image"));
  });

  it("lists review, page lifecycle, and shared URL commands in --help", () => {
    const help = runCli(["--help"]);
    for (const command of [
      "comments outcomes --manifest", "comments verify --manifest", "comments link", "comments sheet",
      "rounds claim", "rounds check", "rounds sheet", "page archive", "page restore",
      "config get", "config set public-url", "config unset public-url",
    ]) {
      assert.ok(help.includes(`pinboard ${command}`), `Missing help for ${command}`);
    }
    assert.match(help, /pinboard page delete .*--permanent/);
    assert.match(help, /--applies-everywhere.*--raised-before/);
  });

  it("enforces HTTP security headers, safe path/URI handling, finite coordinates, CLI boolean flags, and --version", async () => {
    const baseUrl = `http://127.0.0.1:${testPort}`;

    // 1. CLI --version and boolean flags placed BEFORE positional arguments must not swallow args
    const verOut = runCli(["--version", "--json"], { json: true });
    assert.equal(verOut.version, "0.1.0");
    const statusBeforePositional = runCli(["--json", "status"], { json: true });
    assert.equal(statusBeforePositional.running, true);

    // Reply with --resolve BEFORE commentId must work properly!
    const created = runCli(
      [
        "comments",
        "add",
        "--project",
        "AcmeApp",
        "--page",
        "vertical-group-layout",
        "--x",
        "25",
        "--y",
        "35",
        "--body",
        "Boolean flag test",
        "--json",
      ],
      { json: true }
    );
    await fetch(`${baseUrl}/api/comments/${created.comment.id}/outcomes`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        outcome: "done",
        explanation: "Handled boolean flag test",
        noVisualReason: "CLI flag verification test",
        author: "AI (Claude Code)",
        actorType: "ai",
      }),
    });
    await fetch(`${baseUrl}/api/comments/${created.comment.id}/verifications`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        verdict: "pass",
        resolve: false,
        observation: "Verified boolean flag handling",
        author: "Verifier",
        actorType: "ai",
      }),
    });
    const replied = runCli(
      [
        "comments",
        "reply",
        "--resolve",
        created.comment.id,
        "--body",
        "Resolved via leading --resolve flag",
        "--author",
        "AI (Claude Code)",
        "--json",
      ],
      { json: true }
    );
    assert.equal(replied.comment.status, "resolved");

    // Deleting via CLI must attribute actor via X-Pinboard-Actor header in history
    runCli(["comments", "delete", created.comment.id, "--author", "AI (Claude Code)", "--json"], { json: true });
    const hist = runCli(["history", "--project", "AcmeApp", "--page", "vertical-group-layout", "--json"], { json: true });
    const delEvt = hist.events.find((e) => e.entityId === created.comment.id && e.action === "deleted");
    assert.ok(delEvt);
    assert.equal(delEvt.actor, "AI (Claude Code)");
    assert.equal(delEvt.actorType, "ai");

    // 2. `pinboard page auto-layout` must fail cleanly on nonexistent page without creating it
    const layoutErr = runCliExpectFail(["page", "auto-layout", "--project", "AcmeApp", "--page", "does-not-exist"]);
    assert.ok(layoutErr.includes("Page not found"));

    // 3. `GET /media/.` must return 404 (not crash the server with EISDIR) and server stays alive
    const dotMedia = await fetch(`${baseUrl}/media/.`);
    assert.equal(dotMedia.status, 404);
    const healthAfter = await fetch(`${baseUrl}/api/health`);
    assert.equal(healthAfter.status, 200);
    const healthData = await healthAfter.json();
    assert.equal(healthData.version, "0.1.0");
    assert.ok(healthData.capabilities.includes("batch-v1"));

    // 4. Malformed URL encoding returns 400 (not 500)
    const badUri = await fetch(`${baseUrl}/api/projects/%E0%A4%A`);
    assert.equal(badUri.status, 400);

    // 5. Security headers on HTML and /media/*
    const pageDetailRes = await fetch(`${baseUrl}/api/resolve?project=acmeapp&page=vertical-group-layout`);
    const pageDetail = await pageDetailRes.json();
    const firstMediaUrl = pageDetail.items[0].revisions[0].assetUrl;
    const mediaRes = await fetch(`${baseUrl}${firstMediaUrl}`);
    assert.equal(mediaRes.status, 200);
    assert.equal(mediaRes.headers.get("cross-origin-resource-policy"), "same-origin");
    assert.equal(mediaRes.headers.get("x-content-type-options"), "nosniff");

    if (fs.existsSync(path.join(repoRoot, "dist", "web", "index.html"))) {
      const htmlRes = await fetch(`${baseUrl}/`);
      assert.equal(htmlRes.status, 200);
      assert.equal(htmlRes.headers.get("x-frame-options"), "SAMEORIGIN");
      assert.ok(htmlRes.headers.get("content-security-policy")?.includes("frame-ancestors 'self'"));
      assert.equal(htmlRes.headers.get("referrer-policy"), "no-referrer");
    }

    // 6. Non-finite coordinates return 400
    const nanRes = await fetch(`${baseUrl}/api/pages/${pageDetail.page.id}/comments`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ x: null, y: 10, body: "Invalid coords" }),
    });
    assert.equal(nanRes.status, 400);

    // 7. Cross-page replaceItemId, cross-page comment itemId, cross-page sectionId, and invalid revisionId are all rejected with 400
    const otherPageRes = await fetch(`${baseUrl}/api/resolve?project=acmeapp&page=pr-206-admin-panel`);
    const otherPage = await otherPageRes.json();
    const crossReplaceRes = await fetch(`${baseUrl}/api/pages/${otherPage.page.id}/items/upload`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        dataBase64: TINY_PNG.toString("base64"),
        filename: "x.png",
        replaceItemId: pageDetail.items[0].id,
      }),
    });
    assert.equal(crossReplaceRes.status, 400);

    const crossCommentRes = await fetch(`${baseUrl}/api/pages/${otherPage.page.id}/comments`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        itemId: pageDetail.items[0].id,
        x: 50,
        y: 50,
        body: "Should never link to another page's item",
      }),
    });
    assert.equal(crossCommentRes.status, 400);

    const crossRevisionRes = await fetch(`${baseUrl}/api/pages/${pageDetail.page.id}/comments`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        itemId: pageDetail.items[0].id,
        revisionId: otherPage.items[0].revisions[0].id,
        x: 50,
        y: 50,
        body: "Should reject revision from another item",
      }),
    });
    assert.equal(crossRevisionRes.status, 400);

    const crossSectionRes = await fetch(`${baseUrl}/api/pages/${otherPage.page.id}/items/note`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        title: "Bad section",
        body: "Cross-page section",
        sectionId: pageDetail.sections[0].id,
      }),
    });
    assert.equal(crossSectionRes.status, 400);

    // 8. CLI targeting errors must fail loudly instead of silently posting to the wrong board
    const badUrlErr = runCliExpectFail(["comments", "list", "--url", "not-a-valid-url"]);
    assert.ok(badUrlErr.includes("Invalid Pinboard URL"));

    const unknownPathErr = runCliExpectFail(["comments", "list", "--url", `${baseUrl}/wrong/route`]);
    assert.ok(unknownPathErr.includes("Unrecognized Pinboard URL"));

    const missingValErr = runCliExpectFail(["comments", "add", "--page", "--body", "Missing page value"]);
    assert.ok(missingValErr.includes("requires a value"));

    const conflictErr = runCliExpectFail([
      "comments",
      "list",
      "--project",
      "other-proj",
      "--url",
      `${baseUrl}/p/acmeapp/vertical-group-layout`,
    ]);
    assert.ok(conflictErr.includes("Conflicting targets"));

    const missingTargetPageErr = runCliExpectFail([
      "comments",
      "add",
      "--project",
      "AcmeApp",
      "--page",
      "nonexistent-board-for-comment",
      "--body",
      "Should not create a phantom board",
    ]);
    assert.ok(missingTargetPageErr.includes("Page not found"));

    // 9. Wide panoramic images preserve exact aspect ratio (no vertical clamping to 120px!)
    const wideSvg = path.join(tmpDir, "wide-banner.svg");
    fs.writeFileSync(
      wideSvg,
      `<svg xmlns="http://www.w3.org/2000/svg" width="2000" height="200" viewBox="0 0 2000 200"><rect width="2000" height="200" fill="#2563EB"/></svg>`
    );
    const wideUp = runCli(
      ["upload", wideSvg, "--project", "AcmeApp", "--page", "vertical-group-layout", "--slot", "wide-banner", "--json"],
      { json: true }
    );
    assert.equal(wideUp.items[0].width, 720);
    assert.equal(wideUp.items[0].height, 72);

    // 10. Installer must refuse to delete unrelated files inside ~/.pinboard/install without --force
    const protectedHome = path.join(tmpDir, "protected-install-home");
    const foreignInstallDir = path.join(protectedHome, "install");
    fs.mkdirSync(foreignInstallDir, { recursive: true });
    fs.writeFileSync(path.join(foreignInstallDir, "my-notes.txt"), "important unrelated user data");

    let refusedOverwrite = false;
    try {
      execFileSync(process.execPath, [path.join(repoRoot, "scripts", "install-skills.mjs")], {
        env: { ...process.env, HOME: protectedHome, PINBOARD_HOME: protectedHome },
        encoding: "utf8",
      });
    } catch {
      refusedOverwrite = true;
    }
    assert.equal(refusedOverwrite, true, "Installer must refuse to overwrite non-Pinboard files in installRoot without --force");
    assert.equal(
      fs.readFileSync(path.join(foreignInstallDir, "my-notes.txt"), "utf8"),
      "important unrelated user data",
      "Unrelated files in installRoot must remain untouched"
    );

    // 11. Upgrading a legacy installation (no .pinboard-runtime.json) must NOT delete unrelated files inside dist/
    const legacyHome = path.join(tmpDir, "legacy-install-home");
    const legacyInstallDir = path.join(legacyHome, "install");
    fs.mkdirSync(path.join(legacyInstallDir, "bin"), { recursive: true });
    fs.mkdirSync(path.join(legacyInstallDir, "dist", "web", "assets"), { recursive: true });
    fs.writeFileSync(path.join(legacyInstallDir, "bin", "pinboard.mjs"), "#!/usr/bin/env node\n");
    fs.writeFileSync(path.join(legacyInstallDir, "dist", "cli.js"), "// legacy cli\n");
    fs.writeFileSync(path.join(legacyInstallDir, "dist", "server.js"), "// legacy server\n");
    fs.writeFileSync(path.join(legacyInstallDir, "dist", "my-custom-notes.txt"), "do not delete me");

    let refusedLegacyDist = false;
    try {
      execFileSync(process.execPath, [path.join(repoRoot, "scripts", "install-skills.mjs")], {
        env: { ...process.env, HOME: legacyHome, PINBOARD_HOME: legacyHome },
        encoding: "utf8",
      });
    } catch {
      refusedLegacyDist = true;
    }
    assert.equal(refusedLegacyDist, true, "Legacy upgrade must refuse to delete unrelated files inside dist/");
    assert.equal(
      fs.readFileSync(path.join(legacyInstallDir, "dist", "my-custom-notes.txt"), "utf8"),
      "do not delete me"
    );
  });

  it("prevents failed CLI operations from rebinding worktrees and rejects invalid/empty batches atomically", async () => {
    const repoDir = path.join(tmpDir, "binding-safety-repo");
    fs.mkdirSync(repoDir, { recursive: true });
    execFileSync("git", ["init", "-b", "main"], { cwd: repoDir, stdio: "ignore" });
    execFileSync("git", ["config", "user.name", "Test"], { cwd: repoDir, stdio: "ignore" });
    execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: repoDir, stdio: "ignore" });
    fs.writeFileSync(path.join(repoDir, "README.md"), "# test\n");
    execFileSync("git", ["add", "."], { cwd: repoDir, stdio: "ignore" });
    execFileSync("git", ["commit", "-m", "init"], { cwd: repoDir, stdio: "ignore" });

    // Bind repo to board-a via a valid upload
    const upA = runCli(["upload", imgA, "--page", "board-a", "--json"], { cwd: repoDir, json: true });
    assert.equal(upA.page.slug, "board-a");
    const ctxBefore = runCli(["context", "--json"], { cwd: repoDir, json: true });
    assert.equal(ctxBefore.binding.page, "board-a");

    // Failed note add (missing --body) targeting board-b must NOT rebind worktree to board-b
    const noteErr = runCliExpectFail(["note", "add", "--page", "board-b"], { cwd: repoDir });
    assert.ok(noteErr.includes("Missing --body"));
    assert.equal(runCli(["context", "--json"], { cwd: repoDir, json: true }).binding.page, "board-a");

    // Failed section ensure (missing --title) targeting board-b must NOT rebind worktree to board-b
    const secErr = runCliExpectFail(["section", "ensure", "--page", "board-b"], { cwd: repoDir });
    assert.ok(secErr.includes("Missing --title"));
    assert.equal(runCli(["context", "--json"], { cwd: repoDir, json: true }).binding.page, "board-a");

    // Empty batch manifest must fail and must NOT create board-empty or rebind
    const emptyManifest = path.join(tmpDir, "empty-batch.json");
    fs.writeFileSync(emptyManifest, JSON.stringify({ page: "board-empty", items: [] }));
    const emptyErr = runCliExpectFail(["batch", "--manifest", emptyManifest], { cwd: repoDir });
    assert.ok(emptyErr.includes("nothing to publish"));

    // Batch item missing file must fail and must NOT publish sections/notes partially
    const brokenManifest = path.join(tmpDir, "broken-batch.json");
    fs.writeFileSync(
      brokenManifest,
      JSON.stringify({
        page: "board-broken",
        sections: [{ title: "Should Not Exist" }],
        notes: [{ title: "Should Not Exist", body: "Nope" }],
        items: [{ title: "Missing File Entry" }],
      })
    );
    const brokenErr = runCliExpectFail(["batch", "--manifest", brokenManifest], { cwd: repoDir });
    assert.ok(brokenErr.includes("Batch aborted before modifying Pinboard"));

    // Batch with nested items inside sections must fail loudly instead of reporting 0 items
    const nestedManifest = path.join(tmpDir, "nested-batch.json");
    fs.writeFileSync(
      nestedManifest,
      JSON.stringify({
        page: "board-nested",
        sections: [{ title: "Nested", items: [{ file: imgA, title: "Wrong Place" }] }],
      })
    );
    const nestedErr = runCliExpectFail(["batch", "--manifest", nestedManifest], { cwd: repoDir });
    assert.ok(nestedErr.includes("nested \"items\""));

    // Worktree binding must STILL point to board-a and none of the aborted boards should exist
    assert.equal(runCli(["context", "--json"], { cwd: repoDir, json: true }).binding.page, "board-a");
    const pagesRes = runCli(["page", "list", "--json"], { cwd: repoDir, json: true });
    assert.deepEqual(
      pagesRes.pages.map((p) => p.slug),
      ["board-a"]
    );

    // Self-contained HTML snapshot export embeds assets as data URIs and escapes HTML cleanly
    const snapRes = await fetch(`http://127.0.0.1:${testPort}/api/pages/${encodeURIComponent(upA.page.id)}/snapshot`);
    assert.equal(snapRes.status, 200);
    assert.ok((snapRes.headers.get("content-type") || "").includes("text/html"));
    assert.ok((snapRes.headers.get("content-disposition") || "").includes("snapshot.html"));
    assert.ok((snapRes.headers.get("content-security-policy") || "").includes("default-src 'none'"));
    const snapHtml = await snapRes.text();
    assert.ok(snapHtml.includes("data:image/png;base64,"), "Snapshot must embed visual assets inline as base64");
    assert.ok(snapHtml.includes("Exported from Pinboard"));
  });

  it("stops the background server cleanly", () => {
    const stopped = runCli(["stop", "--json"], { json: true });
    assert.equal(stopped.stopped, true);
    const status = runCli(["status", "--json"], { json: true });
    assert.equal(status.running, false);
  });
});

it("blocks batch preview and publish on a same-version legacy server without sending writes", async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "pinboard-legacy-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const requests = [];
  let capabilities;
  const server = http.createServer((req, res) => {
    requests.push(`${req.method} ${req.url}`);
    if (req.url === "/api/health") {
      res.end(JSON.stringify({
        ok: true, name: "pinboard", version: "0.1.0", pid: 12345,
        port: server.address().port, homeDir: home, capabilities,
      }));
    } else if (req.url === "/api/workspace") {
      res.end(JSON.stringify({ projects: [] }));
    } else {
      res.writeHead(404).end();
    }
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const env = {
    ...process.env, PINBOARD_HOME: home, PINBOARD_HOST: "127.0.0.1",
    PINBOARD_PORT: String(server.address().port),
  };
  const manifest = { project: "legacy", page: "review", notes: [{ slotKey: "note", title: "Test", body: "Test" }] };
  fs.writeFileSync(path.join(home, "batch.json"), JSON.stringify(manifest));
  const run = (...args) => promisify(execFile)(process.execPath, [cliBin, ...args, "--json"], { cwd: home, env });
  assert.equal(JSON.parse((await run("status")).stdout).running, true);
  for (const args of [["preview"], ["--dry-run"], []]) {
    await assert.rejects(run("batch", ...args, "--manifest", "batch.json"), (err) => {
      assert.equal(err.code, 1);
      const { error } = JSON.parse(err.stderr);
      assert.match(error, /pid 12345.*batch-v1.*pinboard stop && pinboard start/);
      return true;
    });
    capabilities = ["other"];
  }
  assert.deepEqual([...new Set(requests)], ["GET /api/health", "GET /api/workspace"]);
});
