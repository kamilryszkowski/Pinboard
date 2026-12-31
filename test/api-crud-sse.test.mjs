import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { encodeRgbToPng } from "../src/server/image-crop.ts";
import { parseImageMetadata } from "../src/server/image-meta.ts";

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

  it("serves immutable, reusable previews and preserves original media", async (t) => {
    const source = encodeRgbToPng(randomBytes(640 * 360 * 3), 640, 360);
    fs.writeFileSync(path.join(homeDir, "assets", "sample.png"), source);
    const url = `${baseUrl}/media/sample.png`;
    const invalid = await fetch(`${url}?preview=9999`);
    assert.deepEqual(Buffer.from(await invalid.arrayBuffer()), source);
    const encoders = spawnSync("ffmpeg", ["-encoders"], { encoding: "utf8" });
    if (!encoders.stdout?.includes("libwebp ")) {
      assert.deepEqual(Buffer.from(await (await fetch(`${url}?preview=192`)).arrayBuffer()), source);
      t.diagnostic("FFmpeg with libwebp unavailable, verified original fallback");
      return;
    }
    const preview = `${url}?preview=192`;
    const responses = await Promise.all([fetch(preview), fetch(preview)]);
    for (const response of responses) {
      assert.equal(response.headers.get("content-type"), "image/webp");
      assert.match(response.headers.get("cache-control"), /immutable/);
      const data = Buffer.from(await response.arrayBuffer());
      assert.ok(data.length < source.length);
      const { width, height } = parseImageMetadata(data);
      assert.deepEqual([width, height], [192, 108]);
    }
    const cached = path.join(homeDir, "previews", "sample.png.192.webp");
    const mtime = fs.statSync(cached).mtimeMs;
    const head = await fetch(preview, { method: "HEAD" });
    assert.equal(Number(head.headers.get("content-length")), fs.statSync(cached).size);
    assert.equal(fs.statSync(cached).mtimeMs, mtime);
    assert.deepEqual(Buffer.from(await (await fetch(url)).arrayBuffer()), source);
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

    // Delete page -> archives by default (hidden from normal list), then ?permanent=1 deletes permanently -> 404
    assert.equal((await fetch(`${baseUrl}/api/pages/${pageId}`, { method: "DELETE" })).status, 200);
    const activePagesAfterArchive = await (await fetch(`${baseUrl}/api/projects/${projectId}/pages`)).json();
    assert.equal(activePagesAfterArchive.pages.length, 0);
    assert.equal((await fetch(`${baseUrl}/api/pages/${pageId}?permanent=1`, { method: "DELETE" })).status, 200);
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

    const v2RevId = up2.items[0].revisions[1].id;
    // Record done outcome + passing verification before AI resolves
    const outRes = await fetch(`${baseUrl}/api/comments/${areaComment.id}/outcomes`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        outcome: "done",
        explanation: "Tightened card padding in v2",
        evidenceRevisionId: v2RevId,
        author: "AI",
        actorType: "ai",
      }),
    });
    assert.equal(outRes.status, 201);
    const verRes = await fetch(`${baseUrl}/api/comments/${areaComment.id}/verifications`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        verdict: "pass",
        observation: "Verified tighter card padding in v2 crop",
        evidenceRevisionId: v2RevId,
        author: "Verifier",
        actorType: "ai",
      }),
    });
    assert.equal(verRes.status, 201);
    const verified = (await verRes.json()).comment;
    assert.equal(verified.status, "resolved");
    assert.equal(verified.acceptedBy, "Verifier");
    assert.ok(verified.acceptedAt);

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

  it("supports MP4 & WebM uploads, revision stacking, HTTP Range streaming (206/416), video pins, and offline HTML snapshots", async () => {
    const makeIsoBox = (type, body) => {
      const buf = Buffer.alloc(8 + body.length);
      buf.writeUInt32BE(buf.length, 0);
      buf.write(type, 4, "ascii");
      body.copy(buf, 8);
      return buf;
    };
    const makeFixtureMp4 = (width, height) => {
      const ftypBody = Buffer.alloc(16);
      ftypBody.write("isom", 0, "ascii");
      ftypBody.writeUInt32BE(0x200, 4);
      ftypBody.write("isom", 8, "ascii");
      ftypBody.write("mp41", 12, "ascii");
      const tkhdBody = Buffer.alloc(84);
      tkhdBody.writeInt32BE(0x00010000, 40);
      tkhdBody.writeInt32BE(0x00010000, 56);
      tkhdBody.writeInt32BE(0x40000000, 72);
      tkhdBody.writeUInt32BE(width * 65536, 76);
      tkhdBody.writeUInt32BE(height * 65536, 80);
      const hdlrBody = Buffer.alloc(24);
      hdlrBody.write("vide", 8, "ascii");
      const trak = makeIsoBox(
        "trak",
        Buffer.concat([makeIsoBox("tkhd", tkhdBody), makeIsoBox("mdia", makeIsoBox("hdlr", hdlrBody))])
      );
      return Buffer.concat([
        makeIsoBox("ftyp", ftypBody),
        makeIsoBox("moov", trak),
        makeIsoBox("mdat", Buffer.from("0123456789abcdef-mp4-stream-payload")),
      ]);
    };
    const makeEbmlEl = (id, body) =>
      Buffer.concat([Buffer.from(id), Buffer.from([0x80 | body.length]), body]);
    const makeFixtureWebm = (width, height) => {
      const wBuf = Buffer.alloc(2);
      wBuf.writeUInt16BE(width, 0);
      const hBuf = Buffer.alloc(2);
      hBuf.writeUInt16BE(height, 0);
      const ebml = makeEbmlEl(
        [0x1a, 0x45, 0xdf, 0xa3],
        makeEbmlEl([0x42, 0x82], Buffer.from("webm", "ascii"))
      );
      const video = makeEbmlEl([0xe0], Buffer.concat([makeEbmlEl([0xb0], wBuf), makeEbmlEl([0xba], hBuf)]));
      const trackEntry = makeEbmlEl(
        [0xae],
        Buffer.concat([makeEbmlEl([0x83], Buffer.from([1])), video])
      );
      const tracks = makeEbmlEl([0x16, 0x54, 0xae, 0x6b], trackEntry);
      const seg = makeEbmlEl([0x18, 0x53, 0x80, 0x67], tracks);
      return Buffer.concat([ebml, seg]);
    };

    const mp4Path = path.join(tmpDir, "anim-v1.mp4");
    const webmPath = path.join(tmpDir, "anim-v2.webm");
    const corruptMp4Path = path.join(tmpDir, "corrupt.mp4");
    const mp4Bytes = makeFixtureMp4(1280, 720);
    const webmBytes = makeFixtureWebm(960, 540);
    fs.writeFileSync(mp4Path, mp4Bytes);
    fs.writeFileSync(webmPath, webmBytes);
    fs.writeFileSync(corruptMp4Path, makeIsoBox("ftyp", Buffer.from("isom\x00\x00\x02\x00isommp41", "latin1")));

    // 1. Corrupt MP4 is rejected cleanly before mutating Pinboard
    assert.throws(() =>
      runCli(["upload", corruptMp4Path, "--project", "VideoApp", "--page", "motion", "--json"])
    );
    const wsAfterReject = await (await fetch(`${baseUrl}/api/workspace`)).json();
    assert.ok(!wsAfterReject.projects.some((p) => p.name === "VideoApp"));

    // 2. Upload MP4 v1 and stack WebM v2 onto the same --slot
    const up1 = runCli(
      [
        "upload",
        mp4Path,
        "--project",
        "VideoApp",
        "--page",
        "motion",
        "--title",
        "Drawer Animation",
        "--badge",
        "VIDEO",
        "--slot",
        "drawer-anim",
        "--json",
      ],
      { json: true }
    );
    const pageId = up1.page.id;
    const itemV1 = up1.items[0];
    assert.equal(itemV1.revisions.length, 1);
    assert.equal(itemV1.revisions[0].mimeType, "video/mp4");
    assert.equal(itemV1.revisions[0].naturalWidth, 1280);
    assert.equal(itemV1.revisions[0].naturalHeight, 720);

    const up2 = runCli(
      [
        "upload",
        webmPath,
        "--project",
        "VideoApp",
        "--page",
        "motion",
        "--slot",
        "drawer-anim",
        "--revision-label",
        "Smoother easing",
        "--json",
      ],
      { json: true }
    );
    const itemV2 = up2.items[0];
    assert.equal(itemV2.id, itemV1.id);
    assert.equal(itemV2.revisions.length, 2);
    assert.equal(itemV2.revisions[1].mimeType, "video/webm");
    assert.equal(itemV2.revisions[1].naturalWidth, 960);
    assert.equal(itemV2.revisions[1].naturalHeight, 540);

    // 3. HTTP Range streaming on /media/*.mp4 and /media/*.webm
    const mp4Url = `${baseUrl}${itemV2.revisions[0].assetUrl}`;
    const webmUrl = `${baseUrl}${itemV2.revisions[1].assetUrl}`;

    const fullMp4Res = await fetch(mp4Url);
    assert.equal(fullMp4Res.status, 200);
    assert.equal(fullMp4Res.headers.get("content-type"), "video/mp4");
    assert.equal(fullMp4Res.headers.get("accept-ranges"), "bytes");
    assert.equal(fullMp4Res.headers.get("x-content-type-options"), "nosniff");
    assert.equal(fullMp4Res.headers.get("cross-origin-resource-policy"), "same-origin");
    const fullMp4Buf = Buffer.from(await fullMp4Res.arrayBuffer());
    assert.deepEqual(fullMp4Buf, mp4Bytes);

    const headWebmRes = await fetch(webmUrl, { method: "HEAD" });
    assert.equal(headWebmRes.status, 200);
    assert.equal(headWebmRes.headers.get("content-type"), "video/webm");
    assert.equal(headWebmRes.headers.get("accept-ranges"), "bytes");
    assert.equal(headWebmRes.headers.get("content-length"), String(webmBytes.length));

    const rangeRes = await fetch(mp4Url, { headers: { Range: "bytes=0-15" } });
    assert.equal(rangeRes.status, 206);
    assert.equal(rangeRes.headers.get("accept-ranges"), "bytes");
    assert.equal(rangeRes.headers.get("content-range"), `bytes 0-15/${mp4Bytes.length}`);
    assert.equal(rangeRes.headers.get("content-length"), "16");
    assert.deepEqual(Buffer.from(await rangeRes.arrayBuffer()), mp4Bytes.subarray(0, 16));

    const suffixRes = await fetch(webmUrl, { headers: { Range: "bytes=-10" } });
    assert.equal(suffixRes.status, 206);
    assert.equal(
      suffixRes.headers.get("content-range"),
      `bytes ${webmBytes.length - 10}-${webmBytes.length - 1}/${webmBytes.length}`
    );
    assert.deepEqual(Buffer.from(await suffixRes.arrayBuffer()), webmBytes.subarray(webmBytes.length - 10));

    const badRangeRes = await fetch(mp4Url, { headers: { Range: "bytes=999999-" } });
    assert.equal(badRangeRes.status, 416);
    assert.equal(badRangeRes.headers.get("content-range"), `bytes */${mp4Bytes.length}`);

    const invertedRangeRes = await fetch(mp4Url, { headers: { Range: "bytes=20-10" } });
    assert.equal(invertedRangeRes.status, 416);

    // 4. Pin an area comment on the WebM revision -> pixel coords accurate, cropFilePath gracefully null
    const pinRes = runCli(
      [
        "comments",
        "add",
        "--page",
        "motion",
        "--project",
        "VideoApp",
        "--item",
        itemV2.id,
        "--x",
        "25",
        "--y",
        "50",
        "--width",
        "50",
        "--height",
        "25",
        "--body",
        "Ease-out feels abrupt here",
        "--json",
      ],
      { json: true }
    );
    assert.equal(pinRes.comment.pixelX, 240); // 25% of 960
    assert.equal(pinRes.comment.pixelY, 270); // 50% of 540
    assert.equal(pinRes.comment.pixelWidth, 480); // 50% of 960
    assert.equal(pinRes.comment.pixelHeight, 135); // 25% of 540
    assert.equal(pinRes.comment.cropFilePath, null);
    assert.equal(pinRes.comment.cropBounds, null);

    // Confirm video comment attachments are rejected cleanly
    const badAttRes = await fetch(`${baseUrl}/api/pages/${pageId}/comments`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        itemId: itemV2.id,
        x: 10,
        y: 10,
        body: "Video attach attempt",
        attachments: [{ filename: "clip.mp4", dataBase64: mp4Bytes.toString("base64") }],
      }),
    });
    assert.equal(badAttRes.status, 400);

    // 5. Offline HTML snapshot exports <video> elements and allows media-src data: in CSP
    const snapRes = await fetch(`${baseUrl}/api/pages/${pageId}/snapshot`);
    assert.equal(snapRes.status, 200);
    const snapCsp = snapRes.headers.get("content-security-policy") || "";
    assert.ok(snapCsp.includes("default-src 'none'"));
    assert.ok(snapCsp.includes("img-src data:"));
    assert.ok(snapCsp.includes("media-src data:"));
    const snapHtml = await snapRes.text();
    assert.ok(snapHtml.includes("<video src=\"data:video/mp4;base64,"), "Snapshot should embed MP4 <video>");
    assert.ok(snapHtml.includes("<video src=\"data:video/webm;base64,"), "Snapshot should embed WebM <video>");
    assert.ok(snapHtml.includes("controls muted loop playsinline"), "Snapshot video should have playback attributes");
  });
});
