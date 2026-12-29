import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..");
const cliPath = path.join(repoRoot, "bin", "pinboard.mjs");

const ONE_BY_ONE_PNG_B64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";

describe("Pinboard Revision Rounds & Live Agent Watchers", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pinboard-rounds-"));
  const homeDir = path.join(tmpDir, "home");
  const testPort = 16300 + Math.floor(Math.random() * 500);
  const baseUrl = `http://127.0.0.1:${testPort}`;
  const pngPath = path.join(tmpDir, "screen.png");

  const baseEnv = {
    ...process.env,
    PINBOARD_HOME: homeDir,
    PINBOARD_PORT: String(testPort),
    PINBOARD_HOST: "127.0.0.1",
    PINBOARD_NO_OPEN: "1",
  };

  function runCli(args, opts = {}) {
    const out = execFileSync(process.execPath, [cliPath, ...args], {
      cwd: opts.cwd || tmpDir,
      env: baseEnv,
      encoding: "utf8",
    });
    return opts.json ? JSON.parse(out) : out;
  }

  function spawnCli(args, opts = {}) {
    const child = spawn(process.execPath, [cliPath, ...args], {
      cwd: opts.cwd || tmpDir,
      env: baseEnv,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (d) => {
      stdout += d;
    });
    child.stderr.on("data", (d) => {
      stderr += d;
    });
    const done = new Promise((resolve) => {
      child.on("close", (code, signal) => {
        resolve({ code, signal, stdout, stderr });
      });
    });
    return { child, done };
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

    async function waitFor(predicate, timeoutMs = 4000) {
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
    fs.writeFileSync(pngPath, Buffer.from(ONE_BY_ONE_PNG_B64, "base64"));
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

  it("freezes comment lists per round, isolates later comments, and supports idempotent retry reads", async () => {
    const up = runCli(
      ["upload", pngPath, "--project", "rounds-demo", "--page", "checkout", "--slot", "hero", "--json"],
      { json: true }
    );
    const pageId = up.page.id;
    const itemId = up.items[0].id;

    const c1 = runCli(
      [
        "comments",
        "add",
        "--project",
        "rounds-demo",
        "--page",
        "checkout",
        "--item",
        itemId,
        "--x",
        "20",
        "--y",
        "30",
        "--body",
        "Fix header spacing",
        "--json",
      ],
      { json: true }
    ).comment;

    const c2 = runCli(
      [
        "comments",
        "add",
        "--project",
        "rounds-demo",
        "--page",
        "checkout",
        "--item",
        itemId,
        "--x",
        "60",
        "--y",
        "70",
        "--body",
        "Increase CTA contrast",
        "--json",
      ],
      { json: true }
    ).comment;

    // Submit Round #1 via HTTP API
    const r1Res = await fetch(`${baseUrl}/api/pages/${encodeURIComponent(pageId)}/rounds`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ actor: "Kamil", actorType: "human" }),
    });
    assert.equal(r1Res.status, 201);
    const { round: r1 } = await r1Res.json();
    assert.equal(r1.number, 1);
    assert.equal(r1.status, "submitted");
    assert.deepEqual(r1.commentIds, [c1.id, c2.id]);

    // Submitting again when all open comments are already frozen should fail cleanly (400)
    const dupRes = await fetch(`${baseUrl}/api/pages/${encodeURIComponent(pageId)}/rounds`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ actor: "Kamil", actorType: "human" }),
    });
    assert.equal(dupRes.status, 400);

    // Add comment #3 AFTER Round #1 was submitted -> must NOT leak into Round #1
    const c3 = runCli(
      [
        "comments",
        "add",
        "--project",
        "rounds-demo",
        "--page",
        "checkout",
        "--item",
        itemId,
        "--x",
        "40",
        "--y",
        "50",
        "--body",
        "Follow-up footer typo",
        "--json",
      ],
      { json: true }
    ).comment;

    // Submit Round #2 -> freezes ONLY comment #3
    const r2 = runCli(
      ["rounds", "submit", "--project", "rounds-demo", "--page", "checkout", "--json"],
      { json: true }
    ).round;
    assert.equal(r2.number, 2);
    assert.deepEqual(r2.commentIds, [c3.id]);

    // Idempotent retry read via `pinboard comments list --round <id>` returns exact frozen set + crops
    const retryRead = runCli(["comments", "list", "--round", r1.id, "--json"], { json: true });
    assert.equal(retryRead.round.id, r1.id);
    assert.deepEqual(
      retryRead.comments.map((c) => c.id),
      [c1.id, c2.id]
    );
    assert.ok(retryRead.comments[0].cropFilePath, "Expected auto-crop path on round comments");

    // Pre-queued round claim: watcher started AFTER submission immediately claims Round #1, then Round #2
    const w1 = runCli(
      [
        "comments",
        "watch",
        "--project",
        "rounds-demo",
        "--page",
        "checkout",
        "--timeout",
        "5s",
        "--author",
        "AI (Claude Code)",
        "--json",
      ],
      { json: true }
    );
    assert.equal(w1.status, "round");
    assert.equal(w1.round.id, r1.id);
    assert.equal(w1.round.status, "claimed");
    assert.deepEqual(
      w1.comments.map((c) => c.id),
      [c1.id, c2.id]
    );

    // While Round #1 is claimed and Round #2 is queued (submitted), agent upload & resolve surface `pendingRounds`
    const uploadWhileQueued = runCli(
      [
        "upload",
        pngPath,
        "--project",
        "rounds-demo",
        "--page",
        "checkout",
        "--slot",
        "hero",
        "--revision-label",
        "WIP",
        "--json",
      ],
      { json: true }
    );
    assert.equal(uploadWhileQueued.pendingRounds?.length, 1);
    assert.equal(uploadWhileQueued.pendingRounds[0].id, r2.id);

    await fetch(`${baseUrl}/api/comments/${c1.id}/outcomes`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        outcome: "done",
        explanation: "Fixed in v2",
        noVisualReason: "Confirmed in test",
        author: "AI",
        actorType: "ai",
      }),
    });
    await fetch(`${baseUrl}/api/comments/${c1.id}/verifications`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        verdict: "pass",
        observation: "Verified fix",
        author: "Verifier",
        actorType: "ai",
      }),
    });
    const resolveWhileQueued = runCli(
      ["comments", "reply", c1.id, "--body", "Fixed in v2", "--resolve", "--json"],
      { json: true }
    );
    assert.equal(resolveWhileQueued.pendingRounds?.length, 1);
    assert.equal(resolveWhileQueued.pendingRounds[0].id, r2.id);

    const w2 = runCli(
      [
        "comments",
        "watch",
        "--project",
        "rounds-demo",
        "--page",
        "checkout",
        "--timeout",
        "5s",
        "--author",
        "AI (Claude Code)",
        "--json",
      ],
      { json: true }
    );
    assert.equal(w2.status, "round");
    assert.equal(w2.round.id, r2.id);
    assert.deepEqual(
      w2.comments.map((c) => c.id),
      [c3.id]
    );

    // Resolving remaining comment in Round #1 auto-completes Round #1 without extra CLI call
    await fetch(`${baseUrl}/api/comments/${c2.id}/outcomes`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        outcome: "done",
        explanation: "Fixed c2",
        noVisualReason: "Verified in test",
        author: "AI",
        actorType: "ai",
      }),
    });
    await fetch(`${baseUrl}/api/comments/${c2.id}/verifications`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        verdict: "pass",
        observation: "Verified c2",
        author: "Verifier",
        actorType: "ai",
      }),
    });
    runCli(["comments", "resolve", c2.id]);
    const r1After = await (await fetch(`${baseUrl}/api/rounds/${encodeURIComponent(r1.id)}`)).json();
    assert.equal(r1After.round.status, "completed");

    // Cancelling Round #2 returns open comment #3 back to the unsubmitted pool so it can be re-submitted
    runCli(["rounds", "cancel", r2.id]);
    const r3 = runCli(
      ["rounds", "submit", "--project", "rounds-demo", "--page", "checkout", "--json"],
      { json: true }
    ).round;
    assert.equal(r3.number, 3);
    assert.deepEqual(r3.commentIds, [c3.id]);
    runCli(["rounds", "cancel", r3.id]);
  });

  it("wakes exactly one watcher under concurrent watchers, broadcasts presence, and exits 124 on timeout", async () => {
    const up = runCli(
      ["upload", pngPath, "--project", "rounds-live", "--page", "billing", "--slot", "main", "--json"],
      { json: true }
    );
    const pageId = up.page.id;
    const itemId = up.items[0].id;

    const c1 = runCli(
      [
        "comments",
        "add",
        "--project",
        "rounds-live",
        "--page",
        "billing",
        "--item",
        itemId,
        "--x",
        "50",
        "--y",
        "50",
        "--body",
        "Align pricing table",
        "--json",
      ],
      { json: true }
    ).comment;

    const sse = await openSseCollector();
    try {
      await sse.waitFor((e) => e.event === "connected");

      // Spawn TWO concurrent watchers on the same page
      const wA = spawnCli([
        "comments",
        "watch",
        "--project",
        "rounds-live",
        "--page",
        "billing",
        "--timeout",
        "2s",
        "--author",
        "AI (Agent A)",
        "--json",
      ]);
      const wB = spawnCli([
        "comments",
        "watch",
        "--project",
        "rounds-live",
        "--page",
        "billing",
        "--timeout",
        "2s",
        "--author",
        "AI (Agent B)",
        "--json",
      ]);

      // Browser SSE sees both watchers live on the page
      await sse.waitFor(
        (e) =>
          e.event === "update" &&
          e.data.type === "watchers:changed" &&
          e.data.pageId === pageId &&
          e.data.watcherCount === 2
      );

      // Page detail includes live watchers array
      const detail = await (await fetch(`${baseUrl}/api/pages/${encodeURIComponent(pageId)}`)).json();
      assert.equal(detail.watchers.length, 2);

      // Submit ONE round -> exactly ONE watcher must win the atomic claim; the other times out cleanly with 124
      const submitRes = await fetch(`${baseUrl}/api/pages/${encodeURIComponent(pageId)}/rounds`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ actor: "Kamil", actorType: "human" }),
      });
      assert.equal(submitRes.status, 201);

      const [resA, resB] = await Promise.all([wA.done, wB.done]);
      const results = [resA, resB];
      const winners = results.filter((r) => r.code === 0);
      const timedOut = results.filter((r) => r.code === 124);

      assert.equal(winners.length, 1, `Expected exactly 1 watcher to claim round, got: ${JSON.stringify(results)}`);
      assert.equal(timedOut.length, 1, `Expected 1 watcher to time out with 124, got: ${JSON.stringify(results)}`);

      const winnerJson = JSON.parse(winners[0].stdout);
      assert.equal(winnerJson.status, "round");
      assert.deepEqual(
        winnerJson.comments.map((c) => c.id),
        [c1.id]
      );

      const timeoutJson = JSON.parse(timedOut[0].stdout);
      assert.equal(timeoutJson.status, "timeout");

      // After both watchers exit, SSE broadcasts watcherCount === 0
      await sse.waitFor(
        (e) =>
          e.event === "update" &&
          e.data.type === "watchers:changed" &&
          e.data.pageId === pageId &&
          e.data.watcherCount === 0
      );
    } finally {
      await sse.close();
    }
  });

  it("skips queued rounds whose comments were all deleted before claim and fails fast on missing page", async () => {
    const up = runCli(
      ["upload", pngPath, "--project", "rounds-edge", "--page", "settings", "--slot", "s1", "--json"],
      { json: true }
    );
    const c1 = runCli(
      [
        "comments",
        "add",
        "--project",
        "rounds-edge",
        "--page",
        "settings",
        "--item",
        up.items[0].id,
        "--x",
        "10",
        "--y",
        "10",
        "--body",
        "Temporary note",
        "--json",
      ],
      { json: true }
    ).comment;

    const r1 = runCli(
      ["rounds", "submit", "--project", "rounds-edge", "--page", "settings", "--json"],
      { json: true }
    ).round;
    assert.equal(r1.status, "submitted");

    // Delete the only comment in the queued round -> round auto-completes and watcher does NOT fire on empty round
    runCli(["comments", "delete", c1.id]);
    const watcher = spawnCli([
      "comments",
      "watch",
      "--project",
      "rounds-edge",
      "--page",
      "settings",
      "--timeout",
      "300ms",
      "--json",
    ]);
    const res = await watcher.done;
    assert.equal(res.code, 124);
    assert.equal(JSON.parse(res.stdout).status, "timeout");

    // Non-existent page fails fast with exit code 1
    const bad = spawnCli([
      "comments",
      "watch",
      "--project",
      "rounds-edge",
      "--page",
      "does-not-exist",
      "--timeout",
      "1s",
      "--json",
    ]);
    const badRes = await bad.done;
    assert.equal(badRes.code, 1);
  });

  it("reports unfinished claimed rounds in watch (JSON and human output) without reclaiming them", async () => {
    const up = runCli(
      ["upload", pngPath, "--project", "rounds-stale", "--page", "profile", "--slot", "p1", "--json"],
      { json: true }
    );
    const itemId = up.items[0].id;

    const c1 = runCli(
      [
        "comments",
        "add",
        "--project",
        "rounds-stale",
        "--page",
        "profile",
        "--item",
        itemId,
        "--x",
        "15",
        "--y",
        "25",
        "--body",
        "Adjust avatar alignment",
        "--json",
      ],
      { json: true }
    ).comment;

    const r1 = runCli(
      ["rounds", "submit", "--project", "rounds-stale", "--page", "profile", "--json"],
      { json: true }
    ).round;

    // Session A claims Round #1 and then exits without resolving it
    const sessionA = runCli(
      [
        "comments",
        "watch",
        "--project",
        "rounds-stale",
        "--page",
        "profile",
        "--timeout",
        "5s",
        "--author",
        "AI (Session A)",
        "--json",
      ],
      { json: true }
    );
    assert.equal(sessionA.status, "round");
    assert.equal(sessionA.round.id, r1.id);
    assert.equal(sessionA.claimedRounds, undefined);

    // Session B watches in --json mode with no new submitted rounds -> times out 124 and reports claimedRounds
    const jsonTimeout = await spawnCli([
      "comments",
      "watch",
      "--project",
      "rounds-stale",
      "--page",
      "profile",
      "--timeout",
      "300ms",
      "--author",
      "AI (Session B)",
      "--json",
    ]).done;
    assert.equal(jsonTimeout.code, 124);
    assert.equal(jsonTimeout.stderr, "");
    const jsonTimeoutParsed = JSON.parse(jsonTimeout.stdout);
    assert.equal(jsonTimeoutParsed.status, "timeout");
    assert.equal(jsonTimeoutParsed.claimedRounds?.length, 1);
    assert.equal(jsonTimeoutParsed.claimedRounds[0].id, r1.id);
    assert.equal(jsonTimeoutParsed.claimedRounds[0].claimedBy, "AI (Session A)");

    // Session B watches in human mode -> immediately notifies on stderr and mentions unfinished round on timeout
    const humanTimeout = await spawnCli([
      "comments",
      "watch",
      "--project",
      "rounds-stale",
      "--page",
      "profile",
      "--timeout",
      "300ms",
      "--author",
      "AI (Session B)",
    ]).done;
    assert.equal(humanTimeout.code, 124);
    assert.match(humanTimeout.stderr, new RegExp(r1.id));
    assert.match(humanTimeout.stderr, /AI \(Session A\)/);
    assert.match(humanTimeout.stdout, new RegExp(r1.id));
    assert.match(humanTimeout.stdout, /pinboard comments list --round/);
    assert.match(humanTimeout.stdout, /pinboard rounds cancel/);

    // Submit Round #2 while Round #1 is still claimed -> next watch claims Round #2 AND reports Round #1 in claimedRounds
    const c2 = runCli(
      [
        "comments",
        "add",
        "--project",
        "rounds-stale",
        "--page",
        "profile",
        "--item",
        itemId,
        "--x",
        "70",
        "--y",
        "80",
        "--body",
        "Tighten bio line height",
        "--json",
      ],
      { json: true }
    ).comment;
    const r2 = runCli(
      ["rounds", "submit", "--project", "rounds-stale", "--page", "profile", "--json"],
      { json: true }
    ).round;

    const claimR2 = runCli(
      [
        "comments",
        "watch",
        "--project",
        "rounds-stale",
        "--page",
        "profile",
        "--timeout",
        "5s",
        "--author",
        "AI (Session B)",
        "--json",
      ],
      { json: true }
    );
    assert.equal(claimR2.status, "round");
    assert.equal(claimR2.round.id, r2.id);
    assert.deepEqual(
      claimR2.claimedRounds?.map((r) => r.id),
      [r1.id]
    );

    // Human mode when claiming Round #3 while Round #1 is still claimed mentions the earlier claimed round
    await fetch(`${baseUrl}/api/comments/${c2.id}/outcomes`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        outcome: "done",
        explanation: "Resolved c2",
        noVisualReason: "Confirmed in test",
        author: "AI",
        actorType: "ai",
      }),
    });
    await fetch(`${baseUrl}/api/comments/${c2.id}/verifications`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        verdict: "pass",
        observation: "Verified c2",
        author: "Verifier",
        actorType: "ai",
      }),
    });
    runCli(["comments", "resolve", c2.id]);
    const c3 = runCli(
      [
        "comments",
        "add",
        "--project",
        "rounds-stale",
        "--page",
        "profile",
        "--item",
        itemId,
        "--x",
        "45",
        "--y",
        "45",
        "--body",
        "Check focus ring",
        "--json",
      ],
      { json: true }
    ).comment;
    runCli(["rounds", "submit", "--project", "rounds-stale", "--page", "profile", "--json"], {
      json: true,
    });
    const humanClaimR3 = await spawnCli([
      "comments",
      "watch",
      "--project",
      "rounds-stale",
      "--page",
      "profile",
      "--timeout",
      "5s",
      "--author",
      "AI (Session C)",
    ]).done;
    assert.equal(humanClaimR3.code, 0);
    assert.match(humanClaimR3.stdout, /Revision round #3/);
    assert.match(humanClaimR3.stdout, new RegExp(r1.id));

    // Once all claimed rounds are resolved/cancelled, watch timeout omits claimedRounds
    for (const cid of [c1.id, c3.id]) {
      await fetch(`${baseUrl}/api/comments/${cid}/outcomes`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          outcome: "done",
          explanation: "Fixed in test",
          noVisualReason: "Verified in test",
          author: "AI",
          actorType: "ai",
        }),
      });
      await fetch(`${baseUrl}/api/comments/${cid}/verifications`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          verdict: "pass",
          observation: "Verified in test",
          author: "Verifier",
          actorType: "ai",
        }),
      });
      runCli(["comments", "resolve", cid]);
    }
    const cleanTimeout = await spawnCli([
      "comments",
      "watch",
      "--project",
      "rounds-stale",
      "--page",
      "profile",
      "--timeout",
      "200ms",
      "--json",
    ]).done;
    assert.equal(cleanTimeout.code, 124);
    assert.equal(JSON.parse(cleanTimeout.stdout).claimedRounds, undefined);
  });

  it("holds --timeout back while an in-flight claim request is pending so claimed rounds are never stranded", async () => {
    const stubHome = path.join(tmpDir, "stub-home");
    fs.mkdirSync(stubHome, { recursive: true });

    const project = {
      id: "proj_stub",
      slug: "stub-proj",
      name: "Stub Proj",
      repoPath: null,
      description: null,
      createdAt: "2026-12-23T00:00:00.000Z",
      updatedAt: "2026-12-23T00:00:00.000Z",
    };
    const page = {
      id: "page_stub",
      projectId: project.id,
      parentId: null,
      slug: "stub-page",
      path: "stub-page",
      title: "Stub Page",
      description: null,
      sortOrder: 0,
      createdAt: "2026-12-23T00:00:00.000Z",
      updatedAt: "2026-12-23T00:00:00.000Z",
    };
    const stubRound = {
      id: "rnd_inflight1",
      pageId: page.id,
      number: 1,
      status: "claimed",
      commentIds: ["cmt_1"],
      submittedBy: "Kamil",
      submittedAt: "2026-12-23T00:00:00.000Z",
      claimedBy: "AI (Tester)",
      claimedAt: "2026-12-23T00:00:01.000Z",
      completedAt: null,
      comments: [
        {
          id: "cmt_1",
          pageId: page.id,
          itemId: null,
          revisionId: null,
          number: 1,
          x: 10,
          y: 20,
          width: null,
          height: null,
          author: "Kamil",
          authorType: "human",
          body: "Check timeout race",
          attachments: [],
          status: "open",
          resolvedBy: null,
          resolvedAt: null,
          resolvedCommitSha: null,
          createdAt: "2026-12-23T00:00:00.000Z",
          updatedAt: "2026-12-23T00:00:00.000Z",
          replies: [],
        },
      ],
    };

    let claimMode = "deliver"; // "deliver" | "empty"
    let closeSseDuringClaim = false;
    let roundsListMode = "ok"; // "ok" | "stall" | "slow-503"
    let stubClaimedRounds = [];
    let claimDelayMs = 220;
    let claimCount = 0;
    let onClaimReceived = null;
    let sseStreamRes = null;
    const pendingTimers = [];
    const stalledResponses = [];

    const stubServer = http.createServer((req, res) => {
      const url = new URL(req.url || "/", "http://127.0.0.1");
      const port = stubServer.address().port;
      if (req.method === "GET" && url.pathname === "/api/health") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            ok: true,
            name: "pinboard",
            version: "0.0.0-test",
            pid: process.pid,
            port,
            homeDir: stubHome,
          })
        );
        return;
      }
      if (req.method === "GET" && url.pathname === "/api/workspace") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ projects: [{ ...project, pages: [page] }] }));
        return;
      }
      if (req.method === "GET" && url.pathname === "/api/events") {
        res.writeHead(200, {
          "Content-Type": "text/event-stream",
          "Cache-Control": "no-cache",
          Connection: "keep-alive",
        });
        sseStreamRes = res;
        res.write(`event: connected\ndata: ${JSON.stringify({ ok: true })}\n\n`);
        return;
      }
      if (req.method === "POST" && url.pathname === `/api/pages/${page.id}/rounds/claim`) {
        claimCount += 1;
        onClaimReceived?.();
        if (closeSseDuringClaim && sseStreamRes && !sseStreamRes.writableEnded) {
          setTimeout(() => {
            if (sseStreamRes && !sseStreamRes.writableEnded) {
              sseStreamRes.end();
            }
          }, 25);
        } else if (claimMode === "empty" && sseStreamRes && !sseStreamRes.writableEnded) {
          // Emit another round:submitted event mid-claim to verify no second claim starts after timeout/interrupt
          setTimeout(() => {
            if (sseStreamRes && !sseStreamRes.writableEnded) {
              sseStreamRes.write(
                `event: update\ndata: ${JSON.stringify({
                  type: "round:submitted",
                  pageId: page.id,
                  timestamp: new Date().toISOString(),
                })}\n\n`
              );
            }
          }, 20);
        }
        const t = setTimeout(() => {
          if (res.destroyed || res.writableEnded) return;
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              project,
              page,
              round: claimMode === "deliver" ? stubRound : null,
              claimedRounds: stubClaimedRounds,
            })
          );
        }, claimDelayMs);
        pendingTimers.push(t);
        return;
      }
      if (req.method === "GET" && url.pathname === `/api/pages/${page.id}/rounds`) {
        if (roundsListMode === "stall") {
          stalledResponses.push(res);
          return;
        }
        if (roundsListMode === "slow-503") {
          res.writeHead(503, { "Content-Type": "text/plain" });
          res.flushHeaders();
          stalledResponses.push(res);
          const t = setTimeout(() => {
            if (!res.destroyed && !res.writableEnded) {
              res.end("service unavailable");
            }
          }, 2500);
          pendingTimers.push(t);
          return;
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ page, rounds: stubClaimedRounds, watchers: [] }));
        return;
      }
      res.writeHead(404, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "Not found" }));
    });

    await new Promise((resolve) => stubServer.listen(0, "127.0.0.1", resolve));
    const stubPort = stubServer.address().port;
    const stubEnv = {
      ...baseEnv,
      PINBOARD_HOME: stubHome,
      PINBOARD_PORT: String(stubPort),
    };

    const spawnStubWatch = (args) => {
      const child = spawn(process.execPath, [cliPath, ...args], {
        cwd: tmpDir,
        env: stubEnv,
        stdio: ["ignore", "pipe", "pipe"],
      });
      let stdout = "";
      let stderr = "";
      child.stdout.setEncoding("utf8");
      child.stderr.setEncoding("utf8");
      child.stdout.on("data", (d) => {
        stdout += d;
      });
      child.stderr.on("data", (d) => {
        stderr += d;
      });
      const done = new Promise((resolve) => {
        child.on("close", (code, signal) => resolve({ code, signal, stdout, stderr }));
      });
      return { child, done };
    };

    const runStubWatch = (args) => spawnStubWatch(args).done;

    try {
      // 1. Timeout fires while claim is in flight, server claims & returns round -> CLI MUST deliver it (exit 0)
      claimMode = "deliver";
      closeSseDuringClaim = false;
      roundsListMode = "ok";
      stubClaimedRounds = [];
      claimDelayMs = 220;
      claimCount = 0;
      const delivered = await runStubWatch([
        "comments",
        "watch",
        "--project",
        project.slug,
        "--page",
        page.slug,
        "--timeout",
        "80ms",
        "--author",
        "AI (Tester)",
        "--json",
      ]);
      assert.equal(delivered.code, 0, `Expected exit 0, got ${JSON.stringify(delivered)}`);
      const deliveredJson = JSON.parse(delivered.stdout);
      assert.equal(deliveredJson.status, "round");
      assert.equal(deliveredJson.round.id, stubRound.id);
      assert.equal(claimCount, 1);

      // 2. Timeout fires while claim is in flight, claim returns null -> CLI exits 124 without firing a 2nd claim
      claimMode = "empty";
      claimCount = 0;
      const timedOut = await runStubWatch([
        "comments",
        "watch",
        "--project",
        project.slug,
        "--page",
        page.slug,
        "--timeout",
        "80ms",
        "--author",
        "AI (Tester)",
        "--json",
      ]);
      assert.equal(timedOut.code, 124, `Expected exit 124, got ${JSON.stringify(timedOut)}`);
      const timedOutJson = JSON.parse(timedOut.stdout);
      assert.equal(timedOutJson.status, "timeout");
      assert.equal(claimCount, 1, "Should not start another claim request after timeout elapsed");

      // 3. SSE closes mid-claim while claim succeeds -> CLI delivers the round instead of failing
      claimMode = "deliver";
      closeSseDuringClaim = true;
      claimDelayMs = 150;
      claimCount = 0;
      const sseDropDelivered = await runStubWatch([
        "comments",
        "watch",
        "--project",
        project.slug,
        "--page",
        page.slug,
        "--timeout",
        "2s",
        "--author",
        "AI (Tester)",
        "--json",
      ]);
      assert.equal(sseDropDelivered.code, 0, `Expected exit 0, got ${JSON.stringify(sseDropDelivered)}`);
      assert.equal(JSON.parse(sseDropDelivered.stdout).round.id, stubRound.id);

      // 4. SSE closes mid-claim and claim returns empty before timeout -> CLI surfaces deferred connection error (exit 1)
      claimMode = "empty";
      closeSseDuringClaim = true;
      claimDelayMs = 150;
      claimCount = 0;
      const sseDropError = await runStubWatch([
        "comments",
        "watch",
        "--project",
        project.slug,
        "--page",
        page.slug,
        "--timeout",
        "2s",
        "--author",
        "AI (Tester)",
        "--json",
      ]);
      assert.equal(sseDropError.code, 1, `Expected exit 1, got ${JSON.stringify(sseDropError)}`);
      assert.match(sseDropError.stderr, /Lost connection to Pinboard server/);

      // 5. SIGTERM arrives mid-claim while claim succeeds -> CLI delivers the round (exit 0) instead of stranding it
      claimMode = "deliver";
      closeSseDuringClaim = false;
      claimDelayMs = 200;
      claimCount = 0;
      const sigDeliver = spawnStubWatch([
        "comments",
        "watch",
        "--project",
        project.slug,
        "--page",
        page.slug,
        "--timeout",
        "2s",
        "--author",
        "AI (Tester)",
        "--json",
      ]);
      onClaimReceived = () => {
        onClaimReceived = null;
        setTimeout(() => sigDeliver.child.kill("SIGTERM"), 30);
      };
      const sigDeliverRes = await sigDeliver.done;
      assert.equal(sigDeliverRes.code, 0, `Expected exit 0, got ${JSON.stringify(sigDeliverRes)}`);
      assert.equal(JSON.parse(sigDeliverRes.stdout).round.id, stubRound.id);

      // 6. SIGTERM arrives mid-claim and claim returns null -> CLI exits 143 without starting a 2nd claim
      claimMode = "empty";
      closeSseDuringClaim = false;
      claimDelayMs = 200;
      claimCount = 0;
      const sigEmpty = spawnStubWatch([
        "comments",
        "watch",
        "--project",
        project.slug,
        "--page",
        page.slug,
        "--timeout",
        "2s",
        "--author",
        "AI (Tester)",
        "--json",
      ]);
      onClaimReceived = () => {
        onClaimReceived = null;
        setTimeout(() => sigEmpty.child.kill("SIGTERM"), 30);
      };
      const sigEmptyRes = await sigEmpty.done;
      assert.equal(sigEmptyRes.code, 143, `Expected exit 143, got ${JSON.stringify(sigEmptyRes)}`);
      assert.equal(claimCount, 1, "Should not start another claim request after SIGTERM");

      // 7. Stalled GET /rounds?activeOnly=1 on timeout -> bounded refresh aborts promptly and falls back to cached claimedRounds
      claimMode = "empty";
      closeSseDuringClaim = false;
      roundsListMode = "stall";
      claimDelayMs = 10;
      stubClaimedRounds = [
        {
          ...stubRound,
          id: "rnd_cached_claimed",
          claimedBy: "AI (Previous)",
          comments: undefined,
        },
      ];
      const stallStart = Date.now();
      const stalledRes = await runStubWatch([
        "comments",
        "watch",
        "--project",
        project.slug,
        "--page",
        page.slug,
        "--timeout",
        "100ms",
        "--author",
        "AI (Tester)",
        "--json",
      ]);
      const stallElapsed = Date.now() - stallStart;
      assert.equal(stalledRes.code, 124, `Expected exit 124, got ${JSON.stringify(stalledRes)}`);
      assert.ok(stallElapsed < 2000, `Expected prompt bounded timeout exit, took ${stallElapsed}ms`);
      const stalledJson = JSON.parse(stalledRes.stdout);
      assert.equal(stalledJson.status, "timeout");
      assert.deepEqual(
        stalledJson.claimedRounds?.map((r) => r.id),
        ["rnd_cached_claimed"]
      );

      // 8. Non-2xx (503) GET /rounds with delayed body -> cancels body immediately and exits 124 without waiting for body
      roundsListMode = "slow-503";
      const slow503Start = Date.now();
      const slow503Res = await runStubWatch([
        "comments",
        "watch",
        "--project",
        project.slug,
        "--page",
        page.slug,
        "--timeout",
        "100ms",
        "--author",
        "AI (Tester)",
        "--json",
      ]);
      const slow503Elapsed = Date.now() - slow503Start;
      assert.equal(slow503Res.code, 124, `Expected exit 124, got ${JSON.stringify(slow503Res)}`);
      assert.ok(slow503Elapsed < 1200, `Expected immediate exit after 503 headers, took ${slow503Elapsed}ms`);
      assert.deepEqual(
        JSON.parse(slow503Res.stdout).claimedRounds?.map((r) => r.id),
        ["rnd_cached_claimed"]
      );

      // 9. Second SIGTERM during a long-stalled claim aborts the in-flight request and exits 143 immediately
      claimMode = "deliver";
      roundsListMode = "ok";
      stubClaimedRounds = [];
      claimDelayMs = 4000;
      const doubleSigStart = Date.now();
      const doubleSig = spawnStubWatch([
        "comments",
        "watch",
        "--project",
        project.slug,
        "--page",
        page.slug,
        "--timeout",
        "5s",
        "--author",
        "AI (Tester)",
        "--json",
      ]);
      onClaimReceived = () => {
        onClaimReceived = null;
        setTimeout(() => doubleSig.child.kill("SIGTERM"), 20);
        setTimeout(() => doubleSig.child.kill("SIGTERM"), 70);
      };
      const doubleSigRes = await doubleSig.done;
      const doubleSigElapsed = Date.now() - doubleSigStart;
      assert.equal(doubleSigRes.code, 143, `Expected exit 143, got ${JSON.stringify(doubleSigRes)}`);
      assert.ok(doubleSigElapsed < 1500, `Expected immediate exit on 2nd SIGTERM, took ${doubleSigElapsed}ms`);

      // 10. Single SIGTERM during a 4s-stalled claim aborts the request at the 2s grace cap and exits 143 promptly
      const graceCapStart = Date.now();
      const graceCap = spawnStubWatch([
        "comments",
        "watch",
        "--project",
        project.slug,
        "--page",
        page.slug,
        "--timeout",
        "5s",
        "--author",
        "AI (Tester)",
        "--json",
      ]);
      onClaimReceived = () => {
        onClaimReceived = null;
        setTimeout(() => graceCap.child.kill("SIGTERM"), 20);
      };
      const graceCapRes = await graceCap.done;
      const graceCapElapsed = Date.now() - graceCapStart;
      assert.equal(graceCapRes.code, 143, `Expected exit 143, got ${JSON.stringify(graceCapRes)}`);
      assert.ok(
        graceCapElapsed < 3200,
        `Expected exit bounded by 2s grace cap (not 4s claim delay), took ${graceCapElapsed}ms`
      );
    } finally {
      onClaimReceived = null;
      for (const t of pendingTimers) clearTimeout(t);
      if (sseStreamRes && !sseStreamRes.writableEnded) sseStreamRes.end();
      for (const r of stalledResponses) {
        if (!r.writableEnded) r.destroy();
      }
      await new Promise((resolve) => {
        stubServer.close(() => resolve());
        stubServer.closeAllConnections?.();
      });
    }
  });
});
