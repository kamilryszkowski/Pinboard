import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..");
const cliPath = path.join(repoRoot, "bin", "pinboard.mjs");

const ONE_BY_ONE_PNG_B64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
const ONE_BY_ONE_PNG_ALT_B64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

describe("Pinboard API CRUD, cascades, SSE events, layout resize, and HTML snapshot", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pinboard-crud-sse-"));
  const homeDir = path.join(tmpDir, "home");
  const testPort = 15600 + Math.floor(Math.random() * 600);
  const baseUrl = `http://127.0.0.1:${testPort}`;

  const png1 = path.join(tmpDir, "v1.png");
  const png2 = path.join(tmpDir, "v2.png");
  const tallSvg = path.join(tmpDir, "tall.svg");

  function runCli(args, opts = {}) {
    const out = execFileSync(process.execPath, [cliPath, ...args], {
      cwd: opts.cwd || tmpDir,
      env: {
        ...process.env,
        PINBOARD_HOME: homeDir,
        PINBOARD_PORT: String(testPort),
        PINBOARD_HOST: "127.0.0.1",
        PINBOARD_NO_OPEN: "1",
      },
      encoding: "utf8",
    });
    return opts.json ? JSON.parse(out) : out;
  }

  async function openSseCollector() {
    const controller = new AbortController();
    const res = await fetch(`${baseUrl}/api/events`, { signal: controller.signal });
    assert.equal(res.status, 200);
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    const events = [];
    let buf = "";

    const pump = (async () => {
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          buf += decoder.decode(value, { stream: true });
          const frames = buf.split("\n\n");
          buf = frames.pop() || "";
          for (const frame of frames) {
            const eventLine = frame.split("\n").find((l) => l.startsWith("event:"));
            const dataLine = frame.split("\n").find((l) => l.startsWith("data:"));
            if (eventLine && dataLine) {
              events.push({
                event: eventLine.slice(6).trim(),
                data: JSON.parse(dataLine.slice(5).trim()),
              });
            }
          }
        }
      } catch {
        // expected on abort
      }
    })();

    async function waitFor(predicate, timeoutMs = 3000) {
      const start = Date.now();
      while (Date.now() - start < timeoutMs) {
        const hit = events.find(predicate);
        if (hit) return hit;
        await new Promise((r) => setTimeout(r, 25));
      }
      throw new Error(`Timed out waiting for SSE event. Captured: ${JSON.stringify(events)}`);
    }

    return {
      events,
      waitFor,
      close: async () => {
        controller.abort();
        await pump;
      },
    };
  }

  before(() => {
    fs.writeFileSync(png1, Buffer.from(ONE_BY_ONE_PNG_B64, "base64"));
    fs.writeFileSync(png2, Buffer.from(ONE_BY_ONE_PNG_ALT_B64, "base64"));
    fs.writeFileSync(
      tallSvg,
      '<svg xmlns="http://www.w3.org/2000/svg" width="1280" height="4335" viewBox="0 0 1280 4335"><rect width="1280" height="4335" fill="#fff"/></svg>'
    );
    runCli(["start"]);
  });

  after(() => {
    try {
      runCli(["stop"]);
    } catch {
      // ignore
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("streams structured SSE events for AI uploads, skips deduped uploads, and tags human uploads", async () => {
    const sse = await openSseCollector();
    try {
      await sse.waitFor((e) => e.event === "connected");

      // 1. AI v1 upload emits reason="item", actorType="ai", version=1
      const up1 = runCli(
        [
          "upload",
          png1,
          "--project",
          "SseApp",
          "--page",
          "live-board",
          "--slot",
          "hero",
          "--title",
          "Hero Banner",
          "--json",
        ],
        { json: true }
      );
      const ev1 = await sse.waitFor(
        (e) =>
          e.event === "update" &&
          e.data.type === "page:changed" &&
          e.data.reason === "item" &&
          e.data.itemTitle === "Hero Banner"
      );
      assert.equal(ev1.data.actorType, "ai");
      assert.equal(ev1.data.version, 1);
      assert.equal(ev1.data.pageId, up1.page.id);

      // 2. Duplicate re-upload (same hash) must NOT emit another page:changed upload event
      const countBeforeDedupe = sse.events.filter(
        (e) => e.event === "update" && e.data.type === "page:changed"
      ).length;
      runCli(
        [
          "upload",
          png1,
          "--project",
          "SseApp",
          "--page",
          "live-board",
          "--slot",
          "hero",
          "--title",
          "Hero Banner",
          "--json",
        ],
        { json: true }
      );
      await new Promise((r) => setTimeout(r, 120));
      const countAfterDedupe = sse.events.filter(
        (e) => e.event === "update" && e.data.type === "page:changed"
      ).length;
      assert.equal(countAfterDedupe, countBeforeDedupe);

      // 3. AI v2 revision emits reason="revision", version=2
      runCli(
        [
          "upload",
          png2,
          "--project",
          "SseApp",
          "--page",
          "live-board",
          "--slot",
          "hero",
          "--title",
          "Hero Banner",
          "--json",
        ],
        { json: true }
      );
      const ev2 = await sse.waitFor(
        (e) =>
          e.event === "update" &&
          e.data.type === "page:changed" &&
          e.data.reason === "revision" &&
          e.data.version === 2
      );
      assert.equal(ev2.data.actorType, "ai");

      // 4. Web UI manual upload tags actorType="human"
      const manualRes = await fetch(`${baseUrl}/api/pages/${up1.page.id}/items/upload`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          dataBase64: `data:image/png;base64,${ONE_BY_ONE_PNG_B64}`,
          filename: "manual.png",
          title: "Manual Drop",
          actor: "You",
          actorType: "human",
        }),
      });
      assert.equal(manualRes.status, 201);
      const evHuman = await sse.waitFor(
        (e) =>
          e.event === "update" &&
          e.data.type === "page:changed" &&
          e.data.itemTitle === "Manual Drop"
      );
      assert.equal(evHuman.data.actorType, "human");
    } finally {
      await sse.close();
    }
  });

  it("supports section CLI, section moveChildrenBy, page PATCH, reply PATCH/DELETE, and auto-layout resize", async () => {
    const secRes = runCli(
      [
        "section",
        "ensure",
        "--project",
        "CrudApp",
        "--page",
        "board",
        "--title",
        "Header Section",
        "--json",
      ],
      { json: true }
    );
    const sectionId = secRes.section.id;
    const pageId = secRes.section.pageId;

    // Upload a tall desktop visual inside the section + an unsectioned note
    const upTall = runCli(
      [
        "upload",
        tallSvg,
        "--project",
        "CrudApp",
        "--page",
        "board",
        "--section",
        "Header Section",
        "--title",
        "Long Article",
        "--slot",
        "article",
        "--json",
      ],
      { json: true }
    );
    const item = upTall.items[0];
    assert.equal(item.width, 720);

    const noteRes = runCli(
      [
        "note",
        "add",
        "--project",
        "CrudApp",
        "--page",
        "board",
        "--title",
        "Free Note",
        "--body",
        "Unsectioned note",
        "--json",
      ],
      { json: true }
    );
    const freeNote = noteRes.item;

    // Move section with moveChildrenBy -> child item shifts by exact delta, free note does not
    const patchSecRes = await fetch(`${baseUrl}/api/sections/${sectionId}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        x: secRes.section.x + 120,
        y: secRes.section.y + 85,
        moveChildrenBy: { dx: 120, dy: 85 },
      }),
    });
    assert.equal(patchSecRes.status, 200);
    const afterMove = await (await fetch(`${baseUrl}/api/pages/${pageId}`)).json();
    const movedItem = afterMove.items.find((i) => i.id === item.id);
    const unmovedNote = afterMove.items.find((i) => i.id === freeNote.id);
    assert.equal(movedItem.x, item.x + 120);
    assert.equal(movedItem.y, item.y + 85);
    assert.equal(unmovedNote.x, freeNote.x);
    assert.equal(unmovedNote.y, freeNote.y);

    // Simulate legacy crushed width (201x680) -> POST auto-layout restores full 720px width
    await fetch(`${baseUrl}/api/items/${item.id}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ width: 201, height: 680 }),
    });
    const layoutRes = await fetch(`${baseUrl}/api/pages/${pageId}/auto-layout`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ actor: "You", actorType: "human" }),
    });
    assert.equal(layoutRes.status, 200);
    const laidOut = await layoutRes.json();
    const restoredItem = laidOut.items.find((i) => i.id === item.id);
    assert.equal(restoredItem.width, 720);
    assert.equal(restoredItem.height, Math.round(4335 * (720 / 1280)));

    // PATCH /api/pages/:id updates page title & description
    const patchPageRes = await fetch(`${baseUrl}/api/pages/${pageId}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ title: "Renamed Board", description: "Updated brief" }),
    });
    assert.equal(patchPageRes.status, 200);
    const renamed = await patchPageRes.json();
    assert.equal(renamed.page.title, "Renamed Board");
    assert.equal(renamed.page.description, "Updated brief");

    // Reply PATCH and DELETE
    const cRes = await fetch(`${baseUrl}/api/pages/${pageId}/comments`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ itemId: item.id, x: 40, y: 20, body: "Initial pin" }),
    });
    const { comment } = await cRes.json();
    const rRes = await fetch(`${baseUrl}/api/comments/${comment.id}/replies`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ body: "Original reply" }),
    });
    const { reply } = await rRes.json();

    const editReplyRes = await fetch(`${baseUrl}/api/replies/${reply.id}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ body: "Edited reply" }),
    });
    assert.equal(editReplyRes.status, 200);
    const editedComment = (await editReplyRes.json()).comment;
    assert.equal(editedComment.replies[0].body, "Edited reply");

    const delReplyRes = await fetch(`${baseUrl}/api/replies/${reply.id}`, { method: "DELETE" });
    assert.equal(delReplyRes.status, 200);
    const afterDelReply = (await delReplyRes.json()).comment;
    assert.equal(afterDelReply.replies.length, 0);
  });

  it("renders offline HTML snapshot with Before/Latest compare, notes, pins, and XSS escaping", async () => {
    const up = runCli(
      [
        "upload",
        png2,
        "--before",
        png1,
        "--project",
        "SnapApp",
        "--page",
        "xss-check",
        "--title",
        'Card <script>alert("title")</script>',
        "--slot",
        "xss-card",
        "--json",
      ],
      { json: true }
    );
    const pageId = up.page.id;
    const item = up.items[0];
    const v1Rev = item.revisions[0];

    await fetch(`${baseUrl}/api/pages/${pageId}/items/note`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        title: "Review Note",
        body: 'Check <img src=x onerror="alert(1)"> spacing',
      }),
    });
    const cRes = await fetch(`${baseUrl}/api/pages/${pageId}/comments`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        itemId: item.id,
        revisionId: v1Rev.id,
        x: 50,
        y: 50,
        body: '<script>evil()</script> Fix button padding',
      }),
    });
    const { comment } = await cRes.json();
    await fetch(`${baseUrl}/api/comments/${comment.id}/replies`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ body: "Fixed in v2", author: "AI", authorType: "ai" }),
    });

    const snapRes = await fetch(`${baseUrl}/api/pages/${pageId}/snapshot`);
    assert.equal(snapRes.status, 200);
    assert.ok((snapRes.headers.get("content-security-policy") || "").includes("default-src 'none'"));
    const html = await snapRes.text();

    assert.ok(html.includes("BEFORE"), "Snapshot should include BEFORE pane");
    assert.ok(html.includes("LATEST"), "Snapshot should include LATEST pane");
    assert.ok(html.includes("Review Note"), "Snapshot should include sticky note");
    assert.ok(html.includes("Fixed in v2"), "Snapshot should include reply");
    assert.ok(html.includes("data:image/png;base64,"), "Snapshot should embed base64 images");
    assert.ok(!html.includes("<script>"), "Snapshot must escape <script> tags");
    assert.ok(!html.includes('onerror="alert(1)"'), "Snapshot must escape HTML attributes");
  });

  it("handles DELETE cascades cleanly across items, sections, pages, and projects", async () => {
    const up = runCli(
      [
        "upload",
        png1,
        "--project",
        "DeleteMe",
        "--page",
        "page-one",
        "--section",
        "Temp Section",
        "--title",
        "Card A",
        "--slot",
        "a",
        "--json",
      ],
      { json: true }
    );
    const projectId = up.project.id;
    const pageId = up.page.id;
    const itemA = up.items[0];
    const sectionId = itemA.sectionId;

    const upB = runCli(
      [
        "upload",
        png2,
        "--project",
        "DeleteMe",
        "--page",
        "page-one",
        "--title",
        "Card B",
        "--slot",
        "b",
        "--json",
      ],
      { json: true }
    );
    const itemB = upB.items[0];

    await fetch(`${baseUrl}/api/pages/${pageId}/comments`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ itemId: itemA.id, x: 25, y: 25, body: "Pin on A" }),
    });

    // Delete item A -> removes A & its pin, leaves B intact
    assert.equal((await fetch(`${baseUrl}/api/items/${itemA.id}`, { method: "DELETE" })).status, 200);
    const detailAfterItemDel = await (await fetch(`${baseUrl}/api/pages/${pageId}`)).json();
    assert.deepEqual(
      detailAfterItemDel.items.map((i) => i.id),
      [itemB.id]
    );
    assert.equal(detailAfterItemDel.comments.length, 0);

    // Delete section -> section gone, page still exists
    assert.equal((await fetch(`${baseUrl}/api/sections/${sectionId}`, { method: "DELETE" })).status, 200);
    const detailAfterSecDel = await (await fetch(`${baseUrl}/api/pages/${pageId}`)).json();
    assert.equal(detailAfterSecDel.sections.length, 0);

    // Delete page -> 404 afterward
    assert.equal((await fetch(`${baseUrl}/api/pages/${pageId}`, { method: "DELETE" })).status, 200);
    assert.equal((await fetch(`${baseUrl}/api/pages/${pageId}`)).status, 404);

    // Delete project -> removed from workspace
    assert.equal((await fetch(`${baseUrl}/api/projects/${projectId}`, { method: "DELETE" })).status, 200);
    const ws = await (await fetch(`${baseUrl}/api/workspace`)).json();
    assert.ok(!ws.projects.some((p) => p.id === projectId));
  });

  it("supports area/box comments with auto-cropped PNGs and auto-records git commit SHAs on revisions & resolutions", async () => {
    // Set up a real temporary git repo with an initial commit
    const gitRepo = path.join(tmpDir, "git-app");
    fs.mkdirSync(gitRepo, { recursive: true });
    const git = (args) =>
      execFileSync("git", args, {
        cwd: gitRepo,
        encoding: "utf8",
        env: {
          ...process.env,
          GIT_AUTHOR_NAME: "Test Dev",
          GIT_AUTHOR_EMAIL: "test@example.com",
          GIT_COMMITTER_NAME: "Test Dev",
          GIT_COMMITTER_EMAIL: "test@example.com",
        },
      }).trim();
    git(["init"]);
    fs.writeFileSync(path.join(gitRepo, "README.md"), "# GitApp\n");
    git(["add", "README.md"]);
    git(["commit", "-m", "Initial commit"]);
    const sha1 = git(["rev-parse", "--short=7", "HEAD"]);

    // Copy png1 & png2 into gitRepo and upload v1 from inside gitRepo -> auto-records sha1
    const shot1 = path.join(gitRepo, "screen-v1.png");
    const shot2 = path.join(gitRepo, "screen-v2.png");
    fs.copyFileSync(png1, shot1);
    fs.copyFileSync(png2, shot2);

    const up1 = runCli(
      ["upload", shot1, "--page", "checkout", "--title", "Checkout", "--slot", "checkout", "--json"],
      { cwd: gitRepo, json: true }
    );
    const item = up1.items[0];
    assert.equal(item.revisions[0].commitSha, sha1);

    // Create an area/box comment via CLI -> verify width/height, pixelWidth/pixelHeight, and generated cropFilePath!
    const areaRes = runCli(
      [
        "comments",
        "add",
        "--page",
        "checkout",
        "--item",
        item.id,
        "--x",
        "10",
        "--y",
        "20",
        "--width",
        "40",
        "--height",
        "30",
        "--body",
        "Tighten padding in this card",
        "--json",
      ],
      { cwd: gitRepo, json: true }
    );
    const areaComment = areaRes.comment;
    assert.equal(areaComment.width, 40);
    assert.equal(areaComment.height, 30);
    assert.ok(areaComment.pixelWidth >= 1);
    assert.ok(areaComment.pixelHeight >= 1);
    assert.ok(areaComment.cropFilePath, "cropFilePath should be generated for PNG comments");
    assert.ok(fs.existsSync(areaComment.cropFilePath), "Cropped PNG file should exist on disk");
    assert.ok(areaComment.cropBounds && areaComment.cropBounds.width >= 1);

    // Make a second commit, upload v2, and reply+resolve -> auto-records sha2 on v2, reply, and resolvedCommitSha
    fs.writeFileSync(path.join(gitRepo, "README.md"), "# GitApp v2\n");
    git(["add", "README.md"]);
    git(["commit", "-m", "Fix padding"]);
    const sha2 = git(["rev-parse", "--short=7", "HEAD"]);
    assert.notEqual(sha1, sha2);

    const up2 = runCli(
      [
        "upload",
        shot2,
        "--page",
        "checkout",
        "--slot",
        "checkout",
        "--revision-label",
        "Tightened padding",
        "--json",
      ],
      { cwd: gitRepo, json: true }
    );
    assert.equal(up2.items[0].revisions[1].commitSha, sha2);

    const repRes = runCli(
      [
        "comments",
        "reply",
        areaComment.id,
        "--body",
        "Fixed padding in v2",
        "--resolve",
        "--json",
      ],
      { cwd: gitRepo, json: true }
    );
    assert.equal(repRes.comment.status, "resolved");
    assert.equal(repRes.comment.resolvedCommitSha, sha2);
    assert.equal(repRes.comment.replies[0].commitSha, sha2);

    // Comments list text output includes area box, crop path, and commit SHA
    const listText = runCli(["comments", "list", "--page", "checkout", "--status", "all"], {
      cwd: gitRepo,
    });
    assert.ok(listText.includes("[area 40%x30%]"));
    assert.ok(listText.includes("[crop]"));
    assert.ok(listText.includes(sha2));

    // HTML snapshot includes area highlight box and commit SHAs
    const snapHtml = await (await fetch(`${baseUrl}/api/pages/${up1.page.id}/snapshot`)).text();
    assert.ok(snapHtml.includes("pin-box"));
    assert.ok(snapHtml.includes(sha2));
  });
});
